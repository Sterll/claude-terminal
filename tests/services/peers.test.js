// Driving another computer, renderer side: the list of computers (peers), the
// api a remote conversation gets (peerApi), and what a driven computer does (peerHost).
const { createPeerApi } = require('../../src/renderer/services/peers/peerApi');

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const refused = code => Object.assign(new Error(code), { code });

describe('the api of a remote conversation', () => {
  let asked, answers, link, api, events, local;
  beforeEach(() => {
    asked = []; events = [];
    answers = { open: { history: { messages: [{ uuid: 'u1' }] }, events: [], running: false } };
    local = { chat: { modelCatalog: jest.fn(() => 'catalog') }, dialog: { openExternal: jest.fn() } };
    link = createPeerApi({
      tabId: 't1', local, errorText: err => `text:${err.code}`, imagesText: count => `[${count}]`, onReady: () => events.push('ready'), onFailed: jest.fn(),
      request: async (op, args) => { asked.push([op, args]); const answer = answers[op]; if (answer instanceof Error) throw answer; return typeof answer === 'function' ? answer(args) : answer; },
    });
    api = link.peer.api;
    api.chat.onMessage(data => events.push(data));
    api.chat.onError(data => events.push(data));
    api.remote.onUserMessage(data => events.push(data));
  });

  test('what it was not taught answers no, and never reaches this computer', async () => {
    expect(await api.chat.rewindFiles({})).toMatchObject({ success: false });
    expect(await api.git.statusDetailed({})).toMatchObject({ success: false });
    expect(await api.terminal.create({})).toMatchObject({ success: false });
    expect(api.issueLinks.onChanged(() => {})).toEqual(expect.any(Function));
    expect(asked).toEqual([]);
    expect(await api).toBe(api); // awaiting it ends
    expect(api.chat.modelCatalog()).toBe('catalog');
  });

  test('events wait for the transcript, then come in order under the view\'s own session id', async () => {
    answers.open.events = [{ channel: 'chat-message', data: { sessionId: 's9', message: 'kept' } }];
    await api.chat.loadHistory({ limit: 400 });
    link.receive({ channel: 'chat-message', data: { sessionId: 's9', message: 'live' } });
    expect(events).toEqual([]);
    link.peer.onReady();
    expect(events).toEqual([{ sessionId: 'peer', message: 'kept' }, { sessionId: 'peer', message: 'live' }, 'ready']);
  });

  test('a message is drawn once, and one written over there is drawn too', async () => {
    link.peer.onReady(); events.length = 0;
    await api.chat.send({ text: 'hi', userMessageUuid: 'm1' });
    link.receive({ channel: 'chat-user-message', data: { text: 'hi', uuid: 'm1', images: 0 } });
    link.receive({ channel: 'chat-user-message', data: { text: '', uuid: 'm2', images: 2 } });
    expect(events).toEqual([{ sessionId: 'peer', text: '[2]', images: [], uuid: 'm2' }]);
  });

  test('a message that did not leave is an error of the conversation', async () => {
    link.peer.onReady(); events.length = 0;
    answers.send = refused('offline');
    await api.chat.send({ text: 'hi', userMessageUuid: 'm1' });
    expect(events).toEqual([{ sessionId: 'peer', error: 'text:offline' }]);
  });

  test('an error loses its type: signing in again happens over there', () => {
    link.peer.onReady(); events.length = 0;
    link.receive({ channel: 'chat-error', data: { error: 'no login', errorType: 'auth' } });
    expect(events).toEqual([{ sessionId: 'peer', error: 'no login' }]);
  });

  test('a transcript too heavy is asked for again, shorter', async () => {
    const whole = answers.open;
    answers.open = ({ limit }) => { if (limit > 100) throw refused('too-large'); return whole; };
    expect((await api.chat.loadHistory({ limit: 400 })).messages).toHaveLength(1);
    expect(asked.map(([, args]) => args.limit)).toEqual([400, 100]);
    answers.history = refused('too-large');
    await expect(api.chat.loadHistory({ limit: 800 })).rejects.toThrow('too-large');
  });

  test('a refused choice says so to the picker', async () => {
    answers.choose = refused('no-tab');
    expect(await api.chat.setPermissionMode({ mode: 'plan' })).toEqual({ success: false, error: 'text:no-tab' });
    expect(asked.at(-1)).toEqual(['choose', { tabId: 't1', kind: 'mode', value: 'plan' }]);
  });
});

