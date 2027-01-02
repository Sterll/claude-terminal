/**
 * An answered request_user_action card stays in the conversation.
 *
 * It used to fold away to nothing once the user clicked "Done" or "I can't",
 * and it has no tool card above it, so the request left no trace: not the
 * steps, not the note or the reason the user sent, not where in the
 * conversation it was answered. A replayed conversation showed it as a bare
 * tool call at best. It now settles into a one-line summary of how it ended,
 * with the user's words under it and the steps a click away, live and on
 * replay alike.
 */

const { readUserActionResult, cannotMessage } = require('../../src/shared/user-action');

const TOOL = 'mcp__claude-terminal__request_user_action';
const INPUT = { title: 'Create a test API key', instructions: '1. Open the console\n2. Put the key in `.env`' };

const DONE_TEXT = 'The user marked it done.\nCheck the result where you can before relying on it, then carry on.';
const doneWith = (note) => `The user marked it done.\nTheir note: ${note}\nCheck the result where you can before relying on it, then carry on.`;

describe('readUserActionResult', () => {
  it('reads "Done" with and without a note', () => {
    expect(readUserActionResult(DONE_TEXT)).toEqual({ outcome: 'done', note: '' });
    expect(readUserActionResult(doneWith('key in .env'))).toEqual({ outcome: 'done', note: 'key in .env' });
    expect(readUserActionResult(doneWith('line one\nline two'))).toEqual({ outcome: 'done', note: 'line one\nline two' });
  });

  it('reads "I can\'t" back from the message the card sends', () => {
    expect(readUserActionResult(cannotMessage('no admin rights'))).toEqual({ outcome: 'cannot', note: 'no admin rights' });
    expect(readUserActionResult(cannotMessage(''))).toEqual({ outcome: 'cannot', note: '' });
    // The CLI's own copy of a refused call carries an "Error: " prefix
    expect(readUserActionResult(`Error: ${cannotMessage('blocked')}`)).toEqual({ outcome: 'cannot', note: 'blocked' });
  });

  it('tells a call cut short from one never answered', () => {
    expect(readUserActionResult('[Tool call interrupted: the session ended while this call was running.]').outcome).toBe('interrupted');
    expect(readUserActionResult("The user doesn't want to proceed with this tool use.").outcome).toBe('interrupted');
    expect(readUserActionResult('').outcome).toBe('none');
    expect(readUserActionResult(undefined).outcome).toBe('none');
    expect(readUserActionResult('Nobody was shown this: the session is not running in a chat tab.').outcome).toBe('none');
  });
});

