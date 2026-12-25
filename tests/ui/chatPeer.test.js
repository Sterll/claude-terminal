/**
 * A chat view over a conversation of another computer (option `peer`): it must
 * draw and drive that conversation, and leave this computer's disk, sessions
 * and services alone.
 */
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
let uuids = 0;
Object.defineProperty(global, 'crypto', { value: { ...(global.crypto || {}), randomUUID: () => `peer-uuid-${++uuids}` }, configurable: true });
jest.mock('../../src/renderer/ui/components/Toast', () => ({ showToast: jest.fn(), hideToast() {}, show: jest.fn() }));

const flush = async () => { for (let i = 0; i < 25; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

describe('a conversation of another computer', () => {
  let root, touched, asked, opened, peers, state, notify, conversation, onClose;
  const input = () => root.querySelector('.chat-input');
  const type = async text => { input().textContent = text; root.querySelector('.chat-send-btn').click(); await flush(); };
  const event = (channel, data) => peers.emit({ tabId: 't1', channel, data: { sessionId: 'theirs', ...data } });

  beforeEach(async () => {
    jest.resetModules();
    touched = []; asked = []; onClose = jest.fn();
    // Any session, file or git call of this computer is a mistake here.
    window.electron_api = new Proxy({}, { get: (_t, space) => new Proxy({}, { get: (_s, name) => (...args) => {
      if (['chat', 'git', 'claude', 'terminal', 'project', 'issueLinks'].includes(space) && !['modelCatalog', 'onModelCatalogChanged'].includes(name) && !/^on[A-Z]/.test(name)) touched.push(`${space}.${name}`);
      return /^on[A-Z]/.test(name) ? () => {} : Promise.resolve({ success: false, args });
    } }) });
    opened = { history: { messages: [{ role: 'user', text: 'before', uuid: 'u1' }, { role: 'assistant', type: 'text', text: 'answer', uuid: 'a1' }], truncated: false }, events: [], running: false };
    state = { id: 'pc', name: 'Office', up: true, allowed: true, projects: [], tabs: [{ tabId: 't1', name: 'Fix it', projectName: 'Site', column: 'resting', choices: { model: null, effort: 'high', mode: 'plan' } }] };
    jest.doMock('../../src/renderer/services/peers/peers', () => {
      const views = new Set();
      return {
        get: () => state, subscribe: fn => { notify = fn; return () => {}; },
        request: async (id, op, args) => { asked.push([op, args]); if (op === 'open') { if (opened instanceof Error) throw opened; return opened; } return op === 'answer' ? true : undefined; },
        watch: view => { views.add(view); return () => views.delete(view); },
        emit: data => { for (const view of views) view.receive(data); },
      };
    });
    peers = require('../../src/renderer/services/peers/peers');
    root = document.createElement('div');
    document.body.replaceChildren(root);
  });
  afterEach(() => conversation?.close());
  const open = async () => {
    conversation = require('../../src/renderer/ui/components/PeerConversation').openPeerConversation(root, { id: 'pc', tabId: 't1', onClose });
    await flush(); await settle(); await flush();
  };

  test('draws the transcript and what was typed over there, with its mode', async () => {
    await open();
    expect(root.querySelector('.dv-peer-name').textContent).toBe('Fix it');
    expect(root.querySelector('.dv-peer-body').inert).toBe(false);
    expect(root.querySelector('.chat-messages').textContent).toMatch(/before[\s\S]*answer/);
    expect(root.querySelector('.chat-mode-label').textContent).toMatch(/plan/i);
    event('chat-user-message', { text: 'from the office', uuid: 'u2' });
    expect(root.querySelector('.chat-messages').textContent).toContain('from the office');
  });

  test('what is typed goes there, is drawn once, and touches nothing here', async () => {
    await open();
    await type('go on');
    const [, args] = asked.find(([op]) => op === 'send');
    expect(args).toMatchObject({ tabId: 't1', text: 'go on' });
    event('chat-user-message', { text: 'go on', uuid: args.uuid });
    expect(root.querySelectorAll('.chat-msg-user')).toHaveLength(2);
    expect(touched).toEqual([]);
  });

  test('a slash command is for the tab over there', async () => {
    await open();
    for (const command of ['/mcp', '/remote-control on']) await type(command);
    expect(asked.filter(([op]) => op === 'send').map(([, args]) => args.text)).toEqual(['/mcp', '/remote-control on']);
  });

  test('a permission is answered there', async () => {
    await open();
    event('chat-permission-request', { requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } });
    root.querySelector('.chat-perm-btn[data-action="allow"]').click();
    await flush();
    expect(asked.at(-1)).toEqual(['answer', expect.objectContaining({ tabId: 't1', requestId: 'r1', result: expect.objectContaining({ behavior: 'allow' }) })]);
  });

  test('stopped from the other screen, it says interrupted and not an internal code', async () => {
    await open();
    event('chat-message', { message: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic] result_type=user'] } });
    expect(root.querySelector('.chat-interrupted-marker')).not.toBeNull();
    expect(root.textContent).not.toContain('ede_diagnostic');
  });

  test('a cut link freezes it, and what was being written comes back with it', async () => {
    await open();
    input().textContent = 'half a sen';
    state.up = false; notify();
    expect(root.querySelector('.dv-peer-body').inert).toBe(true);
    expect(root.querySelector('.dv-peer-note').hidden).toBe(false);
    state.up = true; notify(); await flush(); await settle(); await flush();
    expect(asked.filter(([op]) => op === 'open')).toHaveLength(2);
    expect(root.querySelector('.dv-peer-body').inert).toBe(false);
    expect(input().textContent).toBe('half a sen');
  });

  test('a conversation closed there says so; one that does not open offers to retry', async () => {
    await open();
    state.tabs = []; notify();
    expect(root.querySelector('.dv-peer-note').textContent).toMatch(/closed on that computer|fermée/);
    conversation.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(asked.at(-1)[0]).toBe('leave');
    state.tabs = [{ tabId: 't1', name: 'Fix it', column: 'resting' }];
    opened = Object.assign(new Error('x'), { code: 'timeout' });
    await open();
    expect(root.querySelector('[data-peer="retry"]').hidden).toBe(false);
  });
});
