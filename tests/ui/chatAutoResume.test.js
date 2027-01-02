/**
 * A turn cut off by a usage limit or an unreachable API picks itself up again
 * (chat/autoResume.js), and stops trying when that gets it nowhere.
 */
const A = require('../../src/renderer/ui/components/chat/autoResume');

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const RESET = '2026-12-14T19:00:00.000Z';

function setup(over = {}) {
  const calls = { set: [], clear: [], resumed: [], shown: [], removed: 0, before: 0 };
  const state = { wait: null, idle: true, reachable: false, enabled: true, sid: 'sid-1' };
  const auto = A.createAutoResume({
    enabled: () => state.enabled,
    getConversationId: () => state.sid,
    getContext: () => ({ projectId: 'p1', cwd: '/p', title: 'Tab' }),
    waits: {
      set: async (args) => { calls.set.push(args); state.wait = { ...args, at: args.until }; return { success: true, wait: state.wait }; },
      clear: async (id) => { calls.clear.push(id); state.wait = null; return { success: true }; },
    },
    getWait: () => state.wait,
    probe: async () => state.reachable,
    resume: async (prompt) => { calls.resumed.push(prompt); return true; },
    isIdle: () => state.idle,
    beforeResume: () => { calls.before++; },
    showPending: (kind, cancel) => { calls.shown.push({ kind, cancel }); return { remove: () => { calls.removed++; } }; },
    now: () => Date.now(),
    random: () => 0,
    ...over,
  });
  return { auto, calls, state };
}

beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(NOW); });
afterEach(() => jest.useRealTimers());

describe('what can be waited out', () => {
  it('tells the network from a failing API, and both from the rest', () => {
    expect(A.outageKind('server_error', "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)")).toBe('network');
    expect(A.outageKind('server_error', 'API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)')).toBe('network');
    expect(A.outageKind('', 'Network error. Please check your internet connection and try again.')).toBe('network');
    expect(A.outageKind('overloaded', 'Overloaded')).toBe('server');
    expect(A.outageKind('', 'Something else broke')).toBeNull();
    expect(A.outageKind('authentication_failed', 'connection refused')).toBeNull();
    expect(A.outageKind('rate_limit', 'limit')).toBeNull();
  });
});

describe('a usage limit', () => {
  it('becomes a wait that resumes on its own just after the reset', async () => {
    const { auto, calls } = setup();
    const at = await auto.onLimit({ resetsAt: RESET, error: 'weekly limit' });
    expect(calls.set).toEqual([expect.objectContaining({
      cliSessionId: 'sid-1', kind: 'limit', auto: true, reason: 'weekly limit', prompt: A.RESUME_PROMPT, projectId: 'p1',
    })]);
    expect(Date.parse(at)).toBe(Date.parse(RESET) + A.LIMIT_MARGIN_MS);
    expect(auto.isLimited()).toBe(true);
  });

  it('leaves a date someone chose, a limit without a date, and a tab that opted out alone', async () => {
    const chosen = setup();
    chosen.state.wait = { cliSessionId: 'sid-1', at: RESET, kind: null };
    expect(await chosen.auto.onLimit({ resetsAt: RESET })).toBeNull();
    const spend = setup();
    expect(await spend.auto.onLimit({ resetsAt: null })).toBeNull();
    const off = setup();
    off.state.enabled = false;
    expect(await off.auto.onLimit({ resetsAt: RESET })).toBeNull();
    for (const s of [chosen, spend, off]) expect(s.calls.set).toEqual([]);
  });

  it('is lifted as soon as the API answers this conversation again', async () => {
    const { auto, calls } = setup();
    await auto.onLimit({ resetsAt: RESET });
    auto.onAnswered();
    expect(calls.clear).toEqual(['sid-1']);
    expect(auto.isLimited()).toBe(false);
  });

  it('spaces out resumes that are refused again, then gives up', async () => {
    const { auto, calls } = setup();
    const soon = () => new Date(Date.now() + 1000).toISOString();
    const delays = [];
    for (let i = 0; i < A.MAX_ATTEMPTS; i++) {
      const at = await auto.onLimit({ resetsAt: soon() });
      delays.push(Date.parse(at) - Date.now());
    }
    expect(delays[1]).toBe(A.LIMIT_RETRY_MS);
    expect(delays[2]).toBe(2 * A.LIMIT_RETRY_MS);
    expect(delays[5]).toBe(16 * A.LIMIT_RETRY_MS);
    expect(await auto.onLimit({ resetsAt: soon() })).toBeNull();
    expect(calls.set).toHaveLength(A.MAX_ATTEMPTS);
  });

  it('clears the way just before its date, wherever the user moved it', async () => {
    const { auto, calls, state } = setup();
    const at = await auto.onLimit({ resetsAt: RESET });
    const moved = new Date(Date.parse(at) + 3600 * 1000).toISOString();
    state.wait = { ...state.wait, at: moved };
    jest.advanceTimersByTime(Date.parse(at) - NOW);
    expect(calls.before).toBe(0);
    jest.advanceTimersByTime(3600 * 1000);
    expect(calls.before).toBe(1);
  });
});

