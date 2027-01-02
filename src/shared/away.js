/**
 * The user being away from this computer: when that starts and ends, and how a
 * question a session put aside meanwhile reads in its transcript.
 *
 * Pure. The state and its file are services/AwayService.js's, what it changes
 * for a session is services/AwayGuard.js's.
 */

'use strict';

/** Nobody at the keyboard for this long is away, when the user lets the app decide. */
const AUTO_AFTER_S = 10 * 60;
/**
 * The switch is flipped while still at the desk, often before one last message:
 * the user is only gone once the keyboard has been quiet for this long, and
 * only then can they be back.
 */
const LEFT_AFTER_S = 5 * 60;
/** In use right now. */
const HERE_BELOW_S = 10;
/** Looks in a row that must find someone: a desk that was bumped is not a return. */
const BACK_LOOKS = 3;

const HERE = Object.freeze({ on: false, by: null, since: null, left: false, looks: 0 });

/**
 * One look at the computer.
 * @param {typeof HERE} state
 * @param {{ idle: number, locked: boolean, now: number, auto: boolean }} seen `idle` in seconds
 * @returns {typeof HERE} the same object when nothing changed
 */
function look(state, { idle, locked, now, auto }) {
  if (!state.on) {
    if (!auto || !(locked || idle >= AUTO_AFTER_S)) return state;
    return { on: true, by: 'auto', since: now - Math.round(idle) * 1000, left: true, looks: 0 };
  }
  if (!state.left) return locked || idle >= LEFT_AFTER_S ? { ...state, left: true } : state;
  if (locked || idle >= HERE_BELOW_S) return state.looks ? { ...state, looks: 0 } : state;
  return state.looks + 1 >= BACK_LOOKS ? HERE : { ...state, looks: state.looks + 1 };
}

const ASIDE = 'Put aside, not asked yet: ';

/** What a put-aside call answers: what was to be asked on a line of its own, then what to do. */
const asideReason = (what, instructions) => `${ASIDE}${what.join(' / ')}\n${instructions}`;

/** What a tool result says was put aside, or null when it is any other result. */
function readAside(output) {
  const text = String(output || '');
  const at = text.indexOf(ASIDE);
  return at < 0 ? null : text.slice(at + ASIDE.length).split('\n')[0].trim();
}

module.exports = { look, HERE, asideReason, readAside, AUTO_AFTER_S, LEFT_AFTER_S, HERE_BELOW_S, BACK_LOOKS };
