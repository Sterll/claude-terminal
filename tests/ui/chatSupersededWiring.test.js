/**
 * `supersedes` in a real chat view: a refused attempt streamed into the
 * transcript (text, a tool card, its result) is gone once the fallback
 * model's answer names it, and the fallback answer stays. The pure half is
 * covered in chatSuperseded.test.js; this pins the wiring in ChatView.js,
 * which is where an entry learns its uuid from the frame that follows it.
 */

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

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `superseded-uuid-${++uuidSeq}` },
  configurable: true,
});

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('superseded messages in the chat view', () => {
  let listeners, wrapper, view, sessionId;

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)); };
  const emit = (message) => listeners.onMessage({ sessionId, message });
  const streamEvent = (event) => emit({ type: 'stream_event', event });

  function streamText(index, text) {
    streamEvent({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    streamEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    streamEvent({ type: 'content_block_stop', index });
  }

  function streamTool(index, id) {
    streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'Bash' } });
    streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } });
    streamEvent({ type: 'content_block_stop', index });
  }

  const frame = (uuid, content, extra = {}) => emit({ type: 'assistant', uuid, session_id: 'cli-1', message: { role: 'assistant', content }, ...extra });
  const transcriptText = () => wrapper.querySelector('.chat-messages').textContent;

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    window.electron_api = makeApiMock(listeners);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' });
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('removes the refused attempt and keeps its replacement', () => {
    streamEvent({ type: 'message_start', message: { model: 'model-a' } });
    streamText(0, 'REFUSED-PARAGRAPH');
    frame('x1', [{ type: 'text', text: 'REFUSED-PARAGRAPH' }]);
    streamTool(1, 'toolu_x');
    frame('x2', [{ type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'ls' } }]);
    emit({ type: 'user', uuid: 'xr', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'out' }] } });
    expect(transcriptText()).toContain('REFUSED-PARAGRAPH');
    expect(wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_x"]')).toBeTruthy();

    streamEvent({ type: 'message_start', message: { model: 'model-b' } });
    streamText(0, 'FALLBACK-ANSWER');
    frame('b1', [{ type: 'text', text: 'FALLBACK-ANSWER' }], { supersedes: ['x1', 'x2', 'xr'] });

    expect(transcriptText()).not.toContain('REFUSED-PARAGRAPH');
    expect(wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_x"]')).toBeNull();
    expect(transcriptText()).toContain('FALLBACK-ANSWER');

    // The end-of-turn notice names them again: nothing more goes
    emit({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['x1', 'x2', 'xr'] });
    expect(transcriptText()).toContain('FALLBACK-ANSWER');
  });

  it("drops a response's call whose input could not be parsed", () => {
    streamEvent({ type: 'message_start', message: { model: 'model-a' } });
    streamText(0, 'FIRST-TRY');
    frame('x1', [{ type: 'text', text: 'FIRST-TRY' }]);
    // Drawn from the stream, never sent as a frame
    streamTool(1, 'toolu_broken');

    streamEvent({ type: 'message_start', message: { model: 'model-a' } });
    streamText(0, 'SECOND-TRY');
    frame('b1', [{ type: 'text', text: 'SECOND-TRY' }], { supersedes: ['x1'] });

    expect(transcriptText()).not.toContain('FIRST-TRY');
    expect(wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_broken"]')).toBeNull();
    expect(transcriptText()).toContain('SECOND-TRY');
  });

  it('leaves a turn without supersedes alone', () => {
    streamEvent({ type: 'message_start', message: { model: 'model-a' } });
    streamText(0, 'PLAIN-ANSWER');
    frame('a1', [{ type: 'text', text: 'PLAIN-ANSWER' }]);
    streamTool(1, 'toolu_ok');
    frame('a2', [{ type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: { command: 'ls' } }]);
    emit({ type: 'result', subtype: 'success' });

    expect(transcriptText()).toContain('PLAIN-ANSWER');
    expect(wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_ok"]')).toBeTruthy();
  });
});
