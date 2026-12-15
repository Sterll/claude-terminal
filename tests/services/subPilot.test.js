/**
 * A session that leads the sessions it opens in its topic: a session of a
 * topic with a pilot, not that pilot, that splits its own work into sessions
 * it briefs (terminal/topics.js leadOf). Before this, their briefs were framed
 * as from "a session", and the end of their work went to the topic's pilot,
 * which had not briefed them and knew nothing of it. Only that changes: their
 * questions and the work they find still go to the topic's pilot.
 *
 * The tabs, the topic rules, the message frame and the session file are
 * real; TerminalManager, the toast and the bridge are faked.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  pilotOf: jest.fn(),
  sendToTab: jest.fn(() => ({ ok: true })),
  revealTab: jest.fn(),
  listTopics: jest.fn(() => []),
}));
jest.mock('../../src/renderer/ui/components/Toast', () => ({ showToast: jest.fn() }));
// What a report saves goes through this; its real snapshot is tested below.
jest.mock('../../src/renderer/services/TerminalSessionService', () => ({ saveTerminalSessions: jest.fn() }));

const topics = require('../../src/renderer/ui/components/terminal/topics');
const { messageForTab, parseMessages } = require('../../src/renderer/ui/components/chat/sessionMessages');
const { parseReports } = require('../../src/renderer/ui/components/chat/relayedReports');
const Reports = require('../../src/renderer/services/PilotReports');
const { terminalsState, getTerminal } = require('../../src/renderer/state/terminals.state');
const TM = require('../../src/renderer/ui/components/TerminalManager');

const project = { id: 'p1', name: 'storefront', path: '/code/storefront' };
const topic = { id: 'tp1', name: 'Checkout revamp', color: 'blue' };
const review = { id: 'tp2', name: 'Review', color: 'red' };

function tab(id, extra = {}) {
  return [id, { project, mode: 'chat', status: 'ready', name: `Tab ${id}`, tabId: `t-${id}`, claudeSessionId: `s${id}`, topic, ...extra }];
}

/** The topic's pilot; a design session in it; a session the design session opened; one the pilot runs. */
const pilot = (extra = {}) => tab(1, { name: 'Checkout plan', topicRole: 'pilot', ...extra });
const design = (extra = {}) => tab(2, { name: 'Design pass', ...extra });
const DESIGN_LEAD = { tabId: 't-2', sessionId: 's2', name: 'Design pass' };
const mockup = (extra = {}) => tab(3, { name: 'Mockups 1/2', ledBy: DESIGN_LEAD, ...extra });
const cart = (extra = {}) => tab(4, { name: 'Cart retry policy', ...extra });

const terminals = () => terminalsState.get().terminals;
function seed(tabs = [pilot(), design(), mockup(), cart()]) {
  terminalsState.set({ terminals: new Map(tabs), activeTerminal: null });
}

beforeEach(() => {
  jest.clearAllMocks();
  TM.pilotOf.mockImplementation((topicId) => [...terminals()].find(([, td]) => td.topic?.id === topicId && td.topicRole === 'pilot')?.[0] ?? null);
  TM.sendToTab.mockImplementation(() => ({ ok: true }));
  Reports._reset();
  window.electron_api = { chat: { onPilotChildQuery: jest.fn(), onPilotReport: jest.fn(), answerPilotChild: jest.fn() } };
  seed();
});

