/**
 * Idle compaction: keep a conversation that sits idle from re-reading its whole
 * history at twice the input price when it wakes up.
 *
 * The CLI caches the prompt with a one-hour TTL. A session left alone for more
 * than an hour loses that cache, and the first call after the pause writes the
 * whole context back into it, at twice the input price. On a 500k conversation
 * on Opus that one call costs as much as ~40 ordinary turns. Measured on this
 * machine over ten days: 283 such cold resumes, median 420k tokens, about
 * 28 points of a weekly Ultra quota. A third of them were not even started by
 * the user but by the CLI itself, waking the session with a
 * `<task-notification>` when a background task finished while it slept, which
 * the app never sees before it goes out.
 *
 * Two moves, both measured on the shipped CLI (0.3.322) before being built:
 *
 *  - Before the cache expires, at 54 minutes of inactivity, the conversation
 *    runs the CLI's own `/compact`. On a warm cache that call reads the history
 *    from the cache (0.05x the input price on Opus 5.5) instead of writing it
 *    (2x): measured 193.6k read and 3k written for a 196.6k context, and the
 *    same on a session resumed in a new process, so a tab put to sleep can be
 *    compacted too. The process and its background tasks are kept, which is
 *    the only answer to a task-notification waking the session later: by then
 *    its context is small.
 *  - When the cache is already cold (the app was closed, the Mac restarted,
 *    the tab was busy at 54 minutes), the message that would wake the session
 *    is held while Haiku summarizes the transcript from outside, with prompt
 *    caching off (ChatService.writeHandoffSummary, as for an account switch),
 *    and a new session opens on that summary with the message in the same
 *    prompt. A session whose background tasks are still running cannot be
 *    replaced, or they would be orphaned: it is compacted in place instead.
 *
 * Neither runs below MIN_COMPACT_TOKENS, where re-reading costs less than a
 * summary, nor in the middle of a turn: a running turn, a question or a
 * permission waiting on the user, a message already queued.
 */

'use strict';

/** The CLI's prompt cache TTL. */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** When an idle conversation is compacted, on a cache that is still warm. */
const WARM_COMPACT_AFTER_MS = 54 * 60 * 1000;
/**
 * The last moment a warm compaction may start. The cache is read when the
 * request reaches the API, a few seconds after the start (a resumed session
 * spawns its CLI first): past this, a compaction would read a cache about to
 * go and the send-time guard is the better tool.
 */
const WARM_COMPACT_LAST_START_MS = 58 * 60 * 1000;
/** Below this, re-reading the history costs less than summarizing it. */
const MIN_COMPACT_TOKENS = 100000;
/** How soon a refused warm compaction looks again, inside its window. */
const RECHECK_MS = 30 * 1000;
/**
 * Warm compactions running at once, across tabs. A tab put to sleep resumes a
 * CLI process to compact, and a burst of them (several sessions that all
 * finished together) would spawn them all at the same second.
 */
const MAX_CONCURRENT = 3;

/** The first words of the instructions, which mark the command in a transcript. */
const IDLE_COMPACT_MARK = 'Automatic compaction: this conversation sat idle';

/**
 * The command sent to the CLI. Its arguments are the CLI's "additional
 * instructions" for the summary, and they also stay in the transcript, which is
 * how a replayed conversation tells this compaction from one the user asked for.
 */
const IDLE_COMPACT_COMMAND = `/compact ${IDLE_COMPACT_MARK}, and its prompt cache expires after an hour without activity. `
  + 'Keep what is needed to pick the work back up: the goal, the current state, the decisions and why, '
  + 'the files, branches and ids involved, the work still in progress or running in the background, and the next steps.';

/**
 * @param {string} text - a user message, live or replayed
 * @returns {boolean} whether it is the command this module sends
 */
function isIdleCompactCommand(text) {
  return typeof text === 'string' && text.trimStart().startsWith(`/compact ${IDLE_COMPACT_MARK}`);
}

/**
 * Slash commands go through the guard untouched. Most of them never reach the
 * API (/context, /cost, /usage, /status, /help answer locally), so compacting
 * or summarizing a cold conversation for one of them would pay a cache read
 * and an irreversible summary for nothing; /compact and /clear do the job
 * themselves. A command that does call the model refreshes the cache by doing
 * so, and the next plain message is guarded as usual.
 *
 * A command name has no slash of its own, so a message opening on a path
 * (`/tmp/out.log is empty`) is a message, and is guarded.
 */
