/**
 * @jest-environment node
 *
 * Archived sessions.
 *
 * Claude Code and the Agent SDK keep the archived mark beside a transcript,
 * in `<sessions dir>/<sessionId>/archived.json` (`{"archived":true,"at":...,
 * "by":"sdk"}`), and a prompt sent after `at` takes the session out of the
 * archive without touching that file. The listing reads both, locally and on
 * a remote host alike, leaves archived sessions out unless asked, and ranks
 * them apart so they never take the places of the others. Archiving goes
 * through the SDK locally (mocked here) and writes the same file on a host.
 */

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-session-archive-'));
global.__CT_TMP_HOME__ = TMP_HOME;

const mockHandlers = new Map();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel, fn) => mockHandlers.set(channel, fn), removeHandler: jest.fn() },
}));
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: () => global.__CT_TMP_HOME__,
}));

const claudeIpc = require('../../src/main/ipc/claude.ipc');
const { encodeProjectPath } = require('../../src/shared/session-dirs');
const remotePathLib = require('../../src/shared/remote-path');
const { createMemoryRemoteFs } = require('../helpers/memoryRemoteFs');

claudeIpc.registerClaudeHandlers();
const invoke = (channel, ...args) => mockHandlers.get(channel)({ sender: {} }, ...args);

const PROJECT = '/tmp/archive-project';
const DIR = path.join(TMP_HOME, '.claude', 'projects', encodeProjectPath(PROJECT));
const REMOTE_HOME = '/home/yanis';
const REMOTE_PATH = '/home/yanis/api';
const PROFILE = 'abcd1234';
const URI = `ssh-remote://${PROFILE}${REMOTE_PATH}`;
const REMOTE_DIR = `${REMOTE_HOME}/.claude/projects/${encodeProjectPath(REMOTE_PATH)}`;

const LIVE = 'aaaaaaaa-0000-4000-8000-000000000001';
const ARCHIVED = 'bbbbbbbb-0000-4000-8000-000000000002';
const WOKEN = 'cccccccc-0000-4000-8000-000000000003';
const UNARCHIVED = 'dddddddd-0000-4000-8000-000000000004';
const META_AFTER = 'eeeeeeee-0000-4000-8000-000000000005';

const T0 = Date.UTC(2026, 10, 1, 10, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

const user = (sid, at, text, extra = {}) => JSON.stringify({ type: 'user', uuid: `u-${at}`, sessionId: sid, timestamp: iso(at), message: { role: 'user', content: text }, ...extra });
const assistant = (sid, at) => JSON.stringify({ type: 'assistant', uuid: `a-${at}`, sessionId: sid, timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(240) }] } });
const toolResult = (sid, at) => JSON.stringify({ type: 'user', uuid: `r-${at}`, sessionId: sid, timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } });
const mark = (archived, atMs) => JSON.stringify({ archived, at: iso(atMs), by: 'sdk' });

/** Transcripts, and the archived marks beside them, by session id. */
const SESSIONS = {
  // Never archived
  [LIVE]: { lines: [user(LIVE, T0, 'live one'), assistant(LIVE, T0 + 1000)] },
  // Archived after its last prompt; a tool result and an answer after the mark
  // do not take it out of the archive
  [ARCHIVED]: {
    lines: [user(ARCHIVED, T0, 'archived one'), assistant(ARCHIVED, T0 + 1000), toolResult(ARCHIVED, T0 + 9000), assistant(ARCHIVED, T0 + 9500)],
    mark: mark(true, T0 + 5000),
  },
  // Archived, then a prompt was sent in it: no longer archived
  [WOKEN]: {
    lines: [user(WOKEN, T0, 'woken one'), assistant(WOKEN, T0 + 1000), user(WOKEN, T0 + 9000, 'again'), assistant(WOKEN, T0 + 9500)],
    mark: mark(true, T0 + 5000),
  },
  // Unarchived: the file says false
  [UNARCHIVED]: {
    lines: [user(UNARCHIVED, T0, 'unarchived one'), assistant(UNARCHIVED, T0 + 1000)],
    mark: mark(false, T0 + 5000),
  },
  // Only a meta line after the mark: still archived
  [META_AFTER]: {
    lines: [user(META_AFTER, T0, 'meta one'), assistant(META_AFTER, T0 + 1000), user(META_AFTER, T0 + 9000, '<caveat>', { isMeta: true })],
    mark: mark(true, T0 + 5000),
  },
};

