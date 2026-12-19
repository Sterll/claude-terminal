/**
 * The sessions board: what it draws, what a click does, how often it asks
 * GitHub about a session's pull requests, and the count it puts on the
 * Dashboard tab and the dock.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  revealTab: jest.fn(),
  confirmCloseTopic: jest.fn(),
}));

const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
const Board = require('../../src/renderer/ui/components/MoveBoard');
const { terminalsState } = require('../../src/renderer/state/terminals.state');

const project = { id: 'p1', name: 'acme', path: '/repo' };
const tab = (data = {}) => ({ project, mode: 'chat', status: 'ready', name: 'Tab', ...data });
const A = { id: 'a', name: 'Auth', color: 'blue' };
const ciFailed = {
  isRepo: true, mode: 'session', workspaces: [],
  createdPrs: [{ pullRequest: { number: 7, url: 'https://github.com/o/r/pull/7', state: 'open', repo: 'o/r', checks: { total: 1, success: 0, failure: 1, pending: 0, failing: [{ name: 'test' }], running: [] } } }],
};

let api;
const setTabs = (entries) => terminalsState.set({ terminals: new Map(entries), activeTerminal: null });
// The board and the badges redraw REDRAW_MS (300 ms) after the tabs' state
// notifies, itself a frame later. A real 350 ms wait left 50 ms of slack, and
// a loaded macOS runner missed it: time is fake in this file, and a test that
// waits for a redraw moves the clock past it.
const redraw = () => jest.advanceTimersByTimeAsync(400);

beforeEach(() => {
  jest.useFakeTimers();
  Board._reset();
  jest.clearAllMocks();
  api = {
    git: { sessionOverview: jest.fn().mockResolvedValue(ciFailed) },
    app: { setBadgeCount: jest.fn() },
    dialog: { openExternal: jest.fn() },
  };
  window.electron_api = api;
  document.body.innerHTML = `
    <nav><button class="nav-tab" data-tab="dashboard"><span>Dashboard</span></button></nav>
    <section class="move-board-host" hidden></section>`;
  setTabs([]);
});

afterEach(() => {
  // A frame still pending when the clock goes back to real would never run:
  // the tabs' state would keep its notification marked as scheduled, and the
  // next test's changes would reach no subscriber.
  jest.runOnlyPendingTimers();
  Board._reset();
  jest.useRealTimers();
});

describe('drawing', () => {
  test('stays hidden while there is no Claude session', () => {
    setTabs([[1, tab({ mode: 'terminal', isBasic: true })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    expect(host.hidden).toBe(true);
  });

  test('a topic waiting on the user shows in its column, under its chip, with why', () => {
    setTabs([[1, tab({ topic: A, name: 'Login', pendingPermission: { tool: 'ExitPlanMode', since: Date.now() - 120000 } })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    expect(host.hidden).toBe(false);
    const col = host.querySelector('.move-col[data-column="you"]');
    expect(col.querySelector('.topic-chip').textContent).toBe('Auth');
    expect(col.querySelector('.topic-chip').dataset.topicColor).toBe('blue');
    expect(col.querySelector('.move-reason-text').textContent).toBe('Plan to approve');
    expect(col.querySelector('.move-reason-tab').textContent).toBe('Login');
    expect(col.querySelector('.move-reason-age').textContent).toBe('2m');
    expect(host.querySelectorAll('.move-col')).toHaveLength(4);
  });

  test('redraws when a tab changes', async () => {
    setTabs([[1, tab()]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    expect(host.querySelector('.move-col[data-column="resting"] .move-card')).not.toBeNull();
    setTabs([[1, tab({ status: 'working' })]]);
    await redraw();
    expect(host.querySelector('.move-col[data-column="working"] .move-card')).not.toBeNull();
  });
});

describe('clicks', () => {
  test('a card brings its tab to the front, with the id as the tabs map holds it', () => {
    setTabs([[42, tab({ attention: 'result' })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    host.querySelector('.move-card').click();
    expect(TerminalManager.revealTab).toHaveBeenCalledWith(42);
  });

  test('a pull request opens in the browser, not the tab', async () => {
    setTabs([['chat-1', tab({ claudeSessionId: 's1' })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    await redraw(); // the overview lands, the board redraws
    host.querySelector('.move-reason[data-url]').click();
    expect(api.dialog.openExternal).toHaveBeenCalledWith('https://github.com/o/r/pull/7');
    expect(TerminalManager.revealTab).not.toHaveBeenCalled();
  });
});

describe('a topic whose work is done', () => {
  test('all its pull requests merged: it rests, says so, and offers to close the topic', async () => {
    api.git.sessionOverview.mockResolvedValue({
      isRepo: true, mode: 'session', workspaces: [],
      createdPrs: [{ pullRequest: { number: 9, url: 'https://github.com/o/r/pull/9', state: 'merged', repo: 'o/r' } }],
    });
    setTabs([['chat-1', tab({ topic: A, claudeSessionId: 's1' })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    await redraw();
    const card = host.querySelector('.move-col[data-column="resting"] .move-card');
    expect(card.textContent).toContain('All merged');
    card.querySelector('.move-card-close').click();
    expect(TerminalManager.confirmCloseTopic).toHaveBeenCalledWith('a');
    expect(TerminalManager.revealTab).not.toHaveBeenCalled();
  });

  test('something only the user can do is named by its title', () => {
    setTabs([[1, tab({ pendingPermission: { tool: 'mcp__claude-terminal__request_user_action', title: 'Create an API key' } })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    expect(host.querySelector('.move-reason-text').textContent).toBe('To do: Create an API key');
  });
});

describe('reading pull requests', () => {
  test('each session once, then not again within a minute', async () => {
    setTabs([
      [1, tab({ claudeSessionId: 's1' })],
      [2, tab({ claudeSessionId: 's1', name: 'same session, second tab' })],
      [3, tab({ claudeSessionId: 's2', cwd: '/repo/wt' })],
    ]);
    let now = 1_000_000;
    expect(await Board.refreshOverviews(() => {}, { now: () => now })).toBe(2);
    expect(api.git.sessionOverview).toHaveBeenCalledWith({ projectPath: '/repo', sessionId: 's1' });
    expect(api.git.sessionOverview).toHaveBeenCalledWith({ projectPath: '/repo/wt', sessionId: 's2' });

    now += Board.PR_TTL_MS - 1;
    expect(await Board.refreshOverviews(() => {}, { now: () => now })).toBe(0);
    now += 2;
    expect(await Board.refreshOverviews(() => {}, { now: () => now })).toBe(2);
  });

  test('never a session with no CLI id, a plain shell or a remote folder', async () => {
    setTabs([
      [1, tab()],
      [2, tab({ claudeSessionId: 's', mode: 'terminal', isBasic: true })],
      [3, tab({ claudeSessionId: 'r', cwd: 'ssh-remote://host/repo' })],
    ]);
    expect(await Board.refreshOverviews()).toBe(0);
    expect(api.git.sessionOverview).not.toHaveBeenCalled();
  });

  test('a failing read is not retried on every pass', async () => {
    api.git.sessionOverview.mockRejectedValue(new Error('gh down'));
    setTabs([[1, tab({ claudeSessionId: 's1' })]]);
    const now = () => 5;
    await Board.refreshOverviews(() => {}, { now });
    await Board.refreshOverviews(() => {}, { now });
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(1);
  });
});

describe('while nobody can see it', () => {
  let hidden = false;
  beforeAll(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden }));
  afterAll(() => { delete document.hidden; });
  beforeEach(() => { hidden = false; });
  const setHidden = (value) => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); };

  test('a hidden window reads and redraws nothing, then catches up when shown', async () => {
    setTabs([['chat-1', tab({ claudeSessionId: 's1' })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    await jest.advanceTimersByTimeAsync(0);
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(1);

    setHidden(true);
    const drawn = host.innerHTML;
    setTabs([['chat-1', tab({ claudeSessionId: 's1', status: 'working' })]]);
    await jest.advanceTimersByTimeAsync(Board.PR_TTL_MS * 3);
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(1);
    expect(host.innerHTML).toBe(drawn);

    setHidden(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(2);
    // Redrawn: the pull request read before the window was hidden shows now.
    expect(host.innerHTML).not.toBe(drawn);
    expect(host.querySelector('.move-reason[data-url]')).not.toBeNull();
  });

  test('unmount stops it for good; a new mount reads again', async () => {
    setTabs([['chat-1', tab({ claudeSessionId: 's1' })]]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    await jest.advanceTimersByTimeAsync(0);
    Board.unmount(document.body);
    await jest.advanceTimersByTimeAsync(Board.PR_TTL_MS * 3);
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(1);

    Board.mount(host);
    await jest.advanceTimersByTimeAsync(0);
    expect(api.git.sessionOverview).toHaveBeenCalledTimes(2);
  });

  test('unmount leaves a board mounted elsewhere alone', () => {
    const host = document.querySelector('.move-board-host');
    Board.mount(host);
    const other = document.createElement('div');
    document.body.appendChild(other);
    expect(Board.unmount(other)).toBe(false);
    expect(Board.unmount(document.body)).toBe(true);
  });
});

describe('badges', () => {
  test('the Dashboard tab and the dock count the cards waiting on the user', () => {
    setTabs([[1, tab({ status: 'error' })], [2, tab({ attention: 'result' })], [3, tab({ status: 'working' })]]);
    expect(Board.updateBadges()).toBe(2);
    expect(document.querySelector('.nav-tab-badge').textContent).toBe('2');
    // The count, and the sentence the Windows taskbar dot is described with.
    expect(api.app.setBadgeCount).toHaveBeenLastCalledWith(2, expect.stringContaining('2'));

    api.app.setBadgeCount.mockClear();
    Board.updateBadges();
    expect(api.app.setBadgeCount).not.toHaveBeenCalled(); // unchanged, not resent

    setTabs([[3, tab({ status: 'working' })]]);
    expect(Board.updateBadges()).toBe(0);
    expect(document.querySelector('.nav-tab-badge')).toBeNull();
    expect(api.app.setBadgeCount).toHaveBeenLastCalledWith(0, '');
  });

  test('kept current from boot, whatever the screen', async () => {
    const stop = Board.startMoveBadges();
    setTabs([[1, tab({ status: 'error' })]]);
    await redraw();
    expect(document.querySelector('.nav-tab-badge').textContent).toBe('1');
    stop();
  });
});

describe("a project's Cockpit", () => {
  test("shows that project's sessions alone, while the badge still counts every project", () => {
    const other = { id: 'p2', name: 'billing', path: '/billing' };
    setTabs([
      [1, tab({ name: 'Here', pendingPermission: { tool: 'AskUserQuestion' } })],
      [2, tab({ name: 'Worktree here', parentProjectId: 'p1', project: { id: 'wt', name: 'acme-wt', path: '/wt' }, pendingPermission: { tool: 'ExitPlanMode' } })],
      [3, tab({ name: 'Elsewhere', project: other, pendingPermission: { tool: 'AskUserQuestion' } })],
    ]);
    const host = document.querySelector('.move-board-host');
    Board.mount(host, { projectId: 'p1' });
    const titles = [...host.querySelectorAll('.move-card-title')].map((el) => el.textContent);
    expect(titles.sort()).toEqual(['Here', 'Worktree here']);
    expect(document.querySelector('.nav-tab-badge').textContent).toBe('3');
  });
});
