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
 *     the user: a ticket and a session of its own in the topic (when the app
 *     has a tracker to file it in, openSession), handed to Claude in the
 *     pilot, or ignored. A ticket a topic's session tried to file itself
 *     comes here the same way (main/services/PilotGuard.js).
 *
 * A session outside any topic can still report, naming the topic it works
 * for (`topic`): the report goes to that topic's pilot. A relaunched session
 * often knows its pilot without having been filed in its topic.
 *
 * A session opened by another session of its topic, not its pilot, has a
 * lead (terminal/topics.js leadOf): the session that briefed it hears when
 * its work lands or waits on it, done and ready, and the topic's pilot never
 * heard of that work. Only those two (reportsToLead, TO_LEAD): its questions
 * and the work it finds still go to the topic's pilot, which holds the plan
 * and where the user decides about found work, so a lead does not become a
 * second pilot the user never chose, and a question about the plan does not
 * stop at a session that cannot answer it. Once the topic's pilot gives the
 * session work of its own, the end of it goes to the topic's pilot too
 * (`yielded`, topics.js ledByAfterMessage). Its lead is still told then
 * (tellLead): any message from the topic's pilot yields, an acknowledgement
 * or a "stand by" as much as a brief, since telling them apart would be a
 * guess on the pilot's wording, and a lead that heard nothing waited on its
 * session for good and never reported its own part. A lead that closed or
 * left the topic hands its sessions back to the topic's pilot, and in a
 * topic without a pilot nobody leads anybody. What a lead is sent says it is
 * one (`toLead`, messageFor): the topic's plan is not its to hold.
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
 *
 * A session its pilot gave work to owes the pilot a word until it reports
 * its own work (done, ready or a question): from the pilot's brief or any
 * message framed as the pilot's (chat/sessionMessages.js, `sender="pilot"`),
 * or a ticket the pilot's topic hands out with its brief sent
 * (services/TicketSessions.js). The user typing into it makes it theirs, and
 * it owes the pilot nothing then (`owesPilotSince`, noteMessage). The pilot
 * is not told when a session's turn ends, so main asks here, as that turn
 * ends, whether the session owes that word and whether something will wake
 * it (answerFor); a turn that ends owing it with nothing to wake it is sent
 * back once to report (main/services/UserWaitGuard.js). A review the pilot
 * briefed used to write its findings to a file and stop, and the pilot
 * waited on a word that never came. Main keeps a mark of its own, set when
 * the turn that reads the pilot's message starts rather than when it is
 * queued, and only asks about a tab it marked (main/services/PilotGuard.js);
 * what main cannot see in the messages (a ticket handed out, the user taking
 * the session over, the pilot stopping, the tab changing topic) is told to
 * it from here (`tellMain`).
 *
 * A found-work report's ticket goes in the reporting session's own tracker
 * and its ticket's team, when the session was opened for a ticket
 * (`ticketRef`, services/TicketSessions.js): what it found is an offshoot of
 * that ticket. Otherwise in the only connected tracker that can file one, and
 * its only team, or a team the user picks on the card. Never the first of
 * several: a session without a ticket says nothing about which workspace or
 * team its finding belongs to (resolveTarget). Where it goes is asked once
 * per card, as it lands, so the click does not wait on the tracker; and the
 * button is not drawn where it could only fail.
 */

'use strict';

const { t } = require('../i18n');
const { formatReport } = require('../ui/components/chat/relayedReports');
const { parseMessages } = require('../ui/components/chat/sessionMessages');
const { makeHold } = require('../ui/components/terminal/sessionHold');
const { reportsToLead, leadOf } = require('../ui/components/terminal/topics');

const api = () => window.electron_api;
const TM = () => require('../ui/components/TerminalManager');
const terminals = () => require('../state/terminals.state');

const MAX_REPORTS = 20;

const keyOf = (ref) => String(ref || '').slice(String(ref || '').indexOf(':') + 1);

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

/**
 * The kinds a session's lead hears instead of the topic's pilot: its work
 * landed or waits on it. A question about the plan and found work go to the
 * topic's pilot whatever the session's lead.
 */
