/**
 * What a topic's sessions send up to its pilot.
 *
 * A topic may have a pilot: one chat session that plans the topic and hands
 * its work to the other sessions (terminal/topics.js, `topicRole: 'pilot'`).
 * Any other session of the topic reports to it with the `pilot_report` tool,
 * whether the pilot opened it, the user did, or it was moved into the topic
 * later. Main holds the call (main/services/PilotGuard.js) and asks here
 * whether the tab has a pilot to report to, since only the renderer knows the
 * topics.
 *
 * Four kinds of report:
 *
 *   - **done**: the session's work landed (its pull request merged,
 *     deployed). It goes straight to the pilot as a message, so the pilot
 *     takes the topic's next step without waiting on the user: the handoff.
 *   - **ready**: the session's part is ready but has not landed, and waits on
 *     the pilot (a pull request open and green, that its brief leaves for the
 *     pilot to review or merge). Straight to the pilot as well. Without it a
 *     session told "do not merge" had no report that fit, ended its turn on a
 *     summary the pilot never reads, and both waited on the other.
 *   - **question**: a decision for the user that changes the topic's plan or
 *     another session's work, which the session's work waits on. Straight to
 *     the pilot too, which puts it to the user and relays the answer: the
 *     user answers it once, in the pilot. The session does not ask it as well
 *     (PilotGuard), and its tab says it waits for the pilot's answer
 *     (terminal/sessionHold.js). A question about the session's own work is
 *     asked in the session instead: each report costs the pilot a turn, and a
 *     relayed question two.
 *   - **found work** (a bug, a follow-up outside the session's own): it lands
 *     on the pilot's tab as a card (`termData.pilotReports`,
 *     ui/components/chat/pilotReports.js), and nothing goes further without
 *     the user: handed to Claude in the pilot, or ignored.
 *
 * A session outside any topic can still report, naming the topic it works
 * for (`topic`): the report goes to that topic's pilot. A relaunched session
 * often knows its pilot without having been filed in its topic.
 *
 * A report whose pilot left meanwhile stays on the session that made it, as a
 * card, where the user still meets it.
 *
 * Nothing goes into a pilot's conversation while it waits on the user (a
 * question, a plan, a permission: `pendingPermission`). A message sent then
 * sat queued under the open prompt and reached Claude together with the
 * user's answer, so the session took up a report it had not asked for in the
 * middle of what it had asked. The message is held on its card instead
 * (`held`), and goes once the prompt is settled (releaseHeld). Held on the
 * card, it is saved with the tab and survives a restart, and the pilot reads
 * as waiting on the user meanwhile, since it is the user's answer that lets
 * the reports through (terminal/topics.js sessionState).
 */

'use strict';

const { t } = require('../i18n');
const { formatReport } = require('../ui/components/chat/relayedReports');
const { makeHold } = require('../ui/components/terminal/sessionHold');

const api = () => window.electron_api;
const TM = () => require('../ui/components/TerminalManager');
const terminals = () => require('../state/terminals.state');

const MAX_REPORTS = 20;

/**
 * How much of a report's details reach the pilot. A done report says what
 * landed and what it unblocks; its proof (checks, review rounds, run ids)
 * stays in the session that made it, which the pilot can read if it needs
 * to. Every character sent is re-read on each of the pilot's turns after.
 */
const MAX_DONE_DETAILS = 600;
const MAX_DETAILS = 4000;

/** The kinds that go straight to the pilot, without the user deciding first. */
const STRAIGHT = new Set(['done', 'ready', 'question']);
const KINDS = new Set(['report', ...STRAIGHT]);