const MTIMES = {};
Object.keys(SESSIONS).forEach((sid, i) => { MTIMES[sid] = 1790000000 + i * 60; });

function writeLocal() {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  for (const [sid, s] of Object.entries(SESSIONS)) {
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.writeFileSync(file, s.lines.join('\n') + '\n');
    fs.utimesSync(file, MTIMES[sid], MTIMES[sid]);
    if (s.mark) {
      fs.mkdirSync(path.join(DIR, sid), { recursive: true });
      fs.writeFileSync(path.join(DIR, sid, 'archived.json'), s.mark);
    }
  }
  claudeIpc.invalidateSessionsCache();
}

function memoryHost() {
  const mem = createMemoryRemoteFs();
  for (const [sid, s] of Object.entries(SESSIONS)) {
    mem.writeFile(`${REMOTE_DIR}/${sid}.jsonl`, s.lines.join('\n') + '\n', MTIMES[sid] * 1000);
    if (s.mark) mem.writeFile(`${REMOTE_DIR}/${sid}/archived.json`, s.mark, MTIMES[sid] * 1000);
  }
  return mem;
}

function useHost(remoteFs) {
  claudeIpc._setRemoteDeps({
    resolveTarget: async (uri) => {
      const { profileId, path: p } = remotePathLib.parse(uri);
      return { kind: 'remote', profileId, remotePath: p, host: 'yanis@build', uri };
    },
    getStatus: () => ({ state: 'connected', capabilities: { home: REMOTE_HOME } }),
    createFs: () => remoteFs,
    now: () => 0,
  });
}

const byId = (sessions) => Object.fromEntries(sessions.map(s => [s.sessionId, s]));
const withoutCwd = (sessions) => sessions.map(({ cwd, worktree, worktreeMissing, ...rest }) => rest);

