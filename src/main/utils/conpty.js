/**
 * Which ConPTY a terminal runs on (Windows).
 *
 * The one built into Windows 10 keeps the mouse and alternate-screen modes a
 * program asks for to itself: xterm.js never sees them, so it never reports the
 * wheel, and a full-screen Claude Code cannot be scrolled. The ConPTY that
 * ships inside node-pty passes them through.
 */

const fs = require('fs');
const path = require('path');

/** Where node-pty looks for its native module, in its own order (lib/utils.js). */
const NATIVE_DIRS = ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`];

/**
 * node-pty loads conpty.dll from beside the conpty.node it picked and throws
 * when it is not there, so only that directory counts: a DLL next to another
 * build is no use.
 * @param {string} root - node-pty's package directory
 */
function hasBundledConpty(root) {
  const dir = NATIVE_DIRS.map(d => path.join(root, d)).find(d => fs.existsSync(path.join(d, 'conpty.node')));
  return !!dir && ['conpty.dll', 'OpenConsole.exe'].every(file => fs.existsSync(path.join(dir, 'conpty', file)));
}

let bundled = null;

/** Spawn options to spread into `pty.spawn`. Empty means the system's ConPTY, or not Windows. */
function conptyOptions() {
  if (process.platform !== 'win32') return {};
  if (bundled === null) {
    try {
      bundled = hasBundledConpty(path.dirname(require.resolve('node-pty/package.json')));
    } catch (_) {
      bundled = false;
    }
    if (!bundled) console.warn('[conpty] bundled conpty.dll not found, using the system one: full-screen programs may not scroll');
  }
  return bundled ? { useConptyDll: true } : {};
}

module.exports = { conptyOptions, hasBundledConpty };
