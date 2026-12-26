/**
 * The calls inside a subagent card open on their result, read back from the
 * subagent's own transcript, and a card reopened later is filled from it.
 */

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `sub-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)); };

describe('the calls of a subagent', () => {
  let wrapper, view, listeners, asked, answers, history;

  async function start(options) {
    jest.resetModules();
    listeners = {};
    asked = [];
    const ns = () => new Proxy({}, {
      get: (_t, method) => (...args) => {
        if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
        if (answers[method]) { asked.push([method, args[0]]); return Promise.resolve(answers[method](args[0])); }
        if (method === 'loadHistory') return Promise.resolve({ success: true, messages: history, total: null, truncated: false, contextTokens: 0 });
        return Promise.resolve({ success: true, messages: [] });
      },
    });
    window.electron_api = new Proxy({}, { get: () => ns() });
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: 'C:\\proj' }, options);
    await flush();
  }

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    history = [];
    answers = {
      loadToolOutput: () => ({ success: true, output: 'from the transcript' }),
      loadToolImage: () => ({ success: true, image: { base64: 'QUJD', mediaType: 'image/png' } }),
      loadSubagentHistory: () => ({ success: false }),
    };
  });

  afterEach(() => {
    console.warn.mockRestore();
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  const card = () => wrapper.querySelector('.chat-subagent-card');
  const rows = () => [...wrapper.querySelectorAll('.sa-tool')];
  const panel = () => wrapper.querySelector('.sa-tool-result');

  describe('live', () => {
    const emit = message => listeners.onMessage({ sessionId: view.getSessionId(), message });
    const inner = message => emit({ parent_tool_use_id: 'agent-1', ...message });
    const call = (id, name, input) => inner({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, content) => inner({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });

    beforeEach(async () => {
      await start({});
      view.sendMessage('go');
      await flush();
      emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'agent-1', name: 'Agent' } } });
      emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      emit({ type: 'assistant', session_id: 'cli-1', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: 'look' } }] } });
    });

    it('opens a call on its output, asked of the subagent\'s transcript, and closes it', async () => {
      call('in-1', 'Bash', { command: 'ls' });
      result('in-1', 'x');
      expect(asked).toEqual([]);
      rows()[0].click();
      await flush();
      expect(asked).toEqual([['loadToolOutput', { projectPath: 'C:\\proj', sessionId: 'cli-1', toolUseId: 'in-1', agentCallId: 'agent-1' }]]);
      expect(panel().querySelector('pre').textContent).toBe('from the transcript');
      expect(rows()[0].getAttribute('aria-expanded')).toBe('true');
      rows()[0].click();
      expect(panel()).toBeNull();
      rows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await flush();
      expect(panel()).not.toBeNull();
    });

    it('draws the image of a call opened before it answered', async () => {
      answers.loadToolOutput = () => ({ success: false });
      call('in-1', 'mcp__rbx__see', { view: 'client' });
      rows()[0].click();
      await flush();
      expect(panel().textContent).toContain('client');
      expect(panel().querySelector('.error')).toBeNull();
      result('in-1', [{ type: 'text', text: 'Seen.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }]);
      await flush();
      expect(wrapper.querySelectorAll('.sa-tool-result')).toHaveLength(1);
      const img = panel().querySelector('.chat-inline-img');
      expect(img.src).toBe('data:image/png;base64,QUJD');
      img.click();
      expect(document.querySelector('.chat-lightbox-img').src).toBe(img.src);
      expect(panel()).not.toBeNull();
      await new Promise(r => requestAnimationFrame(r));
    });

    it('reads a Read image back from the subagent\'s transcript', async () => {
      call('in-1', 'Read', { file_path: 'C:\\proj\\a.png' });
      rows()[0].click();
      await flush();
      const img = panel().querySelector('.chat-inline-img');
      img.dispatchEvent(new Event('error'));
      await flush();
      expect(asked.at(-1)).toEqual(['loadToolImage', { projectPath: 'C:\\proj', sessionId: 'cli-1', toolUseId: 'in-1', agentCallId: 'agent-1', index: 0 }]);
      expect(img.src).toBe('data:image/png;base64,QUJD');
    });

    it('reads what a background agent did past its launch when its card is opened', async () => {
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched' }] } });
      call('in-1', 'Bash', { command: 'ls' });
      expect(rows()).toHaveLength(0);
      answers.loadSubagentHistory = () => ({ success: true, steps: [{ type: 'tool', toolUseId: 'in-1', toolName: 'Bash', toolInput: { command: 'ls' }, done: true }] });
      card().querySelector('.chat-subagent-header').click();
      await flush();
      expect(rows()).toHaveLength(1);
    });
  });

  describe('in a conversation opened again', () => {
    beforeEach(async () => {
      history = [
        { role: 'user', text: 'go', uuid: 'u-0' },
        { role: 'assistant', type: 'tool_use', toolName: 'Agent', toolInput: { subagent_type: 'Explore', description: 'look' }, toolUseId: 'agent-1' },
        { role: 'tool_result', toolUseId: 'agent-1', output: 'done' },
      ];
      await start({ resumeSessionId: 'cli-0' });
    });
    const header = () => card().querySelector('.chat-subagent-header');

    it('is filled once opened, words as text, and each call opens', async () => {
      answers.loadSubagentHistory = () => ({ success: true, steps: [
        { type: 'text', text: '<b>Looking</b>' },
        { type: 'tool', toolUseId: 'in-1', toolName: 'mcp__rbx__see', toolInput: {}, done: true },
        { type: 'tool', toolUseId: 'in-2', toolName: 'TodoWrite', toolInput: {}, done: true },
      ] });
      answers.loadToolOutput = () => ({ success: true, output: 'Seen.\n\n[Image: source: C:\\x\\blob.jpg]' });
      expect(asked).toEqual([]);
      header().click();
      await flush();
      expect(asked).toEqual([['loadSubagentHistory', { projectPath: 'C:\\proj', sessionId: 'cli-0', agentCallId: 'agent-1' }]]);
      expect(card().querySelector('.sa-text').textContent).toBe('<b>Looking</b>');
      expect(rows()).toHaveLength(1);
      rows()[0].click();
      await flush();
      expect(panel().querySelector('.chat-inline-img').getAttribute('src')).toMatch(/^file:\/\/\/C:\/x\/blob\.jpg/);
      expect(card().classList.contains('expanded')).toBe(true);
    });

    it('says so when its transcript is gone, and when a result is', async () => {
      header().click();
      await flush();
      expect(card().querySelector('.chat-subagent-body .error')).not.toBeNull();
      answers.loadSubagentHistory = () => ({ success: true, steps: [{ type: 'tool', toolUseId: 'in-1', toolName: 'Bash', toolInput: { command: 'ls' }, done: true }] });
      answers.loadToolOutput = () => ({ success: false });
      header().click();
      header().click();
      await flush();
      expect(card().querySelector('.chat-subagent-body > .error')).toBeNull();
      rows()[0].click();
      await flush();
      expect(panel().querySelector('.error')).not.toBeNull();
    });
  });
});
