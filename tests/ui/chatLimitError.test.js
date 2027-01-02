/**
 * What the tab says when the CLI refuses a turn for a limit.
 *
 * One code covers several walls — `rate_limit` is the 429 for a five-hour
 * limit, a weekly limit and a spend cap alike — so the code alone cannot be
 * turned into a sentence. Only the CLI's own text says which limit was hit,
 * when it lifts, and what to do about it.
 *
 * And whatever it says, the offer to switch account has to survive being
 * closed: the account that ran out is still the one the tab is on.
 */

// `mock`-prefixed so the factory may close over it (jest hoists the mock above
// the declarations).
const mockSwitchModal = jest.fn(async () => null);
jest.mock('../../src/renderer/ui/components/AccountSwitchModal', () => ({
  showAccountSwitchModal: (...args) => mockSwitchModal(...args),
}));

function makeApiMock(listeners, calls, responses = {}) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ namespace, method, args });
      return Promise.resolve(responses[`${namespace}.${method}`] || { success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `uuid-${++uuidSeq}` },
  configurable: true,
});

const SPEND_CAP = "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your session limit resets 3:10pm (Europe/Paris)";

describe('chat limit error', () => {
  let listeners, calls, wrapper, view, sessionId;

  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };
  const errors = () => [...document.querySelectorAll('.chat-error-content')].map(el => el.textContent);

  beforeEach(async () => {
    jest.resetModules();
    mockSwitchModal.mockClear();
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

  it('keeps the sentence the CLI wrote instead of generic rate-limit advice', () => {
    listeners.onMessage({
      sessionId,
      message: {
        type: 'assistant',
        error: 'rate_limit',
        message: { role: 'assistant', content: [{ type: 'text', text: SPEND_CAP }] },
      },
    });

    // "Please wait a moment before sending another message" is advice that does
    // nothing for a spend cap, and it hides both the reset time and the way out.
    expect(errors()).toEqual([SPEND_CAP]);
  });

  it('falls back to our own phrasing when the frame carries no text', () => {
    listeners.onMessage({
      sessionId,
      message: { type: 'assistant', error: 'rate_limit', message: { role: 'assistant', content: [] } },
    });

    expect(errors()).toEqual(['Rate limit reached. Please wait a moment before sending another message.']);
  });

  it('leaves a way back to the switch when the offer is closed', async () => {
    listeners.onAccountLimit({
      sessionId, error: SPEND_CAP, activeAccountId: 'acc-max', projectId: null,
    });
    await flush();

    expect(mockSwitchModal).toHaveBeenCalledTimes(1);
    // Closing it used to end there: the only way back to the offer was to spend
    // another turn hitting the same wall.
    const action = document.querySelector('.chat-msg-error .chat-error-action');
    expect(action).toBeTruthy();

    action.click();
    await flush();
    expect(mockSwitchModal).toHaveBeenCalledTimes(2);
  });
});

describe('a turn cut off is picked up again on its own (chat/autoResume.js)', () => {
  let listeners, calls, view, sessionId, terminals;

  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };
  const made = (method) => calls.filter(c => c.method === method && c.namespace === 'sessionWait').map(c => c.args[0]);
  const answer = (usage) => listeners.onMessage({
    sessionId,
    message: { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage } },
  });
  const RESET = new Date(Date.now() + 3 * 3600 * 1000).toISOString();

  beforeEach(async () => {
    jest.resetModules();
    mockSwitchModal.mockReset();
    mockSwitchModal.mockImplementation(async () => null);
    listeners = {};
    calls = [];
    window.electron_api = makeApiMock(listeners, calls);
    document.body.innerHTML = '<div id="w"></div>';
    terminals = require('../../src/renderer/state/terminals.state');
    terminals.addTerminal(7, { mode: 'chat', name: 'My tab', project: { id: 'p1', path: '/tmp/test' } });
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(document.getElementById('w'), { id: 'p1', name: 'Test', path: '/tmp/test' }, { terminalId: 7 });
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
    // Refused on its very first message: the error frame is what names the conversation
    listeners.onMessage({ sessionId, message: { type: 'assistant', session_id: 'cli-1', error: 'rate_limit', message: { role: 'assistant', content: [] } } });
    await flush();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('plans the resume before offering another account, and says so in the offer', async () => {
    listeners.onAccountLimit({ sessionId, error: 'weekly limit', activeAccountId: 'a', projectId: 'p1', resetsAt: RESET });
    await flush();
    expect(made('set')).toEqual([expect.objectContaining({ cliSessionId: 'cli-1', kind: 'limit', auto: true, title: 'My tab', projectId: 'p1' })]);
    expect(Date.parse(made('set')[0].until)).toBeGreaterThan(Date.parse(RESET));
    expect(mockSwitchModal.mock.calls[0][0].autoResumeLabel).toBeTruthy();
  });

  it('plans nothing for a limit that waiting does not lift, or with the setting off', async () => {
    listeners.onAccountLimit({ sessionId, error: SPEND_CAP, activeAccountId: 'a', projectId: 'p1', resetsAt: null });
    await flush();
    require('../../src/renderer/state/settings.state').setSetting('chatAutoResume', false);
    listeners.onAccountLimit({ sessionId, error: 'weekly limit', activeAccountId: 'a', projectId: 'p1', resetsAt: RESET });
    await flush();
    expect(made('set')).toEqual([]);
    expect(mockSwitchModal).toHaveBeenCalledTimes(2);
    expect(mockSwitchModal.mock.calls[1][0].autoResumeLabel).toBe('');
  });

  it('lifts the plan once the API answers, which a local command does not', async () => {
    listeners.onAccountLimit({ sessionId, error: 'weekly limit', activeAccountId: 'a', projectId: 'p1', resetsAt: RESET });
    await flush();
    terminals.updateTerminal(7, { wait: { cliSessionId: 'cli-1', kind: 'limit', at: RESET, dueAt: null, auto: true } });
    answer({ input_tokens: 0, output_tokens: 0 });
    await flush();
    expect(calls.some(c => c.namespace === 'sessionWait' && c.method === 'clear')).toBe(false);
    answer({ input_tokens: 12, output_tokens: 3 });
    await flush();
    expect(made('clear')).toEqual(['cli-1']);
  });

  it('says it waits for the network, with a way to call it off', async () => {
    listeners.onMessage({
      sessionId,
      message: {
        type: 'assistant', error: 'server_error',
        message: { role: 'assistant', content: [{ type: 'text', text: "API Error: Can't reach the API server (ENOTFOUND)" }] },
      },
    });
    await flush();
    const button = document.querySelector('.chat-system-notice .chat-notice-action');
    expect(button).toBeTruthy();
    button.click();
    expect(document.querySelector('.chat-system-notice .chat-notice-action')).toBeNull();
  });
});