function bypassesGuard(text) {
  return typeof text === 'string' && /^\/[A-Za-z0-9][\w:.-]*(\s|$)/.test(text.trimStart());
}

function idleFor(lastApiAt, now) {
  return lastApiAt > 0 ? Math.max(0, now - lastApiAt) : 0;
}

/**
 * @param {number} lastApiAt - ms epoch of the main loop's last API call, 0 when unknown
 * @param {number} now
 * @returns {boolean} whether its prompt cache has expired; unknown is not expired
 */
function cacheExpired(lastApiAt, now) {
  return lastApiAt > 0 && now - lastApiAt >= CACHE_TTL_MS;
}

/**
 * What a message about to reach a session needs first.
 *
 * @param {Object} s
 * @param {boolean} s.enabled - the setting
 * @param {number} s.tokens - the conversation's context occupancy
 * @param {number} s.lastApiAt - ms epoch of its last API call, 0 when unknown
 * @param {number} s.now
 * @param {boolean} s.resumable - the message continues a CLI session (live, or one to resume)
 * @param {boolean} s.midTurn - a turn running, or anything waiting on the user or in flight
 * @param {boolean} s.liveTasks - background tasks still running in the session's process
 * @param {boolean} s.canSummarize - its transcript is on this machine, for a forked resume to read
 * @param {boolean} [s.cloud] - a cloud project, whose session is not a local process
 * @returns {'send'|'compact'|'summary'}
 */
function planSend(s) {
  if (!s || !s.enabled || s.cloud || !s.resumable || s.midTurn) return 'send';
  if (!(s.tokens >= MIN_COMPACT_TOKENS) || !cacheExpired(s.lastApiAt, s.now)) return 'send';
  // A new session would orphan the tasks. Slash commands never get here
  // (bypassesGuard), so a summary seed never ends up as a command's arguments.
  return s.liveTasks || !s.canSummarize ? 'compact' : 'summary';
}

/**
 * Whether an idle conversation should be compacted now, on a warm cache.
 *
 * @param {Object} s
 * @param {boolean} s.enabled
 * @param {number} s.tokens
 * @param {number} s.lastApiAt
 * @param {number} s.now
 * @param {boolean} s.resumable - a session to compact: live, or asleep and resumable here
 * @param {boolean} s.busy - a turn, a send, an abort or an account switch in flight
 * @param {boolean} s.waitingOnUser - a question, permission or plan card unanswered
 * @param {boolean} s.queued - a message or a model/effort switch waiting to go out
 * @param {boolean} s.handoff - a handoff summary being written
 * @param {boolean} [s.cloud]
 * @returns {boolean}
 */
function shouldCompactWarm(s) {
  if (!s || !s.enabled || s.cloud || !s.resumable) return false;
  if (!(s.tokens >= MIN_COMPACT_TOKENS)) return false;
  const idle = idleFor(s.lastApiAt, s.now);
  if (idle < WARM_COMPACT_AFTER_MS || idle >= WARM_COMPACT_LAST_START_MS) return false;
  return !s.busy && !s.waitingOnUser && !s.queued && !s.handoff;
}

/**
 * Whether a stream frame is one of the main loop's API calls, which is what
 * keeps its prompt cache alive. A subagent's frames refresh its own prefix,
 * not this one, and `/context` answers with a synthetic frame of zeros.
 *
 * @param {Object} msg - an SDK stream message
 * @returns {boolean}
 */
function isMainApiCall(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.parent_tool_use_id || msg.subagent_type || msg.isSidechain) return false;
  if (msg.type === 'system' && msg.subtype === 'compact_boundary') return true;
  if (msg.type !== 'assistant') return false;
  const u = msg.message?.usage;
  if (!u) return false;
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) > 0;
}

/**
 * How long a warm compaction may hold its slot. A compaction settles when the
 * CLI answers; one that never does (a process that hung, a stream that went
 * quiet) would otherwise keep its slot until the app restarts, and after
 * MAX_CONCURRENT of those no tab would ever be compacted again. Generous: a
 * summary of an 800k conversation takes a minute or two.
 */
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Runs at most `max` jobs at once; the rest wait their turn. A job that has not
 * settled after `timeoutMs` gives its slot back anyway (and its run() settles):
 * the job itself goes on, but it no longer blocks the others.
 *
 * @param {number} max
 * @param {{timeoutMs?: number}} [opts] - 0 for no timeout
 */