describe('the other computers', () => {
  let peers, push, account, answer;
  const ready = { phase: 'ready', deviceId: 'me', details: { devices: [{ id: 'me', name: 'Here', kind: 'desktop' }, { id: 'pc', name: 'Office', kind: 'desktop' }, { id: 'tel', name: 'Phone', kind: 'phone' }] } };
  beforeEach(async () => {
    jest.resetModules();
    answer = { ok: true, result: { projects: [{ id: 'p1', name: 'Site' }], tabs: [{ tabId: 't1', column: 'you', reason: 'permission' }, { tabId: 't2', column: 'you', reason: 'result' }] } };
    window.electron_api = {
      cloud: { getState: async () => ({ ok: true, result: ready }), onChanged: fn => { account = fn; } },
      peer: { up: async () => ({ ok: true, result: [] }), onEvent: fn => { push = fn; }, request: jest.fn(async () => answer) },
    };
    peers = require('../../src/renderer/services/peers/peers');
    await peers.init();
  });

  test('lists computers, not phones nor this one, and counts what blocks', async () => {
    expect(peers.list().map(({ name, up }) => [name, up])).toEqual([['Office', false]]);
    push({ deviceId: 'pc', ev: 'up' }); await flush();
    expect(peers.get('pc')).toMatchObject({ up: true, allowed: true, name: 'Office' });
    expect(peers.waitingCount()).toBe(1);
    push({ deviceId: 'pc', ev: 'down' });
    expect(peers.waitingCount()).toBe(0);
  });

  test('a computer that takes the right back shows nothing any more', async () => {
    push({ deviceId: 'pc', ev: 'up' }); await flush();
    push({ deviceId: 'pc', ev: 'allowed', data: { allowed: false } });
    expect(peers.get('pc')).toMatchObject({ allowed: false, tabs: [], projects: [] });
    answer = { ok: false, code: 'not-allowed', error: 'no' };
    push({ deviceId: 'pc', ev: 'up' }); await flush();
    expect(peers.get('pc').allowed).toBe(false);
  });

  test('signing out forgets them', () => {
    account({ phase: 'signed-out', details: null });
    expect(peers.list()).toEqual([]);
  });

  test('a conversation only hears its own events', () => {
    const receive = jest.fn();
    const stop = peers.watch({ id: 'pc', tabId: 't1', receive });
    push({ deviceId: 'pc', ev: 'chat', data: { tabId: 't2' } });
    push({ deviceId: 'other', ev: 'chat', data: { tabId: 't1' } });
    expect(receive).not.toHaveBeenCalled();
    push({ deviceId: 'pc', ev: 'chat', data: { tabId: 't1', channel: 'chat-idle' } });
    stop();
    push({ deviceId: 'pc', ev: 'chat', data: { tabId: 't1' } });
    expect(receive).toHaveBeenCalledTimes(1);
  });
});

describe('a driven computer', () => {
  let host, pushed, done, terminals, chatView;
  beforeEach(async () => {
    jest.resetModules();
    pushed = []; done = [];
    window.electron_api = {
      peer: { onCommand() {}, pushTabs: tabs => pushed.push(tabs), commandDone: answer => done.push(answer) },
    };
    terminals = require('../../src/renderer/state/terminals.state');
    chatView = { getChoices: () => ({ model: 'opus', effort: 'high', mode: 'default' }), sendFromPeer: jest.fn(), choose: jest.fn(), interrupt: jest.fn() };
    terminals.addTerminal('chat-1', { tabId: 'tab_1', mode: 'chat', name: 'Fix', status: 'ready', project: { id: 'p1', name: 'Site', path: '/site' }, chatView, claudeSessionId: 'cli' });
    terminals.addTerminal(2, { tabId: 'tab_2', mode: 'terminal', name: 'shell', status: 'ready', project: { id: 'p1', name: 'Site', path: '/site' } });
    host = require('../../src/renderer/services/peers/peerHost');
    await host.init();
  });

  test('its chat conversations, with what was said last, and nothing when nothing changed', async () => {
    expect(pushed).toHaveLength(1);
    expect(pushed[0].map(tab => tab.tabId)).toEqual(['tab_1']);
    expect(pushed[0][0]).toMatchObject({ name: 'Fix', projectName: 'Site', choices: { mode: 'default' }, last: null });
    terminals.seedChatMessages('chat-1', [{ role: 'user', content: 'x' }, { role: 'assistant', content: '**Done**, see `a.js`\n```js\ncode\n```' }], 5);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(pushed.at(-1)[0].last).toEqual({ role: 'assistant', text: 'Done, see a.js', at: 5 });
    const count = pushed.length;
    terminals.updateTerminal('chat-1', { status: 'ready' });
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(pushed).toHaveLength(count);
  });

  test('a message goes in through the tab', async () => {
    const { tabId } = terminals.getTerminal('chat-1');
    await host.run({ id: 'c1', type: 'send', tabId, text: 'go', images: [], documents: [{ name: 'a.pdf', base64: 'AA' }], mentions: [{ label: 'n.txt', content: 'N' }], uuid: 'u1' });
    expect(done).toEqual([{ id: 'c1', ok: true, result: undefined }]);
    const [text, options] = chatView.sendFromPeer.mock.calls[0];
    expect(text).toBe('go');
    expect(options.uuid).toBe('u1');
    expect(options.mentions.map(({ data }) => data.kind)).toEqual(['resolved', 'pdf']);
  });

  test('a tab closed meanwhile is said, not ignored', async () => {
    await host.run({ id: 'c2', type: 'interrupt', tabId: 'gone' });
    expect(done).toEqual([{ id: 'c2', ok: false, code: 'no-tab', error: expect.any(String) }]);
  });
});
