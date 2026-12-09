/** @jest-environment node */
/**
 * The summary an account switch carries when the new account has to write it,
 * because the old one has no budget left (ChatService.writeHandoffSummary).
 *
 * What it replaces is a resume on an account that has none of the
 * conversation in its prompt cache: the whole history re-read and written to
 * the cache at twice the input price. So the summary has to be cheap where it
 * can be (a light model, no cache write for a prefix nothing will read again),
 * must not touch the conversation's own transcript (a fork, never a resume in
 * place), and must never hand an error back as if it were a summary.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SERVICES_DIR = path.resolve(__dirname, '../../src/main/services');
const SOURCE = fs.readFileSync(path.join(SERVICES_DIR, 'ChatService.js'), 'utf8');

let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-handoff-summary-'));
  jest.spyOn(os, 'homedir').mockReturnValue(home);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

/** ChatService with the SDK and AccountManager mocked. */
function load(messages) {
  const module = { exports: {} };
  const query = jest.fn(() => ({ async *[Symbol.asyncIterator]() { for (const m of messages) yield m; } }));
  const accountManager = {
    listAccounts: jest.fn(async () => ({ accounts: [{ id: 'acc-team', name: 'Team' }] })),
    accountEnv: jest.fn(async () => ({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/stores/acc-team' })),
    ownsLiveStore: jest.fn(async () => false),
  };
  const mocks = {
    electron: { app: { isPackaged: false, getAppPath: () => '/mock/app' }, BrowserWindow: { getAllWindows: () => [] } },
    './ModelCatalogService': { setFetcher() {}, setCliVersion() {} },
    './AccountManager': accountManager,
    './CostService': { recordAutomationRun: jest.fn(async () => null) },
    './ChromeBridgeService': { getSessionConfig: () => null },
    './RemoteControlService': { onSessionClosed() {} },
    '../utils/sdkCli': { getSdkCliPath: () => '/fake/claude', getSdkCliVersion: () => null },
    '../utils/paths': { settingsFile: path.join(home, 'no-app-settings.json') },
  };
  const ctx = {
    module, exports: module.exports,
    require: (name) => {
      if (name in mocks) return mocks[name];
      if (name.startsWith('.')) return require(path.resolve(SERVICES_DIR, name));
      return require(name);
    },
    process: { env: { PATH: '/bin' }, platform: process.platform, on() {}, removeListener() {} },
    AbortController, console: { ...console, error() {}, warn() {}, log() {} },
    setTimeout, clearTimeout, setImmediate, Buffer,
  };
  vm.runInNewContext(
    `${SOURCE}\nmodule.exports.__inject = (sdk) => { sdkPromise = Promise.resolve(sdk); resolvedRuntime = { executable: 'node', pathDir: null }; };`,
    ctx, { filename: 'ChatService.js' }
  );
  module.exports.__inject({ query });
  return { service: module.exports, query, accountManager };
}

const SUMMARY = '## Done\nRefactor merged.\n\n## Interrupted actions to relaunch\n- `npm test -- tests/ui` was running';

const answered = (text) => [
  { type: 'system', subtype: 'init', session_id: 'fork-1' },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  { type: 'result', subtype: 'success', result: text },
];

const ask = (service) => service.writeHandoffSummary({
  cwd: home, accountId: 'acc-team', resumeSessionId: 'cli-1', prompt: '<context-handoff-request tokens="600000" reason="account" />',
});

test('runs on the new account, as a fork, with a light model, one turn and no cache', async () => {
  const { service, query, accountManager } = load(answered(SUMMARY));

  await expect(ask(service)).resolves.toBe(SUMMARY);

  expect(accountManager.accountEnv).toHaveBeenCalledWith('acc-team');
  const { options } = query.mock.calls[0][0];
  // A fork: the conversation's own transcript is not written to
  expect(options.resume).toBe('cli-1');
  expect(options.forkSession).toBe(true);
  expect(options.model).toBe('haiku');
  expect(options.maxTurns).toBe(1);
  // Not the workflow default of bypassing every permission
  expect(options.permissionMode).toBe('default');
  // Nothing reads this prefix again: writing it to the cache would cost double
  expect(options.env.DISABLE_PROMPT_CACHING).toBe('1');
  expect(options.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe('/stores/acc-team');
});

test('a limit on that account is not a summary', async () => {
  const refusal = "You've hit your 5-hour limit · resets 10:50pm";
  const { service } = load([
    { type: 'system', subtype: 'init', session_id: 'fork-1' },
    { type: 'assistant', error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: refusal }] } },
    { type: 'result', subtype: 'success', result: refusal },
  ]);

  await expect(ask(service)).resolves.toBeNull();
});

test('a turn that ended in error is not a summary', async () => {
  const { service } = load([
    { type: 'system', subtype: 'init', session_id: 'fork-1' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] } },
    { type: 'result', subtype: 'error_max_turns', is_error: true },
  ]);

  await expect(ask(service)).resolves.toBeNull();
});

test('nothing to summarize without a session to fork', async () => {
  const { service, query } = load(answered(SUMMARY));

  await expect(service.writeHandoffSummary({ cwd: home, accountId: null, resumeSessionId: null, prompt: 'x' })).resolves.toBeNull();
  expect(query).not.toHaveBeenCalled();
});
