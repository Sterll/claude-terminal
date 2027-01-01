/**
 * On Windows 10, terminals run on the ConPTY that ships with node-pty: the system's
 * swallows the mouse modes full-screen Claude Code scrolls with. node-pty throws
 * when the DLL is not beside the native module it loaded, and electron-rebuild
 * wipes it from there, so both the lookup and the copy are covered.
 *
 * @jest-environment node
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { conptyOptions, hasBundledConpty } = require('../../src/main/utils/conpty');
const { copyConptyDll } = require('../../scripts/conpty-dll.cjs');

const PREBUILD = `prebuilds/${process.platform}-${process.arch}`;
let root;

const put = (...files) => files.forEach(file => {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, file);
});

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-conpty-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('a prebuilt node-pty has its DLL', () => {
  put(`${PREBUILD}/conpty.node`, `${PREBUILD}/conpty/conpty.dll`, `${PREBUILD}/conpty/OpenConsole.exe`);
  expect(hasBundledConpty(root)).toBe(true);
});

test('a rebuilt node-pty without the DLL does not borrow the one of the prebuild', () => {
  put('build/Release/conpty.node', `${PREBUILD}/conpty.node`, `${PREBUILD}/conpty/conpty.dll`, `${PREBUILD}/conpty/OpenConsole.exe`);
  expect(hasBundledConpty(root)).toBe(false);
});

test('the copy completes a rebuilt node-pty, for the asked architecture', () => {
  put('build/Release/conpty.node',
    ...['x64', 'arm64'].flatMap(a => [`third_party/conpty/1.0/win10-${a}/conpty.dll`, `third_party/conpty/1.0/win10-${a}/OpenConsole.exe`]));
  expect(copyConptyDll(root, 'arm64', root)).toBe(true);
  expect(hasBundledConpty(root)).toBe(true);
  expect(fs.readFileSync(path.join(root, 'build/Release/conpty/conpty.dll'), 'utf8')).toContain('win10-arm64');
});

test('nothing is copied when node-pty was not compiled here', () => {
  put('third_party/conpty/1.0/win10-x64/conpty.dll');
  expect(copyConptyDll(root, 'x64', root)).toBe(false);
  expect(fs.existsSync(path.join(root, 'build'))).toBe(false);
});

(process.platform === 'win32' ? test : test.skip)('Windows 10 runs on the ConPTY of the installed node-pty, Windows 11 on its own', () => {
  expect(conptyOptions('10.0.19045')).toEqual({ useConptyDll: true });
  expect(conptyOptions('10.0.22000')).toEqual({});
  expect(conptyOptions('10.0.26300')).toEqual({});
});