const cut = (s, n) => {
  const text = String(s || '').trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

/**
 * A tab's cards with one more, the oldest dropped past MAX_REPORTS. Never a
 * held one, nor the new one: a held card is a report the pilot has not been
 * sent yet, and dropping it lost it for good (a question's session then
 * waited on an answer nobody would send).
 */
function withReport(list, entry) {
  const next = [...(Array.isArray(list) ? list : []), entry];
  let over = next.length - MAX_REPORTS;
  return over > 0 ? next.filter((r, i) => r.held || i === next.length - 1 || over-- <= 0) : next;
}

/**
 * Whether a tab is a session of a topic with a pilot (the pilot aside), and
 * which pilot.
 * @returns {{ pilotId: any, pilotTd: Object }|null}
 */
function childOf(id) {
  const { getTerminal } = terminals();
  const td = getTerminal(id);
  if (!td?.topic?.id || td.topicRole === 'pilot') return null;
  const pilotId = TM().pilotOf(td.topic.id);
  if (pilotId == null || String(pilotId) === String(id)) return null;
  const pilotTd = getTerminal(pilotId);
  return pilotTd ? { pilotId, pilotTd } : null;
}

/**
 * The pilot of the open topic a session outside it names (case aside), or
 * null: none of that name, no pilot, or the session is that pilot.
 * @returns {{ pilotId: any, pilotTd: Object }|null}
 */
function pilotNamed(topicName, id) {
  const want = String(topicName || '').trim().toLowerCase();
  if (!want) return null;
  const topic = TM().listTopics().find(tp => tp.name.toLowerCase() === want);
  if (!topic) return null;
  const pilotId = TM().pilotOf(topic.id);
  if (pilotId == null || String(pilotId) === String(id)) return null;
  const pilotTd = terminals().getTerminal(pilotId);
  return pilotTd ? { pilotId, pilotTd } : null;
}

/**
 * The pilot a tab reports to: its topic's, or for a tab outside any topic,
 * the pilot of the topic its report names.
 */
function pilotFor(found, topicName) {
  return childOf(found.id) || (found.data?.topic?.id ? null : pilotNamed(topicName, found.id));
}

/**
 * Main's question, for the tab its stable id names: `{ pilot }` (the
 * pilot's name), or null when it has none to report to.
 */
function answerFor(tabId, { topic = null } = {}) {
  const found = terminals().getTerminalByTabId(tabId);
  if (!found) return null;
  const child = pilotFor(found, topic);
  return child ? { pilot: child.pilotTd.name || '' } : null;
}

function save() {
  try { require('./TerminalSessionService').saveTerminalSessions(); } catch (e) { /* saved with the next change */ }
}

/** A tab whose session waits on the user: an open prompt nobody has answered. */
const waitsOnUser = (td) => !!td?.pendingPermission;

function toast(opts) {
  try { require('../ui/components/Toast').showToast(opts); } catch (e) { /* no toast host */ }
}

const firstLine = (entry) => entry.title || entry.details.split('\n')[0].slice(0, 120);

/**
 * A report from main, filed on the pilot of the session that made it.
 * @returns {{ targetId: any, entry: Object, sent?: true, held?: true }|null}
 */
function deliver({ tabId, report } = {}) {
  const { getTerminalByTabId, getTerminal, updateTerminal } = terminals();
  const found = getTerminalByTabId(tabId);
  if (!found || !report) return null;
  const child = pilotFor(found, report.topic);
  const targetId = child ? child.pilotId : found.id;
  const target = getTerminal(targetId);
  const kind = KINDS.has(report.kind) ? report.kind : 'report';
  const entry = {
    id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(),
    kind,
    title: String(report.title || '').slice(0, 200),
    details: cut(report.details, kind === 'done' || kind === 'ready' ? MAX_DONE_DETAILS : MAX_DETAILS),
    prs: Array.isArray(report.prs) ? report.prs.slice(0, 5).map((p) => String(p).slice(0, 300)) : [],
    proof: String(report.proof || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    from: {
      tabId,
      name: found.data.name || '',
      projectId: found.data.parentProjectId || found.data.project?.id || null,
    },
  };
  // A question sent up: the session waits for the pilot's answer, however the
  // pilot gets it (a message, or a card when it cannot take one now). Its tab
  // says so until a message reaches it, or it looks dead meanwhile.
  if (kind === 'question' && child && target) {
    updateTerminal(found.id, { onHold: makeHold({ kind: 'question', reason: entry.title, by: target.tabId || null, bySession: target.claudeSessionId || null, byName: target.name || '', at: entry.at }) });
    save();
  }
  // The handoff: a session whose work landed tells its pilot, which carries
  // on with the topic at once (queued behind its turn if it is working), or
  // once the user has answered it (held on its card until then). Work ready
  // and a question go the same way: the pilot acts on them, and nobody needs
  // to decide anything first.
  if (STRAIGHT.has(kind) && child && target?.tabId) {
    const held = waitsOnUser(target);
    const res = held ? null : TM().sendToTab(target.tabId, messageFor(entry), { background: true });
    if (held) {
      updateTerminal(targetId, { pilotReports: withReport(target.pilotReports, { ...entry, held: true }) });
      save();
    }
    if (held || res?.ok) {
      toast({
        type: 'info',
        title: t(`pilotReports.toast.${kind}`, { session: entry.from.name, pilot: target.name || '' }),
        message: firstLine(entry),
        action: t('pilotReports.show'),
        onAction: () => show(targetId),
      });
      return held ? { targetId, entry, held: true } : { targetId, entry, sent: true };
    }
  }
  // Found work, which waits on the user, or a report whose pilot could not
  // take it (gone since, or its chat not mounted yet): a card.
  updateTerminal(targetId, { pilotReports: withReport(target?.pilotReports, entry) });
  save();
  toast({
    type: 'info',
    title: t('pilotReports.toast.report', { session: entry.from.name }),
    message: firstLine(entry),
    action: t('pilotReports.show'),
    onAction: () => show(targetId),
  });
  return { targetId, entry };
}

/**
 * Bring the tab forward on its conversation: the cards sit above its
 * composer, which another of its tabs (Git, Tickets) hides.
 */
function show(id) {
  TM().revealTab?.(id);
  // A tab id is a number or `chat-…`: escaping its quotes is enough (and CSS.escape is not in jsdom).
  document.querySelector(`.terminal-wrapper[data-id="${String(id).replace(/["\\]/g, '\\$&')}"] .chat-tab[data-tab="conversation"]`)?.click();
}

function reportsOf(id) {
  const list = terminals().getTerminal(id)?.pilotReports;
  return Array.isArray(list) ? list : [];
}

function find(id, reportId) {
  return reportsOf(id).find((r) => r.id === reportId) || null;
}

/** Drop a report from a tab: dealt with, or ignored. */
function remove(id, reportId) {
  const list = reportsOf(id);
  if (!list.some((r) => r.id === reportId)) return false;
  terminals().updateTerminal(id, { pilotReports: list.filter((r) => r.id !== reportId) });
  save();
  return true;
}

/**
 * What the pilot is told about a report, in English like every prompt the
 * app writes, and short (chat/relayedReports.js): what it acts on, and one
 * line on what to do with it.
 */
function messageFor(entry) {
  const lines = [];
  if (entry.prs?.length) lines.push(`PR: ${entry.prs.join(' ')}`);
  if (entry.proof) lines.push(`Proof: ${entry.proof}`);
  if (entry.details) lines.push(entry.details);
  if (entry.kind === 'done') {
    // Sent without the user: the pilot carries on with the plan it holds, and
    // what is the user's call stays the user's.
    lines.push('Check it against the topic\'s plan and start what comes next; ask the user only what is theirs to decide. Its full account (checks, review, logs) stays in its tab.');
  } else if (entry.kind === 'ready') {
    // Ready but not landed: the session waits on the pilot, which is the one
    // to move. Said in a line, so it does not wait in turn.
    lines.push('It waits on you: review or merge it if the topic\'s plan gives you that, or tell the user it waits on them, then send it its next step with tab_send. Its full account stays in its tab.');
  } else if (entry.kind === 'question') {
    // The session was told not to ask it itself (PilotGuard): if the answer
    // never reaches it, it waits for nothing.
    lines.push('Put it to the user with AskUserQuestion, keeping the session\'s recommendation, then send their answer to its tab with tab_send, in a line or two, and change the plan if the answer does. The session waits for your message and does not ask itself.');
  } else {
    // The user handed it over from the card: Claude proposes, the user decides.
    lines.push('Found outside its own work, and not done there. Ask the user what becomes of it before acting: a session of its own, another session\'s work, or nothing.');
  }
  return formatReport({ kind: entry.kind, from: entry.from.name, tab: entry.from.tabId, title: entry.title, lines });
}

/**
 * Hand a report to Claude in the pilot's conversation (queued if it is
 * working), from its card. While the pilot waits on the user the report is
 * held on its card and goes once the prompt is settled (releaseHeld).
 */
function sendToPilot(id, reportId) {
  const entry = find(id, reportId);
  const td = terminals().getTerminal(id);
  if (!entry || !td?.tabId) throw new Error(t('pilotReports.gone'));
  if (entry.held) return true;
  if (waitsOnUser(td)) {
    terminals().updateTerminal(id, { pilotReports: reportsOf(id).map((r) => (r.id === reportId ? { ...r, held: true } : r)) });
    save();
    return true;
  }
  const res = TM().sendToTab(td.tabId, messageFor(entry));
  if (!res?.ok) throw new Error(res?.error || t('pilotReports.gone'));
  remove(id, reportId);
  return true;
}

let releasing = false;

/**
 * Send the held reports of every pilot that no longer waits on the user, as
 * one message in the order they came: one turn of the pilot for all of them,
 * rather than one each. In the background: the user may be anywhere by then.
 * A send that fails (the chat view not mounted yet, after a restart) leaves
 * them held for the next change of the tabs.
 */
function releaseHeld() {
  if (releasing) return;
  releasing = true;
  try {
    for (const [id, td] of terminals().terminalsState.get().terminals) {
      if (!td?.tabId || waitsOnUser(td)) continue;
      const held = reportsOf(id).filter((r) => r.held);
      if (!held.length) continue;
      const res = TM().sendToTab(td.tabId, held.map(messageFor).join('\n\n'), { background: true });
      if (!res?.ok) continue;
      const sent = new Set(held.map((r) => r.id));
      terminals().updateTerminal(id, { pilotReports: reportsOf(id).filter((r) => !sent.has(r.id)) });
      save();
    }
  } catch (e) {
    console.error('[PilotReports] sending held reports failed:', e);
  } finally {
    releasing = false;
  }
}

let _wired = false;
let _unsubscribe = null;

/** Answer main's questions and take its reports. */
function init() {
  const chat = api()?.chat;
  if (_wired || !chat?.onPilotChildQuery || !chat.onPilotReport) return;
  _wired = true;
  chat.onPilotChildQuery(({ requestId, tabId, topic } = {}) => {
    let child = null;
    try { child = answerFor(tabId, { topic }); } catch (e) { console.error('[PilotReports] child query failed:', e); }
    chat.answerPilotChild({ requestId, child });
  });
  chat.onPilotReport((data) => {
    try { deliver(data); } catch (e) { console.error('[PilotReports] delivery failed:', e); }
  });
  // A pilot's prompt settled: what was held for it goes.
  _unsubscribe = terminals().terminalsState.subscribe(releaseHeld);
}

function _reset() {
  _wired = false;
  _unsubscribe?.();
  _unsubscribe = null;
}

module.exports = {
  init, childOf, answerFor, deliver, show, reportsOf, remove, messageFor, sendToPilot, releaseHeld,
  _reset,
};
