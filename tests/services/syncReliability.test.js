/** @jest-environment node */
const fs = require('fs');
const path = require('path');
const os = require('os');
const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-sync-safety-'));
jest.mock('../../src/main/utils/paths', () => ({
  dataDir: mockDir, settingsFile: mockDir + '/settings.json', projectsFile: mockDir + '/projects.json', claudeDir: mockDir + '/.claude'
}));
const { SyncEngine } = require('../../src/main/services/SyncEngine');
let engine;
beforeEach(() => {
  jest.spyOn(os, 'homedir').mockReturnValue(mockDir);
  engine = new SyncEngine();
  engine._registerHandlers();
});
afterEach(() => { engine.stop(); jest.restoreAllMocks(); });
afterAll(() => fs.rmSync(mockDir, { recursive: true, force: true }));

test('MCP sync never exports environment/header values and retains machine-local credentials', async () => {
  const handler = engine._handlers.mcp;
  const config = { db: { command: 'node', env: { CT_DB_PASS_test: 'secret-one', DATABASE_URL: 'secret-uri', PATH: '/local' }, headers: { Authorization: 'bearer-local' } } };
  const safe = handler.sanitize(config);
  expect(JSON.stringify(safe)).not.toContain('secret-');
  expect(JSON.stringify(safe)).not.toContain('bearer-local');
  const file = path.join(mockDir, '.claude.json');
  fs.writeFileSync(file, JSON.stringify({ unrelated: true, mcpServers: config }));
  await handler.write({ db: { command: 'updated', env: { CT_DB_PASS_test: '***REDACTED***', NEW_SECRET: 'legacy-leak' }, headers: { Authorization: '***REDACTED***' } } });
  const saved = JSON.parse(fs.readFileSync(file));
  expect(saved.unrelated).toBe(true);
  expect(saved.mcpServers.db.env).toEqual(config.db.env);
  expect(saved.mcpServers.db.headers).toEqual(config.db.headers);
  expect(JSON.stringify(saved)).not.toContain('REDACTED');
  expect(JSON.stringify(saved)).not.toContain('legacy-leak');
});

test('an edit arriving during a slow push is drained before idle', async () => {
  engine._started = true;
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  engine._pushEntity = jest.fn().mockImplementationOnce(() => slow).mockResolvedValue(undefined);
  engine._pushQueue.add('settings');
  const pushing = engine._flushPushQueue();
  engine._pushQueue.add('projects');
  const concurrent = engine._flushPushQueue(); // shares the running drain
  finish();
  await Promise.all([pushing, concurrent]);
  expect(engine._pushEntity.mock.calls.map(([type]) => type)).toEqual(['settings', 'projects']);
  expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingPush: 0 });
});

test('failed pushes stay queued and retry successfully', async () => {
  jest.useFakeTimers();
  engine._started = true;
  engine._pushEntity = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  engine._pushQueue.add('settings');
  await engine._flushPushQueue();
  expect(engine.getStatus()).toMatchObject({ status: 'error', pendingPush: 1 });
  await jest.advanceTimersByTimeAsync(2000);
  expect(engine.getStatus()).toMatchObject({ status: 'idle', pendingPush: 0 });
  engine.stop();
  jest.useRealTimers();
});

test('a failed initial pull retains its error state', async () => {
  engine._startWatchers = jest.fn();
  engine._fetch = jest.fn().mockRejectedValue(new Error('offline'));
  await engine.start('https://example.test', 'test-key');
  expect(engine.getStatus().status).toBe('error');
});

test('the managed MCP keeps its local executable and native module paths', async () => {
  const file = path.join(mockDir, '.claude.json');
  const local = { command: '/local/electron', args: ['/local/mcp.js'], env: { NODE_PATH: '/local/native' } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'claude-terminal': local } }));
  const handler = engine._handlers.mcp;
  expect(await handler.read()).toEqual({});
  await handler.write({ 'claude-terminal': { command: '/other/machine' }, user: { command: 'custom' } });
  expect(JSON.parse(fs.readFileSync(file)).mcpServers['claude-terminal']).toEqual(local);
});