describe('who leads whom (terminal/topics.js)', () => {
  test('a session leads what it opened in its topic; the pilot leads the rest, and nobody leads the pilot', () => {
    expect(topics.leadOf(terminals(), 3)).toBe(2);
    expect(topics.leadOf(terminals(), 4)).toBeNull();
    expect(topics.leadOf(terminals(), 2)).toBeNull();
    expect(topics.leadOf(terminals(), 1)).toBeNull();
  });

  test('after a restart, when every tab has a new tab id, its conversation names the lead', () => {
    seed([pilot(), design({ tabId: 't-2-restored' }), mockup()]);
    expect(topics.leadOf(terminals(), 3)).toBe(2);
  });

  test('a lead that closed, left the topic or runs in the terminal leads nothing: the topic pilot takes over', () => {
    seed([pilot(), mockup()]);
    expect(topics.leadOf(terminals(), 3)).toBeNull();
    seed([pilot(), design({ topic: review }), mockup()]);
    expect(topics.leadOf(terminals(), 3)).toBeNull();
    seed([pilot(), design({ mode: 'terminal' }), mockup()]);
    expect(topics.leadOf(terminals(), 3)).toBeNull();
  });

  test('a session made the pilot is led by nobody', () => {
    seed([design(), mockup({ topicRole: 'pilot' })]);
    expect(topics.leadOf(terminals(), 3)).toBeNull();
  });

  test('in a topic nobody made a pilot of, nobody leads anybody, whatever a tab recorded', () => {
    seed([design(), mockup(), cart()]);
    expect(topics.hasPilot(terminals(), topic.id)).toBe(false);
    expect(topics.leadOf(terminals(), 3)).toBeNull();
    // A pilot made later: the record counts from then on.
    seed([pilot(), design(), mockup(), cart()]);
    expect(topics.hasPilot(terminals(), topic.id)).toBe(true);
    expect(topics.leadOf(terminals(), 3)).toBe(2);
    expect(topics.hasPilot(terminals(), review.id)).toBe(false);
    expect(topics.hasPilot(terminals(), null)).toBe(false);
  });

  test('what a tab keeps of its lead: an id at least, its name cut short, and whether it yielded', () => {
    expect(topics.normalizeLedBy(null)).toBeNull();
    expect(topics.normalizeLedBy({ name: 'x' })).toBeNull();
    expect(topics.normalizeLedBy({ sessionId: 's2', tabId: 7 })).toEqual({ tabId: null, sessionId: 's2', name: '' });
    expect(topics.normalizeLedBy({ ...DESIGN_LEAD, yielded: true })).toEqual({ ...DESIGN_LEAD, yielded: true });
    expect(topics.normalizeLedBy({ ...DESIGN_LEAD, yielded: 'yes' })).toEqual(DESIGN_LEAD);
    expect(topics.normalizeLedBy({ tabId: 't-2', name: 'x'.repeat(500) }).name).toHaveLength(topics.NAME_MAX);
    expect(topics.ledByOf(design()[1])).toEqual(DESIGN_LEAD);
  });
});

describe('who hears the end of its work (topics.js reportsToLead, ledByAfterMessage)', () => {
  const td = (id) => terminals().get(id);

  test('its lead, unless the topic pilot gave it work since; nobody for a session nobody leads', () => {
    expect(topics.reportsToLead(terminals(), 3)).toBe(2);
    expect(topics.reportsToLead(terminals(), 4)).toBeNull();
    seed([pilot(), design(), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } })]);
    expect(topics.reportsToLead(terminals(), 3)).toBeNull();
    // Still led: what its lead sends it is a pilot's.
    expect(topics.leadOf(terminals(), 3)).toBe(2);
  });

  test("the topic pilot giving it work takes the end of it; its lead writing again takes it back", () => {
    expect(topics.ledByAfterMessage(td(1), td(3))).toEqual({ ...DESIGN_LEAD, yielded: true });
    seed([pilot(), design(), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } })]);
    expect(topics.ledByAfterMessage(td(2), td(3))).toEqual(DESIGN_LEAD);
    // Already as it should be: nothing to write.
    expect(topics.ledByAfterMessage(td(1), td(3))).toBeUndefined();
    seed();
    expect(topics.ledByAfterMessage(td(2), td(3))).toBeUndefined();
  });

  test("the topic pilot answering the question it sent up gives it no work of its own", () => {
    seed([pilot(), design(), mockup({ onHold: { kind: 'question', reason: 'Which first?', by: 't-1' } })]);
    expect(topics.ledByAfterMessage(td(1), td(3))).toBeUndefined();
    // A plain hold is not a question: what lifts it is work.
    seed([pilot(), design(), mockup({ onHold: { reason: 'Wait', by: 't-1' } })]);
    expect(topics.ledByAfterMessage(td(1), td(3))).toEqual({ ...DESIGN_LEAD, yielded: true });
  });

  test('anyone else writing changes nothing: another session, one from another topic, a session nobody leads', () => {
    expect(topics.ledByAfterMessage(td(4), td(3))).toBeUndefined();
    expect(topics.ledByAfterMessage({ ...td(1), topic: review }, td(3))).toBeUndefined();
    expect(topics.ledByAfterMessage(td(1), td(4))).toBeUndefined();
    expect(topics.ledByAfterMessage(null, td(3))).toBeUndefined();
    expect(topics.ledByAfterMessage(td(3), td(3))).toBeUndefined();
    // A session that is not its lead writing to a yielded one does not take it back.
    seed([pilot(), design(), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } }), cart()]);
    expect(topics.ledByAfterMessage(td(4), td(3))).toBeUndefined();
  });
});

