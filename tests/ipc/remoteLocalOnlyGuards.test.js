/**
 * @jest-environment node
 *
 * Main-side refusals for the local-only features of design/remote-ssh.md
 * section 8 that are reached over IPC: database detection refuses an
 * ssh-remote:// path with the capability's English message and code before
 * touching the disk.
 * A local path takes the same route as before.
 */

const mockHandlers = new Map();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, fn) => mockHandlers.set(channel, fn),
    on: (channel, fn) => mockHandlers.set(channel, fn),
  },
  dialog: {},
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  app: { isPackaged: false, getAppPath: () => '/mock/app', getPath: () => '/mock/data' },
}));

const mockDetect = jest.fn(async () => []);
jest.mock('../../src/main/services/DatabaseService', () => ({ detectDatabases: (...a) => mockDetect(...a) }));
jest.mock('../../src/main/utils/cancellableOperation', () => ({ handle: jest.fn() }));

const { registerDatabaseHandlers } = require('../../src/main/ipc/database.ipc');

beforeAll(() => registerDatabaseHandlers());
beforeEach(() => jest.clearAllMocks());

const invoke = (channel, ...args) => mockHandlers.get(channel)({ sender: {} }, ...args);
const URI = 'ssh-remote://abcd1234/home/yanis/api';

describe('database detection', () => {
  test('refuses a remote project with the reason, without scanning', async () => {
    await expect(invoke('database-detect', { projectPath: URI })).resolves.toEqual({
      success: false,
      error: 'Database detection reads local project files and is not available for remote projects',
      code: 'REMOTE_UNSUPPORTED',
      reasonKey: 'ssh.disabled.databaseDetect',
    });
    expect(mockDetect).not.toHaveBeenCalled();
  });

  test('a local project is scanned as before', async () => {
    await invoke('database-detect', { projectPath: '/code/app' });
    expect(mockDetect).toHaveBeenCalledWith('/code/app');
  });
});
