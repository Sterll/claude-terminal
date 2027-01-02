/**
 * Tab topics: a topic lives on its tabs and nowhere else.
 *
 * The rule under test is the user's: a topic can be made by hand, and it goes
 * away when all of its sessions are closed. Because the list of topics is read
 * off the open tabs, that second half is not code to call but a property to
 * keep, and the tests below are what keep it: close the last tab and the topic
 * is gone, with nothing left to clean up.
 */

const confirmAnswers = [];
jest.mock('../../src/renderer/ui/components/Modal', () => ({
  showConfirm: () => Promise.resolve(confirmAnswers.length ? confirmAnswers.shift() : false),
  showPrompt: () => Promise.resolve(null),
  showModal: () => {},
  closeModal: () => {},
}));

// The new topic dialog (its own suite: topicDialog.test.js): what it was
// offered, and what the user answers, `{ name, color }` or null.
const topicAnswers = [];
jest.mock('../../src/renderer/ui/components/terminal/topicDialog', () => ({
  showNewTopicDialog: (opts) => {
    topicAnswers.lastOpts = opts;
    return Promise.resolve(topicAnswers.length ? topicAnswers.shift() : null);
  },
}));

const toasts = [];
jest.mock('../../src/renderer/ui/components/Toast', () => ({
  showToast: (opts) => { toasts.push(opts); },
  showError: (message) => { toasts.push({ type: 'error', message }); },
}));

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));

const topics = require('../../src/renderer/ui/components/terminal/topics');

describe('topics (pure)', () => {
  test('a topic needs an id and a name, trimmed and capped', () => {
    expect(topics.normalizeTopic({ id: ' a ', name: '  Checkout   redesign ' })).toEqual({ id: 'a', name: 'Checkout redesign' });
    expect(topics.normalizeTopic({ id: 'a', name: '   ' })).toBeNull();
    expect(topics.normalizeTopic({ id: '', name: 'x' })).toBeNull();
    expect(topics.normalizeTopic('a')).toBeNull();
    expect(topics.normalizeTopic(null)).toBeNull();
    expect(topics.normalizeTopic({ id: 'a', name: 'x'.repeat(500) }).name).toHaveLength(topics.NAME_MAX);
  });

  test('a new topic gets a fresh id, and a blank name gives none', () => {
    const a = topics.newTopic('Billing');
    const b = topics.newTopic('Billing');
    expect(a.name).toBe('Billing');
    expect(a.id).not.toBe(b.id);
    expect(topics.newTopic('  ')).toBeNull();
  });

  test('a ticket topic is keyed on the ticket, so two sessions from it share one', () => {
    const issue = { key: 'ENG-12', title: 'Fix the export' };
    expect(topics.ticketTopic('conn-1', issue)).toEqual({ id: 'ticket:conn-1:ENG-12', name: 'ENG-12 Fix the export' });
    expect(topics.ticketTopic('conn-1', issue).id).toBe(topics.ticketTopic('conn-1', { ...issue, title: 'Renamed' }).id);
    expect(topics.ticketTopic('conn-1', { key: 'ENG-12' }).name).toBe('ENG-12');
    expect(topics.ticketTopic('conn-1', {})).toBeNull();
    // A key that names its repository: whole in the id, short in the name.
    expect(topics.ticketTopic('conn-1', { key: 'acme/app#12', title: 'Fix the export' })).toEqual({ id: 'ticket:conn-1:acme/app#12', name: 'app#12 Fix the export' });
  });

  test('a Claude session or a plain terminal can be in a topic; only a Claude session is one', () => {
    expect(topics.canHoldTopic({ mode: 'chat' })).toBe(true);
    expect(topics.canHoldTopic({ mode: 'terminal' })).toBe(true);
    expect(topics.canHoldTopic({ mode: 'terminal', type: 'terminal' })).toBe(true);
    expect(topics.canHoldTopic({ mode: 'terminal', isBasic: true })).toBe(true); // a dev server, a watcher
    expect(topics.canHoldTopic({ type: 'fivem' })).toBe(false); // not restored at startup
    expect(topics.canHoldTopic({ type: 'file' })).toBe(false);
    expect(topics.canHoldTopic(null)).toBe(false);
    // What a chip's state reads.
    expect(topics.isClaudeSession({ mode: 'chat' })).toBe(true);
    expect(topics.isClaudeSession({ mode: 'terminal' })).toBe(true);
    expect(topics.isClaudeSession({ mode: 'terminal', isBasic: true })).toBe(false);
    expect(topics.isClaudeSession({ type: 'file' })).toBe(false);
  });

  test('only a Claude session in the chat pilots a topic, never a CLI one nor a shell', () => {
    expect(topics.canPilot({ mode: 'chat' })).toBe(true);
    expect(topics.canPilot({ mode: 'terminal' })).toBe(false);
    expect(topics.canPilot({ mode: 'terminal', isBasic: true })).toBe(false);
    expect(topics.canPilot({ type: 'file', mode: 'chat' })).toBe(false);
  });

  test('a pilot runs the other Claude sessions of its topic, not a plain terminal there nor another topic', () => {
    const auth = { id: 'a', name: 'Auth' };
    const tabs = new Map([
      [1, { mode: 'chat', topic: auth, topicRole: 'pilot' }],
      ['chat-2', { mode: 'chat', topic: auth }],
      [3, { mode: 'terminal', topic: auth }], // a CLI session
      [4, { mode: 'terminal', isBasic: true, topic: auth }], // the topic's dev server
      [5, { mode: 'chat', topic: { id: 'b', name: 'Billing' } }],
      [6, { mode: 'chat' }],
    ]);
    expect(topics.pilotChildren(tabs, 1)).toEqual(['chat-2', 3]);
    expect(topics.pilotChildren(tabs, '1')).toEqual(['chat-2', 3]); // an id read off a tab's dataset
    expect(topics.pilotChildren(tabs, 'chat-2')).toEqual([]); // not a pilot
    expect(topics.pilotChildren(tabs, 99)).toEqual([]);
    expect(topics.pilotChildren(null, 1)).toEqual([]);
  });

  test('the topics are whatever the tabs carry, in the order they first appear', () => {
    const terminals = new Map([
      [1, { topic: { id: 'b', name: 'Billing' } }],
      [2, { topic: null }],
      ['chat-x', { topic: { id: 'a', name: 'Auth' } }],
      [4, { topic: { id: 'b', name: 'Billing (stale)' } }],
      [5, { topic: { id: '', name: 'broken' } }],
    ]);
    expect(topics.listTopics(terminals)).toEqual([
      { id: 'b', name: 'Billing', tabIds: [1, 4] },
      { id: 'a', name: 'Auth', tabIds: ['chat-x'] },
    ]);
    expect(topics.listTopics(new Map())).toEqual([]);
  });

  describe('the topic of a session another one opens (terminal_create)', () => {
    const EVALS = { id: 'tp-evals', name: 'Evals', color: 'green' };
    const terminals = new Map([
      [1, { tabId: 'tab-lead', mode: 'chat', topic: EVALS }],
      [2, { tabId: 'tab-loose', mode: 'chat' }],
      [3, { tabId: 'tab-r', mode: 'chat', topic: { id: 'tp-r', name: 'Review', color: 'red' } }],
    ]);

    test("by default the caller's own; none when the caller is in none, or unknown", () => {
      expect(topics.topicForSpawn({ callerTabId: 'tab-lead' }, terminals)).toEqual(EVALS);
      expect(topics.topicForSpawn({ callerTabId: 'tab-lead', topic: 'inherit' }, terminals)).toEqual(EVALS);
      expect(topics.topicForSpawn({ callerTabId: 'tab-loose' }, terminals)).toBeNull();
      expect(topics.topicForSpawn({}, terminals)).toBeNull();
      expect(topics.topicForSpawn({ callerTabId: 'tab-gone' }, terminals)).toBeNull();
    });

    test('"none" keeps it out; a name joins the open topic of that name, or starts one', () => {
      expect(topics.topicForSpawn({ callerTabId: 'tab-lead', topic: 'None' }, terminals)).toBeNull();
      expect(topics.topicForSpawn({ callerTabId: 'tab-lead', topic: ' review ' }, terminals)).toEqual({ id: 'tp-r', name: 'Review', color: 'red' });
      const fresh = topics.topicForSpawn({ topic: 'Migration' }, terminals);
      expect(fresh).toMatchObject({ name: 'Migration' });
      expect(fresh.id).toMatch(/^topic-/);
    });
  });

  test('a colour outside the palette is dropped, one inside is kept', () => {
    expect(topics.normalizeTopic({ id: 'a', name: 'A', color: 'pink' })).toEqual({ id: 'a', name: 'A', color: 'pink' });
    expect(topics.normalizeTopic({ id: 'a', name: 'A', color: '#ff0000' })).toEqual({ id: 'a', name: 'A' });
  });

  test('a new topic takes the first colour no open topic uses, like Chrome', () => {
    expect(topics.pickColor([])).toBe('blue');
    expect(topics.pickColor([{ color: 'blue' }, { color: 'yellow' }])).toBe('red');
    const all = topics.COLORS.map(color => ({ color }));
    expect(topics.COLORS).toContain(topics.pickColor(all));
  });

  describe('the tab shown when the one on screen closes', () => {
    const next = topics.successorInGroup;

    test('the group\'s tab last used comes first, before the ones beside it', () => {
      expect(next({ candidates: ['t1', 't2', 't3'], history: ['t2', 't9', 't3', 't8'], after: 't2' })).toBe('t3');
    });

    test('without one used, the tab after it, then the one before, then the first', () => {
      expect(next({ candidates: ['t1', 't2', 't3'], history: ['t9'], after: 't3', before: 't2' })).toBe('t3');
      expect(next({ candidates: ['t2'], after: null, before: 't2' })).toBe('t2');
      expect(next({ candidates: ['t4', 't5'] })).toBe('t4');
    });

    test('ids compare as text, as the bar stores them', () => {
      expect(next({ candidates: [2, 3], history: ['3'] })).toBe(3);
    });

    test('nothing left of the group: null, for the project\'s last tab to take over', () => {
      expect(next({ candidates: [], history: ['t1'] })).toBeNull();
    });

    test('its pilot comes after the tab last used, before the ones beside it', () => {
      expect(next({ candidates: ['t1', 't2', 't3'], history: ['t2', 't9'], pilot: 't1', after: 't3' })).toBe('t2');
      expect(next({ candidates: ['t1', 't2', 't3'], history: ['t9'], pilot: 't1', after: 't3', before: 't2' })).toBe('t1');
      expect(next({ candidates: ['t2', 't3'], pilot: 't1', after: 't3' })).toBe('t3'); // the pilot was the one closed
    });
  });

  describe('tab menu entries', () => {
    const t = (key, params) => (params ? `${key}(${params.name})` : key);
    const open = [{ id: 'a', name: 'Auth' }, { id: 'b', name: 'Billing' }];
    const deps = (calls) => ({
      t,
      onMove: (tp) => calls.push(['move', tp]),
      onNew: () => calls.push(['new']),
      onRemove: () => calls.push(['remove']),
    });

    test('a tab outside any topic can join one, from a submenu, or start one', () => {
      const calls = [];
      const items = topics.topicMenuItems({ mode: 'chat' }, open, deps(calls));
      expect(items.map(i => i.label)).toEqual(['tabs.topicAddToMenu', 'tabs.topicNew']);
      expect(items[0].submenu.map(i => [i.label, i.paletteLabel])).toEqual([['Auth', 'tabs.topicAddTo(Auth)'], ['Billing', 'tabs.topicAddTo(Billing)']]);
      items[0].submenu[1].onClick();
      expect(calls).toEqual([['move', { id: 'b', name: 'Billing' }]]);
    });

    test('a tab in a topic can move, start another, or leave', () => {
      const calls = [];
      const items = topics.topicMenuItems({ mode: 'chat', topic: { id: 'a', name: 'Auth' } }, open, deps(calls));
      expect(items.map(i => i.label)).toEqual(['tabs.topicMoveToMenu', 'tabs.topicNew', 'tabs.topicRemove(Auth)']);
      expect(items[0].submenu.map(i => i.label)).toEqual(['Billing']);
      items[2].onClick();
      expect(calls).toEqual([['remove']]);
    });

    test('every topic is listed, however many, with its colour and its session count', () => {
      const many = Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, color: 'green', tabIds: [1, 2, 3].slice(0, (i % 3) + 1) }));
      const [move] = topics.topicMenuItems({ mode: 'chat' }, many, deps([]));
      expect(move.submenu).toHaveLength(20);
      expect(move.submenu[2]).toMatchObject({ label: 'T2', count: 3 });
      expect(move.submenu[2].icon).toContain('data-topic-color="green"');
      expect(move.filterPlaceholder).toBe('tabs.topicFilter');
    });

    test("the topics of the tab's project come first, under their own heading", () => {
      const list = [{ id: 'x', name: 'Elsewhere', tabIds: [9] }, { id: 'h', name: 'Here', tabIds: [1] }];
      const [move] = topics.topicMenuItems({ mode: 'chat' }, list, { ...deps([]), inProject: (tp) => tp.id === 'h' });
      expect(move.submenu.map(i => i.header || i.label)).toEqual(['tabs.topicsHere', 'Here', 'tabs.topicsElsewhere', 'Elsewhere']);
      // All in this project, or none: no headings.
      const [flat] = topics.topicMenuItems({ mode: 'chat' }, list, deps([]));
      expect(flat.submenu.map(i => i.header || i.label)).toEqual(['Elsewhere', 'Here']);
    });

    test('a colour outside the palette never reaches the markup', () => {
      const [move] = topics.topicMenuItems({ mode: 'chat' }, [{ id: 'z', name: 'Z', color: '"><img src=x onerror=alert(1)>' }], deps([]));
      expect(move.submenu[0].icon).toBe('<span class="context-menu-topic-dot" data-topic-color=""></span>');
    });

    test('a tab that cannot hold a topic gets no entries; a plain terminal can join one', () => {
      expect(topics.topicMenuItems({ type: 'file' }, open, deps([]))).toEqual([]);
      const shell = topics.topicMenuItems({ mode: 'terminal', isBasic: true, topic: { ...open[0] } }, open, deps([]));
      expect(shell.map((i) => i.label)).toEqual(['tabs.topicMoveToMenu', 'tabs.topicNew', 'tabs.topicRemove(Auth)']);
    });

    test('a chat session of a topic can be made its pilot, never the pilot itself, a CLI session or a shell', () => {
      const withPilot = { ...deps([]), onPilot() {} };
      const labels = (td) => topics.topicMenuItems(td, open, withPilot).map((i) => i.label);
      expect(labels({ mode: 'chat', topic: { ...open[0] } })).toEqual(['tabs.topicMoveToMenu', 'tabs.topicNew', 'tabs.topicMakePilot', 'tabs.topicRemove(Auth)']);
      expect(labels({ mode: 'chat', topic: { ...open[0] }, topicRole: 'pilot' })).not.toContain('tabs.topicMakePilot');
      expect(labels({ mode: 'chat' })).not.toContain('tabs.topicMakePilot');
      expect(labels({ mode: 'terminal', topic: { ...open[0] } })).not.toContain('tabs.topicMakePilot');
      expect(labels({ mode: 'terminal', isBasic: true, topic: { ...open[0] } })).not.toContain('tabs.topicMakePilot');
      // Without a way to do it, no entry.
      expect(topics.topicMenuItems({ mode: 'chat', topic: { ...open[0] } }, open, deps([])).map((i) => i.label)).not.toContain('tabs.topicMakePilot');
    });

    test('the pilot can stop piloting from its menu; no other tab is offered it', () => {
      const both = { ...deps([]), onPilot() {}, onStopPilot: jest.fn() };
      const items = (td) => topics.topicMenuItems(td, open, both);
      const pilot = items({ mode: 'chat', topic: { ...open[0] }, topicRole: 'pilot' });
      expect(pilot.map((i) => i.label)).toEqual(['tabs.topicMoveToMenu', 'tabs.topicNew', 'tabs.topicStopPilot', 'tabs.topicRemove(Auth)']);
      pilot.find((i) => i.label === 'tabs.topicStopPilot').onClick();
      expect(both.onStopPilot).toHaveBeenCalled();
      expect(items({ mode: 'chat', topic: { ...open[0] } }).map((i) => i.label)).not.toContain('tabs.topicStopPilot');
      expect(items({ mode: 'chat' }).map((i) => i.label)).not.toContain('tabs.topicStopPilot');
      // Without a way to do it, no entry.
      expect(topics.topicMenuItems({ mode: 'chat', topic: { ...open[0] }, topicRole: 'pilot' }, open, deps([])).map((i) => i.label)).not.toContain('tabs.topicStopPilot');
    });
  });

  describe('what a session asks of the user, as its chip and its row read it', () => {
    const ask = { mode: 'chat', pendingPermission: { tool: 'AskUserQuestion' } };

    test('one state per session: failed, waiting, working, a result to read, else resting', () => {
      expect(topics.sessionState({ mode: 'chat', attention: 'error' })).toBe('error');
      expect(topics.sessionState({ mode: 'chat', status: 'error' })).toBe('error');
      expect(topics.sessionState(ask)).toBe('waiting');
      // A CLI tab says it waits without saying on what.
      expect(topics.sessionState({ mode: 'terminal', attention: 'input' })).toBe('waiting');
      expect(topics.sessionState({ mode: 'chat', status: 'working' })).toBe('working');
      // Its turn is over, but work it wakes for still runs.
      expect(topics.sessionState({ mode: 'chat', backgroundTasks: 2 })).toBe('working');
      expect(topics.sessionState({ mode: 'chat', attention: 'result' })).toBe('unread');
      expect(topics.sessionState({ mode: 'chat', status: 'ready' })).toBe('resting');
      // A plain terminal asks nothing of the user.
      expect(topics.sessionState({ isBasic: true, attention: 'input' })).toBeNull();
    });

    test('a dated wait rests until its date, then waits on the user', () => {
      const ahead = new Date(Date.now() + 86400e3).toISOString();
      const past = new Date(Date.now() - 60e3).toISOString();
      expect(topics.sessionState({ mode: 'chat', wait: { at: ahead }, attention: 'result' })).toBe('resting');
      expect(topics.sessionState({ mode: 'chat', wait: { at: past } })).toBe('waiting');
    });

    test('the row rank: waiting or failed first, then a result to read, then the rest', () => {
      expect(topics.topicRowRank(ask)).toBe(0);
      expect(topics.topicRowRank({ mode: 'chat', attention: 'error' })).toBe(0);
      expect(topics.topicRowRank({ mode: 'chat', attention: 'result' })).toBe(1);
      expect(topics.topicRowRank({ mode: 'chat', status: 'working' })).toBe(2);
      expect(topics.topicRowRank({ isBasic: true, attention: 'input' })).toBe(2);
      expect(topics.topicRowRank(undefined)).toBe(2);
    });

    test("a topic's activity counts each state once, and says when one failed", () => {
      const tabs = new Map([
        [1, ask],
        [2, { mode: 'chat', attention: 'error' }],
        [3, { mode: 'chat', status: 'working' }],
        [4, { mode: 'chat', attention: 'result' }],
        [5, { mode: 'chat' }],
        [6, { isBasic: true, status: 'working' }],
      ]);
      expect(topics.topicActivity(tabs, [1, 2, 3, 4, 5, 6, 99])).toEqual({ sessions: 5, waiting: 2, error: true, working: 1, unread: 1 });
      expect(topics.topicActivity(tabs, [3, 5])).toEqual({ sessions: 2, waiting: 0, error: false, working: 1, unread: 0 });
    });
  });
});

