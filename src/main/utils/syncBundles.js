'use strict';
const fs = require('fs/promises');
const path = require('path');

function validatePart(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\x00-\x1f:]/.test(name)) throw new Error('Invalid sync path');
}
/**
 * Resolve `relative` under `root`, refusing any component that is a symbolic
 * link so a bundle can never be written through one and land outside `root`.
 *
 * `leaf: 'allow'` leaves the final component unchecked. Only reads pass it: a
 * skill the user keeps elsewhere and links into ~/.claude/skills is still that
 * machine's skill, and refusing it failed the *entire* bundle, which is how 30
 * skills stopped syncing because of 3 links. Writes never pass it, so nothing
 * arriving from the cloud is written through a link.
 */
async function safePath(root, relative, options = {}) {
  const parts = relative.split('/'); parts.forEach(validatePart);
  let target = root;
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) target = path.join(target, parts[index - 1]);
    if (options.leaf === 'allow' && index === parts.length) break;
    try { if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Sync refuses symbolic links'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const identity = entry => `${entry.format || 'directory'}:${entry.name}`;
function bundleMeta(data) {
  return { bundleEntries: data.map(entry => ({ name: entry.name, format: entry.format || 'directory', files: [...new Set([...Object.keys(entry.files || {}), ...(entry.deletedFiles || [])])].sort() })) };
}

function bundleHandler({ root, kind, previous, atomicWrite }) {
  const mainFile = kind === 'skills' ? 'SKILL.md' : 'AGENT.md';
  const read = async () => {
    let directory;
    try { directory = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; directory = []; }
    const entries = []; let total = 0, count = 0;
    const old = previous();
    // Reads stat through links rather than refusing them, and `seen` holds the
    // real path of every directory already walked so a link pointing at an
    // ancestor terminates instead of recursing until the caps trip.
    async function readFiles(base, relative = '', seen = new Set()) {
      let real;
      try { real = await fs.realpath(base); }
      catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
      if (seen.has(real)) return {};
      seen.add(real);
      const files = {};
      for (const item of (await fs.readdir(base, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const name = relative + item.name, file = path.join(base, item.name);
        let stat;
        try { stat = await fs.stat(file); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; } // dangling link
        if (stat.isDirectory()) Object.assign(files, await readFiles(file, name + '/', seen));
        else if (stat.isFile()) {
          total += stat.size;
          if (++count > 10000 || total > 5 * 1024 * 1024) throw new Error('Sync bundle exceeds 5 MiB or 10000 files');
          files[name] = { content: (await fs.readFile(file)).toString('base64'), executable: !!(stat.mode & 0o111) };
        }
      }
      return files;
    }
    for (const item of directory.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.startsWith('.')) continue;
      let stat;
      try { stat = await fs.stat(path.join(root, item.name)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; } // dangling link
      const format = stat.isFile() && kind === 'agents' && item.name.endsWith('.md') ? 'file' : 'directory';
      if (format === 'directory' && !stat.isDirectory()) continue;
      const target = await safePath(root, item.name, { leaf: 'allow' });
      let content;
      if (format === 'file') {
        total += stat.size;
        if (++count > 10000 || total > 5 * 1024 * 1024) throw new Error('Sync bundle exceeds limits');
      }
      try { content = await fs.readFile(format === 'file' ? target : path.join(target, mainFile), 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const files = format === 'file' ? {} : await readFiles(target);
      const entry = { name: item.name, format, content, files };
      const known = old.find(previous => identity(previous) === identity(entry));
      entry.deletedFiles = (known?.files || []).filter(name => !(name in files)).sort();
      entries.push(entry);
    }
    for (const entry of old) if (!entries.some(item => identity(item) === identity(entry))) entries.push({ name: entry.name, format: entry.format, deleted: true });
    return entries.sort((a, b) => identity(a).localeCompare(identity(b)));
  };
  const write = async data => {
    if (!Array.isArray(data)) throw new Error('Invalid sync bundle');
    // Validate the entire payload before the first mutation.
    let bytes = 0, count = 0;
    for (const entry of data) {
      validatePart(entry.name);
      if (entry.format && !['file', 'directory'].includes(entry.format)) throw new Error('Invalid bundle format');
      if (entry.format === 'file' && (kind !== 'agents' || !entry.name.endsWith('.md'))) throw new Error('Invalid agent file');
      await safePath(root, entry.name);
      for (const name of [...Object.keys(entry.files || {}), ...(entry.deletedFiles || [])]) await safePath(root, entry.name + '/' + name);
      bytes += Buffer.byteLength(entry.content || '');
      for (const value of Object.values(entry.files || {})) {
        if (!value || typeof value.content !== 'string' || !BASE64.test(value.content)) throw new Error('Invalid bundle content');
        bytes += Buffer.byteLength(value.content); count++;
      }
      if (bytes > 8 * 1024 * 1024 || count > 10000) throw new Error('Sync bundle exceeds limits');
    }
    await fs.mkdir(root, { recursive: true });
    for (const entry of data) {
      const target = await safePath(root, entry.name);
      if (entry.deleted) { await fs.rm(target, { recursive: true, force: true }); continue; }
      if (entry.format === 'file') { await atomicWrite(target, entry.content); continue; }
      await fs.mkdir(target, { recursive: true });
      if (!entry.files?.[mainFile]) await atomicWrite(await safePath(root, entry.name + '/' + mainFile), entry.content || '');
      for (const [name, value] of Object.entries(entry.files || {})) {
        const file = await safePath(root, entry.name + '/' + name);
        await atomicWrite(file, Buffer.from(value.content, 'base64'));
        await fs.chmod(file, value.executable ? 0o700 : 0o600);
      }
      for (const name of entry.deletedFiles || []) {
        if (entry.files?.[name]) continue;
        await fs.rm(await safePath(root, entry.name + '/' + name), { force: true });
      }
    }
  };
  return {
    settingKey: kind === 'skills' ? 'cloudSyncSkills' : 'cloudSyncAgents',
    path: root, isDir: true, read, write, sanitize: data => data, syncMeta: bundleMeta,
    isEmpty: data => Array.isArray(data) && data.length === 0,
    selection: {
      // One item per skill, per agent. A deletion marker filters out under the
      // same predicate, so excluding an item never deletes it anywhere.
      list: data => (Array.isArray(data) ? data : [])
        .filter(entry => !entry.deleted)
        .map(entry => ({ id: entry.name, label: kind === 'agents' ? entry.name.replace(/\.md$/, '') : entry.name })),
      filter: (data, isIncluded) => (Array.isArray(data) ? data.filter(entry => isIncluded(entry.name)) : data),
    },
  };
}
/**
 * A whole directory tree as one synced entity, for the stores that are a folder
 * of files rather than a list of self-describing items: the global knowledge
 * base (`knowledge/index.json` + `knowledge/entries/<slug>.md`) and the
 * workspace knowledge base (`workspaces.json` + one folder per workspace).
 *
 * Unlike `bundleHandler` there is no per-item main file, so every file under
 * `root` travels, plus one optional index file sitting beside it. Deletions
 * propagate the same way: the file list of the last sync comes back through
 * `previous()`, and anything gone since is reported in `deletedFiles`.
 */
function treeHandler({ root, indexFile, settingKey, previous, atomicWrite, selection }) {
  // A knowledge base keeps its index inside its own folder, a workspace index
  // sits beside it. Either way the index travels as a parsed object rather than
  // as one more file, so the selection can filter the entries it names.
  const indexInside = indexFile ? path.resolve(indexFile) : null;
  const read = async () => {
    let total = 0, count = 0;
    // Same contract as the bundle reader: follow links, skip dangling ones,
    // and stop on a link that points back at a directory already walked.
    async function walk(base, relative = '', seen = new Set()) {
      let real, directory;
      try { real = await fs.realpath(base); }
      catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
      if (seen.has(real)) return {};
      seen.add(real);
      try { directory = await fs.readdir(base, { withFileTypes: true }); }
      catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return {}; }
      const files = {};
      for (const item of directory.sort((a, b) => a.name.localeCompare(b.name))) {
        if (item.name.startsWith('.')) continue;
        const name = relative + item.name, file = path.join(base, item.name);
        if (indexInside && path.resolve(file) === indexInside) continue;
        let stat;
        try { stat = await fs.stat(file); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (stat.isDirectory()) Object.assign(files, await walk(file, name + '/', seen));
        else if (stat.isFile()) {
          total += stat.size;
          if (++count > 10000 || total > 5 * 1024 * 1024) throw new Error('Sync tree exceeds 5 MiB or 10000 files');
          files[name] = { content: (await fs.readFile(file)).toString('base64') };
        }
      }
      return files;
    }
    const files = await walk(root);
    let index = null;
    if (indexFile) {
      // A malformed index must abort: pushing `null` over it would tell the
      // other machine the store is empty and delete its copy.
      try { index = JSON.parse(await fs.readFile(indexFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const deletedFiles = previous().filter(name => !(name in files)).sort();
    return { index, files, deletedFiles };
  };

  const write = async data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid sync tree');
    const files = data.files || {};
    // Validate the entire payload before the first mutation.
    let bytes = 0, count = 0;
    for (const name of [...Object.keys(files), ...(data.deletedFiles || [])]) await safePath(root, name);
    for (const value of Object.values(files)) {
      if (!value || typeof value.content !== 'string' || !BASE64.test(value.content)) throw new Error('Invalid tree content');
      bytes += Buffer.byteLength(value.content); count++;
    }
    if (bytes > 8 * 1024 * 1024 || count > 10000) throw new Error('Sync tree exceeds limits');
    await fs.mkdir(root, { recursive: true });
    for (const [name, value] of Object.entries(files)) {
      await atomicWrite(await safePath(root, name), Buffer.from(value.content, 'base64'));
    }
    for (const name of data.deletedFiles || []) {
      if (files[name]) continue;
      await fs.rm(await safePath(root, name), { force: true });
    }
    // The index is written last: it is what the app reads to know what exists,
    // so it must never name an entry whose file has not landed yet.
    if (indexFile && data.index !== null && data.index !== undefined) {
      await atomicWrite(indexFile, JSON.stringify(data.index, null, 2));
    }
  };

  return {
    settingKey, path: root, isDir: true,
    paths: indexFile ? [root, indexFile] : [root],
    read, write, sanitize: data => data,
    syncMeta: data => ({ treeFiles: [...new Set([...Object.keys(data.files || {}), ...(data.deletedFiles || [])])].sort() }),
    isEmpty: data => !data || (data.index == null && !Object.keys(data.files || {}).length),
    selection: selection && treeSelection(selection),
  };
}

/**
 * Turn a tree's own item description into the `{ list, filter }` the engine
 * uses. `idOf` maps a file to the item it belongs to (null: a file that always
 * travels), and the index is filtered through the same predicate so it never
 * names an entry whose file was held back.
 */
function treeSelection({ idOf, fromIndex, filterIndex }) {
  return {
    list: data => {
      const items = [], seen = new Set();
      for (const item of (data && data.index ? fromIndex(data.index) : [])) {
        if (seen.has(item.id)) continue;
        seen.add(item.id); items.push(item);
      }
      // An orphan file the index does not name is still an item: it would
      // otherwise travel with no way to untick it.
      for (const name of Object.keys((data && data.files) || {})) {
        const id = idOf(name);
        if (!id || seen.has(id)) continue;
        seen.add(id); items.push({ id, label: id });
      }
      return items;
    },
    filter: (data, isIncluded) => {
      if (!data || typeof data !== 'object') return data;
      const keep = name => { const id = idOf(name); return !id || isIncluded(id); };
      return {
        ...data,
        index: data.index == null ? data.index : filterIndex(data.index, isIncluded),
        files: Object.fromEntries(Object.entries(data.files || {}).filter(([name]) => keep(name))),
        deletedFiles: (data.deletedFiles || []).filter(keep),
      };
    },
  };
}

module.exports = { bundleHandler, treeHandler };
