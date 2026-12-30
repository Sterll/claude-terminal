/**
 * The automatic title of a chat tab: drawn from the last things the user
 * asked and the title it already has, so it moves with the subject rather
 * than with every message. It used to come from the last message alone: "ok
 * go ahead" renamed the tab after itself, and an image sent without a word
 * asked Haiku for the title of an empty string ("Empty title").
 * The chat view and the tabs' state are real; the bridge is faked.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));

const { TITLE_MESSAGES, titleMessages, provisionalTitle } = require('../../src/renderer/ui/components/chat/tabTitle');

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const user = (content) => ({ role: 'user', content });

describe('the messages a title is drawn from', () => {
  test('the last ones of the user, oldest first, the new one not repeated', () => {
    const log = [user('one'), { role: 'assistant', content: 'done' }, user('two'), user('three')];
    expect(titleMessages(log, 'three')).toEqual({ messages: ['one', 'two', 'three'], restarted: false });
    expect(titleMessages(log, 'four').messages).toEqual(['one', 'two', 'three', 'four']);
  });

  test('no more than the limit, the new one included', () => {
    const log = Array.from({ length: 9 }, (_, i) => user(`m${i}`));
    const { messages } = titleMessages(log, 'm8');
    expect(messages).toHaveLength(TITLE_MESSAGES);
    expect(messages).toEqual(['m4', 'm5', 'm6', 'm7', 'm8']);
  });

  test('a message logged again by a context handoff counts once', () => {
    const log = [user('one'), user('two'), user('<seed>two')];
    expect(titleMessages(log, 'two', (text) => text.replace('<seed>', '')).messages).toEqual(['one', 'two']);
  });

  test('slash commands and what the user did not write are left out', () => {
    const log = [user('one'), user('/compact'), user('<frame>')];
    expect(titleMessages(log, 'two', (text) => (text === '<frame>' ? '' : text)).messages).toEqual(['one', 'two']);
  });

  test.each(['/clear', '/reset', '/new'])('%s starts over', (command) => {
    const log = [user('old subject'), user(command), user('new subject')];
    expect(titleMessages(log, 'new subject')).toEqual({ messages: ['new subject'], restarted: true });
    expect(titleMessages(log, 'more of it')).toEqual({ messages: ['new subject', 'more of it'], restarted: false });
  });

  test('a tab without a log', () => {
    expect(titleMessages(undefined, 'one')).toEqual({ messages: ['one'], restarted: false });
  });

  test('the title shown meanwhile is the first words', () => {
    expect(provisionalTitle('fix the git scroll')).toBe('fix the git scroll');
    expect(provisionalTitle('one two three four five six')).toBe('one two three four five');
    expect(provisionalTitle('internationalization configuration everywhere')).toBe('internationalization configu...');
  });
});

describe('a chat tab naming itself', () => {
  const project = { id: 'p1', name: 'acme', path: '/code/acme' };
  const image = { base64: 'AAAA', mediaType: 'image/png', name: 'shot.png', dataUrl: 'data:image/png;base64,AAAA' };
  let view, state, listeners, asked, renames, sessions;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    try { view?.destroy(); } catch (_) { /* teardown is best effort */ }
    view = null;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  async function mount({ tab = {}, settings = {} } = {}) {
    jest.resetModules();
    listeners = {};
    asked = [];
    renames = [];
    sessions = [];
    window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
      get: (_t2, method) => (...args) => {
        if (typeof method === 'string' && method.startsWith('on')) {
          listeners[`${String(ns)}.${method}`] = args[0];
          return () => {};
        }
        if (method === 'generateTabName') {
          return new Promise((resolve) => asked.push({ ...args[0], answer: (name) => resolve({ success: !!name, name }) }));
        }
        if (ns === 'chat' && method === 'start') sessions.push(args[0]);
        return Promise.resolve({ success: true, messages: [] });
      },
    }) });
    document.body.innerHTML = '';
    const { settingsState } = require('../../src/renderer/state/settings.state');
    settingsState.set(settings);
    state = require('../../src/renderer/state/terminals.state');
    state.addTerminal('t1', { project, mode: 'chat', name: project.name, tabId: 'tab-1', ...tab }, { activate: false });
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    document.body.appendChild(wrapper);
    view = require('../../src/renderer/ui/components/ChatView').createChatView(wrapper, project, {
      terminalId: 't1',
      background: true,
      onTabRename: (name) => { renames.push(name); state.updateTerminal('t1', { name }); },
    });
    await jest.advanceTimersByTimeAsync(150);
  }

  async function send(text, images = []) {
    view.sendMessage(text, images, [], { background: true });
    await jest.advanceTimersByTimeAsync(0);
  }
  async function answer(name) {
    asked[asked.length - 1].answer(name);
    await jest.advanceTimersByTimeAsync(0);
  }
  const lastAsked = () => {
    const { messages, currentTitle } = asked[asked.length - 1];
    return { messages, currentTitle };
  };

  test('the first message: its first words, then the generated title', async () => {
    await mount();
    await send('fix the git scroll in the panel');
    expect(renames).toEqual(['fix the git scroll in']);
    expect(lastAsked()).toEqual({ messages: ['fix the git scroll in the panel'], currentTitle: null });
    await answer('Git scroll');
    expect(state.getTerminal('t1').name).toBe('Git scroll');
  });

  test('the next one goes with what came before, and the title stays up meanwhile', async () => {
    await mount();
    await send('fix the git scroll');
    await answer('Git scroll');
    await send('ok go ahead');
    expect(lastAsked()).toEqual({ messages: ['fix the git scroll', 'ok go ahead'], currentTitle: 'Git scroll' });
    expect(state.getTerminal('t1').name).toBe('Git scroll');
    await answer('Git scroll');
    expect(renames).not.toContain('ok go ahead');
  });

  test('an image without a word renames nothing and asks nothing', async () => {
    await mount({ tab: { name: 'Git scroll' } });
    await send('', [image]);
    expect(sessions).toHaveLength(1); // it was sent
    expect(asked).toHaveLength(0);
    expect(renames).toEqual([]);
  });

  test('first words left by a failed request are not taken for a title', async () => {
    await mount();
    await send('fix the git scroll');
    await answer(null);
    await send('and the diff');
    expect(lastAsked()).toEqual({ messages: ['fix the git scroll', 'and the diff'], currentTitle: null });
  });

  test('a message sent while a title is being made is titled after it', async () => {
    await mount();
    await send('fix the git scroll');
    await send('now the login page');
    expect(asked).toHaveLength(1);
    await answer('Git scroll');
    expect(asked).toHaveLength(2);
    expect(lastAsked()).toEqual({ messages: ['fix the git scroll', 'now the login page'], currentTitle: 'Git scroll' });
    await answer('Login page');
    expect(state.getTerminal('t1').name).toBe('Login page');
  });

  test('after /clear the old title is not carried over', async () => {
    await mount();
    await send('fix the git scroll');
    await answer('Git scroll');
    await send('/clear');
    expect(asked).toHaveLength(1);
    await send('write the release notes');
    expect(lastAsked()).toEqual({ messages: ['write the release notes'], currentTitle: null });
  });

  test('a name the user chose is left alone, even chosen while Haiku answers', async () => {
    await mount({ tab: { name: 'Mine', nameCustom: true } });
    await send('fix the git scroll');
    expect(asked).toHaveLength(0);
    expect(renames).toEqual([]);

    state.updateTerminal('t1', { name: 'acme', nameCustom: false });
    await send('fix the diff');
    state.updateTerminal('t1', { name: 'Mine', nameCustom: true });
    await answer('Diff fix');
    expect(state.getTerminal('t1').name).toBe('Mine');
  });

  test('nothing with AI tab naming off', async () => {
    await mount({ settings: { aiTabNaming: false } });
    await send('fix the git scroll');
    expect(asked).toHaveLength(0);
    expect(renames).toEqual([]);
  });

  test('a message from claude.ai counts like one typed here', async () => {
    await mount();
    await send('fix the git scroll');
    await answer('Git scroll');
    listeners['remote.onUserMessage']({ sessionId: sessions[0].sessionId, text: 'yes' });
    await jest.advanceTimersByTimeAsync(0);
    expect(lastAsked()).toEqual({ messages: ['fix the git scroll', 'yes'], currentTitle: 'Git scroll' });
  });
});
