/** @jest-environment node */
/**
 * Where the CLI compacts a chat on its own (`chatAutoCompactWindow`).
 *
 * Since CLI 2.1.334 the per-model default compacts most 1M models near 400K.
 * The chat setting moves that point, through the CLI's `autoCompactWindow`
 * in the SDK's flag settings layer (inline `--settings` JSON, which a remote
 * CLI receives the same way). Unset, nothing is added and the CLI's default
 * stands. The context handoff's own window wins while the handoff is on.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SERVICES_DIR = path.resolve(__dirname, '../../src/main/services');
const SOURCE = fs.readFileSync(path.join(SERVICES_DIR, 'ChatService.js'), 'utf8');

let dir;
let settingsFile;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-auto-compact-'));
  settingsFile = path.join(dir, 'settings.json');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const writeAppSettings = (settings) => fs.writeFileSync(settingsFile, JSON.stringify(settings));

/** ChatService with the SDK mocked and settings.json pointed at the test's file. */
function load(stream) {
  const module = { exports: {} };
  const query = jest.fn(() => stream);
  const mocks = {
    electron: { app: { isPackaged: false, getAppPath: () => '/mock/app' }, BrowserWindow: { getAllWindows: () => [] } },
    './ModelCatalogService': { setFetcher() {}, setCliVersion() {}, ingestInitResult() {} },
    './AccountManager': { accountEnv: jest.fn(async () => null), listAccounts: jest.fn(async () => ({ accounts: [] })) },
    './ChromeBridgeService': { getSessionConfig: () => null },
    './RemoteControlService': { onSessionClosed() {} },
    './CostService': { noteSessionAccount() {} },
    '../utils/sdkCli': { getSdkCliPath: () => '/fake/claude', getSdkCliVersion: () => null },
    '../utils/paths': { settingsFile },
  };
  const ctx = {
    module, exports: module.exports,
    require: (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('.')) return require(path.resolve(SERVICES_DIR, name));
      return require(name);
    },
    process: { env: { PATH: '/bin', HOME: '/home/local' }, platform: process.platform, on() {}, removeListener() {} },
    AbortController, console: { ...console, error() {}, warn() {}, log() {} },
    setTimeout, clearTimeout, setImmediate, Buffer,
  };
  vm.runInNewContext(
    `${SOURCE}\nmodule.exports.__inject = (sdk) => { sdkPromise = Promise.resolve(sdk); resolvedRuntime = { executable: 'node', pathDir: null }; };`,
    ctx, { filename: 'ChatService.js' }
  );
  module.exports.__inject({ query });
  const service = module.exports;
  service._send = () => {};
  service._emitEvent = () => {};
  service._emitLifecycle = () => {};
  return { service, query };
}

function pendingStream(extra = {}) {
  return {
    [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: async () => ({ done: true }) }; },
    initializationResult: () => Promise.resolve({ models: [] }),
    interrupt() {},
    close() {},
    ...extra,
  };
}

async function optionsFor(appSettings, start = {}) {
  if (appSettings) writeAppSettings(appSettings);
  const { service, query } = load(pendingStream());
  await service.startSession({ cwd: dir, prompt: 'hi', sessionId: 's1', ...start });
  return query.mock.calls[0][0].options;
}

describe('the chat setting', () => {
  test('reaches the CLI as its autoCompactWindow in the flag layer', async () => {
    expect((await optionsFor({ chatAutoCompactWindow: 1000000 })).settings).toEqual({ autoCompactWindow: 1000000 });
    expect((await optionsFor({ chatAutoCompactWindow: 600000 })).settings).toEqual({ autoCompactWindow: 600000 });
  });

  test("unset, null, out of range or no settings file: nothing is added and the CLI's default stands", async () => {
    for (const settings of [{}, { chatAutoCompactWindow: null }, { chatAutoCompactWindow: 50000 }, { chatAutoCompactWindow: 2000000 }, { chatAutoCompactWindow: 'junk' }, null]) {
      fs.rmSync(settingsFile, { force: true });
      expect(await optionsFor(settings)).not.toHaveProperty('settings');
    }
  });

  test("the context handoff's window wins while the handoff is on", async () => {
    const options = await optionsFor({ chatAutoCompactWindow: 1000000 }, { autoCompactWindow: 550000 });
    expect(options.settings).toEqual({ autoCompactWindow: 550000 });
  });

  test('a handoff window the CLI would not accept leaves the setting in force', async () => {
    const options = await optionsFor({ chatAutoCompactWindow: 300000 }, { autoCompactWindow: 99999 });
    expect(options.settings).toEqual({ autoCompactWindow: 300000 });
  });

  test('sits beside the refusal of writes outside the project, neither replacing the other', async () => {
    const options = await optionsFor({ chatAutoCompactWindow: 1000000, chatBlockWritesOutsideCwd: true });
    expect(options.settings).toEqual({
      autoCompactWindow: 1000000,
      permissions: { blockWritesOutsideWorkingDirectories: true },
    });
  });
});

describe('getContextUsage', () => {
  test("passes the summary detail through, and nothing otherwise (the SDK's full default)", async () => {
    const getContextUsage = jest.fn(async () => ({ totalTokens: 1, autoCompactThreshold: 387000, isAutoCompactEnabled: true }));
    const { service } = load(pendingStream({ getContextUsage }));
    await service.startSession({ cwd: dir, prompt: 'hi', sessionId: 's1' });

    const summary = await service.getContextUsage('s1', { detail: 'summary' });
    expect(summary.autoCompactThreshold).toBe(387000);
    expect(getContextUsage).toHaveBeenLastCalledWith({ detail: 'summary' });

    await service.getContextUsage('s1');
    expect(getContextUsage).toHaveBeenLastCalledWith();
    await service.getContextUsage('s1', { detail: 'junk' });
    expect(getContextUsage).toHaveBeenLastCalledWith();
  });

  test('answers null for an unknown session', async () => {
    const { service } = load(pendingStream());
    expect(await service.getContextUsage('nope', { detail: 'summary' })).toBeNull();
  });
});