/**
 * A stand-in for the cloud API: `entities` is what the server holds, and every
 * request the engine makes goes through the same conflict rule the real server
 * applies (a clientHash is checked, no clientHash is accepted blindly).
 */
function fakeCloud(entities = {}) {
  const hash = data => require('crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const store = Object.fromEntries(Object.entries(entities).map(([type, data]) => [type, { data, hash: hash(data), updatedAt: 1000 }]));
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const calls = [];
  const fetch = jest.fn(async (urlPath, opts = {}) => {
    const type = urlPath.replace('/api/sync/entities/', '');
    if (urlPath === '/api/sync/manifest') {
      return json(200, { manifest: Object.fromEntries(Object.entries(store).map(([key, value]) => [key, { hash: value.hash, updatedAt: value.updatedAt }])) });
    }
    if (opts.method === 'PUT') {
      const { data, clientHash } = JSON.parse(opts.body);
      calls.push({ type, data, clientHash });
      if (clientHash !== undefined && store[type]?.hash !== clientHash) return json(409, { conflict: true, serverData: store[type] });
      store[type] = { data, hash: hash(data), updatedAt: 2000 };
      return json(200, { ok: true, hash: store[type].hash, updatedAt: store[type].updatedAt });
    }
    return store[type] ? json(200, store[type]) : json(404, {});
  });
  return { fetch, store, calls, pushed: () => calls.map(call => call.type) };
}

test('start() pushes what changed while the app was closed', async () => {
  // The watchers are the only other trigger, so an entity edited with the app
  // shut down never left the machine: 13 local agents sat behind an empty cloud
  // copy for eight months because start() only ever pulled.
  const cloud = fakeCloud({ agents: [] });
  engine._startWatchers = jest.fn();
  engine._registerHandlers = jest.fn(); // keep the stub below, beforeEach registered them
  engine._fetch = cloud.fetch;
  engine._handlers.agents.read = async () => [{ name: 'reviewer.md', format: 'file', content: 'review' }];
  // Both sides agree on the last sync, so nothing asks to be pulled: only an
  // initial push can notice that the local copy moved since.
  fs.writeFileSync(path.join(mockDir, 'sync-meta.json'), JSON.stringify({
    agents: { lastSyncedHash: cloud.store.agents.hash, lastSyncedAt: 1000 },
  }));

  await engine.start('https://example.test', 'test-key');

  expect(cloud.pushed()).toContain('agents');
  expect(cloud.store.agents.data).toEqual([{ name: 'reviewer.md', format: 'file', content: 'review' }]);
  expect(engine.getConflicts()).toEqual([]);
});

test('a first push never overwrites a cloud copy this machine has not synced', async () => {
  // The server only checks for a conflict when handed a clientHash, and a
  // machine with no sync meta has none to send.
  const cloud = fakeCloud({ skills: [{ name: 'cloud-skill', format: 'directory', content: 'theirs', files: {} }] });
  engine._started = true;
  engine._fetch = cloud.fetch;
  engine._handlers.skills.read = async () => [{ name: 'local-skill', format: 'directory', content: 'ours', files: {} }];

  await engine._pushEntity('skills');

  expect(cloud.pushed()).toEqual([]);
  expect(cloud.store.skills.data).toEqual([{ name: 'cloud-skill', format: 'directory', content: 'theirs', files: {} }]);
  expect(engine.getConflicts()).toMatchObject([{ entityType: 'skills' }]);
});

test('an empty local store neither pushes over the cloud nor raises a conflict', async () => {
  // Setting up a second machine: there is nothing here to lose, so the pull
  // applies the cloud copy and the push stays out of the way.
  const cloud = fakeCloud({ skills: [{ name: 'cloud-skill', format: 'directory', content: 'theirs', files: {} }] });
  engine._started = true;
  engine._fetch = cloud.fetch;
  engine._handlers.skills.read = async () => [];

  await engine._pushEntity('skills');
  expect(cloud.pushed()).toEqual([]);
  expect(engine.getConflicts()).toEqual([]);

  const written = [];
  engine._handlers.skills.write = async data => written.push(data);
  await engine._pullEntity('skills');
  expect(written).toEqual([cloud.store.skills.data]);
});

test('a first pull with data on both sides is a conflict, not a silent revert', async () => {
  const cloud = fakeCloud({ skills: [{ name: 'cloud-skill', format: 'directory', content: 'theirs', files: {} }] });
  engine._started = true;
  engine._fetch = cloud.fetch;
  engine._handlers.skills.read = async () => [{ name: 'local-skill', format: 'directory', content: 'ours', files: {} }];
  engine._handlers.skills.write = jest.fn();

  await engine._pullEntity('skills');

  expect(engine._handlers.skills.write).not.toHaveBeenCalled();
  expect(engine.getConflicts()).toMatchObject([{ entityType: 'skills' }]);
});

test('one unreadable entity names itself and does not stop the others', async () => {
  // A single bundle that threw used to abort the pull of every entity after it,
  // and said so only in console.error.
  const cloud = fakeCloud({ skills: ['cloud'], memory: 'cloud memory' });
  engine._started = true;
  engine._fetch = cloud.fetch;
  engine._handlers.skills.read = async () => { throw new Error('Sync refuses symbolic links'); };
  const written = [];
  engine._handlers.memory.write = async data => written.push(data);

  await engine.pullAll();

  expect(written).toEqual(['cloud memory']);
  expect(engine.getStatus()).toMatchObject({
    status: 'error',
    entityErrors: { skills: 'Sync refuses symbolic links' },
  });
});

test('an entity this relay rejects is parked, named, and not retried', async () => {
  // An older relay only knows the nine entity types it shipped with. Retrying
  // its 400 at the debounce interval would spin for the life of the process.
  jest.useFakeTimers();
  engine._started = true;
  engine._handlers.knowledge.read = async () => ({ index: { version: 1 }, files: {}, deletedFiles: [] });
  engine._fetch = jest.fn(async () => ({ ok: false, status: 400, json: async () => ({}), text: async () => 'Invalid entity type: knowledge' }));

  engine._pushQueue.add('knowledge');
  await engine._flushPushQueue();

  expect(engine.getStatus()).toMatchObject({
    status: 'error',
    pendingPush: 0,
    entityErrors: { knowledge: expect.stringContaining('redeploy') },
  });
  const made = engine._fetch.mock.calls.length;
  await jest.advanceTimersByTimeAsync(60000);
  expect(engine._fetch.mock.calls.length).toBe(made);

  // The entities the relay does know are still offered; the parked one is not
  // asked about again.
  await engine.pushAll();
  const after = engine._fetch.mock.calls.slice(made).map(([url]) => url);
  expect(after).not.toContain('/api/sync/entities/knowledge');
  expect(after).toContain('/api/sync/entities/skills');
  engine.stop();
  jest.useRealTimers();
});

test('a push that keeps failing backs off instead of spinning every two seconds', async () => {
  jest.useFakeTimers();
  engine._started = true;
  engine._pushEntity = jest.fn().mockRejectedValue(new Error('offline'));
  engine._pushQueue.add('settings');

  await engine._flushPushQueue();
  expect(engine._pushEntity).toHaveBeenCalledTimes(1);

  // First retry is still immediate, so a transient failure recovers at once.
  await jest.advanceTimersByTimeAsync(2000);
  expect(engine._pushEntity).toHaveBeenCalledTimes(2);

  // The second is not: four seconds, not two.
  await jest.advanceTimersByTimeAsync(2000);
  expect(engine._pushEntity).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(2000);
  expect(engine._pushEntity).toHaveBeenCalledTimes(3);

  engine.stop();
  jest.useRealTimers();
});

test('stop() leaves nothing armed', async () => {
  // Suppression timers used to outlive the engine by their full duration, so a
  // sync stopped mid-pull kept a handle for three seconds after shutdown.
  engine._started = true;
  engine._suppressPath('/tmp/whatever.json');
  expect(engine._suppressTimers.size).toBe(1);
  engine.stop();
  expect(engine._suppressTimers.size).toBe(0);
  expect(engine._suppressPaths.size).toBe(0);
});
