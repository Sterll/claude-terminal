/** @jest-environment node */
/**
 * Per-item sync selection: which skills, agents, knowledge entries, workspaces
 * and context packs travel, one by one.
 *
 * The three rules under test are the ones the design rests on:
 *   1. absent means included, so a new item syncs without being ticked;
 *   2. unticking is never destructive — no deletion marker, no local write;
 *   3. the selection is shared, so both machines hash the same payload.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-sync-selection-'));
jest.mock('../../src/main/utils/paths', () => ({
  dataDir: mockDir, settingsFile: mockDir + '/settings.json', projectsFile: mockDir + '/projects.json', claudeDir: mockDir + '/.claude',
}));
const { SyncEngine } = require('../../src/main/services/SyncEngine');
const { setItemIncluded, isItemIncluded, itemPredicate } = require('../../src/shared/sync-selection');

let engine, settings;
const withEngine = () => {
  const next = new SyncEngine();
  next.setCallbacks({ getSettings: () => settings });
  next._registerHandlers();
  return next;
};

beforeEach(() => {
  jest.spyOn(os, 'homedir').mockReturnValue(mockDir);
  settings = { cloudAutoSync: true };
  engine = withEngine();
});
afterEach(() => { engine.stop(); jest.restoreAllMocks(); });
afterAll(() => fs.rmSync(mockDir, { recursive: true, force: true }));

describe('the selection map', () => {
  test('absent means included, and ticking an item removes its key', () => {
    expect(isItemIncluded({}, 'skills', 'brand-new')).toBe(true);
    expect(isItemIncluded({ cloudSyncItems: { skills: { held: false } } }, 'skills', 'held')).toBe(false);
    // Only what is held back is ever stored, so the map stays small and an
    // item nobody has an opinion about travels.
    expect(setItemIncluded({}, 'skills', 'a', false)).toEqual({ skills: { a: false } });
    expect(setItemIncluded({ skills: { a: false } }, 'skills', 'a', true)).toEqual({});
    expect(itemPredicate({}, 'skills')('anything')).toBe(true);
  });
});

describe('skills and agents', () => {
  const seed = async (kind, names) => {
    const root = path.join(mockDir, '.claude', kind);
    await fs.promises.mkdir(root, { recursive: true });
    for (const name of names) {
      await fs.promises.mkdir(path.join(root, name), { recursive: true });
      await fs.promises.writeFile(path.join(root, name, kind === 'skills' ? 'SKILL.md' : 'AGENT.md'), 'body of ' + name);
    }
    return root;
  };

  test('an unticked skill is not pushed and is not reported as deleted', async () => {
    await seed('skills', ['kept', 'held']);
    // Both were synced before, so a naive filter would now call the unticked
    // one a deletion and wipe it on the other machine.
    engine._syncMeta.skills = { bundleEntries: [
      { name: 'held', format: 'directory', files: ['SKILL.md'] },
      { name: 'kept', format: 'directory', files: ['SKILL.md'] },
    ] };
    settings.cloudSyncItems = { skills: { held: false } };

    const sent = await engine._readEntity('skills');
    expect(sent.map(entry => entry.name)).toEqual(['kept']);
    expect(sent.some(entry => entry.deleted)).toBe(false);
  });

  test('a genuinely deleted skill is still reported as deleted', async () => {
    const root = await seed('skills', ['kept', 'gone']);
    engine._syncMeta.skills = { bundleEntries: [
      { name: 'gone', format: 'directory', files: ['SKILL.md'] },
      { name: 'kept', format: 'directory', files: ['SKILL.md'] },
    ] };
    await fs.promises.rm(path.join(root, 'gone'), { recursive: true, force: true });

    const sent = await engine._readEntity('skills');
    expect(sent.find(entry => entry.name === 'gone')).toMatchObject({ deleted: true });
  });

  test('an unticked item arriving from the cloud is left untouched on disk', async () => {
    const root = await seed('agents', ['mine']);
    settings.cloudSyncItems = { agents: { theirs: false } };

    await engine._writeEntity('agents', [
      { name: 'theirs', format: 'directory', content: 'from the other machine', files: {} },
      { name: 'ours', format: 'directory', content: 'wanted', files: {} },
    ]);

    // The held-back one was never created; the ticked one was.
    await expect(fs.promises.access(path.join(root, 'theirs'))).rejects.toThrow();
    expect(await fs.promises.readFile(path.join(root, 'ours', 'AGENT.md'), 'utf8')).toBe('wanted');
    // And the local copy of an unrelated agent is still there.
    expect(await fs.promises.readFile(path.join(root, 'mine', 'AGENT.md'), 'utf8')).toBe('body of mine');
  });

  test('a deletion marker for an unticked item never reaches the disk', async () => {
    const root = await seed('agents', ['held']);
    settings.cloudSyncItems = { agents: { held: false } };

    // The other machine still has it ticked and deleted it there. Ours stays.
    await engine._writeEntity('agents', [{ name: 'held', format: 'directory', deleted: true }]);
    expect(await fs.promises.readFile(path.join(root, 'held', 'AGENT.md'), 'utf8')).toBe('body of held');
  });

  test('both machines hash the same payload under a shared selection', async () => {
    await seed('skills', ['one', 'two']);
    settings.cloudSyncItems = { skills: { two: false } };
    const other = withEngine(); // same settings object: the selection is shared

    const mine = await engine._readEntity('skills');
    const theirs = await other._readEntity('skills');
    expect(JSON.stringify(mine)).toBe(JSON.stringify(theirs));
    other.stop();
  });
});

describe('knowledge, workspaces and context', () => {
  test('an unticked knowledge entry leaves both its file and its index row', async () => {
    const root = path.join(mockDir, 'knowledge');
    await fs.promises.mkdir(path.join(root, 'entries'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'entries', 'vps.md'), '# VPS');
    await fs.promises.writeFile(path.join(root, 'entries', 'client.md'), '# Client');
    await fs.promises.writeFile(path.join(root, 'index.json'), JSON.stringify({
      version: 1, entries: [{ slug: 'vps', title: 'The VPS' }, { slug: 'client', title: 'A client' }],
    }));
    settings.cloudSyncItems = { knowledge: { client: false } };

    // The index travels as a parsed object, not as one more file, which is what
    // lets the selection drop the row beside the file.
    const sent = await engine._readEntity('knowledge');
    expect(Object.keys(sent.files)).toEqual(['entries/vps.md']);
    expect(sent.index.entries.map(entry => entry.slug)).toEqual(['vps']);
    expect(sent.deletedFiles).toEqual([]);

    const items = await engine.listItems();
    expect(items.knowledge).toEqual([
      { id: 'client', label: 'A client', included: false },
      { id: 'vps', label: 'The VPS', included: true },
    ]);
  });

  test('an unticked workspace drops its folder and its row together', async () => {
    const root = path.join(mockDir, 'workspaces');
    await fs.promises.mkdir(path.join(root, 'ws-a', 'docs'), { recursive: true });
    await fs.promises.mkdir(path.join(root, 'ws-b'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'ws-a', 'docs', 'note.md'), 'a');
    await fs.promises.writeFile(path.join(root, 'ws-b', 'links.json'), '[]');
    await fs.promises.writeFile(path.join(mockDir, 'workspaces.json'), JSON.stringify({
      workspaces: [{ id: 'ws-a', name: 'Alpha' }, { id: 'ws-b', name: 'Beta' }],
    }));
    settings.cloudSyncItems = { workspaces: { 'ws-b': false } };

    const sent = await engine._readEntity('workspaces');
    expect(Object.keys(sent.files)).toEqual(['ws-a/docs/note.md']);
    expect(sent.index.workspaces.map(ws => ws.id)).toEqual(['ws-a']);

    const items = await engine.listItems();
    expect(items.workspaces).toEqual([
      { id: 'ws-a', label: 'Alpha', included: true },
      { id: 'ws-b', label: 'Beta', included: false },
    ]);
  });

  test('context packs and prompts are separate items even with the same id', async () => {
    await fs.promises.writeFile(path.join(mockDir, 'context-packs.json'), JSON.stringify({
      global: [{ id: 'shared', name: 'A pack' }], projects: { 'p-1': [{ id: 'scoped', name: 'Project pack' }] },
    }));
    await fs.promises.writeFile(path.join(mockDir, 'prompt-templates.json'), JSON.stringify({
      global: [{ id: 'shared', name: 'A prompt' }], projects: {},
    }));
    settings.cloudSyncItems = { context: { 'pack:shared': false } };

    // Every pack is namespaced `pack:`, every template `prompt:`, wherever it
    // is scoped, so one id cannot stand for two different things.
    const items = await engine.listItems();
    expect(items.context).toEqual([
      { id: 'pack:shared', label: 'A pack', included: false },
      { id: 'prompt:shared', label: 'A prompt', included: true },
      { id: 'pack:scoped', label: 'Project pack', included: true },
    ]);

    // The prompt sharing the id is untouched, and so is the project-scoped pack.
    const sent = await engine._readEntity('context');
    expect(sent.packs.global).toEqual([]);
    expect(sent.packs.projects['p-1']).toHaveLength(1);
    expect(sent.templates.global).toHaveLength(1);
  });
});
