/** @jest-environment node */
/**
 * The background Haiku helpers: tab names, prompt enhancement, commit messages
 * and PR descriptions, plus the model catalog probe.
 *
 * None of them uses a tool, yet `allowedTools: []` hides nothing, so each one
 * used to carry every built-in tool and start every MCP server the user has:
 * ~41k input tokens for a two-word tab title, on every chat message. What
 * these tests pin is the shape that fixed it, and the parts of it that are
 * traps: `tools: []` without `strictMcpConfig` makes the CLI inline every MCP
 * tool instead of deferring them (213k tokens measured), and dropping the
 * settings sources would also drop the user's auth `env` and hooks.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SERVICES_DIR = path.resolve(__dirname, '../../src/main/services');
const SOURCE = fs.readFileSync(path.join(SERVICES_DIR, 'ChatService.js'), 'utf8');

/**
 * A stand-in for `sdk.query`. A streaming prompt gets, for each user message,
 * an assistant text then a `result`, the way the CLI ends every turn. The
 * answer echoes the question, so a test can tell whose answer it is.
 *
 * `hold(n)` keeps the answer to the n-th message ever asked (1-based, across
 * every session) until `release(n)`, to play a CLI that answers late.
 */
function fakeQuery() {
  const calls = [];
  const held = new Map();
  let asked = 0;
  let inCli = 0;
  const stats = { maxInCli: 0 };
  const answerOf = (msg) => {
    const content = msg.message.content;
    const m = /^Title for: "(.*)"$/.exec(content);
    return m ? `Name of ${m[1]}` : `Better ${content}`;
  };
  const query = jest.fn(({ prompt, options }) => {
    const call = { options, ended: false, messages: [] };
    calls.push(call);
    if (typeof prompt === 'string') {
      return (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'feat: one shot' }] } };
        yield { type: 'result', subtype: 'success' };
      })();
    }
    if (!options.model) {
      // The catalog probe: never takes a turn, only reports its init result.
      return {
        [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}), return: async () => ({ done: true }) }; },
        initializationResult: () => Promise.resolve({ models: [{ value: 'haiku' }] }),
        interrupt() {}, close() {},
      };
    }
    return (async function* () {
      for await (const msg of prompt) {
        const n = ++asked;
        call.messages.push(msg);
        inCli++;
        stats.maxInCli = Math.max(stats.maxInCli, inCli);
        if (held.has(n)) await held.get(n).promise;
        inCli--;
        yield { type: 'assistant', message: { content: [{ type: 'text', text: answerOf(msg) }] } };
        yield { type: 'result', subtype: 'success' };
      }
      call.ended = true;
    })();
  });
  const hold = (n) => {
    let release;
    const promise = new Promise(r => { release = r; });
    held.set(n, { promise, release });
  };
  const release = (n) => held.get(n).release();
  return { query, calls, hold, release, stats };
}

