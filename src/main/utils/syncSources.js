'use strict';
/**
 * What syncs, one small thing at a time: a skill, a project, a setting.
 *
 * A source reads its part of the disk into `Map<id, { value, at }>` and applies
 * changes to it (`Map<id, value | null>`, null meaning deleted). It never sees
 * the network. Two rules hold for every one of them:
 *
 *   - what belongs to the machine (paths, secrets, permissions) is left out of
 *     `value` when reading, and put back from the local copy when writing;
 *   - a file that cannot be read throws. Only a file that does not exist reads
 *     as `null`, "nothing to say", which never deletes anything elsewhere.
 *
 * What is here but not in the map would look deleted, so `read` says so:
 *
 *   - `note.unreadable(id, message)`: it cannot be read right now;
 *   - `note.blocked(id, message)`: something else sits where it would go, which
 *     only matters when the account has an item of that name;
 *   - `note.stays(id)`: it belongs to this machine and never syncs.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { SYNCED } = require('../../shared/synced-settings');
const { isRemotePath } = require('../../shared/remote-path');

const MAX_BUNDLE = 5 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_VALUE = 7 * 1024 * 1024;
const TIME_DAYS = 62;

const missing = err => err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);

async function readText(file) {
  try { return await fsp.readFile(file, 'utf8'); }
  catch (err) { if (missing(err)) return null; throw err; }
}
async function readJson(file) {
  const raw = await readText(file);
  if (raw === null) return null;
  try { return JSON.parse(raw); }
  catch { throw new Error(`${path.basename(file)} is not readable right now`); }
}
async function modified(file) {
  try { return (await fsp.stat(file)).mtimeMs; } catch { return 0; }
}
async function writeAtomic(file, content) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.sync-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.writeFile(temporary, content);
    // On Windows an antivirus or the indexer holds a file for a moment.
    for (let attempt = 1; ; attempt++) {
      try { await fsp.rename(temporary, file); break; }
      catch (err) { if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err; await new Promise(resolve => setTimeout(resolve, 40 * attempt)); }
    }
  } catch (err) { await fsp.rm(temporary, { force: true }); throw err; }
}
const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2));

/** A name that arrived from another machine is about to become a path here. */
function checkName(name) {
  if (typeof name !== 'string' || !name || name.length > 200 || name === '.' || name === '..' || /[\\/\x00-\x1f:*?"<>|]/.test(name) || /[. ]$/.test(name)) throw new Error('Invalid file name');
  return name;
}
/** Refuses any path that goes through a link: a write must land where it says. */
async function inside(root, relative) {
  const parts = String(relative).split('/');
  parts.forEach(checkName);
  let target = root;
  for (const part of ['', ...parts]) {
    target = part ? path.join(target, part) : target;
    try { if ((await fsp.lstat(target)).isSymbolicLink()) throw Object.assign(new Error('Kept as is: it is a link on this computer'), { code: 'LINK' }); }
    catch (err) { if (!missing(err)) throw err; }
  }
  return target;
}

/** Every file under a folder, following links once each. `marked` are the ones to run, where the disk cannot say. */
async function readFolder(root, marked = null) {
  const files = {};
  const seen = new Set();
  let bytes = 0, count = 0, at = 0;
  const walk = async (dir, prefix) => {
    const real = await fsp.realpath(dir);
    if (seen.has(real)) return;
    seen.add(real);
    for (const name of (await fsp.readdir(dir)).sort()) {
      if (name === '.git' || name === 'node_modules' || name === '.DS_Store' || name.includes('.sync-')) continue;
      const file = path.join(dir, name);
      let stat;
      try { stat = await fsp.stat(file); } catch (err) { if (missing(err)) continue; throw err; }
      if (stat.isDirectory()) { await walk(file, `${prefix}${name}/`); continue; }
      if (!stat.isFile()) continue;
      bytes += stat.size;
      if (++count > MAX_FILES || bytes > MAX_BUNDLE) throw Object.assign(new Error('Too large to sync (5 MB at most)'), { code: 'TOO_LARGE' });
      at = Math.max(at, stat.mtimeMs);
      const runs = marked ? marked.includes(prefix + name) : (stat.mode & 0o111) !== 0;
      files[prefix + name] = { ...(runs ? { x: 1 } : {}), d: (await fsp.readFile(file)).toString('base64') };
    }
  };
  await walk(root, '');
  return { files, at };
}

async function writeFolder(root, name, files) {
  if (!plain(files)) throw new Error('Invalid folder');
  // Everything is checked before anything is written.
  const target = await inside(root, name);
  const wanted = [];
  for (const [relative, file] of Object.entries(files)) {
    if (!plain(file) || typeof file.d !== 'string') throw new Error('Invalid file');
    wanted.push([await inside(root, `${name}/${relative}`), file]);
  }
  await fsp.mkdir(target, { recursive: true });
  for (const [file, { d, x }] of wanted) {
    await writeAtomic(file, Buffer.from(d, 'base64'));
    if (process.platform !== 'win32') await fsp.chmod(file, x ? 0o755 : 0o644);
  }
  const existing = await readFolder(target).catch(() => ({ files: {} }));
  for (const relative of Object.keys(existing.files)) if (!files[relative]) await fsp.rm(await inside(root, `${name}/${relative}`), { force: true });
}

/**
 * @param {object} deps
 * @param {string} deps.home the user's home folder
 * @param {() => string} deps.machine an id that stays with this installation
 * @param {(values: object) => Promise<void>} deps.applySettings resolves once settings.json holds them
 * @param {(edit: (config: object) => void) => Promise<void>} deps.updateClaudeConfig
 * @param {() => Promise<void>} deps.refreshKnowledge regenerates the block in CLAUDE.md
 * @param {string[]} deps.knowledgeMarkers the start and end of that block
 */
function createSources({ home, machine, applySettings, updateClaudeConfig, refreshKnowledge, knowledgeMarkers, platform = process.platform, now = Date.now }) {
  const data = path.join(home, '.claude-terminal');
  const claude = path.join(home, '.claude');
  const file = {
    settings: path.join(data, 'settings.json'),
    projects: path.join(data, 'projects.json'),
    elsewhere: path.join(data, 'cloud-projects.json'),
    modes: path.join(data, 'cloud-modes.json'),
    time: path.join(data, 'timetracking.json'),
    timeElsewhere: path.join(data, 'time-devices.json'),
    packs: path.join(data, 'context-packs.json'),
    prompts: path.join(data, 'prompt-templates.json'),
    knowledge: path.join(data, 'knowledge', 'index.json'),
    workspaces: path.join(data, 'workspaces.json'),
    claudeMd: path.join(claude, 'CLAUDE.md'),
    claudeJson: path.join(home, '.claude.json'),
  };

  // ── Which files of a folder can be run ──
  //
  // Windows has no such mark. What arrived with one is written down, or the
  // first edit made there would take it off the scripts of every other computer.

  const readModes = async () => (platform === 'win32' ? { ...(await readJson(file.modes)) } : null);
  const marks = (modes, type, name) => modes && (Array.isArray(modes[`${type}/${name}`]) ? modes[`${type}/${name}`] : []);
  async function keepModes(type, name, files) {
    if (platform !== 'win32') return;
    const modes = await readModes();
    const runs = Object.keys(files || {}).filter(relative => files[relative].x);
    if (!runs.length && !modes[`${type}/${name}`]) return;
    if (runs.length) modes[`${type}/${name}`] = runs; else delete modes[`${type}/${name}`];
    await writeJson(file.modes, modes);
  }

  // ── Settings ──

  // null is how a setting says "default". For the sync, null is a deletion.
  const UNSET = { unset: true };
  const settings = {
    // `forget`: a slider moved twenty times is not twenty versions worth keeping.
    type: 'setting', watch: [file.settings], keepForever: true, forget: true,
    async read() {
      const all = await readJson(file.settings);
      if (!plain(all)) return null;
      const at = await modified(file.settings);
      return new Map(SYNCED.filter(key => all[key] !== undefined).map(key => [key, { value: all[key] ?? UNSET, at }]));
    },
    async write(changes) {
      const values = Object.fromEntries([...changes].filter(([key, value]) => SYNCED.includes(key) && value !== null && value !== undefined).map(([key, value]) => [key, value.unset === true ? null : value]));
      if (Object.keys(values).length) await applySettings(values);
    },
  };

  // ── Projects and their folders ──
  //
  // A path means nothing on another machine, so a project that was never opened
  // here waits in cloud-projects.json until the user says where it is. It is
  // read back from there, or it would look deleted.

  const LOCAL_FIELDS = ['path', 'accountId', 'fivemConfig', 'preferredEditor', 'worktreePath'];
  const LOCAL_FOLDER_FIELDS = ['collapsed', 'children'];
  const omit = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

  /** The address of a repository, without the token some people leave in it. */
  async function gitRemote(folder) {
    let config;
    try { config = await fsp.readFile(path.join(folder, '.git', 'config'), 'utf8'); } catch { return null; }
    const origin = /\[remote "origin"\]([^[]*)/.exec(config)?.[1];
    const url = origin && /^\s*url\s*=\s*(\S+)/m.exec(origin)?.[1];
    return url ? url.replace(/^(https?:\/\/)[^/@]*@/, '$1') : null;
  }
  /** The same repository, whether it was cloned over https or ssh. */
  const sameRemote = url => (typeof url === 'string' && url ? url.toLowerCase().replace(/^[a-z+]+:\/\//, '').replace(/^[^/@]*@/, '').replace(':', '/').replace(/\/+$/, '').replace(/\.git$/, '') : null);
  /** A linked worktree lives and dies on its machine. A submodule also has a file for .git, and is a project like another. */
  async function syncable(project) {
    if (!project.path || project.remote || isRemotePath(project.path)) return false;
    if (path.resolve(project.path).startsWith(path.join(data, 'worktrees') + path.sep)) return false;
    try { return !/[\\/]worktrees[\\/]/.test(await fsp.readFile(path.join(project.path, '.git'), 'utf8')); } catch { return true; }
  }
  async function readElsewhere() {
    const stored = await readJson(file.elsewhere);
    return { projects: plain(stored?.projects) ? stored.projects : {}, folders: plain(stored?.folders) ? stored.folders : {}, hidden: Array.isArray(stored?.hidden) ? stored.hidden : [], remotes: plain(stored?.remotes) ? stored.remotes : {} };
  }
  /** Rebuild who sits where from `folderId` and `parentId`, keeping this machine's order. */
  function settle(store) {
    const folders = new Map(store.folders.map(folder => [folder.id, folder]));
    const parentOf = new Map();
    for (const folder of store.folders) {
      const seen = new Set([folder.id]);
      for (let up = folder.parentId; up; up = folders.get(up)?.parentId) { if (seen.has(up) || !folders.has(up)) { folder.parentId = null; break; } seen.add(up); }
      parentOf.set(folder.id, folder.parentId || null);
    }
    for (const project of store.projects) { if (project.folderId && !folders.has(project.folderId)) project.folderId = null; parentOf.set(project.id, project.folderId || null); }
    const ordered = (list, parent) => {
      const kept = (Array.isArray(list) ? list : []).filter((id, i, all) => parentOf.get(id) === parent && parentOf.has(id) && all.indexOf(id) === i);
      return [...kept, ...[...parentOf].filter(([id, up]) => up === parent && !kept.includes(id)).map(([id]) => id)];
    };
    for (const folder of store.folders) folder.children = ordered(folder.children, folder.id);
    store.rootOrder = ordered(store.rootOrder, null);
    return store;
  }
  const emptyStore = () => ({ projects: [], folders: [], rootOrder: [] });
  /** A folder shows up here with the first project that sits in it. */
  function bringFolder(store, elsewhere, id) {
    for (let up = id; up && elsewhere.folders[up]; ) {
      const found = elsewhere.folders[up];
      store.folders.push({ ...found, children: [] });
      delete elsewhere.folders[up];
      up = found.parentId;
    }
  }

  const project = {
    type: 'project', watch: [file.projects, file.elsewhere],
    // One computer clones over https, another over ssh, a third has no
    // repository: none of that is an edit. Having found one is.
    fingerprint: value => (plain(value) ? { ...omit(value, ['gitRemote']), hasRemote: !!value.gitRemote } : value),
    async read(note) {
      const store = await readJson(file.projects);
      if (!store) return null;
      const at = await modified(file.projects);
      const out = new Map();
      const elsewhere = await readElsewhere();
      for (const [id, value] of Object.entries(elsewhere.projects)) out.set(id, { value, at: 0, waiting: true });
      for (const entry of store.projects || []) {
        if (!entry?.id) continue;
        if (!(await syncable(entry))) { note.stays(entry.id); out.delete(entry.id); continue; }
        const remote = (await gitRemote(entry.path)) || elsewhere.remotes[entry.id];
        out.set(entry.id, { value: { ...omit(entry, LOCAL_FIELDS), ...(remote ? { gitRemote: remote } : {}) }, at });
      }
      return out;
    },
    async write(changes) {
      const store = { ...emptyStore(), ...(await readJson(file.projects)) };
      const elsewhere = await readElsewhere();
      for (const [id, value] of changes) {
        const index = store.projects.findIndex(entry => entry.id === id);
        delete elsewhere.projects[id];
        if (value === null) { if (index >= 0) store.projects.splice(index, 1); elsewhere.hidden = elsewhere.hidden.filter(other => other !== id); delete elsewhere.remotes[id]; continue; }
        if (!plain(value) || value.id !== id) throw new Error('Invalid project');
        if (typeof value.gitRemote === 'string') elsewhere.remotes[id] = value.gitRemote;
        if (index >= 0) {
          store.projects[index] = { ...omit(value, [...LOCAL_FIELDS, 'gitRemote']), ...pick(store.projects[index], LOCAL_FIELDS) };
          bringFolder(store, elsewhere, value.folderId);
        } else elsewhere.projects[id] = omit(value, LOCAL_FIELDS);
      }
      await writeJson(file.elsewhere, elsewhere);
      await writeJson(file.projects, settle(store));
    },
  };

  const folder = {
    type: 'folder', watch: [file.projects, file.elsewhere],
    async read() {
      const store = await readJson(file.projects);
      if (!store) return null;
      const at = await modified(file.projects);
      const elsewhere = await readElsewhere();
      return new Map([
        ...Object.entries(elsewhere.folders).map(([id, value]) => [id, { value, at: 0, waiting: true }]),
        ...(store.folders || []).filter(entry => entry?.id).map(entry => [entry.id, { value: omit(entry, LOCAL_FOLDER_FIELDS), at }]),
      ]);
    },
    async write(changes) {
      const store = { ...emptyStore(), ...(await readJson(file.projects)) };
      const elsewhere = await readElsewhere();
      for (const [id, value] of changes) {
        const index = store.folders.findIndex(entry => entry.id === id);
        delete elsewhere.folders[id];
        if (value === null) { if (index >= 0) store.folders.splice(index, 1); continue; }
        if (!plain(value) || value.id !== id) throw new Error('Invalid folder');
        if (index >= 0) store.folders[index] = { ...omit(value, LOCAL_FOLDER_FIELDS), ...pick(store.folders[index], LOCAL_FOLDER_FIELDS) };
        else elsewhere.folders[id] = omit(value, LOCAL_FOLDER_FIELDS);
      }
      // A folder that is shown here may have moved into one that just arrived.
      for (const entry of [...store.folders]) bringFolder(store, elsewhere, entry.parentId);
      await writeJson(file.elsewhere, elsewhere);
      await writeJson(file.projects, settle(store));
    },
  };

  /** Projects of the account that have no folder on this machine yet. */
  async function listElsewhere() {
    const store = { ...emptyStore(), ...(await readJson(file.projects)) };
    const elsewhere = await readElsewhere();
    const here = new Set(await Promise.all(store.projects.filter(entry => entry.path && !isRemotePath(entry.path)).map(async entry => sameRemote(await gitRemote(entry.path)))));
    return Object.entries(elsewhere.projects)
      // The same repository, added by hand on both machines, is already here.
      .filter(([id, value]) => !elsewhere.hidden.includes(id) && !(value.gitRemote && here.has(sameRemote(value.gitRemote))))
      .map(([id, value]) => ({ id, name: String(value.name || id), gitRemote: typeof value.gitRemote === 'string' ? value.gitRemote : null, type: value.type || 'general' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async function placeProject(id, folderPath) {
    const store = { ...emptyStore(), ...(await readJson(file.projects)) };
    const elsewhere = await readElsewhere();
    const value = elsewhere.projects[id];
    if (!value) throw new Error('This project is no longer waiting');
    if (!(await fsp.stat(folderPath)).isDirectory()) throw new Error('Choose a folder');
    const same = entry => entry.path && !isRemotePath(entry.path) && path.resolve(entry.path).toLowerCase() === path.resolve(folderPath).toLowerCase();
    if (store.projects.some(same)) throw Object.assign(new Error('This folder is already a project'), { code: 'DUPLICATE' });
    store.projects.push({ ...omit(value, ['gitRemote']), path: folderPath });
    bringFolder(store, elsewhere, value.folderId);
    delete elsewhere.projects[id];
    // projects.json first: a crash in between shows the project twice, never zero times.
    await writeJson(file.projects, settle(store));
    await writeJson(file.elsewhere, elsewhere);
  }
  /** Drops what waits for a folder: it belongs to an account this computer is not on any more. */
  async function forgetWaiting() {
    const elsewhere = await readElsewhere();
    if (Object.keys(elsewhere.projects).length || Object.keys(elsewhere.folders).length) await writeJson(file.elsewhere, { ...elsewhere, projects: {}, folders: {} });
  }
  async function hideProject(id) {
    const elsewhere = await readElsewhere();
    if (!elsewhere.hidden.includes(id)) elsewhere.hidden.push(id);
    await writeJson(file.elsewhere, elsewhere);
  }

  // ── Skills and agents ──

  function bundles(type, root, mainFile, looseFiles) {
    return {
      type, watch: [root], tree: true,
      async read(note) {
        let names;
        try { names = await fsp.readdir(root); } catch (err) { if (missing(err)) return null; throw err; }
        const out = new Map();
        const modes = await readModes();
        for (const name of names.sort()) {
          if (name.startsWith('.') || name.includes('.sync-')) continue;
          const target = path.join(root, name);
          try {
            const stat = await fsp.stat(target);
            if (stat.isFile() && looseFiles && name.endsWith('.md')) out.set(name, { value: { text: await fsp.readFile(target, 'utf8') }, at: stat.mtimeMs });
            else if (!stat.isDirectory() || !fs.existsSync(path.join(target, mainFile))) note.blocked(name, `Something else has this name here, without a ${mainFile}`);
            else { const { files, at } = await readFolder(target, marks(modes, type, name)); out.set(name, { value: { files }, at }); }
          } catch (err) {
            // Gone while reading. A link to a drive that is not plugged in is not gone.
            if (missing(err) && !(await fsp.lstat(target).catch(() => null))) continue;
            // One oversized skill must not stop the others, nor look deleted.
            note.unreadable(name, missing(err) ? 'This link leads nowhere right now' : err.message);
          }
        }
        return out;
      },
      async write(changes) {
        for (const [name, value] of changes) {
          if (checkName(name).startsWith('.')) throw new Error('Invalid file name');
          if (value === null) { await fsp.rm(await inside(root, name), { recursive: true, force: true }); await keepModes(type, name, null); continue; }
          if (looseFiles && name.endsWith('.md') && typeof value?.text === 'string') { await writeAtomic(await inside(root, name), value.text); continue; }
          if (!plain(value?.files) || !value.files[mainFile]) throw new Error(`No ${mainFile} in it`);
          await writeFolder(root, name, value.files);
          await keepModes(type, name, value.files);
        }
      },
    };
  }

  // ── Global knowledge, workspaces ──

  const knowledgeDir = path.dirname(file.knowledge);
  const knowledge = {
    type: 'knowledge', watch: [knowledgeDir], tree: true,
    async read(note) {
      const index = await readJson(file.knowledge);
      if (!index) return null;
      const out = new Map();
      for (const meta of index.entries || []) {
        if (!meta?.slug) continue;
        const text = await readText(path.join(knowledgeDir, 'entries', `${checkName(meta.slug)}.md`));
        if (text === null) note.unreadable(meta.slug, 'Its text is missing');
        else out.set(meta.slug, { value: { meta, text }, at: Date.parse(meta.updatedAt) || Number(meta.updatedAt) || 0 });
      }
      return out;
    },
    async write(changes) {
      const index = (await readJson(file.knowledge)) || {};
      index.entries = Array.isArray(index.entries) ? index.entries : [];
      for (const [slug, value] of changes) {
        const target = await inside(path.join(knowledgeDir, 'entries'), `${checkName(slug)}.md`);
        index.entries = index.entries.filter(entry => entry.slug !== slug);
        if (value === null) { await fsp.rm(target, { force: true }); continue; }
        if (!plain(value.meta) || value.meta.slug !== slug || typeof value.text !== 'string') throw new Error('Invalid knowledge entry');
        await writeAtomic(target, value.text);
        index.entries.push(value.meta);
      }
      await writeJson(file.knowledge, index);
      await refreshKnowledge();
    },
  };

  const workspacesDir = path.join(data, 'workspaces');
  const workspace = {
    type: 'workspace', watch: [workspacesDir, file.workspaces], tree: true,
    async read(note) {
      const index = await readJson(file.workspaces);
      if (!index) return null;
      const out = new Map();
      const modes = await readModes();
      for (const row of index.workspaces || []) {
        if (!row?.id) continue;
        try {
          const folderPath = path.join(workspacesDir, checkName(row.id));
          const { files, at } = fs.existsSync(folderPath) ? await readFolder(folderPath, marks(modes, 'workspace', row.id)) : { files: {}, at: 0 };
          out.set(row.id, { value: { row, files }, at: Math.max(at, Number(row.updatedAt) || 0) });
        } catch (err) { note.unreadable(row.id, err.message); }
      }
      return out;
    },
    async write(changes) {
      const index = (await readJson(file.workspaces)) || {};
      index.workspaces = Array.isArray(index.workspaces) ? index.workspaces : [];
      for (const [id, value] of changes) {
        checkName(id);
        if (value === null) { await fsp.rm(await inside(workspacesDir, id), { recursive: true, force: true }); index.workspaces = index.workspaces.filter(row => row.id !== id); continue; }
        if (!plain(value.row) || value.row.id !== id) throw new Error('Invalid workspace');
        await writeFolder(workspacesDir, id, value.files);
        await keepModes('workspace', id, value.files);
        const at = index.workspaces.findIndex(row => row.id === id);
        if (at >= 0) index.workspaces[at] = value.row; else index.workspaces.push(value.row);
      }
      await writeJson(file.workspaces, index);
    },
  };

  // ── Context packs and prompts: { global: [], projects: { id: [] } } ──

  function scoped(type, source) {
    const split = id => { const at = id.indexOf('/'); return [id.slice(0, at), id.slice(at + 1)]; };
    return {
      type, watch: [source],
      async read() {
        const all = await readJson(source);
        if (!all) return null;
        const at = await modified(source);
        const out = new Map();
        for (const [scope, list] of [['global', all.global], ...Object.entries(all.projects || {})]) for (const entry of Array.isArray(list) ? list : []) if (entry?.id) out.set(`${scope}/${entry.id}`, { value: entry, at });
        return out;
      },
      async write(changes) {
        const all = (await readJson(source)) || {};
        all.global = Array.isArray(all.global) ? all.global : [];
        all.projects = plain(all.projects) ? all.projects : {};
        for (const [key, value] of changes) {
          const [scope, id] = split(key);
          if (!scope || !id || ['__proto__', 'constructor', 'prototype'].includes(scope)) throw new Error('Invalid entry');
          const list = scope === 'global' ? all.global : (all.projects[scope] = all.projects[scope] || []);
          const at = list.findIndex(entry => entry.id === id);
          if (value === null) { if (at >= 0) list.splice(at, 1); } else if (!plain(value) || value.id !== id) throw new Error('Invalid entry');
          else if (at >= 0) list[at] = value; else list.push(value);
        }
        await writeJson(source, all);
      },
    };
  }

  // ── ~/.claude/CLAUDE.md, minus the block each machine generates ──

  const [blockStart, blockEnd] = knowledgeMarkers;
  function splitBlock(text) {
    const start = text.indexOf(blockStart), end = text.indexOf(blockEnd);
    if (start < 0 || end < start) return { own: text.trim(), block: '' };
    return { own: `${text.slice(0, start).trimEnd()}\n\n${text.slice(end + blockEnd.length).trimStart()}`.trim(), block: text.slice(start, end + blockEnd.length) };
  }
  const instructions = {
    type: 'claude-md', watch: [file.claudeMd],
    async read() {
      const text = await readText(file.claudeMd);
      if (text === null) return null;
      const { own } = splitBlock(text);
      return own ? new Map([['global', { value: own, at: await modified(file.claudeMd) }]]) : new Map();
    },
    async write(changes) {
      if (!changes.has('global')) return;
      const own = changes.get('global');
      if (own !== null && typeof own !== 'string') throw new Error('Invalid instructions');
      const { block } = splitBlock((await readText(file.claudeMd)) || '');
      await writeAtomic(file.claudeMd, `${[own || '', block].filter(Boolean).join('\n\n')}\n`);
    },
  };

  // ── MCP servers ──
  //
  // Names of variables and headers travel, never their values. A server started
  // from a path of this machine would not start anywhere else.

  const SECRET_FIELDS = ['env', 'headers'];
  const machinePath = value => typeof value === 'string' && (/^([A-Za-z]:[\\/]|\\\\|\/|~\/)/.test(value) || value.includes(home));
  const mcp = {
    type: 'mcp', watch: [],
    async read(note) {
      const config = await readJson(file.claudeJson);
      if (!config) return null;
      const out = new Map();
      for (const [name, server] of Object.entries(config.mcpServers || {})) {
        if (name === 'claude-terminal') continue;
        if (!plain(server) || [server.command, ...(Array.isArray(server.args) ? server.args : [])].some(machinePath)) { note.stays(name); continue; }
        const value = { ...server };
        for (const field of SECRET_FIELDS) if (plain(value[field])) value[field] = Object.fromEntries(Object.keys(value[field]).sort().map(key => [key, '']));
        out.set(name, { value, at: 0 });
      }
      return out;
    },
    /** `joining`: this computer had a server of that name before it met the account's. Its values stay, all of them. */
    async write(changes, { joining }) {
      await updateClaudeConfig(config => {
        const servers = plain(config.mcpServers) ? config.mcpServers : {};
        for (const [name, value] of changes) {
          if (name === 'claude-terminal' || ['__proto__', 'constructor', 'prototype'].includes(name)) continue;
          if (value === null) { delete servers[name]; continue; }
          if (!plain(value)) throw new Error('Invalid MCP server');
          const merged = { ...value };
          for (const field of SECRET_FIELDS) {
            const mine = plain(servers[name]?.[field]) ? servers[name][field] : {};
            const names = [...new Set([...Object.keys(plain(value[field]) ? value[field] : {}), ...(joining.has(name) ? Object.keys(mine) : [])])];
            if (names.length || plain(value[field])) merged[field] = Object.fromEntries(names.map(key => [key, mine[key] || '']));
          }
          servers[name] = merged;
        }
        config.mcpServers = servers;
      });
    },
  };

  // ── Time ──
  //
  // One item per machine and per day, written by that machine only, so two
  // computers never disagree. The others' days sit in a file of their own and
  // the time screens add them up.

  const dayOf = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const time = {
    type: 'time', watch: [], keepForever: true, forget: true, counter: true,
    async read() {
      const all = await readJson(file.time);
      if (!all) return null;
      const since = dayOf(now() - TIME_DAYS * 86_400_000);
      const days = new Map();
      const add = (session, projectId) => {
        const day = session && dayOf(session.startTime);
        if (!day || day < since) return;
        if (!days.has(day)) days.set(day, { global: [], projects: {} });
        const row = [Date.parse(session.startTime), Date.parse(session.endTime), session.duration || 0];
        const into = days.get(day);
        if (projectId) (into.projects[projectId] = into.projects[projectId] || []).push(row); else into.global.push(row);
      };
      for (const session of all.global?.sessions || []) add(session);
      for (const [id, entry] of Object.entries(all.projects || {})) for (const session of entry?.sessions || []) add(session, id);
      return new Map([...days].map(([day, value]) => [`${machine()}/${day}`, { value, at: 0 }]));
    },
    async write(changes) {
      const all = (await readJson(file.timeElsewhere)) || {};
      all.days = plain(all.days) ? all.days : {};
      const since = dayOf(now() - TIME_DAYS * 86_400_000);
      for (const [id, value] of changes) {
        if (id.startsWith(`${machine()}/`) || !/^[\w-]+\/\d{4}-\d\d-\d\d$/.test(id)) continue;
        if (value === null) delete all.days[id]; else all.days[id] = value;
      }
      for (const id of Object.keys(all.days)) if (id.split('/')[1] < since) delete all.days[id];
      await writeJson(file.timeElsewhere, all);
    },
  };

  return {
    files: file,
    list: [
      settings, folder, project,
      bundles('skill', path.join(claude, 'skills'), 'SKILL.md', false),
      bundles('agent', path.join(claude, 'agents'), 'AGENT.md', true),
      instructions, knowledge, workspace, scoped('pack', file.packs), scoped('prompt', file.prompts), mcp, time,
    ],
    listElsewhere, placeProject, hideProject, forgetWaiting,
  };
}

module.exports = { createSources, writeAtomic, MAX_VALUE };
