/**
 * Idle compaction (chat/idleCompact.js): a conversation that sits idle loses
 * its prompt cache after an hour, and its next message re-reads the whole
 * history at twice the input price.
 *
 * What has to hold:
 * - before the hour, an idle conversation past the size threshold is compacted
 *   with the CLI's own /compact, never mid-turn nor with a question waiting;
 * - after it, the message that would wake the conversation waits for a summary
 *   written outside (Haiku, no cache) and opens a new session on it, unless
 *   background tasks still run in the session, which is then compacted in
 *   place so they are not orphaned;
 * - below the threshold, with the setting off, or on a warm cache, the message
 *   goes out as before;
 * - every compaction or summary leaves a line with the size before and after.
 */

const {
  CACHE_TTL_MS,
  WARM_COMPACT_AFTER_MS,
  WARM_COMPACT_LAST_START_MS,
  MIN_COMPACT_TOKENS,
  IDLE_COMPACT_COMMAND,
  isIdleCompactCommand,
  bypassesGuard,
  cacheExpired,
  planSend,
  shouldCompactWarm,
  isMainApiCall,
  createLimiter,
  createWarmCompaction,
  JOB_TIMEOUT_MS,
} = require('../../src/renderer/ui/components/chat/idleCompact');
const {
  buildHandoffRequest,
  parseHandoffRequest,
  buildHandoffSeed,
  parseHandoffSeed,
  createContextHandoff,
} = require('../../src/renderer/ui/components/chat/contextHandoff');

const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00Z');

/** A message about to wake an idle conversation whose cache is cold; each test turns one thing back. */
const coldSend = (over = {}) => ({
  enabled: true,
  tokens: 420000,
  lastApiAt: NOW - 3 * 60 * MIN,
  now: NOW,
  resumable: true,
  midTurn: false,
  liveTasks: false,
  canSummarize: true,
  cloud: false,
  ...over,
});

/** A conversation 55 minutes into its idle hour; each test turns one thing back. */
const warmTab = (over = {}) => ({
  enabled: true,
  tokens: 420000,
  lastApiAt: NOW - 55 * MIN,
  now: NOW,
  resumable: true,
  busy: false,
  waitingOnUser: false,
  queued: false,
  handoff: false,
  cloud: false,
  ...over,
});

