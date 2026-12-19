/**
 * Mount points, read from the mount table rather than by touching them.
 *
 * A network share that stopped answering (OrbStack's NFS export at
 * ~/OrbStack, a dropped SMB volume) blocks even an access() for as long as the
 * server stays silent, so anything that walks a folder must learn where other
 * filesystems are mounted without looking inside them.
 *
 * Reading the table is not always instant either: with ~/OrbStack hung,
 * /sbin/mount took 14 s on one run in eight. Hence the timeout, and a null
 * answer the caller has to treat as "do not walk".
 *
 * The timeout is a timer of our own, not execFile's: execFile's only sends
 * SIGTERM and still calls back on the child's `close`, so a `mount` stuck in
 * the kernel would hold the answer for as long as it stays stuck. And a slow
 * read is shared, never repeated: every caller that comes while one is in
 * flight waits on that one, so a wedged share costs one process and one
 * thread, not one per look.
 */

const { execFile } = require('child_process');
const fs = require('fs');
// Only ever used on darwin and linux, whose paths are POSIX; the tests run it
// from any platform.
const path = require('path').posix;

const MOUNT_TIMEOUT_MS = 5000;
// A dashboard load asks several times in a row; the table does not change
// between them.
const MOUNT_CACHE_MS = 3000;

// Filesystems that can stop answering: a network server, a FUSE process, an
// automounter that mounts one on first access. A local disk or a bind mount
// below the folder is walked as any other folder.
const UNRESPONSIVE_TYPES = new Set([
  'nfs', 'nfs4', 'smbfs', 'smb3', 'cifs', 'afpfs', 'webdav', 'davfs', 'autofs',
  'sshfs', '9p', 'ceph', 'glusterfs', 'ncpfs', 'macfuse', 'osxfuse', 'osxfusefs',
]);

/** Whether a filesystem of this type is not entered. Unknown or missing types are not entered either. */
function isUnresponsiveType(type) {
  const t = String(type || '').toLowerCase();
  if (!t) return true;
  return UNRESPONSIVE_TYPES.has(t) || t.startsWith('fuse') || t.startsWith('nfs');
}

/**
 * Mount points and their filesystem types from a mount table.
 * darwin: `dev on /path (type, options)`, as printed by /sbin/mount.
 * linux: `dev /path type options 0 0`, /proc/self/mounts, spaces as \040.
 * @param {string} text
 * @param {'darwin'|'linux'} format
 * @returns {Array<{ path: string, type: string }>}
 */
function parseMountTable(text, format) {
  const out = [];
  const unescape = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  for (const line of String(text || '').split('\n')) {
    if (format === 'linux') {
      const fields = line.split(' ');
      const field = fields[1];
      if (field && field.startsWith('/')) out.push({ path: unescape(field), type: fields[2] || '' });
    } else {
      const m = /^.*? on (\/.*) \(([^()]*)\)$/.exec(line);
      if (m) out.push({ path: m[1], type: m[2].split(',')[0].trim() });
    }
  }
  return out;
}

/**
 * `promise`, or `null` once `ms` have passed without it settling (or when it
 * rejects). The work behind it carries on and ends whenever it ends.
 */
function _bounded(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

let _tableInFlight = null;
let _tableCache = null;

function _spawnTableRead() {
  if (process.platform === 'linux') {
    return module.exports._readFile('/proc/self/mounts', 'utf8').then((text) => ({ text, format: 'linux' }), () => null);
  }
  return new Promise((resolve) => {
    // execFile's own timeout still asks a killable `mount` to go; it is not
    // what bounds the answer (see the header).
    module.exports._execFile('/sbin/mount', [], { timeout: MOUNT_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : { text: stdout, format: 'darwin' });
    });
  });
}

/** The mount table, or null when it could not be read within the timeout. */
function readMountTable() {
  if (_tableCache && Date.now() - _tableCache.at < MOUNT_CACHE_MS) return Promise.resolve(_tableCache.table);
  if (!_tableInFlight) {
    const read = _spawnTableRead().then((table) => {
      if (_tableInFlight === read) _tableInFlight = null;
      if (table) _tableCache = { at: Date.now(), table };
      return table;
    }, () => {
      if (_tableInFlight === read) _tableInFlight = null;
      return null;
    });
    _tableInFlight = read;
  }
  return _bounded(_tableInFlight, MOUNT_TIMEOUT_MS);
}

/** root -> realpath in flight, so a hung root parks one threadpool thread and not one per look. */
const _realpathInFlight = new Map();

/**
 * The canonical form of `root` (symlinks resolved: /tmp is /private/tmp on
 * macOS, and the mount table only knows the latter), or null when realpath
 * did not answer in time. A folder that does not resolve is left as given.
 */
function _canonicalRoot(root) {
  let pending = _realpathInFlight.get(root);
  if (!pending) {
    pending = module.exports._realpath(root).then((p) => p, () => path.resolve(root));
    _realpathInFlight.set(root, pending);
    const done = () => { if (_realpathInFlight.get(root) === pending) _realpathInFlight.delete(root); };
    pending.then(done, done);
  }
  return _bounded(pending, MOUNT_TIMEOUT_MS);
}

/**
 * The key a path is compared under. APFS and NTFS are case-insensitive by
 * default, so a project added as ~/Code must still match /Users/me/code/x.
 */
function mountKey(p) {
  return process.platform === 'darwin' || process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

/**
 * The mount points strictly below `root` that a walk must not enter, as
 * `mountKey()` of their path written under `root` as given (not under its
 * canonical form), or null when the mount table or the root's real path could
 * not be read in time: a caller that cannot tell where the mounts are must
 * not walk the folder blindly. Windows has no such table, nor this failure:
 * an empty set, and the walk goes on as it always did.
 * @param {string} root - absolute local path
 * @returns {Promise<Set<string>|null>}
 */
async function mountPointsUnder(root) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return new Set();
  const [canonical, table] = await Promise.all([_canonicalRoot(root), readMountTable()]);
  if (!canonical || !table) return null;
  const canonicalPrefix = path.join(canonical, path.sep);
  const prefix = mountKey(canonicalPrefix);
  const out = new Set();
  for (const { path: p, type } of parseMountTable(table.text, table.format)) {
    if (!mountKey(p).startsWith(prefix) || !isUnresponsiveType(type)) continue;
    out.add(mountKey(path.join(root, p.slice(canonicalPrefix.length))));
  }
  return out;
}

/** Forget the cached table and every read in flight (tests). */
function _reset() {
  _tableInFlight = null;
  _tableCache = null;
  _realpathInFlight.clear();
}

module.exports = {
  parseMountTable,
  isUnresponsiveType,
  mountPointsUnder,
  readMountTable,
  mountKey,
  MOUNT_TIMEOUT_MS,
  // Seams for the tests: a fake that never answers is the case that matters.
  _execFile: execFile,
  _readFile: (...args) => fs.promises.readFile(...args),
  _realpath: (p) => fs.promises.realpath(p),
  _reset,
};
