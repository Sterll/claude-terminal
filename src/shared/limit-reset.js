'use strict';

/**
 * When a usage limit lifts.
 *
 * Two sources. The CLI streams a `rate_limit_event` whose refusal names the
 * reset in unix seconds: that one is exact. Without it there is only the
 * sentence on screen ("You've hit your weekly limit · resets Dec 15, 8pm
 * (Europe/Paris)"), which carries the same date in words.
 *
 * A spend cap is not one of these: it lifts when someone raises it, and the
 * session reset its sentence also mentions changes nothing for it.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Further away than this, a reset is a misread date: the longest window is a week. */
const MAX_RESET_AHEAD_MS = 8 * 24 * 60 * 60 * 1000;

const SPEND_CAP = /\bspend limit\b|usage-credits|credit balance/i;

const RESET_WORDS = /\bresets\s+(?:(?:on\s+)?([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2})(?:,)?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i;

function localZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return null; }
}

/**
 * The reset a limit's sentence names, in local time.
 * @param {string} text
 * @param {number} [now]
 * @param {string|null} [zone] - this machine's time zone
 * @returns {Date|null} null when there is none, or when it is written for another time zone
 */
function parseResetText(text, now = Date.now(), zone = localZone()) {
  const m = RESET_WORDS.exec(String(text || ''));
  if (!m) return null;
  const [, monthWord, day, hour, minute, half, writtenZone] = m;
  // The CLI writes its own machine's zone. Another one means the sentence does
  // not come from here, and converting a wall time by guesswork is worse than
  // not knowing.
  if (writtenZone && zone && writtenZone.trim() !== zone) return null;
  const h = +hour;
  if (h < 1 || h > 12 || (minute && +minute > 59)) return null;
  const hours = (h % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  const today = new Date(now);
  if (monthWord) {
    const month = MONTHS.indexOf(monthWord.toLowerCase());
    if (month < 0) return null;
    let date = new Date(today.getFullYear(), month, +day, hours, +(minute || 0));
    // "Jan 2" read on December 30th
    if (date.getTime() <= now) date = new Date(today.getFullYear() + 1, month, +day, hours, +(minute || 0));
    return date.getDate() === +day ? date : null;
  }
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hours, +(minute || 0));
  if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  return date;
}

/**
 * When the limit that refused a turn lifts.
 * @param {Object} p
 * @param {string} [p.text] - what the CLI said
 * @param {Object|null} [p.info] - the last `rate_limit_info` that refused this session
 * @param {number} [p.now]
 * @returns {string|null} an ISO date still ahead, or null when waiting would not lift it
 */
function limitResetAt({ text = '', info = null, now = Date.now() } = {}) {
  if (SPEND_CAP.test(text) || info?.errorCode === 'credits_required' || info?.rateLimitType === 'overage') return null;
  const usable = (ms) => Number.isFinite(ms) && ms > now && ms - now <= MAX_RESET_AHEAD_MS;
  const fromEvent = info?.status === 'rejected' ? Number(info.resetsAt) * 1000 : NaN;
  if (usable(fromEvent)) return new Date(fromEvent).toISOString();
  const fromText = parseResetText(text, now)?.getTime();
  return usable(fromText) ? new Date(fromText).toISOString() : null;
}

module.exports = { parseResetText, limitResetAt, MAX_RESET_AHEAD_MS };
