/**
 * How long Claude sessions waited on the user: the "agents waited on you"
 * figure of the dashboard's week.
 *
 * A session waits when it is blocked on the user: a plan to approve, a
 * question, reports its pilot holds, something only the user can do, a
 * permission, a CLI waiting for an answer, a dated wait whose date has come.
 * Those are the reasons the sessions board puts a session in "Your move" for
 * (services/dashboard/moves.js), so the board and this figure never disagree
 * on what a wait is. Two are left out: a result nobody has read, since
 * nothing is stuck on it, and an error, since that session stopped rather
 * than waits.
 *
 * Every session counts on its own: two sessions blocked for an hour each are
 * two hours of waiting, the time the agents sat idle, not the wall clock.
 *
 * The tracker is fed snapshots of the tabs and turns their changes into
 * finished waits. A machine asleep is not a user keeping an agent waiting:
 * when two snapshots are further apart than SUSPEND_GAP_MS (the renderer
 * ticks every minute even when hidden), the open waits end at the earlier
 * one and start again at the later one.
 *
 * Waits are kept per day, summed: the week figure needs nothing finer, and
 * a log of every wait would grow without bound for a number read once.
 *
 * Pure: services/dashboard/waitLog.js holds the state, the file and the timer.
 */

'use strict';

const { sessionMove } = require('./moves');
const { weekStart, dayKey } = require('./briefing');

/** The board's reasons that are a wait on the user, in the board's order. */
const BLOCKING = ['plan', 'question', 'report', 'action', 'permission', 'input', 'due'];
const SUSPEND_GAP_MS = 5 * 60 * 1000;
const KEEP_DAYS = 120;

/** What a tab is blocked on, or null when it does not wait on the user. */
function blockedOn(td) {
  const move = sessionMove(td);
  return move?.column === 'you' && BLOCKING.includes(move.reason) ? move.reason : null;
}

/**
 * Compare the open waits with the tabs as they are now.
 *
 * @param {Map<string|number, { kind: string, startedAt: number }>} open
 * @param {Map<string|number, Object>} terminals
 * @param {number} now
 * @param {number|null} lastTickAt the previous snapshot, to spot a machine that slept
 * @returns {{ open: Map, closed: Array<{ kind: string, startedAt: number, endedAt: number }> }}
 */
function trackWaits(open, terminals, now, lastTickAt = null) {
  const closed = [];
  const next = new Map();
  const asleep = lastTickAt != null && now - lastTickAt > SUSPEND_GAP_MS;

  const blocked = new Map();
  for (const [tabId, td] of terminals || []) {
    const kind = blockedOn(td);
    if (kind) blocked.set(tabId, kind);
  }

  for (const [tabId, wait] of open) {
    const end = asleep ? lastTickAt : now;
    if (blocked.get(tabId) !== wait.kind || asleep) {
      if (end > wait.startedAt) closed.push({ ...wait, endedAt: end });
      continue;
    }
    next.set(tabId, wait);
  }
  for (const [tabId, kind] of blocked) {
    if (!next.has(tabId)) next.set(tabId, { kind, startedAt: now });
  }
  return { open: next, closed };
}

/** Close every open wait at `at` (the app quitting). */
function closeAll(open, at) {
  return [...open.values()].filter((w) => at > w.startedAt).map((w) => ({ ...w, endedAt: at }));
}

