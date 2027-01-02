/**
 * Pick a turn back up on its own after something outside the conversation cut
 * it off: the account's usage limit, or an API that could not be reached.
 *
 * Both used to end on a banner, and the conversation then waited for the user
 * to come back and type "continue". Measured on one machine over 30 days: 23
 * turns cut by a limit and 9 by the network, all resumed by hand.
 *
 *  - A usage limit says when it lifts (shared/limit-reset.js), so it becomes a
 *    dated wait (services/SessionWaits.js) that resumes by itself: it outlives
 *    the tab and the app, shows in the banner above the composer, and the user
 *    can move it, lift it, or untick "resume on its own" there.
 *  - A network failure, or an API answering 5xx past the CLI's own retries,
 *    has no date. The tab looks for the API again and resumes once it answers.
 *    This one lives with the tab: a line under the error says so, with Cancel.
 *
 * Neither goes on forever. A resume refused again counts, the delay before the
 * next one grows, and after MAX_ATTEMPTS without a single answer from the API
 * the conversation is left to the user. Any answer resets the count.
 */

'use strict';

/** The CLI's own words for carrying on, as after an account switch. */
const RESUME_PROMPT = 'Continue from where you left off.';

const MAX_ATTEMPTS = 6;
/** A limit's reset is a clock on another machine: not sent at that very second. */
const LIMIT_MARGIN_MS = 60 * 1000;
/** Every conversation of an account resets together: spread over this. */
const LIMIT_SPREAD_MS = 90 * 1000;
/** Before a limit that refused its own resume is tried again, doubled each time. */
const LIMIT_RETRY_MS = 5 * 60 * 1000;
/** How long before its date a limit's wait is announced to the tab. */
const DUE_LEAD_MS = 2000;
/** How often the API is looked for while it cannot be reached. */
const PROBE_MS = 20 * 1000;
/** Once it answers, how long before the turn is sent: a link that just came back flaps. */
const SETTLE_MS = 5 * 1000;
/** Delays after a 5xx: the API answers, so there is nothing to look for, only to wait. */
const SERVER_DELAYS_MS = [2, 5, 10, 20, 30, 30].map((m) => m * 60 * 1000);

const NETWORK = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|can't reach the api|connection (?:refused|reset|error|closed)|network error|fetch failed|request timed out/i;

/**
 * What cut a turn off, when coming back later can fix it.
 * @param {string} code - the SDK's error code (`server_error`, `overloaded`...)
 * @param {string} text - what the CLI said
 * @returns {'network'|'server'|null}
 */
function outageKind(code, text) {
  if (code && !['server_error', 'overloaded', 'unknown'].includes(code)) return null;
  if (NETWORK.test(text || '')) return 'network';
  return code === 'server_error' || code === 'overloaded' ? 'server' : null;
}

/**
 * When a limited conversation should be sent its prompt.
 * @param {string} resetAt - ISO
 * @param {number} attempt - 1 for the first refusal in a row
 * @param {number} now
 * @param {number} spread - 0..1
 */
function limitResumeAt(resetAt, attempt, now, spread) {
  const atReset = Date.parse(resetAt) + LIMIT_MARGIN_MS + Math.round(spread * LIMIT_SPREAD_MS);
  const notBefore = attempt > 1 ? now + LIMIT_RETRY_MS * 2 ** (attempt - 2) : now + LIMIT_MARGIN_MS;
  return new Date(Math.max(atReset, notBefore)).toISOString();
}

/**
 * @param {Object} deps
 * @param {() => boolean} deps.enabled - the setting, and a conversation this tab can resume
 * @param {() => string|null} deps.getConversationId - the CLI's session id
 * @param {() => {projectId?: string, cwd?: string, title?: string}} deps.getContext
 * @param {{set: Function, clear: Function}|null} deps.waits - the sessionWait bridge
 * @param {() => Object|null} deps.getWait - the wait on this tab, if any
 * @param {() => Promise<boolean>} deps.probe - whether the API can be reached
 * @param {(prompt: string) => Promise<boolean>} deps.resume - sends once the tab can take it
 * @param {() => boolean} deps.isIdle
 * @param {(kind: 'network'|'server', cancel: () => void) => {remove: () => void}} deps.showPending
 * @param {() => void} [deps.beforeResume] - a limit's wait is about to come due: clear the way for it
 * @param {() => number} [deps.now]
 * @param {() => number} [deps.random]
 */
