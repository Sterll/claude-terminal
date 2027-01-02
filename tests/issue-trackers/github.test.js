/**
 * The GitHub adapter, beyond the shared contract: which issues a
 * provider-neutral query brings back, how two searches make one list, what a
 * write really sends, how GitHub's many refusals become error codes, and which
 * texts and MCP tool calls name an issue.
 *
 * Query tests run end to end against the fixture, which runs the GraphQL
 * document and evaluates the search it carries, with the traps of the real
 * one. They check which issues come back, not how the search is written. Every
 * document was also validated against GitHub's published schemas (github.com
 * and Enterprise Server 3.19) when the adapter was written.
 */

'use strict';

jest.mock('keytar', () => ({ getPassword: jest.fn(async () => null), setPassword: jest.fn(), deletePassword: jest.fn() }));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));

const github = require('../../src/main/issue-trackers/github.tracker');
const GitHubAuthService = require('../../src/main/services/GitHubAuthService');
const fixture = require('./fixtures/github.fixture');
const { normalizeQuery, sanitizeIssue, LIMITS } = require('../../src/shared/issue-trackers');

const { searchesFor, mergeStreams, addressOf } = github._internals;

const client = (over = {}) => github.createClient({ secret: fixture.secret, fetch: fixture.fetch, ...over });
const list = (raw, c = client(), cursor = null) => c.listIssues(normalizeQuery({ limit: 100, ...raw }), cursor);
const keysOf = async (raw) => (await list(raw)).issues.map((i) => i.key).sort();
/** Names of the GraphQL documents sent since the last reset. */
const sent = () => fixture.requests().map((r) => r.name);

/** Every page of a query, as the screen walks them. */
async function walk(raw, c = client()) {
  const pages = [];
  for (let next = null, first = true; first || next; first = false) {
    const page = await c.listIssues(normalizeQuery(raw), next);
    pages.push(page.issues.map((i) => i.key));
    next = page.next;
    if (pages.length > 50) throw new Error('the pages never end');
  }
  return pages;
}

beforeEach(() => fixture.reset());

describe('which issues are the user\'s', () => {
  test('those of the repositories they can write to, plus what is assigned to them or theirs elsewhere', async () => {
    const keys = await keysOf({});
    expect(keys).toEqual([
      'acme/api.server#12', // an organization's repository they write to
      'acme/handbook#40', // read only, but assigned to them
      'ada/app#12', 'ada/app#14', 'ada/app#8', 'ada/app#9',
      'ada/site#3',
      'hopper/tools#7', // somebody else's repository, opened by them
    ]);
  });

  test('never a pull request, nor an archived repository, nor the rest of one they only read', async () => {
    const keys = await keysOf({});
    for (const key of ['ada/app#13', 'ada/attic#1', 'acme/handbook#41', 'hopper/tools#8']) expect(keys).not.toContain(key);
  });

  test('two searches, one request: a single one joined by OR would only look in the repositories', async () => {
    await list({});
    expect(sent()).toEqual(['Repositories', 'Issues']);
    const { variables } = fixture.requests()[1];
    expect(Object.keys(variables).filter((k) => k.startsWith('query'))).toHaveLength(2);
  });

  test('the repositories are read once, then a list costs its own request only', async () => {
    const c = client();
    await list({}, c);
    await list({ text: 'crash' }, c);
    await list({ mine: 'assigned' }, c);
    expect(sent()).toEqual(['Repositories', 'Issues', 'Issues', 'Issues']);
  });

  test('past ten minutes the repositories are read again behind the list, which does not wait', async () => {
    const at = jest.spyOn(Date, 'now');
    try {
      let down = false;
      const c = client({ fetch: async (...args) => (down && JSON.parse(args[1].body).query.includes('query Repositories') ? fixture.reply(502, null) : fixture.fetch(...args)) });
      at.mockReturnValue(1_000_000);
      await list({}, c);
      at.mockReturnValue(1_000_000 + 11 * 60 * 1000);
      down = true;
      expect((await list({}, c)).issues.length).toBeGreaterThan(0);
      down = false;
      at.mockReturnValue(1_000_000 + 22 * 60 * 1000);
      await list({}, c);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await list({}, c);
      expect(sent().filter((name) => name === 'Repositories')).toHaveLength(2);
    } finally {
      at.mockRestore();
    }
  });

  test('labels and people are asked for only where the user can write, and a list stands without them', async () => {
    const metadata = await client().metadata();
    expect(metadata.people.map((p) => p.id)).toContain('grace');
    expect(metadata.labels.length).toBeGreaterThan(0);
    const details = fixture.requests().filter((r) => r.name === 'Details');
    expect(details).toHaveLength(1);
    expect(Object.values(details[0].variables)).not.toContain('handbook');

    const slow = client({ fetch: async (...args) => (args[1].body.includes('query Details') ? fixture.reply(504, null) : fixture.fetch(...args)) });
    const bare = await slow.metadata();
    expect(bare.containers).toEqual(metadata.containers);
    expect(bare.people.map((p) => p.id)).toEqual(['ada']);
  });

  test('a repository list that failed is asked again, not remembered', async () => {
    let broken = true;
    const c = client({ fetch: async (...args) => (broken ? fixture.reply(502, null) : fixture.fetch(...args)) });
    await expect(list({}, c)).rejects.toMatchObject({ code: 'PROVIDER' });
    broken = false;
    expect((await list({}, c)).issues.length).toBeGreaterThan(0);
  });

  test('more repositories than one search takes are split over several, the same way on every page', () => {
    const repositories = Array.from({ length: 230 }, (_, i) => ({ id: `acme/r${String(i).padStart(3, '0')}`, owner: 'acme' }));
    const q = normalizeQuery({});
    const searches = searchesFor(q, { login: 'ada', repositories });
    expect(searches).toHaveLength(4);
    const named = searches.map((s) => (s.match(/repo:/g) || []).length);
    expect(named).toEqual([100, 100, 30, 0]);
    expect(new Set(searches.join(' ').match(/repo:\S+/g).map((r) => r.replace(/\)$/, ''))).size).toBe(230);
    // A push moves a repository to the top of GitHub's list, not to another search.
    expect(searchesFor(q, { login: 'ada', repositories: repositories.slice().reverse() })).toEqual(searches);
  });
});

