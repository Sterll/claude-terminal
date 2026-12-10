'use strict';

/**
 * Sessions put on hold until a date (shared/session-wait.js).
 *
 * `~/.claude-terminal/session-waits.json`, keyed by the conversation's CLI
 * session id: a wait belongs to the conversation, not to the tab, so it
 * survives the tab being closed and the app being restarted (a tab's id is
 * regenerated at each launch, a conversation's is not).
 *
 * Set from two places: the tab's menu (the user) and the `session_wait_until`
 * MCP tool (the session itself, through services/SessionWaitGuard.js). This
 * process is the only writer.
 *
 * The clock is here, not in the renderer: a check every 30 s marks each wait
 * whose time has come `dueAt` and tells the windows (`session-wait-due`). A
 * due wait stays in the file until the renderer settles it (the user resumed
 * the conversation, or the app sent its prompt), so a wait that came due while
 * the app was closed, or before its window had loaded, is picked up at the
 * next launch rather than lost. Polling rather than one timer per wait: a
 * machine that slept through the date wakes to a check within 30 s, and a
 * handful of waits costs nothing to scan.
 *
 * Every change is broadcast as `session-waits-changed` with the whole list.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { dataDir } = require('../utils/paths');
const { cleanWait, checkWaitDate } = require('../../shared/session-wait');

const STORE_FILE = path.join(dataDir, 'session-waits.json');
const STORE_VERSION = 1;
const TICK_MS = 30 * 1000;
const MAX_WAITS = 500;

/**
 * @param {object} deps
 * @param {string} deps.storePath
 * @param {() => number} [deps.now]
 * @param {(channel: string, data: any) => void} [deps.broadcast]
 */