function load() {
  const module = { exports: {} };
  const fake = fakeQuery();
  const { query } = fake;
  const mocks = {
    electron: { app: { isPackaged: false, getAppPath: () => '/mock/app' }, BrowserWindow: { getAllWindows: () => [] } },
    './ModelCatalogService': { setFetcher() {}, setCliVersion() {}, ingestInitResult() {} },
    './AccountManager': { accountEnv: jest.fn(async () => null), listAccounts: jest.fn(async () => ({ accounts: [] })), ownsLiveStore: jest.fn() },
    './ChromeBridgeService': { getSessionConfig: () => null },
    './RemoteControlService': { onSessionClosed() {} },
    './CostService': { noteSessionAccount() {}, recordAutomationRun: jest.fn(async () => null) },
    '../utils/sdkCli': { getSdkCliPath: () => '/fake/claude', getSdkCliVersion: () => null },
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
  return { service: module.exports, ...fake };
}

/** What every background helper must send: no tool, no MCP server, settings untouched. */
function expectLean(options) {
  expect(options.tools).toEqual([]);
  expect(options.strictMcpConfig).toBe(true);
  expect(options.mcpServers).toEqual({});
  expect(options.allowedTools).toEqual([]);
  // Pinned, never the SDK's deprecated default: always the bundled CLI
  expect(options.settingsDelivery).toBe('initialize');
  // Left to the CLI default: the user's auth env and hooks still apply.
  expect(options.settingSources).toBeUndefined();
  expect(options.model).toBe('haiku');
}

describe('tab naming session', () => {
  test('runs with no tool, no MCP server and no CLAUDE.md, and writes no transcript', async () => {
    const { service, calls } = load();
    const name = await service.generateTabName('fix the git scroll');
    expect(name).toBe('Name of fix the git scroll');
    expect(calls).toHaveLength(1);
    const { options } = calls[0];
    expectLean(options);
    expect(options.persistSession).toBe(false);
    expect(options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1');
    expect(options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    // The rest of the environment is still the runtime's.
    expect(options.env.PATH).toBe('/bin');
  });

  test('stays warm between names: one process for many tabs', async () => {
    const { service, calls } = load();
    for (let i = 0; i < 5; i++) await service.generateTabName(`message ${i}`);
    expect(calls).toHaveLength(1);
    expect(calls[0].messages).toHaveLength(5);
  });

  test('is retired after 40 names, so its history stays bounded', async () => {
    const { service, calls } = load();
    for (let i = 0; i < 40; i++) await service.generateTabName(`message ${i}`);
    await new Promise(r => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(calls[0].ended).toBe(true);

    const next = await service.generateTabName('one more');
    expect(next).toBe('Name of one more');
    expect(calls).toHaveLength(2);
    expect(calls[1].messages).toHaveLength(1);
  });
});

describe('what a tab is named after', () => {
  const asked = (calls) => calls[0].messages.map(m => m.message.content);

  test('the last messages, oldest first, with the title the tab carries', async () => {
    const { service, calls } = load();
    await service.generateTabName(['fix the git scroll', 'ok go ahead'], 'Git scroll');
    expect(asked(calls)).toEqual([[
      'Current title: "Git scroll"',
      'Title for these messages, oldest first:',
      '- "fix the git scroll"',
      '- "ok go ahead"',
    ].join('\n')]);
  });

  test('a single message still goes with the title it may keep', async () => {
    const { service, calls } = load();
    await service.generateTabName(['ok go ahead'], 'Git scroll');
    expect(asked(calls)[0]).toContain('Current title: "Git scroll"');
  });

  test('a long message is cut', async () => {
    const { service, calls } = load();
    await service.generateTabName(['x'.repeat(500)]);
    expect(asked(calls)).toEqual([`Title for: "${'x'.repeat(200)}"`]);
  });

  test('nothing to title asks nothing: Haiku would make a title up', async () => {
    const { service, calls } = load();
    for (const nothing of ['', '   ', [], [''], [' ', null], null, undefined]) {
      expect(await service.generateTabName(nothing, 'Git scroll')).toBeNull();
    }
    expect(calls).toHaveLength(0);
  });
});

describe('prompt enhancement session', () => {
  test('runs with no tool and no MCP server, but keeps the user\'s CLAUDE.md', async () => {
    const { service, calls } = load();
    const out = await service.enhancePrompt('add a dark mode toggle');
    expect(out).toBe('Better add a dark mode toggle');
    const { options } = calls[0];
    expectLean(options);
    expect(options.persistSession).toBe(false);
    expect(options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBeUndefined();
  });

  test('is retired after 8 prompts, so one prompt is never read beside the others', async () => {
    const { service, calls } = load();
    for (let i = 0; i < 8; i++) await service.enhancePrompt(`prompt number ${i}`);
    await new Promise(r => setImmediate(r));
    expect(calls[0].ended).toBe(true);
    await service.enhancePrompt('prompt number 9');
    expect(calls).toHaveLength(2);
  });
});

describe('one-shot Haiku prompt (commit messages, PR descriptions)', () => {
  test('runs with no tool and no MCP server, CLAUDE.md kept', async () => {
    const { service, calls } = load();
    const out = await service.runHaikuPrompt({ systemPrompt: 'Write a commit message.', prompt: 'diff' });
    expect(out).toBe('feat: one shot');
    expectLean(calls[0].options);
    expect(calls[0].options.maxTurns).toBe(1);
    expect(calls[0].options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBeUndefined();
  });
});

describe('model catalog probe', () => {
  test('starts no MCP server', async () => {
    const { service, calls } = load();
    const { models } = await service.fetchModelCatalog();
    expect(models).toEqual([{ value: 'haiku' }]);
    expect(calls[0].options.strictMcpConfig).toBe(true);
    expect(calls[0].options.mcpServers).toEqual({});
    expect(calls[0].options.settingsDelivery).toBe('initialize');
  });
});

describe('each answer reaches the request that asked for it', () => {
  afterEach(() => jest.useRealTimers());

  test('a late answer to a timed-out request never names the next tab', async () => {
    jest.useFakeTimers();
    const { service, calls, hold, release } = load();
    hold(1);
    const first = service.generateTabName('tab A');
    await jest.advanceTimersByTimeAsync(4000);
    expect(await first).toBeNull();

    // Tab B asks while tab A's answer is still owed, then the CLI answers A.
    const second = service.generateTabName('tab B');
    await jest.advanceTimersByTimeAsync(500);
    release(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(await second).toBe('Name of tab B');
    // A's late answer was dropped, and the session stayed warm for B.
    expect(calls).toHaveLength(1);
    expect(calls[0].messages.map(m => m.message.content)).toEqual(['Title for: "tab A"', 'Title for: "tab B"']);
  });

  test('a turn that never ends retires its session, and the next tab is named on a fresh one', async () => {
    jest.useFakeTimers();
    const { service, calls, hold } = load();
    hold(1);
    const first = service.generateTabName('tab A');
    const second = service.generateTabName('tab B');
    await jest.advanceTimersByTimeAsync(4000);
    expect(await first).toBeNull();
    await jest.advanceTimersByTimeAsync(30000);
    expect(await second).toBe('Name of tab B');
    expect(calls).toHaveLength(2);
    expect(calls[1].messages.map(m => m.message.content)).toEqual(['Title for: "tab B"']);
  });

  test('concurrent tabs each get their own name, one question in the CLI at a time', async () => {
    const { service, stats } = load();
    const names = await Promise.all(['one', 'two', 'three', 'four'].map(t => service.generateTabName(t)));
    expect(names).toEqual(['Name of one', 'Name of two', 'Name of three', 'Name of four']);
    expect(stats.maxInCli).toBe(1);
  });

  test('a timed-out prompt enhancement never comes back as the prompt of another tab', async () => {
    jest.useFakeTimers();
    const { service, hold, release } = load();
    hold(1);
    const first = service.enhancePrompt('prompt of tab A');
    await jest.advanceTimersByTimeAsync(5000);
    expect(await first).toBe('prompt of tab A');
    const second = service.enhancePrompt('prompt of tab B');
    release(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(await second).toBe('Better prompt of tab B');
  });

  test('a request waiting behind a slow one still gets its own answer', async () => {
    jest.useFakeTimers();
    const { service, hold, release } = load();
    hold(1);
    const first = service.generateTabName('slow tab');
    const second = service.generateTabName('quick tab');
    await jest.advanceTimersByTimeAsync(1000);
    release(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(await first).toBe('Name of slow tab');
    expect(await second).toBe('Name of quick tab');
  });
});
