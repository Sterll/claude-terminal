/**
 * "Your turn" (terminal/yourTurn.js): the button at the end of the sessions
 * bar that opens the next session waiting on the user, from any topic or
 * project, the one that has waited longest first, then takes them back to
 * where they started.
 *
 * Everything here is read from the terminals state: no layout, so jsdom is
 * enough.
 */

const { createYourTurn, waitingQueue, nextInQueue, waitOf, reasonText } = require('../../src/renderer/ui/components/terminal/yourTurn');

const T0 = 1_700_000_000_000;

// A Claude session waiting on a question since `since`, one at work, one at rest.
const asking = (name, since, extra = {}) => ({ name, project: { name: 'demo-app' }, pendingPermission: { tool: 'AskUserQuestion', since }, ...extra });
const working = (name, extra = {}) => ({ name, project: { name: 'demo-app' }, status: 'working', ...extra });
const resting = (name, extra = {}) => ({ name, project: { name: 'demo-app' }, ...extra });

describe('waitingQueue', () => {
  test('only the sessions waiting on the user, the one that has waited longest first', () => {
    const terminals = new Map([
      [1, asking('late', T0 + 3000)],
      [2, working('busy')],
      [3, asking('early', T0 + 1000)],
      [4, resting('idle')],
      [5, asking('middle', T0 + 2000)],
    ]);
    expect(waitingQueue(terminals).map((q) => q.id)).toEqual([3, 5, 1]);
  });

  test('an unread result is not a wait: nothing is stuck on it', () => {
    const terminals = new Map([[1, resting('done', { attention: 'result' })], [2, asking('q', T0)]]);
    expect(waitingQueue(terminals).map((q) => q.id)).toEqual([2]);
  });

  test('an error and a CLI tab asking, which carry no date, go after the dated waits in tab order', () => {
    const terminals = new Map([
      [1, resting('cli', { attention: 'input' })],
      [2, asking('q', T0)],
      [3, resting('broken', { status: 'error' })],
    ]);
    expect(waitingQueue(terminals).map((q) => q.id)).toEqual([2, 1, 3]);
  });

  test('a plain shell or a file tab is never in it', () => {
    const terminals = new Map([
      [1, { name: 'sh', isBasic: true, attention: 'input' }],
      [2, { name: 'file', type: 'file', attention: 'input' }],
    ]);
    expect(waitingQueue(terminals)).toEqual([]);
  });
});

describe('waitOf', () => {
  test('names what a pending prompt asks for', () => {
    expect(waitOf(resting('p', { pendingPermission: { tool: 'ExitPlanMode', since: T0 } }))).toMatchObject({ reason: 'plan', since: T0 });
    expect(waitOf(resting('q', { pendingPermission: { tool: 'AskUserQuestion', since: T0 } }))).toMatchObject({ reason: 'question' });
    expect(waitOf(resting('a', { pendingPermission: { tool: 'mcp__claude-terminal__request_user_action' } }))).toMatchObject({ reason: 'action', since: null });
    expect(waitOf(resting('b', { pendingPermission: { tool: 'Bash' } }))).toMatchObject({ reason: 'permission', tool: 'Bash' });
  });

  test('a dated wait counts once its date has come, dated by it', () => {
    const at = new Date(T0).toISOString();
    expect(waitOf(resting('w', { wait: { at, reason: 'Check the deploy' } }))).toEqual({ reason: 'due', title: 'Check the deploy', since: T0 });
    expect(waitOf(resting('w', { wait: { at: new Date(Date.now() + 3600e3).toISOString() } }))).toBeNull();
  });

  test('a turn that failed waits on the user; one at work does not, even with a prompt pending', () => {
    expect(waitOf(resting('e', { attention: 'error' }))).toEqual({ reason: 'error', since: null });
    expect(waitOf(working('busy'))).toBeNull();
  });
});

