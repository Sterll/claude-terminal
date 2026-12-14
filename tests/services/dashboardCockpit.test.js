/**
 * The Cockpit: the dashboard's first view, on the all-projects dashboard and
 * on each project's, with the sessions board in it. The view picked last
 * stays picked across restarts, and the Dashboard tab's badge brings the
 * user back to the Cockpit.
 */

const mockProjects = [];
const mockProjectsState = { projects: mockProjects, openedProjectId: null, folders: [], rootOrder: [], selectedProjectFilter: null };

jest.mock('../../src/renderer/state', () => ({
  projectsState: { get: jest.fn(() => mockProjectsState), subscribe: jest.fn() },
  settingsState: { get: jest.fn(() => ({ githubHostname: 'github.com' })), subscribe: jest.fn() },
  setGitPulling: jest.fn(),
  setGitPushing: jest.fn(),
  setGitMerging: jest.fn(),
  setMergeInProgress: jest.fn(),
  getGitOperation: jest.fn(() => ({ mergeInProgress: false, conflicts: [] })),
  getProjectTimes: jest.fn(() => ({ today: 0, total: 0 })),
  getProjectSessions: jest.fn(() => []),
  getFolder: jest.fn(),
  getProject: jest.fn(),
  countProjectsRecursive: jest.fn(() => 0),
}));
jest.mock('../../src/renderer/ui/components/Modal', () => ({
  showConfirm: jest.fn(), createModal: jest.fn(), showModal: jest.fn(), closeModal: jest.fn(),
}));
jest.mock('../../src/project-types/registry', () => {
  const type = { getDashboardBadge: () => null, getDashboardStats: () => '' };
  return { get: jest.fn(() => type), forProject: jest.fn(() => type) };
});
jest.mock('../../src/renderer/ui/panels/KanbanPanel', () => ({ render: jest.fn() }));
jest.mock('../../src/renderer/events', () => ({
  getActiveProvider: () => 'scraping',
  getDashboardStats: () => ({ hookSessionCount: 0, toolStats: {} }),
}));
jest.mock('../../src/renderer/services/SessionRecapService', () => ({ getRecaps: jest.fn(async () => []) }));
jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({ revealTab: jest.fn(), confirmCloseTopic: jest.fn() }));

const DashboardService = require('../../src/renderer/services/DashboardService');
const Board = require('../../src/renderer/ui/components/MoveBoard');
const settings = require('../../src/renderer/state/settings.state');
const { terminalsState } = require('../../src/renderer/state/terminals.state');

const alpha = { id: 'p1', name: 'Alpha', path: '/alpha', type: 'standalone' };
const beta = { id: 'p2', name: 'Beta', path: '/beta', type: 'standalone' };
const tab = (project, data = {}) => ({ project, mode: 'chat', status: 'ready', name: 'Tab', ...data });
const setTabs = (entries) => terminalsState.set({ terminals: new Map(entries), activeTerminal: null });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

const tabLabels = (container) => [...container.querySelectorAll('.dashboard-view-tab')].map((b) => [b.dataset.view, b.classList.contains('active')]);

let container;

beforeEach(() => {
  Board._reset();
  mockProjects.splice(0, mockProjects.length, alpha, beta);
  mockProjectsState.selectedProjectFilter = null;
  settings.setSetting('dashboardViews', {});
  DashboardService.clearAllCache();
  Object.assign(window.electron_api, {
    git: { sessionOverview: jest.fn(async () => null) },
    app: { setBadgeCount: jest.fn() },
  });
  setTabs([]);
  container = document.createElement('div');
  document.body.replaceChildren(container);
});

afterEach(() => {
  Board._reset();
  DashboardService.cleanup();
});

describe('the all-projects dashboard', () => {
  test('opens on the Cockpit, beside Projects, and says when no session is open', () => {
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tabLabels(container)).toEqual([['cockpit', true], ['projects', false]]);
    expect(container.querySelector('.dash-overview')).toBeNull();
    expect(container.querySelector('.move-board-host').hidden).toBe(true);
    expect(container.querySelector('.cockpit-board-empty').hidden).toBe(false);
  });

  test("shows every project's sessions on its board", async () => {
    setTabs([[1, tab(alpha, { name: 'Login', pendingPermission: { tool: 'AskUserQuestion' } })], [2, tab(beta, { name: 'Docs' })]]);
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    await flush();
    const host = container.querySelector('.move-board-host');
    expect(host.hidden).toBe(false);
    expect(container.querySelector('.cockpit-board-empty').hidden).toBe(true);
    expect([...host.querySelectorAll('.move-card-title')].map((el) => el.textContent).sort()).toEqual(['Docs', 'Login']);
  });

  test('Projects is the page it was, and stays picked until the badge brings the Cockpit back', () => {
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    container.querySelector('.dashboard-view-tab[data-view="projects"]').click();
    expect(container.querySelector('.dash-overview')).not.toBeNull();
    expect(tabLabels(container)).toEqual([['cockpit', false], ['projects', true]]);
    // Saved, so it survives a restart.
    expect(settings.getSetting('dashboardViews')).toEqual({ '*': 'projects' });

    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tabLabels(container)).toEqual([['cockpit', false], ['projects', true]]);

    DashboardService.focusCockpit();
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tabLabels(container)).toEqual([['cockpit', true], ['projects', false]]);
  });
});