function createAutoResume({
  enabled, getConversationId, getContext, waits, getWait, probe, resume, isIdle, showPending, beforeResume = () => {},
  now = () => Date.now(), random = Math.random,
}) {
  let attempts = 0;
  let pending = null; // { kind, timer, line }
  let destroyed = false;
  /** Set between asking for a limit's wait and its landing on the tab. */
  let limited = false;
  let dueTimer = null;

  /**
   * Call beforeResume just ahead of the wait, wherever the user moved it to. The
   * offer to switch account may still be on screen, hours after nobody answered
   * it, and the tab takes no prompt while it is.
   */
  function watchDue(at) {
    clearTimeout(dueTimer);
    dueTimer = setTimeout(() => {
      const wait = getWait();
      if (destroyed || wait?.kind !== 'limit') return;
      const left = Date.parse(wait.at) - now();
      if (left > DUE_LEAD_MS) watchDue(wait.at);
      else beforeResume();
    }, Math.max(0, Date.parse(at) - now() - DUE_LEAD_MS));
  }

  function cancelPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.line?.remove();
    pending = null;
  }

  async function onLimit({ resetsAt, error = '' }) {
    cancelPending();
    const cliSessionId = getConversationId();
    if (destroyed || !resetsAt || !cliSessionId || !waits?.set || !enabled()) return null;
    // A date the user or the session chose is not ours to move.
    const current = getWait();
    if (current && current.kind !== 'limit') return null;
    attempts++;
    if (attempts > MAX_ATTEMPTS) return null;
    const until = limitResumeAt(resetsAt, attempts, now(), random());
    limited = true;
    try {
      const res = await waits.set({ ...getContext(), cliSessionId, until, kind: 'limit', auto: true, reason: error, prompt: RESUME_PROMPT });
      if (res?.success) {
        const at = res.wait?.at || until;
        watchDue(at);
        return at;
      }
    } catch (e) {
      console.warn('[AutoResume] Could not plan the resume:', e?.message || e);
    }
    limited = false;
    return null;
  }

  function onOutage(kind) {
    if (destroyed || pending || !kind || !getConversationId() || !enabled()) return false;
    attempts++;
    if (attempts > MAX_ATTEMPTS) return false;
    const mine = { kind, timer: null, line: showPending(kind, cancelPending) };
    pending = mine;
    const later = (fn, ms) => { mine.timer = setTimeout(fn, ms); };
    const alive = () => !destroyed && pending === mine;

    const send = async () => {
      if (!alive()) return;
      // A turn running again means someone else picked it up.
      if (!isIdle()) { cancelPending(); return; }
      cancelPending();
      await resume(RESUME_PROMPT);
    };
    const look = async () => {
      if (!alive()) return;
      let reachable = false;
      try { reachable = await probe(); } catch { reachable = false; }
      if (!alive()) return;
      if (reachable) later(send, SETTLE_MS);
      else later(look, PROBE_MS);
    };

    if (kind === 'network') {
      // The first look waits longer after each refusal: a proxy that answers
      // the probe but not the API would otherwise loop at full speed.
      later(look, PROBE_MS * attempts);
    } else {
      later(send, SERVER_DELAYS_MS[Math.min(attempts, SERVER_DELAYS_MS.length) - 1]);
    }
    return true;
  }

  return {
    onLimit,
    onOutage,
    /** The user sent something, or the turn is being handled otherwise. */
    cancel: cancelPending,
    /** The API answered this conversation: whatever held it is over. */
    onAnswered() {
      attempts = 0;
      cancelPending();
      const wait = getWait();
      const planned = wait?.kind === 'limit' && !wait.dueAt;
      if (!limited && !planned) return;
      limited = false;
      const id = wait?.cliSessionId || getConversationId();
      if (id) Promise.resolve(waits?.clear?.(id)).catch(() => {});
    },
    /** Nothing housekeeping should run on this account before the reset. */
    isLimited() {
      return limited || getWait()?.kind === 'limit';
    },
    get pending() { return pending?.kind || null; },
    destroy() {
      destroyed = true;
      clearTimeout(dueTimer);
      cancelPending();
    },
  };
}

module.exports = {
  createAutoResume, outageKind, limitResumeAt,
  RESUME_PROMPT, MAX_ATTEMPTS, LIMIT_MARGIN_MS, LIMIT_SPREAD_MS, LIMIT_RETRY_MS, PROBE_MS, SETTLE_MS, SERVER_DELAYS_MS,
};
