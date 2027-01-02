/**
 * The Tickets screen with the GitHub adapter, wired to the real
 * IssueTrackerService over the fixture's invented repositories: what only a
 * tracker whose keys name their repository exercises (`/`, `#` and `.` in DOM
 * attributes, in a selector, on a card), and one with neither priorities, nor
 * due dates, nor suggested branches. What holds for any tracker is in
 * issuesPanel.test.js, over the fake adapter. Only the markdown renderer is
 * stubbed.
 */

'use strict';

jest.mock('keytar', () => ({ getPassword: jest.fn(async () => null), setPassword: jest.fn(), deletePassword: jest.fn() }));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('../../src/renderer/services/MarkdownRenderer', () => ({
  render: (md) => `<p class="md">${String(md).replace(/</g, '&lt;')}</p>`,
  postProcess: jest.fn(),
  attachInteractivity: jest.fn(),
}));

const mockSettings = { ticketsView: undefined };
jest.mock('../../src/renderer/state/settings.state', () => ({
  getSetting: (key) => mockSettings[key],
  setSetting: jest.fn((key, value) => { mockSettings[key] = value; }),
}));

const fs = require('fs');
const { setImmediate: realImmediate } = require('timers');
const os = require('os');
const path = require('path');
const view = require('../../src/renderer/ui/panels/issues/issueView');
const panel = require('../../src/renderer/ui/panels/IssuesPanel');
const { createIssueTrackerService } = require('../../src/main/services/IssueTrackerService');
const { describeTrackers } = require('../../src/main/issue-trackers/_registry');
const github = require('../../src/main/issue-trackers/github.tracker');
const fixture = require('../issue-trackers/fixtures/github.fixture');

let inflight = 0;

/** window.electron_api.issueTrackers, the way issue-trackers.ipc.js answers. */
function bridgeFor(service) {
  const wrap = (fn, key) => async (...args) => {
    inflight++;
    try {
      const value = await fn(...args);
      return key ? { ok: true, [key]: value } : { ok: true, ...value };
    } catch (err) {
      return { ok: false, error: err.message, code: err.code || 'PROVIDER' };
    } finally {
      inflight--;
    }
  };
  return {
    providers: wrap(async () => service.listProviders(), 'providers'),
    connections: wrap(() => service.listConnections(), 'connections'),
    metadata: wrap((id) => service.metadata(id), 'metadata'),
    listIssues: jest.fn(wrap((id, q, c) => service.listIssues(id, q, c))),
    getIssue: jest.fn(wrap((id, key) => service.getIssue(id, key), 'issue')),
    updateIssue: jest.fn(wrap((id, key, patch) => service.updateIssue(id, key, patch), 'issue')),
  };
}

let dir;
let api;
let deps;
let root;

async function setup(extra = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-issues-panel-'));
  const secrets = new Map();
  const service = createIssueTrackerService({
    storePath: path.join(dir, 'issue-trackers.json'),
    secrets: { get: async (a) => secrets.get(a) ?? null, set: async (a, v) => { secrets.set(a, v); }, delete: async (a) => secrets.delete(a) },
    registry: { get: (id) => (id === 'github' ? github : null), describe: () => describeTrackers([github]) },
    fetch: fixture.fetch,
  });
  await service.connect('github', fixture.secret);
  api = { issueTrackers: bridgeFor(service), dialog: { openExternal: jest.fn() } };
  deps = { api, showToast: jest.fn(), openSettings: jest.fn(), ...extra };
  panel.init(deps);
  document.body.innerHTML = '<div id="tickets-panel-root"></div>';
  root = document.getElementById('tickets-panel-root');
  await panel.loadPanel(root);
}

/** See issuesPanel.linear.test.js: real I/O behind a fake clock. */
const flush = async (ms = 0) => {
  await jest.advanceTimersByTimeAsync(ms);
  const deadline = process.hrtime.bigint() + 10_000_000_000n;
  for (let quiet = 0; quiet < 10 && process.hrtime.bigint() < deadline;) {
    await new Promise((resolve) => realImmediate(resolve));
    quiet = inflight === 0 ? quiet + 1 : 0;
  }
};
const rows = () => [...root.querySelectorAll('.issues-list > .issue-group .issue-row')];
const row = (key) => rows().find((r) => r.dataset.key === key);
const menuValues = (menu) => {
  root.querySelector(`[data-menu="${menu}"]`).click();
  return [...root.querySelectorAll('.issues-menu-item')].map((b) => b.dataset.value);
};

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
  fixture.reset();
  mockSettings.ticketsView = undefined;
  panel._reset();
});

