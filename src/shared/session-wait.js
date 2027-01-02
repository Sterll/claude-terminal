'use strict';

/**
 * A session's dated wait: "nothing to do here before <date>, then <prompt>".
 *
 * A conversation whose next step cannot happen before a given day (a
 * measurement window, a deploy, a review planned for that day) used to end on
 * an offer in prose ("I can set a reminder for the 16th"). The app could not
 * see it: the tab looked at rest, and the date lived only in the transcript.
 * A wait makes it a state the app holds: the tab and the chat show it, and on the date the app brings the
 * conversation back, by itself (`auto`) or with a card the user resumes from.
 *
 * Shared by main (services/SessionWaitService.js keeps them and says when one
 * is due; services/SessionWaitGuard.js lets a session set its own through the
 * MCP tool) and the renderer (the tab's mark, the chat's banner, the dialog).
 */

const WAIT_TOOL = 'session_wait_until';

/** The full name the CLI gives the tool: `mcp__<server>__session_wait_until`. */
const WAIT_TOOL_NAME = /^mcp__.+__session_wait_until$/;

/** Whether a tool name is that tool, whatever the MCP server was registered as. */
function isWaitTool(toolName) {
  return typeof toolName === 'string' && WAIT_TOOL_NAME.test(toolName);
}

/** A day given without a time resumes at this local hour. */
const DEFAULT_HOUR = 9;
/** A wait further away than this is a mistake, not a plan. */
const MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
/** A due wait is "late" when the app was off (or asleep) for longer than this past its time. */
const LATE_AFTER_MS = 5 * 60 * 1000;

const MAX_REASON = 500;
const MAX_PROMPT = 4000;

const pad = (n) => String(n).padStart(2, '0');

/**
 * Read the date a wait was asked for.
 *
 * Accepted: `YYYY-MM-DD` (that day at 09:00 local), `YYYY-MM-DDTHH:MM` (local
 * time, what an <input type="datetime-local"> gives), or a full ISO timestamp
 * with its offset (`…Z`, `…+01:00`).
 * @param {string} value
 * @returns {Date|null} null when it is not one of those, or not a real date
 */
function parseWaitDate(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return localDate(+m[1], +m[2], +m[3], DEFAULT_HOUR, 0);
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(s);
  if (m) return localDate(+m[1], +m[2], +m[3], +m[4], +m[5]);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** A local date, or null when the parts overflow (Feb 30th, 25:00). */
function localDate(y, mo, d, h, mi) {
  const date = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d
    || date.getHours() !== h || date.getMinutes() !== mi) return null;
  return date;
}