describe('idle compaction decisions', () => {
  test('the cache counts an hour from the last API call, and unknown is not expired', () => {
    expect(CACHE_TTL_MS).toBe(60 * MIN);
    expect(cacheExpired(NOW - 61 * MIN, NOW)).toBe(true);
    expect(cacheExpired(NOW - 59 * MIN, NOW)).toBe(false);
    expect(cacheExpired(0, NOW)).toBe(false);
  });

  test('a cold conversation with nothing running goes on from a summary', () => {
    expect(planSend(coldSend())).toBe('summary');
  });

  test('one whose background tasks still run is compacted in place instead', () => {
    expect(planSend(coldSend({ liveTasks: true }))).toBe('compact');
  });

  test('so is one whose transcript a forked resume cannot read here', () => {
    expect(planSend(coldSend({ canSummarize: false }))).toBe('compact');
  });

  test.each([
    ['the setting is off', { enabled: false }],
    ['the cache is still warm', { lastApiAt: NOW - 30 * MIN }],
    ['the last call is unknown', { lastApiAt: 0 }],
    ['re-reading costs less than a summary', { tokens: MIN_COMPACT_TOKENS - 1 }],
    ['a turn is running or something waits on the user', { midTurn: true }],
    ['there is no session to continue', { resumable: false }],
    ['it is a cloud project', { cloud: true }],
  ])('the message goes out as before when %s', (_why, over) => {
    expect(planSend(coldSend(over))).toBe('send');
  });

  test('compacting or clearing by hand needs nothing first', () => {
    expect(bypassesGuard('/compact')).toBe(true);
    expect(bypassesGuard('/clear')).toBe(true);
    expect(bypassesGuard('/compact keep the API notes')).toBe(true);
    expect(bypassesGuard('compact this')).toBe(false);
  });

  // Most never reach the API: compacting a cold 300k conversation for them
  // would pay a cache read and an irreversible summary for nothing.
  test.each(['/context', '/cost', '/usage', '/status', '/help', '  /model opus', '/my-plugin:review now', '/compaction-notes'])(
    'every slash command goes through untouched: %s',
    (text) => { expect(bypassesGuard(text)).toBe(true); },
  );

  test('a message opening on a path is a message, and is guarded', () => {
    expect(bypassesGuard('/tmp/out.log is empty')).toBe(false);
    expect(bypassesGuard('/')).toBe(false);
    expect(bypassesGuard('/ something')).toBe(false);
    expect(bypassesGuard(undefined)).toBe(false);
  });

  test('a warm compaction runs between 54 and 58 minutes of inactivity', () => {
    expect(WARM_COMPACT_AFTER_MS).toBe(54 * MIN);
    expect(WARM_COMPACT_LAST_START_MS).toBe(58 * MIN);
    expect(shouldCompactWarm(warmTab())).toBe(true);
    expect(shouldCompactWarm(warmTab({ lastApiAt: NOW - 53 * MIN }))).toBe(false);
    // Past this the cache is about to go: the send-time guard is the better tool
    expect(shouldCompactWarm(warmTab({ lastApiAt: NOW - 58 * MIN }))).toBe(false);
  });

  test.each([
    ['a turn or a send is in flight', { busy: true }],
    ['a question or a permission waits on the user', { waitingOnUser: true }],
    ['a message or a switch is queued', { queued: true }],
    ['a handoff summary is being written', { handoff: true }],
    ['the conversation is small', { tokens: 99999 }],
    ['the setting is off', { enabled: false }],
    ['there is nothing to resume', { resumable: false }],
    ['it is a cloud project', { cloud: true }],
  ])('never mid-turn nor needlessly: not when %s', (_why, over) => {
    expect(shouldCompactWarm(warmTab(over))).toBe(false);
  });

  test("only the main loop's real calls keep its cache alive", () => {
    const frame = (over = {}) => ({ type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 400000 } }, ...over });
    expect(isMainApiCall(frame())).toBe(true);
    expect(isMainApiCall({ type: 'system', subtype: 'compact_boundary', compact_metadata: {} })).toBe(true);
    // A subagent refreshes its own prefix
    expect(isMainApiCall(frame({ parent_tool_use_id: 'toolu_1' }))).toBe(false);
    // /context answers with a synthetic frame of zeros
    expect(isMainApiCall({ type: 'assistant', message: { usage: { input_tokens: 0 } } })).toBe(false);
    expect(isMainApiCall({ type: 'result', usage: { input_tokens: 9 } })).toBe(false);
  });

  test('its command is recognized in a transcript, and nothing else is', () => {
    expect(IDLE_COMPACT_COMMAND.startsWith('/compact ')).toBe(true);
    expect(isIdleCompactCommand(IDLE_COMPACT_COMMAND)).toBe(true);
    expect(isIdleCompactCommand('/compact')).toBe(false);
    expect(isIdleCompactCommand('/compact keep the API notes')).toBe(false);
    expect(isIdleCompactCommand(undefined)).toBe(false);
  });
});

