/**
 * A message sent while Claude works (chat/queuedMessages.js), and one written
 * in the composer while a card waits (shared/replied-in-chat.js).
 *
 * The frames are the ones CLI 2.1.355 sends: `command_lifecycle` by message
 * uuid, `queued` when it takes the message, `started` when a turn reads it,
 * in the middle of a tool round or after the reply.
 */

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!global.CSS) global.CSS = { escape: (s) => String(s) };
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const { createQueuedMessages, BOUNDARY_MS } = require('../../src/renderer/ui/components/chat/queuedMessages');

const lifecycle = (uuid, state) => ({ type: 'command_lifecycle', command_uuid: uuid, state });
const call = id => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
const answer = id => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

beforeEach(() => jest.useFakeTimers());
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

describe('the line under a message sent during a turn', () => {
  let root, queue, deps;

  function setup(over = {}) {
    root = document.createElement('div');
    deps = {
      messagesEl: root, t: key => key, escapeHtml: s => s,
      backgroundWork: jest.fn(async () => ({ success: true })), stopTurn: jest.fn(), withdraw: jest.fn(async () => true),
      onWithdrawn: jest.fn(), onRead: jest.fn(), onTooLate: jest.fn(), ...over,
    };
    queue = createQueuedMessages(deps);
    queue.onFrame(lifecycle('opening', 'started'));
  }
  function bubble(uuid, sent = { text: uuid }) {
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-user queued';
    el.dataset.userMessageUuid = uuid;
    el.innerHTML = `<div class="chat-msg-content">${uuid}</div>${queue.lineHtml()}`;
    root.appendChild(el);
    queue.track(uuid, sent);
    return el;
  }
  const label = el => el.querySelector('.chat-msg-queue-label')?.textContent;
  const click = (el, action) => el.querySelector(`[data-queue-action="${action}"]`).click();

  it('says when it will be read, then that it was, then nothing', () => {
    setup();
    const el = bubble('a');
    expect(label(el)).toBe('chat.queued');
    expect(el.classList.contains('can-act')).toBe(false);
    queue.onFrame(lifecycle('a', 'queued'));
    expect(el.classList.contains('can-act')).toBe(true);
    queue.onFrame(lifecycle('a', 'started'));
    expect(label(el)).toBe('chat.queuedRead');
    expect(el.classList.contains('queued')).toBe(false);
    expect(el.querySelector('button')).toBeNull();
    expect(deps.onRead).toHaveBeenCalledTimes(1);
    queue.onTurnEnd();
    expect(el.querySelector('.chat-msg-queue')).toBeNull();
  });

  it('a reply that starts before the message is read leaves the line alone', () => {
    setup();
    const el = bubble('a');
    queue.onFrame(lifecycle('a', 'queued'));
    queue.onReplyStart();
    expect(label(el)).toBe('chat.queued');
  });

  it('never outlives the turn after, whatever became of the message', () => {
    setup();
    const el = bubble('a');
    queue.onFrame({ type: 'result' });
    queue.onReplyStart();
    expect(el.classList.contains('queued')).toBe(false);
    expect(el.querySelector('.chat-msg-queue')).toBeNull();
  });

  it('a CLI that says nothing: no button, and the line goes at the next reply', () => {
    setup();
    queue = createQueuedMessages(deps);
    const el = bubble('a');
    expect(el.classList.contains('can-act')).toBe(false);
    queue.onReplyStart();
    expect(el.classList.contains('queued')).toBe(false);
  });

  it('Now: a tool at work goes to the background, and the turn is not stopped', async () => {
    setup();
    const el = bubble('a');
    queue.onFrame(call('t1'));
    queue.onFrame(lifecycle('a', 'queued'));
    click(el, 'now');
    await jest.advanceTimersByTimeAsync(300);
    expect(deps.backgroundWork).toHaveBeenCalledTimes(1);
    queue.onFrame(answer('t1'));
    queue.onFrame(lifecycle('a', 'started'));
    await jest.advanceTimersByTimeAsync(BOUNDARY_MS * 2);
    expect(deps.stopTurn).not.toHaveBeenCalled();
  });

  it('Now: what cannot go to the background is stopped', async () => {
    setup({ backgroundWork: jest.fn(async () => { throw new Error('disabled'); }) });
    const el = bubble('a');
    queue.onFrame(call('t1'));
    queue.onFrame(lifecycle('a', 'queued'));
    click(el, 'now');
    await jest.advanceTimersByTimeAsync(BOUNDARY_MS - 100);
    expect(deps.stopTurn).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(200);
    expect(deps.stopTurn).toHaveBeenCalledTimes(1);
  });

  it('Now: a reply being written is stopped at once', async () => {
    setup();
    const el = bubble('a');
    queue.onFrame(call('t1'));
    queue.onFrame(answer('t1'));
    queue.onFrame(lifecycle('a', 'queued'));
    click(el, 'now');
    await jest.advanceTimersByTimeAsync(0);
    expect(deps.backgroundWork).not.toHaveBeenCalled();
    expect(deps.stopTurn).toHaveBeenCalledTimes(1);
  });

  it('Take back: the bubble goes and what it held comes back', async () => {
    setup();
    const sent = { text: 'a', images: [], mentions: [] };
    const el = bubble('a', sent);
    queue.onFrame(lifecycle('a', 'queued'));
    click(el, 'withdraw');
    await jest.advanceTimersByTimeAsync(0);
    expect(deps.withdraw).toHaveBeenCalledWith('a');
    expect(root.contains(el)).toBe(false);
    expect(deps.onWithdrawn).toHaveBeenCalledWith(sent);
  });

  it('Take back, too late: the bubble stays', async () => {
    setup({ withdraw: jest.fn(async () => false) });
    const el = bubble('a');
    queue.onFrame(lifecycle('a', 'queued'));
    click(el, 'withdraw');
    await jest.advanceTimersByTimeAsync(0);
    expect(root.contains(el)).toBe(true);
    expect(deps.onWithdrawn).not.toHaveBeenCalled();
    expect(deps.onTooLate).toHaveBeenCalledTimes(1);
  });

  it('reaches a bubble the pruner holds off screen', () => {
    setup({ getPruner: () => pruner });
    const el = bubble('a');
    el.remove();
    const pruner = { editStored: jest.fn(edit => edit(el)) };
    queue.onFrame(lifecycle('a', 'started'));
    expect(pruner.editStored.mock.calls[0][1]).toEqual({ mentions: ['a'] });
    expect(el.classList.contains('queued')).toBe(false);
  });
});