/** Local midnight after `ms`, built from the calendar date so a DST day of 23 or 25 hours lands on midnight. */
function nextMidnight(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const amount = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * A day of the log as it may be used, or null when nothing in it can be.
 * The file is the user's and outlives versions of this code: a day missing
 * `byKind` or holding a string would otherwise throw inside the tabs'
 * listener on the next wait, every time.
 */
function normalizeDay(day) {
  if (!day || typeof day !== 'object' || Array.isArray(day) || !Number.isFinite(day.ms) || day.ms < 0) return null;
  const byKind = {};
  if (day.byKind && typeof day.byKind === 'object' && !Array.isArray(day.byKind)) {
    for (const [kind, ms] of Object.entries(day.byKind)) if (Number.isFinite(ms) && ms >= 0) byKind[kind] = ms;
  }
  return { ms: day.ms, count: amount(day.count), longestMs: amount(day.longestMs), byKind };
}

/**
 * The `days` of a parsed file, keeping the days that can be used and
 * dropping the others. Null when `days` is not a map of days at all (an
 * array, a string): that is not a waits log, and the caller treats it as
 * unreadable rather than as empty.
 */
function normalizeDays(days) {
  if (days == null) return {};
  if (typeof days !== 'object' || Array.isArray(days)) return null;
  const out = {};
  for (const [key, day] of Object.entries(days)) {
    const clean = DAY_KEY.test(key) ? normalizeDay(day) : null;
    if (clean) out[key] = clean;
  }
  return out;
}

function dayEntry(days, key) {
  const day = normalizeDay(days[key]) || { ms: 0, count: 0, longestMs: 0, byKind: {} };
  days[key] = day;
  return day;
}

/**
 * Add a finished wait to the log, its time split across the local days it
 * covers: a question asked Sunday morning and answered Monday morning is
 * Sunday's until midnight and Monday's after, so last week keeps its share
 * and this week does not take a whole day it mostly did not have.
 *
 * The wait itself is counted once, on the day it ended, and its longest is
 * the whole wait, not the slice of that day: "longest wait" is about one
 * question left unanswered, and a running wait (weekSummary) is reported the
 * same way, so answering it does not change the figure.
 * @param {{ version?: number, days?: Object }} log
 */
function addWait(log, wait) {
  const ms = wait.endedAt - wait.startedAt;
  if (!(ms > 0)) return log;
  if (!log.days || typeof log.days !== 'object' || Array.isArray(log.days)) log.days = {};
  let day = null;
  for (let from = wait.startedAt; from < wait.endedAt;) {
    const to = Math.min(nextMidnight(from), wait.endedAt);
    day = dayEntry(log.days, dayKey(from));
    day.ms += to - from;
    day.byKind[wait.kind] = (day.byKind[wait.kind] || 0) + (to - from);
    from = to;
  }
  // The last slice's day, not dayKey(endedAt): a wait answered at exactly
  // midnight ended on the day before, which holds its time.
  day.count += 1;
  day.longestMs = Math.max(day.longestMs, ms);
  return log;
}

/**
 * The same local time `days` calendar days earlier. Not `ms - days * DAY_MS`:
 * across a daylight saving change that lands an hour off, on the wrong day
 * when it is near midnight.
 */
function daysBefore(ms, days) {
  const d = new Date(ms);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

/** Drop the days older than KEEP_DAYS. */
function prune(log, now = Date.now()) {
  const oldest = dayKey(daysBefore(now, KEEP_DAYS));
  for (const key of Object.keys(log.days || {})) if (key < oldest) delete log.days[key];
  return log;
}

function sumDays(log, fromMs, toMs) {
  const from = dayKey(fromMs);
  const to = dayKey(toMs);
  const total = { ms: 0, count: 0, longestMs: 0 };
  for (const [key, day] of Object.entries(log.days || {})) {
    if (key < from || key > to) continue;
    total.ms += day.ms || 0;
    total.count += day.count || 0;
    total.longestMs = Math.max(total.longestMs, day.longestMs || 0);
  }
  return total;
}

/**
 * This week so far, and the same span of last week (Monday to the same
 * weekday): a whole last week against three days of this one would read as a
 * fall every Monday.
 * @param {Object} log
 * @param {number} now
 * @param {Array<{ startedAt: number }>} running waits still open, counted in
 *   this week from Monday at the earliest
 */
function weekSummary(log, now = Date.now(), running = []) {
  const start = weekStart(now);
  const thisWeek = sumDays(log, start, now);
  const lastWeek = sumDays(log, daysBefore(start, 7), daysBefore(now, 7));
  let { ms, count, longestMs } = thisWeek;
  for (const wait of running) {
    const waited = now - Math.max(wait.startedAt, start);
    if (!(waited > 0)) continue;
    ms += waited;
    count += 1;
    // The whole wait, as addWait books it once answered (see there).
    longestMs = Math.max(longestMs, now - wait.startedAt);
  }
  return {
    ms,
    count,
    longestMs,
    lastWeekMs: lastWeek.ms,
    // Null when last week had none: a change from nothing is not a percentage.
    change: lastWeek.ms > 0 ? Math.round(((ms - lastWeek.ms) / lastWeek.ms) * 100) : null,
  };
}

module.exports = {
  BLOCKING,
  SUSPEND_GAP_MS,
  KEEP_DAYS,
  blockedOn,
  trackWaits,
  closeAll,
  addWait,
  normalizeDays,
  prune,
  weekSummary,
};
