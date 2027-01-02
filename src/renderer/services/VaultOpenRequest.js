/**
 * "Open this note" requests for the Notes screen (`ct-vault-open`).
 *
 * The @vault palette source and the session brief's "Save to daily note" both
 * click the Notes tab and dispatch the event right behind it. The screen is a
 * lazy chunk: the first time, its code is still being fetched when the event
 * fires, and a listener living in the panel would miss it. So the listener is
 * here, in the startup bundle, and the last request waits until the screen
 * asks for it.
 */

'use strict';

const EVENT = 'ct-vault-open';

let waiting = null;
let handler = null;
let listening = false;

function onEvent(event) {
  const path = event.detail?.path;
  if (typeof path !== 'string' || !path) return;
  if (handler) handler(path);
  else waiting = path;
}

/** Called once at startup, by renderer.js. */
function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener(EVENT, onEvent);
}

/**
 * Hand requests to the mounted screen, starting with the one that came before
 * it was there.
 * @param {(path: string) => void} fn
 * @returns {() => void} stop: the next request waits again
 */
function subscribe(fn) {
  handler = fn;
  if (waiting) {
    const path = waiting;
    waiting = null;
    fn(path);
  }
  return () => { if (handler === fn) handler = null; };
}

module.exports = { listen, subscribe };