describe('queries reach GitHub with the right meaning', () => {
  test('open issues', async () => {
    expect(await keysOf({ stateCategories: ['backlog', 'todo', 'started'] }))
      .toEqual(['acme/api.server#12', 'acme/handbook#40', 'ada/app#12', 'ada/app#14', 'hopper/tools#7']);
  });

  test('completed and not planned are two states, a duplicate being not planned', async () => {
    expect(await keysOf({ stateCategories: ['done'] })).toEqual(['ada/app#9']);
    expect(await keysOf({ stateCategories: ['canceled'] })).toEqual(['ada/app#8', 'ada/site#3']);
    expect(await keysOf({ stateIds: ['not_planned'] })).toEqual(['ada/app#8', 'ada/site#3']);
  });

  test('any mix of them, categories and states being one filter', async () => {
    expect(await keysOf({ stateCategories: ['done'], stateIds: ['not_planned'] })).toEqual(['ada/app#8', 'ada/app#9', 'ada/site#3']);
    const openOrDone = await keysOf({ stateCategories: ['todo', 'done'] });
    expect(openOrDone).toContain('ada/app#9');
    expect(openOrDone).toContain('ada/app#12');
    expect(openOrDone).not.toContain('ada/app#8');
    const openOrDropped = await keysOf({ stateCategories: ['todo', 'canceled'] });
    expect(openOrDropped).toContain('ada/site#3');
    expect(openOrDropped).not.toContain('ada/app#9');
  });

  test('a state of no GitHub issue finds nothing, without a search', async () => {
    expect(await list({ stateCategories: ['backlog'] })).toEqual({ issues: [], next: null });
    expect(sent()).toEqual(['Repositories']);
  });

  test('assigned to me, created by me: wherever they are', async () => {
    expect(await keysOf({ mine: 'assigned' })).toEqual(['acme/handbook#40', 'ada/app#12', 'ada/app#9']);
    expect(await keysOf({ mine: 'created' })).toEqual(['ada/app#14', 'ada/app#9', 'hopper/tools#7']);
  });

  test('people, and nobody', async () => {
    expect(await keysOf({ assigneeIds: ['grace'] })).toEqual(['acme/api.server#12']);
    expect(await keysOf({ assigneeIds: ['me'] })).toEqual(['acme/handbook#40', 'ada/app#12', 'ada/app#9']);
    expect(await keysOf({ assigneeIds: ['grace', 'none'] })).toEqual(['acme/api.server#12', 'ada/app#14', 'ada/app#8', 'ada/site#3', 'hopper/tools#7']);
  });

  test('a label is matched by name in every repository, whatever its case there', async () => {
    expect(await keysOf({ labelIds: ['bug'] })).toEqual(['acme/api.server#12', 'ada/app#12', 'ada/app#14', 'ada/app#8', 'hopper/tools#7']);
    expect(await keysOf({ labelIds: ['good first issue', 'documentation'] })).toEqual(['acme/handbook#40', 'ada/app#14', 'ada/app#9', 'ada/site#3']);
  });

  test('a repository picked is the only one looked in, and a filter of another tracker is no filter', async () => {
    expect(await keysOf({ facets: { repository: ['ada/site', 'acme/api.server'] } })).toEqual(['acme/api.server#12', 'ada/site#3']);
    expect(await keysOf({ facets: { repository: ['not a repository'] } })).toEqual(await keysOf({}));
  });

  test('words in any order, in the title or the description', async () => {
    expect(await keysOf({ text: 'tab crash' })).toEqual(['ada/app#12', 'ada/app#8']);
    expect(await keysOf({ text: 'loops' })).toEqual(['acme/api.server#12']);
  });

  test('what looks like a qualifier in the search box is text', async () => {
    fixture.patch('ada/app#12', { body: 'See label:docs in the filters, and "quoted" words.' });
    expect(await keysOf({ text: 'label:docs' })).toEqual(['ada/app#12']);
    expect(await keysOf({ text: '"quoted"' })).toEqual(['ada/app#12']);
    expect(await keysOf({ text: 'repo:hopper/tools OR crash' })).toEqual([]);
  });

  test('updated since', async () => {
    const newest = (await list({ limit: 2 })).issues;
    expect(await keysOf({ updatedSince: newest[1].updatedAt })).toEqual([newest[0].key]);
  });
});

