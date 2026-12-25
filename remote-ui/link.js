/**
 * How this phone reaches the user's computer from anywhere: through the
 * account's server, which passes sealed frames along and can read none of them.
 *
 * The other end is src/main/services/CloudLink.js, the box format is
 * src/shared/cloud-crypto.js. What `connect` returns looks like a WebSocket, so
 * app.js drives it exactly as it drives the one of the local network.
 */
const AccountLink = (() => {
  const GZIP_FROM = 1024;
  const PING_MS = 25_000;
  const HELLO_MS = 10_000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const toBase64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(text); };
  const fromBase64 = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  const nonce = () => toBase64(crypto.getRandomValues(new Uint8Array(12)));
  const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

  /** Browsers only offer cryptography to pages served over https (or localhost). */
  const supported = () => typeof crypto !== 'undefined' && !!crypto.subtle && typeof DecompressionStream !== 'undefined';

  async function createBox(key) {
    const base = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveKey']);
    const secret = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode('claude-terminal/link') },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const using = (iv, context) => ({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) });
    return {
      async seal(value, context) {
        const json = encoder.encode(JSON.stringify(value));
        const packed = json.length >= GZIP_FROM;
        const body = packed ? await through(json, new CompressionStream('gzip')) : json;
        const plain = new Uint8Array(body.length + 1);
        plain[0] = packed ? 1 : 0; plain.set(body, 1);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = new Uint8Array(await crypto.subtle.encrypt(using(iv, context), secret, plain));
        const out = new Uint8Array(12 + sealed.length);
        out.set(iv); out.set(sealed, 12);
        return toBase64(out);
      },
      async open(text, context) {
        const raw = fromBase64(text);
        const plain = new Uint8Array(await crypto.subtle.decrypt(using(raw.subarray(0, 12), context), secret, raw.subarray(12)));
        const body = plain.subarray(1);
        return JSON.parse(decoder.decode(plain[0] === 1 ? await through(body, new DecompressionStream('gzip')) : body));
      },
    };
  }

  /** @returns {{ code: string, key: string }|null} from a device link, or just the end of its address */
  function parse(text) {
    const match = /#pair=([\w-]+)\.([\w-]{22})$/.exec(String(text || '').trim());
    return match ? { code: match[1], key: match[2] } : null;
  }

  /** Trades the one-time code for this phone's own access. Throws with `code` set. */
  async function claim({ origin, code, name, platform }) {
    let response;
    try {
      response = await fetch(`${origin}/v2/pair/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name, platform, kind: 'phone' }) });
    } catch { throw Object.assign(new Error('offline'), { code: 'offline' }); }
    const json = await response.json().catch(() => ({}));
    if (!response.ok || !json.token) throw Object.assign(new Error(json.error || 'refused'), { code: json.code || 'server' });
    return json.token;
  }

  /**
   * @param {object} options
   * @param {string} options.origin @param {string} options.token @param {string} options.key base64url
   * @param {string|null} [options.computer] the one used last
   * @param {(computers: {id: string, name: string}[], current: string|null) => void} [options.onComputers]
   */
  function connect({ origin, token, key, computer = null, onComputers = () => {} }) {
    const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/relay`);
    const boxing = createBox(fromBase64(key));
    let self = null, computers = [], current = null, session = null, asked = null, waiting = false, closed = false;
    let inbox = Promise.resolve(), outbox = Promise.resolve();
    let ping = null, helloTimer = null;

    const socket = {
      readyState: 0, // 1 once a computer answered, back to 0 while it is away
      onopen: null, onmessage: null, onclose: null, onerror: null,
      send(text) {
        if (!session) throw new Error('No computer to send to');
        post({ sid: session.sid, n: ++session.sent, m: JSON.parse(text) });
      },
      close() { finish(1000, ''); try { ws.close(); } catch { /* already closed */ } },
      /** Talk to another computer of the account. */
      choose(id) { if (id === current?.id || !computers.some(entry => entry.id === id)) return; current = computers.find(entry => entry.id === id); greet(); onComputers(computers, current.id); },
    };

    function finish(code, reason) {
      if (closed) return;
      closed = true; session = null; socket.readyState = 3;
      clearInterval(ping); clearTimeout(helloTimer);
      if (socket.onclose) socket.onclose({ code, reason });
    }
    /** Sealing takes a moment: one at a time, or two messages could swap places. */
    function post(payload) {
      const to = current?.id;
      if (!to) return;
      outbox = outbox.then(async () => {
        const data = await (await boxing).seal(payload, `${self}>${to}`);
        if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'msg', to, data }));
      }).catch(err => { console.warn('[Link] could not send:', err?.message || err); });
    }
    function greet() {
      session = null; socket.readyState = 0;
      asked = nonce();
      post({ hi: asked });
      // A frame can be lost while the computer itself is reconnecting.
      clearTimeout(helloTimer);
      helloTimer = setTimeout(() => { if (!closed && !session && current) greet(); }, HELLO_MS);
    }
    function present(list) {
      const next = list.filter(entry => entry.kind === 'desktop').map(({ id, name, link }) => ({ id, name, link }));
      const target = next.find(entry => entry.id === (current?.id || computer)) || next[0] || null;
      // `link` changes when a computer reconnects: what was agreed with it is gone.
      const same = target && current && target.id === current.id && target.link === current.link;
      computers = next; current = target;
      if (!target) { session = null; socket.readyState = 0; clearTimeout(helloTimer); }
      else if (!same) greet();
      onComputers(computers, current?.id || null);
    }
    async function receive(frame) {
      if (!current || frame.from !== current.id) return;
      let inner;
      try { inner = await (await boxing).open(frame.data, `${frame.from}>${frame.to ? self : '*'}`); }
      catch { console.warn('[Link] dropped a frame that does not open with the account key'); return; }
      if (closed || frame.from !== current?.id) return;
      if (typeof inner.hello === 'string') {
        if (inner.hello !== asked) return; // an old answer, sent again
        asked = null; clearTimeout(helloTimer);
        session = { sid: inner.sid, epoch: inner.epoch, last: inner.n, sent: 0 };
        socket.readyState = 1;
        if (socket.onopen) socket.onopen();
        return;
      }
      if (inner.again) { if (session) greet(); return; }
      if (!session || inner.epoch !== session.epoch || !Number.isInteger(inner.n) || inner.n <= session.last) return;
      session.last = inner.n;
      if (socket.onmessage) socket.onmessage({ data: JSON.stringify(inner.m) });
    }

    ws.onopen = () => {
      ws.send(JSON.stringify({ t: 'auth', token }));
      ping = setInterval(() => {
        if (waiting) { finish(4000, 'no answer'); try { ws.close(); } catch { /* already closed */ } return; }
        waiting = true;
        ws.send(JSON.stringify({ t: 'ping' }));
      }, PING_MS);
    };
    ws.onmessage = event => {
      waiting = false;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame.t === 'ready') self = frame.deviceId;
      else if (frame.t === 'online') inbox = inbox.then(() => present(frame.devices || []));
      else if (frame.t === 'msg') inbox = inbox.then(() => receive(frame)).catch(err => { console.warn('[Link]', err?.message || err); });
    };
    ws.onerror = event => { if (socket.onerror) socket.onerror(event); };
    ws.onclose = event => finish(event.code, event.reason);
    return socket;
  }

  return { supported, parse, claim, connect };
})();

if (typeof module !== 'undefined') module.exports = AccountLink;
