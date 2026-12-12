/**
 * Consecutive calls of one tool fold into a group whose header carries one
 * status for all of them. A tool drawn as a custom card (CronCreate,
 * ScheduleWakeup...) replaces its own status pill with its markup, so the group
 * used to wait for a pill that never came and spun for ever after both calls
 * had answered.
 */

function makeApiMock(listeners) {
  const ns = () => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      return Promise.resolve({ success: true, messages: [] });
    },
  });
  return new Proxy({}, { get: () => ns() });
}

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `group-uuid-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('a group of custom tool cards', () => {
  let listeners, wrapper, view, sessionId;
  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
  const emit = (message) => listeners.onMessage({ sessionId, message });
  const streamEvent = (event) => emit({ type: 'stream_event', event });
  const cronCall = (index, id) => {
    streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'CronCreate' } });
    streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ cron: '0 9 * * *', prompt: `check ${id}` }) } });
    streamEvent({ type: 'content_block_stop', index });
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
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* best effort */ }
  });

  it('stops spinning once every call in it has answered', () => {
    cronCall(0, 'toolu_a');
    cronCall(1, 'toolu_b');
    const group = wrapper.querySelector('.chat-tool-group');
    expect(group).toBeTruthy();
    expect(group.querySelectorAll('.chat-tool-group-items > .chat-tool-card')).toHaveLength(2);
    const status = () => group.querySelector('.chat-tool-group-status');
    expect(status().classList.contains('running')).toBe(true);

    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'Scheduled', is_error: true }] } });
    expect(status().classList.contains('running')).toBe(true);
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'Scheduled', is_error: true }] } });
    expect(status().classList.contains('running')).toBe(false);
    expect(status().classList.contains('complete')).toBe(true);
  });
});
