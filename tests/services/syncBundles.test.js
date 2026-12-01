/** @jest-environment node */
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { bundleHandler, treeHandler } = require('../../src/main/utils/syncBundles');
let temporary;
beforeEach(async () => { temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ct-bundles-')); });
afterEach(async () => { await fs.rm(temporary, { recursive: true, force: true }); });
const make = (root, kind) => {
  let previous = [];
  const handler = bundleHandler({ root, kind, previous: () => previous, atomicWrite: async (file, content) => {
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content);
  } });
  handler.remember = data => { previous = handler.syncMeta(data).bundleEntries; };
  return handler;
};
test.each(['skills', 'agents'])('round-trips %s resources and propagates file/item deletions across two machines', async kind => {
  const a = make(path.join(temporary, 'a'), kind), b = make(path.join(temporary, 'b'), kind);
  const main = kind === 'skills' ? 'SKILL.md' : 'AGENT.md';
  await fs.mkdir(path.join(a.path, 'review', 'scripts'), { recursive: true });
  await fs.writeFile(path.join(a.path, 'review', main), 'definition');
  await fs.writeFile(path.join(a.path, 'review', 'scripts', 'run.sh'), '#!/bin/sh\necho ok', { mode: 0o700 });
  await fs.writeFile(path.join(a.path, 'review', 'asset.bin'), Buffer.from([0, 128, 255]));
  const initial = await a.read(); a.remember(initial); await b.write(initial); b.remember(initial);
  expect(await b.read()).toEqual(initial);
  await fs.unlink(path.join(a.path, 'review', 'asset.bin'));
  const changed = await a.read(); a.remember(changed); await b.write(changed); b.remember(changed);
  await expect(fs.access(path.join(b.path, 'review', 'asset.bin'))).rejects.toThrow();
  expect(await b.read()).toEqual(changed);
  await fs.rm(path.join(a.path, 'review'), { recursive: true });
  const deleted = await a.read(); expect(deleted[0].deleted).toBe(true);
  await b.write(deleted); b.remember(deleted); expect(await b.read()).toEqual(deleted);
});
test('flat markdown agents and invalid paths', async () => {
  const handler = make(temporary, 'agents');
  await handler.write([{ name: 'reviewer.md', format: 'file', content: 'review' }]);
  expect((await handler.read())[0]).toMatchObject({ name: 'reviewer.md', format: 'file', content: 'review' });
  await expect(handler.write([{ name: '../escape', content: 'bad' }])).rejects.toThrow(/path/);
  await expect(handler.write([{ name: 'review', files: { '../escape': { content: 'YQ==' } } }])).rejects.toThrow(/path/);
  await fs.symlink(temporary, path.join(temporary, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(handler.write([{ name: 'linked', content: 'bad' }])).rejects.toThrow(/links/);
});

const LINK_DIR = process.platform === 'win32' ? 'junction' : 'dir';

test('a skill kept elsewhere and linked in travels as a real directory', async () => {
  // Three of the author's own skills are links into ~/.agents/skills. Refusing
  // them failed the whole bundle, so 30 skills stopped syncing because of 3.
  const a = make(path.join(temporary, 'a'), 'skills'), b = make(path.join(temporary, 'b'), 'skills');
  const elsewhere = path.join(temporary, 'elsewhere', 'better-icons');
  await fs.mkdir(path.join(elsewhere, 'rules'), { recursive: true });
  await fs.writeFile(path.join(elsewhere, 'SKILL.md'), 'linked definition');
  await fs.writeFile(path.join(elsewhere, 'rules', 'icons.md'), 'rule');
  await fs.mkdir(path.join(a.path, 'review'), { recursive: true });
  await fs.writeFile(path.join(a.path, 'review', 'SKILL.md'), 'real definition');
  await fs.symlink(elsewhere, path.join(a.path, 'better-icons'), LINK_DIR);

  const data = await a.read();
  expect(data.map(entry => entry.name)).toEqual(['better-icons', 'review']);
  expect(data.find(entry => entry.name === 'better-icons')).toMatchObject({
    format: 'directory', content: 'linked definition',
  });

  await b.write(data);
  // It arrives as a plain directory: writes never create a link, so nothing
  // from the cloud can be written through one.
  expect((await fs.lstat(path.join(b.path, 'better-icons'))).isSymbolicLink()).toBe(false);
  expect(await fs.readFile(path.join(b.path, 'better-icons', 'rules', 'icons.md'), 'utf8')).toBe('rule');
});

test('a dangling link is skipped and a link to an ancestor does not recurse', async () => {
  const a = make(path.join(temporary, 'a'), 'skills');
  await fs.mkdir(path.join(a.path, 'review'), { recursive: true });
  await fs.writeFile(path.join(a.path, 'review', 'SKILL.md'), 'definition');
  await fs.symlink(path.join(a.path, 'review'), path.join(a.path, 'review', 'self'), LINK_DIR);
  await fs.symlink(path.join(temporary, 'gone'), path.join(a.path, 'gone'), LINK_DIR);

  const data = await a.read();
  expect(data.map(entry => entry.name)).toEqual(['review']);
  expect(Object.keys(data[0].files)).toEqual(['SKILL.md']);
});

const tree = (root, indexFile) => {
  let previous = [];
  const handler = treeHandler({ root, indexFile, settingKey: 'cloudSyncKnowledge', previous: () => previous, atomicWrite: async (file, content) => {
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content);
  } });
  handler.remember = data => { previous = handler.syncMeta(data).treeFiles; };
  return handler;
};

test('a knowledge tree round-trips with its index and propagates deletions', async () => {
  const aRoot = path.join(temporary, 'a', 'knowledge'), bRoot = path.join(temporary, 'b', 'knowledge');
  const aIndex = path.join(temporary, 'a', 'index.json'), bIndex = path.join(temporary, 'b', 'index.json');
  const a = tree(aRoot, aIndex), b = tree(bRoot, bIndex);

  await fs.mkdir(path.join(aRoot, 'entries'), { recursive: true });
  await fs.writeFile(path.join(aRoot, 'entries', 'vps.md'), '# VPS');
  await fs.writeFile(path.join(aRoot, 'entries', 'domain.md'), '# Domain');
  await fs.writeFile(aIndex, JSON.stringify({ version: 1, entries: [{ slug: 'vps' }, { slug: 'domain' }] }));

  const initial = await a.read();
  expect(Object.keys(initial.files)).toEqual(['entries/domain.md', 'entries/vps.md']);
  a.remember(initial); await b.write(initial); b.remember(initial);
  expect(await fs.readFile(path.join(bRoot, 'entries', 'vps.md'), 'utf8')).toBe('# VPS');
  expect(JSON.parse(await fs.readFile(bIndex, 'utf8')).entries).toHaveLength(2);
  expect(await b.read()).toEqual(initial);

  await fs.rm(path.join(aRoot, 'entries', 'domain.md'));
  await fs.writeFile(aIndex, JSON.stringify({ version: 1, entries: [{ slug: 'vps' }] }));
  const deleted = await a.read();
  expect(deleted.deletedFiles).toEqual(['entries/domain.md']);
  await b.write(deleted); b.remember(deleted);
  await expect(fs.access(path.join(bRoot, 'entries', 'domain.md'))).rejects.toThrow();
  expect(await b.read()).toEqual(deleted);
});

test('a tree refuses escaping paths and reports an untouched store as empty', async () => {
  const root = path.join(temporary, 'tree');
  const handler = tree(root, path.join(temporary, 'index.json'));
  expect(handler.isEmpty(await handler.read())).toBe(true);
  await expect(handler.write({ files: { '../escape.md': { content: 'YQ==' } } })).rejects.toThrow(/path/);
  await expect(handler.write({ files: { 'ok.md': { content: 'not base64!' } } })).rejects.toThrow(/content/);
  // Nothing was written before the payload was fully validated.
  await expect(fs.access(path.join(root, 'ok.md'))).rejects.toThrow();
});
