/**
 * Which ConPTY a terminal runs on (Windows).
 *
 * The one built into Windows 10 keeps the mouse and alternate-screen modes a
 * program asks for to itself: xterm.js never sees them, so it never reports the
 * wheel, and a full-screen Claude Code cannot be scrolled. The ConPTY that
 * ships inside node-pty passes them through.
 *
 * Windows 11 passes them through on its own (checked on build 26300) and keeps
 * its ConPTY, because the bundled one costs two things: a tab whose shell has
 * exited stays open for as long as a background process is attached to its
 * console, and a terminal waits up to 3 s for an answer to the `ESC [ c` sent at
 * startup, which is lost when xterm.js is still loading.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const WINDOWS_11_BUILD = 22000;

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

/**
 * Spawn options to spread into `pty.spawn`. Empty means the system's ConPTY, or not Windows.
 * @param {string} [release] - `os.release()`, e.g. '10.0.19045'
 */
function conptyOptions(release = os.release()) {
  if (process.platform !== 'win32' || Number(release.split('.')[2]) >= WINDOWS_11_BUILD) return {};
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