describe('what a session records of the one that opens it (topics.js ledByForSpawn)', () => {
  const callerOf = (id) => terminals().get(id);

  test('a chat session of a topic with a pilot, opening a chat session there, leads it', () => {
    expect(topics.ledByForSpawn(callerOf(2), topic, 'chat', terminals())).toEqual(DESIGN_LEAD);
  });

  test("the topic's pilot records nothing: it leads its topic's sessions anyway", () => {
    expect(topics.ledByForSpawn(callerOf(1), topic, 'chat', terminals())).toBeNull();
  });

  test('nothing is led in a topic without a pilot, in another topic or none, in the terminal, or by an unknown caller', () => {
    expect(topics.ledByForSpawn(callerOf(2), review, 'chat', terminals())).toBeNull();
    expect(topics.ledByForSpawn(callerOf(2), null, 'chat', terminals())).toBeNull();
    expect(topics.ledByForSpawn(callerOf(2), topic, 'terminal', terminals())).toBeNull();
    expect(topics.ledByForSpawn(null, topic, 'chat', terminals())).toBeNull();
    seed([design({ mode: 'terminal' }), pilot()]);
    expect(topics.ledByForSpawn(callerOf(2), topic, 'chat', terminals())).toBeNull();
    seed([design(), cart()]);
    expect(topics.ledByForSpawn(callerOf(2), topic, 'chat', terminals())).toBeNull();
  });
});

describe('what a lead sends the sessions it leads (chat/sessionMessages.js)', () => {
  const at = (id) => ({ id, data: terminals().get(id) });
  const senderOf = (from, to) => parseMessages(messageForTab('Next step', { to: at(to), from: at(from), fromTabId: `t-${from}`, terminals: terminals() }))[0];

  test("is its pilot's word to the sessions it leads, another session's to the rest", () => {
    expect(senderOf(2, 3)).toEqual({ from: 'Design pass', tab: 't-2', body: 'Next step', pilot: true });
    expect(senderOf(2, 4)).not.toHaveProperty('pilot');
    // The topic's pilot still pilots every session of its topic.
    expect(senderOf(1, 3).pilot).toBe(true);
    expect(senderOf(1, 2).pilot).toBe(true);
  });

  test("in a topic without a pilot, it is a session's, even to a session it recorded as led", () => {
    seed([design(), mockup(), cart()]);
    expect(senderOf(2, 3)).not.toHaveProperty('pilot');
  });

  test('without the open tabs, only the topic pilot is told apart, as before', () => {
    expect(parseMessages(messageForTab('Go', { to: at(3), from: at(2), fromTabId: 't-2' }))[0]).not.toHaveProperty('pilot');
    expect(parseMessages(messageForTab('Go', { to: at(3), from: at(1), fromTabId: 't-1' }))[0].pilot).toBe(true);
  });
});

describe('reports (services/PilotReports.js)', () => {
  test('a session tells the session that leads it when its work lands or waits on it, the topic pilot the rest', () => {
    expect(Reports.answerFor('t-3', { kind: 'done' })).toEqual({ pilot: 'Design pass' });
    expect(Reports.answerFor('t-3', { kind: 'ready' })).toEqual({ pilot: 'Design pass' });
    expect(Reports.answerFor('t-3', { kind: 'question' })).toEqual({ pilot: 'Checkout plan' });
    expect(Reports.answerFor('t-3', { kind: 'report' })).toEqual({ pilot: 'Checkout plan' });
    // Without a kind (whether it owes a word): the one that hears its done.
    expect(Reports.answerFor('t-3')).toEqual({ pilot: 'Design pass' });
    expect(Reports.answerFor('t-4', { kind: 'done' })).toEqual({ pilot: 'Checkout plan' });
    expect(Reports.answerFor('t-2')).toEqual({ pilot: 'Checkout plan' });
    expect(Reports.answerFor('t-1')).toBeNull();
  });

  test('in a topic without a pilot, nobody is reported to: not even the session that opened it', () => {
    seed([design(), mockup(), cart()]);
    expect(Reports.answerFor('t-3')).toBeNull();
    expect(Reports.answerFor('t-4')).toBeNull();
  });

  test('its done goes straight to its lead, told as a lead, not to the topic pilot', () => {
    const res = Reports.deliver({ tabId: 't-3', report: { kind: 'done', title: 'Mockups 1/2 merged', details: '' } });
    expect(res).toMatchObject({ targetId: 2, sent: true });
    expect(TM.sendToTab).toHaveBeenCalledTimes(1);
    expect(TM.sendToTab.mock.calls[0][0]).toBe('t-2');
    const text = TM.sendToTab.mock.calls[0][1];
    expect(parseReports(text)[0]).toMatchObject({ kind: 'done', from: 'Mockups 1/2' });
    // The topic's plan is not its to hold: it checks against its own brief.
    expect(text).toMatch(/against the brief you gave it/);
    expect(text).not.toMatch(/topic's plan/);
  });

  test('its ready goes to its lead too, which is told what it may do and what is its pilot\'s', () => {
    Reports.deliver({ tabId: 't-3', report: { kind: 'ready', title: 'PR open, green', details: '' } });
    expect(TM.sendToTab.mock.calls[0][0]).toBe('t-2');
    expect(TM.sendToTab.mock.calls[0][1]).toMatch(/It waits on you: review or merge it if your own brief gives you that, else report it to your pilot/);
  });

  test("the topic pilot hearing a session's done is told about its plan, as before", () => {
    Reports.deliver({ tabId: 't-4', report: { kind: 'done', title: 'Retry policy merged', details: '' } });
    expect(TM.sendToTab.mock.calls[0][0]).toBe('t-1');
    expect(TM.sendToTab.mock.calls[0][1]).toMatch(/topic's plan/);
  });

  test('found work lands as a card on the topic pilot, and a question holds the session on it: never on its lead', () => {
    Reports.deliver({ tabId: 't-3', report: { kind: 'report', title: 'Contrast too low on the warn chip', details: 'x' } });
    expect(getTerminal(1).pilotReports).toHaveLength(1);
    expect(getTerminal(2).pilotReports).toBeUndefined();
    Reports.deliver({ tabId: 't-3', report: { kind: 'question', title: 'Draw the share page first?', details: 'x' } });
    expect(getTerminal(3).onHold).toMatchObject({ kind: 'question', by: 't-1', byName: 'Checkout plan' });
    expect(TM.sendToTab.mock.calls.map((c) => c[0])).not.toContain('t-2');
  });

  test('once the topic pilot gave it work, the end of that goes to the topic pilot', () => {
    seed([pilot(), design(), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } })]);
    expect(Reports.answerFor('t-3', { kind: 'done' })).toEqual({ pilot: 'Checkout plan' });
    Reports.deliver({ tabId: 't-3', report: { kind: 'done', title: 'Flaky case fixed', details: '' } });
    expect(TM.sendToTab.mock.calls[0][0]).toBe('t-1');
    expect(TM.sendToTab.mock.calls[0][1]).toMatch(/topic's plan/);
  });

  test('once its lead closed, the topic pilot hears from it', () => {
    seed([pilot(), mockup()]);
    expect(Reports.answerFor('t-3')).toEqual({ pilot: 'Checkout plan' });
    Reports.deliver({ tabId: 't-3', report: { kind: 'ready', title: 'PR open, green', details: '' } });
    expect(TM.sendToTab.mock.calls[0][0]).toBe('t-1');
  });

  test("once the topic's pilot stops piloting, the lead hears nothing more either", () => {
    seed([pilot({ topicRole: null }), design(), mockup()]);
    expect(Reports.answerFor('t-3')).toBeNull();
  });
});

