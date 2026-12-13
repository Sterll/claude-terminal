/**
 * The sessions board: every Claude session, grouped by topic, sorted by who
 * has to act next.
 *
 * A card is a topic (terminal/topics.js) or, for a session outside any topic,
 * the session alone. It sits in exactly one column, the first that applies:
 *
 *   you      a session waits on the user (an error, a plan, a question,
 *            reports a pilot holds, something only they can do, a
 *            permission, a dated wait whose date has come, a result nobody
 *            has read), or
 *            one of its pull requests needs them or is ready to merge
 *   working  a session is running
 *   others   its pull requests wait on someone else (review, CI, a base), or
 *            a session is on hold until a date (services/SessionWaits.js)
 *   resting  nothing is going on
 *
 * The user's move comes first even while another session of the topic works:
 * that session will not unblock the one that waits.
 *
 * What a session is doing is read the way its topic's chip reads it
 * (topics.js sessionState), so the board and the tab bar never disagree; this
 * file only adds why. The rest comes from the pull requests a session opened
 * (`git.sessionOverview`, verdicts from chat/sessionPrs.js), so it says
 * nothing a tab or a Git tab does not already say. Only a session's own
 * overview counts (`mode: 'session'`): the project folder's is shared by
 * every session of the project, and would give each of them its pull request.
 *
 * Pure: the board (ui/components/MoveBoard.js) reads and draws.
 */

'use strict';

const { listTopics, normalizeTopic, sessionState, openReports } = require('../../ui/components/terminal/topics');
const { rowsOf } = require('../../ui/components/chat/sessionPrs');
const { isUserActionTool } = require('../../../shared/user-action');

const COLUMNS = ['you', 'working', 'others', 'resting'];

/** Why a session waits on the user, most pressing first. */
const SESSION_REASONS = ['error', 'plan', 'question', 'report', 'action', 'permission', 'input', 'due', 'result'];

/** Why a pull request needs the user, most pressing first; `ready` is a merge. */
const PR_REASONS = ['conflicts', 'ciFailed', 'changesRequested', 'behind', 'unpushed', 'unpublished', 'noPr', 'ready'];

/**
 * One order for every reason: a session blocked on the user, then a pull
 * request that needs them, then a result to read. An unread result asks the
 * least (nothing is stuck on it), and a card shows three reasons: two results
 * must not push a red check or a merge out of sight.
 */
const ORDER = [
  ...SESSION_REASONS.filter((r) => r !== 'result').map((r) => `session:${r}`),
  ...PR_REASONS.map((c) => `pr:${c}`),
  'session:result',
];

const rank = (reason) => {
  const i = ORDER.indexOf(reason.kind === 'session' ? `session:${reason.reason}` : `pr:${reason.verdict.code}`);
  return i < 0 ? ORDER.length : i;
};

/**
 * What one session asks of the user, or that it works or rests.
 * @param {Object} td a tab's entry in the terminals state
 * @returns {{ column: 'you'|'working'|'resting', reason?: string, tool?: string, title?: string, since?: number, count?: number, until?: string }|null}
 *   null for a tab that is not a Claude session
 */
function sessionMove(td) {
  const state = sessionState(td);
  if (!state) return null;
  if (state === 'error') return { column: 'you', reason: 'error' };
  if (state === 'working') return td.status === 'working' || td.status === 'loading' ? { column: 'working' } : { column: 'working', background: true };
  if (state === 'unread') return { column: 'you', reason: 'result' };
  if (state === 'waiting') {
    const perm = td.pendingPermission;
    if (perm) {
      const reason = perm.tool === 'ExitPlanMode' ? 'plan'
        : perm.tool === 'AskUserQuestion' ? 'question'
          : isUserActionTool(perm.tool) ? 'action'
            : 'permission';
      return { column: 'you', reason, tool: perm.tool || null, title: perm.title || null, since: perm.since || null };
    }
    // A pilot's sessions sent it reports (services/PilotReports.js): each
    // waits for the user to say what becomes of it.
    const reports = openReports(td);
    if (reports.length) return { column: 'you', reason: 'report', count: reports.length, since: Math.min(...reports.map((r) => r.at || Date.now())) };
    // A CLI tab says it waits (a permission dialog, a question) without saying which.
    if (td.attention === 'input') return { column: 'you', reason: 'input' };
    // What is left is a dated wait whose date has come.
    return { column: 'you', reason: 'due', title: td.wait?.reason || null, since: Date.parse(td.wait?.at) || null };
  }
  // Resting, or on hold until a date: the calendar's move until then.
  if (td.wait?.at) return { column: 'resting', until: td.wait.at, waitReason: td.wait.reason || '' };
  return { column: 'resting' };
}

/**
 * A session's pull request rows, when its overview is its own.
 * @param {Object|null|undefined} overview what `git.sessionOverview` answered
 */
function sessionPrRows(overview) {
  if (!overview || overview.mode !== 'session') return [];
  return rowsOf(overview);
}

/**
 * Every card, in column then priority order.
 * @param {Map<string|number, Object>} terminals the open tabs
 * @param {(td: Object) => Object|null} overviewOf a session's last overview, if read
 * @returns {Array<Object>}
 */
