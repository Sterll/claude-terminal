/**
 * Conversations on hold until a date (src/main/services/SessionWaitService.js):
 * kept per conversation in session-waits.json, marked due once by the clock,
 * and never written over when the file cannot be read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionWaitService } = require('../../src/main/services/SessionWaitService');

const NOW = new Date(2026, 11, 9, 12, 0).getTime();

let dir;
let storePath;
let clock;
let sent;
let service;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-waits-'));
  storePath = path.join(dir, 'session-waits.json');
  clock = NOW;
  sent = [];
  service = createSessionWaitService({ storePath, now: () => clock, broadcast: (channel, data) => sent.push({ channel, data }) });
});

afterEach(() => {
  service.stop();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const onDisk = () => JSON.parse(fs.readFileSync(storePath, 'utf8'));

describe('setting a wait', () => {
  test('stored by conversation, broadcast, and read back soonest first', async () => {
    const a = await service.set({ cliSessionId: 'conv-a', until: '2026-12-16', reason: 'window closes', prompt: 'Review v2', projectId: 'p1', cwd: '/repo', setBy: 'user' });
    expect(a).toMatchObject({ success: true, wait: { cliSessionId: 'conv-a', reason: 'window closes', auto: false, setBy: 'user' } });
    await service.set({ cliSessionId: 'conv-b', until: '2026-12-10T10:00', setBy: 'user', auto: true });
    expect((await service.list()).map((w) => w.cliSessionId)).toEqual(['conv-b', 'conv-a']);
    expect(onDisk()).toMatchObject({ version: 1, waits: { 'conv-a': { prompt: 'Review v2' }, 'conv-b': { auto: true } } });
    expect(sent.filter((s) => s.channel === 'session-waits-changed')).toHaveLength(2);
  });

  test('a date that is not one, past, or a year away is refused and nothing is written', async () => {
    expect(await service.set({ cliSessionId: 'c', until: 'soon', setBy: 'user' })).toEqual({ success: false, error: 'invalid' });
    expect(await service.set({ cliSessionId: 'c', until: '2026-12-01', setBy: 'user' })).toEqual({ success: false, error: 'past' });
    expect(await service.set({ cliSessionId: 'c', until: '2028-01-01', setBy: 'user' })).toEqual({ success: false, error: 'tooFar' });
    expect(fs.existsSync(storePath)).toBe(false);
  });

  test('a session moving its own date keeps the user\'s choice to resume on its own', async () => {
    await service.set({ cliSessionId: 'c', until: '2026-12-16', setBy: 'user', auto: true });
    const moved = await service.set({ cliSessionId: 'c', until: '2026-12-18', setBy: 'session', auto: false });
    expect(moved.wait).toMatchObject({ auto: true, setBy: 'session' });
    // A new wait from a session starts asking.
    expect((await service.set({ cliSessionId: 'd', until: '2026-12-18', setBy: 'session', auto: true })).wait.auto).toBe(false);
  });
});

describe('changing, lifting and following a wait', () => {
  test('update changes what it says, never its date; clear removes it', async () => {
    await service.set({ cliSessionId: 'c', until: '2026-12-16', setBy: 'user' });
    const updated = await service.update('c', { auto: true, reason: 'new reason', at: '2030-01-01T00:00:00Z' });
    expect(updated.wait).toMatchObject({ auto: true, reason: 'new reason' });
    expect(updated.wait.at).toBe(new Date(2026, 11, 16, 9).toISOString());
    expect(await service.update('missing', { auto: true })).toEqual({ success: false, error: 'notFound' });
    expect(await service.clear('c')).toEqual({ success: true, cleared: true });
    expect(await service.clear('c')).toEqual({ success: true, cleared: false });
    expect(onDisk().waits).toEqual({});
  });

  test('a conversation resumed under a new id keeps its wait', async () => {
    await service.set({ cliSessionId: 'old', until: '2026-12-16', setBy: 'user' });
    expect((await service.rekey('old', 'new')).wait.cliSessionId).toBe('new');
    expect(Object.keys(onDisk().waits)).toEqual(['new']);
  });
});

describe('the clock', () => {
  test('a wait comes due once, on disk before anyone is told', async () => {
    await service.set({ cliSessionId: 'c', until: '2026-12-09T12:05', setBy: 'user' });
    expect(await service.tick()).toEqual([]);
    clock = NOW + 6 * 60 * 1000;
    sent.length = 0;
    const due = await service.tick();
    expect(due).toHaveLength(1);
    expect(onDisk().waits.c.dueAt).toBe(new Date(clock).toISOString());
    expect(sent.map((s) => s.channel)).toEqual(['session-waits-changed', 'session-wait-due']);
    expect(await service.tick()).toEqual([]);
  });

  test('a wait that came due while the app was closed is due at the first check of the next launch', async () => {
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, waits: { c: { cliSessionId: 'c', at: new Date(NOW - 3600e3).toISOString() } } }));
    const due = await service.tick();
    expect(due.map((w) => w.cliSessionId)).toEqual(['c']);
  });
});

describe('a file that cannot be read', () => {
  test('is left alone: every write is refused rather than starting from empty', async () => {
    fs.writeFileSync(storePath, '{"version":1,"waits":{"c":');
    await expect(service.set({ cliSessionId: 'd', until: '2026-12-16', setBy: 'user' })).rejects.toThrow(/Refusing to modify session-waits.json/);
    await expect(service.tick()).rejects.toThrow(/Refusing/);
    expect(fs.readFileSync(storePath, 'utf8')).toBe('{"version":1,"waits":{"c":');
  });

  test('an absent file is an empty list', async () => {
    expect(await service.list()).toEqual([]);
  });
});
