/**
 * A question the app's quit cut off comes back as a card to answer.
 *
 * Quitting the app closes every session, and the CLI answers a question still
 * open at that moment with a refusal and "[Request interrupted by user for tool
 * use]", both marked `interruptedByShutdown`. Replayed, the question had no
 * answers and drew nothing: a pilot whose question a child session waited on
 * looked idle, and the child sat on hold for nobody. The chat view, the tabs'
 * state and the transcript parsing are real; only the IPC is mocked.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));

const {
  RESTORED_PREFIX, findShutdownQuestion, answerText, parseAnswerText, isRestoredRequest,
} = require('../../src/renderer/ui/components/chat/interruptedQuestion');

const QUESTIONS = [{ question: 'Which base?', options: [{ label: 'main' }, { label: 'release' }] }];
const ask = (id = 'toolu_q') => ({ role: 'assistant', type: 'tool_use', toolName: 'AskUserQuestion', toolInput: { questions: QUESTIONS }, toolUseId: id });
const refused = (id = 'toolu_q', shutdown = true) => ({
  role: 'tool_result', toolUseId: id, output: "The user doesn't want to proceed with this tool use.",
  ...(shutdown ? { interruptedByShutdown: true } : {}),
});
const marker = (shutdown = true) => ({ role: 'user', text: '[Request interrupted by user for tool use]', ...(shutdown ? { interruptedByShutdown: true } : {}) });

describe('findShutdownQuestion', () => {
  it('finds the question the transcript ends on once the quit cut it off', () => {
    const msgs = [{ role: 'user', text: 'go' }, { role: 'assistant', type: 'thinking', text: '…' }, ask(), refused(), marker()];
    expect(findShutdownQuestion(msgs)).toEqual({ toolUseId: 'toolu_q', questions: QUESTIONS });
  });

  it('leaves alone a question the user stopped themselves', () => {
    expect(findShutdownQuestion([ask(), refused('toolu_q', false), marker(false)])).toBeNull();
  });

  it('leaves alone a question the conversation went on past', () => {
    expect(findShutdownQuestion([ask(), refused(), marker(), { role: 'user', text: 'never mind' }])).toBeNull();
    expect(findShutdownQuestion([ask(), refused(), { role: 'assistant', type: 'text', text: 'Moving on.' }])).toBeNull();
  });

  it('leaves alone an answered question and any other tool cut off', () => {
    expect(findShutdownQuestion([ask(), { ...refused(), answers: { 'Which base?': 'main' } }])).toBeNull();
    const bash = { role: 'assistant', type: 'tool_use', toolName: 'Bash', toolInput: {}, toolUseId: 'toolu_b' };
    expect(findShutdownQuestion([bash, refused('toolu_b'), marker()])).toBeNull();
    expect(findShutdownQuestion([])).toBeNull();
    expect(findShutdownQuestion(null)).toBeNull();
  });
});

describe('the answer message', () => {
  it('reads back what it carries, and nothing from any other message', () => {
    const answers = { 'Which base?': 'main', 'Squash?': 'yes, then rebase' };
    expect(parseAnswerText(answerText(answers))).toEqual(answers);
    expect(answerText(answers)).toMatch(/cut off when Claude Terminal closed/);
    expect(parseAnswerText('<question-answers>not json</question-answers>')).toBeNull();
    expect(parseAnswerText('plain prompt')).toBeNull();
    expect(parseAnswerText(undefined)).toBeNull();
  });

  it('tells a restored request id from a real one', () => {
    expect(isRestoredRequest(`${RESTORED_PREFIX}toolu_q`)).toBe(true);
    expect(isRestoredRequest('perm-123')).toBe(false);
    expect(isRestoredRequest(null)).toBe(false);
  });
});

// ── ChatView ──

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
if (typeof global.CSS === 'undefined') global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = (s) => String(s).replace(/["\\]/g, '\\$&');

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };
const project = { id: 'p1', name: 'acme', path: '/code/acme' };

function makeApi(calls, history) {
  return new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) return () => {};
      calls.push({ ns, method, args });
      if (ns === 'chat' && method === 'loadHistory') {
        return Promise.resolve({ success: true, messages: history, total: null, truncated: false, contextTokens: 0 });
      }
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
}

describe('a conversation the app quit under an open question', () => {
  let view, wrapper, state, calls;

  async function mount(history) {
    jest.resetModules();
    calls = [];
    window.electron_api = makeApi(calls, history);
    document.body.innerHTML = '';
    state = require('../../src/renderer/state/terminals.state');
    state.addTerminal('t1', { project, mode: 'chat', name: 'Billing revamp', tabId: 'tab-1' }, { activate: false });
    wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    document.body.appendChild(wrapper);
    view = require('../../src/renderer/ui/components/ChatView')
      .createChatView(wrapper, project, { terminalId: 't1', resumeSessionId: 'sess-1', background: true });
    await flush();
  }

  afterEach(() => {
    try { view?.destroy(); } catch (_) { /* teardown is best effort */ }
    view = null;
  });

  const card = () => wrapper.querySelector('.chat-question-card.restored:not(.resolved)');
  const pending = () => state.getTerminal('t1').pendingPermission;
  const started = () => calls.filter(c => c.ns === 'chat' && (c.method === 'start' || c.method === 'send'));
  const composer = () => wrapper.querySelector('.chat-input');

  test('the question comes back as a card, and the tab waits on the user again', async () => {
    await mount([{ role: 'user', text: 'plan the release', uuid: 'u-0' }, ask(), refused(), marker()]);

    expect(card()).toBeTruthy();
    expect(card().dataset.requestId).toBe(`${RESTORED_PREFIX}toolu_q`);
    expect(card().querySelector('.chat-question-text').textContent).toBe('Which base?');
    expect(pending()).toMatchObject({ requestId: `${RESTORED_PREFIX}toolu_q`, tool: 'AskUserQuestion', restored: true });
    // The CLI's interrupt line says what happened instead of posing as the user's words
    const bubbles = Array.from(wrapper.querySelectorAll('.chat-msg-user')).map(el => el.textContent);
    expect(bubbles.some(text => text.includes('Request interrupted'))).toBe(false);
    expect(wrapper.querySelector('.chat-system-notice')).toBeTruthy();
  });

  test('a question the user stopped stays stopped', async () => {
    await mount([ask(), refused('toolu_q', false), marker(false)]);
    expect(wrapper.querySelector('.chat-question-card')).toBeNull();
    expect(pending()).toBeFalsy();
  });

  test('answering it sends the answer with its question, and keeps the draft in the composer', async () => {
    await mount([ask(), refused(), marker()]);
    composer().appendChild(document.createTextNode('and then deploy'));

    card().querySelectorAll('.chat-question-option')[1].click();
    card().querySelector('.chat-question-submit').click();
    await flush();

    expect(card()).toBeNull();
    expect(pending()).toBeFalsy();
    const sent = started().map(c => c.args[0]?.prompt ?? c.args[0]?.text ?? '').join('\n');
    expect(parseAnswerText(sent)).toEqual({ 'Which base?': 'release' });
    // Drawn as the answered card, not as a bubble holding the frame
    const answered = wrapper.querySelector('.chat-question-card.resolved');
    expect(answered.querySelector('.chat-qa-answer').textContent).toBe('release');
    expect(wrapper.textContent).not.toContain('<question-answers>');
    expect(composer().textContent).toBe('and then deploy');
  });

  test('a message typed instead moves the conversation past the question', async () => {
    await mount([ask(), refused(), marker()]);
    view.sendMessage('use main');
    await flush();

    expect(wrapper.querySelector('.chat-question-card.restored')).toBeNull();
    expect(pending()).toBeFalsy();
  });

  test('the answer replays as the answered card', async () => {
    await mount([ask(), refused(), marker(), { role: 'user', text: answerText({ 'Which base?': 'main' }), uuid: 'u-1' }]);

    expect(card()).toBeNull();
    const answered = wrapper.querySelector('.chat-question-card.resolved.history');
    expect(answered.querySelector('.chat-qa-answer').textContent).toBe('main');
    expect(pending()).toBeFalsy();
  });
});