function createSessionWaitService({ storePath, now = () => Date.now(), broadcast = () => {} }) {
  /** @type {Map<string, Object>|null} null until loaded */
  let waits = null;
  /** Set when the file exists but cannot be read: nothing is written over it. */
  let loadError = null;
  let queue = Promise.resolve();
  let timer = null;

  function exclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  /** Absent is empty; unreadable is an error that blocks every write, never an empty store. */
  async function load() {
    if (waits) return waits;
    let raw;
    try {
      raw = await fsp.readFile(storePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        waits = new Map();
        return waits;
      }
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      loadError = `Refusing to modify ${path.basename(storePath)}: it is not valid JSON (${err.message})`;
      throw new Error(loadError, { cause: err });
    }
    if (!parsed || typeof parsed.waits !== 'object' || Array.isArray(parsed.waits)) {
      loadError = `Refusing to modify ${path.basename(storePath)}: it has no waits map`;
      throw new Error(loadError);
    }
    waits = new Map();
    for (const raw of Object.values(parsed.waits)) {
      const wait = cleanWait(raw);
      if (wait) waits.set(wait.cliSessionId, wait);
    }
    return waits;
  }

  async function save() {
    if (loadError) throw new Error(loadError);
    const store = { version: STORE_VERSION, waits: Object.fromEntries(waits) };
    await fsp.mkdir(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
    await fsp.rename(tmp, storePath);
  }

  const snapshot = () => [...(waits || new Map()).values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  function changed() {
    broadcast('session-waits-changed', { waits: snapshot() });
  }

  /** Read-modify-write the map; `fn` returns what to answer, and whether anything changed. */
  function mutate(fn) {
    return exclusive(async () => {
      await load();
      const { result, dirty } = fn(waits);
      if (dirty) {
        await save();
        changed();
      }
      return result;
    });
  }

  const api = {
    /** Every wait, soonest first. */
    async list() {
      return exclusive(async () => {
        await load();
        return snapshot();
      });
    },

    /** The wait of one conversation, or null. */
    async get(cliSessionId) {
      return exclusive(async () => {
        await load();
        return waits.get(cliSessionId) || null;
      });
    },

    /**
     * Put a conversation on hold until `until` (see checkWaitDate for the
     * accepted forms), replacing any wait it had.
     * @returns {Promise<{ success: true, wait: Object } | { success: false, error: string }>}
     */
    async set({ cliSessionId, until, reason, prompt, auto, projectId, cwd, title, setBy }) {
      const date = checkWaitDate(until, now());
      if (!date.ok) return { success: false, error: date.error };
      return mutate((map) => {
        const previous = map.get(cliSessionId);
        const wait = cleanWait({
          cliSessionId,
          at: date.at,
          reason,
          prompt,
          // The session sets the date; whether the app resumes on its own is
          // the user's call, so a session's new wait keeps theirs.
          auto: setBy === 'session' ? previous?.auto === true : auto === true,
          projectId: projectId ?? previous?.projectId,
          cwd: cwd ?? previous?.cwd,
          title: title || previous?.title,
          setBy,
          setAt: new Date(now()).toISOString(),
        });
        if (!wait) return { result: { success: false, error: 'invalid' }, dirty: false };
        if (!previous && map.size >= MAX_WAITS) return { result: { success: false, error: 'tooMany' }, dirty: false };
        map.set(wait.cliSessionId, wait);
        return { result: { success: true, wait }, dirty: true };
      });
    },

    /**
     * Change what a wait says without moving it: its title, reason, prompt,
     * or whether it resumes on its own.
     */
    async update(cliSessionId, patch = {}) {
      return mutate((map) => {
        const current = map.get(cliSessionId);
        if (!current) return { result: { success: false, error: 'notFound' }, dirty: false };
        const next = cleanWait({
          ...current,
          ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
          ...(typeof patch.reason === 'string' ? { reason: patch.reason } : {}),
          ...(typeof patch.prompt === 'string' ? { prompt: patch.prompt } : {}),
          ...(typeof patch.auto === 'boolean' ? { auto: patch.auto } : {}),
        });
        if (JSON.stringify(next) === JSON.stringify(current)) return { result: { success: true, wait: current }, dirty: false };
        map.set(cliSessionId, next);
        return { result: { success: true, wait: next }, dirty: true };
      });
    },

    /** Lift a wait: the user resumed, or the app sent its prompt. */
    async clear(cliSessionId) {
      return mutate((map) => {
        const had = map.delete(cliSessionId);
        return { result: { success: true, cleared: had }, dirty: had };
      });
    },

    /** A conversation resumed under a new CLI session id keeps its wait. */
    async rekey(from, to) {
      if (!from || !to || from === to) return { success: false, error: 'invalid' };
      return mutate((map) => {
        const current = map.get(from);
        if (!current) return { result: { success: false, error: 'notFound' }, dirty: false };
        const moved = cleanWait({ ...current, cliSessionId: to });
        if (!moved) return { result: { success: false, error: 'invalid' }, dirty: false };
        map.delete(from);
        map.set(to, moved);
        return { result: { success: true, wait: moved }, dirty: true };
      });
    },

    /**
     * Mark every wait whose time has come, and say so once per wait. Its
     * `dueAt` is what tells a later launch that it already came due.
     * @returns {Promise<Object[]>} the waits that came due on this check
     */
    async tick() {
      const due = await mutate((map) => {
        const t = now();
        const list = [];
        for (const [id, wait] of map) {
          if (wait.dueAt || Date.parse(wait.at) > t) continue;
          const next = { ...wait, dueAt: new Date(t).toISOString() };
          map.set(id, next);
          list.push(next);
        }
        return { result: list, dirty: list.length > 0 };
      });
      // Told once it is on disk: a launch that finds it due already will not
      // be told again, and need not be.
      for (const wait of due) broadcast('session-wait-due', { wait });
      return due;
    },

    start({ intervalMs = TICK_MS } = {}) {
      if (timer) return;
      const run = () => api.tick().catch((e) => console.warn('[SessionWaits] Check failed:', e.message));
      run();
      timer = setInterval(run, intervalMs);
      timer.unref?.();
    },

    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
  return api;
}

function broadcastToWindows(channel, data) {
  try {
    const { BrowserWindow } = require('electron');
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, data);
    }
  } catch {
    // No windows (tests, shutdown): nothing to tell.
  }
}

const service = createSessionWaitService({ storePath: STORE_FILE, broadcast: broadcastToWindows });

module.exports = service;
module.exports.createSessionWaitService = createSessionWaitService;