const TO_LEAD = new Set(['done', 'ready']);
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
 * which pilot hears its report of `kind`: for a done or ready one, the
 * session that leads it (terminal/topics.js reportsToLead), else the topic's.
 * Without a kind, the one that would hear its done report.
 * @param {any} id
 * @param {{ kind?: string|null }} [opts]
 * @returns {{ pilotId: any, pilotTd: Object }|null}
 */
function childOf(id, { kind = null } = {}) {
  const { getTerminal, terminalsState } = terminals();
  const td = getTerminal(id);
  if (!td?.topic?.id || td.topicRole === 'pilot') return null;
  const leadId = kind == null || TO_LEAD.has(kind) ? reportsToLead(terminalsState.get().terminals, id) : null;
  const pilotId = leadId ?? TM().pilotOf(td.topic.id);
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
 * The pilot a tab's report of `kind` goes to: its lead's or its topic's
 * (childOf), or for a tab outside any topic, the pilot of the topic its
 * report names.
 */
function pilotFor(found, topicName, kind = null) {
  return childOf(found.id, { kind }) || (found.data?.topic?.id ? null : pilotNamed(topicName, found.id));
}

/** A session still at work: a turn running or starting, a prompt open, a background task. */
const atWork = (td) => td?.status === 'working' || td?.status === 'loading' || !!td?.pendingPermission || td?.backgroundTasks > 0;

/**
 * Whether a session the tab opened (`terminal_create`, `openedBy`) or last
 * wrote to (`tab_send`, `briefedBy`), both recorded in renderer.js, is still
 * at work: what it sends back when it is done wakes the tab.
 */
function helperAtWork(td) {
  if (!td?.tabId) return false;
  for (const other of terminals().getTerminals().values()) {
    if (other !== td && (other?.openedBy === td.tabId || other?.briefedBy === td.tabId) && atWork(other)) return true;
  }
  return false;
}

/**
 * Whether something will wake a session that ends its turn: a prompt open, a
 * background task, a dated wait, a scheduled job, a hold, a session it handed
 * work to still at work. A session that split its work over sessions of its
 * own and waits on them was sent back to report at every turn end.
 */
function wakesItself(td) {
  return !!td?.pendingPermission
    || td?.backgroundTasks > 0
    || !!td?.wait
    || (Array.isArray(td?.crons) && td.crons.length > 0)
    || !!td?.onHold
    || helperAtWork(td);
}

/**
 * Main's question, for the tab its stable id names: `{ pilot, pilotTab }`
 * (the name and the tab id of the pilot its report of `kind` goes to,
 * pilotFor), or null when it has none to report to. The tab id lets main
 * tell when the one a session waits on is gone (main/services/PilotGuard.js).
 *
 * A session of the topic also says whether it owes its pilot a word
 * (`owes`) and whether something will wake it (`woken`): main sends a turn
 * that ends owing that word back once, to report. One outside the topic,
 * reporting to the topic it names, owes it nothing.
 */
function answerFor(tabId, { topic = null, kind = null } = {}) {
  const found = terminals().getTerminalByTabId(tabId);
  if (!found) return null;
  const child = pilotFor(found, topic, kind);
  if (!child) return null;
  const td = found.data;
  const own = !!td?.topic?.id;
  return {
    pilot: child.pilotTd.name || '',
    ...(child.pilotTd.tabId ? { pilotTab: child.pilotTd.tabId } : {}),
    ...(own && td.owesPilotSince ? { owes: true } : {}),
    ...(own && wakesItself(td) ? { woken: true } : {}),
  };
}

/**
 * Tell main what a tab owes where only the renderer decides it
 * (main/services/PilotGuard.js setOwes). Main marks a pilot's message on its
 * own, when the turn that reads it starts: marking it here as it is queued
 * would make the turn running owe a word on a message it has not read.
 */
function tellMain(id, owes) {
  const tabId = terminals().getTerminal(id)?.tabId;
  if (!tabId) return;
  try {
    Promise.resolve(api()?.chat?.pilotOwes?.({ tabId, owes })).catch(() => {});
  } catch (e) { /* no bridge: main asks nothing of this tab */ }
}

/**
 * The pilot gave the session work: it owes the pilot a word from now, until
 * it reports its own work or the user takes it over. Kept for the app's
 * run, not saved with the tab: a restored session starts no turn before a
 * message reaches it, and one from its pilot marks it again.
 */
function mark(id) {
  if (id == null || !terminals().getTerminal(id)) return false;
  terminals().updateTerminal(id, { owesPilotSince: Date.now() });
  return true;
}

/**
 * A ticket handed out in the pilot's topic, its brief sent (TicketSessions):
 * the brief is not framed as the pilot's, so main hears it from here.
 */
function owe(id) {
  if (mark(id)) tellMain(id, true);
}

/**
 * It reported its own work, the user took it over, its pilot stopped or it
 * moved to another topic: it owes nothing, here and in main.
 */
function settle(id) {
  if (id == null || !terminals().getTerminal(id)?.owesPilotSince) return;
  terminals().updateTerminal(id, { owesPilotSince: null });
  tellMain(id, false);
}

/**
 * The topic's pilot stopped piloting: its sessions owe it nothing any more,
 * and a later pilot of the topic did not give them that work.
 */
function settleTopic(topicId) {
  if (!topicId) return;
  for (const [id, td] of terminals().getTerminals()) {
    if (td?.topic?.id === topicId) settle(id);
  }
}

/**
 * A message reaching a chat session (ChatView's send). One framed as its
 * pilot's (a brief, a tab_send) is work it owes the pilot a word on; one the
 * user types in its composer makes the session theirs. Anything else sent
 * from outside (another session's message, a dated wait or a scheduled job
 * coming back) leaves it as it was.
 * @param {{ fromOutside?: boolean }} [how] whether it came from outside the composer
 */
function noteMessage(id, text, { fromOutside = false } = {}) {
  if (id == null) return;
  const messages = parseMessages(text);
  if (fromOutside) {
    if (messages?.some((m) => m.pilot)) mark(id);
    return;
  }
  if (!messages) settle(id);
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
 * A done, ready or question entry into a pilot's conversation: sent at once
 * (queued behind its turn if it is working), or held on its card while it
 * waits on the user (releaseHeld sends it then). 'sent', 'held', or null
 * when its chat could not take it (gone since, or not mounted yet).
 */
function sendStraight(targetId, target, entry) {
  if (waitsOnUser(target)) {
    terminals().updateTerminal(targetId, { pilotReports: withReport(target.pilotReports, { ...entry, held: true }) });
    save();
    return 'held';
  }
  const res = TM().sendToTab(target.tabId, messageFor(entry), { background: true });
  return res?.ok ? 'sent' : null;
}

/**
 * A session's done or ready that went to the topic's pilot because the pilot
 * wrote to it after its lead (`yielded`, topics.js ledByAfterMessage): its
 * lead, still open and leading it, hears it too. The rule is structural, not
 * a reading of what the pilot wrote: the lead briefed the session and waits
 * on it, so whoever else hears its end, the lead does as well. Before this, a
 * pilot's "stand by" took the session away from its lead, which was never
 * told, rested with its session's work unheard of, and never reported its
 * own part (#356). Told as a copy (`reportedTo`, messageFor): the topic's
 * pilot takes the next step, the lead only checks it against its brief. No
 * toast: the user was told once, about the report itself.
 */
function tellLead(found, targetId, entry) {
  if (!TO_LEAD.has(entry.kind)) return;
  const { getTerminal, updateTerminal, terminalsState } = terminals();
  const leadId = leadOf(terminalsState.get().terminals, found.id);
  if (leadId == null || String(leadId) === String(targetId)) return;
  const lead = getTerminal(leadId);
  if (!lead?.tabId) return;
  const copy = {
    ...entry,
    id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    toLead: true,
    reportedTo: getTerminal(targetId)?.name || '',
  };
  // Its chat not mounted yet: a card, as for any report that could not go.
  if (!sendStraight(leadId, lead, copy)) {
    updateTerminal(leadId, { pilotReports: withReport(lead.pilotReports, copy) });
    save();
  }
}

/**
 * A report from main, filed on the pilot of the session that made it.
 * @returns {{ targetId: any, entry: Object, sent?: true, held?: true }|null}
 */
function deliver({ tabId, report } = {}) {
  const { getTerminalByTabId, getTerminal, updateTerminal } = terminals();
  const found = getTerminalByTabId(tabId);
  if (!found || !report) return null;
  const kind = KINDS.has(report.kind) ? report.kind : 'report';
  const child = pilotFor(found, report.topic, kind);
  const targetId = child ? child.pilotId : found.id;
  const target = getTerminal(targetId);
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
      // The ticket the session works on, when it was opened for one, and the
      // tracker it came from: where a ticket for what it found goes.
      ...(found.data.ticketRef ? { ticket: keyOf(found.data.ticketRef), connectionId: found.data.ticketConnectionId || null } : {}),
      projectId: found.data.parentProjectId || found.data.project?.id || null,
    },
    // Sent to the session's lead, not to the topic's pilot: told as such.
    ...(child && target?.topicRole !== 'pilot' ? { toLead: true } : {}),
  };
  // A question sent up: the session waits for the pilot's answer, however the
  // pilot gets it (a message, or a card when it cannot take one now). Its tab
  // says so until a message reaches it, or it looks dead meanwhile.
  if (kind === 'question' && child && target) {
    updateTerminal(found.id, { onHold: makeHold({ kind: 'question', reason: entry.title, by: target.tabId || null, bySession: target.claudeSessionId || null, byName: target.name || '', at: entry.at }) });
    save();
  }
  // Its own work reported: the session no longer owes its pilot a word.
  // Found work is someone else's and settles nothing.
  if (STRAIGHT.has(kind) && child) settle(found.id);
  // The handoff: a session whose work landed tells its pilot, which carries
  // on with the topic at once (queued behind its turn if it is working), or
  // once the user has answered it (held on its card until then). Work ready
  // and a question go the same way: the pilot acts on them, and nobody needs
  // to decide anything first.
  if (STRAIGHT.has(kind) && child && target?.tabId) {
    const res = sendStraight(targetId, target, entry);
    if (res) {
      tellLead(found, targetId, entry);
      toast({
        type: 'info',
        title: t(`pilotReports.toast.${kind}`, { session: entry.from.name, pilot: target.name || '' }),
        message: firstLine(entry),
        action: t('pilotReports.show'),
        onAction: () => show(targetId),
      });
      return { targetId, entry, [res]: true };
    }
  }
  // Found work, which waits on the user, or a report whose pilot could not
  // take it (gone since, or its chat not mounted yet): a card.
  updateTerminal(targetId, { pilotReports: withReport(target?.pilotReports, entry) });
  save();
  // A done or ready its pilot could not take now still reaches its lead.
  if (STRAIGHT.has(kind) && child) tellLead(found, targetId, entry);
  // Where its ticket would go, asked now: by the user's click the answer is in.
  if (kind === 'report') ask(entry);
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
  _targets.delete(reportId);
  terminals().updateTerminal(id, { pilotReports: list.filter((r) => r.id !== reportId) });
  save();
  return true;
}