describe('an issue named in the search', () => {
  const first = async (text, extra = {}) => (await list({ text, limit: 5, ...extra })).issues[0]?.key;

  test('by its key in any case, its address, or the form tabs are named with', async () => {
    for (const text of ['ada/site#3', 'Ada/Site#3', 'https://github.com/ada/site/issues/3', 'https://github.com/ada/site/issues/3#issuecomment-1', 'site#3']) {
      expect(await first(text)).toBe('ada/site#3');
    }
  });

  test('by its number, in every repository that has one', async () => {
    const keys = (await list({ text: '#12' })).issues.map((i) => i.key);
    expect(keys.slice(0, 2).sort()).toEqual(['acme/api.server#12', 'ada/app#12']);
    expect((await list({ text: '12' })).issues.map((i) => i.key)).toEqual(keys);
  });

  test('outside the user\'s repositories too, when named in full', async () => {
    expect(await first('hopper/tools#8')).toBe('hopper/tools#8');
  });

  test('a number that is a pull request, or nothing, names no issue', async () => {
    expect((await list({ text: 'ada/app#13' })).issues).toEqual([]);
    expect((await list({ text: 'ada/app#99999' })).issues).toEqual([]);
    expect((await list({ text: 'nobody/nothing#1' })).issues).toEqual([]);
  });

  test('still passes the other filters', async () => {
    expect((await list({ text: 'ada/site#3', stateCategories: ['todo'] })).issues).toEqual([]);
    expect((await list({ text: 'ada/app#12', assigneeIds: ['none'] })).issues).toEqual([]);
    expect((await list({ text: 'ada/app#12', facets: { repository: ['ada/site'] } })).issues).toEqual([]);
    expect(await first('ada/app#12', { mine: 'assigned', labelIds: ['bug'] })).toBe('ada/app#12');
  });

  test('comes first and once, ahead of the newer issues that mention it', async () => {
    for (const key of ['ada/app#12', 'ada/app#14', 'acme/api.server#12', 'ada/site#3']) fixture.patch(key, { body: 'Follows ada/site#3.' });
    const pages = await walk({ text: 'ada/site#3', limit: 2 });
    expect(pages[0][0]).toBe('ada/site#3');
    expect(pages.flat().sort()).toEqual(['acme/api.server#12', 'ada/app#12', 'ada/app#14', 'ada/site#3']);
  });
});