describe('reasonText', () => {
  const t = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);

  test('a permission names its tool, a due wait its reason', () => {
    expect(reasonText({ reason: 'permission', tool: 'Bash' }, t)).toBe('tabs.yourTurn.reason.permission {"tool":"Bash"}');
    expect(reasonText({ reason: 'due', title: 'Check' }, t)).toBe('tabs.yourTurn.reason.dueTitled {"title":"Check"}');
    expect(reasonText({ reason: 'due', title: null }, t)).toBe('tabs.yourTurn.reason.due');
    expect(reasonText({ reason: 'question' }, t)).toBe('tabs.yourTurn.reason.question');
  });
});

describe('nextInQueue', () => {
  const queue = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  test('from a tab that does not wait: the first', () => {
    expect(nextInQueue(queue, 'x').id).toBe('a');
  });

  test('from a waiting tab: the one after it, round to the first', () => {
    expect(nextInQueue(queue, 'b').id).toBe('c');
    expect(nextInQueue(queue, 'c').id).toBe('a');
  });

  test('ids compare across number and string, as dataset ids reach it', () => {
    expect(nextInQueue([{ id: 1 }, { id: 2 }], '1').id).toBe(2);
  });

  test('nowhere when the tab on screen is the only one waiting, or none is', () => {
    expect(nextInQueue([{ id: 'a' }], 'a')).toBeNull();
    expect(nextInQueue([], 'a')).toBeNull();
  });
});

