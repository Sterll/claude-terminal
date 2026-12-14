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

/**
 * Add a finished wait to the log, on the day it ended.
 * @param {{ version?: number, days?: Object }} log
 */
function addWait(log, wait) {
  const ms = wait.endedAt - wait.startedAt;
  if (!(ms > 0)) return log;
  const days = log.days || (log.days = {});
  const key = dayKey(wait.endedAt);
  const day = days[key] || (days[key] = { ms: 0, count: 0, longestMs: 0, byKind: {} });
  day.ms += ms;
  day.count += 1;
  day.longestMs = Math.max(day.longestMs, ms);
  day.byKind[wait.kind] = (day.byKind[wait.kind] || 0) + ms;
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
    longestMs = Math.max(longestMs, waited);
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
  prune,
  weekSummary,
};
