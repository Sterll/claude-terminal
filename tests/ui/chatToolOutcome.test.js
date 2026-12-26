/**
 * How a call ended, on its card: at work until its result, then done, failed,
 * refused or stopped, live and once the conversation is opened again. And what
 * a reopened conversation used to lose.
 */

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `outcome-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const REFUSAL = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
let listeners, wrapper, view, history;

async function mount(options) {
  jest.resetModules();
  listeners = {};
  const ns = (name) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) { listeners[`${name}.${method}`] = args[0]; return () => {}; }
      if (method === 'loadHistory') return Promise.resolve(history(args[0].limit));
      return Promise.resolve({ success: true, messages: [] });
    },
  });
  window.electron_api = new Proxy({}, { get: (_t, name) => ns(name) });
  document.body.innerHTML = '';
  wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  const { createChatView } = require('../../src/renderer/ui/components/ChatView');
  view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, options);
  await flush();
}

afterEach(() => { try { view?.destroy?.(); } catch (_) { /* best effort */ } });

const markOf = (el) => ['running', 'failed', 'refused', 'stopped'].find((c) => el.classList.contains(c)) || (el.classList.contains('complete') ? 'done' : null);
const cardOf = (id) => wrapper.querySelector(`.chat-tool-card[data-tool-use-id="${id}"]`);
const mark = (id) => markOf(cardOf(id).querySelector('.chat-tool-status'));

describe('live', () => {
  let sessionId;
  const emit = (message) => listeners['chat.onMessage']({ sessionId, message });
  const stream = (event, parent) => emit({ type: 'stream_event', event, ...(parent ? { parent_tool_use_id: parent } : {}) });
  const call = (index, id, name, input, parent) => {
    stream({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name } }, parent);
    stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, parent);
    stream({ type: 'content_block_stop', index }, parent);
  };
  const result = (id, content, isError, parent) => emit({ type: 'user', parent_tool_use_id: parent || null, message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });

  beforeEach(async () => {
    await mount();
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
    stream({ type: 'message_start', message: {} });
  });

  it('stays at work until its own result, past the end of the message', () => {
    call(0, 'a', 'Bash', { command: 'x' });
    call(1, 'b', 'Bash', { command: 'y' });
    stream({ type: 'message_stop' });
    expect([mark('a'), mark('b')]).toEqual(['running', 'running']);
    result('a', 'ok');
    result('b', 'Exit code 1', true);
    expect([mark('a'), mark('b')]).toEqual(['done', 'failed']);
    const group = wrapper.querySelector('.chat-tool-group');
    expect(markOf(group.querySelector('.chat-tool-group-status'))).toBe('failed');
    expect(group.querySelector('.chat-tool-group-failed').textContent).toContain('1');
    expect(cardOf('b').querySelector('.chat-tool-status').getAttribute('aria-label')).toBeTruthy();
  });

  it('spins for no call once the turn is over', () => {
    call(0, 'a', 'Bash', { command: 'x' });
    stream({ type: 'message_stop' });
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] });
    expect(mark('a')).toBe('stopped');
  });

  it('says why an edit did not go through, and does not count its file', async () => {
    call(0, 'e', 'Edit', { file_path: '/tmp/test/a.js', old_string: 'x', new_string: 'y' });
    const badge = () => wrapper.querySelector('.chat-tab[data-tab="changes"] [class*="badge"]')?.textContent;
    expect(badge()).toBe('1');
    cardOf('e').click();
    await flush();
    result('e', '<tool_use_error>String to replace not found in file.</tool_use_error>', true);
    await flush();
    expect(cardOf('e').querySelector('.chat-tool-output-notice.failed').textContent).toBe('String to replace not found in file.');
    expect(badge()).toBe('0');
  });

  it('tells a refusal from a failure, whatever reason the user gave', () => {
    call(0, 'r', 'Bash', { command: 'rm x' });
    listeners['chat.onPermissionRequest']({ sessionId, requestId: 'q', toolName: 'Bash', toolUseID: 'r', input: { command: 'rm x' } });
    const card = wrapper.querySelector('.chat-perm-card');
    card.querySelector('.chat-perm-btn.deny').click();
    card.querySelector('.chat-perm-feedback-input').value = 'not that one';
    card.querySelector('.chat-perm-btn.deny-send').click();
    result('r', 'not that one', true);
    expect(mark('r')).toBe('refused');
  });

  it('does not take a job the app kept itself for a failure', () => {
    const { HANDLED_BY_APP } = require('../../src/shared/tool-outcome');
    call(0, 'c', 'CronCreate', { cron: '0 9 * * *', prompt: 'x' });
    result('c', `Scheduled.\n${HANDLED_BY_APP}, so this shows as declined.`, true);
    expect(cardOf('c').dataset.toolDone).toBe('done');
    expect(cardOf('c').querySelector('.failed')).toBeNull();
  });

  it('marks an agent that did not start, and the failed call of one that did', () => {
    call(0, 'g', 'Agent', { subagent_type: 'nope', description: 'd' });
    result('g', "Agent type 'nope' not found.", true);
    const failed = wrapper.querySelector('.chat-subagent-card');
    expect(markOf(failed.querySelector('.chat-subagent-status'))).toBe('failed');
    expect(failed.querySelector('.chat-subagent-error').textContent).toContain('not found');

    call(1, 'h', 'Agent', { subagent_type: 'ok', description: 'd' });
    call(0, 'in', 'Bash', { command: 'x' }, 'h');
    const row = wrapper.querySelector('.sa-tool[data-tool-use-id="in"] .sa-tool-status');
    expect(row.classList.contains('complete')).toBe(false);
    result('in', 'Exit code 2', true, 'h');
    expect(markOf(row)).toBe('failed');
    result('h', 'report');
    expect(markOf(row)).toBe('failed');
    expect(markOf(wrapper.querySelectorAll('.chat-subagent-card')[1].querySelector('.chat-subagent-status'))).toBe('done');
  });

  it('says the API is being tried again, until it answers', () => {
    const retry = (attempt, more) => emit({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 600, error_status: 529, error: 'overloaded', ...more });
    const line = () => wrapper.querySelectorAll('.chat-api-retry');
    retry(1);
    expect(line()).toHaveLength(0);
    retry(2);
    retry(3, { retry_delay_ms: 5000, error_status: null, error: 'unknown' });
    expect(line()).toHaveLength(1);
    expect(line()[0].textContent).toContain('3/10');
    stream({ type: 'message_start', message: {} });
    expect(line()).toHaveLength(0);
  });

  it("shows the CLI's warnings, not its chatter", () => {
    emit({ type: 'system', subtype: 'informational', level: 'warning', content: 'Careful' });
    emit({ type: 'system', subtype: 'informational', level: 'info', content: 'Chatter' });
    emit({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: ['transcript'] });
    const notices = [...wrapper.querySelectorAll('.chat-system-notice.warning')].map((n) => n.textContent);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('Careful');
  });
});

describe('opened again', () => {
  const whole = (messages) => () => ({ success: true, total: messages.length, truncated: false, contextTokens: 0, messages });
  const use = (id, toolName, toolInput = {}) => ({ role: 'assistant', type: 'tool_use', toolUseId: id, toolName, toolInput });
  const answer = (id, output, more) => ({ role: 'tool_result', toolUseId: id, output, ...more });
  const user = (text, more) => ({ role: 'user', text, uuid: `u-${text}`, ...more });

  async function reopen(messages) {
    history = whole(messages);
    await mount({ resumeSessionId: 's' });
  }

  it('keeps how each call ended', async () => {
    await reopen([
      user('go'),
      use('a', 'Bash'), answer('a', 'ok'),
      use('b', 'Bash'), answer('b', 'Exit code 1', { isError: true }),
      use('r', 'Read'), answer('r', REFUSAL, { isError: true }),
      use('s', 'Glob'),
      use('g', 'Agent', { subagent_type: 'x' }), answer('g', 'not found', { isError: true }),
      user('next'),
    ]);
    expect(['a', 'b', 'r', 's'].map(mark)).toEqual(['done', 'failed', 'refused', 'stopped']);
    expect(markOf(wrapper.querySelector('.chat-tool-group-status'))).toBe('failed');
    expect(wrapper.querySelector('.chat-subagent-error').textContent).toBe('not found');
  });

  it('finds the result of a call the page was cut after', async () => {
    const newer = [answer('cut', 'Exit code 1', { isError: true }), user('later')];
    const all = [user('first'), use('cut', 'Bash'), ...newer];
    history = (limit) => ({ success: true, total: null, truncated: limit <= 400, contextTokens: 0, messages: limit <= 400 ? newer : all });
    await mount({ resumeSessionId: 's' });
    const list = wrapper.querySelector('.chat-messages');
    Object.defineProperty(list, 'clientHeight', { value: 500, configurable: true });
    list.dispatchEvent(new Event('scroll'));
    for (let i = 0; i < 10 && !cardOf('cut'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(mark('cut')).toBe('failed');
  });

  it('keeps the question the user turned down, once', async () => {
    const { answerText } = require('../../src/renderer/ui/components/chat/interruptedQuestion');
    const ask = (id, question) => use(id, 'AskUserQuestion', { questions: [{ question, options: [] }] });
    await reopen([
      user('go'),
      ask('q1', 'Turned down?'), answer('q1', REFUSAL, { isError: true }),
      ask('q2', 'Answered since?'), answer('q2', REFUSAL, { isError: true, interruptedByShutdown: true }),
      user(answerText({ 'Answered since?': 'yes' })),
      ask('q3', 'Handed to the pilot?'), answer('q3', 'Already asked through the pilot', { isError: true }),
      user('end'),
    ]);
    const open = wrapper.querySelectorAll('.chat-question-card.unanswered');
    expect([...open].map((c) => c.querySelector('.chat-qa-question').textContent)).toEqual(['Turned down?']);
    expect(wrapper.querySelectorAll('.chat-question-card.resolved')).toHaveLength(2);
  });

  it('shows what was typed and names what was cited', async () => {
    await reopen([
      user('[Context: a.js]\nWHOLE FILE\nread it', { typedText: 'read it', mentions: ['<a>.js'] }),
      user('', { documents: 2 }),
    ]);
    const [cited, pdfs] = wrapper.querySelectorAll('.chat-msg-user');
    expect(cited.querySelector('.chat-msg-content').textContent.trim()).toBe('read it');
    expect(cited.querySelector('.chat-msg-mention-tag').textContent).toBe('<a>.js');
    expect(wrapper.textContent).not.toContain('WHOLE FILE');
    expect(pdfs.textContent).toContain('2 PDF');
  });

  it('draws a message that came in during the turn, and who sent it', async () => {
    await reopen([
      user('go'), use('a', 'Bash'), answer('a', 'ok'),
      { role: 'user', text: 'by the way', midTurn: true },
      { role: 'user', text: '<agent-message from="a1b2">\nFound **it**\n</agent-message>', midTurn: true },
      user('<agent-message from="x">\ntyped\n</agent-message>'),
    ]);
    const [, aside, agent, typed] = wrapper.querySelectorAll('.chat-msg-user');
    expect(aside.textContent).toContain('by the way');
    expect(agent.classList.contains('relayed')).toBe(true);
    expect(agent.querySelector('strong').textContent).toBe('it');
    expect(agent.textContent).not.toContain('a1b2');
    expect(typed.classList.contains('relayed')).toBe(false);
  });
});
