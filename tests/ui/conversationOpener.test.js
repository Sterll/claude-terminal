/**
 * Opening a result of the search across conversations
 * (services/ConversationOpener.js): the tab that has the conversation if there
 * is one, a resumed chat tab otherwise, on the passage that was found.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({ resumeSession: jest.fn(), revealTab: jest.fn() }));
jest.mock('../../src/renderer/ui/components/Toast', () => ({ showToast: jest.fn() }));
jest.mock('../../src/renderer/ui/components/ProjectList', () => ({ render: jest.fn() }));

const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
const { showToast } = require('../../src/renderer/ui/components/Toast');
const { openFound, openTabOf, nearOf } = require('../../src/renderer/services/ConversationOpener');
const { terminalsState } = require('../../src/renderer/state/terminals.state');
const { projectsState } = require('../../src/renderer/state');
const { settingsState } = require('../../src/renderer/state/settings.state');

const shop = { id: 'p-shop', name: 'shop', path: '/code/shop' };
const passage = { uuid: 'u1', role: 'user', at: 1, parts: [{ text: '\u2026', hit: false }, { text: 'keep the ', hit: false }, { text: 'webhook', hit: true }, { text: ' retries', hit: false }] };
const result = (extra = {}) => ({
  sessionId: 's1', title: 'Webhook retries', titleLocked: false, projectId: 'p-shop', projectName: 'shop', cwd: '/code/shop', folderExists: true, ...extra,
});

const chatTab = (claudeSessionId) => ({ mode: 'chat', claudeSessionId, chatView: { revealPassage: jest.fn(async () => true) } });
const setTabs = (tabs) => terminalsState.set({ terminals: new Map(tabs) });

beforeEach(() => {
  jest.clearAllMocks();
  projectsState.set({ projects: [shop], folders: [], rootOrder: [], selectedProjectFilter: 0 });
  settingsState.setProp('skipPermissions', false);
  setTabs([]);
});

test('a conversation open in a tab is brought forward, not opened twice', async () => {
  const tab = chatTab('s1');
  setTabs([[1, chatTab('other')], ['chat-2', tab]]);
  expect(await openFound(result(), passage, 'webhook')).toBe('chat-2');
  expect(TerminalManager.resumeSession).not.toHaveBeenCalled();
  expect(TerminalManager.revealTab).toHaveBeenCalledWith('chat-2');
  expect(tab.chatView.revealPassage).toHaveBeenCalledWith({ query: 'webhook', uuid: 'u1', near: 'keep the webhook retries' });
});

test('open in a terminal tab, that tab is shown: what it printed is not searched', async () => {
  setTabs([[3, { mode: 'terminal', claudeSessionId: 's1' }]]);
  expect(await openFound(result(), passage, 'webhook')).toBe(3);
  expect(TerminalManager.revealTab).toHaveBeenCalledWith(3);
  expect(TerminalManager.resumeSession).not.toHaveBeenCalled();
});

test('open in both kinds of tab, the chat one is taken: it can show the passage', () => {
  setTabs([[3, { mode: 'terminal', claudeSessionId: 's1' }], ['chat-2', chatTab('s1')]]);
  expect(openTabOf('s1')).toBe('chat-2');
  expect(openTabOf('nobody')).toBeNull();
});

test('a closed conversation is resumed in a chat tab, where it ran, then shown on the passage', async () => {
  const tab = chatTab('s1');
  TerminalManager.resumeSession.mockImplementation(async () => { setTabs([['chat-9', tab]]); return 'chat-9'; });
  expect(await openFound(result({ cwd: '/code/shop-fix' }), passage, 'webhook')).toBe('chat-9');
  expect(TerminalManager.resumeSession).toHaveBeenCalledWith(shop, 's1', {
    mode: 'chat', skipPermissions: false, name: 'Webhook retries', nameCustom: false, cwd: '/code/shop-fix',
  });
  expect(TerminalManager.revealTab).toHaveBeenCalledWith('chat-9');
  expect(tab.chatView.revealPassage).toHaveBeenCalledTimes(1);
});

test('a title made of a whole prompt is cut for the tab, a name somebody chose is not', async () => {
  TerminalManager.resumeSession.mockResolvedValue(null);
  const long = 'Explain why the webhook of the payments is called twice';
  await openFound(result({ title: long }), passage, 'webhook');
  await openFound(result({ title: long, titleLocked: true }), passage, 'webhook');
  const [[, , generated], [, , chosen]] = TerminalManager.resumeSession.mock.calls;
  expect(generated.name.length).toBeLessThanOrEqual(41);
  expect(generated.name.endsWith('\u2026')).toBe(true);
  expect(chosen).toMatchObject({ name: long, nameCustom: true });
});

test('a tab that could not be opened is not shown', async () => {
  TerminalManager.resumeSession.mockResolvedValue(null);
  expect(await openFound(result(), passage, 'webhook')).toBeNull();
  expect(TerminalManager.revealTab).not.toHaveBeenCalled();
});

describe('a conversation outside every project', () => {
  const outside = (extra) => result({ projectId: null, projectName: 'scratch', cwd: '/code/scratch', ...extra });

  test('is not resumed, and no project is added, until the user says so', async () => {
    expect(await openFound(outside(), passage, 'webhook')).toBeNull();
    expect(TerminalManager.resumeSession).not.toHaveBeenCalled();
    expect(projectsState.get().projects).toHaveLength(1);
    const [toast] = showToast.mock.calls[0];
    expect(toast.message).toContain('/code/scratch');

    TerminalManager.resumeSession.mockResolvedValue('chat-9');
    toast.onAction();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const added = projectsState.get().projects.find((p) => p.path === '/code/scratch');
    expect(added).toMatchObject({ name: 'scratch' });
    expect(TerminalManager.resumeSession.mock.calls[0].slice(0, 2)).toEqual([added, 's1']);
  });

  test('whose folder is gone says so, and offers nothing', async () => {
    expect(await openFound(outside({ folderExists: false }), passage, 'webhook')).toBeNull();
    const [toast] = showToast.mock.calls[0];
    expect(toast).toMatchObject({ type: 'warning' });
    expect(toast.onAction).toBeUndefined();
  });
});

test('the words around the match are what a passage is recognised by', () => {
  expect(nearOf(passage)).toBe('keep the webhook retries');
  expect(nearOf(null)).toBe('');
  expect(nearOf({ parts: [{ text: 'no match', hit: false }] })).toBe('');
});
