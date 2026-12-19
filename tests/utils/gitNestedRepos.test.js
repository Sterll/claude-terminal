/**
 * @jest-environment node
 *
 * findNestedRepos: the repositories in the sub-folders of a project folder
 * that is not one itself (x/a, x/b... each with its own .git). Run against
 * real repositories, locally and through a real sh the way the remote driver
 * runs a script, so both paths must agree. Skipped where git (or sh, for the
 * remote half) is not installed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const git = require('../../src/main/utils/git');
const mountPoints = require('../../src/main/utils/mountPoints');
const remotePath = require('../../src/shared/remote-path');
const { findSh, toShPath } = require('../helpers/fake-ssh');

const PROFILE = 'abcd1234';

describe('parseStatusBranchLine', () => {
  const parse = git.parseStatusBranchLine;

  test.each([
    ['## main', { branch: 'main', upstream: null, ahead: 0, behind: 0, gone: false }],
    ['## main...origin/main', { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, gone: false }],
    ['## feat/x...origin/feat/x [ahead 2, behind 3]', { branch: 'feat/x', upstream: 'origin/feat/x', ahead: 2, behind: 3, gone: false }],
    ['## dev...origin/dev [behind 1]', { branch: 'dev', upstream: 'origin/dev', ahead: 0, behind: 1, gone: false }],
    ['## old...origin/old [gone]', { branch: 'old', upstream: 'origin/old', ahead: 0, behind: 0, gone: true }],
    ['## No commits yet on main', { branch: 'main', upstream: null, ahead: 0, behind: 0, gone: false }],
    ['## HEAD (no branch)', { branch: null, upstream: null, ahead: 0, behind: 0, gone: false }],
    ['', { branch: null, upstream: null, ahead: 0, behind: 0, gone: false }],
  ])('%s', (line, expected) => {
    expect(parse(line)).toEqual(expected);
  });
});

let GIT_OK = false;
try { execFileSync('git', ['--version'], { stdio: 'ignore' }); GIT_OK = true; } catch { /* no git */ }
const SH = findSh();
const describeGit = GIT_OK ? describe : describe.skip;
const describeSh = GIT_OK && SH ? describe : describe.skip;