describe('in a chat tab', () => {
  let view, listeners, calls, wrapper;

  function mount(options = {}) {
    jest.resetModules();
    listeners = {};
    calls = [];
    window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
      get: (_t2, method) => (...args) => {
        if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
        calls.push({ ns, method, args });
        if (method === 'withdrawMessage') return Promise.resolve({ success: true, withdrawn: true });
        if (method === 'respondPermission') return Promise.resolve(true);
        return Promise.resolve({ success: true, messages: [] });
      },
    }) });
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    document.body.appendChild(wrapper);
    view = require('../../src/renderer/ui/components/ChatView').createChatView(wrapper, { id: 'p', name: 'Fixture', path: '/tmp/fixture' }, options);
  }
  afterEach(() => { try { view?.destroy(); } catch (_) { /* teardown is best effort */ } view = null; });

  const frame = message => listeners.onMessage({ sessionId: view.getSessionId(), message });
  const composer = () => wrapper.querySelector('.chat-input');
  const sends = () => calls.filter(c => c.method === 'send').map(c => c.args[0]);
  const answers = () => calls.filter(c => c.method === 'respondPermission').map(c => c.args[0]);
  async function type(text) {
    composer().textContent = text;
    wrapper.querySelector('.chat-send-btn').click();
    await jest.advanceTimersByTimeAsync(0);
  }
  async function working() {
    mount();
    await jest.advanceTimersByTimeAsync(150);
    await type('go');
    frame(lifecycle('opening', 'started'));
    frame({ type: 'stream_event', event: { type: 'message_start', message: {} } });
  }
  const QUESTIONS = [
    { question: 'Which HUD?', options: [{ label: 'One' }, { label: 'Two' }] },
    { question: 'Which bar?', options: [{ label: 'High' }, { label: 'Low' }] },
  ];
  const ask = (input, toolName = 'AskUserQuestion') => listeners.onPermissionRequest({ sessionId: view.getSessionId(), requestId: 'r1', toolName, input });

  it('a message taken back returns ahead of what is being typed', async () => {
    await working();
    await type('also the description');
    const [{ userMessageUuid }] = sends();
    frame(lifecycle(userMessageUuid, 'queued'));
    composer().textContent = 'and';
    wrapper.querySelector('[data-queue-action="withdraw"]').click();
    await jest.advanceTimersByTimeAsync(0);
    expect(composer().textContent).toBe('also the description\nand');
    expect(wrapper.querySelectorAll('.chat-msg-user')).toHaveLength(1);
  });

  it('a message the next turn opens on puts the tab back to work at once', async () => {
    await working();
    await type('then this');
    const [{ userMessageUuid }] = sends();
    frame(lifecycle(userMessageUuid, 'queued'));
    frame({ type: 'result', subtype: 'success' });
    expect(wrapper.querySelector('.chat-view.streaming')).toBeNull();
    frame(lifecycle(userMessageUuid, 'started'));
    expect(wrapper.querySelector('.chat-view.streaming')).not.toBeNull();
  });

  it('a message typed while a question waits is the answer, with what was chosen so far', async () => {
    await working();
    ask({ questions: QUESTIONS });
    await jest.advanceTimersByTimeAsync(2000);
    expect(composer().dataset.placeholder).not.toBe('');
    wrapper.querySelectorAll('.chat-question-group.active .chat-question-option')[1].click();
    wrapper.querySelector('.chat-question-submit').click();
    await type('two, with the logo of four');
    await jest.advanceTimersByTimeAsync(0);
    expect(sends()).toHaveLength(1);
    expect(answers()).toEqual([expect.objectContaining({
      requestId: 'r1', afterMessage: true,
      result: { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which HUD?': 'Two' }, annotations: { 'Which bar?': { unanswered: 'replied_in_chat' } } } },
    })]);
    const card = wrapper.querySelector('.chat-question-card');
    expect(card.classList.contains('resolved')).toBe(true);
    expect(card.querySelectorAll('.chat-qa-answer.in-chat')).toHaveLength(1);
  });

  it('an action card closes the same way', async () => {
    await working();
    ask({ title: 'Open Studio', instructions: '1. Open it' }, 'mcp__claude-terminal__request_user_action');
    await jest.advanceTimersByTimeAsync(2000);
    await type('done');
    const [{ result }] = answers();
    expect(result.behavior).toBe('deny');
    expect(require('../../src/shared/user-action').readUserActionResult(result.message)).toEqual({ outcome: 'replied', note: '' });
    expect(wrapper.querySelector('.chat-action-card.settled.outcome-replied')).not.toBeNull();
  });

  it('leaves the card alone for another session\'s message, a command, a card just shown and a permission', async () => {
    await working();
    ask({ questions: QUESTIONS });
    await type('sent as it came up');
    await jest.advanceTimersByTimeAsync(2000);
    view.sendMessage('from another tab');
    await jest.advanceTimersByTimeAsync(0);
    await type('/cost');
    expect(answers()).toEqual([]);
    expect(wrapper.querySelector('.chat-question-card.resolved')).toBeNull();

    await working();
    ask({ command: 'rm x' }, 'Bash');
    await jest.advanceTimersByTimeAsync(2000);
    await type('wait');
    expect(answers()).toEqual([]);
  });

  it('the line naming the model is written once per session, not at every turn', async () => {
    await working();
    const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-6' };
    frame(init);
    frame({ type: 'result', subtype: 'success' });
    frame(init);
    expect(wrapper.querySelectorAll('.chat-system-notice')).toHaveLength(1);
  });
});