describe('createLimiter', () => {
  test('runs at most N jobs at once, the rest in order', async () => {
    const limiter = createLimiter(2);
    const order = [];
    const gates = [];
    const job = (i) => () => new Promise((resolve) => { order.push(`start ${i}`); gates[i] = resolve; });
    const runs = [0, 1, 2].map(i => limiter.run(job(i)));
    await Promise.resolve();
    expect(order).toEqual(['start 0', 'start 1']);
    expect(limiter.waiting).toBe(1);
    gates[0]();
    await runs[0];
    await Promise.resolve();
    expect(order).toEqual(['start 0', 'start 1', 'start 2']);
    gates[1]();
    gates[2]();
    await Promise.all(runs);
    expect(limiter.running).toBe(0);
  });

  test('a job that throws frees its slot', async () => {
    const limiter = createLimiter(1);
    await limiter.run(() => { throw new Error('boom'); });
    let ran = false;
    await limiter.run(async () => { ran = true; });
    expect(ran).toBe(true);
  });

  describe('a job that never settles', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

    test('gives its slot back after the timeout, so the others still run', async () => {
      expect(JOB_TIMEOUT_MS).toBe(10 * 60 * 1000);
      const limiter = createLimiter(1);
      const hung = limiter.run(() => new Promise(() => {}));
      let ran = false;
      const after = limiter.run(async () => { ran = true; });
      await tick();
      expect(ran).toBe(false);
      expect(limiter.running).toBe(1);
      jest.advanceTimersByTime(JOB_TIMEOUT_MS - 1);
      await tick();
      expect(ran).toBe(false);
      jest.advanceTimersByTime(1);
      await hung;
      await after;
      expect(ran).toBe(true);
      expect(limiter.running).toBe(0);
    });

    test('a job that settles late, after its timeout, does not free a second slot', async () => {
      const limiter = createLimiter(1, { timeoutMs: 1000 });
      let finishLate;
      limiter.run(() => new Promise((resolve) => { finishLate = resolve; }));
      jest.advanceTimersByTime(1000);
      await tick();
      expect(limiter.running).toBe(0);
      const gates = [];
      limiter.run(() => new Promise((resolve) => { gates.push(resolve); }));
      limiter.run(() => new Promise((resolve) => { gates.push(resolve); }));
      await tick();
      expect(limiter.running).toBe(1);
      // The first job ends now: it must not count itself out a second time
      finishLate();
      await tick();
      expect(limiter.running).toBe(1);
      expect(gates).toHaveLength(1);
    });
  });
});

describe('createWarmCompaction', () => {
  let now;
  beforeEach(() => {
    jest.useFakeTimers();
    now = NOW;
  });
  afterEach(() => jest.useRealTimers());

  const make = (state = {}, compact = jest.fn(async () => {})) => {
    const timer = createWarmCompaction({
      getState: () => ({ ...warmTab(), ...state }),
      compact,
      now: () => now,
      limiter: createLimiter(3),
    });
    return { timer, compact };
  };
  const advance = async (ms) => {
    now += ms;
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  test('compacts once, 54 minutes after the last API call', async () => {
    const { timer, compact } = make();
    timer.noteApiCall(now);
    await advance(53 * MIN);
    expect(compact).not.toHaveBeenCalled();
    await advance(1 * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0][0]).toEqual({ idleMs: 54 * MIN, tokens: 420000 });
    // One attempt per idle period
    await advance(3 * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    timer.destroy();
  });

  test('a new call starts the hour over', async () => {
    const { timer, compact } = make();
    timer.noteApiCall(now);
    await advance(50 * MIN);
    timer.noteApiCall(now);
    await advance(50 * MIN);
    expect(compact).not.toHaveBeenCalled();
    await advance(4 * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    timer.destroy();
  });

  test('a tab busy at 54 minutes is looked at again until 58, then left to the send-time guard', async () => {
    let busy = true;
    const compact = jest.fn(async () => {});
    const timer = createWarmCompaction({
      getState: () => ({ ...warmTab(), busy }),
      compact,
      now: () => now,
      limiter: createLimiter(3),
    });
    timer.noteApiCall(now);
    await advance(54 * MIN);
    await advance(1 * MIN);
    expect(compact).not.toHaveBeenCalled();
    busy = false;
    await advance(30 * 1000);
    expect(compact).toHaveBeenCalledTimes(1);
    timer.destroy();
  });

  test('never past the last start', async () => {
    const { timer, compact } = make({ busy: true });
    timer.noteApiCall(now);
    await advance(60 * MIN);
    expect(compact).not.toHaveBeenCalled();
    timer.destroy();
  });

  test('a restored conversation counts from its transcript, and one already past the window is left alone', async () => {
    const { timer, compact } = make();
    timer.noteApiCall(now - 70 * MIN);
    await advance(10 * MIN);
    expect(compact).not.toHaveBeenCalled();
    timer.noteApiCall(now - 40 * MIN);
    expect(timer.lastApiAt).toBe(now - 40 * MIN);
    await advance(14 * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    timer.destroy();
  });
});

describe('the idle summary brief and seed', () => {
  test('asks for the whole picture and what was left unfinished', () => {
    const request = buildHandoffRequest(420000, { reason: 'idle' });
    expect(parseHandoffRequest(request)).toEqual({ tokens: 420000, reason: 'idle' });
    expect(request).toContain('sat idle for more than an hour');
    expect(request).toContain('- Unfinished work:');
    expect(request).toContain('background tasks that were started');
  });

  test('round-trips a seed that says why', () => {
    const prompt = buildHandoffSeed({ text: 'and now?', summary: 'S', previousSessionId: 'cli-1', tokens: 420000, reason: 'idle' });
    expect(prompt).toContain('reason="idle"');
    expect(prompt).toContain('sat idle past its prompt cache');
    expect(parseHandoffSeed(prompt)).toEqual({ text: 'and now?', summary: 'S', previousSessionId: 'cli-1', tokens: 420000, reason: 'idle' });
  });

  test('a failed idle summary leaves the automatic handoff on', async () => {
    const events = [];
    const handoff = createContextHandoff({
      getThreshold: () => 500000,
      getUsedTokens: () => 600000,
      canStart: () => true,
      getCliSessionId: () => 'cli-1',
      sendRequest: async () => ({ success: true }),
      onSummarizing: (info) => events.push(['summarizing', info]),
      onReady: () => {},
      onFailed: (held, info) => events.push(['failed', held, info]),
      defer: (fn) => fn(),
    });
    await expect(handoff.summarizeElsewhere({ reason: 'idle', tokens: 1, previousSessionId: 'x', write: async () => null })).resolves.toBe(false);
    expect(events[0]).toEqual(['summarizing', { tokens: 1, threshold: 0, reason: 'idle' }]);
    expect(events.find(e => e[0] === 'failed')[2]).toEqual({ reason: 'idle' });
    expect(handoff.phase).toBe('idle');
  });
});

// ── In a chat tab ──────────────────────────────────────────────────────────

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `uuid-${++uuidSeq}` },
  configurable: true,
});

