/**
 * What a topic's session sends up to its pilot (services/PilotReports.js),
 * and the cards the pilot shows for it (ui/components/chat/pilotReports.js).
 * TerminalManager, the toast and the save are faked; the tabs' state is real.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  pilotOf: jest.fn(),
  listTopics: jest.fn(() => [{ id: 'tp1', name: 'Checkout', color: 'blue', tabIds: [1, 2, 4] }]),
  sendToTab: jest.fn(() => ({ ok: true })),
  revealTab: jest.fn(),
}));
jest.mock('../../src/renderer/ui/components/Toast', () => ({ showToast: jest.fn() }));
jest.mock('../../src/renderer/services/TerminalSessionService', () => ({ saveTerminalSessions: jest.fn() }));
jest.mock('../../src/renderer/services/TicketSessions', () => ({ launch: jest.fn(async () => ({ id: 300, dir: '/code/acme-demo-20', branch: 'demo-20' })) }));

const Reports = require('../../src/renderer/services/PilotReports');
const { createPilotReports, actionsFor } = require('../../src/renderer/ui/components/chat/pilotReports');
const { parseReports } = require('../../src/renderer/ui/components/chat/relayedReports');
const TM = require('../../src/renderer/ui/components/TerminalManager');
const { showToast } = require('../../src/renderer/ui/components/Toast');
const { terminalsState, getTerminal, updateTerminal } = require('../../src/renderer/state/terminals.state');

const project = { id: 'p1', name: 'acme', path: '/code/acme' };
const topic = { id: 'tp1', name: 'Checkout', color: 'blue' };
let api;

beforeEach(() => {
  jest.clearAllMocks();
  TM.sendToTab.mockReturnValue({ ok: true });
  terminalsState.set({ terminals: new Map([
    [1, { project, mode: 'chat', name: 'Checkout plan', tabId: 't-pilot', topic, topicRole: 'pilot' }],
    [2, { project, mode: 'chat', name: 'Fix the export', tabId: 't-12', topic }],
    [3, { project, mode: 'chat', name: 'Loose', tabId: 't-loose' }],
    // Relaunched, then filed in the topic by hand: the pilot did not open it.
    [4, { project, mode: 'chat', name: 'Import retry', tabId: 't-relaunched', topic }],
  ]) });
  TM.pilotOf.mockImplementation((topicId) => (topicId === 'tp1' ? 1 : null));
  api = { chat: { onPilotChildQuery: jest.fn(), onPilotReport: jest.fn(), answerPilotChild: jest.fn(), pilotOwes: jest.fn(async () => {}) } };
  window.electron_api = api;
  Reports._reset();
});

afterEach(() => { document.body.innerHTML = ''; });

const REPORT = { kind: 'report', title: 'parseDate is off by one', details: 'src/date.js:40' };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('who reports to whom', () => {
  test('every session of a topic with a pilot reports to that pilot, however it got there', () => {
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot' });
    expect(Reports.answerFor('t-relaunched')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot' });
    expect(Reports.answerFor('t-pilot')).toBeNull();
    expect(Reports.answerFor('t-loose')).toBeNull();
    expect(Reports.answerFor('t-gone')).toBeNull();
    TM.pilotOf.mockReturnValue(null);
    expect(Reports.answerFor('t-12')).toBeNull();
  });

  test('a session outside any topic reports to the pilot of the topic it names; a wrong name or a session in another topic gets nothing more', () => {
    expect(Reports.answerFor('t-loose', { topic: 'checkout' })).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot' });
    expect(Reports.answerFor('t-loose', { topic: 'Billing' })).toBeNull();
    expect(Reports.answerFor('t-loose')).toBeNull();
    // A session in a topic reports to its own pilot, whatever name it gives.
    expect(Reports.answerFor('t-12', { topic: 'Billing' })).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot' });
    // The pilot cannot report to itself.
    expect(Reports.answerFor('t-pilot', { topic: 'Checkout' })).toBeNull();
  });

  test('main\'s questions are answered, its reports filed', () => {
    Reports.init();
    api.chat.onPilotChildQuery.mock.calls[0][0]({ requestId: 'q1', tabId: 't-12' });
    expect(api.chat.answerPilotChild).toHaveBeenCalledWith({ requestId: 'q1', child: { pilot: 'Checkout plan', pilotTab: 't-pilot' } });
    api.chat.onPilotReport.mock.calls[0][0]({ tabId: 't-12', report: REPORT });
    expect(getTerminal(1).pilotReports).toHaveLength(1);
  });

  test('a topic nobody made a pilot of (the default): main hears there is none, and nothing reaches any tab', () => {
    TM.pilotOf.mockReturnValue(null);
    updateTerminal(1, { topicRole: null });
    Reports.init();
    api.chat.onPilotChildQuery.mock.calls[0][0]({ requestId: 'q2', tabId: 't-12', topic: 'Checkout' });
    expect(api.chat.answerPilotChild).toHaveBeenCalledWith({ requestId: 'q2', child: null });
    // No message, so no turn anywhere; no card, no hold, no toast.
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    for (const id of [1, 2, 3, 4]) {
      expect(getTerminal(id).pilotReports).toBeUndefined();
      expect(getTerminal(id).onHold).toBeUndefined();
    }
  });
});

describe('a report', () => {
  test('found work lands on the pilot as a card, saved, with a toast that leads there', () => {
    const { targetId, entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    expect(targetId).toBe(1);
    expect(entry).toMatchObject({ kind: 'report', title: REPORT.title, details: REPORT.details, from: { tabId: 't-12', name: 'Fix the export', projectId: 'p1' } });
    expect(getTerminal(1).pilotReports).toEqual([entry]);
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(require('../../src/renderer/services/TerminalSessionService').saveTerminalSessions).toHaveBeenCalled();
    expect(showToast.mock.calls[0][0].title).toBe('Fix the export sent something to the pilot');
    // The toast brings the pilot forward on its conversation, where the cards are.
    document.body.innerHTML = '<div class="terminal-wrapper" data-id="1"><button class="chat-tab" data-tab="conversation"></button></div>';
    const onConversation = jest.fn();
    document.querySelector('[data-tab="conversation"]').addEventListener('click', onConversation);
    showToast.mock.calls[0][0].onAction();
    expect(TM.revealTab).toHaveBeenCalledWith(1);
    expect(onConversation).toHaveBeenCalled();
  });

  test('done: handed straight to the pilot as a message, no card, and the toast says the pilot takes over', () => {
    const res = Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'Export v2 is live: the import can start', details: 'Pull request merged, release run green' } });
    expect(res).toMatchObject({ targetId: 1, sent: true });
    const [tabId, text, opts] = TM.sendToTab.mock.calls[0];
    expect(tabId).toBe('t-pilot');
    expect(opts).toEqual({ background: true });
    expect(text).toContain('<pilot-report kind="done" from="Import retry" tab="t-relaunched" title="Export v2 is live: the import can start">');
    expect(text).toContain('Pull request merged, release run green');
    expect(text).toContain('start what comes next');
    expect(getTerminal(1).pilotReports || []).toEqual([]);
    expect(showToast.mock.calls[0][0].title).toBe('Import retry landed: Checkout plan takes the next step');
  });

  test('done: what the pilot acts on, short; links and proof apart, the account cut at 600 characters', () => {
    const account = `Unblocks the import. ${'Check run 42 green, review round 1 clean. '.repeat(40)}`;
    Reports.deliver({ tabId: 't-12', report: { kind: 'done', title: 'Export is live', details: account, prs: ['https://github.com/acme/web/pull/41'], proof: 'merge 1a2b3c4,\n deploy run 1234 green' } });
    const text = TM.sendToTab.mock.calls[0][1];
    expect(text).toContain('PR: https://github.com/acme/web/pull/41');
    expect(text).toContain('Proof: merge 1a2b3c4, deploy run 1234 green');
    expect(text).toContain('Unblocks the import.');
    expect(text).toContain('…');
    expect(text).toContain('Its full account (checks, review, logs) stays in its tab.');
    expect(text.length).toBeLessThan(1100);
    // Found work keeps what another session needs to pick it up.
    const { entry } = Reports.deliver({ tabId: 't-12', report: { ...REPORT, details: account } });
    expect(entry.details).toBe(account.trim());
  });

  test('ready: straight to the pilot, which is told the session waits on it', () => {
    const res = Reports.deliver({ tabId: 't-12', report: { kind: 'ready', title: 'PR 87 is ready', details: 'Not merged, as the brief says.', prs: ['https://github.com/acme/web/pull/87'], proof: 'head 4f1c2a9, 15 checks green' } });
    expect(res).toMatchObject({ targetId: 1, sent: true });
    const text = TM.sendToTab.mock.calls[0][1];
    expect(text).toContain('kind="ready"');
    expect(text).toContain('It waits on you');
    expect(showToast.mock.calls[0][0].title).toBe('Fix the export is ready: Checkout plan takes it from there');
  });

  test('a question: handed straight to the pilot, which asks the user and relays the answer; the session waits on it', () => {
    const res = Reports.deliver({ tabId: 't-12', report: { kind: 'question', title: 'Split the export change in three pull requests?', details: '30 files, over the limit of 20. Recommended: split.' } });
    expect(res).toMatchObject({ targetId: 1, sent: true });
    const [tabId, text, opts] = TM.sendToTab.mock.calls[0];
    expect(tabId).toBe('t-pilot');
    expect(opts).toEqual({ background: true });
    expect(text).toContain('<pilot-report kind="question" from="Fix the export" tab="t-12" title="Split the export change in three pull requests?">');
    expect(text).toContain('Recommended: split.');
    expect(text).toContain('send their answer to its tab with tab_send, in a line or two');
    expect(getTerminal(1).pilotReports || []).toEqual([]);
    expect(showToast.mock.calls[0][0].title).toBe('Fix the export has a question for you: Checkout plan asks it');
    // The session waits for the answer: its tab says whose (terminal/sessionHold.js).
    expect(getTerminal(2).onHold).toEqual({ kind: 'question', reason: 'Split the export change in three pull requests?', by: 't-pilot', bySession: null, byName: 'Checkout plan', at: expect.any(Number) });
  });

  test('found work or a done report puts nothing on hold; a question with no pilot to take it neither', () => {
    Reports.deliver({ tabId: 't-12', report: REPORT });
    Reports.deliver({ tabId: 't-12', report: { kind: 'done', title: 'Landed', details: 'x' } });
    Reports.deliver({ tabId: 't-loose', report: { kind: 'question', title: 'Split?', details: 'x' } });
    expect(getTerminal(2).onHold).toBeUndefined();
    expect(getTerminal(3).onHold).toBeUndefined();
  });

  test('from a session outside any topic, naming one: to that topic\'s pilot', () => {
    const res = Reports.deliver({ tabId: 't-loose', report: { kind: 'done', title: 'Nightly export ran', details: 'staging', topic: 'Checkout' } });
    expect(res).toMatchObject({ targetId: 1, sent: true });
    expect(TM.sendToTab.mock.calls[0][1]).toContain('<pilot-report kind="done" from="Loose"');
  });

  test('done, when the pilot cannot take the message: a card on the pilot instead', () => {
    TM.sendToTab.mockReturnValueOnce({ ok: false, error: 'Chat view not ready yet' });
    const res = Reports.deliver({ tabId: 't-12', report: { kind: 'done', title: 'Landed', details: 'x' } });
    expect(res.sent).toBeUndefined();
    expect(getTerminal(1).pilotReports.map(r => r.kind)).toEqual(['done']);
  });

  test('whose pilot left meanwhile stays on the session that made it', () => {
    TM.pilotOf.mockReturnValue(null);
    expect(Reports.deliver({ tabId: 't-12', report: REPORT }).targetId).toBe(2);
    expect(getTerminal(2).pilotReports).toHaveLength(1);
  });

  test('handed to the pilot as a message from its card, then gone from the list', () => {
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    Reports.sendToPilot(1, entry.id);
    const [tabId, text, opts] = TM.sendToTab.mock.calls[0];
    expect(tabId).toBe('t-pilot');
    // The user is on the pilot when they click it: in the foreground.
    expect(opts).toBeUndefined();
    expect(text).toContain('<pilot-report kind="found-work" from="Fix the export" tab="t-12" title="parseDate is off by one">');
    // The pilot asks the user, it does not act on its own.
    expect(text).toContain('Ask the user what becomes of it before acting');
    expect(getTerminal(1).pilotReports).toEqual([]);
  });

  test('a send that fails keeps the card and says why', () => {
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    TM.sendToTab.mockReturnValueOnce({ ok: false, error: 'Chat view not ready yet' });
    expect(() => Reports.sendToPilot(1, entry.id)).toThrow('Chat view not ready yet');
    expect(Reports.reportsOf(1)).toHaveLength(1);
    expect(() => Reports.sendToPilot(1, 'r-gone')).toThrow('This report is no longer there');
  });
});

describe('a session that owes its pilot a word', () => {
  const { formatMessage } = require('../../src/renderer/ui/components/chat/sessionMessages');
  const fromPilot = (text) => formatMessage({ text, from: 'Checkout plan', tab: 't-pilot', pilot: true });

  test('main hears whether it owes one, and whether something will wake it', () => {
    Reports.owe(2);
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true });
    const wakers = [
      { pendingPermission: { requestId: 'r1' } },
      { backgroundTasks: 1 },
      { wait: { at: 1_800_000_100_000 } },
      { crons: [{ id: 'c1' }] },
      { onHold: { reason: 'A review reads its worktree' } },
    ];
    for (const waker of wakers) {
      updateTerminal(2, waker);
      expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true, woken: true });
      updateTerminal(2, { pendingPermission: null, backgroundTasks: 0, wait: null, crons: [], onHold: null });
    }
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true });
    // Only a member of the topic: one outside it, naming the topic, owes its pilot nothing.
    Reports.owe(3);
    expect(Reports.answerFor('t-loose', { topic: 'checkout' })).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot' });
    // No pilot (the default): nothing to owe, nothing said.
    TM.pilotOf.mockReturnValue(null);
    expect(Reports.answerFor('t-12')).toBeNull();
  });

  test('from its pilot\'s message; another session\'s or a plain one from outside leaves it as it was', () => {
    Reports.noteMessage(2, 'The check "lint" fails on #41.', { fromOutside: true });
    Reports.noteMessage(2, formatMessage({ text: 'Can you rebase?', from: 'Import retry', tab: 't-relaunched' }), { fromOutside: true });
    expect(getTerminal(2).owesPilotSince).toBeUndefined();
    Reports.noteMessage(2, fromPilot('Review PR 87, write the findings to findings.md.'), { fromOutside: true });
    expect(getTerminal(2).owesPilotSince).toEqual(expect.any(Number));
    // A dated wait coming back, or another session writing: still owed.
    Reports.noteMessage(2, 'Time to check the rollout.', { fromOutside: true });
    expect(getTerminal(2).owesPilotSince).toEqual(expect.any(Number));
  });

  test('the user typing into it makes it theirs', () => {
    Reports.noteMessage(2, fromPilot('Review PR 87.'), { fromOutside: true });
    Reports.noteMessage(2, 'where are you at?');
    expect(getTerminal(2).owesPilotSince).toBeNull();
  });

  test.each(['done', 'ready', 'question'])('a %s report settles it; found work does not', (kind) => {
    Reports.owe(2);
    Reports.deliver({ tabId: 't-12', report: REPORT });
    expect(Reports.answerFor('t-12')).toMatchObject({ owes: true });
    Reports.deliver({ tabId: 't-12', report: { kind, title: 'Review of PR 87: two LOW findings', details: 'findings.md' } });
    expect(Reports.answerFor('t-12')).not.toHaveProperty('owes');
  });

  test('main hears what only the renderer decides: a ticket handed out owes, the user taking over settles; a pilot\'s message it reads itself', () => {
    // Told as it is queued, the pilot's message would make the turn running
    // owe a word on a message it has not read: main marks it as it is read.
    Reports.noteMessage(2, fromPilot('Review PR 87.'), { fromOutside: true });
    expect(api.chat.pilotOwes).not.toHaveBeenCalled();
    Reports.noteMessage(2, 'where are you at?');
    expect(api.chat.pilotOwes).toHaveBeenLastCalledWith({ tabId: 't-12', owes: false });
    Reports.owe(2);
    expect(api.chat.pilotOwes).toHaveBeenLastCalledWith({ tabId: 't-12', owes: true });
    api.chat.pilotOwes.mockClear();
    // Nothing owed, nothing to say.
    Reports.settle(4);
    expect(api.chat.pilotOwes).not.toHaveBeenCalled();
  });

  test('a session it opened or wrote to, still at work, will wake it: what it sends back when done', () => {
    // A session waiting on sessions of its own was sent back at every turn end.
    Reports.owe(2);
    terminalsState.get().terminals.set(5, { project, mode: 'chat', name: 'Helper', tabId: 't-help', openedBy: 't-12', status: 'working' });
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true, woken: true });
    // At rest, it will send nothing more on its own.
    updateTerminal(5, { status: 'ready' });
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true });
    // A prompt open, or a background task, is still at work.
    updateTerminal(5, { backgroundTasks: 1 });
    expect(Reports.answerFor('t-12')).toMatchObject({ woken: true });
    updateTerminal(5, { backgroundTasks: 0, openedBy: null, briefedBy: 't-12', status: 'loading' });
    expect(Reports.answerFor('t-12')).toMatchObject({ woken: true });
    // One another session opened says nothing about this one.
    updateTerminal(5, { briefedBy: 't-relaunched' });
    expect(Reports.answerFor('t-12')).toEqual({ pilot: 'Checkout plan', pilotTab: 't-pilot', owes: true });
  });

  test('its pilot stopping settles every session of the topic', () => {
    Reports.owe(2);
    Reports.owe(4);
    Reports.settleTopic('tp1');
    expect(getTerminal(2).owesPilotSince).toBeNull();
    expect(getTerminal(4).owesPilotSince).toBeNull();
    expect(api.chat.pilotOwes).toHaveBeenCalledWith({ tabId: 't-relaunched', owes: false });
  });
});

describe('a pilot holding reports waits on the user', () => {
  const { sessionMove } = require('../../src/renderer/services/dashboard/moves');
  const { sessionState, topicActivity, topicRowRank } = require('../../src/renderer/ui/components/terminal/topics');
  const { waitOf } = require('../../src/renderer/ui/components/terminal/yourTurn');

  test('on the board, in its chip, on its row and in "your turn", until each is dealt with; its own question comes first', () => {
    const at = Date.now() - 1000;
    const pilot = { mode: 'chat', status: 'ready', topic, topicRole: 'pilot', pilotReports: [{ id: 'r1', at }, { id: 'r2', at: at + 10 }] };
    expect(sessionState(pilot)).toBe('waiting');
    expect(sessionMove(pilot)).toEqual({ column: 'you', reason: 'report', count: 2, since: at });
    expect(topicActivity(new Map([[1, pilot]]), [1]).waiting).toBe(1);
    expect(topicRowRank(pilot)).toBe(0);
    expect(waitOf(pilot)).toEqual({ reason: 'report', since: at });
    // Working on something else does not settle a report.
    expect(sessionMove({ ...pilot, status: 'working' }).reason).toBe('report');
    expect(sessionMove({ ...pilot, pendingPermission: { tool: 'AskUserQuestion' } }).reason).toBe('question');
    expect(sessionMove({ ...pilot, pilotReports: [] }).column).toBe('resting');
    // A held report is decided already: it waits on the open prompt, not on the user.
    expect(sessionMove({ ...pilot, pilotReports: [{ id: 'r1', at, held: true }] }).column).toBe('resting');
  });
});

describe('a pilot waiting on the user gets nothing in its conversation until it has its answer', () => {
  const ACTION = { requestId: 'perm-1', tool: 'mcp__claude-terminal__request_user_action', since: Date.now() };

  test('a report handed over is held on its card; it goes once the prompt is settled', () => {
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    updateTerminal(1, { pendingPermission: ACTION });

    expect(Reports.sendToPilot(1, entry.id)).toBe(true);
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(getTerminal(1).pilotReports).toEqual([{ ...entry, held: true }]);
    // Decided: it asks nothing more of the user.
    const { sessionMove } = require('../../src/renderer/services/dashboard/moves');
    expect(sessionMove({ ...getTerminal(1), pendingPermission: null }).column).toBe('resting');

    // Still waiting: still held.
    Reports.releaseHeld();
    expect(TM.sendToTab).not.toHaveBeenCalled();

    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab).toHaveBeenCalledTimes(1);
    const [tabId, text, opts] = TM.sendToTab.mock.calls[0];
    expect(tabId).toBe('t-pilot');
    expect(text).toContain('kind="found-work"');
    expect(opts).toEqual({ background: true });
    expect(getTerminal(1).pilotReports).toEqual([]);
  });

  test('once wired, the prompt settling is what sends it', async () => {
    Reports.init();
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    updateTerminal(1, { pendingPermission: ACTION });
    Reports.sendToPilot(1, entry.id);
    await flush();
    expect(TM.sendToTab).not.toHaveBeenCalled();

    updateTerminal(1, { pendingPermission: null });
    await flush();
    expect(TM.sendToTab).toHaveBeenCalledTimes(1);
    expect(Reports.reportsOf(1)).toEqual([]);
  });

  test('done: held for the pilot rather than sent, then sent', () => {
    updateTerminal(1, { pendingPermission: ACTION });
    const res = Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'Export is live', details: 'PR merged, release green' } });
    expect(res).toMatchObject({ targetId: 1, held: true });
    expect(res.sent).toBeUndefined();
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(getTerminal(1).pilotReports).toEqual([{ ...res.entry, held: true }]);
    expect(showToast.mock.calls[0][0].title).toBe('Import retry landed: Checkout plan takes the next step');

    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab.mock.calls[0][1]).toContain('kind="done"');
    expect(getTerminal(1).pilotReports).toEqual([]);
  });

  test('a question: held for the pilot like the handoff, then sent', () => {
    updateTerminal(1, { pendingPermission: ACTION });
    const res = Reports.deliver({ tabId: 't-12', report: { kind: 'question', title: 'Split the export change?', details: 'Recommended: split.' } });
    expect(res).toMatchObject({ targetId: 1, held: true });
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(getTerminal(1).pilotReports).toEqual([{ ...res.entry, held: true }]);
    expect(getTerminal(2).onHold).toMatchObject({ kind: 'question', by: 't-pilot' });

    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab.mock.calls[0][1]).toContain('kind="question"');
    expect(getTerminal(1).pilotReports).toEqual([]);
  });

  test('a held question outlives a flood of found work past the card limit; the oldest found work goes', () => {
    updateTerminal(1, { pendingPermission: ACTION });
    const question = Reports.deliver({ tabId: 't-12', report: { kind: 'question', title: 'Ship the export before the billing change?', details: 'Recommended: export first.' } }).entry;
    const found = [];
    for (let i = 0; i < 25; i++) found.push(Reports.deliver({ tabId: 't-12', report: { ...REPORT, title: `Finding ${i}` } }).entry);

    const ids = Reports.reportsOf(1).map((r) => r.id);
    expect(ids).toHaveLength(20);
    expect(ids[0]).toBe(question.id);
    expect(ids.slice(1)).toEqual(found.slice(-19).map((r) => r.id));

    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab.mock.calls[0][1]).toContain('title="Ship the export before the billing change?"');
  });

  test('several go as one message, in the order they came; a send that fails keeps them all held', () => {
    const a = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    const b = Reports.deliver({ tabId: 't-12', report: { ...REPORT, title: 'Second finding' } }).entry;
    updateTerminal(1, { pendingPermission: ACTION });
    Reports.sendToPilot(1, a.id);
    Reports.sendToPilot(1, b.id);
    updateTerminal(1, { pendingPermission: null });

    TM.sendToTab.mockReturnValueOnce({ ok: false, error: 'Chat view not ready yet' });
    Reports.releaseHeld();
    expect(TM.sendToTab).toHaveBeenCalledTimes(1);
    expect(Reports.reportsOf(1).map((r) => [r.id, r.held])).toEqual([[a.id, true], [b.id, true]]);

    // One send: one turn of the pilot for all of them.
    Reports.releaseHeld();
    expect(TM.sendToTab).toHaveBeenCalledTimes(2);
    const text = TM.sendToTab.mock.calls[1][1];
    // The chat folds the message to one line per report.
    expect(parseReports(text).map((r) => r.title)).toEqual([REPORT.title, 'Second finding']);
    expect(Reports.reportsOf(1)).toEqual([]);
  });
});

describe('the cards above the pilot\'s composer', () => {
  const ACTION = { requestId: 'perm-1', tool: 'mcp__claude-terminal__request_user_action', since: Date.now() };
  const mount = (deps = {}) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    return { host, cards: createPilotReports({ hostEl: host, getTerminalId: () => 1, ...deps }) };
  };

  test('what a card offers is decided in one place: send it to Claude or ignore it; held, only ignore it', () => {
    expect(actionsFor({ kind: 'report' }).map((a) => [a.act, a.label, !!a.primary])).toEqual([['send', 'Ask Claude here', true], ['dismiss', 'Ignore', false]]);
    expect(actionsFor({ kind: 'done' })[0].label).toBe('Start the next step');
    expect(actionsFor({ kind: 'ready' })[0].label).toBe('Start the next step');
    expect(actionsFor({ kind: 'question' })[0].label).toBe('Ask Claude here');
    expect(actionsFor({ kind: 'report', held: true }).map((a) => a.act)).toEqual(['dismiss']);
  });

  test('one per report, folded to a line with the first action; unfolded, the report reads first, then every action', async () => {
    const { host, cards } = mount();
    expect(host.hidden).toBe(true);

    const a = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    TM.sendToTab.mockReturnValueOnce({ ok: false, error: 'busy' });
    const b = Reports.deliver({ tabId: 't-12', report: { kind: 'done', title: 'Export is live', details: 'Unblocks the import.', prs: ['https://github.com/acme/web/pull/41'], proof: 'merge 1a2b3c4' } }).entry;
    await flush();
    expect(host.hidden).toBe(false);
    expect(host.querySelectorAll('.pilot-report')).toHaveLength(2);
    const card = (r) => host.querySelector(`[data-id="${r.id}"]`);
    expect(card(a).dataset.kind).toBe('report');
    expect(card(b).dataset.kind).toBe('done');
    // Who sent it and how, in a few words; the full sentence on hover.
    expect(card(a).querySelector('.pilot-report-head').textContent).toBe('Fix the export · outside its own work');
    expect(card(a).querySelector('.pilot-report-head').title).toMatch(/What should the pilot do with it/);
    expect(card(b).querySelector('.pilot-report-head').textContent).toBe('Fix the export · finished');

    // Folded: one line, its first action filled, no details.
    expect([...card(a).children].map((el) => el.className)).toEqual(['pilot-report-line']);
    expect([...card(a).querySelector('.pilot-report-line').children].map((el) => el.className)).toEqual(['pilot-report-summary', 'pilot-report-quick', 'pilot-report-toggle']);
    expect(card(a).querySelectorAll('.pilot-report-btn')).toHaveLength(1);
    expect(card(a).querySelector('.pilot-report-quick .pilot-report-btn.primary').dataset.act).toBe('send');
    expect(card(b).querySelector('.pilot-report-quick .pilot-report-btn').textContent).toBe('Start the next step');

    // Unfolded: the details, a done report's links and proof, then every button.
    card(b).querySelector('.pilot-report-toggle').click();
    expect(card(b).dataset.open).toBe('true');
    expect(card(b).querySelector('.pilot-report-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(card(b).querySelector('.pilot-report-toggle').getAttribute('aria-label')).toBe('Show less');
    expect(document.activeElement).toBe(card(b).querySelector('.pilot-report-toggle'));
    expect(card(b).querySelector('.pilot-report-quick')).toBeNull();
    const body = card(b).querySelector('.pilot-report-body');
    expect([...body.children].map((el) => el.className)).toEqual(['pilot-report-details', 'pilot-report-proof', 'pilot-report-proof', 'pilot-report-foot']);
    expect(body.querySelector('.pilot-report-details').textContent).toBe('Unblocks the import.');
    expect([...body.querySelectorAll('[data-act]')].map((el) => el.dataset.act)).toEqual(['send', 'dismiss']);

    // A redraw from elsewhere leaves it unfolded; the summary folds it back.
    updateTerminal(2, { status: 'working' });
    await flush();
    expect(card(b).dataset.open).toBe('true');
    card(b).querySelector('.pilot-report-summary').click();
    expect(card(b).dataset.open).toBe('false');

    // Each button does its part.
    card(a).querySelector('[data-act="send"]').click();
    expect(TM.sendToTab.mock.calls.at(-1)[1]).toContain('kind="found-work"');
    card(b).querySelector('.pilot-report-toggle').click();
    card(b).querySelector('[data-act="dismiss"]').click();
    await flush();
    expect(host.hidden).toBe(true);
    cards.destroy();
  });

  test('a send that fails says so and keeps the card', async () => {
    const { host, cards } = mount();
    const a = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    await flush();
    TM.sendToTab.mockReturnValueOnce({ ok: false, error: 'Chat view not ready yet' });
    host.querySelector(`[data-id="${a.id}"] [data-act="send"]`).click();
    expect(showToast).toHaveBeenLastCalledWith({ type: 'error', message: 'Could not do it: Chat view not ready yet' });
    expect(Reports.reportsOf(1)).toHaveLength(1);
    cards.destroy();
  });

  test('a held card says it waits and offers only to drop it, which sends nothing', async () => {
    const { host, cards } = mount();
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    updateTerminal(1, { pendingPermission: ACTION });
    Reports.sendToPilot(1, entry.id);
    await flush();

    const card = host.querySelector(`[data-id="${entry.id}"]`);
    expect(card.dataset.held).toBe('true');
    expect(card.querySelector('.pilot-report-held').textContent).toBe('Not sent to Claude yet: it is waiting for your answer first');
    expect(card.querySelector('[data-act="send"]')).toBeNull();

    card.querySelector('[data-act="dismiss"]').click();
    await flush();
    expect(host.hidden).toBe(true);
    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab).not.toHaveBeenCalled();
    cards.destroy();
  });
});

describe('the stack over the pilot\'s composer stays short', () => {
  const QUESTION = { requestId: 'perm-7', tool: 'AskUserQuestion', since: Date.now() };
  const mount = (deps = {}) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    return { host, cards: createPilotReports({ hostEl: host, getTerminalId: () => 1, ...deps }) };
  };

  test('held reports share one line that leads to the prompt they wait on; their cards unfold under it', async () => {
    const revealPrompt = jest.fn(() => true);
    const { host, cards } = mount({ revealPrompt });
    updateTerminal(1, { pendingPermission: QUESTION });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'Step 1 live', details: 'x' } });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'Step 2 live', details: 'y' } });
    Reports.deliver({ tabId: 't-12', report: { kind: 'question', title: 'Split it?', details: 'Recommended: split.' } });
    await flush();

    const group = () => host.querySelector('.pilot-report-group');
    expect(host.children).toHaveLength(1);
    expect(group().querySelector('.pilot-report-head').textContent).toBe('3 reports are waiting for your answer to Claude');
    expect(group().querySelector('.pilot-report-head').title).toBe('Not sent to Claude yet: it is waiting for your answer first');
    // Folded, none of the cards is drawn.
    expect(group().querySelector('[data-id]')).toBeNull();

    group().querySelector('[data-act="reveal-prompt"]').click();
    expect(revealPrompt).toHaveBeenCalledWith('perm-7');

    group().querySelector('.pilot-report-toggle').click();
    expect(group().dataset.open).toBe('true');
    expect(document.activeElement).toBe(group().querySelector(':scope > .pilot-report-line > .pilot-report-toggle'));
    const inner = group().querySelectorAll('.pilot-report-group-list > .pilot-report');
    expect([...inner].map((c) => c.querySelector('.pilot-report-title').textContent)).toEqual(['Step 1 live', 'Step 2 live', 'Split it?']);
    // The line already says they wait: each card offers only to drop it.
    expect(group().querySelector('.pilot-report-group-list .pilot-report-held')).toBeNull();
    expect([...inner].every((c) => c.querySelector('[data-act="dismiss"]') && !c.querySelector('[data-act="send"]'))).toBe(true);

    // One card dropped from inside the group.
    inner[0].querySelector('[data-act="dismiss"]').click();
    await flush();
    expect(group().querySelector('.pilot-report-head').textContent).toBe('2 reports are waiting for your answer to Claude');
    cards.destroy();
  });

  test('nothing to go to, no way there: no open prompt, or no view to bring it into', async () => {
    const { host, cards } = mount({ revealPrompt: jest.fn() });
    updateTerminal(1, { pendingPermission: QUESTION });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'A', details: 'x' } });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'B', details: 'y' } });
    await flush();
    expect(host.querySelector('[data-act="reveal-prompt"]')).not.toBeNull();

    // A send that failed after a restart leaves them held with no prompt open.
    TM.sendToTab.mockReturnValue({ ok: false, error: 'Chat view not ready yet' });
    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    await flush();
    expect(host.querySelector('.pilot-report-group')).not.toBeNull();
    expect(host.querySelector('[data-act="reveal-prompt"]')).toBeNull();
    cards.destroy();
    TM.sendToTab.mockReturnValue({ ok: true });

    const bare = mount();
    updateTerminal(1, { pendingPermission: QUESTION });
    await flush();
    expect(bare.host.querySelector('.pilot-report-group')).not.toBeNull();
    expect(bare.host.querySelector('[data-act="reveal-prompt"]')).toBeNull();
    bare.cards.destroy();
  });

  test('Ignore all drops every held report and sends none of them; the cards to act on stay', async () => {
    const { host, cards } = mount();
    const live = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    updateTerminal(1, { pendingPermission: QUESTION });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'A', details: 'x' } });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'B', details: 'y' } });
    await flush();
    expect(host.querySelectorAll(':scope > .pilot-report')).toHaveLength(2);

    host.querySelector('[data-act="dismiss-held"]').click();
    await flush();
    expect(host.querySelector('.pilot-report-group')).toBeNull();
    expect(Reports.reportsOf(1).map((r) => r.id)).toEqual([live.id]);
    updateTerminal(1, { pendingPermission: null });
    Reports.releaseHeld();
    expect(TM.sendToTab).not.toHaveBeenCalled();
    cards.destroy();
  });

  test('a single held report keeps its own card', async () => {
    const { host, cards } = mount({ revealPrompt: jest.fn() });
    updateTerminal(1, { pendingPermission: QUESTION });
    Reports.deliver({ tabId: 't-relaunched', report: { kind: 'done', title: 'A', details: 'x' } });
    await flush();
    expect(host.querySelector('.pilot-report-group')).toBeNull();
    expect(host.querySelector('[data-held="true"] .pilot-report-held')).not.toBeNull();
    cards.destroy();
  });

  test('past a few cards to act on, the newest show and the older fold behind a line above them', async () => {
    const { host, cards } = mount();
    const titles = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'];
    for (const title of titles) Reports.deliver({ tabId: 't-12', report: { ...REPORT, title } });
    await flush();

    const shown = () => [...host.querySelectorAll(':scope > .pilot-report .pilot-report-title')].map((el) => el.textContent);
    const others = () => host.querySelector(':scope > .pilot-report-others');
    expect(shown()).toEqual(['F4', 'F5', 'F6']);
    expect(host.firstElementChild).toBe(others());
    expect(others().textContent).toBe('+3 more');
    expect(others().getAttribute('aria-expanded')).toBe('false');

    others().click();
    expect(shown()).toEqual(titles);
    expect(others().textContent).toBe('Show less');
    expect(document.activeElement).toBe(others());

    others().click();
    expect(shown()).toEqual(['F4', 'F5', 'F6']);

    // Down to four, a line would hide a single card: all four show.
    for (const r of Reports.reportsOf(1).slice(0, 2)) Reports.remove(1, r.id);
    await flush();
    expect(others()).toBeNull();
    expect(shown()).toEqual(['F3', 'F4', 'F5', 'F6']);
    cards.destroy();
  });
});

describe('a ticket and a session for found work', () => {
  const TicketSessions = require('../../src/renderer/services/TicketSessions');
  const projects = require('../../src/renderer/state/projects.state');
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const cardsOn = () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const cards = createPilotReports({ hostEl: host, getTerminalId: () => 1 });
    return { host, done: () => { cards.destroy(); host.remove(); } };
  };
  const oneTeam = () => api.issueTrackers.metadata.mockResolvedValue({ ok: true, metadata: { containers: [{ id: 'team-web', name: 'Web' }] } });

  beforeEach(() => {
    projects.projectsState.set({ projects: [project], folders: [], rootOrder: [] });
    // The session on DEMO-12 was opened for it (services/TicketSessions.js).
    updateTerminal(2, { name: 'DEMO-12 Fix the export', ticketRef: 'fake:DEMO-12', ticketConnectionId: 'c1' });
    api.issueTrackers = {
      // One tracker connected, which can file tickets.
      connections: jest.fn(async () => ({ ok: true, connections: [{ id: 'c1', provider: 'fake', available: true }] })),
      providers: jest.fn(async () => ({ ok: true, providers: [{ id: 'fake', capabilities: { write: ['state', 'comment', 'create'] } }] })),
      // Several teams; DEMO-12, the reporting session's ticket, is in Mobile,
      // which is not the first of them.
      metadata: jest.fn(async () => ({ ok: true, metadata: { containers: [{ id: 'team-web', name: 'Web' }, { id: 'team-mobile', name: 'Mobile' }] } })),
      getIssue: jest.fn(async (_c, key) => ({ ok: true, issue: { key, ref: `fake:${key}`, container: { id: 'team-mobile', name: 'Mobile' } } })),
      createIssue: jest.fn(async (_c, input) => ({ ok: true, issue: { key: 'DEMO-20', ref: 'fake:DEMO-20', title: input.title } })),
    };
  });

  afterEach(() => { require('../../src/renderer/ui/components/ContextMenu').hideContextMenu(); });

  test('in the reporting session\'s tracker and its ticket\'s team, then a session on it in the pilot\'s topic, its brief sent', async () => {
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    expect(entry.from).toMatchObject({ ticket: 'DEMO-12', connectionId: 'c1' });
    const res = await Reports.openSession(1, entry.id);
    expect(api.issueTrackers.getIssue).toHaveBeenCalledWith('c1', 'DEMO-12');
    expect(api.issueTrackers.createIssue).toHaveBeenCalledWith('c1', { title: REPORT.title, description: 'src/date.js:40\n\nFound by the session working on DEMO-12.', containerId: 'team-mobile' });
    // Nothing to choose from: the workspace's teams are never read.
    expect(api.issueTrackers.metadata).not.toHaveBeenCalled();
    expect(TicketSessions.launch).toHaveBeenCalledWith({
      project, topic, connectionId: 'c1', ref: 'fake:DEMO-20', issue: expect.objectContaining({ key: 'DEMO-20' }),
      send: true, background: true, onStep: expect.any(Function),
    });
    expect(res).toMatchObject({ issue: { key: 'DEMO-20' }, id: 300 });
    expect(getTerminal(1).pilotReports).toEqual([]);
  });

  test('a tracker that refuses keeps the report, and opens nothing', async () => {
    api.issueTrackers.createIssue.mockResolvedValueOnce({ ok: false, error: 'A ticket needs a title' });
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('A ticket needs a title');
    expect(TicketSessions.launch).not.toHaveBeenCalled();
    expect(getTerminal(1).pilotReports).toHaveLength(1);
  });

  test('when the reporting ticket cannot be read, no ticket lands in a team picked by default', async () => {
    api.issueTrackers.getIssue.mockResolvedValue({ ok: false, error: 'Network error' });
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('Ticket DEMO-12 could not be read');
    expect(api.issueTrackers.createIssue).not.toHaveBeenCalled();
    expect(getTerminal(1).pilotReports).toHaveLength(1);
  });

  test('the team is read as the card lands, so the click does not wait on it; a failed early read is asked again', async () => {
    const a = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    expect(api.issueTrackers.getIssue).toHaveBeenCalledTimes(1);
    await Reports.openSession(1, a.id);
    expect(api.issueTrackers.getIssue).toHaveBeenCalledTimes(1);

    api.issueTrackers.getIssue.mockResolvedValueOnce({ ok: false, error: 'Network error' });
    const b = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    await Reports.openSession(1, b.id);
    expect(api.issueTrackers.getIssue).toHaveBeenCalledTimes(3);
    expect(api.issueTrackers.createIssue.mock.calls[1][1].containerId).toBe('team-mobile');
  });

  test('the card offers it first, says which step it is at, and a second click makes no second ticket', async () => {
    const created = deferred();
    api.issueTrackers.createIssue.mockImplementationOnce(() => created.promise);
    let step;
    const launched = deferred();
    TicketSessions.launch.mockImplementationOnce(async ({ onStep }) => { step = onStep; return launched.promise; });
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    await flush();

    const button = host.querySelector('[data-act="session"]');
    expect(button.textContent).toBe('New ticket and session');
    expect(button.classList.contains('primary')).toBe(true);
    button.click();
    await flush();
    const progress = () => host.querySelector('.pilot-report-progress')?.textContent;
    expect(progress()).toBe('Creating the ticket…');
    // Folded, the step takes the button's place; unfolded, every button is disabled.
    expect(host.querySelector('.pilot-report-quick [data-act]')).toBeNull();
    host.querySelector('.pilot-report-toggle').click();
    expect([...host.querySelectorAll('.pilot-report-btn')].every((b) => b.disabled)).toBe(true);
    // A click on a disabled-looking button, or a second run: nothing more is made.
    host.querySelector('[data-act="dismiss"]').click();
    expect(Reports.reportsOf(1)).toHaveLength(1);
    expect(await Reports.openSession(1, entry.id)).toBeNull();

    created.resolve({ ok: true, issue: { key: 'DEMO-20', ref: 'fake:DEMO-20', title: REPORT.title } });
    await flush();
    step('worktree');
    await flush();
    expect(progress()).toBe('Creating the worktree…');
    step('session');
    await flush();
    expect(progress()).toBe('Starting the session…');

    launched.resolve({ id: 300, dir: '/code/acme-demo-20', branch: 'demo-20' });
    await flush();
    await flush();
    expect(api.issueTrackers.createIssue).toHaveBeenCalledTimes(1);
    expect(TicketSessions.launch).toHaveBeenCalledTimes(1);
    expect(host.hidden).toBe(true);
    expect(Reports.stepOf(entry.id)).toBeNull();
    // The tab opens in the background: the toast names the ticket.
    expect(showToast).toHaveBeenLastCalledWith({ type: 'success', message: 'DEMO-20 created, its session is starting' });
    done();
  });

  test('a run that fails gives the card back, ready to try again', async () => {
    api.issueTrackers.createIssue.mockResolvedValueOnce({ ok: false, error: 'A ticket needs a title' });
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    await flush();
    host.querySelector('[data-act="session"]').click();
    await flush();
    await flush();
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', message: 'Could not do it: A ticket needs a title' }));
    expect(Reports.stepOf(entry.id)).toBeNull();
    expect(host.querySelector('.pilot-report-progress')).toBeNull();
    expect(host.querySelector('[data-act="session"]').disabled).toBe(false);
    done();
  });

  test('a ticket created, then a session that fails to open: the ticket is kept on the card and named, and a retry opens its session without filing another', async () => {
    TicketSessions.launch.mockRejectedValueOnce(new Error('fatal: not a git repository'));
    const { host, done } = cardsOn();
    Reports.deliver({ tabId: 't-12', report: REPORT });
    await flush();
    host.querySelector('[data-act="session"]').click();
    await flush();
    await flush();
    expect(api.issueTrackers.createIssue).toHaveBeenCalledTimes(1);
    // The toast says which ticket now exists in the tracker.
    expect(showToast).toHaveBeenLastCalledWith({ type: 'error', title: 'DEMO-20 was created, but its session did not open', message: 'fatal: not a git repository' });
    // The card keeps it, saved with the tab, and its button says what it does now.
    expect(getTerminal(1).pilotReports[0].filed).toEqual({ connectionId: 'c1', ref: 'fake:DEMO-20', key: 'DEMO-20', title: REPORT.title });
    const button = host.querySelector('[data-act="session"]');
    expect(button.textContent).toBe('Open the session for DEMO-20');
    expect(button.disabled).toBe(false);

    // Restarted meanwhile, and the tracker gone: still offered, since the ticket exists.
    Reports._reset();
    api.issueTrackers.connections.mockResolvedValue({ ok: true, connections: [] });
    expect(Reports.offersTicket(Reports.reportsOf(1)[0])).toBe(true);

    host.querySelector('[data-act="session"]').click();
    await flush();
    await flush();
    expect(api.issueTrackers.createIssue).toHaveBeenCalledTimes(1);
    expect(TicketSessions.launch).toHaveBeenCalledTimes(2);
    const retry = TicketSessions.launch.mock.calls[1][0];
    // The ticket is read again by its ref: the card keeps only what names it.
    expect(retry).toMatchObject({ project, topic, connectionId: 'c1', ref: 'fake:DEMO-20', send: true, background: true });
    expect(retry).not.toHaveProperty('issue');
    expect(Reports.reportsOf(1)).toEqual([]);
    expect(showToast).toHaveBeenLastCalledWith({ type: 'success', message: 'The session for DEMO-20 is starting' });
    done();
  });

  test('a filed ticket handed to Claude instead: the pilot is told it exists, and not to file another', async () => {
    TicketSessions.launch.mockRejectedValueOnce(new Error('worktree path already exists'));
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    const err = await Reports.openSession(1, entry.id).catch((e) => e);
    expect(err.message).toBe('worktree path already exists');
    expect(err.filed).toMatchObject({ key: 'DEMO-20' });
    Reports.sendToPilot(1, entry.id);
    const text = TM.sendToTab.mock.calls[0][1];
    expect(text).toContain('It is filed already, as ticket DEMO-20, but its session did not open.');
    expect(text).toContain('Do not file another ticket for it.');
    expect(text).not.toContain('a ticket and a session of its own');
  });

  test('only found work offers one: a question, a part ready, a landing or a held report does not', async () => {
    expect(actionsFor({ kind: 'report' }, { ticket: true }).map((a) => [a.act, !!a.primary])).toEqual([['session', true], ['send', false], ['dismiss', false]]);
    for (const kind of ['question', 'ready', 'done']) expect(actionsFor({ kind }, { ticket: true }).map((a) => a.act)).not.toContain('session');
    expect(actionsFor({ kind: 'report', held: true }, { ticket: true }).map((a) => a.act)).toEqual(['dismiss']);
    expect(Reports.offersTicket({ id: 'r-x', kind: 'question', from: { connectionId: 'c1' } })).toBe(false);
  });

  test('handed to Claude instead, the pilot is told it can be a ticket and a session, under the session\'s ticket', async () => {
    updateTerminal(2, { name: 'Fix the export' });
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    await flush();
    Reports.sendToPilot(1, entry.id);
    const text = TM.sendToTab.mock.calls[0][1];
    expect(text).toContain('from="Fix the export (DEMO-12)"');
    expect(text).toContain('a ticket and a session of its own');
    expect(text).not.toContain('use your own tracker tools');
  });

  test('a session opened by hand, in a tracker with one team: the ticket goes there', async () => {
    oneTeam();
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    expect(entry.from).not.toHaveProperty('ticket');
    await flush();
    host.querySelector('[data-act="session"]').click();
    await flush();
    await flush();
    expect(api.issueTrackers.getIssue).not.toHaveBeenCalled();
    expect(api.issueTrackers.createIssue).toHaveBeenCalledWith('c1', { title: REPORT.title, description: 'src/date.js:40\n\nFound by the session "Import retry".', containerId: 'team-web' });
    expect(TicketSessions.launch.mock.calls[0][0]).toMatchObject({ connectionId: 'c1', ref: 'fake:DEMO-20', topic });
    expect(Reports.reportsOf(1).some((r) => r.id === entry.id)).toBe(false);
    done();
  });

  test('several teams and nothing to say which: the user picks one, never the first by default', async () => {
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await flush();
    // Called without a pick, nothing is filed in a team picked for the user.
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('Choose where the ticket goes from the card\'s button');
    expect(api.issueTrackers.createIssue).not.toHaveBeenCalled();

    host.querySelector('[data-act="session"]').click();
    await flush();
    await flush();
    expect(api.issueTrackers.createIssue).not.toHaveBeenCalled();
    const menu = document.querySelector('.context-menu[role="menu"]');
    expect(menu.querySelector('.context-menu-header').textContent).toBe('New ticket in');
    expect([...menu.querySelectorAll('.context-menu-label')].map((el) => el.textContent)).toEqual(['Web', 'Mobile']);
    menu.querySelectorAll('.context-menu-item')[1].click();
    await flush();
    await flush();
    expect(api.issueTrackers.createIssue.mock.calls[0]).toEqual(['c1', expect.objectContaining({ containerId: 'team-mobile' })]);
    expect(Reports.reportsOf(1)).toEqual([]);
    done();
  });

  test('the team menu outlives the click that opened it', async () => {
    const { host, done } = cardsOn();
    Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await flush();
    // A real click runs the card's handler, then its microtasks, then goes on
    // bubbling to the document, where the menu's click-outside listener is.
    host.querySelector('[data-act="session"]').click();
    for (let i = 0; i < 30; i++) await null;
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // Past the 150 ms a closed menu takes to leave the page.
    await new Promise((r) => setTimeout(r, 250));
    const menu = document.querySelector('.context-menu[role="menu"]');
    expect(menu?.classList.contains('show')).toBe(true);
    expect([...menu.querySelectorAll('.context-menu-label')].map((el) => el.textContent)).toEqual(['Web', 'Mobile']);
    done();
  });

  test('no tracker connected: no ticket offered, and the pilot is told to use its own tools if the user wants one', async () => {
    api.issueTrackers.connections.mockResolvedValue({ ok: true, connections: [] });
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await flush();
    expect(host.querySelector('[data-act="session"]')).toBeNull();
    expect(host.querySelector('[data-act="send"]').classList.contains('primary')).toBe(true);
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('No ticket tracker is connected');
    expect(api.issueTrackers.metadata).not.toHaveBeenCalled();

    Reports.sendToPilot(1, entry.id);
    const text = TM.sendToTab.mock.calls[0][1];
    expect(text).toContain('kind="found-work"');
    expect(text).not.toContain('a ticket and a session of its own');
    expect(text).toContain('use your own tracker tools if you have any');
    done();
  });

  test('no bridge to the trackers at all: the card still draws, without a ticket', async () => {
    delete api.issueTrackers;
    const { host, done } = cardsOn();
    Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await flush();
    expect(host.querySelector('.pilot-report')).not.toBeNull();
    expect(host.querySelector('[data-act="session"]')).toBeNull();
    done();
  });

  test('a ticket session whose tracker was disconnected: its card stops offering what can only fail', async () => {
    api.issueTrackers.connections.mockResolvedValue({ ok: true, connections: [] });
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-12', report: REPORT });
    // Until the tracker answers, a ticket session is taken to have its own.
    expect(Reports.offersTicket(entry)).toBe(true);
    await flush();
    await flush();
    expect(host.querySelector('[data-act="session"]')).toBeNull();
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('No ticket tracker is connected');
    expect(api.issueTrackers.createIssue).not.toHaveBeenCalled();
    done();
  });

  test('several trackers and a session without a ticket: none is guessed; a ticket session still files in its own', async () => {
    api.issueTrackers.connections.mockResolvedValue({ ok: true, connections: [
      { id: 'c1', provider: 'fake', available: true },
      { id: 'c2', provider: 'fake', available: true },
    ] });
    const { host, done } = cardsOn();
    const { entry } = Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await flush();
    expect(host.querySelector('[data-act="session"]')).toBeNull();
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('Several ticket trackers are connected');
    const own = Reports.deliver({ tabId: 't-12', report: REPORT }).entry;
    await Reports.openSession(1, own.id);
    expect(api.issueTrackers.createIssue.mock.calls[0]).toEqual(['c1', expect.objectContaining({ containerId: 'team-mobile' })]);
    done();
  });

  test('a tracker that cannot file tickets, or that is unavailable, is not one to file in', async () => {
    api.issueTrackers.providers.mockResolvedValue({ ok: true, providers: [{ id: 'fake', capabilities: { write: ['state'] } }] });
    const { entry } = Reports.deliver({ tabId: 't-relaunched', report: REPORT });
    await expect(Reports.openSession(1, entry.id)).rejects.toThrow('No ticket tracker is connected');
    api.issueTrackers.providers.mockResolvedValue({ ok: true, providers: [{ id: 'fake', capabilities: { write: ['create'] } }] });
    api.issueTrackers.connections.mockResolvedValue({ ok: true, connections: [{ id: 'c1', provider: 'fake', available: false }] });
    const other = Reports.deliver({ tabId: 't-relaunched', report: REPORT }).entry;
    await expect(Reports.openSession(1, other.id)).rejects.toThrow('No ticket tracker is connected');
  });
});