// ── ChatView ──

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `action-card-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
if (typeof global.CSS === 'undefined') global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = (s) => String(s).replace(/["\\]/g, '\\$&');

const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)); };

/** api mock: `on*` captures its callback, `chat.loadHistory` replays `history`, the rest records and succeeds. */
function makeApiMock(listeners, calls, history = []) {
  const ns = (name) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ ns: name, method, args });
      if (name === 'chat' && method === 'loadHistory') {
        return Promise.resolve({ success: true, messages: history, total: null, truncated: false, contextTokens: 0 });
      }
      if (name === 'chat' && method === 'respondPermission') return Promise.resolve(true);
      return Promise.resolve({ success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: (_t, name) => ns(name) });
}

describe('the action card in a live conversation', () => {
  let listeners, calls, wrapper, view, sessionId;

  const emit = (message) => listeners.onMessage({ sessionId, message });
  const streamEvent = (event) => emit({ type: 'stream_event', event });
  const streamToolUse = (index, id) => {
    streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: TOOL } });
    streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(INPUT) } });
    streamEvent({ type: 'content_block_stop', index });
  };
  const toolResult = (id, content, isError = false) => emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
  });
  const prompt = (requestId, toolUseID) => listeners.onPermissionRequest({ sessionId, requestId, toolName: TOOL, input: INPUT, toolUseID });
  const card = () => wrapper.querySelector('.chat-action-card');

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    window.electron_api = makeApiMock(listeners, calls);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' });
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
    expect(sessionId).toBeTruthy();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('draws no tool card of its own: the action card is the call\'s record', () => {
    streamToolUse(0, 'toolu_a');
    expect(wrapper.querySelector('.chat-tool-card')).toBeNull();
  });

  it('stays after "Done", saying so, with the note and the steps on demand', async () => {
    streamToolUse(0, 'toolu_a');
    prompt('r1', 'toolu_a');
    card().querySelector('.chat-action-note').value = 'key in .env';
    card().querySelector('[data-action="allow"]').click();
    await flush();

    const el = card();
    expect(el).toBeTruthy();
    expect(el.classList.contains('settled')).toBe(true);
    expect(el.classList.contains('outcome-done')).toBe(true);
    expect(el.classList.contains('collapsing')).toBe(false);
    expect(el.querySelector('.chat-action-summary-title').textContent).toBe(INPUT.title);
    expect(el.querySelector('.chat-action-reply-text').textContent).toBe('key in .env');
    // The note still reaches the tool with the call
    const respond = calls.find(c => c.ns === 'chat' && c.method === 'respondPermission');
    expect(respond.args[0].result).toMatchObject({ behavior: 'allow', updatedInput: { ...INPUT, note: 'key in .env' } });

    const steps = el.querySelector('.chat-action-steps');
    expect(steps.hidden).toBe(true);
    el.querySelector('.chat-action-summary').click();
    expect(steps.hidden).toBe(false);
    expect(el.classList.contains('expanded')).toBe(true);
    expect(steps.textContent).toContain('Open the console');
    el.querySelector('.chat-action-summary').click();
    expect(steps.hidden).toBe(true);

    // The result that follows says the same: the card is not drawn twice
    toolResult('toolu_a', [{ type: 'text', text: doneWith('key in .env') }]);
    expect(wrapper.querySelectorAll('.chat-action-card')).toHaveLength(1);
  });

  it('stays after "I can\'t", with the reason the model was given', async () => {
    streamToolUse(0, 'toolu_a');
    prompt('r1', 'toolu_a');
    card().querySelector('[data-action="deny"]').click();
    // The button that sends the reason shows up usable, not greyed out with
    // the others (it used to be reachable with Enter only)
    expect(card().querySelector('[data-action="deny-send"]').disabled).toBe(false);
    card().querySelector('.chat-perm-feedback-input').value = 'no admin rights';
    card().querySelector('[data-action="deny-send"]').click();
    await flush();

    const respond = calls.find(c => c.ns === 'chat' && c.method === 'respondPermission');
    expect(respond.args[0].result).toEqual({ behavior: 'deny', message: cannotMessage('no admin rights') });
    expect(card().classList.contains('outcome-cannot')).toBe(true);
    expect(card().querySelector('.chat-action-reply-text').textContent).toBe('no admin rights');
  });

  it('leaves an ordinary permission card\'s "deny with feedback" usable too', () => {
    listeners.onPermissionRequest({ sessionId, requestId: 'r9', toolName: 'Bash', input: { command: 'ls' } });
    const perm = wrapper.querySelector('.chat-perm-card:not(.chat-action-card)');
    perm.querySelector('[data-action="deny"]').click();
    expect(perm.querySelector('[data-action="deny-send"]').disabled).toBe(false);
    expect(perm.querySelector('[data-action="allow"]').disabled).toBe(true);
  });

  it('settles from the result when it was answered from another surface', async () => {
    streamToolUse(0, 'toolu_a');
    prompt('r1', 'toolu_a');
    listeners.onPermissionResolved({ sessionId, requestId: 'r1', reason: 'answered' });
    expect(card().classList.contains('stale')).toBe(true);

    toolResult('toolu_a', [{ type: 'text', text: doneWith('done from my phone') }]);
    expect(card().classList.contains('stale')).toBe(false);
    expect(card().classList.contains('outcome-done')).toBe(true);
    expect(card().querySelector('.chat-action-reply-text').textContent).toBe('done from my phone');
  });

  it('draws the card from the result when no prompt reached this view', () => {
    streamToolUse(0, 'toolu_b');
    toolResult('toolu_b', 'Nobody was shown this: the session is not running in a chat tab.', true);
    expect(card().classList.contains('outcome-none')).toBe(true);
    expect(card().querySelector('.chat-action-summary-title').textContent).toBe(INPUT.title);
  });
});

describe('what was put aside while the user was away', () => {
  const { asideReason } = require('../../src/shared/away');
  const QUESTION = { questions: [{ question: 'Which database?', header: 'DB', options: [] }] };
  const open = async (history) => {
    jest.resetModules();
    const listeners = {};
    window.electron_api = makeApiMock(listeners, [], history);
    document.body.innerHTML = '<div id="w"></div>';
    const wrapper = document.getElementById('w');
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    const view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, history ? { resumeSessionId: 'sess-1' } : {});
    await flush();
    return { listeners, wrapper, view };
  };
  const notices = (wrapper) => [...wrapper.querySelectorAll('.chat-system-notice')].map((el) => el.textContent).filter((s) => s.includes('kept for later') || s.includes('plus tard'));

  it('is one line in the conversation, live and replayed, and no card', async () => {
    const calls = [
      { id: 'toolu_q', name: 'AskUserQuestion', input: QUESTION, said: asideReason(['Which database?'], 'Carry on.') },
      { id: 'toolu_a', name: TOOL, input: INPUT, said: asideReason([INPUT.title], 'Carry on.') },
    ];
    const live = await open();
    live.view.sendMessage('go');
    await flush();
    const emit = (message) => live.listeners.onMessage({ sessionId: live.view.getSessionId(), message });
    calls.forEach((c, index) => {
      emit({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: c.name } } });
      emit({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } } });
      emit({ type: 'stream_event', event: { type: 'content_block_stop', index } });
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: c.said, is_error: true }] } });
    });
    await flush();
    const seen = notices(live.wrapper);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('Which database?');
    expect(seen[1]).toContain(INPUT.title);
    expect(live.wrapper.querySelector('.chat-action-card, .chat-question-card')).toBeNull();
    live.view.destroy();

    const replay = await open(calls.flatMap((c) => [
      { role: 'assistant', type: 'tool_use', toolName: c.name, toolInput: c.input, toolUseId: c.id },
      { role: 'tool_result', toolUseId: c.id, output: c.said, isError: true },
    ]));
    expect(notices(replay.wrapper)).toEqual(seen);
    expect(replay.wrapper.querySelector('.chat-action-card, .chat-question-card')).toBeNull();
    replay.view.destroy();
  });
});

describe('the action card in a replayed conversation', () => {
  let listeners, calls, wrapper, view;

  const history = [
    { role: 'user', text: 'set it up', uuid: 'u-0' },
    { role: 'assistant', type: 'tool_use', toolName: TOOL, toolInput: INPUT, toolUseId: 'toolu_1' },
    { role: 'tool_result', toolUseId: 'toolu_1', output: cannotMessage('no admin rights') },
    { role: 'assistant', type: 'tool_use', toolName: TOOL, toolInput: { title: 'Sign in', instructions: 'Run `login`' }, toolUseId: 'toolu_2' },
    { role: 'tool_result', toolUseId: 'toolu_2', output: DONE_TEXT },
    { role: 'assistant', type: 'tool_use', toolName: TOOL, toolInput: { title: 'Still open', instructions: 'Wait' }, toolUseId: 'toolu_3' },
  ];

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    window.electron_api = makeApiMock(listeners, calls, history);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, { resumeSessionId: 'sess-1' });
    await flush();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('comes back as the answered card, not as a bare tool call', () => {
    const cards = Array.from(wrapper.querySelectorAll('.chat-action-card.settled.history'));
    expect(cards.map(c => c.dataset.outcome)).toEqual(['cannot', 'done', 'none']);
    expect(cards[0].querySelector('.chat-action-summary-title').textContent).toBe(INPUT.title);
    expect(cards[0].querySelector('.chat-action-reply-text').textContent).toBe('no admin rights');
    expect(cards[1].querySelector('.chat-action-reply')).toBeNull();
    expect(wrapper.querySelector('.chat-tool-card')).toBeNull();
  });

  it('opens its steps on a click', () => {
    const el = wrapper.querySelector('.chat-action-card.settled');
    el.querySelector('.chat-action-summary').click();
    expect(el.querySelector('.chat-action-steps').hidden).toBe(false);
  });
});