describe('pages', () => {
  test.each([1, 2, 3, 7])('every issue once, newest first, %i to a page', async (limit) => {
    const all = (await list({})).issues.map((i) => i.key);
    const pages = await walk({ limit });
    expect(pages.flat()).toEqual(all);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(limit);
  });

  test('an issue that both searches find is listed once', async () => {
    // In a repository they write to, and assigned to them.
    fixture.patch('acme/api.server#12', { assignees: ['ada'] });
    for (const limit of [1, 2, 100]) {
      expect((await walk({ limit })).flat().filter((k) => k === 'acme/api.server#12')).toHaveLength(1);
    }
  });

  test('by creation when asked, across both searches', async () => {
    const { issues } = await list({ sort: 'created' });
    const dates = issues.map((i) => i.createdAt);
    expect(dates).toEqual(dates.slice().sort().reverse());
    expect(issues[0].key).toBe('acme/handbook#40');
  });

  test('a cursor of another query, or of nobody\'s, is refused', async () => {
    const { next } = await list({ limit: 1 });
    await expect(list({ limit: 1, mine: 'assigned' }, client(), next)).rejects.toMatchObject({ code: 'PROVIDER', message: 'Invalid page cursor' });
    await expect(list({}, client(), 'cursor:1')).rejects.toMatchObject({ code: 'PROVIDER' });
  });

  test('an issue the index still has as open, closed a moment ago, is left out', async () => {
    const stale = async (...args) => {
      const res = await fixture.fetch(...args);
      const body = await res.json();
      for (const edge of body.data?.search0?.edges || []) if (edge.node.number === 14) edge.node.state = 'CLOSED';
      return { ...res, json: async () => body };
    };
    const keys = (await list({ stateCategories: ['todo'] }, client({ fetch: stale }))).issues.map((i) => i.key);
    expect(keys).not.toContain('ada/app#14');
    expect(keys).toContain('ada/app#12');
  });

  test('merging: the newest head first, a shared one counted once, each search left where it stands', () => {
    const edge = (id, at) => ({ cursor: `c-${id}`, node: { id, updatedAt: `2026-12-0${at}T00:00:00Z` } });
    const a = { edges: [edge('x', 9), edge('y', 5), edge('z', 3)], hasNext: true, after: '' };
    const b = { edges: [edge('y', 5), edge('w', 4)], hasNext: false, after: '' };
    const page = mergeStreams([a, b], 3, 'updatedAt');
    expect(page.nodes.map((n) => n.id)).toEqual(['x', 'y', 'w']);
    expect(page.at).toEqual(['c-y', null]);
    // A result GitHub would not give is passed over, not left to block the page.
    expect(mergeStreams([{ edges: [{ cursor: 'c-0', node: null }], hasNext: false, after: '' }], 3, 'updatedAt')).toEqual({ nodes: [], at: [null] });
  });
});