describe('how long sessions waited on the user this week', () => {
  const MIN = 60e3;
  const waitLog = require('../../src/renderer/services/dashboard/waitLog');
  const week = (summary) => jest.spyOn(waitLog, 'summary').mockReturnValue({ ms: 0, count: 0, longestMs: 0, lastWeekMs: 0, change: null, ...summary });
  const tile = () => container.querySelector('.cockpit-view [data-metric="waited"]');

  afterEach(() => jest.restoreAllMocks());

  test('sits above the board on the all-projects Cockpit, with the change against last week', () => {
    week({ ms: 85 * MIN, count: 6, longestMs: 32 * MIN, lastWeekMs: 131 * MIN, change: -35 });
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tile().querySelector('.dash-metric-value').textContent).toBe('1h 25m');
    expect(tile().querySelector('.dash-metric-label').textContent).toBe('Agents waited on you');
    expect(tile().title).toContain('Waits: 6, the longest 32m');
    const delta = tile().querySelector('.dash-metric-delta');
    expect(delta.textContent).toBe('-35% vs last week');
    // Less waiting is the good direction.
    expect(delta.classList.contains('tone-success')).toBe(true);
    expect(tile().closest('.cockpit-week').nextElementSibling.classList.contains('move-board-host')).toBe(true);
  });

  test('more than last week reads as a rise, and a week after one without any shows no change', () => {
    week({ ms: 90 * MIN, count: 3, longestMs: 40 * MIN, lastWeekMs: 60 * MIN, change: 50 });
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tile().querySelector('.dash-metric-delta').textContent).toBe('+50% vs last week');
    expect(tile().querySelector('.dash-metric-delta').classList.contains('tone-danger')).toBe(true);

    week({ ms: 90 * MIN, count: 3, longestMs: 40 * MIN, change: null });
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    expect(tile().querySelector('.dash-metric-delta')).toBeNull();
  });

  test('the same as last week is neither good nor bad', () => {
    week({ ms: 60 * MIN, count: 2, longestMs: 40 * MIN, lastWeekMs: 60 * MIN, change: 0 });
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    const delta = tile().querySelector('.dash-metric-delta');
    expect(delta.textContent).toBe('0% vs last week');
    expect(delta.classList.contains('tone-muted')).toBe(true);
    expect(delta.classList.contains('tone-success')).toBe(false);
  });

  test("is not on a project's Cockpit, nor on Projects: the figure is every project's", async () => {
    await DashboardService.renderDashboard(container, alpha, {});
    expect(container.querySelector('.cockpit-view')).not.toBeNull();
    expect(tile()).toBeNull();
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    container.querySelector('.dashboard-view-tab[data-view="projects"]').click();
    expect(container.querySelector('.dash-overview')).not.toBeNull();
    expect(container.querySelector('[data-metric="waited"]')).toBeNull();
    DashboardService.focusCockpit();
  });
});

describe('leaving the dashboard', () => {
  // The Dashboard tab's deactivate is cancelRender on #dashboard-content,
  // which stays in the page, hidden, with the board still in it.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('stops every read and redraw, and a fresh read comes with the next visit', async () => {
    setTabs([[1, tab(alpha, { name: 'Login', claudeSessionId: 's1' })]]);
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    await jest.advanceTimersByTimeAsync(0);
    expect(window.electron_api.git.sessionOverview).toHaveBeenCalledTimes(1);

    DashboardService.cancelRender(container);
    const host = container.querySelector('.move-board-host');
    expect(host.isConnected).toBe(true);
    const drawn = host.innerHTML;
    setTabs([[1, tab(alpha, { name: 'Login', claudeSessionId: 's1', status: 'working' })]]);
    await jest.advanceTimersByTimeAsync(Board.PR_TTL_MS * 5);
    expect(window.electron_api.git.sessionOverview).toHaveBeenCalledTimes(1);
    expect(host.innerHTML).toBe(drawn);

    // Back on the dashboard: the board reads again and draws what changed.
    DashboardService.renderOverview(container, [alpha, beta], { dataMap: {}, timesMap: {} });
    await jest.advanceTimersByTimeAsync(0);
    expect(window.electron_api.git.sessionOverview).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.move-col[data-column="working"] .move-card')).not.toBeNull();
  });
});

describe("a project's dashboard", () => {
  test("opens on its Cockpit, with that project's sessions alone", async () => {
    setTabs([[1, tab(alpha, { name: 'Here' })], [2, tab(beta, { name: 'Elsewhere' })]]);
    await DashboardService.renderDashboard(container, alpha, {});
    await flush();
    expect(tabLabels(container).map(([view]) => view)).toEqual(['cockpit', 'overview', 'kanban', 'timeline']);
    expect(tabLabels(container)[0][1]).toBe(true);
    expect([...container.querySelectorAll('.move-card-title')].map((el) => el.textContent)).toEqual(['Here']);
  });

  test('the badge brings the open project back to its Cockpit too', () => {
    settings.setSetting('dashboardViews', { p1: 'overview', '*': 'projects' });
    mockProjectsState.selectedProjectFilter = 0;
    DashboardService.focusCockpit();
    expect(settings.getSetting('dashboardViews')).toEqual({ p1: 'cockpit', '*': 'cockpit' });
  });
});
