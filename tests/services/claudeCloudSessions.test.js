/**
 * The claude.ai/code session list (ClaudeCloudSessionsService).
 *
 * The endpoint is the one the CLI's own `--teleport` picker reads, and it is
 * not documented, so these tests pin down two things: the shape this app
 * relies on (`data`, `next_cursor`, the row fields), and that every way it can
 * fail comes back as a `reason` rather than a throw. A sessions dialog that
 * throws because claude.ai is down is a dialog the user cannot use for their
 * local sessions either.
 *
 * The rows below are shaped after a real response (ids, field names, the
 * `bridge` environment kind), with made-up titles and repositories.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cloud = require('../../src/main/services/ClaudeCloudSessionsService');

function row(overrides = {}) {
  return {
    id: 'session_01AAA',
    title: 'Fix the flaky upload test',
    status: 'idle',
    environment_kind: 'anthropic_cloud',
    worker_status: 'idle',
    created_at: '2026-12-01T10:00:00Z',
    last_event_at: '2026-12-02T10:00:00Z',
    config: {
      sources: [{ type: 'git_repository', url: 'https://github.com/Acme/Widgets', revision: 'main' }],
      outcomes: [{ git_info: { repo: 'Acme/Widgets', host: 'github.com', branches: ['claude/fix-upload-test'] } }],
    },
    ...overrides,
  };
}

function page(data, next_cursor = null) {
  return { status: 200, json: { data, next_cursor } };
}

afterEach(() => cloud._setTransport({}));

describe('repoSlugFromUrl', () => {
  it.each([
    ['https://github.com/Acme/Widgets', 'acme/widgets'],
    ['https://github.com/Acme/Widgets.git', 'acme/widgets'],
    ['https://github.com/acme/widgets/', 'acme/widgets'],
    ['git@github.com:Acme/Widgets.git', 'acme/widgets'],
    ['ssh://git@github.com/Acme/Widgets.git', 'acme/widgets'],
  ])('%s is %s', (url, slug) => {
    expect(cloud.repoSlugFromUrl(url)).toBe(slug);
  });

  it('keeps another host as a prefix, so an Enterprise repository never matches a github.com one', () => {
    expect(cloud.repoSlugFromUrl('https://git.corp.example/Acme/Widgets')).toBe('git.corp.example/acme/widgets');
    expect(cloud.repoSlugFromUrl('git@git.corp.example:Acme/Widgets.git')).toBe('git.corp.example/acme/widgets');
  });

  it('is null for what is not a repository URL', () => {
    for (const url of ['', null, 'not a url', 'https://github.com/acme', 'https://github.com/a/b/c', '/local/path']) {
      expect(cloud.repoSlugFromUrl(url)).toBeNull();
    }
  });
});

describe('normalizeSession', () => {
  it('keeps what the rows need, and a claude.ai link built from the id', () => {
    expect(cloud.normalizeSession(row())).toEqual({
      id: 'session_01AAA',
      title: 'Fix the flaky upload test',
      activity: 'idle',
      repo: 'acme/widgets',
      repoUrl: 'https://github.com/Acme/Widgets',
      branch: 'claude/fix-upload-test',
      createdAt: '2026-12-01T10:00:00Z',
      lastActivityAt: '2026-12-02T10:00:00Z',
      environmentKind: 'anthropic_cloud',
      url: 'https://claude.ai/code/session_01AAA',
    });
  });

  it('links a `cse_` session by its `session_` name, the one the CLI prints and claude.ai serves', () => {
    expect(cloud.normalizeSession(row({ id: 'cse_01Svkq' })).url).toBe('https://claude.ai/code/session_01Svkq');
  });

  it('keeps a session started with `claude --cloud` from a checkout, which has no repository (a git bundle)', () => {
    // Shape of a real row (2026-12-11): sources and outcomes both empty.
    const s = cloud.normalizeSession(row({ id: 'cse_01Bundle', config: { origin: 'claude_code_cli', sources: [], outcomes: [] } }));
    expect(s).toMatchObject({ id: 'cse_01Bundle', repo: null, branch: null });
  });

  it('falls back to the outcome for the repository and to the revision for the branch', () => {
    const fromOutcome = cloud.normalizeSession(row({ config: { outcomes: [{ git_info: { repo: 'Acme/Gadgets', branches: [] } }] } }));
    expect(fromOutcome.repo).toBe('acme/gadgets');
    expect(fromOutcome.branch).toBeNull();

    const fromSource = cloud.normalizeSession(row({ config: { sources: [{ type: 'git_repository', url: 'https://github.com/Acme/Widgets', revision: 'dev' }] } }));
    expect(fromSource.branch).toBe('dev');
  });

  it('reads running and waiting from the worker status', () => {
    expect(cloud.normalizeSession(row({ worker_status: 'running' })).activity).toBe('running');
    expect(cloud.normalizeSession(row({ worker_status: 'requires_action' })).activity).toBe('waiting');
  });

  it('a session with no repository is kept, with nowhere to continue it', () => {
    const s = cloud.normalizeSession(row({ config: {} }));
    expect(s.repo).toBeNull();
    expect(s.repoUrl).toBeNull();
  });

  it('drops what the CLI picker drops: archived, Remote Control mirrors, pool placeholders', () => {
    expect(cloud.normalizeSession(row({ status: 'archived' }))).toBeNull();
    expect(cloud.normalizeSession(row({ environment_kind: 'bridge' }))).toBeNull();
    expect(cloud.normalizeSession(row({ title: '__warming__' }))).toBeNull();
    expect(cloud.normalizeSession(row({ title: 'x __CBU_POOLED__ y' }))).toBeNull();
    expect(cloud.normalizeSession(row({ title: '   ' }))).toBeNull();
  });

  it('drops an id the CLI would not accept, since it ends up on a command line', () => {
    for (const id of ['session_a;rm', '0f1e2d3c-aaaa', 'session_', 42]) {
      expect(cloud.normalizeSession(row({ id }))).toBeNull();
    }
  });
});

describe('listSessions', () => {
  it('sends the token and the API version the endpoint insists on', async () => {
    const get = jest.fn(async () => page([row()]));
    cloud._setTransport({ get, readToken: async () => 'tok' });

    const res = await cloud.listSessions();

    expect(res.ok).toBe(true);
    expect(res.sessions.map(s => s.id)).toEqual(['session_01AAA']);
    expect(get).toHaveBeenCalledWith('/v1/code/sessions?limit=100', 'tok');
  });

  it('follows the cursor, drops duplicates and sorts by last activity', async () => {
    const get = jest.fn()
      .mockResolvedValueOnce(page([row({ id: 'session_old', last_event_at: '2026-11-01T00:00:00Z' })], 'c/2'))
      .mockResolvedValueOnce(page([row({ id: 'session_new', last_event_at: '2026-12-05T00:00:00Z' }), row({ id: 'session_old' })]));
    cloud._setTransport({ get, readToken: async () => 'tok' });

    const res = await cloud.listSessions();

    expect(get.mock.calls[1][0]).toBe('/v1/code/sessions?limit=100&cursor=c%2F2');
    expect(res.sessions.map(s => s.id)).toEqual(['session_new', 'session_old']);
    expect(res.truncated).toBe(false);
  });

  it('stops after a bounded number of pages and says the list is cut', async () => {
    let n = 0;
    const get = jest.fn(async () => page([row({ id: `session_p${n++}` })], 'more'));
    cloud._setTransport({ get, readToken: async () => 'tok' });

    const res = await cloud.listSessions();

    expect(get).toHaveBeenCalledTimes(5);
    expect(res.truncated).toBe(true);
  });

  it('reports each failure as a reason, never a throw', async () => {
    cloud._setTransport({ get: jest.fn(), readToken: async () => null });
    await expect(cloud.listSessions()).resolves.toEqual({ ok: false, reason: 'signed_out' });

    cloud._setTransport({ get: jest.fn(), readToken: async () => { throw new Error('keychain'); } });
    await expect(cloud.listSessions()).resolves.toEqual({ ok: false, reason: 'signed_out' });

    cloud._setTransport({ get: async () => ({ status: 401, json: {} }), readToken: async () => 'tok' });
    await expect(cloud.listSessions()).resolves.toMatchObject({ ok: false, reason: 'unauthorized' });

    cloud._setTransport({ get: async () => ({ status: 400, json: { error: { type: 'invalid_request_error' } } }), readToken: async () => 'tok' });
    await expect(cloud.listSessions()).resolves.toMatchObject({ ok: false, reason: 'unavailable', status: 400 });

    cloud._setTransport({ get: async () => ({ status: 200, json: { sessions: [] } }), readToken: async () => 'tok' });
    await expect(cloud.listSessions()).resolves.toMatchObject({ ok: false, reason: 'unavailable' });

    cloud._setTransport({ get: async () => { throw new Error('ECONNRESET'); }, readToken: async () => 'tok' });
    await expect(cloud.listSessions()).resolves.toEqual({ ok: false, reason: 'network' });
  });

  it('reuses the last minute\'s answer per account, unless forced', async () => {
    const get = jest.fn(async () => page([row()]));
    const readToken = jest.fn(async () => 'tok');
    cloud._setTransport({ get, readToken });

    await cloud.listSessions({ accountId: 'a' });
    await cloud.listSessions({ accountId: 'a' });
    expect(get).toHaveBeenCalledTimes(1);

    await cloud.listSessions({ accountId: 'b' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(readToken).toHaveBeenLastCalledWith('b', false);

    await cloud.listSessions({ accountId: 'a', force: true });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('never caches a failure', async () => {
    const get = jest.fn()
      .mockResolvedValueOnce({ status: 503, json: null })
      .mockResolvedValueOnce(page([row()]));
    cloud._setTransport({ get, readToken: async () => 'tok' });

    expect((await cloud.listSessions()).ok).toBe(false);
    expect((await cloud.listSessions()).ok).toBe(true);
  });
});

describe('repoSlugsByPath', () => {
  it('matches every remote of a checkout, and skips what is not a git repository', async () => {
    const remotes = jest.fn(async (p) => {
      if (p === '/work/widgets') {
        return [
          { name: 'origin', fetchUrl: 'git@github.com:me/widgets.git', pushUrl: 'git@github.com:me/widgets.git' },
          { name: 'upstream', fetchUrl: 'https://github.com/Acme/Widgets', pushUrl: '' },
        ];
      }
      throw new Error('not a git repository');
    });
    cloud._setTransport({ remotes });

    const out = await cloud.repoSlugsByPath(['/work/widgets', '/work/notes', '/work/widgets', '', null]);

    expect(out).toEqual({ '/work/widgets': ['me/widgets', 'acme/widgets'] });
    expect(remotes).toHaveBeenCalledTimes(2);
  });
});

describe('the local copy of a teleported session', () => {
  let tmp;
  let sessionsDir;
  const write = (id, text) => fs.writeFileSync(path.join(sessionsDir, `${id}.jsonl`), text);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-cloud-links-'));
    sessionsDir = path.join(tmp, 'sessions');
    fs.mkdirSync(sessionsDir);
    cloud._setTransport({
      dirsFor: () => [{ dir: sessionsDir, missing: false }, { dir: path.join(tmp, 'gone'), missing: true }],
      linksFile: path.join(tmp, 'cloud-session-links.json'),
    });
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

  it('lists ids from the directory alone, and says which new transcript came from the cloud session', async () => {
    write('11111111-aaaa', '{"type":"user"}\n');
    expect(await cloud.localSessions('/p')).toEqual({ ids: ['11111111-aaaa'], fresh: [] });

    // What a real copy holds: the claude.ai URL in a remote_session_change attachment.
    write('22222222-bbbb', '{"type":"attachment","attachment":{"type":"remote_session_change","url":"https://claude.ai/code/session_01Svkq"}}\n');
    write('33333333-cccc', '{"type":"user","message":{"content":"unrelated"}}\n');
    write('not-a-session', '{}');
    const res = await cloud.localSessions('/p', { exclude: ['11111111-aaaa'], cloudId: 'cse_01Svkq' });

    expect(res.ids.sort()).toEqual(['11111111-aaaa', '22222222-bbbb', '33333333-cccc']);
    expect(res.fresh.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: '22222222-bbbb', fromCloud: true },
      { id: '33333333-cccc', fromCloud: false },
    ]);
  });

  it('remembers a link, and reports it only while the local copy exists', async () => {
    write('22222222-bbbb', '{}');
    await expect(cloud.linkSession({ cloudId: 'cse_01Svkq', localSessionId: '22222222-bbbb', projectPath: '/p' })).resolves.toEqual({ ok: true });
    expect(cloud.liveLinks()).toEqual({ cse_01Svkq: { localSessionId: '22222222-bbbb', projectPath: '/p' } });

    fs.unlinkSync(path.join(sessionsDir, '22222222-bbbb.jsonl'));
    expect(cloud.liveLinks()).toEqual({});
  });

  it('keeps every link when two land together', async () => {
    write('22222222-bbbb', '{}');
    write('33333333-cccc', '{}');
    await Promise.all([
      cloud.linkSession({ cloudId: 'cse_01A', localSessionId: '22222222-bbbb', projectPath: '/p' }),
      cloud.linkSession({ cloudId: 'cse_01B', localSessionId: '33333333-cccc', projectPath: '/p' }),
    ]);
    expect(Object.keys(cloud.liveLinks()).sort()).toEqual(['cse_01A', 'cse_01B']);
  });

  it('refuses to write over a links file it cannot read', async () => {
    const file = path.join(tmp, 'cloud-session-links.json');
    fs.writeFileSync(file, '{"version":1,"links":{"cse_01A":');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await cloud.linkSession({ cloudId: 'cse_01B', localSessionId: '22222222-bbbb', projectPath: '/p' });

    expect(res.ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":1,"links":{"cse_01A":');
    expect(cloud.liveLinks()).toEqual({});
    warn.mockRestore();
  });

  it('rejects ids that are not what they claim to be', async () => {
    for (const bad of [
      { cloudId: 'session_a;b', localSessionId: '22222222-bbbb', projectPath: '/p' },
      { cloudId: 'cse_01A', localSessionId: '../etc/passwd', projectPath: '/p' },
      { cloudId: 'cse_01A', localSessionId: '22222222-bbbb', projectPath: '' },
    ]) {
      expect((await cloud.linkSession(bad)).ok).toBe(false);
    }
  });
});
