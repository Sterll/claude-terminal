/**
 * Following a teleport tab to the local copy of its session
 * (components/terminal/teleportLink.js).
 *
 * The rules come from a real teleport (CLI 2.1.322): the copy is written only
 * once something is recorded in the tab, it carries the session's claude.ai
 * URL, and it gets a local id of its own. A wrong link would open somebody
 * else's conversation, so every doubtful case must link nothing.
 */

const {
  pickLocalCopy,
  watchTeleportedCopy,
  switchToChatWhenReady,
} = require('../../src/renderer/ui/components/terminal/teleportLink');

/** A scheduler the test steps by hand. */
function manualClock() {
  let t = 0;
  const queue = [];
  return {
    now: () => t,
    schedule: (fn, ms) => { const job = { fn, at: t + ms }; queue.push(job); return job; },
    cancel: (job) => { const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1); },
    async step(ms = 0) {
      t += ms;
      const due = queue.filter(j => j.at <= t);
      for (const j of due) queue.splice(queue.indexOf(j), 1);
      for (const j of due) await j.fn();
    },
    pending: () => queue.length,
  };
}

describe('pickLocalCopy', () => {
  it('takes the transcript that carries the cloud session', () => {
    expect(pickLocalCopy([{ id: 'a', fromCloud: false }, { id: 'b', fromCloud: true }])).toBe('b');
  });

  it('takes the one the hooks named, or the only new one, when none carries it', () => {
    expect(pickLocalCopy([{ id: 'a' }, { id: 'b' }], { hookedId: 'b' })).toBe('b');
    expect(pickLocalCopy([{ id: 'a' }])).toBe('a');
  });

  it('links nothing when in doubt', () => {
    expect(pickLocalCopy([])).toBeNull();
    expect(pickLocalCopy([{ id: 'a' }, { id: 'b' }])).toBeNull();
    expect(pickLocalCopy([{ id: 'a', fromCloud: true }, { id: 'b', fromCloud: true }])).toBeNull();
  });
});

describe('watchTeleportedCopy', () => {
  const td = { mode: 'terminal', claudeSessionId: null };

  it('reports the copy once it appears, leaving out what other tabs hold', async () => {
    const clock = manualClock();
    const calls = [];
    let disk = [];
    const api = { claude: { cloudLocalSessions: jest.fn(async (q) => {
      calls.push(q);
      const fresh = disk.filter(d => !(q.exclude || []).includes(d.id));
      return { ok: true, ids: disk.map(d => d.id), fresh };
    }) } };
    const onLinked = jest.fn();

    watchTeleportedCopy({
      api, terminalId: 1, projectPath: '/p', cloudId: 'cse_01X', known: ['old'],
      getTerminal: () => td, getClaimedIds: () => ['other-tab'], onLinked,
      now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });

    // Nothing written yet: the CLI keeps the replayed history in memory.
    await clock.step(3000);
    expect(onLinked).not.toHaveBeenCalled();
    expect(calls[0]).toEqual({ projectPath: '/p', exclude: ['old', 'other-tab'], cloudId: 'cse_01X' });

    // A chat started meanwhile in another tab, then the copy itself.
    disk = [{ id: 'old' }, { id: 'other-tab' }, { id: 'copy', fromCloud: true }];
    await clock.step(3000);
    expect(onLinked).toHaveBeenCalledWith('copy');
    expect(clock.pending()).toBe(0);
  });

  it('takes its own snapshot when none was taken before the launch', async () => {
    const clock = manualClock();
    const api = { claude: { cloudLocalSessions: jest.fn(async (q) => (q.exclude ? { ok: true, ids: [], fresh: [{ id: 'new' }] } : { ok: true, ids: ['old'] })) } };
    const onLinked = jest.fn();

    watchTeleportedCopy({
      api, terminalId: 1, projectPath: '/p', cloudId: 'cse_01X',
      getTerminal: () => td, getClaimedIds: () => [], onLinked,
      now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });
    await clock.step(0);
    expect(api.claude.cloudLocalSessions).toHaveBeenLastCalledWith({ projectPath: '/p' });
    await clock.step(3000);
    expect(api.claude.cloudLocalSessions).toHaveBeenLastCalledWith({ projectPath: '/p', exclude: ['old'], cloudId: 'cse_01X' });
    expect(onLinked).toHaveBeenCalledWith('new');
  });

  it('stops when the tab closes, and gives up after a while', async () => {
    const clock = manualClock();
    const api = { claude: { cloudLocalSessions: jest.fn(async () => ({ ok: true, ids: [], fresh: [] })) } };
    let open = true;
    watchTeleportedCopy({
      api, terminalId: 1, projectPath: '/p', cloudId: 'cse_01X', known: [],
      getTerminal: () => (open ? td : undefined), getClaimedIds: () => [], onLinked: jest.fn(),
      now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });
    await clock.step(3000);
    open = false;
    await clock.step(3000);
    expect(clock.pending()).toBe(0);

    const clock2 = manualClock();
    watchTeleportedCopy({
      api, terminalId: 1, projectPath: '/p', cloudId: 'cse_01X', known: [], giveUpMs: 5000,
      getTerminal: () => td, getClaimedIds: () => [], onLinked: jest.fn(),
      now: clock2.now, schedule: clock2.schedule, cancel: clock2.cancel,
    });
    await clock2.step(3000);
    await clock2.step(3000);
    expect(clock2.pending()).toBe(0);
  });
});

