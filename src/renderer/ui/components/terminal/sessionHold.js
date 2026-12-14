/**
 * A session another one put on hold: one session telling another, through
 * `tab_send` with `hold`, to stop and change nothing until it writes again
 * (a review reads its worktree, a decision is pending elsewhere). Or a
 * session that sent its topic's pilot a question for the user and waits for
 * the answer (`pilot_report` with `question`, services/PilotReports.js): the
 * same wait, on its pilot, which says so (`kind: 'question'`).
 *
 * The held session answers and ends its turn, and nothing runs after that, so
 * without a mark its tab read as a session at rest, or as a finished result to
 * read: the user could not tell a session that waits on another from one that
 * died. The hold is put on the tab as `termData.onHold` and lasts until the
 * next message reaches the session (ChatView, where every message goes out:
 * the holder writing again, or the user typing in the tab), which is what the
 * session itself waits for.
 *
 * The same words for the tab's tooltip and the chat's banner. Requires only
 * i18n, so anything that shows holds can read them from here.
 */

'use strict';

const { t } = require('../../../i18n');

/** Two bars: paused, not over. Not the dated wait's clock, which comes back on its own. */
const PAUSE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/></svg>';

const MAX_REASON = 200;

/**
 * A hold as the tab keeps it, or null for one that says nothing usable.
 *
 * Who asked is kept three ways: its tab's id (`by`), which a restart changes;
 * its conversation's id (`bySession`), which outlives the restart; and the
 * name its tab had (`byName`), for once that tab is closed.
 * @param {{ kind?: string, reason?: string, by?: string|null, bySession?: string|null, byName?: string, at?: number }|null|undefined} hold
 * @param {number} [now]
 * @returns {{ kind?: 'question', reason: string, by: string|null, bySession: string|null, byName: string, at: number }|null}
 *   `kind` only on a question's wait: a plain hold carries none
 */
function makeHold(hold, now = Date.now()) {
  if (!hold || typeof hold !== 'object') return null;
  const reason = typeof hold.reason === 'string' ? hold.reason.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON) : '';
  const id = (v) => (typeof v === 'string' && v ? v : null);
  return {
    ...(hold.kind === 'question' ? { kind: 'question' } : {}),
    reason,
    by: id(hold.by),
    bySession: id(hold.bySession),
    byName: typeof hold.byName === 'string' ? hold.byName.trim().slice(0, 120) : '',
    at: Number.isFinite(hold.at) ? hold.at : now,
  };
}

/**
 * The hold a `tab_send` asks for: its reason, and the tab that sent it
 * (`by`, stamped on the call by the sender's hook), whose conversation and
 * name are read now, so the hold can still name it once that tab is gone.
 * Null without a reason: a send that says nothing holds nothing.
 * @param {{ reason?: string, by?: string|null }} request
 * @param {Map<any, Object>} terminals
 * @param {number} [now]
 */
function holdFrom(request, terminals, now = Date.now()) {
  const reason = typeof request?.reason === 'string' ? request.reason.trim() : '';
  if (!reason) return null;
  const by = typeof request.by === 'string' && request.by ? request.by : null;
  let caller = null;
  if (by && terminals) {
    for (const td of terminals.values()) {
      if (td?.tabId === by) { caller = td; break; }
    }
  }
  return makeHold({ reason, by, bySession: caller?.claudeSessionId || null, byName: caller?.name || '' }, now);
}

/**
 * The open tab that put it on hold, or null once that tab is closed: by its
 * tab's id, else after a restart by its conversation's.
 */
function holderOf(held, terminals) {
  if (!held || !terminals || (!held.by && !held.bySession)) return null;
  let bySession = null;
  for (const [id, td] of terminals) {
    if (held.by && td?.tabId === held.by) return { id, td };
    if (!bySession && held.bySession && td?.claudeSessionId === held.bySession) bySession = { id, td };
  }
  return bySession;
}

/** Who holds it, by the name its tab has now (renamed since, closed since). */
function holderName(held, terminals) {
  const live = holderOf(held, terminals);
  return live?.td?.name || held?.byName || '';
}

/** The first line: who it waits on, and for what. */
function holdHead(held, name = held?.byName || '') {
  if (!held) return '';
  if (held.kind === 'question') return name ? t('sessionHold.question', { name }) : t('sessionHold.questionNoName');
  return name ? t('sessionHold.hold', { name }) : t('sessionHold.holdNoName');
}

/** The tab's tooltip: who, why, and what ends it. */
function holdTitle(held, name) {
  if (!held) return '';
  return [holdHead(held, name), held.reason, t('sessionHold.resumes')].filter(Boolean).join('\n');
}

module.exports = { PAUSE_ICON, makeHold, holdFrom, holderOf, holderName, holdHead, holdTitle };
