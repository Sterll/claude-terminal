/**
 * The line to the user's computer, whichever way: through the account's server
 * (link.js) or straight over the Wi-Fi with a PIN. Above it, both are the same:
 * `ask` something, and hear events.
 */
import { AccountLink } from './link.js';

const VERSION = 2; // src/main/services/PhoneGuests.js
const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15_000];
const ASK_MS = 30_000;
const PING_MS = 20_000;
const CLOSED = 'closed', WAITING = 'waiting', OPEN = 'open';
const failure = (code, message = code) => Object.assign(new Error(message), { code });

const stored = {
  get account() { try { return JSON.parse(localStorage.getItem('ct-account')); } catch { return null; } },
  set account(value) { if (value) localStorage.setItem('ct-account', JSON.stringify(value)); else localStorage.removeItem('ct-account'); },
  get lan() { return localStorage.getItem('ct-lan'); },
  set lan(value) { if (value) localStorage.setItem('ct-lan', value); else localStorage.removeItem('ct-lan'); },
};

/**
 * @param {object} handlers
 * @param {(state: object) => void} handlers.onState
 * @param {(hello: object) => void} handlers.onHello
 * @param {(ev: string, data: any) => void} handlers.onEvent
 */
export function createConnection({ onState, onHello, onEvent }) {
  const pending = new Map(); // id -> { resolve, reject, timer }
  const state = { phase: 'start', status: CLOSED, computers: [], computer: null, mismatch: null, problem: null, via: null };
  let settled = false; // a computer answered since the page is open
  let socket = null, retry = null, attempts = 0, ping = null, quiet = false, serial = 0;

  const tell = change => { Object.assign(state, change); onState({ ...state }); };
  const drop = code => { for (const { reject, timer } of [...pending.values()]) { clearTimeout(timer); reject(failure(code)); } pending.clear(); };

  function receive(text) {
    quiet = false;
    let message;
    try { message = JSON.parse(text); } catch { return; }
    const { type, data } = message;
    if (type === 'hello') {
      attempts = 0; settled = true;
      if (data?.version !== VERSION) { tell({ status: OPEN, mismatch: (data?.version || 1) < VERSION ? 'app' : 'page' }); return; }
      onHello(data);
      tell({ status: OPEN, mismatch: null });
    } else if (type === 'answer') {
      const waiting = pending.get(data?.id);
      if (!waiting) return;
      pending.delete(data.id); clearTimeout(waiting.timer);
      if (data.ok) waiting.resolve(data.result); else waiting.reject(failure(data.code || 'failed', data.error));
    } else if (type === 'event') onEvent(data.ev, data.data);
  }

  function connect() {
    clearTimeout(retry);
    const { account, lan } = stored;
    if (!account && !lan) { tell({ phase: 'pair', status: CLOSED }); return; }
    const via = account ? 'account' : 'lan';
    tell({ phase: 'in', via, status: WAITING });
    const mine = account
      ? AccountLink.connect({
        origin: location.origin, token: account.token, key: account.key, computer: account.computer, stay: settled,
        onComputers(computers, current) {
          if (socket !== mine && socket) return;
          if (current && current !== stored.account?.computer) stored.account = { ...stored.account, computer: current };
          // Another computer, or the same one back: what was asked of it is lost.
          if (mineReady() !== 1) { drop('offline'); }
          tell({ computers, computer: computers.find(entry => entry.id === current) || null, status: mineReady() === 1 ? state.status : WAITING, reached: true });
        },
      })
      : new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(lan)}`);
    const mineReady = () => (via === 'account' ? mine?.readyState : mine.readyState);
    socket = mine;
    mine.onmessage = event => { if (socket === mine) receive(event.data); };
    mine.onclose = ({ code }) => {
      if (socket !== mine) return;
      clearInterval(ping); drop('offline'); socket = null;
      // 4401: this phone's access is gone. 4403: sent away from the computer.
      if (code === 4401 || code === 4403) { forget(); tell({ phase: 'pair', status: CLOSED, problem: via === 'account' ? 'removed' : null }); return; }
      tell({ status: WAITING, ...(via === 'account' ? { computers: [], computer: null, reached: false } : {}) });
      retry = setTimeout(connect, RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)]);
    };
    // A phone changing networks keeps a socket that looks alive and says
    // nothing. The account's link checks for itself.
    clearInterval(ping); quiet = false;
    if (via === 'lan') ping = setInterval(() => {
      if (mine.readyState !== 1) return;
      if (quiet) { mine.close(); mine.onclose({ code: 4000 }); return; }
      quiet = true; mine.send(JSON.stringify({ type: 'ping' }));
    }, PING_MS);
  }
  function forget() { stored.account = null; stored.lan = null; }

  return {
    start: connect,
    get state() { return state; },
    supported: () => AccountLink.supported(),
    readLink: text => AccountLink.parse(text),
    /** @returns {Promise<'account'|'lan'>} who serves this page */
    async kind() {
      try { return (await (await fetch('/health', { cache: 'no-store' })).json()).app === 'claude-terminal' ? 'account' : 'lan'; } catch { return 'lan'; }
    },
    async pair({ code, key }) {
      const agent = navigator.userAgent;
      const name = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? (/;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?\)/.exec(agent)?.[1]?.replace(/^K$/, '') || 'Android') : 'Web';
      const token = await AccountLink.claim({ origin: location.origin, code, name, platform: name });
      stored.account = { token, key, computer: null }; stored.lan = null;
      tell({ problem: null });
      connect();
    },
    async enterPin(pin) {
      const response = await fetch('/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) }).catch(() => { throw failure('offline'); });
      if (!response.ok) throw failure('pin');
      stored.lan = (await response.json()).token;
      connect();
    },
    choose(id) { drop('offline'); tell({ status: WAITING }); socket?.choose?.(id); },
    leave() { forget(); const old = socket; socket = null; clearTimeout(retry); clearInterval(ping); old?.close(); drop('offline'); tell({ phase: 'pair', status: CLOSED, computers: [], computer: null, via: null, problem: null }); },
    /** The page is on screen again, or the network is back: do not wait for the next try. */
    wake() { if (state.phase === 'in' && !socket) { attempts = 0; connect(); } },
    ask(op, args = {}, ms = ASK_MS) {
      return new Promise((resolve, reject) => {
        if (state.status !== OPEN || socket?.readyState !== 1) { reject(failure('offline')); return; }
        const id = `${Date.now().toString(36)}-${++serial}`;
        pending.set(id, { resolve, reject, timer: setTimeout(() => { pending.delete(id); reject(failure('timeout')); }, ms) });
        try { socket.send(JSON.stringify({ type: 'ask', data: { id, op, args } })); }
        catch { clearTimeout(pending.get(id).timer); pending.delete(id); reject(failure('offline')); }
      });
    },
  };
}
export { CLOSED, WAITING, OPEN };
