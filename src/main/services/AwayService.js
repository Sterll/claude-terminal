/**
 * Whether the user is away from this computer.
 *
 * They say so with the titlebar's switch, or let the app decide (`awayAuto`:
 * the session locked, or nobody at the keyboard for ten minutes). Either way
 * it ends on its own once they are back at work here (shared/away.js). While
 * it lasts, a chat session puts its questions aside and carries on
 * (services/AwayGuard.js), unless they have the page open on a phone, and the
 * phones are notified at once.
 *
 * Kept in `away.json`, so an update that restarts the app in the night does
 * not bring the user back. A file that cannot be read means "here": that is
 * how the app works without this.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { look, HERE } = require('../../shared/away');

const LOOK_MS = 5000;

/**
 * @param {object} deps
 * @param {string} deps.file
 * @param {() => { idle: number, locked: boolean }} deps.presence
 * @param {() => boolean} deps.auto whether the app may decide that the user left
 * @param {(state: object) => void} [deps.broadcast]
 * @param {() => number} [deps.now]
 */
function createAwayService({ file, presence, auto, broadcast = () => {}, now = () => Date.now() }) {
  let state = null;
  let timer = null;
  let onPhone = () => false;

  function load() {
    if (state) return;
    state = HERE;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.on === true && Number.isFinite(saved.since)) {
        state = { ...HERE, on: true, by: saved.by === 'auto' ? 'auto' : 'user', since: saved.since, left: saved.left === true };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[Away] Not read, the user counts as here:', err.message);
    }
  }

  function save() {
    const { on, by, since, left } = state;
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ on, by, since, left }));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.warn('[Away] Not saved:', err.message);
    }
  }

  const publicState = () => ({ on: state.on, by: state.by, since: state.since });

  function become(next) {
    if (next === state) return;
    const before = state;
    state = next;
    if (next.on !== before.on || next.left !== before.left) save();
    // `after` is how long they were gone, for the summary on their return.
    if (next.on !== before.on) broadcast({ ...publicState(), ...(before.on ? { after: now() - before.since } : {}) });
  }

  function tick() {
    load();
    try {
      become(look(state, { ...presence(), now: now(), auto: !state.on && auto() }));
    } catch (err) {
      console.warn('[Away] Presence not read:', err.message);
    }
  }

  return {
    get() { load(); return publicState(); },
    isAway() { load(); return state.on; },
    /** Away, and not looking at the page on a phone either: a question would wait. */
    isUnreachable() { load(); return state.on && !onPhone(); },
    /** @param {() => boolean} fn whether a phone shows the page right now */
    setOnPhone(fn) { onPhone = fn; },
    /** The user's own switch. */
    set(on) {
      load();
      if (!!on !== state.on) become(on ? { ...HERE, on: true, by: 'user', since: now() } : HERE);
      return publicState();
    },
    tick,
    start() {
      if (timer) return;
      load();
      timer = setInterval(tick, LOOK_MS);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

function presence() {
  const { powerMonitor } = require('electron');
  return { idle: powerMonitor.getSystemIdleTime(), locked: powerMonitor.getSystemIdleState(60) === 'locked' };
}

function autoEnabled() {
  const { settingsFile } = require('../utils/paths');
  try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).awayAuto === true; } catch { return false; }
}

function broadcast(state) {
  for (const win of require('electron').BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('away-changed', state);
  }
}

const service = createAwayService({
  file: path.join(require('../utils/paths').dataDir, 'away.json'),
  presence,
  auto: autoEnabled,
  broadcast,
});

module.exports = Object.assign(service, { createAwayService });
