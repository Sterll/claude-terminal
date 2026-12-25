'use strict';
/**
 * The live connection to the account's server: phones that drive this
 * computer, the word that something synced, and webhooks.
 *
 * What a phone and this computer say to each other is sealed with the account
 * key. The server only knows who talks to whom. It could still keep a frame
 * and send it again later, "allow" included, so a phone first asks for a
 * session (`hi`), every frame it sends names that session and a number that
 * only goes up, and a frame seen before is refused. The other direction has
 * the same protection through `epoch`, new at each connection.
 *
 * The user's other computers use the same socket with another key and other
 * rules (`PeerLink.js`): this file only carries what they say.
 */
const crypto = require('crypto');
const WebSocket = require('ws');
const { createBox } = require('../../shared/cloud-crypto');

const RETRY_MS = [1000, 2000, 5000, 15_000, 30_000, 60_000];
const HEARTBEAT_MS = 30_000;
const MAX_FRAME = 12 * 1024 * 1024;
const MAX_PEER = MAX_FRAME - 64 * 1024; // the server closes the socket on a larger one
const PEER = 'p:'; // what tells a computer's frame from a phone's

/**
 * @param {object} handlers
 * @param {(phoneId: string, message: object, reply: { readyState: number, send: Function }) => void} handlers.onMessage
 * @param {(phoneId: string, reply: object) => void} handlers.onPhone a phone opened a session
 * @param {() => void} handlers.onSync
 * @param {(workflowId: string, payload: any) => void} handlers.onHook
 * @param {(state: { online: boolean, devices: object[] }) => void} handlers.onState
 * @param {(reason: 'signed-out'|'plan') => void} handlers.onRefused
 * @param {(from: string, payload: object) => void} [handlers.onPeer] opened with the key only computers have
 */
function createCloudLink({ onMessage, onPhone, onSync, onHook, onState, onRefused, onPeer = () => {} }) {
  let target = null; // { url, token, box, peers }
  let ws = null, retry = null, heartbeat = null, attempts = 0, alive = false;
  let self = null, online = false, devices = [];
  let epoch = '', sent = 0;
  const sessions = new Map(); // phone id -> { sid, last }

  const phones = () => devices.filter(device => device.kind === 'phone');
  const announce = () => onState({ online, devices });

  function transmit(payload, to) {
    if (!online || ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ t: 'msg', ...(to ? { to } : {}), data: target.box.seal(payload, `${self}>${to || '*'}`) }));
    return true;
  }
  /** What RemoteServer writes to, as if it were the phone's own socket. */
  const replyTo = phoneId => ({
    get readyState() { return online && sessions.has(phoneId) ? 1 : 3; },
    send(text) { transmit({ epoch, n: ++sent, m: JSON.parse(text) }, phoneId); },
  });

  function receive(frame) {
    if (typeof frame.from !== 'string' || typeof frame.data !== 'string') return;
    if (frame.data.startsWith(PEER)) {
      let payload;
      try { payload = target.peers.open(frame.data.slice(PEER.length), `${frame.from}>${self}`); }
      catch { console.warn('[Link] Dropped a computer frame that does not open with the account key'); return; }
      onPeer(frame.from, payload);
      return;
    }
    let inner;
    try { inner = target.box.open(frame.data, `${frame.from}>${self}`); }
    catch { console.warn('[Link] Dropped a frame that does not open with the account key'); return; }
    if (typeof inner.hi === 'string') {
      const sid = crypto.randomBytes(12).toString('base64url');
      sessions.set(frame.from, { sid, last: 0 });
      transmit({ hello: inner.hi, sid, epoch, n: sent }, frame.from);
      onPhone(frame.from, replyTo(frame.from));
      return;
    }
    const session = sessions.get(frame.from);
    if (!session || inner.sid !== session.sid) { transmit({ again: true }, frame.from); return; }
    if (!Number.isInteger(inner.n) || inner.n <= session.last) { console.warn('[Link] Refused a repeated frame'); return; }
    session.last = inner.n;
    if (inner.m && typeof inner.m.type === 'string') onMessage(frame.from, inner.m, replyTo(frame.from));
  }

  function open() {
    clearTimeout(retry); retry = null;
    const mine = new WebSocket(`${target.url.replace(/^http/, 'ws')}/relay`, { maxPayload: MAX_FRAME, handshakeTimeout: 15_000 });
    ws = mine;
    mine.on('open', () => mine.send(JSON.stringify({ t: 'auth', token: target.token })));
    mine.on('ping', () => { alive = true; });
    mine.on('message', raw => {
      if (ws !== mine) return;
      alive = true;
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (frame.t === 'ready') {
        self = frame.deviceId; online = true; attempts = 0;
        epoch = crypto.randomBytes(12).toString('base64url'); sent = 0; sessions.clear();
        announce();
        onSync(); // whatever happened while away
      } else if (frame.t === 'online') {
        devices = Array.isArray(frame.devices) ? frame.devices.filter(device => device.id !== self) : [];
        for (const id of sessions.keys()) if (!devices.some(device => device.id === id)) sessions.delete(id);
        announce();
      } else if (frame.t === 'sync') onSync();
      else if (frame.t === 'msg') receive(frame);
      else if (frame.t === 'hook' && typeof frame.workflowId === 'string') onHook(frame.workflowId, frame.payload);
    });
    mine.on('error', err => console.warn('[Link]', err.message));
    mine.on('close', code => {
      if (ws !== mine) return;
      clearInterval(heartbeat);
      ws = null; online = false; devices = []; sessions.clear();
      announce();
      if (code === 4401 || code === 4402) { target = null; onRefused(code === 4401 ? 'signed-out' : 'plan'); return; }
      if (!target) return;
      // 4409: a second copy of the app holds this device's place. Coming back at
      // once would have the two throw each other out forever.
      const wait = code === 4409 ? 60_000 : RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)];
      retry = setTimeout(open, wait * (0.7 + Math.random() * 0.6)); // a restarted server is not hit by everyone at once
      retry.unref?.();
    });
    // The server pings every 30 s. Silence for longer means a dead connection
    // the system has not noticed, which is what a laptop waking up has.
    alive = true;
    clearInterval(heartbeat);
    heartbeat = setInterval(() => { if (!alive) { mine.terminate(); return; } alive = false; }, HEARTBEAT_MS * 1.5);
    heartbeat.unref?.();
  }

  return {
    start({ url, token, key }) { this.stop(); target = { url, token, box: createBox(key, 'link'), peers: createBox(key, 'peer') }; attempts = 0; open(); },
    stop() {
      target = null;
      clearTimeout(retry); clearInterval(heartbeat);
      const old = ws; ws = null; online = false; devices = []; sessions.clear();
      if (old) { old.removeAllListeners(); old.on('error', () => {}); old.close(); }
    },
    /** For RemoteServer: only worth calling when a phone is listening. */
    get connected() { return online && sessions.size > 0 && phones().length > 0; },
    send(text) { return transmit({ epoch, n: ++sent, m: JSON.parse(text) }); },
    /** @returns {boolean} false when offline. Throws `too-large` rather than lose the connection over it. */
    sendPeer(to, payload) {
      if (!online || ws?.readyState !== WebSocket.OPEN) return false;
      const data = PEER + target.peers.seal(payload, `${self}>${to}`);
      if (data.length > MAX_PEER) throw Object.assign(new Error('Too large to send to the other computer'), { code: 'too-large' });
      ws.send(JSON.stringify({ t: 'msg', to, data }));
      return true;
    },
    state: () => ({ online, devices }),
  };
}

module.exports = { createCloudLink };