describe('kept across a restart (services/TerminalSessionService.js)', () => {
  const service = jest.requireActual('../../src/renderer/services/TerminalSessionService');
  const nodeFs = window.electron_nodeModules.fs;
  // The startup restore is over: a save before it would write nothing.
  service.setRestoreSettled();

  beforeEach(() => {
    nodeFs.writeFileSync.mockReset();
    nodeFs.renameSync.mockReset();
    nodeFs.readFileSync.mockReset();
    nodeFs.readFileSync.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  });

  const savedTabs = () => JSON.parse(nodeFs.writeFileSync.mock.calls[0][1]).projects.p1.tabs;

  test("the lead by its current conversation, and the lead's cards", () => {
    // The lead's conversation was handed off to a new one since the brief.
    seed([pilot(), design({ claudeSessionId: 's2-next', pilotReports: [{ id: 'r1', kind: 'report', title: 'Contrast' }] }), mockup()]);
    service.saveTerminalSessionsSync();
    const saved = savedTabs();
    expect(saved[2].ledBy).toEqual({ tabId: 't-2', sessionId: 's2-next', name: 'Design pass' });
    expect(saved[1].pilotReports).toEqual([{ id: 'r1', kind: 'report', title: 'Contrast' }]);
    expect(saved[0]).not.toHaveProperty('ledBy');
    expect(saved[1]).not.toHaveProperty('ledBy');
  });

  test('whether the topic pilot took the end of its work over, with the lead or without it', () => {
    seed([pilot(), design({ claudeSessionId: 's2-next' }), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } })]);
    service.saveTerminalSessionsSync();
    expect(savedTabs()[2].ledBy).toEqual({ tabId: 't-2', sessionId: 's2-next', name: 'Design pass', yielded: true });
    nodeFs.writeFileSync.mockReset();
    seed([pilot(), mockup({ ledBy: { ...DESIGN_LEAD, yielded: true } })]);
    service.saveTerminalSessionsSync();
    expect(savedTabs()[1].ledBy).toEqual({ ...DESIGN_LEAD, yielded: true });
  });

  test('a lead that closed is kept as it was, for when its conversation comes back', () => {
    seed([pilot(), mockup()]);
    service.saveTerminalSessionsSync();
    expect(savedTabs()[1].ledBy).toEqual(DESIGN_LEAD);
  });

  test('a session that left the topic keeps no lead', () => {
    seed([pilot(), design(), mockup({ topic: null })]);
    service.saveTerminalSessionsSync();
    expect(savedTabs()[2]).not.toHaveProperty('ledBy');
  });
});
