/**
 * @jest-environment node
 *
 * The IPC of the search across conversations: a project is named by its id,
 * never by a path, and every question gets an answer.
 */

const mockHandlers = new Map();
jest.mock('electron', () => ({ ipcMain: { handle: (channel, fn) => mockHandlers.set(channel, fn) } }), { virtual: true });
jest.mock('../../src/main/services/ConversationSearchService', () => ({ open: jest.fn(), search: jest.fn() }));

const service = require('../../src/main/services/ConversationSearchService');
require('../../src/main/ipc/search.ipc').registerSearchHandlers();
const invoke = (channel, ...args) => mockHandlers.get(channel)({ sender: {} }, ...args);

beforeEach(() => jest.clearAllMocks());

test('two handlers, and only what they name reaches the service', async () => {
  expect([...mockHandlers.keys()]).toEqual(['conversation-search:open', 'conversation-search:query']);
  service.search.mockResolvedValue({ conversations: [], total: 0 });
  const answer = await invoke('conversation-search:query', {
    query: 'webhook', projectId: 'p1', days: 7, path: 'C:/Windows', projectsRoot: '/etc', dataDir: '/etc', indexDir: '/etc',
  });
  expect(service.search).toHaveBeenCalledWith({ query: 'webhook', projectId: 'p1', days: 7 });
  expect(answer).toEqual({ success: true, conversations: [], total: 0 });
});

test('a failure is an answer, not a rejection', async () => {
  service.search.mockRejectedValue(new Error('The conversation search stopped'));
  expect(await invoke('conversation-search:query')).toEqual({ success: false, error: 'The conversation search stopped' });
  service.open.mockRejectedValue(new Error('no thread'));
  expect(await invoke('conversation-search:open')).toEqual({ success: false, error: 'no thread' });
});