beforeEach(writeLocal);
afterEach(() => {
  claudeIpc._setSessionSdk(null);
  claudeIpc._setRemoteDeps(null);
});
afterAll(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

describe('reading the archived state', () => {
  test('the mark file is parsed, and anything unusable reads as no mark', () => {
    expect(claudeIpc.parseArchiveRecord(mark(true, T0))).toEqual({ archived: true, atMs: T0 });
    expect(claudeIpc.parseArchiveRecord(mark(false, T0))).toEqual({ archived: false, atMs: T0 });
    for (const bad of [null, '', '{', '{"archived":"yes","at":"2026-01-01T00:00:00Z"}', '{"archived":true}', '{"archived":true,"at":"never"}']) {
      expect(claudeIpc.parseArchiveRecord(bad)).toBeNull();
    }
  });

  test('a prompt after the mark takes a session out of the archive, nothing else does', () => {
    const record = { archived: true, atMs: T0 };
    expect(claudeIpc.isArchivedNow(record, '')).toBe(true);
    expect(claudeIpc.isArchivedNow(record, iso(T0 - 1))).toBe(true);
    expect(claudeIpc.isArchivedNow(record, iso(T0 + 1))).toBe(false);
    expect(claudeIpc.isArchivedNow({ archived: false, atMs: T0 }, '')).toBe(false);
    expect(claudeIpc.isArchivedNow(null, '')).toBe(false);
  });

  test('the last prompt of a tail skips tool results, meta lines and compaction summaries', () => {
    const lines = [
      user(LIVE, T0, 'the prompt'),
      toolResult(LIVE, T0 + 1000),
      user(LIVE, T0 + 2000, '<caveat>', { isMeta: true }),
      user(LIVE, T0 + 3000, 'summary', { isCompactSummary: true }),
      assistant(LIVE, T0 + 4000),
    ];
    expect(claudeIpc.scanTitleLines(lines, { wantPrompt: true }).lastPromptAt).toBe(iso(T0));
    // Only asked for: the plain scan keeps its shape
    expect(claudeIpc.scanTitleLines(lines)).not.toHaveProperty('lastPromptAt');
  });
});

describe('the local listing', () => {
  test('leaves archived sessions out by default, as the CLI picker does', async () => {
    const ids = (await claudeIpc.getClaudeSessions(PROJECT)).map(s => s.sessionId).sort();
    expect(ids).toEqual([LIVE, WOKEN, UNARCHIVED].sort());
  });

  test('lists them when asked, flagged and after the others', async () => {
    const sessions = await claudeIpc.getClaudeSessions(PROJECT, { includeArchived: true });
    const map = byId(sessions);
    expect(map[ARCHIVED].archived).toBe(true);
    expect(map[META_AFTER].archived).toBe(true);
    expect(map[LIVE].archived).toBe(false);
    expect(map[WOKEN].archived).toBe(false);
    expect(map[UNARCHIVED].archived).toBe(false);
    const firstArchived = sessions.findIndex(s => s.archived);
    expect(sessions.slice(firstArchived).every(s => s.archived)).toBe(true);
  });

  test('archived sessions never take one of the fifty places', async () => {
    // Sixty newer sessions, all archived
    for (let i = 0; i < 60; i++) {
      const sid = `ffffffff-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const file = path.join(DIR, `${sid}.jsonl`);
      fs.writeFileSync(file, [user(sid, T0 + 20000 + i, `n ${i}`), assistant(sid, T0 + 20500 + i)].join('\n') + '\n');
      fs.mkdirSync(path.join(DIR, sid));
      fs.writeFileSync(path.join(DIR, sid, 'archived.json'), mark(true, T0 + 90000));
    }
    claudeIpc.invalidateSessionsCache();
    expect((await claudeIpc.getClaudeSessions(PROJECT)).map(s => s.sessionId).sort()).toEqual([LIVE, WOKEN, UNARCHIVED].sort());
    const all = await claudeIpc.getClaudeSessions(PROJECT, { includeArchived: true });
    expect(all.filter(s => !s.archived)).toHaveLength(3);
    expect(all.filter(s => s.archived)).toHaveLength(50);
  });

  test('the IPC listing passes includeArchived through and nothing else', async () => {
    expect((await invoke('claude-sessions', PROJECT)).some(s => s.sessionId === ARCHIVED)).toBe(false);
    expect((await invoke('claude-sessions', PROJECT, { includeArchived: true })).some(s => s.sessionId === ARCHIVED)).toBe(true);
  });
});

describe('archiving a local session through the SDK', () => {
  function sdkWritingMarks() {
    const write = (archived) => jest.fn(async (sid) => {
      fs.mkdirSync(path.join(DIR, sid), { recursive: true });
      fs.writeFileSync(path.join(DIR, sid, 'archived.json'), mark(archived, Date.now()));
    });
    return { archiveSession: write(true), unarchiveSession: write(false) };
  }

  test('archive and unarchive call the SDK with the project, and the listing follows at once', async () => {
    const sdk = sdkWritingMarks();
    claudeIpc._setSessionSdk(sdk);
    await claudeIpc.getClaudeSessions(PROJECT); // warm the cache

    expect(await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: LIVE, archived: true })).toEqual({ success: true, archived: true });
    expect(sdk.archiveSession).toHaveBeenCalledWith(LIVE, { dir: PROJECT });
    expect((await claudeIpc.getClaudeSessions(PROJECT)).map(s => s.sessionId)).not.toContain(LIVE);

    expect(await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: LIVE, archived: false })).toEqual({ success: true, archived: false });
    expect(sdk.unarchiveSession).toHaveBeenCalledWith(LIVE, { dir: PROJECT });
    expect((await claudeIpc.getClaudeSessions(PROJECT)).map(s => s.sessionId)).toContain(LIVE);
  });

  test('a session that is not in the project is refused before the SDK is asked', async () => {
    const sdk = sdkWritingMarks();
    claudeIpc._setSessionSdk(sdk);
    const res = await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: '99999999-0000-4000-8000-000000000009', archived: true });
    expect(res).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
    expect(sdk.archiveSession).not.toHaveBeenCalled();
  });

  test('SESSION_NOT_FOUND under the project directory retries by id alone, then is reported', async () => {
    const notFound = () => Object.assign(new Error('Session not found in project directory'), { code: 'SESSION_NOT_FOUND' });
    const sdk = { archiveSession: jest.fn().mockRejectedValueOnce(notFound()).mockResolvedValueOnce(undefined), unarchiveSession: jest.fn() };
    claudeIpc._setSessionSdk(sdk);
    expect(await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: LIVE, archived: true })).toEqual({ success: true, archived: true });
    expect(sdk.archiveSession.mock.calls).toEqual([[LIVE, { dir: PROJECT }], [LIVE]]);

    sdk.archiveSession = jest.fn().mockRejectedValue(notFound());
    expect(await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: LIVE, archived: true })).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
  });

  test('any other SDK failure comes back as an error, not a throw', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    claudeIpc._setSessionSdk({ archiveSession: jest.fn().mockRejectedValue(new Error('disk full')), unarchiveSession: jest.fn() });
    expect(await invoke('claude-set-session-archived', { projectPath: PROJECT, sessionId: LIVE, archived: true })).toEqual({ success: false, error: 'disk full' });
    console.error.mockRestore();
  });
});

describe('a remote project', () => {
  test('reads the same archived state as the local readers', async () => {
    useHost(memoryHost());
    const local = await claudeIpc.getClaudeSessions(PROJECT, { includeArchived: true });
    const remote = await claudeIpc.getClaudeSessions(URI, { includeArchived: true });
    expect(withoutCwd(remote)).toEqual(withoutCwd(local));
    expect((await claudeIpc.getClaudeSessions(URI)).map(s => s.sessionId).sort()).toEqual([LIVE, WOKEN, UNARCHIVED].sort());
  });

  test('archiving writes the mark file on the host, never the transcript', async () => {
    const mem = memoryHost();
    useHost(mem);
    const before = Buffer.from(mem.files.get(`${REMOTE_DIR}/${LIVE}.jsonl`).data);
    await claudeIpc.getClaudeSessions(URI); // warm the cache

    expect(await invoke('claude-set-session-archived', { projectPath: URI, sessionId: LIVE, archived: true })).toEqual({ success: true, archived: true });
    expect(mem.calls.mkdir).toEqual([`${REMOTE_DIR}/${LIVE}`]);
    const written = JSON.parse(mem.files.get(`${REMOTE_DIR}/${LIVE}/archived.json`).data.toString('utf8'));
    expect(written).toMatchObject({ archived: true, by: 'sdk' });
    expect(Date.parse(written.at)).toBeGreaterThan(T0);
    expect(mem.files.get(`${REMOTE_DIR}/${LIVE}.jsonl`).data.equals(before)).toBe(true);
    expect((await claudeIpc.getClaudeSessions(URI)).map(s => s.sessionId)).not.toContain(LIVE);

    expect(await invoke('claude-set-session-archived', { projectPath: URI, sessionId: LIVE, archived: false })).toEqual({ success: true, archived: false });
    expect((await claudeIpc.getClaudeSessions(URI)).map(s => s.sessionId)).toContain(LIVE);
  });

  test('an unknown or path-like id is not found, and nothing is written', async () => {
    const mem = memoryHost();
    useHost(mem);
    for (const sessionId of ['99999999-0000-4000-8000-000000000009', '../../.ssh/x']) {
      expect(await invoke('claude-set-session-archived', { projectPath: URI, sessionId, archived: true })).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
    }
    expect(mem.calls.mkdir).toEqual([]);
  });

  test('a host that is not connected is said as such', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    claudeIpc._setRemoteDeps({
      resolveTarget: async (uri) => ({ kind: 'remote', profileId: PROFILE, remotePath: REMOTE_PATH, host: 'yanis@build', uri }),
      getStatus: () => ({ state: 'reconnecting' }),
      createFs: () => { throw new Error('not reached'); },
      now: () => 0,
    });
    expect(await invoke('claude-set-session-archived', { projectPath: URI, sessionId: LIVE, archived: true })).toMatchObject({ success: false, disconnected: true, host: 'yanis@build' });
    console.error.mockRestore();
  });
});
