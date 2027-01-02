/**
 * Automatic ticket detection with the GitHub adapter, against the real link
 * store and tracker service over the fixture: the official MCP server's tool
 * names, `owner/repo#123` and issue addresses in prompts and pull request
 * titles, in whatever case they are typed, and nothing out of a bare `#123`.
 * What holds for any tracker is in IssueDetectionService.test.js, over the fake.
 */

'use strict';

jest.mock('keytar', () => ({ getPassword: jest.fn(async () => null), setPassword: jest.fn(), deletePassword: jest.fn() }));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createIssueDetectionService } = require('../../src/main/services/IssueDetectionService');
const { createIssueTrackerService } = require('../../src/main/services/IssueTrackerService');
const { createIssueLinkService } = require('../../src/main/services/IssueLinkService');
const { describeTrackers } = require('../../src/main/issue-trackers/_registry');
const github = require('../../src/main/issue-trackers/github.tracker');
const fixture = require('../issue-trackers/fixtures/github.fixture');

let dir;
let links;
let detection;

/** The service as the app builds it. `server` plays the address in the GitHub settings. */
async function start({ server = null } = {}) {
  const def = { ...github, server: () => server };
  const registry = { get: (id) => (id === 'github' ? def : null), describe: () => describeTrackers([def]) };
  const secrets = new Map();
  const trackers = createIssueTrackerService({
    storePath: path.join(dir, 'issue-trackers.json'),
    secrets: { get: async (a) => secrets.get(a) ?? null, set: async (a, v) => { secrets.set(a, v); }, delete: async (a) => secrets.delete(a) },
    registry,
    fetch: (_url, init) => fixture.fetch('https://api.github.com/graphql', init),
  });
  links = createIssueLinkService({ storePath: path.join(dir, 'issue-links.json') });
  detection = createIssueDetectionService({ trackers, links, registry, isChatSession: () => false });
  await trackers.connect('github', fixture.secret);
}

beforeEach(async () => {
  fixture.reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-detect-'));
  await start();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const statuses = async (key) => Object.fromEntries((await links.get(key)).map((l) => [l.ref, l.status]));

test('a tool that targets an issue suggests it; one it creates is linked at once', async () => {
  await detection.observeToolCall('s1', { name: 'mcp__github__add_issue_comment', input: { owner: 'ada', repo: 'app', issue_number: 12, body: 'x' }, result: 'ok' });
  await detection.observeToolCall('s1', {
    name: 'mcp__github__issue_write',
    input: { owner: 'ada', repo: 'app', method: 'create', title: 'New' },
    result: [{ type: 'text', text: '{"id":"1","url":"https://github.com/ada/app/issues/14"}' }],
  });
  expect(await statuses('s1')).toEqual({ 'github:ada/app#12': 'suggested', 'github:ada/app#14': 'linked' });
});

test('typed in another case, it is the same ticket: recorded under its real key, once', async () => {
  expect(await detection.observeText('s1', 'look at Ada/App#12', 'prompt')).toEqual(['github:ada/app#12']);
  expect(await detection.observeText('s1', 'and https://github.com/ADA/app/issues/12 again', 'prompt')).toEqual([]);
  await detection.observeToolCall('s1', { name: 'mcp__github__issue_read', input: { owner: 'ADA', repo: 'APP', issue_number: 12 } });
  expect(await statuses('s1')).toEqual({ 'github:ada/app#12': 'suggested' });
});

test('one the user dismissed does not come back under another spelling', async () => {
  await detection.observeText('s1', 'ada/app#12', 'prompt');
  await links.dismiss('s1', ['github:ada/app#12']);
  await detection.observeText('s1', 'Ada/App#12', 'prompt');
  expect(await statuses('s1')).toEqual({ 'github:ada/app#12': 'dismissed' });
});

test('a bare number, a pull request and a number that is no issue suggest nothing', async () => {
  for (const [text, source] of [['Fixes #12', 'pr'], ['12-crash-when-the-tab-closes', 'branch'], ['see ada/app#13 and ada/app#99999', 'prompt']]) {
    expect(await detection.observeText('s1', text, source)).toEqual([]);
  }
  expect(await links.get('s1')).toEqual([]);
});

test('an issue\'s address is read on the connection\'s own server only', async () => {
  fs.rmSync(path.join(dir, 'issue-trackers.json'));
  await start({ server: 'https://git.acme.test' });
  expect(await detection.observeText('s1', 'https://github.com/ada/site/issues/3', 'prompt')).toEqual([]);
  expect(await detection.observeText('s1', 'https://git.acme.test/ada/app/issues/12', 'prompt')).toEqual(['github:ada/app#12']);
});