function buildCards(terminals, overviewOf = () => null) {
  const cards = [];
  const sessions = [];
  for (const [tabId, td] of terminals || []) {
    const move = sessionMove(td);
    if (move) sessions.push({ tabId, td, move });
  }

  const byTopic = new Map(listTopics(terminals).map((tp) => [tp.id, { topic: tp, sessions: [] }]));
  for (const s of sessions) {
    const topic = normalizeTopic(s.td.topic);
    const group = topic && byTopic.get(topic.id);
    if (group) group.sessions.push(s);
    else cards.push(card({ key: `tab:${s.tabId}`, topic: null, title: s.td.name || s.td.project?.name || '', sessions: [s] }, overviewOf));
  }
  for (const { topic, sessions: list } of byTopic.values()) {
    if (!list.length) continue;
    const { tabIds: _tabIds, ...stored } = topic;
    cards.push(card({ key: `topic:${topic.id}`, topic: stored, title: topic.name, sessions: list }, overviewOf));
  }
  return sortCards(cards);
}

function card({ key, topic, title, sessions }, overviewOf) {
  const reasons = [];
  let working = 0;
  for (const { tabId, td, move } of sessions) {
    if (move.column === 'working') working++;
    if (move.column === 'you') {
      reasons.push({ kind: 'session', reason: move.reason, tool: move.tool || null, title: move.title || null, since: move.since || null, tabId, tabName: td.name || '' });
    }
  }

  // A pull request two sessions of the topic share is one row.
  const seen = new Set();
  const prRows = [];
  for (const { tabId, td } of sessions) {
    for (const row of sessionPrRows(overviewOf(td))) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      prRows.push({ ...row, tabId });
    }
  }
  const prOf = (row) => (row.pr ? { number: row.pr.number, url: row.pr.url || null, title: row.pr.title || '' } : null);
  for (const row of prRows) {
    if (row.verdict.group === 'action' || row.verdict.group === 'ready') {
      reasons.push({ kind: 'pr', verdict: row.verdict, pr: prOf(row), tabId: row.tabId, key: row.key });
    }
  }
  reasons.sort((a, b) => rank(a) - rank(b) || (a.since || Infinity) - (b.since || Infinity));

  // Sessions on hold until a date wait on the calendar, soonest first, after
  // the pull requests that wait on someone.
  const onHold = sessions.filter((s) => s.move.until)
    .map(({ tabId, td, move }) => ({ kind: 'until', at: move.until, reason: move.waitReason || '', tabId, tabName: td.name || '' }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const waiting = [
    ...prRows.filter((r) => r.verdict.group === 'waiting')
      .map((r) => ({ kind: 'pr', verdict: r.verdict, pr: prOf(r), tabId: r.tabId, key: r.key })),
    ...onHold,
  ];
  const prs = prRows.filter((r) => r.kind === 'pr');
  const column = reasons.length ? 'you' : working ? 'working' : waiting.length ? 'others' : 'resting';
  const waitedSince = reasons.map((r) => r.since).filter(Boolean);

  return {
    key,
    topic,
    title,
    column,
    reasons,
    tabIds: sessions.map((s) => s.tabId),
    projects: [...new Set(sessions.map((s) => s.td.project?.name).filter(Boolean))],
    sessions: sessions.length,
    working,
    waiting,
    prs: prs.length,
    // Every pull request merged or closed: what is left is closing the topic.
    allMerged: prs.length > 0 && prs.every((r) => r.verdict.group === 'done'),
    since: waitedSince.length ? Math.min(...waitedSince) : null,
    // The soonest date a session of the card waits for, if any.
    until: onHold.length ? onHold[0].at : null,
    lastActivityAt: Math.max(0, ...sessions.map((s) => Date.parse(s.td.lastActivityAt || '') || 0)),
  };
}

/**
 * Column order, then inside "you" the most pressing reason and the longest
 * wait first; elsewhere the latest activity first. Never the order the tabs
 * happened to be opened in.
 */
function sortCards(cards) {
  return cards.sort((a, b) => {
    const col = COLUMNS.indexOf(a.column) - COLUMNS.indexOf(b.column);
    if (col) return col;
    const first = a.column === 'you'
      ? rank(a.reasons[0]) - rank(b.reasons[0]) || (a.since || Infinity) - (b.since || Infinity)
      : a.column === 'others' && (a.until || b.until)
        // A dated wait comes back soonest first; one waiting on someone, before.
        ? (Date.parse(a.until || '') || 0) - (Date.parse(b.until || '') || 0)
        : (a.column === 'resting' && a.allMerged !== b.allMerged ? (a.allMerged ? -1 : 1) : b.lastActivityAt - a.lastActivityAt);
    // Ties: a topic (a grouping the user made) before a lone session, then by name.
    return first || (a.topic ? 0 : 1) - (b.topic ? 0 : 1) || a.title.localeCompare(b.title);
  });
}

/** How many cards wait on the user: the badge on the Dashboard tab and the dock. */
function moveCount(cards) {
  return cards.filter((c) => c.column === 'you').length;
}

module.exports = {
  COLUMNS,
  SESSION_REASONS,
  PR_REASONS,
  sessionMove,
  sessionPrRows,
  buildCards,
  moveCount,
};
