'use strict';

/**
 * Puts conpty.dll back beside a node-pty that was compiled here.
 *
 * node-pty's own install copies it into build/Release, then electron-rebuild
 * wipes that directory and compiles only the .node files. Without the DLL,
 * terminals on Windows 10 fall back to the ConPTY of Windows (src/main/utils/conpty.js),
 * where a full-screen Claude Code cannot be scrolled.
 *
 * The rebuild and its warning are grouped in `postinstall`: cmd reads `a || b && c`
 * as `a || (b && c)`, so a rebuild that worked used to skip this script.
 *
 * Runs from `postinstall`, and from the electron-builder `afterPack` hook since
 * packaging can rebuild native modules too. Nothing to do for a prebuilt
 * node-pty: its prebuilds carry the DLL.
 */

const fs = require('fs');
const path = require('path');

const NODE_PTY = path.join(__dirname, '..', 'node_modules', 'node-pty');

/**
 * @param {string} [targetRoot] - the node-pty directory to complete
 * @param {string} [arch] - 'x64' or 'arm64'
 * @param {string} [sourceRoot] - the node-pty directory holding third_party/
 * @returns {boolean} whether the files were copied
 */
function copyConptyDll(targetRoot = NODE_PTY, arch = process.arch, sourceRoot = NODE_PTY) {
  const release = path.join(targetRoot, 'build', 'Release');
  if (!fs.existsSync(path.join(release, 'conpty.node'))) return false;

  const versions = path.join(sourceRoot, 'third_party', 'conpty');
  const version = fs.existsSync(versions) ? fs.readdirSync(versions)[0] : null;
  const source = version && path.join(versions, version, `win10-${arch}`);
  if (!source || !fs.existsSync(source)) return false;

  const destination = path.join(release, 'conpty');
  fs.mkdirSync(destination, { recursive: true });
  for (const file of ['conpty.dll', 'OpenConsole.exe']) {
    fs.copyFileSync(path.join(source, file), path.join(destination, file));
  }
  return true;
}

module.exports = { copyConptyDll };

if (require.main === module && process.platform === 'win32') {
  try {
    if (copyConptyDll()) console.log('conpty.dll copied beside the rebuilt node-pty');
  } catch (error) {
    // Terminals still work on the system's ConPTY: not worth failing an install.
    console.warn(`Could not copy conpty.dll: ${error.message}`);
  }
}
