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
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const MOUNT_TIMEOUT_MS = 5000;

/**
 * Mount point paths from a mount table.
 * darwin: `dev on /path (type, options)`, as printed by /sbin/mount.
 * linux: `dev /path type options 0 0`, /proc/self/mounts, spaces as \040.
 * @param {string} text
 * @param {'darwin'|'linux'} format
 * @returns {string[]}
 */
function parseMountTable(text, format) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (format === 'linux') {
      const field = line.split(' ')[1];
      if (field && field.startsWith('/')) out.push(field.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
    } else {
      const m = /^.*? on (\/.*) \([^()]*\)$/.exec(line);
      if (m) out.push(m[1]);
    }
  }
  return out;
}

function readMountTable() {
  if (process.platform === 'linux') {
    return fs.promises.readFile('/proc/self/mounts', 'utf8').then((text) => ({ text, format: 'linux' }), () => null);
  }
  return new Promise((resolve) => {
    execFile('/sbin/mount', [], { timeout: MOUNT_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : { text: stdout, format: 'darwin' });
    });
  });
}

/**
 * The mount points strictly below `root`, or null when the mount table could
 * not be read in time: a caller that cannot tell where the mounts are must not
 * walk the folder blindly. Windows has no such table, nor this failure: an
 * empty set, and the walk goes on as it always did.
 * @param {string} root - absolute local path
 * @returns {Promise<Set<string>|null>}
 */
async function mountPointsUnder(root) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return new Set();
  const table = await readMountTable();
  if (!table) return null;
  const prefix = path.join(root, path.sep);
  return new Set(parseMountTable(table.text, table.format).filter((p) => p.startsWith(prefix)));
}

module.exports = { parseMountTable, mountPointsUnder };