/** api mock: `on*` captures its callback, everything else records and succeeds. */
function makeApiMock() {
  const ns = () => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) return () => {};
      return Promise.resolve({ success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: () => ns() });
}

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('TerminalManager tab topics', () => {
  let manager, state, sessions;

  const seedTab = (id, data = {}) => {
    state.addTerminal(id, {
      name: data.name || 'Tab',
      project: { id: 'p1', name: 'Test', path: '/tmp/test' },
      projectIndex: 0,
      // A chat unless said otherwise.
      mode: data.isBasic ? 'terminal' : 'chat',
      status: 'ready',
      ...data,
    }, { activate: false });
    const tab = document.createElement('div');
    tab.className = 'terminal-tab';
    tab.dataset.id = id;
    tab.innerHTML = '<span class="tab-name"></span><span class="tab-close"></span>';
    tab.querySelector('.tab-name').textContent = data.name || 'Tab';
    document.getElementById('terminals-tabs').appendChild(tab);
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper';
    wrapper.dataset.id = id;
    document.getElementById('terminals-container').appendChild(wrapper);
    return tab;
  };
  const tabEl = (id) => document.querySelector(`.terminal-tab[data-id="${id}"]`);
  /**
   * The order of the tabs and their groups: `[Name]` where a topic's run of
   * tabs starts, then the tab ids. The topics bar shows one group at a time,
   * but the tabs keep this order in the DOM, which is the topics' order.
   */
  const bar = () => {
    const out = [];
    let run = null;
    for (const el of document.getElementById('terminals-tabs').children) {
      const topic = state.getTerminal(el.dataset.id)?.topic;
      if (topic && topic.id !== run) out.push(`[${topic.name}]`);
      run = topic?.id || null;
      out.push(el.dataset.id);
    }
    return out;
  };
  /** The topics bar as the user reads it: each chip's name, `*` on the open one. */
  const chips = () => Array.from(document.querySelectorAll('#topic-bar .tab-group-label'))
    .map(el => el.querySelector('.topic-chip-name').textContent + (el.classList.contains('open') ? '*' : ''));
  /** The sessions bar as the user reads it: the tabs it shows. */
  const shownIds = () => Array.from(document.querySelectorAll('#terminals-tabs .terminal-tab'))
    .filter(el => !el.classList.contains('out-of-group') && el.style.display !== 'none').map(el => el.dataset.id);
  const A = { id: 'a', name: 'Auth' };
  const B = { id: 'b', name: 'Billing' };

  beforeEach(() => {
    jest.resetModules();
    confirmAnswers.length = 0;
    topicAnswers.length = 0;
    toasts.length = 0;
    window.electron_api = makeApiMock();
    document.body.innerHTML = `
      <div id="topic-bar" hidden></div>
      <div class="terminals-tabs-row"><div id="terminals-tabs"></div></div>
      <div id="terminals-container"></div>
      <div id="empty-terminals"></div>
      <div id="terminals-filter"><span id="filter-project-name"></span></div>
    `;
    state = require('../../src/renderer/state/terminals.state');
    sessions = require('../../src/renderer/services/TerminalSessionService');
    sessions.saveTerminalSessions.mockClear();
    const { TerminalManager } = require('../../src/renderer/ui/components/TerminalManager');
    manager = new TerminalManager();
  });

  afterEach(() => {
    try { state.clearAllTerminals(() => {}); } catch (_) { /* best effort */ }
  });

  describe('the group in the tab bar', () => {
    test('putting a tab in a topic creates it, labels it and saves it', () => {
      seedTab('t1');
      expect(manager.setTabTopic('t1', A)).toBe(true);
      expect(state.getTerminal('t1').topic).toEqual({ ...A, color: 'blue' });
      expect(bar()).toEqual(['[Auth]', 't1']);
      const label = document.querySelector('.tab-group-label');
      expect(label.dataset.topicColor).toBe('blue');
      expect(label.title).toContain('Auth');
      expect(tabEl('t1').classList.contains('in-topic')).toBe(true);
      expect(manager.listTopics()).toEqual([{ ...A, color: 'blue', tabIds: ['t1'] }]);
      expect(sessions.saveTerminalSessions).toHaveBeenCalled();
    });

    test("a topic's tabs are pulled together behind its first one, under one label", () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t3', A);
      expect(bar()).toEqual(['[Auth]', 't1', 't3', 't2']);
    });

    test('two topics get two colours, and a tab joining an open topic takes its colour', () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', B);
      manager.setTabTopic('t3', { id: 'a', name: 'Auth' });
      expect(state.getTerminal('t2').topic.color).toBe('red');
      expect(state.getTerminal('t3').topic.color).toBe('blue');
      expect(bar()).toEqual(['[Auth]', 't1', 't3', '[Billing]', 't2']);
    });

    test('a colour stays when another topic ends, and when the topic is set again', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', B);
      manager.setTabTopic('t1', null);
      expect(state.getTerminal('t2').topic.color).toBe('red');
      sessions.saveTerminalSessions.mockClear();
      expect(manager.setTabTopic('t2', { id: 'b', name: 'Billing' })).toBe(false);
      expect(sessions.saveTerminalSessions).not.toHaveBeenCalled();
    });

    test('taking the last tab out removes the label, and the topic with it', () => {
      seedTab('t1');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t1', null);
      expect(bar()).toEqual(['t1']);
      expect(tabEl('t1').classList.contains('in-topic')).toBe(false);
      expect(manager.listTopics()).toEqual([]);
    });

    test('a pinned tab outside any topic sits at the start of the bar, as in a browser', () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabPinned('t3', true);
      expect(bar()).toEqual(['t3', '[Auth]', 't1', 't2']);
      manager.setTabPinned('t3', false);
      expect(bar()).toEqual(['t3', '[Auth]', 't1', 't2']);
    });

    test('a tab hidden by the project filter is left out, and its topic keeps one chip', () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTabTopic('t3', A);
      tabEl('t2').style.display = 'none';
      state.setActiveTerminal('t1');
      manager._refreshTopicGroups();
      expect(chips()).toEqual(['Auth*']);
      expect(shownIds()).toEqual(['t1', 't3']);
    });

    test("a tab's slot is the tab before it, never the label", () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t2', A);
      expect(bar()).toEqual(['t1', '[Auth]', 't2']);
      expect(manager.captureTabSlot('t2')).toEqual({ afterId: 't1', pinned: false });
    });

    test('a plain terminal can be put in a topic; a file viewer cannot', () => {
      seedTab('t1', { isBasic: true });
      seedTab('t2', { type: 'file' });
      expect(manager.setTabTopic('t1', A)).toBe(true);
      expect(bar()).toEqual(['[Auth]', 't1', 't2']);
      expect(manager.setTabTopic('t2', A)).toBe(false);
      expect(state.getTerminal('t2').topic).toBeUndefined();
    });
  });

  describe('the topics bar', () => {
    const label = (id) => document.querySelector(`#topic-bar .tab-group-label[data-topic-id="${id}"]`);
    const noTopic = () => document.querySelector('#topic-bar .tab-group-label.no-topic');
    const activate = (id) => manager.setActiveTerminal(id);

    test("a chip per topic then No topic; the sessions bar shows the active tab's group", () => {
      seedTab('t0'); seedTab('t1'); seedTab('t2'); seedTab('t3');
      for (const id of ['t1', 't2', 't3']) manager.setTabTopic(id, A);
      activate('t3');
      expect(document.getElementById('topic-bar').hidden).toBe(false);
      expect(chips()).toEqual(['Auth*', 'No topic']);
      expect(shownIds()).toEqual(['t1', 't2', 't3']);
      expect(tabEl('t0').classList.contains('out-of-group')).toBe(true);
      expect(label('a').getAttribute('aria-selected')).toBe('true');
      // The open topic's colour is the sessions bar's.
      const row = document.querySelector('.terminals-tabs-row');
      expect(row.classList.contains('topic-open')).toBe(true);
      expect(row.dataset.topicColor).toBe('blue');
    });

    test('a session outside any topic opens No topic, on a neutral bar', () => {
      seedTab('t0'); seedTab('t1');
      manager.setTabTopic('t1', A);
      activate('t1');
      activate('t0');
      expect(chips()).toEqual(['Auth', 'No topic*']);
      expect(shownIds()).toEqual(['t0']);
      expect(document.querySelector('.terminals-tabs-row').classList.contains('no-topic-open')).toBe(true);
    });

    test('with no topic at all there is no topics bar, and every session shows', () => {
      seedTab('t0'); seedTab('t1');
      activate('t1');
      manager._refreshTopicGroups();
      expect(document.getElementById('topic-bar').hidden).toBe(true);
      expect(document.body.classList.contains('has-topic-bar')).toBe(false);
      expect(shownIds()).toEqual(['t0', 't1']);
    });

    test('a pinned tab shows whatever group is open', () => {
      seedTab('t0', { pinned: true }); seedTab('t1'); seedTab('t2');
      tabEl('t0').classList.add('pinned-tab');
      manager.setTabTopic('t1', A);
      activate('t1');
      expect(shownIds()).toEqual(['t0', 't1']);
      activate('t2');
      expect(shownIds()).toEqual(['t0', 't2']);
      // Picking the pinned tab keeps the group that was open.
      activate('t0');
      expect(chips()).toEqual(['Auth', 'No topic*']);
    });

    test('a chip opens its topic on the session last used in it, its first one the first time', () => {
      seedTab('t0'); seedTab('t1'); seedTab('t2'); seedTab('t3'); seedTab('t4');
      manager.setTabTopic('t1', A); manager.setTabTopic('t2', A);
      manager.setTabTopic('t3', B); manager.setTabTopic('t4', B);
      activate('t0');
      label('b').click();
      expect(state.getActiveTerminal()).toBe('t3');
      activate('t4');
      label('a').click();
      expect(state.getActiveTerminal()).toBe('t1');
      label('b').click();
      expect(state.getActiveTerminal()).toBe('t4'); // where the user left it
      // The open topic's chip changes nothing.
      label('b').click();
      expect(state.getActiveTerminal()).toBe('t4');
      // No topic too: the last one used outside any topic.
      noTopic().click();
      expect(state.getActiveTerminal()).toBe('t0');
    });

    test('a tab dropped on a chip joins its topic; dropped on No topic, it leaves it', () => {
      seedTab('t0'); seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      const ev = (type) => Object.assign(new Event(type, { cancelable: true }), { dataTransfer: { dropEffect: 'none' } });
      manager._draggedTab = tabEl('t0');
      label('a').ondragover(ev('dragover'));
      expect(label('a').classList.contains('drop-into')).toBe(true);
      label('a').ondrop(ev('drop'));
      expect(state.getTerminal('t0').topic).toEqual({ ...A, color: 'blue' });
      manager._draggedTab = tabEl('t2');
      activate('t2');
      manager.setTabTopic('t0', null);
      noTopic().ondragover(ev('dragover'));
      noTopic().ondrop(ev('drop'));
      expect(state.getTerminal('t2').topic).toBeNull();
      manager._draggedTab = null;
    });

    test("the + menu knows the open topic, not No topic's", () => {
      seedTab('t0'); seedTab('t1');
      manager.setTabTopic('t1', A);
      activate('t1');
      expect(manager.openTopicInfo()).toEqual({ ...A, color: 'blue' });
      activate('t0');
      expect(manager.openTopicInfo()).toBeNull();
    });

    test('Close Others, to the left, to the right and Close All stay in the open group', () => {
      const { hideContextMenu } = require('../../src/renderer/ui/components/ContextMenu');
      seedTab('t0'); seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A); manager.setTabTopic('t2', A); manager.setTabTopic('t3', A);
      activate('t2');
      const close = jest.spyOn(manager, 'closeTerminal').mockImplementation(() => {});
      const pick = (label) => {
        manager._showTabContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 }, 't2');
        Array.from(document.querySelectorAll('.context-menu .context-menu-item')).find((el) => el.textContent.trim() === label).click();
        hideContextMenu();
        const ids = close.mock.calls.map(([id]) => id);
        close.mockClear();
        return ids;
      };
      expect(pick('Close Others')).toEqual(['t1', 't3']);
      expect(pick('Close All')).toEqual(['t1', 't2', 't3']); // t0, outside the topic, stays
      expect(pick('Close Tabs to Left')).toEqual(['t1']);
      expect(pick('Close Tabs to Right')).toEqual(['t3']);
    });

    test('a topic put back at startup keeps its colour and is not saved again', () => {
      seedTab('t0'); seedTab('t1');
      sessions.saveTerminalSessions.mockClear();
      manager.setTabTopic('t1', { ...A, color: 'green' }, { restore: true });
      expect(state.getTerminal('t1').topic).toEqual({ ...A, color: 'green' });
      expect(sessions.saveTerminalSessions).not.toHaveBeenCalled();
      activate('t1');
      expect(shownIds()).toEqual(['t1']);
    });

    test('renaming a session happens in its tab', () => {
      seedTab('t1');
      manager.setTabTopic('t1', A);
      activate('t1');
      manager._startRenameTab('t1');
      expect(tabEl('t1').querySelector('.tab-name-input')).not.toBeNull();
    });

  });

  describe('a conversation keeps its topic when its tab closes', () => {
    test('closing it notes its topic; leaving the topic forgets it', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      const write = jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = {};
      seedTab('t1', { mode: 'chat', claudeSessionId: 'sess-1' });
      manager.setTabTopic('t1', A);
      manager.closeTerminal('t1');
      await new Promise((r) => setTimeout(r, 0));
      expect(manager._topicsCache['sess-1']).toMatchObject({ topic: { ...A, color: 'blue' } });
      expect(JSON.parse(write.mock.calls.at(-1)[1])['sess-1'].topic.id).toBe('a');
      seedTab('t2', { mode: 'chat', claudeSessionId: 'sess-1' });
      manager.setTabTopic('t2', A);
      manager.setTabTopic('t2', null);
      await new Promise((r) => setTimeout(r, 0));
      expect(manager._topicsCache['sess-1']).toBeUndefined();
    });

    test('resuming puts it back: in the topic as it stands now, else as it was', async () => {
      manager._topicsCache = {
        'sess-1': { topic: { ...A, color: 'green' }, at: 1 },
        'sess-2': { topic: { ...B, color: 'red' }, at: 2 },
      };
      seedTab('t0', { mode: 'chat' });
      manager.setTabTopic('t0', { id: 'a', name: 'Auth renamed', color: 'yellow' });
      seedTab('t1', { mode: 'chat' });
      seedTab('t2', { mode: 'chat' });
      expect(await manager._restoreSessionTopic('t1', 'sess-1')).toBe(true);
      expect(state.getTerminal('t1').topic).toEqual({ id: 'a', name: 'Auth renamed', color: 'yellow' });
      expect(await manager._restoreSessionTopic('t2', 'sess-2')).toBe(true);
      expect(state.getTerminal('t2').topic).toEqual({ ...B, color: 'red' });
      expect(await manager._restoreSessionTopic('t2', 'unknown')).toBe(false);
    });

    test('a session another session of its topic leads keeps its lead across a close and a resume', async () => {
      jest.spyOn(require('../../src/renderer/utils/fs-async'), 'atomicWrite').mockResolvedValue();
      manager._topicsCache = {};
      const lead = { tabId: 'tab-design', sessionId: 'sess-design', name: 'Design pass' };
      seedTab('t1', { mode: 'chat', claudeSessionId: 'sess-1', ledBy: lead });
      manager.setTabTopic('t1', A);
      manager.closeTerminal('t1');
      await new Promise((r) => setTimeout(r, 0));
      expect(manager._topicsCache['sess-1'].ledBy).toEqual(lead);
      seedTab('t2', { mode: 'chat' });
      expect(await manager._restoreSessionTopic('t2', 'sess-1')).toBe(true);
      expect(state.getTerminal('t2').ledBy).toEqual(lead);
    });

    test('resumeSession puts the resumed tab back in its topic', async () => {
      manager._topicsCache = { 'sess-9': { topic: { ...B, color: 'red' }, at: 1 } };
      jest.spyOn(manager, '_resumeSessionTab').mockImplementation(() => {
        seedTab('r1', { mode: 'chat', claudeSessionId: 'sess-9' });
        return Promise.resolve('r1');
      });
      expect(await manager.resumeSession({ id: 'p1', path: '/tmp/test' }, 'sess-9')).toBe('r1');
      expect(state.getTerminal('r1').topic).toEqual({ ...B, color: 'red' });
    });

    test('the first close creates the store, though the bridge drops the error code', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      const write = jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = null;
      manager._topicsUnreadable = false;
      // What the preload hands the renderer for an absent file: the code is in
      // the message only, never on the error.
      const absent = new Error("ENOENT: no such file or directory, open 'session-topics.json'");
      manager._fsp = { readFile: jest.fn().mockRejectedValue(absent) };
      seedTab('t1', { mode: 'chat', claudeSessionId: 'sess-1', topic: { ...A, color: 'blue' } });
      await manager._rememberSessionTopic(state.getTerminal('t1'));
      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(write.mock.calls[0][1])['sess-1'].topic.id).toBe('a');
      seedTab('t2', { mode: 'chat' });
      expect(await manager._restoreSessionTopic('t2', 'sess-1')).toBe(true);
      expect(state.getTerminal('t2').topic.id).toBe('a');
    });

    test('closing a whole topic at once remembers every conversation in it', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      let inFlight = 0;
      let overlapped = false;
      const write = jest.spyOn(fsAsync, 'atomicWrite').mockImplementation(async () => {
        inFlight++;
        if (inFlight > 1) overlapped = true;
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });
      manager._topicsCache = null;
      manager._topicsUnreadable = false;
      // The first read is still going when every tab of the topic closes.
      const readFile = jest.fn(() => new Promise((r) => setTimeout(() => r('{}'), 5)));
      manager._fsp = { readFile };
      seedTab('t0');
      for (const id of ['t1', 't2', 't3']) {
        seedTab(id, { mode: 'chat', claudeSessionId: `sess-${id}` });
        manager.setTabTopic(id, A);
      }
      manager.closeTopic('a');
      await new Promise((r) => setTimeout(r, 50));
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(overlapped).toBe(false);
      const saved = JSON.parse(write.mock.calls.at(-1)[1]);
      expect(Object.keys(saved).sort()).toEqual(['sess-t1', 'sess-t2', 'sess-t3']);
    });

    test('a note made while the store is being written is written after it', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      let release;
      const write = jest.spyOn(fsAsync, 'atomicWrite')
        .mockImplementationOnce(() => new Promise((r) => { release = r; }))
        .mockResolvedValue();
      manager._topicsCache = {};
      seedTab('t1', { mode: 'chat', claudeSessionId: 'sess-1', topic: { ...A, color: 'blue' } });
      seedTab('t2', { mode: 'chat', claudeSessionId: 'sess-2', topic: { ...A, color: 'blue' } });
      const first = manager._rememberSessionTopic(state.getTerminal('t1'));
      await new Promise((r) => setTimeout(r, 0));
      expect(write).toHaveBeenCalledTimes(1);
      const second = manager._rememberSessionTopic(state.getTerminal('t2'));
      await new Promise((r) => setTimeout(r, 0));
      expect(write).toHaveBeenCalledTimes(1); // waits for the first
      release();
      await Promise.all([first, second]);
      expect(write).toHaveBeenCalledTimes(2);
      expect(Object.keys(JSON.parse(write.mock.calls[1][1])).sort()).toEqual(['sess-1', 'sess-2']);
    });

    test('an unreadable store is never written over', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      const write = jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = null;
      manager._fsp = { readFile: jest.fn().mockResolvedValue('{ not json') };
      seedTab('t1', { mode: 'chat', claudeSessionId: 'sess-1', topic: { ...A, color: 'blue' } });
      await manager._rememberSessionTopic(state.getTerminal('t1'));
      expect(write).not.toHaveBeenCalled();
      expect(await manager._restoreSessionTopic('t1', 'sess-1')).toBe(false);
    });
  });

  describe("the group's chip", () => {
    const label = () => document.querySelector('.tab-group-label');
    const states = () => Array.from(label().querySelectorAll('.topic-chip-state > span')).map(el => el.className + (el.textContent ? `:${el.textContent}` : ''));
    const frame = () => new Promise(r => setTimeout(r, 0));

    test('it counts the sessions, open or not', () => {
      seedTab('t0'); seedTab('t1'); seedTab('t2');
      state.setActiveTerminal('t0');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      expect(label().querySelector('.topic-chip-count').textContent).toBe('2');
      manager.openTopic('a');
      expect(label().querySelector('.topic-chip-count').textContent).toBe('2');
      expect(label().querySelector('.topic-chip-state').hidden).toBe(true); // nothing going on
    });

    test('one mark, what matters most: waiting on the user, else a result to read, else at work', () => {
      seedTab('t1', { mode: 'chat', status: 'working' });
      seedTab('t2', { mode: 'chat', attention: 'result' });
      seedTab('t3', { mode: 'chat', pendingPermission: { tool: 'AskUserQuestion' } });
      seedTab('t4', { mode: 'chat', pendingPermission: { tool: 'ExitPlanMode' } });
      for (const id of ['t1', 't2', 't3', 't4']) manager.setTabTopic(id, A);
      // A tab waiting on a question's own mark, no number: the tooltip has the counts.
      expect(states()).toEqual(['topic-state-waiting']);
      expect(label().title).toContain('Sessions: 4 · Waiting on you: 2 · Working: 1 · Results to read: 1');
      expect(label().getAttribute('aria-label')).toBe('Auth, Sessions: 4 · Waiting on you: 2 · Working: 1 · Results to read: 1');
      manager.setTabTopic('t3', null); manager.setTabTopic('t4', null);
      expect(states()).toEqual(['topic-state-unread']);
      manager.setTabTopic('t2', null);
      expect(states()).toEqual(['topic-state-working']);
    });

    test('a plain terminal counts in its chip, and asks nothing of the user', () => {
      seedTab('t1', { mode: 'chat' });
      seedTab('t2', { isBasic: true, status: 'working' });
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      expect(label().querySelector('.topic-chip-count').textContent).toBe('2');
      expect(states()).toEqual([]);
    });

    test('a session that failed turns the badge red', () => {
      seedTab('t1', { mode: 'chat', attention: 'error' });
      manager.setTabTopic('t1', A);
      expect(states()).toEqual(['topic-state-waiting error']);
    });

    test('it follows the sessions as they change, without redrawing the bar', async () => {
      seedTab('t0'); seedTab('t1', { mode: 'chat' });
      state.setActiveTerminal('t0');
      manager.setTabTopic('t1', A);
      const before = label();
      state.updateTerminal('t1', { pendingPermission: { tool: 'AskUserQuestion' } });
      await frame();
      expect(label()).toBe(before);
      expect(states()).toEqual(['topic-state-waiting']);
      state.updateTerminal('t1', { pendingPermission: null, status: 'working' });
      await frame();
      expect(states()).toEqual(['topic-state-working']);
    });
  });

  describe('dragging a tab', () => {
    test('a drop in the sessions bar reorders its group, never changes its topic', () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      document.getElementById('terminals-tabs').appendChild(tabEl('t1'));
      manager._refreshTopicGroups();
      expect(state.getTerminal('t1').topic.id).toBe('a');
      // Still pulled together behind the topic's first tab.
      expect(bar()).toEqual(['[Auth]', 't2', 't1', 't3']);
    });
  });

  describe('the topic as a whole', () => {
    test('closing the last session of a topic ends it, closing one of two does not', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.closeTerminal('t1');
      expect(manager.listTopics().map(tp => tp.tabIds)).toEqual([['t2']]);
      expect(bar()).toEqual(['[Auth]', 't2']);
      manager.closeTerminal('t2');
      expect(manager.listTopics()).toEqual([]);
      expect(bar()).toEqual([]);
    });

    test('closing a topic asks once, then closes every tab in it and leaves the others', async () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t3', A);

      confirmAnswers.push(false);
      expect(await manager.confirmCloseTopic('a')).toBe(0);
      expect(state.getTerminal('t1')).toBeDefined();

      confirmAnswers.push(true);
      const close = jest.spyOn(manager, 'closeTerminal');
      expect(await manager.confirmCloseTopic('a')).toBe(2);
      // The user's own gesture, so each tab's trace says so (tab_status, tab_wait).
      expect(close.mock.calls.map(([, opts]) => opts.closedBy)).toEqual(['user', 'user']);
      expect(state.getTerminal('t1')).toBeUndefined();
      expect(state.getTerminal('t3')).toBeUndefined();
      expect(state.getTerminal('t2')).toBeDefined();
      expect(manager.listTopics()).toEqual([]);
    });

    test('closing a topic closes its tabs in the background and the active one last', () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTabTopic('t3', A);
      state.setActiveTerminal('t2');
      const close = jest.spyOn(manager, 'closeTerminal');
      manager.closeTopic('a');
      // In the background, a topic's tab in another project cannot pull the view there.
      expect(close.mock.calls).toEqual([['t1', { background: true, closedBy: 'unknown' }], ['t3', { background: true, closedBy: 'unknown' }], ['t2', { closedBy: 'unknown' }]]);
    });

    test('ungrouping ends the topic and keeps every session open', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      expect(manager.ungroupTopic('a')).toBe(2);
      expect(manager.listTopics()).toEqual([]);
      expect(bar()).toEqual(['t1', 't2']);
    });

    test('renaming a topic renames its label and keeps its colour', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      expect(manager.renameTopic('a', '  Login flow ')).toBe(true);
      expect(bar()).toEqual(['[Login flow]', 't1', 't2']);
      expect(chips()[0]).toMatch(/^Login flow/);
      expect(state.getTerminal('t2').topic).toEqual({ id: 'a', name: 'Login flow', color: 'blue' });
      expect(manager.renameTopic('a', '   ')).toBe(false);
      expect(manager.renameTopic('missing', 'x')).toBe(false);
    });

    test('a new topic from a tab is named and coloured by the user, the tab name as default', async () => {
      seedTab('t1', { name: 'Refactor export' });
      topicAnswers.push({ name: 'Export', color: 'purple' });
      await manager._newTopicFromTab('t1');
      expect(topicAnswers.lastOpts.name).toBe('Refactor export');
      expect(state.getTerminal('t1').topic).toMatchObject({ name: 'Export', color: 'purple' });
      expect(state.getTerminal('t1').topic.id).toMatch(/^topic-/);
    });

    test('the colour offered is the first one no open topic uses', async () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3');
      manager.setTabTopic('t1', A); // blue
      manager.setTabTopic('t2', B); // red
      await manager._newTopicFromTab('t3');
      expect(topicAnswers.lastOpts.color).toBe('yellow');
      // The topic a tab holds alone ends as the tab leaves it: its colour is free.
      await manager._newTopicFromTab('t2');
      expect(topicAnswers.lastOpts.color).toBe('red');
    });

    test('cancelling the dialog creates nothing', async () => {
      seedTab('t1', { name: 'Refactor export' });
      topicAnswers.push(null);
      await manager._newTopicFromTab('t1');
      expect(manager.listTopics()).toEqual([]);
      expect(state.getTerminal('t1').name).toBe('Refactor export');
    });

    test('a session created inside a topic is filed in it', async () => {
      // Every creation path ends by returning the new tab's id: stand in for them,
      // and let a call carrying a topic through to the real wrapper.
      const real = manager.createTerminal.bind(manager);
      jest.spyOn(manager, 'createTerminal').mockImplementation((project, options) => {
        if (options.topic) return real(project, options);
        seedTab('new-1', { mode: 'chat' });
        return Promise.resolve('new-1');
      });

      const id = await manager.createTerminal({ id: 'p1', name: 'Test', path: '/tmp/test' }, { topic: A, runClaude: true });

      expect(id).toBe('new-1');
      expect(manager.createTerminal).toHaveBeenLastCalledWith(expect.anything(), { runClaude: true });
      expect(state.getTerminal('new-1').topic).toEqual({ ...A, color: 'blue' });
    });

    test("a new session from the label opens in the topic's project, in the topic", () => {
      seedTab('t1');
      manager.setTabTopic('t1', A);
      const create = jest.spyOn(manager, 'createTerminal').mockResolvedValue('x');
      manager.newSessionInTopic('a');
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), expect.objectContaining({ topic: { ...A, color: 'blue' } }));
    });
  });

  describe('closing the tab on screen keeps the user in its topic', () => {
    /** Auth (t1, t2), Billing (t3, t4), every tab of one project. */
    const seedTwoTopics = () => {
      for (const id of ['t1', 't2', 't3', 't4']) seedTab(id);
      manager.setTabTopic('t1', A); manager.setTabTopic('t2', A);
      manager.setTabTopic('t3', B); manager.setTabTopic('t4', B);
    };

    test('it lands on its topic\'s tab last used, not on the project\'s, in another topic', () => {
      seedTwoTopics();
      manager.setActiveTerminal('t2');
      manager.setActiveTerminal('t3');
      manager.setActiveTerminal('t1');
      manager.setActiveTerminal('t2');
      // The project's tab used last before t2 is t1 here; make it Billing's.
      manager.setActiveTerminal('t4');
      manager.setActiveTerminal('t2');
      manager.closeTerminal('t2');
      expect(state.getActiveTerminal()).toBe('t1');
      expect(chips()).toContain('Auth*');
    });

    test('closed by another session while on screen (tab_close), the same', () => {
      seedTwoTopics();
      manager.setActiveTerminal('t3');
      manager.setActiveTerminal('t2');
      manager.closeTerminal('t2', { background: true, closedBy: 'unknown' });
      expect(state.getActiveTerminal()).toBe('t1');
    });

    test('without the history, the tab beside it in the topic, not the project\'s last', () => {
      seedTwoTopics();
      seedTab('t5'); manager.setTabTopic('t5', A);
      manager.setActiveTerminal('t4');
      manager.setActiveTerminal('t2');
      manager._tabActivationHistory.set('p1', ['t4', 't2']);
      manager.closeTerminal('t2');
      expect(state.getActiveTerminal()).toBe('t5');
    });

    test('the last of its topic: the project\'s tab used last takes over', () => {
      seedTwoTopics();
      manager.setTabTopic('t1', B);
      manager.setActiveTerminal('t4');
      manager.setActiveTerminal('t2');
      manager.closeTerminal('t2');
      expect(state.getActiveTerminal()).toBe('t4');
    });

    test('a tab closed in the background changes nothing on screen', () => {
      seedTwoTopics();
      manager.setActiveTerminal('t2');
      manager.setActiveTerminal('t3');
      manager.closeTerminal('t2', { background: true });
      expect(state.getActiveTerminal()).toBe('t3');
    });
  });

  describe("a topic's row starts with what needs the user", () => {
    const frame = () => new Promise(r => setTimeout(r, 0));
    const ask = { pendingPermission: { tool: 'AskUserQuestion' } };
    /** A topic of four chat sessions. */
    const seedTopic = () => {
      for (const id of ['t1', 't2', 't3', 't4']) { seedTab(id, { mode: 'chat' }); manager.setTabTopic(id, A); }
    };

    test('a session that starts waiting goes to the front of its row', async () => {
      seedTopic();
      expect(bar()).toEqual(['[Auth]', 't1', 't2', 't3', 't4']);
      state.updateTerminal('t4', ask);
      await frame();
      expect(bar()).toEqual(['[Auth]', 't4', 't1', 't2', 't3']);
    });

    test('waiting sessions keep their order; one answered falls behind those still waiting', async () => {
      seedTopic();
      state.updateTerminal('t3', ask);
      state.updateTerminal('t4', { pendingPermission: { tool: 'ExitPlanMode' } });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't3', 't4', 't1', 't2']);
      state.updateTerminal('t3', { pendingPermission: null, status: 'working' });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't4', 't3', 't1', 't2']);
    });

    test('a session that failed goes to the front too', async () => {
      seedTab('t1', { mode: 'chat' }); seedTab('t2', { mode: 'chat' }); seedTab('t3', { mode: 'chat' });
      for (const id of ['t1', 't2', 't3']) manager.setTabTopic(id, A);
      state.updateTerminal('t3', { attention: 'error' });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't3', 't1', 't2']);
    });

    test('a result nobody has read comes next, behind the waiting sessions; read, it falls back', async () => {
      seedTopic();
      state.updateTerminal('t4', { attention: 'result' });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't4', 't1', 't2', 't3']);
      state.updateTerminal('t3', ask);
      await frame();
      expect(bar()).toEqual(['[Auth]', 't3', 't4', 't1', 't2']);
      state.updateTerminal('t2', { attention: 'result' });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't3', 't4', 't2', 't1']); // both unread: their order holds
      state.updateTerminal('t4', { attention: null });
      await frame();
      expect(bar()).toEqual(['[Auth]', 't3', 't2', 't4', 't1']);
    });

    test('a plain terminal and the sessions outside any topic do not move', async () => {
      seedTab('t0', { mode: 'chat' }); seedTab('t9', { mode: 'chat' });
      seedTopic();
      seedTab('t5', { isBasic: true });
      manager.setTabTopic('t5', A);
      expect(bar()).toEqual(['t0', 't9', '[Auth]', 't1', 't2', 't3', 't4', 't5']);
      state.updateTerminal('t5', { attention: 'input' });
      state.updateTerminal('t9', ask);
      await frame();
      expect(bar()).toEqual(['t0', 't9', '[Auth]', 't1', 't2', 't3', 't4', 't5']);
      expect(manager._sortTopicRows()).toBe(false);
    });

    test('not while a tab is dragged: the drag ends, then the waiting session moves', async () => {
      seedTopic();
      manager._draggedTab = tabEl('t2');
      state.updateTerminal('t4', ask);
      await frame();
      expect(bar()).toEqual(['[Auth]', 't1', 't2', 't3', 't4']);
      manager._draggedTab = null;
      expect(manager._sortTopicRows()).toBe(true);
      expect(bar()).toEqual(['[Auth]', 't4', 't1', 't2', 't3']);
      expect(manager._sortTopicRows()).toBe(false); // nothing left to move
    });

    describe('on screen, a session only ever goes up', () => {
      /** Auth (t1 its pilot, t2 to t4) on screen, Billing (t5) beside it. */
      const seedShown = () => {
        seedTopic();
        manager.setTopicPilot('t1');
        seedTab('t5', { mode: 'chat' }); manager.setTabTopic('t5', B);
        manager.setActiveTerminal('t1');
      };

      test('read or answered, it keeps its place; the row settles once the user is on another topic', async () => {
        seedShown();
        state.updateTerminal('t3', { attention: 'result' });
        state.updateTerminal('t4', { attention: 'result' });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't3', 't4', 't2', '[Billing]', 't5']);
        // The user opens t3 to read it: it stays put, t4 does not jump ahead.
        manager.setActiveTerminal('t3');
        state.updateTerminal('t3', { attention: null });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't3', 't4', 't2', '[Billing]', 't5']);
        // Going up still happens at once.
        state.updateTerminal('t2', ask);
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't2', 't3', 't4', '[Billing]', 't5']);
        // Answered, it stays where it is too.
        manager.setActiveTerminal('t2');
        state.updateTerminal('t2', { pendingPermission: null, status: 'working' });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't2', 't3', 't4', '[Billing]', 't5']);
        expect(manager._sortTopicRows()).toBe(false);
        // On Billing, out of sight, Auth's row sorts: t4 is still unread.
        manager.setActiveTerminal('t5');
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't4', 't2', 't3', '[Billing]', 't5']);
        // Back on Auth, it is found sorted and stays so.
        manager.setActiveTerminal('t1');
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't4', 't2', 't3', '[Billing]', 't5']);
      });

      test('the topic hidden behind another sorts as soon as a session is read', async () => {
        seedShown();
        manager.setActiveTerminal('t5');
        state.updateTerminal('t3', { attention: 'result' });
        state.updateTerminal('t4', { attention: 'result' });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't3', 't4', 't2', '[Billing]', 't5']);
        state.updateTerminal('t3', { attention: null });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't4', 't3', 't2', '[Billing]', 't5']);
      });

      test('a pinned tab outside any topic keeps the open row on screen, so it holds', async () => {
        seedShown();
        seedTab('t0', { mode: 'chat' });
        manager.setTabPinned('t0', true);
        state.updateTerminal('t3', { attention: 'result' });
        state.updateTerminal('t4', { attention: 'result' });
        await frame();
        manager.setActiveTerminal('t0');
        expect(chips()).toEqual(['Auth*', 'Billing']);
        state.updateTerminal('t3', { attention: null });
        await frame();
        expect(bar()).toEqual(['t0', '[Auth]', 't1', 't3', 't4', 't2', '[Billing]', 't5']);
      });

      test('a tab the user drags after reading it stays where they drop it', async () => {
        seedShown();
        manager._setupTabDragDrop(tabEl('t3'));
        state.updateTerminal('t3', ask);
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't3', 't2', 't4', '[Billing]', 't5']);
        state.updateTerminal('t3', { pendingPermission: null, status: 'working' });
        await frame();
        expect(bar()).toEqual(['[Auth]', 't1', 't3', 't2', 't4', '[Billing]', 't5']);
        // Dropped after t4, the way the drop handler leaves the DOM.
        const start = new Event('dragstart');
        start.dataTransfer = { setData() {}, effectAllowed: '' };
        tabEl('t3').dispatchEvent(start);
        tabEl('t4').after(tabEl('t3'));
        tabEl('t3').dispatchEvent(new Event('dragend'));
        expect(bar()).toEqual(['[Auth]', 't1', 't2', 't4', 't3', '[Billing]', 't5']);
      });
    });
  });

  describe('a session pinned in a topic', () => {
    const frame = () => new Promise(r => setTimeout(r, 0));
    const ask = { pendingPermission: { tool: 'AskUserQuestion' } };
    /** Auth: t1 to t4; Billing: t5; t0 in no topic. */
    const seed = () => {
      seedTab('t0', { mode: 'chat' });
      for (const id of ['t1', 't2', 't3', 't4']) { seedTab(id, { mode: 'chat' }); manager.setTabTopic(id, A); }
      seedTab('t5', { mode: 'chat' }); manager.setTabTopic('t5', B);
    };

    test('leads its row, ahead of the others, even those waiting on the user', async () => {
      seed();
      manager.setTabPinned('t3', true);
      expect(bar()).toEqual(['t0', '[Auth]', 't3', 't1', 't2', 't4', '[Billing]', 't5']);
      state.updateTerminal('t4', ask);
      await frame();
      expect(bar()).toEqual(['t0', '[Auth]', 't3', 't4', 't1', 't2', '[Billing]', 't5']);
    });

    test('shows with its topic only, and counts in its chip', () => {
      seed();
      manager.setTabPinned('t3', true);
      manager.setActiveTerminal('t5');
      expect(chips()).toEqual(['Auth', 'Billing*', 'No topic']);
      expect(shownIds()).toEqual(['t5']);
      manager.setActiveTerminal('t0');
      expect(shownIds()).toEqual(['t0']);
      // Reaching it opens its topic.
      manager.setActiveTerminal('t3');
      expect(chips()).toEqual(['Auth*', 'Billing', 'No topic']);
      expect(shownIds()).toEqual(['t3', 't1', 't2', 't4']);
      const count = document.querySelector('#topic-bar .tab-group-label[data-topic-id="a"] .topic-chip-count');
      expect(count.textContent).toBe('4');
    });

    test('unpinned, it falls back among the others', () => {
      seed();
      manager.setTabPinned('t4', true);
      expect(bar()).toEqual(['t0', '[Auth]', 't4', 't1', 't2', 't3', '[Billing]', 't5']);
      manager.setTabPinned('t4', false);
      expect(bar()).toEqual(['t0', '[Auth]', 't4', 't1', 't2', 't3', '[Billing]', 't5']);
      expect(tabEl('t4').classList.contains('pinned-tab')).toBe(false);
    });

    test('out of its topic it joins the pinned zone; from that zone it joins a topic, at the head of its row', () => {
      seed();
      manager.setTabPinned('t3', true);
      manager.setTabTopic('t3', null);
      expect(bar()).toEqual(['t3', 't0', '[Auth]', 't1', 't2', 't4', '[Billing]', 't5']);
      seedTab('t6', { mode: 'chat' }); manager.setTabTopic('t6', B);
      manager.setTabTopic('t3', B);
      expect(bar()).toEqual(['t0', '[Auth]', 't1', 't2', 't4', '[Billing]', 't3', 't5', 't6']);
      expect(tabEl('t3').classList.contains('pinned-tab')).toBe(true);
      expect(chips()[0]).toMatch(/^Auth/); // Billing was not pulled to the start
    });
  });

  describe('the pilot', () => {
    test('a topic made from a chat tab, its pilot box left unticked, only groups: no role, no rename, and it closes', async () => {
      seedTab('t1', { name: 'Checkout plan', claudeSessionId: 'sess-1' });
      topicAnswers.push({ name: 'Checkout', color: 'green', pilot: false });
      const topic = await manager._newTopicFromTab('t1');
      // The dialog offered the choice, since a chat tab could pilot.
      expect(topicAnswers.lastOpts.canPilot).toBe(true);
      expect(topic).toMatchObject({ name: 'Checkout' });
      // Not even an empty role or lock on the tab: it is the tab it was.
      const td = state.getTerminal('t1');
      expect(td).not.toHaveProperty('topicRole');
      expect(td).not.toHaveProperty('pilotNameLock');
      expect(td).toMatchObject({ name: 'Checkout plan' });
      expect(td.nameCustom).toBeFalsy();
      expect(tabEl('t1').classList.contains('topic-pilot')).toBe(false);
      expect(tabEl('t1').hasAttribute('aria-description')).toBe(false);
      expect(tabEl('t1').querySelector('.tab-name').textContent).toBe('Checkout plan'); // never renamed
      // The AI naming of its next turn still names it.
      await manager.updateTerminalTabName('t1', 'Plan the checkout rework');
      expect(state.getTerminal('t1').name).toBe('Plan the checkout rework');

      // Another Claude session in the topic does not hold it open.
      seedTab('t2'); manager.setTabTopic('t2', topic);
      expect(manager.pilotOf(topic.id)).toBeNull();
      expect(manager.closeTerminal('t1', { closedBy: 'user' })).toBe(true);
      expect(state.getTerminal('t1')).toBeUndefined();
      expect(toasts).toEqual([]);
    });

    test('a dialog answer without the choice (cancelled box, older caller) makes no pilot either', async () => {
      seedTab('t1', { name: 'Checkout plan' });
      topicAnswers.push({ name: 'Checkout', color: 'green' });
      await manager._newTopicFromTab('t1');
      expect(state.getTerminal('t1')).not.toHaveProperty('topicRole');
    });

    test('ticked, the chat tab a topic is made from pilots it', async () => {
      seedTab('t1', { name: 'Checkout plan' });
      topicAnswers.push({ name: 'Checkout', color: 'green', pilot: true });
      const topic = await manager._newTopicFromTab('t1');
      expect(topic).toMatchObject({ name: 'Checkout' });
      expect(state.getTerminal('t1').topicRole).toBe('pilot');
      expect(tabEl('t1').classList.contains('topic-pilot')).toBe(true);
      // Bold and set apart in the bar (terminal.css), said to assistive tech.
      expect(tabEl('t1').getAttribute('aria-description')).toContain('Pilot session');
    });

    test("ticked, the session a topic is made from takes the topic's name, for good", async () => {
      seedTab('t1', { name: 'Checkout plan', nameCustom: true }); // even a name the user chose
      topicAnswers.push({ name: '  Checkout   v2 ', color: 'green', pilot: true });
      await manager._newTopicFromTab('t1');
      // The topic's name as stored, trimmed like the chip's.
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Checkout v2', nameCustom: true });
      expect(tabEl('t1').querySelector('.tab-name').textContent).toBe('Checkout v2');
      // A custom name: the AI naming of its next turn leaves it alone.
      await manager.updateTerminalTabName('t1', 'Plan the checkout rework');
      expect(state.getTerminal('t1').name).toBe('Checkout v2');
    });

    test("a session made the pilot of a topic takes its name; the former pilot keeps the name it has, given back to the AI naming", () => {
      seedTab('t1', { name: 'Auth plan' }); seedTab('t2', { name: 'Login form', nameCustom: true });
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTopicPilot('t1');
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: true, pilotNameLock: true });
      manager.setTopicPilot('t2');
      // t2's name was the user's: its lock is not piloting's.
      expect(state.getTerminal('t2')).toMatchObject({ name: 'Auth', nameCustom: true });
      expect(state.getTerminal('t2').pilotNameLock).toBeFalsy();
      // t1 stopped piloting: same name, no longer locked by it.
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: false, topicRole: null });
    });

    test('a pilot restored with its tab comes back under the name it was saved with, with its reports', () => {
      seedTab('t1', { name: 'Auth plan' });
      manager.setTabTopic('t1', A, { restore: true });
      const reports = [{ id: 'r1', at: 1, kind: 'report', title: 'Dates off', details: 'x', held: true, from: { tabId: 'tab-9', name: 'Import' } }];
      manager.restorePilot('t1', { topic: A, topicRole: 'pilot', pilotReports: reports });
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth plan', topicRole: 'pilot', pilotReports: reports });
      expect(sessions.saveTerminalSessions).not.toHaveBeenCalled();
      // A tab saved with no role gets none.
      seedTab('t2');
      manager.setTabTopic('t2', A, { restore: true });
      manager.restorePilot('t2', { topic: A });
      expect(state.getTerminal('t2').topicRole).toBeUndefined();
      expect(state.getTerminal('t2').ticketRef).toBeUndefined();
    });

    test('a session opened for a ticket comes back working on it, with its tracker connection', () => {
      seedTab('t2', { name: 'DEMO-12 Coupon field' });
      manager.setTabTopic('t2', A, { restore: true });
      manager.restorePilot('t2', { topic: A, ticketRef: 'fake:DEMO-12', ticketConnectionId: 'c1' });
      expect(state.getTerminal('t2')).toMatchObject({ ticketRef: 'fake:DEMO-12', ticketConnectionId: 'c1' });
      expect(state.getTerminal('t2').topicRole).toBeUndefined();
    });

    test('a session another session of its topic opened comes back led by it, found by its conversation', () => {
      // Saved before the restart, when the lead's tab had another id.
      const lead = { tabId: 'tab-before', sessionId: 'sess-design', name: 'Design pass' };
      seedTab('t0', { name: 'Auth' });
      manager.setTabTopic('t0', A, { restore: true });
      manager.restorePilot('t0', { topic: A, topicRole: 'pilot' });
      seedTab('t1', { name: 'Design pass', claudeSessionId: 'sess-design' });
      manager.setTabTopic('t1', A, { restore: true });
      manager.restorePilot('t1', { topic: A });
      seedTab('t2', { name: 'Mockups' });
      manager.setTabTopic('t2', A, { restore: true });
      manager.restorePilot('t2', { topic: A, ledBy: lead });
      expect(state.getTerminal('t2').ledBy).toEqual(lead);
      expect(topics.leadOf(state.terminalsState.get().terminals, 't2')).toBe('t1');
      // Outside a topic, or as its pilot, a tab is led by nobody.
      seedTab('t3');
      manager.restorePilot('t3', { ledBy: lead });
      expect(state.getTerminal('t3').ledBy).toBeUndefined();
    });

    test("renaming the topic renames its pilot, unless the user has named it otherwise since", () => {
      seedTab('t1'); seedTab('t2', { name: 'Login form' });
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTopicPilot('t1');
      manager.renameTopic('a', '  Auth   v2 ');
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth v2', nameCustom: true });
      expect(tabEl('t1').querySelector('.tab-name').textContent).toBe('Auth v2');
      expect(state.getTerminal('t2').name).toBe('Login form'); // only the pilot

      manager.updateTerminalTabName('t1', 'Auth planning', { custom: true }); // renamed by hand
      manager.renameTopic('a', 'Auth v3');
      expect(state.getTerminal('t1').name).toBe('Auth planning');
    });

    test('it leads its row, ahead of a pinned tab and of the sessions waiting on the user, and a topic has one', async () => {
      seedTab('t1'); seedTab('t2'); seedTab('t3'); seedTab('t4');
      for (const id of ['t1', 't2', 't3', 't4']) manager.setTabTopic(id, A);
      manager.setTabPinned('t4', true);
      state.updateTerminal('t2', { pendingPermission: { tool: 'AskUserQuestion' } });
      expect(manager.setTopicPilot('t3')).toBe(true);
      await new Promise((r) => requestAnimationFrame(r));
      expect(bar()).toEqual(['[Auth]', 't3', 't4', 't2', 't1']);
      expect(manager.pilotOf('a')).toBe('t3');

      manager.setTopicPilot('t1');
      expect(state.getTerminal('t3').topicRole).toBeNull();
      expect(tabEl('t3').hasAttribute('aria-description')).toBe(false);
      expect(bar()[1]).toBe('t1');
      expect(sessions.saveTerminalSessions).toHaveBeenCalled();
    });

    test('a role is in a topic: leaving it, or moving, drops it; a rename keeps it', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', B);
      manager.setTopicPilot('t1');
      manager.renameTopic('a', 'Auth v2');
      expect(state.getTerminal('t1').topicRole).toBe('pilot');
      manager.setTabTopic('t1', B);
      expect(state.getTerminal('t1').topicRole).toBeNull();
      manager.setTopicPilot('t1');
      manager.setTabTopic('t1', null);
      expect(state.getTerminal('t1').topicRole).toBeNull();
      expect(manager.setTopicPilot('t1')).toBe(false); // no topic, no pilot
    });

    test('a chip opens its topic on the session last used in it, its pilot the first time', () => {
      seedTab('t0'); seedTab('t1'); seedTab('t2'); seedTab('t3'); seedTab('t4');
      manager.setTabTopic('t1', A); manager.setTabTopic('t2', A); manager.setTopicPilot('t2');
      manager.setTabTopic('t3', B); manager.setTabTopic('t4', B);
      const label = (id) => document.querySelector(`#topic-bar .tab-group-label[data-topic-id="${id}"]`);
      manager.setActiveTerminal('t0');
      label('b').click();
      expect(state.getActiveTerminal()).toBe('t3'); // no pilot: its first session
      manager.setActiveTerminal('t4');
      label('a').click();
      expect(state.getActiveTerminal()).toBe('t2'); // the pilot
    });

    test('closing the tab on screen lands on its pilot before the tab beside it', () => {
      for (const id of ['t1', 't2', 't3']) { seedTab(id); manager.setTabTopic(id, A); }
      manager.setTopicPilot('t1');
      state.setActiveTerminal('t3');
      manager.closeTerminal('t3', { closedBy: 'user' });
      expect(state.getActiveTerminal()).toBe('t1');
    });

    test('a pilot holding reports blinks like a tab waiting on a question; a held one asks nothing', async () => {
      seedTab('t1');
      manager.setTabTopic('t1', A);
      manager.setTopicPilot('t1');
      state.updateTerminal('t1', { pilotReports: [{ id: 'r1', at: 1, held: true }] });
      await new Promise((r) => requestAnimationFrame(r));
      expect(tabEl('t1').classList.contains('has-reports')).toBe(false);
      state.updateTerminal('t1', { pilotReports: [{ id: 'r1', at: 1, held: true }, { id: 'r2', at: 2 }] });
      await new Promise((r) => requestAnimationFrame(r));
      expect(tabEl('t1').classList.contains('has-reports')).toBe(true);
    });

    test('a conversation remembers it piloted its topic, and is the pilot again on resume when the topic has none', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = {};
      seedTab('t1', { claudeSessionId: 'sess-1' });
      manager.setTabTopic('t1', A);
      manager.setTopicPilot('t1');
      seedTab('t9', { claudeSessionId: 'sess-9' });
      manager.setTabTopic('t9', A);
      manager.closeTerminal('t9');
      manager.closeTerminal('t1');
      await new Promise((r) => setTimeout(r, 0));
      expect(manager._topicsCache['sess-1']).toMatchObject({ topic: { ...A, color: 'blue' }, role: 'pilot' });
      // A session that did not pilot carries no role at all.
      expect(manager._topicsCache['sess-9']).not.toHaveProperty('role');

      manager._topicsCache['sess-2'] = { topic: { ...B, color: 'red' }, role: 'pilot', at: 2 };
      seedTab('t0');
      manager.setTabTopic('t0', { ...A, color: 'yellow' });
      manager.setTopicPilot('t0');
      seedTab('t2'); seedTab('t3');
      expect(await manager._restoreSessionTopic('t2', 'sess-1')).toBe(true);
      expect(state.getTerminal('t2').topicRole).toBeFalsy(); // the topic has its pilot
      expect(await manager._restoreSessionTopic('t3', 'sess-2')).toBe(true);
      expect(state.getTerminal('t3').topicRole).toBe('pilot');
    });

    test('a session that never piloted never pilots on resume, even in a topic without a pilot', async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = { 'sess-3': { topic: { ...A, color: 'blue' }, at: 1 } };
      seedTab('t1');
      expect(await manager._restoreSessionTopic('t1', 'sess-3')).toBe(true);
      expect(state.getTerminal('t1').topic).toMatchObject({ id: 'a' });
      expect(state.getTerminal('t1')).not.toHaveProperty('topicRole');
    });

    test("a resumed pilot's name lock is still piloting's: Stop piloting gives the name back", async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._topicsCache = {};
      seedTab('t1', { claudeSessionId: 'sess-1' });
      manager.setTabTopic('t1', A);
      manager.setTopicPilot('t1');
      seedTab('t2'); manager.setTabTopic('t2', B); // keeps nothing open in A
      manager.closeTerminal('t1');
      await new Promise((r) => setTimeout(r, 0));
      expect(manager._topicsCache['sess-1']).toMatchObject({ role: 'pilot', nameLock: true });

      // Resumed under the name it had, locked (session-names.json kept it custom).
      seedTab('t3', { claudeSessionId: 'sess-1', name: 'Auth', nameCustom: true });
      await manager._restoreSessionTopic('t3', 'sess-1');
      expect(state.getTerminal('t3')).toMatchObject({ topicRole: 'pilot', pilotNameLock: true });
      manager.stopPiloting('t3');
      expect(state.getTerminal('t3')).toMatchObject({ name: 'Auth', nameCustom: false });
    });
  });

  describe('a session another session of its topic leads (topics.js leadOf)', () => {
    /** Auth: t1 its pilot, t2 a session of the topic, t3 the session t2 opened there. */
    function led() {
      seedTab('t1', { name: 'Auth plan', topic: A, topicRole: 'pilot' });
      seedTab('t2', { name: 'Login form', topic: A, tabId: 'tab-2', claudeSessionId: 'sess-2' });
      seedTab('t3', { name: 'Form tests', topic: A, ledBy: { tabId: 'tab-2', sessionId: 'sess-2', name: 'Login form' } });
      manager._refreshTopicGroups();
    }
    const mark = (id) => tabEl(id).querySelector('.tab-led-mark');

    test('says so on its tab: an arrow before its name, its lead in the tooltip and to assistive tech', () => {
      led();
      expect(tabEl('t3').classList.contains('topic-led')).toBe(true);
      expect(mark('t3').nextElementSibling).toBe(tabEl('t3').querySelector('.tab-name'));
      expect(mark('t3').title).toMatch(/^Led by Login form/);
      expect(tabEl('t3').getAttribute('aria-description')).toBe(mark('t3').title);
      // The topic's pilot leads the rest: unmarked.
      expect(mark('t2')).toBeNull();
      expect(mark('t1')).toBeNull();
      expect(tabEl('t1').getAttribute('aria-description')).toContain('Pilot session');
    });

    test('drawn once, whatever redraws the bar, and named as its lead is now', () => {
      led();
      state.updateTerminal('t2', { name: 'Login v2' });
      manager._refreshTopicGroups();
      expect(tabEl('t3').querySelectorAll('.tab-led-mark')).toHaveLength(1);
      expect(mark('t3').title).toMatch(/^Led by Login v2/);
    });

    test('unmarked once its lead leaves the topic, or the topic loses its pilot', () => {
      led();
      manager.setTabTopic('t2', B);
      expect(mark('t3')).toBeNull();
      expect(tabEl('t3').classList.contains('topic-led')).toBe(false);
      expect(tabEl('t3').hasAttribute('aria-description')).toBe(false);

      manager.setTabTopic('t2', A);
      expect(mark('t3')).not.toBeNull();
      manager.stopPiloting('t1');
      expect(mark('t3')).toBeNull();
    });

    test('marked again as it comes back after a restart, its lead found by its conversation', () => {
      seedTab('t1', { name: 'Auth plan', topic: A, topicRole: 'pilot' });
      seedTab('t2', { name: 'Login form', topic: A, tabId: 'tab-2-new', claudeSessionId: 'sess-2' });
      seedTab('t3', { name: 'Form tests', topic: A });
      manager._refreshTopicGroups();
      expect(mark('t3')).toBeNull();
      manager.restorePilot('t3', { topic: A, ledBy: { tabId: 'tab-2', sessionId: 'sess-2', name: 'Login form' } });
      expect(mark('t3').title).toMatch(/^Led by Login form/);
    });

    test('renaming its lead renames it in the mark, with nothing else redrawing the bar', async () => {
      led();
      const redraw = jest.spyOn(manager, '_refreshTopicGroups');
      await manager.updateTerminalTabName('t2', 'Login v2', { custom: true });
      expect(redraw).not.toHaveBeenCalled();
      expect(mark('t3').title).toMatch(/^Led by Login v2/);
      expect(tabEl('t3').getAttribute('aria-description')).toBe(mark('t3').title);
    });

    test('unmarked as its lead closes', () => {
      led();
      manager.closeTerminal('t2');
      expect(mark('t3')).toBeNull();
      expect(tabEl('t3').classList.contains('topic-led')).toBe(false);
    });

    test("says so once the topic's pilot took the end of its work over, and again once its lead took it back", () => {
      led();
      state.updateTerminal('t3', { ledBy: { tabId: 'tab-2', sessionId: 'sess-2', name: 'Login form', yielded: true } });
      manager.refreshLedMarks();
      expect(mark('t3').title).toMatch(/^Opened by Login form\. The topic's pilot gave it work since/);
      expect(tabEl('t3').getAttribute('aria-description')).toBe(mark('t3').title);
      state.updateTerminal('t3', { ledBy: { tabId: 'tab-2', sessionId: 'sess-2', name: 'Login form' } });
      manager.refreshLedMarks();
      expect(mark('t3').title).toMatch(/^Led by Login form/);
    });

    test('marked as a resumed conversation comes back under its lead', async () => {
      seedTab('t1', { name: 'Auth plan', topic: A, topicRole: 'pilot' });
      seedTab('t2', { name: 'Login form', topic: A, tabId: 'tab-2', claudeSessionId: 'sess-2' });
      manager._topicsCache = { 'sess-9': { topic: A, ledBy: { tabId: 'tab-2', sessionId: 'sess-2', name: 'Login form' }, at: 1 } };
      seedTab('t3', { mode: 'chat', name: 'Form tests' });
      expect(await manager._restoreSessionTopic('t3', 'sess-9')).toBe(true);
      expect(mark('t3').title).toMatch(/^Led by Login form/);
    });

    test('moved to another topic, it is led by nobody, there or back in its first topic', () => {
      led();
      manager.setTabTopic('t3', B);
      expect(state.getTerminal('t3').ledBy).toBeNull();
      manager.setTabTopic('t3', A);
      expect(topics.leadOf(state.terminalsState.get().terminals, 't3')).toBeNull();
      expect(mark('t3')).toBeNull();
    });
  });

  describe('stop piloting', () => {
    /** Auth: t1 its pilot, a chat named by the AI; t2 a session of the topic. */
    const seedPilot = (pilot = {}) => {
      seedTab('t1', { name: 'Auth plan', claudeSessionId: 'sess-1', ...pilot });
      seedTab('t2', { tabId: 'tab-2' });
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTopicPilot('t1');
    };
    /** What main is told a tab owes (services/PilotReports.js tellMain). */
    const spyPilotOwes = () => {
      const pilotOwes = jest.fn(async () => {});
      const base = window.electron_api;
      window.electron_api = new Proxy({}, { get: (_t, ns) => (ns === 'chat' ? { pilotOwes } : base[ns]) });
      return pilotOwes;
    };

    test('the tab becomes a session like the others: no role, not bold, its toggle back, and it closes', async () => {
      seedPilot();
      expect(manager.stopPiloting('t1')).toBe(true);
      expect(state.getTerminal('t1').topicRole).toBeNull();
      expect(manager.pilotOf('a')).toBeNull();
      // The mark that hides its mode toggle and sets it apart (terminal.css) is gone.
      expect(tabEl('t1').classList.contains('topic-pilot')).toBe(false);
      expect(tabEl('t1').hasAttribute('aria-description')).toBe(false);
      expect(sessions.saveTerminalSessions).toHaveBeenCalled();
      // It switches to the terminal again.
      const doSwitch = jest.spyOn(manager, '_switchTerminalMode').mockResolvedValue();
      await manager.switchTerminalMode('t1');
      expect(doSwitch).toHaveBeenCalled();
      // And closes while the topic's other session is open.
      expect(manager.closeTerminal('t1', { closedBy: 'user' })).toBe(true);
      expect(state.getTerminal('t1')).toBeUndefined();
      expect(toasts).toEqual([]);
      // Only a pilot stops piloting.
      expect(manager.stopPiloting('t2')).toBe(false);
    });

    test("the name piloting locked goes back to the AI naming; the sessions list is told it is an auto name", async () => {
      const fsAsync = require('../../src/renderer/utils/fs-async');
      jest.spyOn(fsAsync, 'atomicWrite').mockResolvedValue();
      manager._namesCache = {};
      seedPilot();
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: true, pilotNameLock: true });
      manager.stopPiloting('t1');
      await new Promise((r) => setTimeout(r, 0));
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: false, pilotNameLock: null });
      expect(manager._namesCache['sess-1']).toEqual({ name: 'Auth', custom: false });
      await manager.updateTerminalTabName('t1', 'Plan the auth rework');
      expect(state.getTerminal('t1').name).toBe('Plan the auth rework');
    });

    test("a name the user chose stays theirs: before it piloted, or since", async () => {
      seedPilot({ nameCustom: true }); // named by hand before
      manager.stopPiloting('t1');
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: true });

      seedTab('t5', { claudeSessionId: 'sess-5' });
      manager.setTabTopic('t5', B);
      manager.setTopicPilot('t5');
      await manager.updateTerminalTabName('t5', 'Billing, by hand', { custom: true }); // renamed since
      manager.stopPiloting('t5');
      expect(state.getTerminal('t5')).toMatchObject({ name: 'Billing, by hand', nameCustom: true });
    });

    test('its reports stay on its cards; a held one waits for a click instead of starting a turn', () => {
      seedPilot();
      const open = { id: 'r1', at: 1, kind: 'report', title: 'Dates off', details: 'x', from: { tabId: 'tab-2', name: 'Import' } };
      const held = { id: 'r2', at: 2, kind: 'done', title: 'Landed', details: 'y', held: true, from: { tabId: 'tab-2', name: 'Import' } };
      state.updateTerminal('t1', { pilotReports: [open, held] });
      manager.stopPiloting('t1');
      expect(state.getTerminal('t1').pilotReports).toEqual([open, { ...held, held: false }]);
    });

    test('restored with the lock piloting put, it still gives the name back', () => {
      seedTab('t1', { name: 'Auth', nameCustom: true });
      manager.setTabTopic('t1', A, { restore: true });
      manager.restorePilot('t1', { topic: A, topicRole: 'pilot', pilotNameLock: true });
      expect(state.getTerminal('t1')).toMatchObject({ topicRole: 'pilot', pilotNameLock: true });
      manager.stopPiloting('t1');
      expect(state.getTerminal('t1')).toMatchObject({ name: 'Auth', nameCustom: false });
      // Saved without the lock, a restored pilot keeps the name the user gave it.
      seedTab('t2', { name: 'Auth', nameCustom: true });
      manager.setTabTopic('t2', A, { restore: true });
      manager.restorePilot('t2', { topic: A, topicRole: 'pilot' });
      manager.stopPiloting('t2');
      expect(state.getTerminal('t2').nameCustom).toBe(true);
    });

    test('leaving its topic stops it piloting the same way', () => {
      seedPilot();
      manager.setTabTopic('t1', B);
      expect(state.getTerminal('t1')).toMatchObject({ topicRole: null, nameCustom: false, topic: { id: 'b' } });
    });

    test('its sessions owe it nothing any more, here and in main: a pilot made later did not give them that work', () => {
      seedPilot();
      const pilotOwes = spyPilotOwes();
      state.updateTerminal('t2', { owesPilotSince: 1 });
      manager.stopPiloting('t1');
      expect(state.getTerminal('t2').owesPilotSince).toBeNull();
      expect(pilotOwes).toHaveBeenCalledWith({ tabId: 'tab-2', owes: false });
    });

    test('a session moved to another topic owes the pilot it left nothing; one joining its first topic keeps what its brief brought', () => {
      seedPilot();
      const pilotOwes = spyPilotOwes();
      state.updateTerminal('t2', { owesPilotSince: 1 });
      manager.setTabTopic('t2', B);
      expect(state.getTerminal('t2').owesPilotSince).toBeNull();
      expect(pilotOwes).toHaveBeenCalledWith({ tabId: 'tab-2', owes: false });
      // A tab opened with its pilot's brief is filed in the topic after the brief went.
      seedTab('t6', { tabId: 'tab-6', owesPilotSince: 2 });
      manager.setTabTopic('t6', A);
      expect(state.getTerminal('t6').owesPilotSince).toBe(2);
    });
  });

  describe('a pilot stays open while the sessions it runs are', () => {
    /** Auth: t1 its pilot, a chat; t2 a session it runs; t3 the topic's dev server. */
    const seedPiloted = () => {
      seedTab('t1', { name: 'Auth plan', tabId: 'tab-1' });
      seedTab('t2', { tabId: 'tab-2' });
      seedTab('t3', { isBasic: true });
      for (const id of ['t1', 't2', 't3']) manager.setTabTopic(id, A);
      manager.setTopicPilot('t1');
    };

    test('the user is told why, and offered to close the whole topic, which closes the pilot last', async () => {
      seedPiloted();
      expect(manager.closeTerminal('t1', { closedBy: 'user' })).toBe(false);
      expect(state.getTerminal('t1')).toBeDefined();
      expect(toasts).toEqual([expect.objectContaining({
        type: 'warning',
        title: '“Auth” stays open', // the pilot goes by its topic's name
        message: expect.stringContaining('Still open: 1.'),
        action: 'Close topic',
      })]);

      confirmAnswers.push(true);
      await toasts[0].onAction();
      expect(manager.listTopics()).toEqual([]);
      expect(state.getTerminal('t1')).toBeUndefined();
    });

    test('an agent is refused too, without a toast; tab_close says why', () => {
      seedPiloted();
      expect(manager.closeTerminal('t1', { background: true, closedBy: 'mcp-terminal' })).toBe(false);
      expect(manager.closeTabByTabId('tab-1', { background: true, closedBy: 'mcp' }))
        .toEqual({ ok: false, error: expect.stringContaining("its topic's pilot and 1 session(s) it runs are still open") });
      expect(state.getTerminal('t1')).toBeDefined();
      expect(toasts).toEqual([]);
      // A session it runs closes as before.
      expect(manager.closeTabByTabId('tab-2', { background: true, closedBy: 'mcp' })).toEqual({ ok: true, tabId: 'tab-2' });
    });

    test('once they are closed it closes; the plain terminal of its topic does not hold it', () => {
      seedPiloted();
      manager.closeTerminal('t2', { closedBy: 'user' });
      expect(manager.closeTerminal('t1', { closedBy: 'user' })).toBe(true);
      expect(state.getTerminal('t1')).toBeUndefined();
      expect(state.getTerminal('t3')).toBeDefined();
      expect(toasts).toEqual([]);
    });

    test.each(['exit', 'resume-failed', 'project-removed'])('closed by %s, a fact rather than a decision, it closes', (closedBy) => {
      seedPiloted();
      expect(manager.closeTerminal('t1', { closedBy })).toBe(true);
      expect(state.getTerminal('t1')).toBeUndefined();
    });

    test("its × says so before asking anything, so no confirmation is spent on it", async () => {
      seedPiloted();
      confirmAnswers.push(true);
      const close = jest.fn();
      await manager._confirmCloseTab('t1', close);
      expect(close).not.toHaveBeenCalled();
      expect(confirmAnswers).toEqual([true]); // never asked
      expect(toasts).toHaveLength(1);
    });

    test('closing its topic closes the sessions first, whichever tab is on screen', () => {
      seedPiloted();
      state.setActiveTerminal('t2');
      const close = jest.spyOn(manager, 'closeTerminal');
      manager.closeTopic('a', { closedBy: 'user' });
      expect(close.mock.calls.map(([id]) => id)).toEqual(['t3', 't2', 't1']);
      expect(close.mock.results.map((r) => r.value)).toEqual([true, true, true]);
      expect(manager.listTopics()).toEqual([]);
    });

    test('a batch closes it after the sessions it runs, and leaves it open when one stays', () => {
      seedPiloted();
      manager.closeTabs(['t1', 't3'], { closedBy: 'user' });
      expect(state.getTerminal('t3')).toBeUndefined();
      expect(state.getTerminal('t1')).toBeDefined(); // t2 is still open

      manager.closeTabs(['t1', 't2'], { closedBy: 'user' });
      expect(state.getTerminal('t2')).toBeUndefined();
      expect(state.getTerminal('t1')).toBeUndefined();
    });
  });

  describe('a pilot stays a chat', () => {
    test('switching it to the terminal is refused and said; any other chat still switches', async () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTopicPilot('t1');
      const doSwitch = jest.spyOn(manager, '_switchTerminalMode').mockResolvedValue();

      await manager.switchTerminalMode('t1');
      expect(doSwitch).not.toHaveBeenCalled();
      expect(toasts).toEqual([expect.objectContaining({ type: 'warning', message: expect.stringContaining('stays a chat') })]);

      await manager.switchTerminalMode('t2');
      expect(doSwitch).toHaveBeenCalledWith('t2', expect.anything(), expect.anything(), 'chat', 'terminal', expect.anything(), expect.anything());
    });

    test('a CLI session in the terminal never becomes one: not from the menu, not by starting a topic, not on restore', async () => {
      seedTab('t1', { mode: 'terminal' });
      manager.setTabTopic('t1', A);
      expect(manager.setTopicPilot('t1')).toBe(false);
      expect(manager.setTopicPilot('t1', { restore: true })).toBe(false);
      expect(state.getTerminal('t1').topicRole).toBeFalsy();

      seedTab('t2', { mode: 'terminal', name: 'CLI' });
      topicAnswers.push({ name: 'Shell work', color: 'red' });
      expect(await manager._newTopicFromTab('t2')).toMatchObject({ name: 'Shell work' }); // the topic, without a pilot
      expect(topicAnswers.lastOpts.canPilot).toBe(false); // not even offered
      expect(state.getTerminal('t2').topicRole).toBeFalsy();
      // Even an answer asking for one gets none.
      seedTab('t3', { mode: 'terminal', name: 'CLI 2' });
      topicAnswers.push({ name: 'More shell work', color: 'red', pilot: true });
      await manager._newTopicFromTab('t3');
      expect(state.getTerminal('t3').topicRole).toBeFalsy();
      expect(state.getTerminal('t3').name).toBe('CLI 2');
      expect(state.getTerminal('t2').name).toBe('CLI'); // only the pilot takes the topic's name
    });
  });

  describe("the group's colour, its chip dragged, and Ctrl+P", () => {
    /** Drag events jsdom does not make: a target, a pointer side, a dataTransfer. */
    const dragEvent = (type, el, side = 'left') => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      const rect = { left: 0, width: 100 };
      el.getBoundingClientRect = () => rect;
      ev.clientX = side === 'left' ? 10 : 90;
      ev.dataTransfer = { setData() {}, effectAllowed: '', dropEffect: '' };
      return ev;
    };
    const label = (id) => document.querySelector(`.tab-group-label[data-topic-id="${id}"]`);
    const drag = (fromLabel, onto, side) => {
      fromLabel.dispatchEvent(dragEvent('dragstart', fromLabel));
      onto.dispatchEvent(dragEvent('dragover', onto, side));
      onto.dispatchEvent(dragEvent('drop', onto, side));
      fromLabel.dispatchEvent(dragEvent('dragend', fromLabel));
    };

    test('the menu leads with the palette, the current colour marked; a pick recolours every tab', () => {
      seedTab('t1'); seedTab('t2');
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager._showTopicGroupMenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 }, 'a');
      const swatches = [...document.querySelectorAll('.context-menu .context-menu-swatch')];
      expect(swatches.map((b) => b.dataset.swatch)).toEqual(topics.COLORS);
      expect(swatches.filter((b) => b.classList.contains('selected')).map((b) => b.dataset.swatch)).toEqual(['blue']);
      expect(swatches.find((b) => b.dataset.swatch === 'purple').title).toBe('Violet');
      // The colours lead, then the actions.
      expect(document.querySelector('.context-menu').firstElementChild.classList.contains('context-menu-swatches')).toBe(true);

      swatches.find((b) => b.dataset.swatch === 'green').click();
      expect(state.getTerminal('t1').topic).toEqual({ ...A, color: 'green' });
      expect(state.getTerminal('t2').topic).toEqual({ ...A, color: 'green' });
      expect(label('a').dataset.topicColor).toBe('green');
      expect(manager.recolorTopic('a', 'mauve')).toBe(false);
    });

    test('the context menu draws the row and a click picks', () => {
      const { showContextMenu, hideContextMenu } = require('../../src/renderer/ui/components/ContextMenu');
      const onPick = jest.fn();
      showContextMenu({ x: 0, y: 0, items: [{ label: 'Colour', swatches: [{ id: 'blue', title: 'Blue', selected: true }, { id: 'red', title: 'Red' }], onPick }] });
      const swatches = [...document.querySelectorAll('.context-menu-swatch')];
      expect(swatches.map((b) => [b.dataset.topicColor, b.getAttribute('aria-pressed')])).toEqual([['blue', 'true'], ['red', 'false']]);
      swatches[1].click();
      expect(onPick).toHaveBeenCalledWith('red', undefined);
      hideContextMenu();
    });

    test('a group dragged by its chip moves whole, beside a lone tab or past another group, never into it', () => {
      for (const id of ['t1', 't2', 't3', 't4', 't5']) manager._setupTabDragDrop(seedTab(id));
      manager.setTabTopic('t1', A);
      manager.setTabTopic('t2', A);
      manager.setTabTopic('t4', B);
      manager.setTabTopic('t5', B);
      expect(bar()).toEqual(['[Auth]', 't1', 't2', 't3', '[Billing]', 't4', 't5']);

      // After the lone tab.
      drag(label('a'), tabEl('t3'), 'right');
      expect(bar()).toEqual(['t3', '[Auth]', 't1', 't2', '[Billing]', 't4', 't5']);
      // Dropped on the middle of another group: past it, whole.
      drag(label('a'), tabEl('t4'), 'right');
      expect(bar()).toEqual(['t3', '[Billing]', 't4', 't5', '[Auth]', 't1', 't2']);
      drag(label('a'), label('b'), 'left');
      expect(bar()).toEqual(['t3', '[Auth]', 't1', 't2', '[Billing]', 't4', 't5']);
      // Onto itself: nothing.
      drag(label('a'), tabEl('t2'), 'right');
      expect(bar()).toEqual(['t3', '[Auth]', 't1', 't2', '[Billing]', 't4', 't5']);
      // The topics are unchanged: a group move is a move.
      expect(manager.listTopics().map((tp) => [tp.id, tp.tabIds])).toEqual([['a', ['t1', 't2']], ['b', ['t4', 't5']]]);
      expect(document.querySelector('.dragging')).toBeNull();
    });

    test('a pinned tab keeps its zone', () => {
      manager._setupTabDragDrop(seedTab('t1', { pinned: true }));
      manager._setupTabDragDrop(seedTab('t2'));
      tabEl('t1').classList.add('pinned-tab');
      manager.setTabTopic('t2', A);
      drag(label('a'), tabEl('t1'), 'left');
      expect(bar()).toEqual(['t1', '[Auth]', 't2']);
    });

    test("Ctrl+P offers the active tab's topic actions", () => {
      seedTab('t1', { name: 'Signup' }); seedTab('t2');
      manager.setTabTopic('t2', B);
      state.setActiveTerminal('t1');
      jest.doMock('../../src/renderer/ui/components/TerminalManager', () => ({
        listTopics: () => manager.listTopics(),
        setTabTopic: (id, topic) => manager.setTabTopic(id, topic),
        newTopicFromTab: (id) => manager._newTopicFromTab(id),
      }));
      const { getBuiltinCommands } = require('../../src/renderer/features/QuickPicker');
      const cmds = getBuiltinCommands().filter((c) => c.id.startsWith('cmd-topic-'));
      expect(cmds.map((c) => [c.label, c.hint])).toEqual([['Add to topic “Billing”', 'Signup'], ['New topic from this tab…', 'Signup']]);
      cmds[0].action();
      expect(state.getTerminal('t1').topic).toEqual({ ...B, color: 'blue' });
    });
  });

});
