let disk;
jest.mock('../../src/renderer/utils/fs-async', () => ({
  fileExists: jest.fn(async () => true), atomicWrite: jest.fn(async () => {}), atomicWriteJSON: jest.fn(), safeReadJSON: jest.fn(async () => ({ docs: [{ id: 'd' }], links: [] })),
  fsp: { readFile: jest.fn(), mkdir: jest.fn(async () => {}), rm: jest.fn(async () => {}) },
}));
const files = require('../../src/renderer/utils/fs-async');
const ws = require('../../src/renderer/state/workspace.state');

const row = (id, name = id) => ({ id, name, projectIds: [], updatedAt: 1 });
const names = list => list.map(w => w.name).sort();
const shown = () => names(ws.workspaceState.get().workspaces);
const saved = async () => { await jest.advanceTimersByTimeAsync(600); return names(disk.workspaces); };

beforeEach(async () => {
  jest.useFakeTimers();
  disk = { workspaces: [row('a'), row('b')] };
  files.safeReadJSON.mockImplementation(async file => (/workspaces\.json$/.test(file) ? JSON.parse(JSON.stringify(disk)) : { docs: [{ id: 'd' }], links: [] }));
  files.fsp.readFile.mockImplementation(async () => (typeof disk === 'string' ? disk : JSON.stringify(disk)));
  files.atomicWriteJSON.mockReset().mockImplementation(async (file, data) => { if (/workspaces\.json$/.test(file)) disk = JSON.parse(JSON.stringify(data)); });
  await ws.loadWorkspaces();
});
afterEach(() => jest.useRealTimers());

test('a save keeps what another computer added, changed or deleted meanwhile', async () => {
  disk = { workspaces: [row('b', 'b from the other computer'), row('c')] };
  ws.updateWorkspace('a', { name: 'a here' });
  expect(await saved()).toEqual(['a here', 'b from the other computer', 'c']);
  expect(shown()).toEqual(['a here', 'b from the other computer', 'c']);
});

test('one deleted here goes, one deleted elsewhere does not come back', async () => {
  disk = { workspaces: [row('a')] };
  await ws.reloadWorkspaces(); expect(shown()).toEqual(['a']);
  await ws.deleteWorkspace('a');
  expect(await saved()).toEqual([]);
});

test('what arrives is shown at once, without losing an edit not saved yet', async () => {
  await ws.setActiveWorkspace('a'); files.safeReadJSON.mockClear();
  ws.updateWorkspace('a', { name: 'being edited' });
  disk = { workspaces: [row('a', 'other'), row('b'), row('c')] };
  await ws.reloadWorkspaces();
  expect(shown()).toEqual(['b', 'being edited', 'c']);
  expect(files.safeReadJSON).toHaveBeenCalledTimes(2); // its documents and links
  expect(await saved()).toEqual(['b', 'being edited', 'c']);
  disk = { workspaces: [row('b')] };
  await ws.reloadWorkspaces();
  expect(ws.workspaceState.get().activeWorkspaceId).toBeNull();
});

test('a file being written is left alone, and written once it can be read', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  disk = '{"workspaces": [';
  ws.updateWorkspace('a', { name: 'x' });
  await jest.advanceTimersByTimeAsync(600);
  expect(files.atomicWriteJSON).not.toHaveBeenCalled();
  disk = { workspaces: [row('a'), row('b')] };
  await jest.advanceTimersByTimeAsync(2000);
  expect(names(disk.workspaces)).toEqual(['b', 'x']);
});