/**
 * What the pilot is told about a report, in English like every prompt the
 * app writes, and short (chat/relayedReports.js): what it acts on, and one
 * line on what to do with it. `ticket`: whether the app can file a ticket for
 * found work; without, the pilot is not told to offer one the app cannot
 * file.
 */
function messageFor(entry, { ticket = false } = {}) {
  // A session opened for a ticket goes by it too, unless its name already does.
  const name = entry.from.name || '';
  const from = entry.from.ticket && !name.startsWith(entry.from.ticket)
    ? (name ? `${name} (${entry.from.ticket})` : entry.from.ticket)
    : name;
  const lines = [];
  if (entry.prs?.length) lines.push(`PR: ${entry.prs.join(' ')}`);
  if (entry.proof) lines.push(`Proof: ${entry.proof}`);
  if (entry.details) lines.push(entry.details);
  const elsewhere = entry.toLead && entry.reportedTo != null;
  const pilotName = entry.reportedTo ? ` (${entry.reportedTo})` : '';
  if (entry.kind === 'done' && elsewhere) {
    // A copy: the topic's pilot heard it first and takes the topic's next
    // step (tellLead). The lead is not to start that step a second time.
    lines.push(`It reported this to the topic's pilot${pilotName}, which gave it work after your brief and takes the next step. Check it against the brief you gave it, and report your own part to your pilot once it is all in. Its full account (checks, review, logs) stays in its tab.`);
  } else if (entry.kind === 'ready' && elsewhere) {
    lines.push(`It waits on the topic's pilot${pilotName}, which gave it work after your brief and takes it from there: do not review, merge or send it its next step yourself. Check it against the brief you gave it, and report your own part to your pilot once it is all in. Its full account stays in its tab.`);
  } else if (entry.kind === 'done' && entry.toLead) {
    // To the session that briefed it, which holds no plan of the topic's: it
    // carries on with its own part, and reports that to its own pilot.
    lines.push('Check it against the brief you gave it and send it its next step if it has one; report your own part to your pilot once it is all in. Its full account (checks, review, logs) stays in its tab.');
  } else if (entry.kind === 'ready' && entry.toLead) {
    lines.push('It waits on you: review or merge it if your own brief gives you that, else report it to your pilot with pilot_report, then send it its next step with tab_send. Its full account stays in its tab.');
  } else if (entry.kind === 'done') {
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
  } else if (entry.filed) {
    // Its ticket exists already (its session failed to open): a second one
    // filed by the pilot would be a duplicate in the tracker.
    lines.push(`Found outside its own work, and not done there. It is filed already, as ticket ${entry.filed.key}, but its session did not open. Ask the user what becomes of it before acting: a session of its own on ${entry.filed.key}, another session's work, or nothing. Do not file another ticket for it.`);
  } else {
    // The user handed it over from the card: Claude proposes, the user decides.
    lines.push(ticket
      ? 'Found outside its own work, and not done there. Ask the user what becomes of it before acting: a ticket and a session of its own, another session\'s work, or nothing.'
      : 'Found outside its own work, and not done there. Ask the user what becomes of it before acting: a session of its own, another session\'s work, or nothing. The app has no ticket tracker it can file this in: if the user wants a ticket, use your own tracker tools if you have any.');
  }
  return formatReport({ kind: entry.kind, from, tab: entry.from.tabId, title: entry.title, lines });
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
  const res = TM().sendToTab(td.tabId, messageFor(entry, { ticket: offersTicket(entry) }));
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
      const res = TM().sendToTab(td.tabId, held.map((entry) => messageFor(entry, { ticket: offersTicket(entry) })).join('\n\n'), { background: true });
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

/**
 * The container (a Linear team) of the ticket the reporting session works
 * on. What it found is an offshoot of that ticket, so its team is the answer;
 * the user is not asked, and the tracker's first team is never taken for it.
 * Null when the session has no ticket, or its ticket no container.
 */
async function containerOf(entry) {
  if (!entry.from.ticket) return null;
  const res = await api().issueTrackers.getIssue(entry.from.connectionId, entry.from.ticket);
  if (!res?.ok) throw new Error(t('ticketSessions.unreadable', { key: entry.from.ticket }));
  return res.issue?.container?.id || null;
}

/**
 * The tracker a report's ticket goes in: the reporting session's own while it
 * is still connected, otherwise the only connected tracker that can file
 * tickets. None with several: a session without a ticket says nothing about
 * which workspace its finding belongs to, and the first one listed would be a
 * guess.
 * @returns {Promise<{ connectionId: string|null, reason?: 'none'|'several' }>}
 */
async function connectionFor(entry) {
  const trackers = api()?.issueTrackers;
  if (!trackers?.connections || !trackers.providers) return { connectionId: null, reason: 'none' };
  const [conns, provs] = await Promise.all([trackers.connections(), trackers.providers()]);
  if (!conns?.ok) throw new Error(conns?.error || t('pilotReports.noTracker'));
  if (!provs?.ok) throw new Error(provs?.error || t('pilotReports.noTracker'));
  const canCreate = new Set((provs.providers || []).filter((p) => p.capabilities?.write?.includes('create')).map((p) => p.id));
  const usable = (conns.connections || []).filter((c) => c.available !== false && canCreate.has(c.provider));
  if (entry.from.connectionId && usable.some((c) => c.id === entry.from.connectionId)) return { connectionId: entry.from.connectionId };
  if (usable.length === 1) return { connectionId: usable[0].id };
  return { connectionId: null, reason: usable.length ? 'several' : 'none' };
}

/**
 * Where a report's ticket would go: `{ connectionId, containerId }`, or
 * `{ connectionId, containers }` when the tracker has several and nothing
 * says which (the user picks one on the card), or null when the app has no
 * tracker to file it in. The reporting ticket's team is read alongside the
 * connections, so a ticket session's card does not wait on one then the other.
 */
async function resolveTarget(entry, state) {
  const early = entry.from.connectionId && entry.from.ticket ? containerOf(entry) : null;
  early?.catch(() => { /* surfaces below when that tracker is the one, ignored otherwise */ });
  const { connectionId, reason } = await connectionFor(entry);
  state.connectionId = connectionId;
  state.reason = reason || null;
  notify();
  if (!connectionId) return null;
  if (early && connectionId === entry.from.connectionId) {
    const team = await early;
    if (team) return { connectionId, containerId: team };
  }
  const res = await api().issueTrackers.metadata(connectionId);
  if (!res?.ok) throw new Error(res?.error || t('pilotReports.createFailed'));
  const containers = Array.isArray(res.metadata?.containers) ? res.metadata.containers : [];
  // None listed: the tracker has no such thing, and the adapter files it where its tickets go.
  if (containers.length > 1) return { connectionId, containers };
  return { connectionId, containerId: containers[0]?.id || null };
}

// Where each card's ticket would go, asked once per card: as it lands, or as
// it is first drawn (a card restored from a saved tab). A question that
// failed is asked again on the next click.
const _targets = new Map(); // report id -> { connectionId, reason, promise }

function ask(entry) {
  let state = _targets.get(entry.id);
  if (!state) {
    state = { connectionId: undefined, reason: null, promise: null };
    _targets.set(entry.id, state);
  }
  if (!state.promise) {
    const promise = resolveTarget(entry, state);
    state.promise = promise;
    promise.catch(() => { if (state.promise === promise) state.promise = null; });
  }
  return state;
}

/**
 * The answer, asked again once when the question already in flight fails: a
 * read that failed as the card landed is not the answer, and "no team" taken
 * from it would file the ticket wherever the adapter puts it.
 */
async function settledTarget(entry) {
  try { return await ask(entry).promise; } catch (e) { /* asked again below */ }
  return ask(entry).promise;
}

/** Where a report's ticket would go (see resolveTarget). Rejects when the tracker could not be asked. */
async function targetFor(id, reportId) {
  const entry = find(id, reportId);
  if (!entry) throw new Error(t('pilotReports.gone'));
  return settledTarget(entry);
}

/**
 * Whether a report's card offers a ticket: found work only, since a question,
 * a part ready or a landing is the session's own. Answers at once, for
 * drawing: until the connections are known, a session opened for a ticket is
 * taken to have its tracker still, and any other to have none, so a button
 * that could only fail is never drawn.
 */
function offersTicket(entry) {
  if (entry?.kind !== 'report') return false;
  // Filed already: its session is still to open, whatever the trackers say now.
  if (entry.filed) return true;
  const { connectionId } = ask(entry);
  return connectionId === undefined ? !!entry.from.connectionId : !!connectionId;
}

/** Why a report has no ticket to offer, as the user reads it. */
function noTicketReason(entry) {
  return t(_targets.get(entry.id)?.reason === 'several' ? 'pilotReports.severalTrackers' : 'pilotReports.noTracker');
}

// Reports being turned into a ticket and a session, and the step each is at:
// what the card shows meanwhile, since the whole run takes seconds (the
// tracker twice, then `git worktree add`, which checks out every file).
const _busy = new Map(); // report id -> 'ticket' | 'worktree' | 'session'
const _listeners = new Set();

function notify() {
  for (const fn of _listeners) {
    try { fn(); } catch (e) { console.error('[PilotReports] listener failed:', e); }
  }
}

function setStep(reportId, step) {
  if (step) _busy.set(reportId, step);
  else _busy.delete(reportId);
  notify();
}

/** The step a report's ticket and session are at, or null when nothing runs for it. */
function stepOf(reportId) {
  return _busy.get(reportId) || null;
}

/**
 * Called whenever a report starts, moves on or stops being worked on, and
 * when what its card can offer becomes known. Returns the unsubscribe.
 */
function onChange(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

/**
 * A ticket for the report and a session on it in the pilot's topic, in its
 * own worktree, sent its brief at once. The ticket goes where resolveTarget
 * says; `containerId` is the team the user picked on the card when the
 * tracker has several and nothing says which. Null when one is already being
 * made for it: a second click would make a second ticket. Once the ticket is
 * created it is kept on the card (`filed`), so a session that fails to open
 * is retried on that ticket, and the error says which (`err.filed`).
 * @param {{ containerId?: string|null }} [opts]
 * @returns {Promise<{ issue: Object, id: any, dir: string, branch: string }|null>}
 */
async function openSession(id, reportId, { containerId: picked = null } = {}) {
  if (_busy.has(reportId)) return null;
  const entry = find(id, reportId);
  const td = terminals().getTerminal(id);
  if (!entry || !td) throw new Error(t('pilotReports.gone'));
  // The ticket an earlier run filed before its session failed to open: what
  // is left to do is that session, never a second ticket.
  let filed = entry.filed || null;
  setStep(reportId, filed ? 'worktree' : 'ticket');
  try {
    let issue = null;
    if (!filed) {
      const target = await settledTarget(entry);
      if (!target) throw new Error(noTicketReason(entry));
      let containerId = target.containerId ?? null;
      if (target.containers) {
        // Never the first of several: the user said which, or nothing is made.
        if (!target.containers.some((c) => c.id === picked)) throw new Error(t('pilotReports.containerNeeded'));
        containerId = picked;
      }
      const title = entry.title || entry.details.split('\n')[0].slice(0, 120) || `Follow-up of ${entry.from.ticket || entry.from.name}`;
      const description = [
        entry.details,
        entry.from.ticket ? `Found by the session working on ${entry.from.ticket}.`
          : entry.from.name ? `Found by the session "${entry.from.name}".` : '',
      ].filter(Boolean).join('\n\n');
      const created = await api().issueTrackers.createIssue(target.connectionId, { title, description, containerId });
      if (!created?.ok) throw new Error(created?.error || t('pilotReports.createFailed'));
      issue = created.issue;
      filed = { connectionId: target.connectionId, ref: issue.ref, key: issue.key || keyOf(issue.ref), title: issue.title || title };
      // On the card, and saved, before anything else can fail: the worktree
      // or the session failing used to leave the ticket in the tracker with
      // nothing here knowing it, and each retry filed one more.
      terminals().updateTerminal(id, { pilotReports: reportsOf(id).map((r) => (r.id === reportId ? { ...r, filed } : r)) });
      save();
    }
    const projects = require('../state/projects.state');
    const project = projects.getProject(entry.from.projectId) || projects.getProject(td.parentProjectId || td.project?.id) || td.project;
    let launched;
    try {
      launched = await require('./TicketSessions').launch({
        project,
        topic: td.topic || null,
        connectionId: filed.connectionId,
        ref: filed.ref,
        // Read again by its ref on a retry: the card keeps only what names it.
        ...(issue ? { issue } : {}),
        send: true,
        background: true,
        onStep: (step) => setStep(reportId, step),
      });
    } catch (e) {
      // Said with the ticket it is about, which exists from now on.
      e.filed = filed;
      throw e;
    }
    remove(id, reportId);
    return { issue: issue || { key: filed.key, ref: filed.ref, title: filed.title }, ...launched };
  } finally {
    setStep(reportId, null);
  }
}

let _wired = false;
let _unsubscribe = null;

/** Answer main's questions and take its reports. */
function init() {
  const chat = api()?.chat;
  if (_wired || !chat?.onPilotChildQuery || !chat.onPilotReport) return;
  _wired = true;
  chat.onPilotChildQuery(({ requestId, tabId, topic, kind } = {}) => {
    let child = null;
    try { child = answerFor(tabId, { topic, kind }); } catch (e) { console.error('[PilotReports] child query failed:', e); }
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
  _targets.clear();
  _busy.clear();
  _unsubscribe?.();
  _unsubscribe = null;
}

module.exports = {
  init, childOf, answerFor, owe, settle, settleTopic, noteMessage, deliver, show, reportsOf, remove, messageFor, sendToPilot, releaseHeld,
  openSession, targetFor, offersTicket, stepOf, onChange,
  _reset,
};