function makeApiMock(listeners, calls, answers) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ namespace, method, args });
      const answer = answers[`${namespace}.${method}`];
      return Promise.resolve(typeof answer === 'function' ? answer(...args) : (answer || { success: true, messages: [] }));
    }
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

describe('chat idle compaction', () => {
  let listeners, calls, answers, wrapper, view, settings, realNow;

  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); };
  const callsOf = (method) => calls.filter(c => c.namespace === 'chat' && c.method === method);
  const lastStart = () => callsOf('start').at(-1)?.args[0];
  const notices = () => [...wrapper.querySelectorAll('.chat-system-notice-text')].map(el => el.textContent);
  const at = (ms) => { Date.now = () => ms; };

  /** One turn of the live session: a frame with the window's occupancy, then its result. */
  const turn = async (contextTokens, result = 'done') => {
    const sid = view.getSessionId();
    listeners.onMessage({
      sessionId: sid,
      message: {
        type: 'assistant', session_id: 'cli-live',
        message: { role: 'assistant', content: [{ type: 'text', text: result }], usage: { input_tokens: 10, cache_read_input_tokens: contextTokens } },
      },
    });
    listeners.onMessage({ sessionId: sid, message: { type: 'result', subtype: 'success', result } });
    await flush();
  };

  /** The CLI's answer to /compact: the boundary, then the turn's end. */
  const compacted = async (pre, post, cliId = 'cli-old') => {
    const sid = view.getSessionId();
    listeners.onMessage({ sessionId: sid, message: { type: 'system', subtype: 'compact_boundary', session_id: cliId, compact_metadata: { trigger: 'manual', pre_tokens: pre, post_tokens: post } } });
    listeners.onMessage({ sessionId: sid, message: { type: 'result', subtype: 'success', result: '' } });
    await flush();
  };

  function open(options = {}) {
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, options);
  }

  beforeEach(() => {
    jest.resetModules();
    realNow = Date.now;
    listeners = {};
    calls = [];
    answers = {};
    window.electron_api = makeApiMock(listeners, calls, answers);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    settings = require('../../src/renderer/state/settings.state');
    settings.setSetting('contextHandoffEnabled', false);
  });

  afterEach(() => {
    Date.now = realNow;
    try { view?.destroy?.(); } catch (_) { /* best effort */ }
  });

  describe('a conversation reopened after its cache expired', () => {
    let statuses;
    const restore = async ({ tokens = 420000, idleMs = 3 * 60 * MIN } = {}) => {
      answers['chat.loadHistory'] = { success: true, messages: [], contextTokens: tokens, contextAt: realNow() - idleMs };
      statuses = [];
      // Owned by a tab that is not the one on screen
      open({ resumeSessionId: 'cli-old', terminalId: 'term-background', onStatusChange: (...args) => statuses.push(args) });
      await flush();
    };

    it('opens a new session on a Haiku summary, with the message in the same prompt', async () => {
      answers['chat.handoffSummary'] = { success: true, summary: '## Goal\nShip the fix.' };
      await restore();
      view.sendMessage('where were we?');
      await flush();

      const summary = callsOf('handoffSummary');
      expect(summary).toHaveLength(1);
      expect(summary[0].args[0]).toMatchObject({ resumeSessionId: 'cli-old', cwd: '/tmp/test' });
      expect(parseHandoffRequest(summary[0].args[0].prompt)).toEqual({ tokens: 420000, reason: 'idle' });

      const start = lastStart();
      expect(start.resumeSessionId).toBeUndefined();
      expect(parseHandoffSeed(start.prompt)).toEqual({
        text: 'where were we?', summary: '## Goal\nShip the fix.', previousSessionId: 'cli-old', tokens: 420000, reason: 'idle',
      });
      expect(notices().some(n => n.includes('Haiku summarizes it') && n.includes('420k'))).toBe(true);

      // The divider says what it came down to once the new session measures itself
      const divider = wrapper.querySelector('.chat-handoff-divider .chat-handoff-label');
      expect(divider.textContent).toContain('a summary of a 420k conversation left idle');
      await turn(18000, 'Here is where we were.');
      expect(divider.textContent).toContain('after the prompt cache expired, 420k → 18k');
    });

    it('resumes it with its whole history when the summary does not come back', async () => {
      answers['chat.handoffSummary'] = { success: false };
      await restore();
      view.sendMessage('where were we?');
      await flush();
      expect(lastStart()).toMatchObject({ resumeSessionId: 'cli-old', prompt: 'where were we?' });
      expect(notices().some(n => n.includes('The summary did not come back'))).toBe(true);
    });

    it.each([
      ['its cache is still warm', { idleMs: 20 * MIN }],
      ['it is small enough to re-read', { tokens: 60000 }],
    ])('resumes it as before when %s', async (_why, over) => {
      await restore(over);
      view.sendMessage('where were we?');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(lastStart()).toMatchObject({ resumeSessionId: 'cli-old', prompt: 'where were we?' });
    });

    it('resumes it as before when the setting is off', async () => {
      settings.setSetting('idleCompactEnabled', false);
      await restore();
      view.sendMessage('where were we?');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(lastStart().resumeSessionId).toBe('cli-old');
    });

    it('compacts a sleeping conversation before its cache expires, and lets it sleep again', async () => {
      // 54 minutes have just gone by: the timer fires a second after the restore
      await restore({ idleMs: 54 * MIN });
      await new Promise(r => setTimeout(r, 1100));
      await flush();
      const start = lastStart();
      expect(start).toMatchObject({ resumeSessionId: 'cli-old', prompt: IDLE_COMPACT_COMMAND });
      // Resumed only to compact: not a session starting, to the workflows
      expect(start.hibernated).toBe(true);
      // Not a bubble: nobody typed it
      expect(wrapper.querySelectorAll('.chat-msg-user')).toHaveLength(0);

      await compacted(420000, 12000);
      expect(notices().some(n => n.includes('compacted before the prompt cache expired, 420k → 12k'))).toBe(true);
      // Woken only to compact: closed again, resumable
      expect(callsOf('close').at(-1)?.args[0]).toMatchObject({ hibernate: true });
      expect(view.getSessionId()).toBeNull();
      // Nothing to read: the tab never went working, so it is not marked unread
      expect(statuses.some(([status]) => status === 'working')).toBe(false);
    });

    it('lets a slash command wake it as it is, and still guards the next message', async () => {
      answers['chat.handoffSummary'] = { success: true, summary: 'the summary' };
      await restore();
      view.sendMessage('/cost');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(callsOf('send').some(c => c.args[0].text === IDLE_COMPACT_COMMAND)).toBe(false);
      expect(lastStart()).toMatchObject({ resumeSessionId: 'cli-old', prompt: '/cost' });
    });

    it('gives the shared slot back when the tab closes mid-compaction', async () => {
      // Three tabs compacting at once fill the window's slots
      const views = [];
      const openOne = () => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        answers['chat.loadHistory'] = { success: true, messages: [], contextTokens: 420000, contextAt: realNow() - 54 * MIN };
        const { createChatView } = require('../../src/renderer/ui/components/ChatView');
        const v = createChatView(el, { id: 'p1', name: 'Test', path: '/tmp/test' }, { resumeSessionId: `cli-${views.length}`, terminalId: `term-${views.length}` });
        views.push(v);
        return v;
      };
      const compactingStarts = () => callsOf('start').filter(c => c.args[0].prompt === IDLE_COMPACT_COMMAND);
      for (let i = 0; i < 3; i++) openOne();
      await flush();
      await new Promise(r => setTimeout(r, 1100));
      await flush();
      expect(compactingStarts()).toHaveLength(3);

      // Closed before the CLI answered: no result will ever come for them
      for (const v of views) v.destroy();
      await flush();

      view = openOne();
      await flush();
      await new Promise(r => setTimeout(r, 1100));
      await flush();
      expect(compactingStarts()).toHaveLength(4);
      expect(compactingStarts().at(-1).args[0].resumeSessionId).toBe('cli-3');
    });

    it('lets a message typed during that compaction go out after it, to the compacted session', async () => {
      await restore({ idleMs: 54 * MIN });
      await new Promise(r => setTimeout(r, 1100));
      await flush();
      view.sendMessage('back already');
      await flush();
      expect(callsOf('send').some(c => c.args[0].text === 'back already')).toBe(false);
      await compacted(420000, 12000);
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ text: 'back already' });
      // Not put back to sleep under the user's message
      expect(callsOf('close')).toHaveLength(0);
    });
  });

  describe('a live conversation', () => {
    const live = async () => {
      at(NOW);
      open();
      view.sendMessage('build the thing');
      await flush();
      await turn(420000);
    };

    it('waits for a compaction in place when its background tasks still run', async () => {
      await live();
      const sid = view.getSessionId();
      require('../../src/renderer/state/backgroundTasks.state').taskStarted({ taskId: 'bg-1', sessionId: sid });

      at(NOW + 2 * 60 * MIN);
      view.sendMessage('did the build finish?');
      await flush();
      const sends = callsOf('send').map(c => c.args[0]);
      expect(sends.at(-1)).toMatchObject({ sessionId: sid, text: IDLE_COMPACT_COMMAND });
      // Held until the compaction is over
      expect(sends.some(s => s.text === 'did the build finish?')).toBe(false);
      // The session is kept: its task would be orphaned by a new one
      expect(callsOf('close')).toHaveLength(0);

      await compacted(420000, 15000, 'cli-live');
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ sessionId: sid, text: 'did the build finish?' });
      expect(notices().some(n => n.includes('compacted in place before sending, 420k → 15k'))).toBe(true);
    });

    it('moves to a new session on a summary when nothing runs in it', async () => {
      answers['chat.handoffSummary'] = { success: true, summary: 'the summary' };
      await live();
      const old = view.getSessionId();
      at(NOW + 2 * 60 * MIN);
      view.sendMessage('next step');
      await flush();
      expect(callsOf('handoffSummary')[0].args[0].resumeSessionId).toBe('cli-live');
      expect(callsOf('close').map(c => c.args[0].sessionId)).toContain(old);
      expect(view.getSessionId()).not.toBe(old);
      expect(parseHandoffSeed(lastStart().prompt)).toMatchObject({ text: 'next step', summary: 'the summary', reason: 'idle' });
    });

    it('goes on in the same session, history and all, when the summary fails', async () => {
      answers['chat.handoffSummary'] = { success: false };
      await live();
      const old = view.getSessionId();
      at(NOW + 2 * 60 * MIN);
      view.sendMessage('next step');
      await flush();
      expect(callsOf('close')).toHaveLength(0);
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ sessionId: old, text: 'next step' });
    });

    it('sends as before within the hour', async () => {
      await live();
      at(NOW + 40 * MIN);
      view.sendMessage('next step');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ text: 'next step' });
    });

    it.each(['/context', '/cost', '/usage', '/status', '/help'])('lets %s through on a cold cache, and guards the next message', async (command) => {
      answers['chat.handoffSummary'] = { success: true, summary: 'the summary' };
      await live();
      const sid = view.getSessionId();
      at(NOW + 2 * 60 * MIN);
      view.sendMessage(command);
      await flush();
      // Neither compacted nor summarized: the command goes out as typed
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(callsOf('send').some(c => c.args[0].text === IDLE_COMPACT_COMMAND)).toBe(false);
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ sessionId: sid, text: command });
      // A local command answers without an API call: the cache is still cold
      listeners.onMessage({ sessionId: sid, message: { type: 'result', subtype: 'success', result: '' } });
      await flush();

      view.sendMessage('next step');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(1);
      expect(callsOf('send').some(c => c.args[0].text === 'next step')).toBe(false);
    });

    it('lets a /compact typed by hand through', async () => {
      await live();
      at(NOW + 2 * 60 * MIN);
      view.sendMessage('/compact');
      await flush();
      expect(callsOf('handoffSummary')).toHaveLength(0);
      expect(callsOf('send').at(-1).args[0]).toMatchObject({ text: '/compact' });
    });
  });

  describe('replayed', () => {
    const replay = async (messages) => {
      answers['chat.loadHistory'] = { success: true, contextTokens: 9197, messages };
      open({ resumeSessionId: 'cli-old' });
      await flush();
      await new Promise(r => setTimeout(r, 50));
    };

    // The order the CLI writes them in (checked on a real transcript): the
    // boundary, then the command, then its output
    it('draws its compaction as one line that says why, with both sizes', async () => {
      await replay([
        { role: 'user', text: 'build the thing' },
        { role: 'notice', icon: 'compact', preTokens: 196597, postTokens: 9197 },
        { role: 'user', text: IDLE_COMPACT_COMMAND },
        { role: 'notice', icon: 'command', text: 'Compacted' },
      ]);
      // The command is not drawn as something the user typed
      expect(wrapper.querySelectorAll('.chat-msg-user')).toHaveLength(1);
      expect(notices()).toEqual(['Compacted automatically after the conversation sat idle, 196.6k → 9.2k', 'Compacted']);
    });

    it('draws a compaction typed by hand as before, with both sizes', async () => {
      await replay([
        { role: 'notice', icon: 'compact', preTokens: 196597, postTokens: 9197 },
        { role: 'user', text: '/compact' },
      ]);
      expect(notices()).toEqual(['Conversation compacted, 196.6k → 9.2k']);
      expect(wrapper.querySelectorAll('.chat-msg-user')).toHaveLength(1);
    });

    it('still says why when the boundary carried no sizes', async () => {
      await replay([
        { role: 'notice', icon: 'compact', preTokens: 0 },
        { role: 'user', text: IDLE_COMPACT_COMMAND },
      ]);
      expect(notices()).toEqual(['Conversation compacted', expect.stringContaining('Compacted automatically')]);
    });
  });
});
