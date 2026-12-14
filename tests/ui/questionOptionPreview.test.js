/**
 * AskUserQuestion option previews, on the real question card of ChatView.
 *
 * The SDK sends an option's preview as `preview`. The card read `markdown`,
 * a field nothing sends, so a session asking "post this reply as is?" put
 * the reply in a preview the user never saw.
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
  value: { ...(global.crypto || {}), randomUUID: () => `preview-uuid-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('AskUserQuestion option previews', () => {
  let listeners, wrapper, view, sessionId;

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)); };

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

  function ask(options) {
    listeners.onPermissionRequest({
      sessionId, requestId: 'r1', toolName: 'AskUserQuestion',
      input: { questions: [{ question: 'Post this reply in the thread?', header: 'Reply', options }] },
    });
    return wrapper.querySelector('.chat-question-group');
  }
  const shown = (group) => [...group.querySelectorAll('.chat-question-preview')].filter((p) => !p.hidden).map((p) => p.textContent.trim());
  const option = (group, label) => group.querySelector(`.chat-question-option[data-label="${label}"]`);

  const REPLY = [
    { label: 'Post as is (Recommended)', description: 'In the thread only.', preview: 'Hi Sam, the fix ships on Friday.' },
    { label: 'Save as draft', description: 'You send it yourself.', preview: 'Saved as a draft in the thread.' },
    { label: 'Rewrite it', description: 'Start over.' },
  ];

  test('the first preview shows before anything is chosen', () => {
    const group = ask(REPLY);
    expect(group.classList.contains('has-preview')).toBe(true);
    expect(shown(group)).toEqual(['Hi Sam, the fix ships on Friday.']);
  });

  test('the preview follows the chosen option', () => {
    const group = ask(REPLY);
    option(group, 'Save as draft').click();
    expect(shown(group)).toEqual(['Saved as a draft in the thread.']);
    option(group, 'Post as is (Recommended)').click();
    expect(shown(group)).toEqual(['Hi Sam, the fix ships on Friday.']);
  });

  test('an option without a preview shows none, rather than another option\'s', () => {
    const group = ask(REPLY);
    option(group, 'Rewrite it').click();
    expect(shown(group)).toEqual([]);
  });

  test('a question without previews keeps the plain layout', () => {
    const group = ask([{ label: 'Yes', description: '' }, { label: 'No', description: '' }]);
    expect(group.classList.contains('has-preview')).toBe(false);
    expect(group.querySelector('.chat-question-preview')).toBeNull();
  });

  test('a preview is sanitised like any model-authored markdown', () => {
    const group = ask([
      { label: 'A', description: '', preview: 'Hello <img src="x" onerror="alert(1)"><script>alert(2)</script>' },
      { label: 'B', description: '' },
    ]);
    const pane = group.querySelector('.chat-question-preview');
    expect(pane.querySelector('script')).toBeNull();
    expect(pane.innerHTML).not.toMatch(/onerror/);
  });
});