afterEach(async () => {
  await flush();
  panel._reset();
  jest.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('open issues by default, each under its whole key, a sub-issue under its parent', async () => {
  await setup();
  expect(rows().map((r) => r.dataset.key).sort()).toEqual(['acme/api.server#12', 'acme/handbook#40', 'ada/app#12', 'ada/app#14', 'hopper/tools#7']);
  expect(row('acme/api.server#12').querySelector('.issue-key').textContent).toBe('acme/api.server#12');
  expect(row('ada/app#12').nextElementSibling.dataset.key).toBe('ada/app#14');
});

test('two issues with the same number are two: a click opens the one clicked', async () => {
  await setup();
  row('acme/api.server#12').click();
  await flush();
  expect(api.issueTrackers.getIssue).toHaveBeenLastCalledWith(expect.stringMatching(/^github-/), 'acme/api.server#12');
  expect(root.querySelector('.issue-detail-head .issue-key').textContent).toBe('acme/api.server#12');
  expect(root.querySelector('.issue-detail-description').textContent).toContain('a client that loops');
});

test('nothing is offered that GitHub does not have: priorities, due dates', async () => {
  await setup();
  expect(root.querySelector('[data-menu="priority"]')).toBeNull();
  const sorts = menuValues('sort');
  expect(sorts).toContain('updated');
  expect(sorts).not.toContain('priority');
  expect(sorts).not.toContain('due');
});

test('a repository is a filter', async () => {
  await setup();
  root.querySelector('[data-menu="facet:repository"]').click();
  [...root.querySelectorAll('.issues-menu-item')].find((b) => b.dataset.value === 'acme/api.server').click();
  await flush(200);
  expect(rows().map((r) => r.dataset.key)).toEqual(['acme/api.server#12']);
});

test('dropping a card on Canceled closes the issue as not planned', async () => {
  await setup();
  root.querySelector('.issues-layout-btn[data-layout="board"]').click();
  await flush();
  const column = (key) => [...root.querySelectorAll('.issues-board-column')].find((c) => c.dataset.column === key);
  const cardIn = (colKey, key) => [...column(colKey).querySelectorAll('.issue-card')].find((c) => c.dataset.key === key);
  const fire = (el, type) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    ev.dataTransfer = { setData() {}, getData: () => '', effectAllowed: '', dropEffect: '' };
    el.dispatchEvent(ev);
  };
  const card = cardIn('cat:todo', 'acme/api.server#12');
  fire(card, 'dragstart');
  fire(column('cat:canceled'), 'dragover');
  fire(column('cat:canceled'), 'drop');
  fire(card, 'dragend');
  await flush();
  expect(api.issueTrackers.updateIssue).toHaveBeenCalledWith(expect.any(String), 'acme/api.server#12', { stateId: 'not_planned' });
  expect(cardIn('cat:canceled', 'acme/api.server#12')).toBeTruthy();
  expect(deps.showToast).not.toHaveBeenCalled();
});

test('a change GitHub refuses is undone, and the reason reaches the user', async () => {
  await setup();
  row('hopper/tools#7').click(); // a repository the user only reads
  await flush();
  root.querySelector('.issue-prop-edit[data-edit="state"]').click();
  [...root.querySelectorAll('.issues-menu-item')].find((b) => b.dataset.value === 'completed').click();
  await flush();
  expect(deps.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  expect(JSON.stringify(deps.showToast.mock.calls)).toMatch(/write access to the repository/);
  expect(row('hopper/tools#7').querySelector('.issue-state').dataset.category).toBe('todo');
});

test('starting a session links the ticket by its whole ref, with no branch to offer', async () => {
  const startSession = jest.fn();
  await setup({ getProjects: () => ({ projects: [{ id: 'p1', name: 'api', path: '/repo/api' }], openedProjectId: 'p1' }), startSession });
  row('acme/api.server#12').click();
  await flush();
  root.querySelector('[data-action="start-session"]').click();
  const box = root.querySelector('.issues-start-worktree');
  box.checked = false;
  box.dispatchEvent(new Event('change'));
  root.querySelector('[data-action="start-confirm"]').click();
  await flush();
  const [, opts] = startSession.mock.calls[0];
  expect(opts.initialTickets).toEqual([{ ref: 'github:acme/api.server#12', connectionId: expect.stringMatching(/^github-/), title: 'Rate limit the public endpoints' }]);
  expect(opts.draftPrompt).toContain('acme/api.server#12: Rate limit the public endpoints');
  expect(deps.showToast).not.toHaveBeenCalled();
});

describe('keyHtml', () => {
  const html = (key) => {
    const el = document.createElement('span');
    el.innerHTML = view.keyHtml(key);
    return el;
  };

  test('a repository and a number in two parts, the text being the key', () => {
    const el = html('acme/api.server#12');
    expect(el.textContent).toBe('acme/api.server#12');
    expect(el.querySelector('.issue-key-scope').textContent).toBe('acme/api.server');
    expect(el.querySelector('.issue-key-scope').title).toBe('acme/api.server#12');
    expect(el.querySelector('.issue-key-number').textContent).toBe('#12');
  });

  test('any other key as it is, and always escaped', () => {
    for (const key of ['ENG-142', '#12', '']) expect(view.keyHtml(key)).toBe(key);
    expect(view.keyHtml('<b>"')).toBe('&lt;b&gt;&quot;');
    const hostile = html('"><img src=x>/a#1');
    expect(hostile.querySelector('img')).toBeNull();
    expect(hostile.textContent).toBe('"><img src=x>/a#1');
  });
});