describe('switchToChatWhenReady', () => {
  it('switches once the turn that wrote the copy is over', async () => {
    const clock = manualClock();
    const tab = { mode: 'terminal', status: 'working', inputBuffer: '', lastInputAt: 0 };
    const switchToChat = jest.fn();
    switchToChatWhenReady({ terminalId: 1, getTerminal: () => tab, switchToChat, now: clock.now, schedule: clock.schedule, cancel: clock.cancel });

    await clock.step(0);
    expect(switchToChat).not.toHaveBeenCalled();
    tab.status = 'ready';
    await clock.step(500);
    expect(switchToChat).toHaveBeenCalledWith(1);
  });

  it('does not take a prompt that was never left for a finished turn', async () => {
    // The copy is written on submit, while the status may still read ready.
    const clock = manualClock();
    const tab = { mode: 'terminal', status: 'ready', inputBuffer: '', lastInputAt: 0 };
    const switchToChat = jest.fn();
    switchToChatWhenReady({ terminalId: 1, getTerminal: () => tab, switchToChat, now: clock.now, schedule: clock.schedule, cancel: clock.cancel });
    await clock.step(0);
    await clock.step(500);
    expect(switchToChat).not.toHaveBeenCalled();
  });

  it('never switches under the keyboard, nor a tab already in chat', async () => {
    const clock = manualClock();
    const tab = { mode: 'terminal', status: 'working', inputBuffer: '', lastInputAt: 0 };
    const switchToChat = jest.fn();
    switchToChatWhenReady({ terminalId: 1, getTerminal: () => tab, switchToChat, now: clock.now, schedule: clock.schedule, cancel: clock.cancel });
    await clock.step(0);
    tab.status = 'ready';
    tab.inputBuffer = 'half a sent';
    await clock.step(500);
    expect(switchToChat).not.toHaveBeenCalled();
    tab.inputBuffer = '';
    tab.lastInputAt = clock.now();
    await clock.step(500);
    expect(switchToChat).not.toHaveBeenCalled();
    await clock.step(2000);
    expect(switchToChat).toHaveBeenCalledTimes(1);

    const clock2 = manualClock();
    const chatTab = { mode: 'chat', status: 'ready' };
    const other = jest.fn();
    switchToChatWhenReady({ terminalId: 2, getTerminal: () => chatTab, switchToChat: other, now: clock2.now, schedule: clock2.schedule, cancel: clock2.cancel });
    await clock2.step(0);
    expect(other).not.toHaveBeenCalled();
    expect(clock2.pending()).toBe(0);
  });
});