function gitIn(dir, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${dir.replace(/\\/g, '/')}`, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(dir, { commit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.email', 't@example.com');
  gitIn(dir, 'config', 'user.name', 'T');
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'init');
  }
}

/**
 * x/
 *   api/          repository, 3 pending changes (inner/ shows as untracked), its own inner/ repository
 *   web/          repository, clean, on branch feat/ui
 *   tools/cli/    repository two levels down
 *   empty/        repository with no commit yet
 *   docs/         plain folder
 *   node_modules/pkg/  repository, never listed
 *   .cache/r/     hidden, never listed
 *   deep/a/b/     three levels down, past the limit
 */
function buildTree(root) {
  makeRepo(path.join(root, 'api'));
  fs.writeFileSync(path.join(root, 'api', 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(root, 'api', 'new.txt'), 'new\n');
  makeRepo(path.join(root, 'api', 'inner'));
  makeRepo(path.join(root, 'web'));
  gitIn(path.join(root, 'web'), 'checkout', '-q', '-b', 'feat/ui');
  makeRepo(path.join(root, 'tools', 'cli'));
  makeRepo(path.join(root, 'empty'), { commit: false });
  fs.mkdirSync(path.join(root, 'docs'));
  makeRepo(path.join(root, 'node_modules', 'pkg'));
  makeRepo(path.join(root, '.cache', 'r'));
  makeRepo(path.join(root, 'deep', 'a', 'b'));
}

const EXPECTED = [
  { name: 'api', branch: 'main', changes: 3 },
  { name: 'empty', branch: 'main', changes: 0 },
  { name: 'tools/cli', branch: 'main', changes: 0 },
  { name: 'web', branch: 'feat/ui', changes: 0 },
];

describeGit('findNestedRepos on a local folder', () => {
  let root;
  let mountsUnder;

  // The real mount table is read in its own test below. Here it is empty, so a
  // machine with a hung network share (where /sbin/mount itself can stall past
  // its timeout) cannot change what the walk finds.
  beforeEach(() => {
    mountsUnder = jest.spyOn(mountPoints, 'mountPointsUnder').mockResolvedValue(new Set());
  });

  afterEach(() => {
    mountsUnder.mockRestore();
  });

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-nested-')));
    buildTree(root);
  });

  afterAll(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('lists the outermost repositories two levels down, skipping dependencies and hidden folders', async () => {
    const res = await git.findNestedRepos(root);
    expect(res.ok).toBe(true);
    expect(res.repos.map(({ name, branch, changes }) => ({ name, branch, changes }))).toEqual(EXPECTED);
    expect(res.repos.find((r) => r.name === 'tools/cli').path).toBe(path.join(root, 'tools', 'cli'));
    for (const r of res.repos) expect(r).toMatchObject({ upstream: null, ahead: 0, behind: 0 });
  });

  test('a missing folder is nodir, not an empty list that looks like an answer', async () => {
    expect(await git.findNestedRepos(path.join(root, 'gone'))).toMatchObject({ ok: false, reason: 'nodir', repos: [] });
  });

  // A home-folder project holds ~/OrbStack, an NFS share. When OrbStack stops
  // answering, an access() inside it never returns: the walk must not look.
  test('does not enter a filesystem mounted inside the folder', async () => {
    const mounted = path.join(root, 'api');
    mountsUnder.mockResolvedValue(new Set([mountPoints.mountKey(mounted)]));
    const access = jest.spyOn(fs.promises, 'access');
    try {
      const res = await git.findNestedRepos(root);
      expect(res.repos.map((r) => r.name)).toEqual(['empty', 'tools/cli', 'web']);
      expect(mountsUnder).toHaveBeenCalledWith(root);
      const touched = access.mock.calls.map(([p]) => String(p));
      expect(touched.filter((p) => p === mounted || p.startsWith(mounted + path.sep))).toEqual([]);
    } finally {
      access.mockRestore();
    }
  });

  test('does not walk at all when the mount table cannot be read in time, and says it skipped', async () => {
    mountsUnder.mockResolvedValue(null);
    const access = jest.spyOn(fs.promises, 'access');
    try {
      expect(await git.findNestedRepos(root)).toMatchObject({ ok: true, reason: 'mount-table-unavailable', repos: [] });
      expect(access.mock.calls.map(([p]) => String(p)).filter((p) => p.endsWith(`${path.sep}.git`))).toEqual([]);
    } finally {
      access.mockRestore();
    }
  });

  // The mount table lists real paths only. A project reached through a
  // symlink (/tmp on macOS, a symlinked ~/code) used to miss the match, and
  // the walk checked the hung mount's .git anyway.
  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)('skips a mount below a root reached through a symlink', async () => {
    mountsUnder.mockRestore();
    const saved = { exec: mountPoints._execFile, read: mountPoints._readFile };
    const table = process.platform === 'linux'
      ? `nas:/export ${path.join(root, 'api')} nfs4 rw,relatime 0 0\n`
      : `nas:/export on ${path.join(root, 'api')} (nfs, nodev, nosuid)\n`;
    mountPoints._reset();
    mountPoints._readFile = async () => table;
    mountPoints._execFile = (_f, _a, _o, cb) => cb(null, table);
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-nested-link-'));
    const link = path.join(linkDir, 'proj');
    fs.symlinkSync(root, link);
    const access = jest.spyOn(fs.promises, 'access');
    try {
      const res = await git.findNestedRepos(link);
      expect(res.repos.map((r) => r.name)).toEqual(['empty', 'tools/cli', 'web']);
      const touched = access.mock.calls.map(([p]) => String(p));
      expect(touched.filter((p) => p.startsWith(path.join(link, 'api')) || p.startsWith(path.join(root, 'api')))).toEqual([]);
    } finally {
      access.mockRestore();
      mountPoints._execFile = saved.exec;
      mountPoints._readFile = saved.read;
      mountPoints._reset();
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  });

  // The dashboard, the Git tab and the Changes panel ask on the same load. On
  // a folder that stalls, every extra walk would park more threadpool threads.
  test('concurrent looks at one folder share a single walk', async () => {
    let release;
    mountsUnder.mockImplementation(() => new Promise((resolve) => { release = () => resolve(new Set()); }));
    const a = git.findNestedRepos(root);
    const b = git.findNestedRepos(root);
    while (!release) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    expect(mountsUnder).toHaveBeenCalledTimes(1);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(ra.repos.map((r) => r.name)).toEqual(EXPECTED.map((r) => r.name));
    // Once settled, the next look walks again.
    mountsUnder.mockResolvedValue(new Set());
    await git.findNestedRepos(root);
    expect(mountsUnder).toHaveBeenCalledTimes(2);
  });

  test('never checks for a .git synchronously, so a slow disk cannot hold the main process', async () => {
    const exists = jest.spyOn(fs, 'existsSync');
    try {
      await git.findNestedRepos(root);
      expect(exists.mock.calls.map(([p]) => String(p)).filter((p) => p.startsWith(root) && p.endsWith(`${path.sep}.git`))).toEqual([]);
    } finally {
      exists.mockRestore();
    }
  });
});

describe('mount points', () => {
  test('darwin table, read from /sbin/mount', () => {
    const table = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
      'OrbStack:/OrbStack on /Users/me/OrbStack (nfs, nodev, nosuid, noatime, mounted by me)',
      '//me@nas/share on /Volumes/My Share (smbfs, nodev, nosuid, mounted by me)',
      '',
    ].join('\n');
    expect(mountPoints.parseMountTable(table, 'darwin')).toEqual([
      { path: '/', type: 'apfs' },
      { path: '/System/Volumes/Data/home', type: 'autofs' },
      { path: '/Users/me/OrbStack', type: 'nfs' },
      { path: '/Volumes/My Share', type: 'smbfs' },
    ]);
  });

  test('linux table, from /proc/self/mounts, octal escapes decoded', () => {
    const table = [
      'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0',
      'nas:/export /home/me/My\\040Share nfs4 rw,relatime 0 0',
      '',
    ].join('\n');
    expect(mountPoints.parseMountTable(table, 'linux')).toEqual([
      { path: '/proc', type: 'proc' },
      { path: '/home/me/My Share', type: 'nfs4' },
    ]);
  });

  test('only filesystems that can stop answering are skipped', () => {
    for (const type of ['nfs', 'nfs4', 'smbfs', 'cifs', 'afpfs', 'webdav', 'autofs', '9p', 'fuse.sshfs', 'fuseblk', 'macfuse', '']) {
      expect([type, mountPoints.isUnresponsiveType(type)]).toEqual([type, true]);
    }
    for (const type of ['apfs', 'ext4', 'xfs', 'btrfs', 'hfs', 'tmpfs', 'overlay']) {
      expect([type, mountPoints.isUnresponsiveType(type)]).toEqual([type, false]);
    }
  });

  const describePosixTable = ['darwin', 'linux'].includes(process.platform) ? describe : describe.skip;
  describePosixTable('this machine', () => {
    beforeEach(() => mountPoints._reset());

    // A machine with a hung network share can stall /sbin/mount past its
    // timeout now and then (null). Three tries tell that from a reader that
    // never works, which would answer null every time.
    async function retry(fn) {
      for (let i = 0; i < 3; i++) {
        const res = await fn();
        if (res) return res;
      }
      return null;
    }

    test('reads the table, and finds nothing to skip in a folder with no mount inside', async () => {
      const table = await retry(() => mountPoints.readMountTable());
      expect(table).not.toBeNull();
      expect(mountPoints.parseMountTable(table.text, table.format).length).toBeGreaterThan(0);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-mounts-'));
      try {
        expect([...await retry(() => mountPoints.mountPointsUnder(tmp))]).toEqual([]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }, 40000);
  });
});

// Driven with fakes and a forced platform, so it runs on every OS: the cases
// that matter (a `mount` or a realpath that never answers) cannot be produced
// on demand with the real ones.
describe('mount points, bounded and shared', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const saved = {};
  let execFile;
  let realpath;
  let table;

  function setPlatform(value) {
    Object.defineProperty(process, 'platform', { ...realPlatform, value });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    mountPoints._reset();
    for (const k of ['_execFile', '_readFile', '_realpath']) saved[k] = mountPoints[k];
    setPlatform('darwin');
    table = '';
    execFile = jest.fn((_file, _args, _opts, cb) => { cb(null, table); });
    realpath = jest.fn(async (p) => p);
    mountPoints._execFile = execFile;
    mountPoints._realpath = realpath;
  });

  afterEach(() => {
    Object.assign(mountPoints, saved);
    Object.defineProperty(process, 'platform', realPlatform);
    mountPoints._reset();
    jest.useRealTimers();
  });

  // execFile's own timeout only sends SIGTERM and still waits for `close`: a
  // `mount` stuck in the kernel would hold the answer for good.
  test('a mount that never answers gives null after the timeout, and is not spawned again', async () => {
    execFile.mockImplementation(() => {});
    const first = mountPoints.mountPointsUnder('/Users/me');
    const second = mountPoints.mountPointsUnder('/Users/me');
    await jest.advanceTimersByTimeAsync(mountPoints.MOUNT_TIMEOUT_MS);
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    // The stuck read is still the one in flight: a later look waits on it
    // rather than piling another process on the same hung share.
    const third = mountPoints.mountPointsUnder('/Users/me');
    await jest.advanceTimersByTimeAsync(mountPoints.MOUNT_TIMEOUT_MS);
    expect(await third).toBeNull();
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  test('the table is read once for looks a few seconds apart, then again', async () => {
    await mountPoints.mountPointsUnder('/Users/me');
    await mountPoints.mountPointsUnder('/Users/me/x');
    expect(execFile).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10000);
    await mountPoints.mountPointsUnder('/Users/me');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  // macOS: /tmp is /private/tmp, and a project reached through a symlinked
  // folder is listed in the table under its real path only.
  test('matches mounts under the real path of a symlinked root, written under the root as given', async () => {
    realpath.mockImplementation(async (p) => p.replace(/^\/tmp\//, '/private/tmp/'));
    table = [
      'OrbStack:/OrbStack on /private/tmp/proj/OrbStack (nfs, nodev, nosuid)',
      '/dev/disk4s1 on /private/tmp/proj/Disk (apfs, local, journaled)',
      'other on /private/tmp/elsewhere (nfs, nodev)',
    ].join('\n');
    const res = await mountPoints.mountPointsUnder('/tmp/proj');
    expect([...res]).toEqual([mountPoints.mountKey('/tmp/proj/OrbStack')]);
  });

  test('compares case-insensitively on macOS', async () => {
    table = 'OrbStack:/OrbStack on /Users/me/code/OrbStack (nfs, nodev)';
    const res = await mountPoints.mountPointsUnder('/Users/me/Code');
    expect(res.has(mountPoints.mountKey('/Users/me/Code/OrbStack'))).toBe(true);
  });

  test('compares exactly on Linux', async () => {
    setPlatform('linux');
    mountPoints._readFile = jest.fn(async () => 'nas:/x /home/me/code/share nfs4 rw 0 0\n');
    expect([...await mountPoints.mountPointsUnder('/home/me/Code')]).toEqual([]);
    expect([...await mountPoints.mountPointsUnder('/home/me/code')]).toEqual(['/home/me/code/share']);
  });

  test('a realpath that never answers gives null, and one call serves every look meanwhile', async () => {
    realpath.mockImplementation(() => new Promise(() => {}));
    const first = mountPoints.mountPointsUnder('/Volumes/hung');
    const second = mountPoints.mountPointsUnder('/Volumes/hung');
    await jest.advanceTimersByTimeAsync(mountPoints.MOUNT_TIMEOUT_MS);
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(realpath).toHaveBeenCalledTimes(1);
  });
});

describeSh('findNestedRepos on a remote folder, through a real sh', () => {
  let root;

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ct-nested-remote-')));
    buildTree(root);
    git._remoteInternals.reset();
    git._remoteInternals.setExecutor({
      resolve: async (uri) => {
        const { profileId, path: p } = remotePath.parse(uri);
        return { kind: 'remote', profileId, remotePath: p, uri };
      },
      exec: async (_target, script) => {
        const r = spawnSync(SH, ['-s'], { input: Buffer.from(`${script}\n`), encoding: 'buffer', env: { ...process.env, LC_ALL: 'C' } });
        return { ok: r.status === 0, code: r.status, stdout: r.stdout, stderr: r.stderr };
      },
      isConnected: () => true,
    });
  });

  afterAll(() => {
    git._remoteInternals.setExecutor(null);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('one request answers what the local walk answers, with URIs for paths', async () => {
    const uri = remotePath.format(PROFILE, toShPath(root));
    const res = await git.findNestedRepos(uri);
    expect(res.ok).toBe(true);
    expect(res.repos.map(({ name, branch, changes }) => ({ name, branch, changes }))).toEqual(EXPECTED);
    expect(res.repos.find((r) => r.name === 'tools/cli').path).toBe(remotePath.join(uri, 'tools', 'cli'));
  });
});
