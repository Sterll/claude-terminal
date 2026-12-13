/**
 * What `tab_read_output` returns for a chat tab: its messages, logged where
 * ChatView sends and receives them (state/terminals.state.js logChatMessage).
 * The buffer it reads was never filled, so an agent reading another chat
 * tab got `messages: []` whatever had been said there. The chat view and the
 * tabs' state are real; the bridge is faked.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));
jest.mock('../../src/renderer/ui/components/Modal', () => ({
  showConfirm: () => Promise.resolve(false),
  showPrompt: () => Promise.resolve(null),
  showModal: () => {},
  closeModal: () => {},
}));

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const project = { id: 'p1', name: 'acme', path: '/code/acme' };

function makeApi(listeners, calls, history) {
  return new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ ns, method, args });
      // `history` may be a promise, for a fetch that answers late.
      if (ns === 'chat' && method === 'loadHistory') return Promise.resolve(history).then((messages) => ({ success: true, messages }));
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
}

describe('a chat tab read by another agent', () => {
  let view, wrapper, state, calls, listeners;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    try { view?.destroy(); } catch (_) { /* teardown is best effort */ }
    view = null;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  async function mount({ history = [], options = {} } = {}) {
    jest.resetModules();
    calls = [];
    listeners = {};
    window.electron_api = makeApi(listeners, calls, history);
    document.body.innerHTML = '';
    state = require('../../src/renderer/state/terminals.state');
    state.addTerminal('t1', { project, mode: 'chat', name: 'ENG-12 Export', tabId: 'tab-12' }, { activate: false });
    wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    document.body.appendChild(wrapper);
    view = require('../../src/renderer/ui/components/ChatView')
      .createChatView(wrapper, project, { terminalId: 't1', background: true, ...options });
    await jest.advanceTimersByTimeAsync(150);
  }

  const log = () => (state.getTerminal('t1').chatMessages || []).map((m) => [m.role, m.content]);
  const sessionId = () => calls.find((c) => c.ns === 'chat' && c.method === 'start').args[0].sessionId;
  const frame = (message) => listeners.onMessage({ sessionId: sessionId(), message });

  test('what it is told and what its main thread answers, once each, in order', async () => {
    await mount();
    view.sendMessage('Open the pull request for the export.', [], [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
    frame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'On it.' }] } });
    frame({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'gh pr create' } }] } });
    // The same frame delivered again is not a second message.
    frame({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'PR #12 is open, CI green.' }] } });
    frame({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'PR #12 is open, CI green.' }] } });
    // A subagent's words are its card's, not the tab's.
    frame({ type: 'assistant', parent_tool_use_id: 'task-1', message: { id: 'm3', content: [{ type: 'text', text: 'subagent thinking' }] } });
    await jest.advanceTimersByTimeAsync(0);

    expect(log()).toEqual([
      ['user', 'Open the pull request for the export.'],
      ['assistant', 'On it.'],
      ['assistant', 'PR #12 is open, CI green.'],
    ]);
    expect(state.getTerminal('t1').lastMessageRole).toBe('assistant');
    // The cursors let a reader stream it.
    const cursors = state.getTerminal('t1').chatMessages.map((m) => m.cursor);
    expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
  });

  test('a restored tab: its conversation so far, from the transcript, before anything new', async () => {
    await mount({
      options: { resumeSessionId: 'cli-12' },
      history: [
        { role: 'user', text: 'Open the pull request for the export.' },
        { role: 'assistant', type: 'tool_use', toolName: 'Bash' },
        { role: 'assistant', type: 'text', text: 'PR #12 is open, CI green.' },
        { role: 'notice', icon: 'command', text: '/compact' },
      ],
    });
    await jest.advanceTimersByTimeAsync(50);
    expect(log()).toEqual([
      ['user', 'Open the pull request for the export.'],
      ['assistant', 'PR #12 is open, CI green.'],
    ]);
  });

  test('a restored prompt is what was typed, not the files its mentions put in', async () => {
    const file = 'export const x = 1;\n'.repeat(2000);
    await mount({
      options: { resumeSessionId: 'cli-12' },
      history: [
        // How the history parser hands back a prompt sent with an @file.
        { role: 'user', text: `[Context: @file src/export.js]\n${file}\nWhy is the export slow?`, typedText: 'Why is the export slow?' },
        { role: 'assistant', type: 'text', text: 'The loop reads the file twice.' },
      ],
    });
    await jest.advanceTimersByTimeAsync(50);
    expect(log()).toEqual([
      ['user', 'Why is the export slow?'],
      ['assistant', 'The loop reads the file twice.'],
    ]);
  });

  test('a message that beats the history fetch stays after the history', async () => {
    let answer;
    const history = new Promise((resolve) => { answer = resolve; });
    await mount({ options: { resumeSessionId: 'cli-12' }, history });
    view.sendMessage('Any news on the export?', [], [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(log()).toEqual([['user', 'Any news on the export?']]);

    answer([
      { role: 'user', text: 'Open the pull request for the export.' },
      { role: 'assistant', type: 'text', text: 'PR #12 is open, CI green.' },
    ]);
    await jest.advanceTimersByTimeAsync(50);
    expect(log()).toEqual([
      ['user', 'Open the pull request for the export.'],
      ['assistant', 'PR #12 is open, CI green.'],
      ['user', 'Any news on the export?'],
    ]);
    const cursors = state.getTerminal('t1').chatMessages.map((m) => m.cursor);
    expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
    expect(state.getTerminal('t1').lastMessageRole).toBe('user');
  });

  test('one huge prompt or answer is kept cut, with a marker, not whole', async () => {
    await mount();
    view.sendMessage('x'.repeat(200000), [], [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
    frame({ type: 'assistant', message: { id: 'm9', content: [{ type: 'text', text: 'y'.repeat(200000) }] } });
    await jest.advanceTimersByTimeAsync(0);
    const entries = state.getTerminal('t1').chatMessages;
    expect(entries.map((m) => m.role)).toEqual(['user', 'assistant']);
    for (const entry of entries) {
      expect(entry.content.length).toBeLessThan(state.CHAT_ENTRY_MAX + 100);
      expect(entry.content).toMatch(/\[truncated: \d+ more characters not kept\]$/);
    }
  });
});
