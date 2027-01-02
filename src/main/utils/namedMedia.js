'use strict';

/**
 * Where the images and videos a conversation names really are.
 *
 * A session names a file from the folder it is in, which is rarely the
 * project's for long: of 139 files named in a month of one user's questions,
 * the project folder alone found a third. The transcript writes the folder on
 * every line, and the calls just made carry the path of what they rendered,
 * so both are read back from its end, and the first place the file is in wins:
 *
 *   1. the session's current folder, then the project's
 *   2. the folders it was in before, and their parents inside the project
 *   3. the folders of the files its last calls named
 *
 * Nothing but a name, its extension checked, is looked for, and a network path
 * never is.
 */

const fs = require('fs');
const path = require('path');
const { isMediaName } = require('../../shared/media-names');

const MAX_NAMES = 12;
const MAX_LINES = 1500;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LINE = 256 * 1024; // past this a call is a whole file being written
const MAX_FOLDERS = 40;
// A transcript line ends on its own fields, the folder among them
const TAIL = 4096;
const MAX_INPUT = 4000;

const CWD_RE = /"cwd":("(?:[^"\\]|\\.)*")/g;
// A quoted run, which may hold spaces, or a word
const PATH_RE = /"([^"\n]{1,300})"|[^\s"'`<>|*?()[\]{},;=]+/g;
const isNetwork = p => /^[\\/]{2}/.test(p);

/** Git Bash writes C:\x as /c/x. */
function fromGitBash(name, platform) {
  const drive = platform === 'win32' && /^\/([A-Za-z])(\/.*)$/.exec(name);
  return drive ? `${drive[1].toUpperCase()}:${drive[2]}` : name;
}

/** The folders of the files named in the calls of a transcript line. */
function foldersNamed(text, platform) {
  let blocks;
  try { blocks = JSON.parse(text).message.content; } catch { return []; }
  const folders = [];
  const take = (value) => {
    if (value.length > 300 || !/[\\/][^\\/]*\.[A-Za-z0-9]{2,5}$/.test(value)) return false;
    folders.push(path.dirname(fromGitBash(value, platform)));
    return true;
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type !== 'tool_use') continue;
    for (const value of Object.values(block.input || {})) {
      if (typeof value !== 'string' || (!/\s/.test(value) && take(value))) continue;
      for (const [word, quoted] of value.slice(0, MAX_INPUT).matchAll(PATH_RE)) take(quoted || word);
      if (/^(?:[A-Za-z]:)?[\\/]/.test(value)) take(value); // a path with spaces, on its own
    }
  }
  return folders;
}

/**
 * The folders a session worked in, and those of the files its calls named,
 * the latest first.
 * @param {(onLine: (raw: Buffer) => boolean) => Promise<any>} walkFromEnd
 */
async function foldersOf(walkFromEnd, platform) {
  const cwds = [];
  const named = [];
  let lines = 0;
  let bytes = 0;
  const add = (list, folder) => { if (list.length < MAX_FOLDERS && !isNetwork(folder) && !list.includes(folder)) list.push(folder); };
  await walkFromEnd((raw) => {
    lines++;
    bytes += raw.length;
    let cwd = null;
    for (const match of raw.toString('utf8', Math.max(0, raw.length - TAIL)).matchAll(CWD_RE)) cwd = match[1];
    if (cwd) { try { cwd = JSON.parse(cwd); add(cwds, cwd); } catch { cwd = null; } }
    if (raw.length <= MAX_LINE && raw.includes('"tool_use"')) {
      const base = cwd || cwds[0];
      for (const folder of foldersNamed(raw.toString('utf8'), platform)) {
        if (path.isAbsolute(folder) || base) add(named, path.isAbsolute(folder) ? folder : path.join(base, folder));
      }
    }
    return lines >= MAX_LINES || bytes >= MAX_BYTES;
  });
  return { cwds, named };
}

/** A folder and its parents, as far up as the project's. */
function upTo(root, folder) {
  const out = [];
  const inside = p => { const rel = path.relative(root, p); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  for (let at = folder; inside(at); at = path.dirname(at)) { out.push(at); if (at === path.dirname(at)) break; }
  return out;
}

const isFile = p => fs.promises.stat(p).then(s => s.isFile(), () => false);

/**
 * @param {object} deps
 * @param {string[]} deps.names as the text wrote them
 * @param {string} deps.projectPath
 * @param {((onLine: (raw: Buffer) => boolean) => Promise<any>)|null} deps.walkFromEnd null without a transcript yet
 * @returns {Promise<Record<string, string>>} the absolute path of each name found
 */
async function findNamedMedia({ names, projectPath, walkFromEnd, platform = process.platform }) {
  const wanted = (Array.isArray(names) ? names : []).filter(isMediaName).slice(0, MAX_NAMES);
  const found = {};
  if (!wanted.length || typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || isNetwork(projectPath)) return found;
  const { cwds, named } = walkFromEnd ? await foldersOf(walkFromEnd, platform) : { cwds: [], named: [] };
  const folders = [...new Set([...cwds.slice(0, 1), projectPath, ...cwds, ...cwds.flatMap(cwd => upTo(projectPath, cwd)), ...named])];
  for (const name of wanted) {
    const file = fromGitBash(name, platform);
    const places = path.isAbsolute(file) ? [file] : folders.map(folder => path.join(folder, file));
    for (const place of places) if (await isFile(place)) { found[name] = place; break; }
  }
  return found;
}

module.exports = { findNamedMedia };