describe('createYourTurn', () => {
  let terminals;
  let activeId;
  let listeners;
  let revealed;
  let menus;
  let yt;

  const root = () => document.getElementById('your-turn');
  const main = () => root().querySelector('.your-turn-main');
  const flush = () => jest.runOnlyPendingTimers();
  // A state change the way TerminalManager sees one: the state notifies its subscribers.
  const change = (fn) => { fn(); listeners.forEach((l) => l()); flush(); };

  function mount(entries, active) {
    terminals = new Map(entries);
    activeId = active;
    yt = createYourTurn({
      getRoot: () => document.getElementById('your-turn'),
      getTerminals: () => terminals,
      getActiveId: () => activeId,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      reveal: (id) => { revealed.push(id); activeId = id; },
      t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
      shortcut: () => 'Ctrl+Shift+J',
      showMenu: (opts) => menus.push(opts),
      reasonText: (reason) => reason.reason,
      age: (since) => (since ? 'a while' : ''),
    });
    flush();
  }

  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '<div class="your-turn" id="your-turn" hidden></div>';
    listeners = new Set();
    revealed = [];
    menus = [];
  });

  afterEach(() => {
    yt?.destroy();
    jest.useRealTimers();
  });

  test('hidden while nothing waits', () => {
    mount([[1, resting('a')], [2, working('b')]], 1);
    expect(root().hidden).toBe(true);
    expect(yt.next()).toBe(false);
    expect(revealed).toEqual([]);
  });

  test('counts the sessions waiting, leaving out the one on screen', () => {
    mount([[1, resting('home')], [2, asking('q1', T0)], [3, asking('q2', T0 + 1)]], 1);
    expect(root().hidden).toBe(false);
    expect(root().dataset.mode).toBe('next');
    expect(main().querySelector('.your-turn-count').textContent).toBe('2');

    change(() => { activeId = 2; });
    expect(main().querySelector('.your-turn-count').textContent).toBe('1');
  });

  test('names where the click goes, with the shortcut', () => {
    mount([[1, resting('home')], [2, asking('deploy', T0)]], 1);
    expect(main().title).toContain('"name":"deploy"');
    expect(main().title).toContain('(Ctrl+Shift+J)');
  });

  test('walks every waiting session, oldest first, then back to the start', () => {
    mount([[1, resting('home')], [2, asking('late', T0 + 2000)], [3, asking('early', T0 + 1000)]], 1);

    yt.next();
    expect(revealed).toEqual([3]);
    expect(yt.origin).toBe(1);

    // Answered: it no longer waits, the user is still on the tour.
    change(() => { terminals.set(3, working('early')); });
    yt.next();
    expect(revealed).toEqual([3, 2]);

    change(() => { terminals.set(2, working('late')); });
    expect(root().dataset.mode).toBe('back');
    expect(main().querySelector('.your-turn-label').textContent).toBe('home');
    expect(main().querySelector('.your-turn-count').textContent).toBe('');

    expect(yt.next()).toBe(true);
    expect(revealed).toEqual([3, 2, 1]);
    flush();
    expect(yt.origin).toBeNull();
    expect(root().hidden).toBe(true);
  });

  test('from the last waiting session, still unanswered, the click goes back', () => {
    mount([[1, resting('home')], [2, asking('q', T0)]], 1);
    yt.next();
    flush();
    expect(root().dataset.mode).toBe('back');
    yt.next();
    expect(revealed).toEqual([2, 1]);
  });

  test('a waiting session the user opens by hand stays on the tour', () => {
    mount([[1, resting('home')], [2, asking('a', T0)], [3, asking('b', T0 + 1)]], 1);
    yt.next();
    flush();
    change(() => { activeId = 3; });
    change(() => { terminals.set(3, working('b')); terminals.set(2, working('a')); });
    expect(root().dataset.mode).toBe('back');
    expect(yt.origin).toBe(1);
  });

  test('going elsewhere on their own ends the tour: the next jump starts from there', () => {
    mount([[1, resting('home')], [2, asking('a', T0)], [3, asking('b', T0 + 1)], [4, resting('other')]], 1);
    yt.next();
    flush();
    change(() => { activeId = 4; });
    expect(yt.origin).toBeNull();

    yt.next();
    expect(yt.origin).toBe(4);
  });

  test('back at the start by hand: no way back offered to where they are', () => {
    mount([[1, resting('home')], [2, asking('a', T0)]], 1);
    yt.next();
    flush();
    change(() => { activeId = 1; });
    expect(yt.origin).toBeNull();
    expect(root().dataset.mode).toBe('next');
  });

  test('the start tab closing ends the tour', () => {
    mount([[1, resting('home')], [2, asking('a', T0)]], 1);
    yt.next();
    flush();
    change(() => { terminals.delete(1); terminals.set(2, working('a')); });
    expect(yt.origin).toBeNull();
    expect(root().hidden).toBe(true);
  });

  test('a tab passed through while a jump lands does not end the tour', () => {
    mount([[1, resting('home')], [2, asking('a', T0)], [4, resting('other')]], 1);
    // revealTab may re-activate another tab on its way (the view switch).
    yt.next();
    change(() => { activeId = 4; });
    expect(yt.origin).toBe(1);
    change(() => { activeId = 2; });
    change(() => { terminals.set(2, working('a')); });
    expect(root().dataset.mode).toBe('back');
  });

  test('the caret lists the others with why, where and how long, then the way back', () => {
    mount([
      [1, resting('home')],
      [2, asking('a', T0, { topic: { id: 'ENG-101', name: 'ENG-101' }, project: { name: 'acme-web' } })],
      [3, asking('b', T0 + 1)],
    ], 1);
    yt.next();
    flush();
    root().querySelector('.your-turn-more').click();
    const { items } = menus.pop();
    expect(items[0].header).toContain('"count":1');
    expect(items[1]).toMatchObject({ label: 'b', detail: 'question · demo-app', shortcut: 'a while' });
    expect(items[2]).toEqual({ separator: true });
    expect(items[3].label).toContain('"name":"home"');

    items[1].onClick();
    expect(revealed).toEqual([2, 3]);
  });

  test('the caret says where a session is: its topic, then its project', () => {
    mount([[1, resting('home')], [2, asking('a', T0, { topic: { id: 't1', name: 'ENG-101' }, project: { name: 'acme-web' } })]], 1);
    root().querySelector('.your-turn-more').click();
    expect(menus.pop().items[1].detail).toBe('question · ENG-101 · acme-web');
  });

  test('an error waiting colours the button', () => {
    mount([[1, resting('home')], [2, resting('broken', { status: 'error' })]], 1);
    expect(root().classList.contains('has-error')).toBe(true);
  });

  test('a redraw with nothing changed writes nothing', () => {
    mount([[1, resting('home')], [2, asking('a', T0)]], 1);
    const observer = new MutationObserver(() => {});
    observer.observe(root(), { subtree: true, childList: true, attributes: true, characterData: true });
    yt.refresh();
    flush();
    expect(observer.takeRecords()).toEqual([]);
    observer.disconnect();
  });
});