/** `YYYY-MM-DDTHH:MM` in local time: the value an <input type="datetime-local"> takes. */
function toLocalInput(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Check a requested date against now.
 * @param {string} value
 * @param {number} [now]
 * @returns {{ ok: true, at: string } | { ok: false, error: 'invalid'|'past'|'tooFar' }}
 */
function checkWaitDate(value, now = Date.now()) {
  const date = parseWaitDate(value);
  if (!date) return { ok: false, error: 'invalid' };
  const t = date.getTime();
  if (t <= now) return { ok: false, error: 'past' };
  if (t - now > MAX_AHEAD_MS) return { ok: false, error: 'tooFar' };
  return { ok: true, at: date.toISOString() };
}

const clip = (s, n) => {
  const text = typeof s === 'string' ? s.trim() : '';
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

/**
 * A wait as stored, from whatever was given. Never trusts its input: this is
 * what an MCP tool call and a renderer dialog both end up as.
 * @returns {Object|null} null without a session id or a valid date
 */
function cleanWait(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cliSessionId = typeof raw.cliSessionId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(raw.cliSessionId) ? raw.cliSessionId : null;
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : null;
  if (!cliSessionId || !at) return null;
  return {
    cliSessionId,
    at,
    reason: clip(raw.reason, MAX_REASON),
    prompt: clip(raw.prompt, MAX_PROMPT),
    auto: raw.auto === true,
    // 'limit': set by the app when a usage limit cut a turn off, until it lifts
    // (renderer chat/autoResume.js). Anything else is a date someone chose.
    kind: raw.kind === 'limit' ? 'limit' : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    title: clip(raw.title, 200),
    setBy: ['session', 'app'].includes(raw.setBy) ? raw.setBy : 'user',
    setAt: typeof raw.setAt === 'string' ? raw.setAt : null,
    dueAt: typeof raw.dueAt === 'string' ? raw.dueAt : null,
  };
}

/** Whether a wait's time has come. */
function isDue(wait, now = Date.now()) {
  return !!wait && (!!wait.dueAt || Date.parse(wait.at) <= now);
}

/** Whether a due wait came due while nobody was there to see it. */
function isLate(wait, now = Date.now()) {
  return !!wait && now - Date.parse(wait.at) > LATE_AFTER_MS;
}

/**
 * What is sent to the conversation when it comes back: the session's own
 * words when it left some, else a plain "it is the day, carry on".
 * @param {Object} wait
 */
function resumePromptOf(wait) {
  if (wait?.prompt) return wait.prompt;
  const reason = wait?.reason ? ` (${wait.reason})` : '';
  return `The date this conversation was waiting for has come${reason}. Pick the work up where it stopped: check what changed since, then carry on.`;
}

// ── Dates in a reply's last words ──────────────────────────────────────────
//
// A turn that ends on "the next step starts on the 16th" without setting a
// wait is sent back once (SessionWaitGuard). Only explicit calendar dates
// count, in the languages these sessions are written in, and only those still
// ahead: "deployed on 08/12" is a fact, not a plan.

const MONTHS = {
  jan: 1, janv: 1, january: 1, janvier: 1,
  feb: 2, fev: 2, 'fév': 2, february: 2, 'février': 2, fevrier: 2,
  mar: 3, march: 3, mars: 3,
  apr: 4, avr: 4, april: 4, avril: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juin: 6,
  jul: 7, july: 7, juil: 7, juillet: 7,
  aug: 8, august: 8, 'aoû': 8, 'août': 8, aout: 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, 'déc': 12, december: 12, 'décembre': 12, decembre: 12,
};
/** How far behind today a date written without its year must be to mean next year's. */
const YEAR_ROLLOVER_MS = 90 * 24 * 60 * 60 * 1000;
const MONTH_WORD = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

const DATE_PATTERNS = [
  // 2026-12-16
  { re: /\b(\d{4})-(\d{2})-(\d{2})\b/g, parts: (m) => ({ y: +m[1], mo: +m[2], d: +m[3] }) },
  // 16/12, 16/12/2026 (day first: the French and most of Europe's order).
  // Two digits each, so "1/2" (a half) is not the 1st of February; and not
  // without a year, followed by what a score counts: "11/12 tests pass".
  { re: /(?<![\d/.])(\d{2})\/(\d{2})(?:\/(\d{4}|\d{2})(?![\d/])|(?![\d/])(?!\s*(?:tests?|passed|passing|pass|ok|checks?|files?|fichiers?|suites?|steps?|tâches|tasks?|done|réussi(?:s|es)?)\b))/gi, parts: (m) => ({ d: +m[1], mo: +m[2], y: m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null }) },
  // 16.12.2026, with its year only: without one, "4.11" is a version number.
  { re: /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4})(?![\d.]*\d)/g, parts: (m) => ({ d: +m[1], mo: +m[2], y: +m[3] }) },
  // 16 décembre, 16 Dec 2026, le 1er décembre
  { re: new RegExp(`\\b(\\d{1,2})(?:er|st|nd|rd|th)?\\s+(${MONTH_WORD})\\.?(?:\\s+(\\d{4}))?(?![\\p{L}])`, 'giu'), parts: (m) => ({ d: +m[1], mo: MONTHS[m[2].toLowerCase()], y: m[3] ? +m[3] : null }) },
  // December 16, Dec 16th 2026
  { re: new RegExp(`(?<![\\p{L}])(${MONTH_WORD})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, 'giu'), parts: (m) => ({ d: +m[2], mo: MONTHS[m[1].toLowerCase()], y: m[3] ? +m[3] : null }) },
];

/**
 * The calendar dates still ahead in a piece of prose.
 * @param {string} text
 * @param {number} [now]
 * @returns {Date[]} each at 00:00 local, soonest first
 */
function futureDatesIn(text, now = Date.now()) {
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const found = new Map();
  for (const { re, parts } of DATE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const { y, mo, d } = parts(m);
      if (!mo || mo > 12 || !d || d > 31) continue;
      // A date without a year is this year's. Long past, it is next year's
      // ("10/01" written in December); recently past, it is a fact ("deployed
      // on 08/12"), not a plan.
      let date = localDate(y || today.getFullYear(), mo, d, 0, 0);
      if (date && !y && startOfToday - date.getTime() > YEAR_ROLLOVER_MS) date = localDate(today.getFullYear() + 1, mo, d, 0, 0);
      if (!date || date.getTime() <= startOfToday) continue;
      if (date.getTime() - now > MAX_AHEAD_MS) continue;
      found.set(date.getTime(), date);
    }
  }
  return [...found.values()].sort((a, b) => a - b);
}

module.exports = {
  WAIT_TOOL,
  isWaitTool,
  DEFAULT_HOUR,
  MAX_AHEAD_MS,
  LATE_AFTER_MS,
  parseWaitDate,
  toLocalInput,
  checkWaitDate,
  cleanWait,
  isDue,
  isLate,
  resumePromptOf,
  futureDatesIn,
};
