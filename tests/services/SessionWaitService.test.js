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

  test('a usage limit\'s reset never takes the place of a date someone chose, and gives way to one', async () => {
    const limit = { cliSessionId: 'c', until: '2026-12-09T20:00', kind: 'limit', auto: true, setBy: 'app' };
    expect(await service.set(limit)).toMatchObject({ success: true, wait: { kind: 'limit', setBy: 'app', auto: true } });
    // The session's own date next: the limit's "resume on its own" was not the user's choice
    expect(await service.set({ cliSessionId: 'c', until: '2026-12-16', setBy: 'session' })).toMatchObject({ success: true, wait: { kind: null, auto: false } });
    expect(await service.set(limit)).toEqual({ success: false, error: 'hasWait' });
    expect(onDisk().waits.c).toMatchObject({ kind: null, setBy: 'session' });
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

describe('scheduled jobs (shared/session-cron.js)', () => {
  const local = (d, h, m) => new Date(2026, 11, d, h, m).toISOString();

  test('kept by conversation beside the waits, with their next run, and broadcast with them', async () => {
    const a = await service.addCron({ cliSessionId: 'conv-a', cron: '0  9 16 12 *', prompt: 'Read the overnight report', recurring: false, projectId: 'p1', cwd: '/repo' });
    expect(a).toMatchObject({ success: true, job: { cliSessionId: 'conv-a', cron: '0 9 16 12 *', recurring: false, nextAt: local(16, 9, 0), dueAt: null, expiresAt: null } });
    expect(a.job.id).toMatch(/^[a-f0-9]{8}$/);
    const b = await service.addCron({ cliSessionId: 'conv-b', cron: '30 14 * * *', prompt: 'Poll the deploy' });
    expect(b.job).toMatchObject({ recurring: true, nextAt: local(9, 14, 30), expiresAt: new Date(NOW + 7 * 86400e3).toISOString() });
    expect((await service.listCrons()).map((j) => j.cliSessionId)).toEqual(['conv-b', 'conv-a']);
    // Ids are random hex: an all-digit one is an integer key, which JavaScript lists first.
    expect(Object.keys(onDisk().crons).sort()).toEqual([a.job.id, b.job.id].sort());
    expect(sent.at(-1)).toEqual({ channel: 'session-waits-changed', data: { waits: [], crons: [b.job, a.job] } });
  });

  test("a title goes on the conversation's jobs, with or without a wait: the name a closed tab comes back under", async () => {
    const a = await service.addCron({ cliSessionId: 'conv-a', cron: '0 9 16 12 *', prompt: 'Read the report', recurring: false });
    await service.addCron({ cliSessionId: 'conv-b', cron: '0 9 16 12 *', prompt: 'Other', recurring: false });
    expect(await service.update('conv-a', { title: 'Night checks' })).toEqual({ success: true, wait: null, crons: 1 });
    expect(onDisk().crons[a.job.id].title).toBe('Night checks');
    expect((await service.listCrons()).find((j) => j.cliSessionId === 'conv-b').title).toBeFalsy();
    // Nothing else of a job is touched, and a conversation with neither is still not found.
    expect(await service.update('conv-a', { title: 'Night checks' })).toEqual({ success: true, wait: null, crons: 0 });
    expect(await service.update('conv-a', { reason: 'x' })).toEqual({ success: false, error: 'notFound' });
    expect(await service.update('nobody', { title: 'x' })).toEqual({ success: false, error: 'notFound' });
  });

  test('refused: not a cron, one that never fires, a prompt missing, too many in one conversation', async () => {
    expect(await service.addCron({ cliSessionId: 'c', cron: 'every day', prompt: 'x' })).toEqual({ success: false, error: 'invalidCron' });
    expect(await service.addCron({ cliSessionId: 'c', cron: '0 9 31 2 *', prompt: 'x' })).toEqual({ success: false, error: 'never' });
    expect(await service.addCron({ cliSessionId: 'c', cron: '0 9 * * *', prompt: '  ' })).toEqual({ success: false, error: 'invalid' });
    for (let i = 0; i < 20; i++) await service.addCron({ cliSessionId: 'c', cron: `${i} 9 * * *`, prompt: 'x' });
    expect(await service.addCron({ cliSessionId: 'c', cron: '59 9 * * *', prompt: 'x' })).toEqual({ success: false, error: 'tooManyHere' });
    expect((await service.addCron({ cliSessionId: 'other', cron: '59 9 * * *', prompt: 'x' })).success).toBe(true);
  });

  test('due once on the clock, then a one-shot job is done and a recurring one moves to its next run', async () => {
    const once = (await service.addCron({ cliSessionId: 'c', cron: '0 13 9 12 *', prompt: 'once', recurring: false })).job;
    const loop = (await service.addCron({ cliSessionId: 'c', cron: '*/15 * * * *', prompt: 'loop' })).job;
    clock = new Date(2026, 11, 9, 13, 5).getTime();
    sent = [];
    await service.tick();
    const due = sent.filter((s) => s.channel === 'session-cron-due').map((s) => s.data.job);
    expect(due.map((j) => j.id).sort()).toEqual([once.id, loop.id].sort());
    sent = [];
    await service.tick();
    expect(sent.filter((s) => s.channel === 'session-cron-due')).toEqual([]);

    const stamp = due[0].dueAt;
    // An answer about another occurrence moves nothing.
    expect(await service.cronFired(loop.id, '2020-01-01T00:00:00.000Z')).toEqual({ success: false, error: 'notFound' });
    expect(await service.cronFired(once.id, stamp)).toEqual({ success: true, done: true });
    expect((await service.cronFired(loop.id, stamp)).job).toMatchObject({ nextAt: local(9, 13, 15), dueAt: null });
    expect((await service.listCrons()).map((j) => j.id)).toEqual([loop.id]);
  });

  test('a recurring job ends after its days, run owed or not', async () => {
    const loop = (await service.addCron({ cliSessionId: 'c', cron: '0 12 * * *', prompt: 'daily' })).job;
    // Missed every run for eight days: owed one, then gone instead of moving on.
    clock = NOW + 8 * 86400e3;
    await service.tick();
    const dueAt = (await service.listCrons())[0].dueAt;
    expect(dueAt).toBeTruthy();
    expect(await service.cronFired(loop.id, dueAt)).toEqual({ success: true, done: true });

    await service.addCron({ cliSessionId: 'c', cron: '0 0 1 1 *', prompt: 'new year' });
    clock += 8 * 86400e3;
    await service.tick();
    expect(await service.listCrons()).toEqual([]);
  });

  test('deleted only by its own conversation; moved with it when it is resumed under a new id', async () => {
    const job = (await service.addCron({ cliSessionId: 'conv-a', cron: '0 9 * * *', prompt: 'x' })).job;
    expect(await service.deleteCron(job.id, { cliSessionId: 'conv-b' })).toEqual({ success: false, error: 'notFound' });
    expect(await service.rekey('conv-a', 'conv-a2')).toMatchObject({ success: true, wait: null, crons: 1 });
    expect((await service.listCrons())[0].cliSessionId).toBe('conv-a2');
    expect((await service.deleteCron(job.id, { cliSessionId: 'conv-a2' })).success).toBe(true);
    expect(await service.listCrons()).toEqual([]);
  });

  test('a file from before jobs existed reads as none; jobs that are not a map block every write', async () => {
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, waits: {} }));
    expect(await service.listCrons()).toEqual([]);
    expect((await service.addCron({ cliSessionId: 'c', cron: '0 9 * * *', prompt: 'x' })).success).toBe(true);

    const other = createSessionWaitService({ storePath: path.join(dir, 'broken.json'), now: () => clock });
    fs.writeFileSync(path.join(dir, 'broken.json'), JSON.stringify({ version: 1, waits: {}, crons: [] }));
    await expect(other.addCron({ cliSessionId: 'c', cron: '0 9 * * *', prompt: 'x' })).rejects.toThrow(/crons are not a map/);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'broken.json'), 'utf8')).crons).toEqual([]);
  });
});
