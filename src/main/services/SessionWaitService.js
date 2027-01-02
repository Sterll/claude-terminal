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
 *
 * The same file keeps each conversation's scheduled jobs (shared/session-cron.js),
 * the CLI's CronCreate answered by the app rather than held in the memory of
 * one CLI process. They share the clock: a job whose time has come is marked
 * `dueAt` and told once (`session-cron-due`), and stays due until the renderer
 * says its prompt went in (`cronFired`), so one that came due while the app was
 * closed fires at the next launch. A recurring job that missed several runs
 * fires once, then goes on from the next one.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { dataDir } = require('../utils/paths');
const { cleanWait, checkWaitDate } = require('../../shared/session-wait');
const C = require('../../shared/session-cron');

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
  /** @type {Map<string, Object>} scheduled jobs, by id; loaded with the waits */
  let crons = new Map();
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
    if (parsed.crons != null && (typeof parsed.crons !== 'object' || Array.isArray(parsed.crons))) {
      loadError = `Refusing to modify ${path.basename(storePath)}: its crons are not a map`;
      throw new Error(loadError);
    }
    waits = new Map();
    for (const raw of Object.values(parsed.waits)) {
      const wait = cleanWait(raw);
      if (wait) waits.set(wait.cliSessionId, wait);
    }
    // Absent in a file written before jobs existed: none.
    crons = new Map();
    for (const raw of Object.values(parsed.crons || {})) {
      const job = C.cleanCron(raw);
      if (job) crons.set(job.id, job);
    }
    return waits;
  }

  async function save() {
    if (loadError) throw new Error(loadError);
    const store = { version: STORE_VERSION, waits: Object.fromEntries(waits), crons: Object.fromEntries(crons) };
    await fsp.mkdir(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
    await fsp.rename(tmp, storePath);
  }

  const snapshot = () => [...(waits || new Map()).values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const cronSnapshot = () => [...crons.values()].sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt));

  function changed() {
    broadcast('session-waits-changed', { waits: snapshot(), crons: cronSnapshot() });
  }

  /** Read-modify-write the maps; `fn` returns what to answer, and whether anything changed. */
  function mutate(fn) {
    return exclusive(async () => {
      await load();
      const { result, dirty } = fn(waits, crons);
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
    async set({ cliSessionId, until, reason, prompt, auto, kind, projectId, cwd, title, setBy }) {
      const date = checkWaitDate(until, now());
      if (!date.ok) return { success: false, error: date.error };
      return mutate((map) => {
        const previous = map.get(cliSessionId);
        // A limit's reset never takes the place of a date someone chose.
        if (kind === 'limit' && previous && previous.kind !== 'limit') return { result: { success: false, error: 'hasWait' }, dirty: false };
        const wait = cleanWait({
          cliSessionId,
          at: date.at,
          reason,
          prompt,
          // The session sets the date; whether the app resumes on its own is
          // the user's call, so a session's new wait keeps theirs.
          // Not the one a limit set, which was the app's.
          auto: setBy === 'session' ? previous?.auto === true && previous.kind !== 'limit' : auto === true,
          kind,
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
     * or whether it resumes on its own. A title also goes on the
     * conversation's jobs: it is the name a closed tab comes back under, for
     * a job that reopens it as for a wait.
     */
    async update(cliSessionId, patch = {}) {
      return mutate((map, jobs) => {
        let titled = 0;
        if (typeof patch.title === 'string') {
          for (const [id, job] of jobs) {
            if (job.cliSessionId !== cliSessionId || job.title === patch.title) continue;
            const next = C.cleanCron({ ...job, title: patch.title });
            if (!next) continue;
            jobs.set(id, next);
            titled++;
          }
        }
        const current = map.get(cliSessionId);
        if (!current) {
          if (titled) return { result: { success: true, wait: null, crons: titled }, dirty: true };
          const hasJobs = [...jobs.values()].some((j) => j.cliSessionId === cliSessionId);
          return hasJobs && typeof patch.title === 'string'
            ? { result: { success: true, wait: null, crons: 0 }, dirty: false }
            : { result: { success: false, error: 'notFound' }, dirty: false };
        }
        const next = cleanWait({
          ...current,
          ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
          ...(typeof patch.reason === 'string' ? { reason: patch.reason } : {}),
          ...(typeof patch.prompt === 'string' ? { prompt: patch.prompt } : {}),
          ...(typeof patch.auto === 'boolean' ? { auto: patch.auto } : {}),
        });
        if (JSON.stringify(next) === JSON.stringify(current)) return { result: { success: true, wait: current }, dirty: titled > 0 };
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

    /** A conversation resumed under a new CLI session id keeps its wait and its jobs. */
    async rekey(from, to) {
      if (!from || !to || from === to) return { success: false, error: 'invalid' };
      return mutate((map, jobs) => {
        let movedJobs = 0;
        for (const [id, job] of jobs) {
          if (job.cliSessionId !== from) continue;
          const next = C.cleanCron({ ...job, cliSessionId: to });
          if (!next) continue;
          jobs.set(id, next);
          movedJobs++;
        }
        const current = map.get(from);
        const moved = current ? cleanWait({ ...current, cliSessionId: to }) : null;
        if (moved) {
          map.delete(from);
          map.set(to, moved);
        }
        if (!moved && !movedJobs) return { result: { success: false, error: current ? 'invalid' : 'notFound' }, dirty: false };
        return { result: { success: true, wait: moved, crons: movedJobs }, dirty: true };
      });
    },

    /** Every scheduled job, soonest first. */
    async listCrons() {
      return exclusive(async () => {
        await load();
        return cronSnapshot();
      });
    },

    /**
     * Schedule a job for a conversation: its prompt is sent into it at each
     * match of `cron` (local time), or at the next one only (`recurring: false`).
     * @returns {Promise<{ success: true, job: Object } | { success: false, error: string }>}
     */
    async addCron({ cliSessionId, cron, prompt, recurring, projectId, cwd, title }) {
      const expr = typeof cron === 'string' ? cron.trim().replace(/\s+/g, ' ') : '';
      const next = C.nextFire(expr, now());
      if (!next.ok) return { success: false, error: next.error };
      return mutate((map, jobs) => {
        const mine = [...jobs.values()].filter((j) => j.cliSessionId === cliSessionId);
        if (mine.length >= C.MAX_PER_SESSION) return { result: { success: false, error: 'tooManyHere' }, dirty: false };
        if (jobs.size >= C.MAX_JOBS) return { result: { success: false, error: 'tooMany' }, dirty: false };
        let id = C.newCronId();
        while (jobs.has(id)) id = C.newCronId();
        const t = now();
        const job = C.cleanCron({
          id,
          cliSessionId,
          cron: expr,
          prompt,
          recurring: recurring !== false,
          nextAt: next.at,
          createdAt: new Date(t).toISOString(),
          expiresAt: new Date(t + C.RECURRING_TTL_MS).toISOString(),
          projectId,
          cwd,
          title: title || map.get(cliSessionId)?.title || mine[0]?.title,
        });
        if (!job) return { result: { success: false, error: 'invalid' }, dirty: false };
        jobs.set(id, job);
        return { result: { success: true, job }, dirty: true };
      });
    },

    /**
     * Delete a job. Given a conversation, only one of its own: a session
     * cannot cancel another's.
     */
    async deleteCron(id, { cliSessionId } = {}) {
      return mutate((map, jobs) => {
        const job = jobs.get(id);
        if (!job || (cliSessionId && job.cliSessionId !== cliSessionId)) {
          return { result: { success: false, error: 'notFound' }, dirty: false };
        }
        jobs.delete(id);
        return { result: { success: true, job }, dirty: true };
      });
    },

    /**
     * A due job's prompt went into its conversation (or was skipped, its tab
     * being closed): a one-shot job is done, a recurring one goes on from the
     * next match. `dueAt` names the occurrence, so a late answer about an
     * earlier one cannot move a job that came due again since.
     */
    async cronFired(id, dueAt) {
      return mutate((map, jobs) => {
        const job = jobs.get(id);
        if (!job || !job.dueAt || (dueAt && job.dueAt !== dueAt)) return { result: { success: false, error: 'notFound' }, dirty: false };
        const next = job.recurring ? C.nextFire(job.cron, now()) : null;
        if (!next?.ok || (job.expiresAt && Date.parse(next.at) > Date.parse(job.expiresAt))) {
          jobs.delete(id);
          return { result: { success: true, done: true }, dirty: true };
        }
        const moved = { ...job, nextAt: next.at, dueAt: null };
        jobs.set(id, moved);
        return { result: { success: true, job: moved }, dirty: true };
      });
    },

    /**
     * Mark every wait whose time has come, and say so once per wait. Its
     * `dueAt` is what tells a later launch that it already came due.
     * @returns {Promise<Object[]>} the waits that came due on this check
     */
    async tick() {
      const { due, dueJobs } = await mutate((map, jobs) => {
        const t = now();
        const stamp = new Date(t).toISOString();
        const list = [];
        for (const [id, wait] of map) {
          if (wait.dueAt || Date.parse(wait.at) > t) continue;
          const next = { ...wait, dueAt: stamp };
          map.set(id, next);
          list.push(next);
        }
        const jobList = [];
        let expired = 0;
        for (const [id, job] of jobs) {
          if (job.dueAt) continue;
          if (Date.parse(job.nextAt) > t) {
            // A recurring job past its last day goes, unless a run is still owed.
            if (job.expiresAt && Date.parse(job.expiresAt) <= t) {
              jobs.delete(id);
              expired++;
            }
            continue;
          }
          const next = { ...job, dueAt: stamp };
          jobs.set(id, next);
          jobList.push(next);
        }
        return { result: { due: list, dueJobs: jobList }, dirty: list.length > 0 || jobList.length > 0 || expired > 0 };
      });
      // Told once it is on disk: a launch that finds it due already will not
      // be told again, and need not be.
      for (const wait of due) broadcast('session-wait-due', { wait });
      for (const job of dueJobs) broadcast('session-cron-due', { job });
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
