/** @jest-environment node */
/**
 * A tab's chat session waits on the user through a tool (main/services/UserWaitGuard.js):
 * ChatService gives it the guard's hooks and system-prompt paragraph, and treats
 * `request_user_action` like AskUserQuestion. The SDK is mocked; the guard is real.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SERVICES_DIR = path.resolve(__dirname, '../../src/main/services');
const SOURCE = fs.readFileSync(path.join(SERVICES_DIR, 'ChatService.js'), 'utf8');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-user-wait-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function load() {
  const module = { exports: {} };
  const stream = {
    [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: async () => ({ done: true }) }; },
    initializationResult: () => Promise.resolve({ models: [] }),
    interrupt() {},
    close() {},
  };
  const query = jest.fn(() => stream);
  const mocks = {
    electron: { app: { isPackaged: false, getAppPath: () => '/mock/app' }, BrowserWindow: { getAllWindows: () => [] } },
    './ModelCatalogService': { setFetcher() {}, setCliVersion() {}, ingestInitResult() {} },
    './AccountManager': { accountEnv: jest.fn(async () => null), listAccounts: jest.fn(async () => ({ accounts: [] })) },
    './ChromeBridgeService': { getSessionConfig: () => null },
    './RemoteControlService': { onSessionClosed() {} },
    './CostService': { noteSessionAccount() {} },
    '../utils/sdkCli': { getSdkCliPath: () => '/fake/claude', getSdkCliVersion: () => null },
    '../utils/paths': { settingsFile: path.join(dir, 'settings.json') },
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
  const sent = [];
  service._send = (channel, data) => sent.push({ channel, data });
  service._emitEvent = () => {};
  service._emitLifecycle = () => {};
  service.mainWindow = { isDestroyed: () => false };
  return { service, query, sent };
}

describe('a tab session waits on the user through a tool (UserWaitGuard)', () => {
  test('its hooks add the Stop check and the request_user_action prompt, its system prompt says why', async () => {
    const { service, query } = load();
    await service.startSession({ cwd: dir, prompt: 'hi', sessionId: 's1', tabId: 't-12' });
    const { hooks, systemPrompt } = query.mock.calls[0][0].options;
    // This guard's hooks, then the dated wait's (SessionWaitGuard), which
    // has a Stop check too and answers the CLI's cron tools, then the caller
    // stamp on calls to other tabs (SessionCallerStamp), which names this tab,
    // then a topic's reports to its pilot, the question or action asked once
    // and the tickets its sessions file (PilotGuard).
    expect(hooks.PreToolUse.map((m) => m.matcher)).toEqual(['mcp__.*', 'mcp__.*', 'CronCreate|CronList|CronDelete', '^mcp__.+__(tab_send|terminal_create)$', '^mcp__.+__pilot_report$', 'AskUserQuestion', '^mcp__.+__request_user_action$', '^mcp__.+__(?:.*(?:[Ii]ssue|[Tt]icket)|issue_write)$', 'AskUserQuestion', '^mcp__.+__request_user_action$']);
    expect(hooks.Stop).toHaveLength(2);
    const stamped = await Promise.all(hooks.PreToolUse.flatMap((m) => m.hooks).map((h) => h({
      tool_name: 'mcp__claude-terminal__tab_send', tool_input: { tabId: 'tab-9', content: 'Go on.' },
    })));
    expect(stamped.map((r) => r?.hookSpecificOutput?.updatedInput?.callerTabId).filter(Boolean)).toEqual(['t-12']);
    expect(systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' });
    expect(systemPrompt.append).toMatch(/request_user_action/);
    expect(systemPrompt.append).toMatch(/session_wait_until/);
    expect(systemPrompt.append).toMatch(/CronCreate/);

    // A session without a tab has nobody to wait on: neither.
    await service.startSession({ cwd: dir, prompt: 'hi', sessionId: 's2' });
    expect(query.mock.calls[1][0].options).not.toHaveProperty('hooks');
    expect(query.mock.calls[1][0].options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
  });

  test("a tab's own system prompt keeps its text, the instruction comes after it", async () => {
    const { service, query } = load();
    await service.startSession({ cwd: dir, prompt: 'hi', sessionId: 's1', tabId: 't-12', systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Project rules.' } });
    expect(query.mock.calls[0][0].options.systemPrompt.append).toMatch(/^Project rules\.\n\n# Waiting on the user/);
  });

  test('request_user_action is never auto-approved and never times out', async () => {
    const { service, sent } = load();
    service.sessions.set('s1', { alwaysAllow: true });
    jest.useFakeTimers();
    try {
      const pending = service._handlePermission('s1', 'mcp__claude-terminal__request_user_action', { title: 'Create a key', shown: true }, {});
      // alwaysAllow answers ordinary tools on the spot; this one reaches the user.
      const request = sent.find((e) => e.channel === 'chat-permission-request');
      expect(request.data.toolName).toBe('mcp__claude-terminal__request_user_action');
      jest.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(service.pendingPermissions.has(request.data.requestId)).toBe(true);
      expect(service.resolvePermission(request.data.requestId, { behavior: 'allow', updatedInput: { title: 'Create a key', shown: true, note: 'done' } })).toBe(true);
      await expect(pending).resolves.toMatchObject({ behavior: 'allow', updatedInput: { note: 'done' } });
    } finally {
      jest.useRealTimers();
    }
  });
});