describe('an API that cannot be reached', () => {
  it('is looked for until it answers, then the turn is sent once', async () => {
    const { auto, calls, state } = setup();
    expect(auto.onOutage('network')).toBe(true);
    expect(calls.shown[0].kind).toBe('network');
    await jest.advanceTimersByTimeAsync(10 * A.PROBE_MS);
    expect(calls.resumed).toEqual([]);
    state.reachable = true;
    await jest.advanceTimersByTimeAsync(A.PROBE_MS + A.SETTLE_MS);
    expect(calls.resumed).toEqual([A.RESUME_PROMPT]);
    expect(calls.removed).toBe(1);
    await jest.advanceTimersByTimeAsync(10 * A.PROBE_MS);
    expect(calls.resumed).toHaveLength(1);
  });

  it('stops when cancelled, when the user sends something, or when a turn runs already', async () => {
    const a = setup();
    a.state.reachable = true;
    a.auto.onOutage('network');
    a.calls.shown[0].cancel();
    const b = setup();
    b.state.reachable = true;
    b.auto.onOutage('network');
    b.auto.cancel();
    const c = setup();
    c.state.reachable = true;
    c.state.idle = false;
    c.auto.onOutage('network');
    await jest.advanceTimersByTimeAsync(10 * A.PROBE_MS);
    for (const s of [a, b, c]) {
      expect(s.calls.resumed).toEqual([]);
      expect(s.auto.pending).toBeNull();
    }
  });

  it('waits longer after each 5xx, and forgets them once one answer comes', async () => {
    const { auto, calls } = setup();
    auto.onOutage('server');
    await jest.advanceTimersByTimeAsync(A.SERVER_DELAYS_MS[0]);
    expect(calls.resumed).toHaveLength(1);
    auto.onOutage('server');
    await jest.advanceTimersByTimeAsync(A.SERVER_DELAYS_MS[1] - 1);
    expect(calls.resumed).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(calls.resumed).toHaveLength(2);
    auto.onAnswered();
    auto.onOutage('server');
    await jest.advanceTimersByTimeAsync(A.SERVER_DELAYS_MS[0]);
    expect(calls.resumed).toHaveLength(3);
  });

  it('gives up after enough of them, and never outlives its tab', async () => {
    const { auto, calls } = setup();
    for (let i = 0; i < A.MAX_ATTEMPTS; i++) {
      expect(auto.onOutage('server')).toBe(true);
      await jest.advanceTimersByTimeAsync(A.SERVER_DELAYS_MS[5]);
    }
    expect(auto.onOutage('server')).toBe(false);
    expect(calls.resumed).toHaveLength(A.MAX_ATTEMPTS);
    const gone = setup();
    gone.auto.onOutage('server');
    gone.auto.destroy();
    await jest.advanceTimersByTimeAsync(A.SERVER_DELAYS_MS[0]);
    expect(gone.calls.resumed).toEqual([]);
  });
});