function createLimiter(max, { timeoutMs = JOB_TIMEOUT_MS } = {}) {
  let running = 0;
  const waiting = [];
  function next() {
    if (running >= max || !waiting.length) return;
    const { job, resolve } = waiting.shift();
    running++;
    let released = false;
    let timer = null;
    // Once only: the timeout and the job's own end can both get here.
    const release = () => {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      running--;
      resolve();
      next();
    };
    if (timeoutMs > 0) timer = setTimeout(release, timeoutMs);
    Promise.resolve()
      .then(job)
      .catch(() => {})
      .finally(release);
  }
  return {
    /** @param {() => Promise<void>} job @returns {Promise<void>} once it ran */
    run(job) {
      return new Promise((resolve) => {
        waiting.push({ job, resolve });
        next();
      });
    },
    get running() { return running; },
    get waiting() { return waiting.length; },
  };
}

const sharedLimiter = createLimiter(MAX_CONCURRENT);

/**
 * One tab's warm compaction timer.
 *
 * Every API call of the main loop is reported through noteApiCall(); the timer
 * fires WARM_COMPACT_AFTER_MS later and either compacts or looks again every
 * RECHECK_MS, until WARM_COMPACT_LAST_START_MS. Past that the cache is about to
 * go and the send-time guard takes over. One attempt per idle period: a
 * compaction that failed is not retried on a loop.
 *
 * @param {Object} deps
 * @param {() => Object} deps.getState - shouldCompactWarm()'s input, minus lastApiAt and now
 * @param {(info: {idleMs: number, tokens: number}) => Promise<void>} deps.compact - settles when the compaction is over
 * @param {() => number} [deps.now]
 * @param {{run: Function}} [deps.limiter]
 */
function createWarmCompaction({ getState, compact, now = () => Date.now(), limiter = sharedLimiter }) {
  let lastApiAt = 0;
  let attemptedFor = 0;
  let timer = null;
  let inFlight = false;
  let destroyed = false;

  function clear() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(ms) {
    clear();
    if (destroyed) return;
    timer = setTimeout(check, Math.max(1000, ms));
  }

  function eligible() {
    let state;
    try { state = getState(); } catch { state = null; }
    return state && shouldCompactWarm({ ...state, lastApiAt, now: now() }) ? state : null;
  }

  function check() {
    timer = null;
    if (destroyed || inFlight || !lastApiAt || attemptedFor === lastApiAt) return;
    const idle = idleFor(lastApiAt, now());
    if (idle >= WARM_COMPACT_LAST_START_MS) return;
    if (idle < WARM_COMPACT_AFTER_MS) { schedule(WARM_COMPACT_AFTER_MS - idle); return; }
    if (!eligible()) { schedule(RECHECK_MS); return; }
    inFlight = true;
    const period = lastApiAt;
    limiter.run(async () => {
      // A slot can come late, or the tab can have moved on meanwhile.
      const state = !destroyed && lastApiAt === period ? eligible() : null;
      if (!state) return;
      attemptedFor = period;
      await compact({ idleMs: idleFor(lastApiAt, now()), tokens: state.tokens });
    }).finally(() => {
      inFlight = false;
      // Not attempted (refused when the slot came): still inside the window?
      if (!destroyed && attemptedFor !== lastApiAt) schedule(RECHECK_MS);
    });
  }

  return {
    /** The main loop made an API call (live), or the transcript says when it last did (restored). */
    noteApiCall(at = now()) {
      if (destroyed || !(at > 0)) return;
      lastApiAt = at;
      const idle = idleFor(at, now());
      if (idle >= WARM_COMPACT_LAST_START_MS) { clear(); return; }
      schedule(WARM_COMPACT_AFTER_MS - idle);
    },
    get lastApiAt() { return lastApiAt; },
    destroy() {
      destroyed = true;
      clear();
    },
  };
}

module.exports = {
  CACHE_TTL_MS,
  WARM_COMPACT_AFTER_MS,
  WARM_COMPACT_LAST_START_MS,
  MIN_COMPACT_TOKENS,
  RECHECK_MS,
  MAX_CONCURRENT,
  JOB_TIMEOUT_MS,
  IDLE_COMPACT_COMMAND,
  isIdleCompactCommand,
  bypassesGuard,
  idleFor,
  cacheExpired,
  planSend,
  shouldCompactWarm,
  isMainApiCall,
  createLimiter,
  createWarmCompaction,
};
