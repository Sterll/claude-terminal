/**
 * Background tasks, the side column's lower section — the duration each row
 * reports, and when the section and the collapsed strip show them.
 *
 * ChatView holds two same-named duration helpers: `fmtDur` counts seconds,
 * `utils/format`'s export counts milliseconds. The drawer computes seconds, so
 * handing them to the millisecond one read every task as "0m" until it had run
 * for the better part of a day.
 */

/** api mock: `on*` captures its callback, everything else resolves to a bare success. */
function makeApiMock(listeners) {
  const ns = () => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      return Promise.resolve({ success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: () => ns() });
}

// jsdom does not scroll, and a new inline task card asks to be scrolled into
// view. The environment is this file's own, so the stub leaks nowhere.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `uuid-${++uuidSeq}` },
  configurable: true,
});

describe('background tasks section', () => {
  let listeners, wrapper, view, sessionId, store, now;

  /** The clock both the store and the drawer read. */
  const advance = (ms) => { now += ms; };

  // State notifies its subscribers on the next frame, so the drawer has not
  // re-rendered yet when the store call returns.
  const flush = () => new Promise(r => setTimeout(r, 0));

  const timeOf = (taskId) =>
    wrapper.querySelector(`.chat-task-row[data-task-id="${taskId}"] .chat-task-row-time`)?.textContent;

  const start = async (taskId, extra = {}) => {
    store.taskStarted({ taskId, sessionId, taskType: 'shell', description: `task ${taskId}`, ...extra });
    await flush();
  };

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    window.electron_api = makeApiMock(listeners);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' });
    // A real send opens the session, so the tasks below carry the id the
    // drawer filters on instead of bypassing that guard.
    view.sendMessage('go');
    await new Promise(r => setTimeout(r, 0));
    sessionId = view.getSessionId();
    expect(sessionId).toBeTruthy();

    // Same module instance the drawer resolved, since both requires follow the
    // same resetModules.
    store = require('../../src/renderer/state/backgroundTasks.state');
    now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    Date.now.mockRestore?.();
    try { store?.reset(); } catch (_) { /* teardown is best effort */ }
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('shows on the first task and counts it in seconds', async () => {
    expect(wrapper.querySelector('.chat-side-tasks').hidden).toBe(true);
    await start('t1');

    expect(wrapper.querySelector('.chat-side-tasks').hidden).toBe(false);
    expect(timeOf('t1')).toBe('0s');
  });

  it('pulses on the collapsed strip while a task runs, without reopening the column', async () => {
    document.body.classList.add('chat-side-collapsed');
    try {
      await start('t1');
      const signal = wrapper.querySelector('.chat-side-rail-tasks');
      expect(signal.hidden).toBe(false);
      expect(signal.classList.contains('running')).toBe(true);
      expect(document.body.classList.contains('chat-side-collapsed')).toBe(true);

      store.taskEnded({ taskId: 't1', sessionId, status: 'completed' });
      await flush();
      expect(signal.classList.contains('running')).toBe(false);
    } finally {
      document.body.classList.remove('chat-side-collapsed');
    }
  });

  it('reports a running task in minutes and seconds, not "0m"', async () => {
    await start('t1');
    advance(95_000);
    await start('t2'); // a second task re-renders the drawer off the moved clock

    expect(timeOf('t1')).toBe('1m 35s');
  });

  it('freezes a finished task at the time it actually took', async () => {
    await start('t1');
    advance(100_000);
    store.taskEnded({ taskId: 't1', sessionId, status: 'completed' });
    await flush();

    expect(timeOf('t1')).toBe('1m 40s');

    // Still the elapsed span, not a clock that keeps running after the end.
    advance(60_000);
    await start('t2');
    expect(timeOf('t1')).toBe('1m 40s');
  });

  it('reports hours for a long run', async () => {
    await start('t1');
    advance(2 * 3_600_000 + 5 * 60_000);
    await start('t2');

    expect(timeOf('t1')).toBe('2h 5m');
  });

  it('leaves another session\'s tasks out', async () => {
    store.taskStarted({ taskId: 'other', sessionId: 'someone-else', description: 'not mine' });
    await start('t1');

    expect(timeOf('other')).toBeUndefined();
    expect(timeOf('t1')).toBe('0s');
  });

  it('gives a reopened tab back the history it ran before', async () => {
    // What the tab comes back on is the CLI's id, and the work it did last
    // time was filed under that. A drawer keyed on the per-view handle would
    // show an empty list next to a transcript full of finished tasks.
    store.claimSession('uuid-a', 'uuid-a');
    store.taskStarted({ taskId: 'earlier', sessionId: 'uuid-a', description: 'ran before' });
    store.taskEnded({ taskId: 'earlier', sessionId: 'uuid-a', status: 'completed' });

    const reopened = document.createElement('div');
    document.body.appendChild(reopened);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    const view2 = createChatView(reopened, { id: 'p1', name: 'Test', path: '/tmp/test' }, { resumeSessionId: 'uuid-a' });
    try {
      expect(reopened.querySelector('.chat-task-row[data-task-id="earlier"]')).not.toBeNull();
    } finally {
      view2?.destroy?.();
    }
  });

  it('clears the finished list without dropping live work', async () => {
    await start('done');
    store.taskEnded({ taskId: 'done', sessionId, status: 'completed' });
    await start('live');

    wrapper.querySelector('.chat-tasks-clear').click();
    await flush();

    expect(timeOf('done')).toBeUndefined();
    // A clear that stopped reporting running tasks would be a lie.
    expect(timeOf('live')).toBe('0s');
  });

  it('with the brief turned off, the column is the tasks\' alone, live', async () => {
    const settings = require('../../src/renderer/state/settings.state');
    const chat = wrapper.querySelector('.chat-view');
    expect(chat.classList.contains('brief-off')).toBe(false);

    settings.setSetting('sessionBriefEnabled', false);
    await flush();
    expect(chat.classList.contains('brief-off')).toBe(true);
    // No tasks yet: the stylesheet hides the column and its strip.
    expect(chat.classList.contains('has-tasks')).toBe(false);

    await start('t1');
    expect(chat.classList.contains('has-tasks')).toBe(true);

    settings.setSetting('sessionBriefEnabled', true);
    await flush();
    expect(chat.classList.contains('brief-off')).toBe(false);
  });

  it('goes with the last row once nothing is left', async () => {
    await start('done');
    store.taskEnded({ taskId: 'done', sessionId, status: 'completed' });
    await flush();

    wrapper.querySelector('.chat-tasks-clear').click();
    await flush();

    expect(wrapper.querySelector('.chat-side-tasks').hidden).toBe(true);
  });

  it('reports a finished shell task at its command\'s own run time', async () => {
    // The command ran in the foreground before it was backgrounded; the
    // drawer's clock only starts at task_started and cannot know that.
    await start('t1');
    advance(10_000);
    store.taskEnded({ taskId: 't1', sessionId, status: 'completed', durationMs: 75_000 });
    await flush();

    expect(timeOf('t1')).toBe('1m 15s');
  });

  it('says a task was closed when the session resumed, and why', async () => {
    await start('t1');
    store.taskEnded({ taskId: 't1', sessionId: 'resumed-process', status: 'stopped', reason: 'unfinished_at_resume' });
    await flush();

    const row = wrapper.querySelector('.chat-task-row[data-task-id="t1"]');
    expect(row.classList.contains('stopped')).toBe(true);
    const note = row.querySelector('.chat-task-row-resume');
    expect(note).not.toBeNull();
    expect(note.textContent).toBe('Closed on resume');
    expect(note.getAttribute('title')).toBeTruthy();
    expect(note.getAttribute('title')).not.toBe(note.textContent);
  });

  it('settles the inline card on a resume bookend, with no card for an unknown task', async () => {
    listeners.onTaskUpdate({ sessionId, phase: 'started', taskId: 'card-1', description: 'long build' });
    const card = wrapper.querySelector('.chat-task-card[data-task-id="card-1"]');
    expect(card.classList.contains('running')).toBe(true);

    listeners.onTaskUpdate({ sessionId, phase: 'ended', taskId: 'card-1', status: 'stopped', reason: 'worker_restart' });
    expect(card.classList.contains('stopped')).toBe(true);
    expect(card.classList.contains('running')).toBe(false);
    expect(card.querySelector('.chat-task-resume-note')?.getAttribute('title')).toBeTruthy();

    // A task of a previous process: no duplicate card for it.
    listeners.onTaskUpdate({ sessionId, phase: 'ended', taskId: 'ghost', status: 'stopped', reason: 'unfinished_at_resume', taskType: 'local_agent' });
    expect(wrapper.querySelector('.chat-task-card[data-task-id="ghost"]')).toBeNull();
  });

  it('offers the clear only once something has finished', async () => {
    await start('t1');
    expect(wrapper.querySelector('.chat-tasks-clear').hidden).toBe(true);

    store.taskEnded({ taskId: 't1', sessionId, status: 'completed' });
    await flush();

    expect(wrapper.querySelector('.chat-tasks-clear').hidden).toBe(false);
  });
});
