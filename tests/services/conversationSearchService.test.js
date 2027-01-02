/**
 * @jest-environment node
 *
 * The search across conversations between the windows and its index: the
 * service that owns the worker thread (ConversationSearchService.js) and what
 * the worker answers (utils/conversationIndexWorker.js).
 *
 * The service runs against a worker played by the test, the worker against an
 * index played by the test, and one test runs the two for real, thread
 * included, on transcripts of its own.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Worker } = require('worker_threads');

jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle: jest.fn() } }), { virtual: true });

const { ConversationSearchService } = require('../../src/main/services/ConversationSearchService');
const { serve } = require('../../src/main/utils/conversationIndexWorker');
const T = require('../helpers/transcripts');

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('the service', () => {
  let workers; let sent; let service;

  function fakeWorker() {
    const worker = new EventEmitter();
    worker.asked = [];
    worker.postMessage = (message) => worker.asked.push(message);
    worker.terminate = jest.fn();
    worker.answer = (i, result) => worker.emit('message', { id: worker.asked[i].id, result });
    workers.push(worker);
    return worker;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    workers = [];
    sent = [];
    service = new ConversationSearchService({ createWorker: fakeWorker, broadcast: (p) => sent.push(p), idleMs: 1000 });
  });
  afterEach(() => {
    service.destroy();
    jest.useRealTimers();
    console.warn.mockRestore();
  });

  test('no worker before somebody searches', () => {
    expect(workers).toHaveLength(0);
  });

  test('each answer goes to the question it answers, whatever the order', async () => {
    const first = service.search({ query: 'one' });
    const second = service.search({ query: 'two' });
    expect(workers).toHaveLength(1);
    workers[0].answer(1, { terms: ['two'] });
    workers[0].answer(0, { terms: ['one'] });
    expect(await first).toEqual({ terms: ['one'] });
    expect(await second).toEqual({ terms: ['two'] });
  });

  test('what the renderer sends is bounded, and nothing else of it goes through', () => {
    service.search({ query: 'x'.repeat(2000), projectId: { path: '/etc' }, days: -3, path: '/etc', limit: 1e9 }).catch(() => {});
    service.search({ query: 'x', projectId: 'p1', days: 7 }).catch(() => {});
    const [a, b] = workers[0].asked;
    expect(a.request).toEqual({ query: 'x'.repeat(500), projectId: null, days: 0 });
    expect(b.request).toEqual({ query: 'x', projectId: 'p1', days: 7 });
  });

  test('progress goes to the windows', () => {
    service.open().catch(() => {});
    workers[0].emit('message', { progress: { building: true, percent: 12 } });
    expect(sent).toEqual([{ building: true, percent: 12 }]);
  });

  test('an error of the index fails its question only', async () => {
    const asked = service.search({ query: 'one' });
    workers[0].emit('message', { id: workers[0].asked[0].id, error: 'denied' });
    await expect(asked).rejects.toThrow('denied');
    service.search({ query: 'two' }).catch(() => {});
    expect(workers).toHaveLength(1);
  });

  test('a worker that dies fails what it was asked, says so, and the next search starts another', async () => {
    const asked = service.search({ query: 'one' });
    workers[0].emit('error', new Error('out of memory'));
    await expect(asked).rejects.toThrow('out of memory');
    expect(sent).toEqual([{ building: false, failed: true }]);

    const again = service.search({ query: 'two' });
    expect(workers).toHaveLength(2);
    workers[0].emit('exit', 1); // the end of the first is not that of the second
    workers[1].answer(0, { terms: ['two'] });
    expect(await again).toEqual({ terms: ['two'] });
  });

  test('a worker that cannot start is an error for the question, not for the app', async () => {
    service = new ConversationSearchService({ createWorker: () => { throw new Error('no thread'); }, broadcast: () => {} });
    await expect(service.search({ query: 'one' })).rejects.toThrow('no thread');
  });

  test('it ends once nobody has searched for a while, never on a question still asked', async () => {
    const asked = service.search({ query: 'one' });
    jest.advanceTimersByTime(1500);
    expect(workers[0].terminate).not.toHaveBeenCalled();
    workers[0].answer(0, {});
    await asked;
    jest.advanceTimersByTime(1000);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  test('the background build waits after launch, and gives the worker back when nobody searched', async () => {
    service.scheduleBackground(5000);
    jest.advanceTimersByTime(4999);
    expect(workers).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(workers[0].asked).toEqual([{ id: 1, op: 'build' }]);
    workers[0].answer(0, {});
    await flush();
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  test('a search made during it keeps the worker', async () => {
    service.scheduleBackground(0);
    jest.advanceTimersByTime(1);
    service.search({ query: 'one' }).catch(() => {});
    expect(workers).toHaveLength(1);
    workers[0].answer(0, {});
    await flush();
    expect(workers[0].terminate).not.toHaveBeenCalled();
  });

  test('quitting before it started never starts it', () => {
    service.scheduleBackground(5000);
    service.destroy();
    jest.advanceTimersByTime(10000);
    expect(workers).toHaveLength(0);
  });
});

describe('the worker', () => {
  function play(index) {
    const port = new EventEmitter();
    const out = [];
    port.postMessage = (message) => out.push(message);
    serve(port, index);
    let id = 0;
    return {
      out,
      ask(op, request) {
        port.emit('message', { id: ++id, op, request });
        return id;
      },
      answerTo: (n) => out.find((m) => m.id === n),
      progress: () => out.filter((m) => m.progress).map((m) => m.progress),
    };
  }

  test('a search during the build is answered from what is indexed so far, and says so', async () => {
    let finish;
    const index = {
      isNew: true,
      sync: ({ onProgress }) => {
        onProgress({ done: 1, total: 4, bytesDone: 25, bytesTotal: 100 });
        return new Promise((resolve) => { finish = () => resolve({ changed: 4 }); });
      },
      search: jest.fn(() => ({ conversations: ['so far'], total: 1 })),
    };
    const worker = play(index);
    const opened = worker.ask('open');
    expect(worker.answerTo(opened).result).toEqual({ building: true });
    expect(worker.progress()).toEqual([{ building: true, first: true, done: 1, total: 4, percent: 25 }]);

    const asked = worker.ask('search', { query: 'webhook' });
    expect(worker.answerTo(asked).result).toEqual({ conversations: ['so far'], total: 1, building: true });

    finish();
    await flush();
    expect(worker.progress().pop()).toEqual({ building: false, first: true, changed: 4 });
    expect(worker.answerTo(worker.ask('search', { query: 'webhook' })).result.building).toBe(false);
  });

  test('the transcripts are looked at once for several questions, and not again right after', async () => {
    const index = { isNew: false, sync: jest.fn(async () => ({ changed: 0 })), search: () => ({}) };
    const worker = play(index);
    worker.ask('open');
    worker.ask('search', {});
    worker.ask('build');
    await flush();
    worker.ask('search', {});
    await flush();
    expect(index.sync).toHaveBeenCalledTimes(1);
    worker.ask('open'); // opening the search always looks
    await flush();
    expect(index.sync).toHaveBeenCalledTimes(2);
  });

  test('transcripts that cannot be read end the build in words, and searches still answer', async () => {
    const index = { isNew: false, sync: async () => { throw new Error('denied'); }, search: () => ({ total: 3 }) };
    const worker = play(index);
    worker.ask('open');
    await flush();
    expect(worker.progress()).toEqual([{ building: false, first: false, changed: 0, failed: true }]);
    expect(worker.out).toContainEqual({ warn: 'denied' });
    expect(worker.answerTo(worker.ask('search', {})).result.total).toBe(3);
  });

  test('an error while searching and an unknown question are answered too', () => {
    const worker = play({ isNew: false, sync: async () => ({ changed: 0 }), search: () => { throw new Error('broken'); } });
    expect(worker.answerTo(worker.ask('search', {})).error).toBe('broken');
    expect(worker.answerTo(worker.ask('format-disk')).error).toMatch(/Unknown operation/);
  });
});

describe('for real, in its thread', () => {
  let home; let service; let progress;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-conversation-search-'));
    progress = [];
    const projectsRoot = path.join(home, '.claude', 'projects');
    T.write(projectsRoot, path.join(home, 'shop'), 's1', [T.user('Où est passée la clé ?'), T.claude('Elle est dans le coffre.')]);
    service = new ConversationSearchService({
      createWorker: () => new Worker(path.join(__dirname, '../../src/main/utils/conversationIndexWorker.js'), {
        workerData: { conversationIndex: { dataDir: path.join(home, 'data'), projectsRoot } },
      }),
      broadcast: (p) => progress.push(p),
    });
  });
  afterEach(async () => {
    const worker = service._worker;
    service.destroy();
    await worker?.terminate();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('opens, builds, tells how it goes and finds', async () => {
    await service.open();
    for (let i = 0; i < 400 && !progress.some((p) => !p.building); i++) await new Promise((r) => setTimeout(r, 25));
    expect(progress.pop()).toMatchObject({ building: false, changed: 1 });
    const answer = await service.search({ query: 'ou cle' });
    expect(answer).toMatchObject({ total: 1, messages: 1, building: false });
    expect(answer.conversations[0].sessionId).toBe('s1');
    expect(fs.existsSync(path.join(home, 'data', 'search-index', 'manifest.json'))).toBe(true);
  });
});
