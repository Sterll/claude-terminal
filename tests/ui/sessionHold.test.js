/**
 * A session another one put on hold (ui/components/terminal/sessionHold.js).
 *
 * One session tells another, through tab_send with `hold`, to stop and change
 * nothing until it writes again: the held session answers and ends its turn,
 * and its tab used to read as a session at rest, or as a result to read, so
 * the user could not tell it from a session that died. The hold now goes on
 * the tab from the message that asks for it, says who it waits on and why,
 * and lasts until the next message reaches the session.
 *
 * The chat view is the real one, driven through the same `sendMessage` an
 * agent's tab_send goes through, and through its send button as the user
 * would; the tab bar is the real TerminalManager's; the tabs' state is real.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));
jest.mock('../../src/renderer/ui/components/Modal', () => ({
  showConfirm: () => Promise.resolve(false),
  showPrompt: () => Promise.resolve(null),
  showModal: () => {},
  closeModal: () => {},
}));

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const project = { id: 'p1', name: 'acme', path: '/code/acme' };
const HOLD = { reason: 'A review reads its worktree', by: 'tab-review', byName: 'Checkout review' };
const RESUMES = 'It resumes on the next message it gets, from that session or from you.';

function makeApi(listeners, calls) {
  return new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ ns, method, args });
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
}

describe('the hold itself', () => {
  const H = require('../../src/renderer/ui/components/terminal/sessionHold');

  test('kept to what it can say: one line of reason, who asked, when', () => {
    expect(H.makeHold({ reason: '  A review\n reads  its worktree ', by: 'tab-review', byName: ' Checkout review ' }, 5))
      .toEqual({ reason: 'A review reads its worktree', by: 'tab-review', bySession: null, byName: 'Checkout review', at: 5 });
    expect(H.makeHold({ nonsense: true }, 1)).toEqual({ reason: '', by: null, bySession: null, byName: '', at: 1 });
    expect(H.makeHold({ reason: 'x'.repeat(500) }).reason).toHaveLength(200);
    expect(H.makeHold(null)).toBeNull();
  });

  test('a session waiting for its pilot\'s answer says so; any other kind is a plain hold', () => {
    const asked = H.makeHold({ kind: 'question', reason: 'Split the export?', by: 'tab-pilot', byName: 'Checkout plan' }, 9);
    expect(asked).toEqual({ kind: 'question', reason: 'Split the export?', by: 'tab-pilot', bySession: null, byName: 'Checkout plan', at: 9 });
    expect(H.makeHold({ kind: 'nonsense', reason: 'x' }, 1)).not.toHaveProperty('kind');
    expect(H.holdHead(asked)).toBe("Waiting for Checkout plan's answer");
    expect(H.holdHead({ ...asked, byName: '' }, '')).toBe("Waiting for its pilot's answer");
    expect(H.holdTitle(asked, 'Checkout plan').split('\n')).toEqual(["Waiting for Checkout plan's answer", 'Split the export?', RESUMES]);
  });

  test("from a tab_send: the sender's conversation and name read now, nothing without a reason", () => {
    const terminals = new Map([[1, { tabId: 'tab-review', claudeSessionId: 'cli-review', name: 'Checkout review' }]]);
    expect(H.holdFrom({ reason: ' A review reads its worktree ', by: 'tab-review' }, terminals, 3))
      .toEqual({ reason: 'A review reads its worktree', by: 'tab-review', bySession: 'cli-review', byName: 'Checkout review', at: 3 });
    // A sender with no hook (a CLI in a terminal tab) names no one.
    expect(H.holdFrom({ reason: 'x', by: null }, terminals, 3)).toEqual({ reason: 'x', by: null, bySession: null, byName: '', at: 3 });
    // A sender whose tab is already gone: its id, nothing more.
    expect(H.holdFrom({ reason: 'x', by: 'tab-gone' }, terminals, 3)).toMatchObject({ by: 'tab-gone', bySession: null, byName: '' });
    expect(H.holdFrom({ reason: '  ', by: 'tab-review' }, terminals)).toBeNull();
    expect(H.holdFrom(null, terminals)).toBeNull();
  });

  test('says who it waits on, by the name its tab has now, and what ends it', () => {
    const held = H.makeHold(HOLD);
    const terminals = new Map([[1, { tabId: 'tab-review', name: 'Checkout review (renamed)' }]]);
    expect(H.holderOf(held, terminals)).toEqual({ id: 1, td: terminals.get(1) });
    expect(H.holderName(held, terminals)).toBe('Checkout review (renamed)');
    // Closed since: the name it had.
    expect(H.holderOf(held, new Map())).toBeNull();
    expect(H.holderName(held, new Map())).toBe('Checkout review');
    // After a restart its tab has another id: its conversation's still finds it.
    const restarted = new Map([[7, { tabId: 'tab-new', claudeSessionId: 'cli-review', name: 'Checkout review' }]]);
    expect(H.holderOf(held, restarted)).toBeNull();
    expect(H.holderOf(H.makeHold({ ...HOLD, bySession: 'cli-review' }), restarted)).toEqual({ id: 7, td: restarted.get(7) });
    expect(H.holdHead(held)).toBe('Put on hold by Checkout review');
    expect(H.holdHead({ ...held, byName: '' }, '')).toBe('Put on hold by another session');
    expect(H.holdTitle(held, 'Checkout review').split('\n')).toEqual([
      'Put on hold by Checkout review',
      'A review reads its worktree',
      RESUMES,
    ]);
  });
});

describe('a chat session put on hold', () => {
  let view, listeners, calls, wrapper, state;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    try { view?.destroy(); } catch (_) { /* teardown is best effort */ }
    view = null;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  async function mount() {
    jest.resetModules();
    listeners = {};
    calls = [];
    window.electron_api = makeApi(listeners, calls);
    document.body.innerHTML = '';
    state = require('../../src/renderer/state/terminals.state');
    state.addTerminal('t1', { project, mode: 'chat', name: 'ENG-12 Address form', tabId: 'tab-12' }, { activate: false });
    wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    document.body.appendChild(wrapper);
    view = require('../../src/renderer/ui/components/ChatView')
      .createChatView(wrapper, project, { terminalId: 't1', background: true });
    await jest.advanceTimersByTimeAsync(150);
  }

  const sends = () => calls.filter((c) => c.ns === 'chat' && (c.method === 'start' || c.method === 'send'));
  const held = () => state.getTerminal('t1').onHold;
  const banner = () => wrapper.querySelector('.chat-wait-banner');

  test('from the message that asks for it, the tab and the banner say who it waits on and why', async () => {
    await mount();
    view.sendMessage('Hold: change nothing until I write again.', [], [], { background: true, hold: HOLD });
    // The state notifies its subscribers (the banner) on the next frame.
    await jest.advanceTimersByTimeAsync(50);

    expect(sends()).toHaveLength(1);
    expect(held()).toEqual({ ...HOLD, bySession: null, at: expect.any(Number) });
    expect(require('../../src/renderer/services/TerminalSessionService').saveTerminalSessions).toHaveBeenCalled();
    expect(banner().hidden).toBe(false);
    const card = banner().querySelector('.chat-wait-card--hold');
    expect(card.querySelector('.chat-wait-head').textContent).toMatch(/^Put on hold by Checkout reviewsince /);
    expect(card.querySelector('.chat-wait-reason').textContent).toBe('A review reads its worktree');
    // The sender's tab is not open in this test: nothing to go to.
    expect(card.querySelector('[data-hold-action="open"]')).toBeNull();
  });

  test('the next message lifts it, whether the sender writes again or the user types in the tab', async () => {
    await mount();
    view.sendMessage('Hold.', [], [], { background: true, hold: HOLD });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(50);
    expect(banner().hidden).toBe(false);
    view.sendMessage('The review is in: go on.', [], [], { background: true });
    await jest.advanceTimersByTimeAsync(50);
    expect(held()).toBeNull();
    expect(banner().hidden).toBe(true);

    view.sendMessage('Hold again.', [], [], { background: true, hold: HOLD });
    await jest.advanceTimersByTimeAsync(0);
    expect(held()).toMatchObject({ reason: 'A review reads its worktree' });
    wrapper.querySelector('.chat-input').textContent = 'carry on';
    wrapper.querySelector('.chat-send-btn').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(sends().at(-1).args[0].text).toBe('carry on');
    expect(held()).toBeNull();
  });

  test('a hold queued behind a message still going out applies when it goes, in order', async () => {
    await mount();
    view.sendMessage('first', [], [], { background: true });
    view.sendMessage('Hold.', [], [], { background: true, hold: HOLD });
    await jest.advanceTimersByTimeAsync(0);
    expect(sends().map((c) => c.args[0].prompt ?? c.args[0].text)).toEqual(['first', 'Hold.']);
    expect(held()).toMatchObject({ reason: 'A review reads its worktree' });

    view.sendMessage('Hold.', [], [], { background: true, hold: HOLD });
    view.sendMessage('Never mind, go on.', [], [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(held()).toBeNull();
  });

  test('a message nobody held leaves a tab that is not on hold untouched', async () => {
    await mount();
    const { saveTerminalSessions } = require('../../src/renderer/services/TerminalSessionService');
    view.sendMessage('hello', [], [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(held()).toBeUndefined();
    expect(saveTerminalSessions).not.toHaveBeenCalled();
  });
});

describe('the banner of a held session (chat/waitBanner.js)', () => {
  let state, banner, host, TM;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../src/renderer/ui/components/TerminalManager', () => ({ filterByProject: jest.fn(), setActiveTerminal: jest.fn() }));
    TM = require('../../src/renderer/ui/components/TerminalManager');
    state = require('../../src/renderer/state/terminals.state');
    document.body.innerHTML = '<div class="chat-wait-banner" hidden></div>';
    host = document.querySelector('.chat-wait-banner');
  });
  afterEach(() => {
    banner?.destroy();
    jest.dontMock('../../src/renderer/ui/components/TerminalManager');
  });

  function seed(heldExtra) {
    state.terminalsState.set({ terminals: new Map([
      [1, { project, mode: 'chat', name: 'Checkout review', tabId: 'tab-review' }],
      [2, { project, mode: 'chat', name: 'Address form', tabId: 'tab-12', ...heldExtra }],
    ]), activeTerminal: 2 });
    banner = require('../../src/renderer/ui/components/chat/waitBanner').createWaitBanner({ hostEl: host, getTerminalId: () => 2 });
  }

  test('Show opens the tab it waits on', () => {
    seed({ onHold: { ...HOLD, at: Date.now() } });
    const button = host.querySelector('[data-hold-action="open"]');
    expect(button.textContent).toBe('Show');
    expect(button.title).toBe('Go to Checkout review');
    button.click();
    expect(TM.setActiveTerminal).toHaveBeenCalledWith(1);
  });

  test('a question sent to the pilot: the banner says whose answer it waits for', () => {
    seed({ onHold: { kind: 'question', reason: 'Split the export?', by: 'tab-review', byName: 'Checkout review', at: Date.now() } });
    expect(host.querySelector('.chat-wait-head').textContent).toMatch(/^Waiting for Checkout review's answer/);
    expect(host.querySelector('.chat-wait-reason').textContent).toBe('Split the export?');
  });

  test('without a reason, it says what ends the wait', () => {
    seed({ onHold: { reason: '', by: 'tab-review', byName: 'Checkout review', at: Date.now() } });
    expect(host.querySelector('.chat-wait-head').textContent).toMatch(/^Put on hold by Checkout review/);
    expect(host.querySelector('.chat-wait-reason').textContent).toBe(RESUMES);
  });

  test('its sender renamed then closed: the card follows, and keeps the name it last had', () => {
    seed({ onHold: { ...HOLD, at: Date.now() } });
    state.updateTerminal(1, { name: 'Checkout v2' });
    banner.draw();
    expect(host.querySelector('.chat-wait-head').textContent).toMatch(/^Put on hold by Checkout v2/);
    const terminals = new Map(state.terminalsState.get().terminals);
    terminals.delete(1);
    state.terminalsState.set({ terminals });
    banner.draw();
    expect(host.querySelector('.chat-wait-head').textContent).toMatch(/^Put on hold by Checkout review/);
    expect(host.querySelector('[data-hold-action="open"]')).toBeNull();
  });

  test('beside a dated wait, the hold comes first', () => {
    seed({ onHold: { ...HOLD, at: Date.now() }, wait: { at: new Date(Date.now() + 86400e3).toISOString(), reason: 'window closes', auto: false, setBy: 'session' } });
    expect([...host.querySelectorAll('.chat-wait-card')].map((c) => c.classList.contains('chat-wait-card--hold'))).toEqual([true, false]);
  });
});

describe('the tab of a held session', () => {
  let manager, state;

  function makeApiMock() {
    const ns = () => new Proxy({}, {
      get: (_t, method) => (...args) => (typeof method === 'string' && method.startsWith('on') ? () => {} : Promise.resolve({ success: true })),
    });
    return new Proxy({}, { get: () => ns() });
  }

  const seedTab = (id, data = {}) => {
    state.addTerminal(id, { name: 'Tab', project, projectIndex: 0, mode: 'chat', status: 'ready', ...data }, { activate: false });
    const tab = document.createElement('div');
    tab.className = 'terminal-tab';
    tab.dataset.id = id;
    tab.innerHTML = '<span class="status-dot"></span><span class="tab-name">Tab</span>';
    document.getElementById('terminals-tabs').appendChild(tab);
    return tab;
  };

  beforeEach(() => {
    jest.resetModules();
    window.electron_api = makeApiMock();
    document.body.innerHTML = '<div id="terminals-tabs"></div><div id="terminals-container"></div><div id="empty-terminals"></div><div id="terminals-filter"><span id="filter-project-name"></span></div>';
    state = require('../../src/renderer/state/terminals.state');
    const { TerminalManager } = require('../../src/renderer/ui/components/TerminalManager');
    manager = new TerminalManager();
  });

  afterEach(() => {
    try { state.clearAllTerminals(() => {}); } catch (_) { /* best effort */ }
  });

  test('a pause mark in place of the dot, with who it waits on and why on its tooltip', () => {
    seedTab('r', { name: 'Checkout review', tabId: 'tab-review' });
    const tab = seedTab('c', { name: 'Address form', tabId: 'tab-12', onHold: { ...HOLD, at: 1 } });
    manager._markWaits();
    expect(tab.classList.contains('on-hold')).toBe(true);
    expect(tab.querySelector('.status-dot').title).toBe(`Put on hold by Checkout review\nA review reads its worktree\n${RESUMES}`);

    state.updateTerminal('c', { onHold: null });
    manager._markWaits();
    expect(tab.classList.contains('on-hold')).toBe(false);
    expect(tab.querySelector('.status-dot').hasAttribute('title')).toBe(false);
  });

  test('a dated wait says more than a hold: it says when the session comes back', () => {
    const tab = seedTab('c', { onHold: { ...HOLD, at: 1 }, wait: { at: new Date(Date.now() + 86400e3).toISOString(), reason: 'r' } });
    manager._markWaits();
    expect(tab.classList.contains('waits-until')).toBe(true);
    expect(tab.classList.contains('on-hold')).toBe(false);

    state.updateTerminal('c', { wait: null });
    manager._markWaits();
    expect(tab.classList.contains('on-hold')).toBe(true);
  });

  test('a hold saved with the tab comes back on it after a restart, kept to what it can say', () => {
    seedTab('c', { name: 'Address form', tabId: 'tab-12' });
    manager.restoreHold('c', { reason: 'A review\nreads its worktree', by: 'tab-old', bySession: 'cli-review', byName: 'Checkout review', at: 42, extra: 1 });
    expect(state.getTerminal('c').onHold).toEqual({ reason: 'A review reads its worktree', by: 'tab-old', bySession: 'cli-review', byName: 'Checkout review', at: 42 });
    // Nothing usable, or a tab that did not come back: nothing.
    seedTab('d', { name: 'Other', tabId: 'tab-13' });
    manager.restoreHold('d', 'garbage');
    expect(state.getTerminal('d').onHold).toBeUndefined();
    expect(() => manager.restoreHold('gone', { reason: 'x' })).not.toThrow();
    expect(state.getTerminal('gone')).toBeFalsy();
  });

  test('sendToTab hands a chat tab its hold, named after the sender; a terminal tab is never held', () => {
    seedTab('r', { name: 'Checkout review', tabId: 'tab-review', claudeSessionId: 'cli-review' });
    const sendMessage = jest.fn();
    seedTab('c', { name: 'Address form', tabId: 'tab-12', chatView: { sendMessage } });
    const res = manager.sendToTab('tab-12', 'Hold.', { background: true, hold: { reason: 'A review reads its worktree', by: 'tab-review' } });
    expect(res).toEqual({ ok: true, tabId: 'tab-12', mode: 'chat', held: true });
    expect(sendMessage).toHaveBeenCalledWith('Hold.', [], [], {
      background: true,
      hold: { reason: 'A review reads its worktree', by: 'tab-review', bySession: 'cli-review', byName: 'Checkout review', at: expect.any(Number) },
    });

    expect(manager.sendToTab('tab-12', 'Go on.', { background: true })).toEqual({ ok: true, tabId: 'tab-12', mode: 'chat' });
    expect(sendMessage).toHaveBeenLastCalledWith('Go on.', [], [], { background: true });

    const input = jest.fn();
    manager._api = { terminal: { input } };
    seedTab(9, { mode: 'terminal', tabId: 'tab-9' });
    const term = manager.sendToTab('tab-9', 'npm test', { hold: { reason: 'x', by: 'tab-review' } });
    expect(term).toEqual({ ok: true, tabId: 'tab-9', mode: 'terminal' });
    expect(state.getTerminal(9).onHold).toBeUndefined();
  });
});
