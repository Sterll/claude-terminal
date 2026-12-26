'use strict';
/**
 * The phones that are connected now, whichever way they came: through the
 * account's server (CloudLink) or straight over the Wi-Fi with a PIN
 * (RemoteServer). Both hand over what a phone wrote and a line to answer on.
 *
 * What a phone may ask is PeerHost's business, as for the user's other
 * computers; this is only how it is asked:
 *
 *     computer { type: 'hello', data: { version, ... } }
 *     phone    { type: 'ask', data: { id, op, args } }
 *     computer { type: 'answer', data: { id, ok, result | code, error } }
 *     computer { type: 'event', data: { ev, data } }
 *     phone    { type: 'ping' }  ->  { type: 'pong' }
 */
const VERSION = 2; // what the page checks: it says which side has to be updated

/**
 * @param {object} deps
 * @param {(guest: string, op: string, args: object) => Promise<any>} deps.request
 * @param {() => Promise<object>} deps.about what a phone is told on arrival
 * @param {(guest: string) => void} deps.onGone
 */
function createPhoneGuests({ request, about, onGone }) {
  const lines = new Map(); // guest -> { readyState, send }

  /** @returns {boolean} false when the phone is gone. Throws `too-large`. */
  function write(line, type, data) {
    if (line.readyState !== 1) return false;
    line.send(JSON.stringify({ type, data }));
    return true;
  }
  const failure = err => ({ ok: false, code: err.code || 'failed', error: err.message });

  return {
    async connected(guest, line) {
      if (lines.has(guest)) onGone(guest);
      lines.set(guest, line);
      write(line, 'hello', { version: VERSION, ...(await about()) });
    },
    async message(guest, message, line) {
      if (message?.type === 'ping') { write(line, 'pong'); return; }
      const { id, op, args } = message?.data || {};
      if (message?.type !== 'ask' || typeof id !== 'string' || typeof op !== 'string') return;
      let answer;
      try { answer = { ok: true, result: await request(guest, op, args && typeof args === 'object' ? args : {}) }; }
      catch (err) { answer = failure(err); }
      try { write(line, 'answer', { id, ...answer }); }
      catch (err) { write(line, 'answer', { id, ...failure(err) }); }
    },
    /** `line` when a connection ended: another may already have taken its place. */
    gone(guest, line) {
      if (!lines.has(guest) || (line && lines.get(guest) !== line)) return;
      lines.delete(guest);
      onGone(guest);
    },
    emit(guest, ev, data) {
      const line = lines.get(guest);
      try { return !!line && write(line, 'event', { ev, data }); }
      catch (err) { console.warn(`[Phone] "${ev}" not sent:`, err.message); return false; }
    },
    guests: () => [...lines.keys()],
  };
}

module.exports = { createPhoneGuests, VERSION };
