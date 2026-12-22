/**
 * A reply that was cut off (`aborted: true`, SDK 0.3.339+).
 *
 * The CLI keeps a reply an interrupt or a broken stream stopped as an ordinary
 * assistant message flagged `aborted`. Drawn without a mark it reads as
 * complete even when it ends mid-word. Three things are pinned here: which
 * messages count as cut (chat/abortedReply.js), that the live view marks the
 * bubble the text streamed into, and that a replayed transcript carries the
 * mark too. The marker must also survive the pruner's flatten to markup.
 */

const {
  endsOnText, isCutReply, abortedMarkerHtml, markReplyAborted, MARKER_CLASS,
} = require('../../src/renderer/ui/components/chat/abortedReply');

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const deps = { t: (key) => ({ 'chat.replyCutOff': 'Cut', 'chat.replyCutOffHint': 'Stopped "early"' }[key] || key), escapeHtml };

describe('abortedReply (pure)', () => {
  const frame = (content, extra = {}) => ({ type: 'assistant', aborted: true, message: { content }, ...extra });

  it('counts a main-thread reply whose last block is text', () => {
    expect(isCutReply(frame([{ type: 'text', text: 'Half a sente' }]))).toBe(true);
    expect(isCutReply(frame([{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Half' }]))).toBe(true);
  });

  it('ignores a reply that completed normally', () => {
    expect(isCutReply({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } })).toBe(false);
    expect(isCutReply(frame([{ type: 'text', text: 'Done.' }], { aborted: false }))).toBe(false);
  });

  it('does not mark text that a tool call or thinking followed: that text was complete', () => {
    expect(isCutReply(frame([{ type: 'text', text: 'Let me check' }, { type: 'tool_use', id: 't', name: 'Bash', input: {} }]))).toBe(false);
    expect(isCutReply(frame([{ type: 'text', text: 'Hmm' }, { type: 'thinking', thinking: 'x' }]))).toBe(false);
    expect(isCutReply(frame([{ type: 'thinking', thinking: 'only' }]))).toBe(false);
  });

  it('skips a trailing empty text block when finding where the reply stopped', () => {
    expect(endsOnText([{ type: 'text', text: 'Half' }, { type: 'text', text: '' }])).toBe(true);
    expect(endsOnText([])).toBe(false);
    expect(endsOnText(undefined)).toBe(false);
  });

  it('leaves a subagent frame to its card', () => {
    expect(isCutReply(frame([{ type: 'text', text: 'Half' }], { parent_tool_use_id: 'toolu_1' }))).toBe(false);
  });

  it('escapes the label and the tooltip', () => {
    const html = abortedMarkerHtml(deps);
    expect(html).toContain('title="Stopped &quot;early&quot;"');
    expect(html).toContain('<span>Cut</span>');
  });

  it('marks an element once, as plain markup that survives a rebuild from outerHTML', () => {
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-assistant';
    el.innerHTML = '<div class="chat-msg-content"><p>Half a sente</p></div>';
    expect(markReplyAborted(el, deps)).toBe(true);
    expect(markReplyAborted(el, deps)).toBe(true);
    expect(el.querySelectorAll(`.${MARKER_CLASS}`)).toHaveLength(1);
    expect(el.classList.contains('aborted')).toBe(true);
    // Outside the content, which finalizing a streamed block rewrites
    expect(el.querySelector('.chat-msg-content .' + MARKER_CLASS)).toBeNull();

    const holder = document.createElement('div');
    holder.innerHTML = el.outerHTML;
    const rebuilt = holder.firstElementChild;
    expect(rebuilt.querySelector(`.${MARKER_CLASS}`).getAttribute('title')).toBe('Stopped "early"');
  });

  it('does nothing without an element', () => {
    expect(markReplyAborted(null, deps)).toBe(false);
  });
});

// ── ChatView, live and replayed ──

function makeApiMock(listeners, calls, history = []) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ namespace, method, args });
      if (namespace === 'chat' && method === 'loadHistory') {
        return Promise.resolve({ success: true, messages: history, truncated: false, total: history.length });
      }
      return Promise.resolve({ success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `aborted-uuid-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)); };

describe('ChatView: a live reply cut off', () => {
  let listeners, calls, wrapper, view, sessionId;
  const emit = (message) => listeners.onMessage({ sessionId, message });
  const streamEvent = (event) => emit({ type: 'stream_event', event });
  const markers = () => wrapper.querySelectorAll('.chat-msg-assistant .chat-msg-aborted');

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
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('marks the bubble the text streamed into, and keeps the mark through the end of the turn', () => {
    streamEvent({ type: 'message_start', message: { model: 'claude-test' } });
    streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half a sente' } });
    // No content_block_stop, no message_stop: the stream was cut
    emit({ type: 'assistant', aborted: true, uuid: 'a-1', session_id: 'cli-1', message: { id: 'm1', content: [{ type: 'text', text: 'Half a sente' }] } });

    expect(wrapper.querySelectorAll('.chat-msg-assistant')).toHaveLength(1);
    expect(markers()).toHaveLength(1);

    listeners.onDone({ sessionId, interrupted: true });
    const bubble = wrapper.querySelector('.chat-msg-assistant');
    expect(bubble.querySelector('.chat-msg-content').textContent).toContain('Half a sente');
    expect(bubble.querySelectorAll('.chat-msg-aborted')).toHaveLength(1);
    expect(bubble.dataset.serializable).toBe('1');
  });

  it('marks a cut reply that arrives without a stream', () => {
    emit({ type: 'assistant', aborted: true, uuid: 'a-2', session_id: 'cli-1', message: { id: 'm2', content: [{ type: 'text', text: 'Never streamed, cut' }] } });
    expect(markers()).toHaveLength(1);
    expect(wrapper.querySelector('.chat-msg-assistant .chat-msg-content').textContent).toContain('Never streamed, cut');
  });

  it('leaves a reply that finished normally unmarked', () => {
    streamEvent({ type: 'message_start', message: {} });
    streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'All done.' } });
    streamEvent({ type: 'content_block_stop', index: 0 });
    emit({ type: 'assistant', uuid: 'a-3', session_id: 'cli-1', message: { id: 'm3', content: [{ type: 'text', text: 'All done.' }] } });
    streamEvent({ type: 'message_stop' });
    expect(markers()).toHaveLength(0);
  });
});

describe('ChatView: a replayed reply cut off', () => {
  let wrapper, view;

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('draws the mark on the replayed text that carries it, and only there', async () => {
    jest.resetModules();
    const listeners = {};
    const history = [
      { role: 'user', text: 'first', uuid: 'u-1' },
      { role: 'assistant', type: 'text', text: 'A whole answer.', uuid: 'a-1' },
      { role: 'user', text: 'second', uuid: 'u-2' },
      { role: 'assistant', type: 'text', text: 'Half a sente', uuid: 'a-2', aborted: true },
    ];
    window.electron_api = makeApiMock(listeners, [], history);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, { resumeSessionId: 'old-session' });
    await flush();

    const replies = [...wrapper.querySelectorAll('.chat-msg-assistant.history')];
    expect(replies.map(el => el.querySelector('.chat-msg-content').textContent.trim())).toEqual(['A whole answer.', 'Half a sente']);
    expect(replies[0].querySelector('.chat-msg-aborted')).toBeNull();
    expect(replies[1].querySelectorAll('.chat-msg-aborted')).toHaveLength(1);
  });
});