describe('an issue as the app reads it', () => {
  test('its repository is its container, its key names it, and a person is their login', async () => {
    const issue = await client().getIssue('ADA/App#12');
    expect(issue).toMatchObject({
      key: 'ada/app#12',
      url: 'https://github.com/ada/app/issues/12',
      state: { id: 'open', category: 'todo' },
      priority: null,
      dueDate: null,
      branchName: null,
      assignee: { id: 'ada', name: 'ada' },
      container: { id: 'ada/app', name: 'ada/app' },
      facets: { repository: 'ada/app' },
      labels: [{ id: 'bug', name: 'bug', color: '#d73a4a' }],
      subIssues: { total: 2, done: 1 },
    });
    expect(issue.children.map((c) => c.key).sort()).toEqual(['ada/app#14', 'ada/app#9']);
    // A comment of a deleted account has no author.
    expect(issue.comments.map((c) => c.author?.name ?? null)).toEqual(['grace', null]);
  });

  test('a sub-issue carries its parent, with the parent\'s own progress', async () => {
    const { issues } = await list({ mine: 'created' });
    expect(issues.find((i) => i.key === 'ada/app#14').parent).toMatchObject({ key: 'ada/app#12', title: 'Crash when the tab closes', subIssues: { total: 2, done: 1 } });
  });

  test('the longest repository name GitHub allows still makes a usable issue', () => {
    const key = `${'o'.repeat(39)}/${'r'.repeat(100)}#123456789`;
    expect(key.length).toBeLessThanOrEqual(LIMITS.key);
    const { issue } = sanitizeIssue({ key, title: 'x', state: { id: 'open', name: 'Open', category: 'todo' } }, 'github');
    expect(issue.ref).toBe(`github:${key}`);
  });

  test('a key that is not one is not found, without a request', async () => {
    for (const key of ['#12', 'app#12', 'ENG-142', 'ada/app', 'ada/app#', '']) {
      await expect(client().getIssue(key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(sent()).toEqual([]);
  });

  test('a pull request\'s number, an unknown one and an unknown repository are not found', async () => {
    for (const key of ['ada/app#13', 'ada/app#99999', 'ada/nothing#1']) {
      await expect(client().getIssue(key)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });
});

describe('metadata', () => {
  test('repositories as containers and as a filter, people and labels of all of them once', async () => {
    const meta = await client().metadata();
    expect(meta.containers.map((c) => c.id)).toEqual(['ada/app', 'acme/api.server', 'ada/site']);
    expect(meta.facets).toEqual([{ id: 'repository', label: 'Repository', multi: true, options: meta.containers.map((c) => ({ value: c.id, label: c.id })) }]);
    expect(meta.people.map((p) => p.id)).toEqual(['ada', 'grace', 'alan']);
    expect(meta.labels.map((l) => l.id)).toEqual(['bug', 'documentation', 'good first issue']);
    expect(meta.states.map((s) => [s.id, s.category])).toEqual([['open', 'todo'], ['completed', 'done'], ['not_planned', 'canceled']]);
  });
});

describe('writes', () => {
  const mutations = () => fixture.requests().filter((r) => r.query.trimStart().startsWith('mutation'));

  test('closing says why, reopening does not need to', async () => {
    expect((await client().updateIssue('ada/app#12', { stateId: 'completed' })).state.id).toBe('completed');
    expect((await client().updateIssue('ada/app#12', { stateId: 'open' })).state.id).toBe('open');
    expect((await client().updateIssue('ada/app#12', { stateId: 'not_planned' })).state.id).toBe('not_planned');
  });

  test('from one way of being closed to the other: GitHub only takes a reason on an open issue', async () => {
    expect((await client().updateIssue('ada/app#9', { stateId: 'not_planned' })).state.id).toBe('not_planned');
    expect((await client().getIssue('ada/app#9')).state.id).toBe('not_planned');
    expect(mutations()).toHaveLength(1);
  });

  test('a state the issue already has sends no write', async () => {
    await client().updateIssue('ada/app#12', { stateId: 'open' });
    await client().updateIssue('ada/app#8', { stateId: 'not_planned' }); // a duplicate stays one
    expect(mutations()).toEqual([]);
    await expect(client().updateIssue('ada/app#12', { stateId: 'started' })).rejects.toMatchObject({ code: 'PROVIDER' });
  });

  test('choosing someone replaces the assignee shown and keeps the others; no one means no one', async () => {
    // Shown: grace. Alan stays.
    const issue = await client().updateIssue('acme/api.server#12', { assigneeId: 'ada' });
    expect(issue.assignee.id).toBe('ada');
    expect((await keysOf({ assigneeIds: ['alan'] }))).toEqual(['acme/api.server#12']);
    expect((await keysOf({ assigneeIds: ['grace'] }))).toEqual([]);
    expect((await client().updateIssue('acme/api.server#12', { assigneeId: null })).assignee).toBeNull();
    expect(await keysOf({ assigneeIds: ['alan'] })).toEqual([]);
  });

  test('state and assignee together are one write', async () => {
    const issue = await client().updateIssue('ada/app#14', { stateId: 'completed', assigneeId: 'grace' });
    expect(issue).toMatchObject({ state: { id: 'completed' }, assignee: { id: 'grace' } });
    expect(mutations()).toHaveLength(1);
  });

  test('someone GitHub will not assign is an error, though GitHub answers "done"', async () => {
    await expect(client().updateIssue('ada/site#3', { assigneeId: 'grace' })).rejects.toMatchObject({
      code: 'PROVIDER', message: expect.stringMatching(/did not change ada\/site#3/),
    });
  });

  test('a repository the user only reads: refused, with what the token needs', async () => {
    await expect(client().updateIssue('acme/handbook#41', { stateId: 'completed' })).rejects.toMatchObject({
      code: 'PROVIDER', message: expect.stringMatching(/not allowed.*write access.*"repo" scope/),
    });
  });

  test('a comment, and one on an issue that is not there', async () => {
    expect(await client().addComment('ada/app#12', 'Fixed by a retry.')).toMatchObject({ body: 'Fixed by a retry.', author: { id: 'ada' } });
    await expect(client().addComment('ada/app#99999', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('a new issue goes in the repository it is given', async () => {
    const issue = await client().createIssue({ title: 'Retry once', description: 'Then give up.', containerId: 'ada/site' });
    expect(issue).toMatchObject({ key: 'ada/site#4', title: 'Retry once', container: { id: 'ada/site' } });
    expect((await client().getIssue('ada/site#4')).description).toBe('Then give up.');
  });

  test('with several repositories and none given, it is never guessed', async () => {
    await expect(client().createIssue({ title: 'x' })).rejects.toMatchObject({ code: 'PROVIDER', message: expect.stringMatching(/choose one/) });
    expect(mutations()).toEqual([]);
  });

  test('with a single one, that is where it goes', async () => {
    const only = async (...args) => {
      const res = await fixture.fetch(...args);
      const body = await res.json();
      const own = body.data?.viewer?.repositories;
      if (own) own.nodes = own.nodes.filter((r) => r.nameWithOwner === 'ada/site');
      return { ...res, json: async () => body };
    };
    expect((await client({ fetch: only }).createIssue({ title: 'x' })).key).toBe('ada/site#4');
  });

  test('a repository the user does not own, as the one of the ticket in hand, is asked for by name', async () => {
    expect((await client().createIssue({ title: 'x', containerId: 'hopper/tools' })).key).toBe('hopper/tools#9');
    await expect(client().createIssue({ title: 'x', containerId: 'not a repository' })).rejects.toMatchObject({ code: 'PROVIDER' });
  });
});

describe('what GitHub refuses, and how the app hears it', () => {
  const answering = (...reply) => client({ fetch: async () => fixture.reply(...reply) }).whoAmI();
  const graphql = (type, message, path) => ({ data: null, errors: [{ type, message, path }] });

  test('a token it does not take', async () => {
    await expect(client({ secret: 'revoked' }).whoAmI()).rejects.toMatchObject({ code: 'AUTH' });
  });

  test('a token that cannot be a header is refused here, and never quoted', async () => {
    const fetch = jest.fn();
    const err = await client({ secret: 'ghp_sécret\nvalue', fetch }).whoAmI().catch((e) => e);
    expect(err.code).toBe('AUTH');
    expect(err.message).not.toContain('sécret');
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['the hour\'s points used up, as a 200', [200, graphql('RATE_LIMITED', 'API rate limit exceeded for user ID 1.'), {}], 60_000],
    ['a secondary limit, with its delay', [403, { message: 'You have exceeded a secondary rate limit.' }, { 'retry-after': '30' }], 30_000],
    ['a secondary limit that only says so', [403, { message: 'You have exceeded a secondary rate limit.' }, {}], 60_000],
    ['a 429', [429, { message: 'Too many requests' }, { 'retry-after': '5' }], 5_000],
  ])('%s', async (_label, reply, retryAfterMs) => {
    await expect(answering(...reply)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs });
  });

  test('a limit that gives its reset waits for it', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T09:00:00.000Z'));
    try {
      const reset = String(Date.parse('2026-12-20T09:10:00.000Z') / 1000);
      await expect(answering(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }))
        .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 600_000 });
    } finally {
      clock.mockRestore();
    }
  });

  test.each([
    ['by header', [403, { message: 'Forbidden' }, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' }]],
    ['in a GraphQL error', [200, graphql('FORBIDDEN', 'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.', ['viewer'])]],
  ])('single sign-on, %s: the token is good, it has to be authorized', async (_label, reply) => {
    await expect(answering(...reply)).rejects.toMatchObject({ code: 'PROVIDER', message: expect.stringMatching(/single sign-on.*Configure SSO/s) });
  });

  test.each([
    ['a 403', [403, { message: 'Resource not accessible by personal access token' }]],
    ['missing scopes', [200, graphql('INSUFFICIENT_SCOPES', 'Your token has not been granted the required scopes.', ['viewer'])]],
  ])('a missing permission, as %s, names the one to add', async (_label, reply) => {
    await expect(answering(...reply)).rejects.toMatchObject({ code: 'PROVIDER', message: expect.stringMatching(/Issues permission, read and write/) });
  });

  test('a server without that API is an address to fix, not a missing ticket', async () => {
    await expect(client({ server: 'https://git.acme.test', fetch: async () => fixture.reply(404, { message: 'Not Found' }) }).getIssue('ada/app#12'))
      .rejects.toMatchObject({ code: 'PROVIDER', message: expect.stringMatching(/no GitHub API at git\.acme\.test/) });
  });

  test('offline, and an error that quotes its request quotes nothing here', async () => {
    const fetch = async () => { throw Object.assign(new TypeError(`fetch failed: Authorization: Bearer ${fixture.secret}`), { cause: { code: 'ENOTFOUND' } }); };
    const err = await client({ fetch }).whoAmI().catch((e) => e);
    expect(err).toMatchObject({ code: 'NETWORK', message: 'github.com is unreachable (ENOTFOUND)' });
    expect(JSON.stringify({ ...err, cause: err.cause, stack: err.stack })).not.toContain(fixture.secret);
  });

  test('an HTML error page is GitHub\'s failure, by its status', async () => {
    const fetch = async () => ({ ...fixture.reply(502, null), json: async () => { throw new SyntaxError('<html>'); } });
    await expect(client({ fetch }).whoAmI()).rejects.toMatchObject({ code: 'PROVIDER', message: 'HTTP 502' });
  });

  test('one organization that refuses does not empty the list of the others', async () => {
    const partial = async (...args) => {
      const res = await fixture.fetch(...args);
      const body = await res.json();
      if (body.data?.search0) {
        body.data.search0.edges[0].node = null;
        body.errors = [{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement.', path: ['search0', 'edges', 0, 'node'] }];
      }
      return { ...res, json: async () => body };
    };
    const all = await keysOf({});
    const { issues } = await list({}, client({ fetch: partial }));
    expect(issues).toHaveLength(all.length - 1);
  });
});

describe('GitHub Enterprise', () => {
  test('where each kind of server answers', () => {
    expect(addressOf(null)).toEqual({ graphql: 'https://api.github.com/graphql', web: 'github.com' });
    expect(addressOf('https://git.acme.test:8443')).toEqual({ graphql: 'https://git.acme.test:8443/api/graphql', web: 'git.acme.test:8443' });
    expect(addressOf('https://api.acme.ghe.com')).toEqual({ graphql: 'https://api.acme.ghe.com/graphql', web: 'acme.ghe.com' });
  });

  test('the connection\'s server is the one asked, and part of who it is', async () => {
    const asked = [];
    const fetch = async (url, init) => { asked.push(url); return fixture.fetch('https://api.github.com/graphql', init); };
    const me = await client({ fetch, server: 'https://git.acme.test' }).whoAmI();
    expect(asked).toEqual(['https://git.acme.test/api/graphql']);
    // The same account number on github.com is another person.
    expect(me.workspace).toMatchObject({ id: 'git.acme.test/100', name: 'ada (git.acme.test)' });
    expect((await client().whoAmI()).workspace).toMatchObject({ id: 'github.com/100', name: 'ada' });
  });

  test('the server and the token page follow the GitHub settings', () => {
    expect(github.server()).toBeNull();
    expect(github.auth.helpUrl()).toBe('https://github.com/settings/tokens/new?scopes=repo&description=Claude%20Terminal');
    try {
      GitHubAuthService.configure({ githubApiUrl: 'https://git.acme.test:8443/api/v3' });
      expect(github.server()).toBe('https://git.acme.test:8443');
      expect(github.auth.helpUrl()).toMatch(/^https:\/\/git\.acme\.test:8443\/settings\/tokens\/new/);
    } finally {
      GitHubAuthService.configure({ githubApiUrl: 'https://api.github.com' });
    }
    expect(github.server()).toBeNull();
  });
});

describe('fromText', () => {
  const { fromText } = github.refs;

  test('the full form and an issue\'s address, once each, in the order they are read', () => {
    expect(fromText('Fix https://github.com/ada/site/issues/3, then ada/app#12 (see Ada/App#12).', [])).toEqual(['ada/site#3', 'ada/app#12']);
    expect(fromText('[acme/api.server#12]', [])).toEqual(['acme/api.server#12']);
    expect(fromText('github.com/ada/app/issues/12?x=1', [])).toEqual(['ada/app#12']);
  });

  test('a bare number is some repository\'s, and is not guessed', () => {
    for (const text of ['Fixes #123', 'app#12', 'feat/123-retry', 'PR #57: crash', 'see 123']) expect(fromText(text, [])).toEqual([]);
  });

  test('what only looks like one is left alone', () => {
    for (const text of [
      'https://github.com/ada/app/pull/12',
      'https://evilgithub.com/ada/app/issues/12',
      'https://gitlab.com/ada/app/issues/12',
      'src/ada/app#12', // a path
      'ada/app#12abc',
      'ada/app#1234567890',
      'color/hex#12f',
    ]) expect(fromText(text, [])).toEqual([]);
  });

  test('on the connection\'s own server, not on another', () => {
    const context = { server: 'https://git.acme.test' };
    expect(fromText('https://git.acme.test/ada/app/issues/12', [], context)).toEqual(['ada/app#12']);
    expect(fromText('https://github.com/ada/app/issues/12', [], context)).toEqual([]);
  });

  test('a long text is read up to the shared limit, quickly', () => {
    const started = Date.now();
    expect(fromText(`${'a/'.repeat(50_000)}#1 ${'x-'.repeat(50_000)}`, [])).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    for (const text of [null, undefined, 42, '']) expect(fromText(text, [])).toEqual([]);
  });
});

describe('fromToolCall: the official GitHub MCP server', () => {
  const call = (name, input, result) => github.refs.fromToolCall({ name: `mcp__github__${name}`, input, result });
  const at = { owner: 'ada', repo: 'app' };

  test('reading and writing an issue', () => {
    expect(call('issue_read', { ...at, method: 'get', issue_number: 12 })).toEqual([{ key: 'ada/app#12', action: 'read' }]);
    expect(call('get_issue', { ...at, issue_number: 12 })).toEqual([{ key: 'ada/app#12', action: 'read' }]);
    for (const [name, input] of [
      ['issue_write', { method: 'update', state: 'closed' }], ['add_issue_comment', { body: 'x' }], ['sub_issue_write', { method: 'add' }],
      ['update_issue_state', {}], ['update_issue', {}], ['assign_copilot_to_issue', {}],
    ]) expect(call(name, { ...at, issue_number: 12, ...input })).toEqual([{ key: 'ada/app#12', action: 'write' }]);
  });

  test('a creation is keyed by its own address in the result, not by one its text links to', () => {
    const made = [{ type: 'text', text: JSON.stringify({ id: '3000', url: 'https://github.com/ada/app/issues/15' }) }];
    expect(call('issue_write', { ...at, method: 'create', title: 'x' }, made)).toEqual([{ key: 'ada/app#15', action: 'create' }]);
    expect(call('create_issue', { ...at, title: 'x' }, { content: made })).toEqual([{ key: 'ada/app#15', action: 'create' }]);
    const older = JSON.stringify({ number: 15, body: 'Follows https://github.com/ada/app/issues/12', html_url: 'https://github.com/ada/app/issues/15' });
    expect(call('create_issue', { ...at, title: 'x' }, older)).toEqual([{ key: 'ada/app#15', action: 'create' }]);
    expect(call('issue_write', { ...at, method: 'create' }, 'Created https://github.com/acme/other/issues/1')).toEqual([]);
  });

  test('a creation the user still has to send creates nothing yet', () => {
    expect(call('issue_write', { ...at, method: 'create' }, 'A form was opened for the user. The issue is not created yet.')).toEqual([]);
  });

  test('lists, searches, pull requests, other servers and broken input name nothing', () => {
    expect(call('list_issues', at, '{"number":12}')).toEqual([]);
    expect(call('search_issues', { query: 'ada/app#12' })).toEqual([]);
    expect(call('pull_request_read', { ...at, pullNumber: 13 })).toEqual([]);
    expect(github.refs.fromToolCall({ name: 'mcp__linear__get_issue', input: { ...at, issue_number: 12 } })).toEqual([]);
    expect(github.refs.fromToolCall({ name: 'issue_read', input: { ...at, issue_number: 12 } })).toEqual([]);
    for (const input of [null, {}, { issue_number: 12 }, { ...at, issue_number: 'twelve' }, { owner: 'a b', repo: 'c', issue_number: 1 }]) {
      expect(call('issue_read', input)).toEqual([]);
    }
  });

  test('whatever name the server was added under', () => {
    for (const server of ['github', 'GitHub', 'plugin_github_github', 'claude_ai_GitHub']) {
      expect(github.refs.fromToolCall({ name: `mcp__${server}__issue_read`, input: { ...at, issue_number: 12 } })).toHaveLength(1);
    }
  });
});
