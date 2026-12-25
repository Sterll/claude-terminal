'use strict';
/**
 * What two computers of the account say to each other, over the socket
 * `CloudLink` holds: one shows and drives conversations that run on the other.
 *
 * It is sealed with a key of its own (`peer`), derived from the account key. A
 * phone only holds the `link` key, so it can neither read this nor pass for a
 * computer, whatever the server claims about who a frame comes from.
 *
 * The server could also keep a frame and send it again, "allow" included. So
 * the guest (the one that drives) asks for a session with a nonce, the host
 * names it, and both ways every frame carries that name and a number that only
 * goes up. Both computers can be guest and host of each other at once, hence
 * the role in every frame:
 *
 *     guest { r: 'g', hi: nonce }
 *     host  { r: 'h', hello: nonce, sid }
 *     guest { r: 'g', sid, n, m: { id, op, args } }
 *     host  { r: 'h', sid, n, m: { re: id, ok, result | code, error } }
 *     host  { r: 'h', sid, n, m: { ev, data } }
 *     host  { r: 'h', again: true }       (unknown session: say hi again)
 */
const crypto = require('crypto');

const REQUEST_MS = 30_000;
const HELLO_MS = 10_000;
const nonce = () => crypto.randomBytes(12).toString('base64url');
const failure = (code, message) => Object.assign(new Error(message), { code });

/**
 * @param {object} deps
 * @param {(to: string, payload: object) => boolean} deps.transmit false when offline, throws `too-large`
 * @param {(from: string, op: string, args: object) => Promise<any>} deps.onRequest as host
 * @param {(from: string, ev: string, data: any) => void} deps.onEvent as guest
 * @param {(id: string) => void} deps.onUp as guest: this host answered
 * @param {(id: string) => void} deps.onDown as guest: it went away, or its session did
 * @param {(id: string) => void} deps.onGone as host: this guest went away
 */
function createPeerLink({ transmit, onRequest, onEvent, onUp, onDown, onGone, requestMs = REQUEST_MS, helloMs = HELLO_MS }) {
  const hosts = new Map(); // device id -> { link, asked, sid, last, sent, pending, timer }
  const guests = new Map(); // device id -> { link, sid, last, sent }
  let present = new Map(); // computers online: id -> link

  // ── As guest ──

  function greet(id) {
    const host = hosts.get(id);
    if (!host) return;
    lose(id, host);
    host.asked = nonce();
    transmit(id, { r: 'g', hi: host.asked });
    // A frame can be lost while the other computer is reconnecting. One that
    // never answers runs a version without this: asked again, but rarely.
    host.tries = (host.tries || 0) + 1;
    host.timer = setTimeout(() => greet(id), helloMs * Math.min(host.tries, 30));
    host.timer.unref?.();
  }
  function lose(id, host) {
    clearTimeout(host.timer);
    const was = host.sid;
    host.sid = null;
    for (const waiting of [...host.pending.values()]) waiting(failure('offline', 'This computer is not connected'));
    if (was) onDown(id);
  }

  function fromHost(id, inner) {
    const host = hosts.get(id);
    if (!host) return;
    if (typeof inner.hello === 'string') {
      if (!host.asked || inner.hello !== host.asked || typeof inner.sid !== 'string') return; // an old answer, sent again
      clearTimeout(host.timer);
      Object.assign(host, { asked: null, sid: inner.sid, last: 0, sent: 0, tries: 0 });
      onUp(id);
      return;
    }
    if (inner.again) { if (host.sid) greet(id); return; }
    if (!host.sid || inner.sid !== host.sid || !Number.isInteger(inner.n) || inner.n <= host.last) return;
    host.last = inner.n;
    const m = inner.m || {};
    if (typeof m.ev === 'string') { onEvent(id, m.ev, m.data); return; }
    host.pending.get(m.re)?.(m.ok ? null : failure(m.code || 'failed', m.error || 'The other computer refused'), m.result);
  }

  function request(id, op, args = {}) {
    return new Promise((resolve, reject) => {
      const host = hosts.get(id);
      if (!host?.sid) { reject(failure('offline', 'This computer is not connected')); return; }
      const key = nonce();
      const timer = setTimeout(() => host.pending.get(key)?.(failure('timeout', 'The other computer did not answer')), requestMs);
      host.pending.set(key, (err, result) => {
        clearTimeout(timer); host.pending.delete(key);
        if (err) reject(err); else resolve(result);
      });
      try {
        if (!transmit(id, { r: 'g', sid: host.sid, n: ++host.sent, m: { id: key, op, args } })) host.pending.get(key)(failure('offline', 'This computer is not connected'));
      } catch (err) { host.pending.get(key)?.(err); }
    });
  }

  // ── As host ──

  function reply(id, guest, m) {
    if (guests.get(id) !== guest) return false; // that session is over
    return transmit(id, { r: 'h', sid: guest.sid, n: ++guest.sent, m });
  }

  function fromGuest(id, inner) {
    if (typeof inner.hi === 'string') {
      if (guests.has(id)) onGone(id);
      const guest = { link: present.get(id), sid: nonce(), last: 0, sent: 0 };
      guests.set(id, guest);
      transmit(id, { r: 'h', hello: inner.hi, sid: guest.sid });
      return;
    }
    const guest = guests.get(id);
    if (!guest || inner.sid !== guest.sid) { transmit(id, { r: 'h', again: true }); return; }
    if (!Number.isInteger(inner.n) || inner.n <= guest.last) { console.warn('[Peer] Refused a repeated frame'); return; }
    guest.last = inner.n;
    const { id: re, op, args } = inner.m || {};
    if (typeof re !== 'string' || typeof op !== 'string') return;
    const answer = m => {
      try { reply(id, guest, { re, ...m }); }
      catch (err) { reply(id, guest, { re, ok: false, code: err.code || 'failed', error: err.message }); }
    };
    Promise.resolve()
      .then(() => onRequest(id, op, args && typeof args === 'object' ? args : {}, m => reply(id, guest, m)))
      .then(result => answer({ ok: true, result }), err => answer({ ok: false, code: err.code || 'failed', error: err.message }));
  }

  return {
    /** What opened with the peer key. `from` is authenticated by the seal. */
    receive(from, inner) {
      if (inner?.r === 'g') fromGuest(from, inner);
      else if (inner?.r === 'h') fromHost(from, inner);
    },
    /** The computers online now. `link` changes when one reconnects: what was agreed with it is gone. */
    present(computers) {
      present = new Map(computers.map(({ id, link }) => [id, link]));
      for (const [id, guest] of [...guests]) if (present.get(id) !== guest.link) { guests.delete(id); onGone(id); }
      for (const [id, host] of [...hosts]) if (present.get(id) !== host.link) { lose(id, host); hosts.delete(id); }
      for (const [id, link] of present) if (!hosts.has(id)) { hosts.set(id, { link, asked: null, sid: null, last: 0, sent: 0, pending: new Map(), timer: null }); greet(id); }
    },
    request,
    /** To one guest. Quietly nothing when it is gone, or when one event is too large to pass. */
    emit(id, ev, data) {
      const guest = guests.get(id);
      if (!guest) return false;
      try { return reply(id, guest, { ev, data }); }
      catch (err) { console.warn(`[Peer] "${ev}" not sent:`, err.message); return false; }
    },
    guests: () => [...guests.keys()],
    up: id => !!hosts.get(id)?.sid,
  };
}

module.exports = { createPeerLink };
