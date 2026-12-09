'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');

const { withCrossProcessLock, withCrossProcessLockSync } = require('../../src/main/utils/fileLock');

describe('withCrossProcessLock', () => {
  let dir;
  let lockPath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-lock-'));
    lockPath = path.join(dir, 'res.lock');
  });

  afterEach(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });

  it('returns the value produced by the critical section', async () => {
    const out = await withCrossProcessLock(lockPath, () => 42);
    expect(out).toBe(42);
  });

  it('releases the lock file after completion', async () => {
    await withCrossProcessLock(lockPath, () => 'done');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('releases the lock file even when the section throws', async () => {
    await expect(
      withCrossProcessLock(lockPath, () => { throw new Error('boom'); })
    ).rejects.toThrow('boom');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('serializes overlapping critical sections (no interleave)', async () => {
    const events = [];
    const section = (id) => withCrossProcessLock(lockPath, async () => {
      events.push(`${id}:enter`);
      await new Promise(r => setTimeout(r, 30));
      events.push(`${id}:exit`);
    });

    await Promise.all([section('A'), section('B')]);

    // Whoever entered first must exit before the other enters.
    const first = events[0].split(':')[0];
    const second = first === 'A' ? 'B' : 'A';
    expect(events).toEqual([
      `${first}:enter`, `${first}:exit`,
      `${second}:enter`, `${second}:exit`,
    ]);
  });

  it('never breaks an old lock or enters without ownership', async () => {
    fs.writeFileSync(lockPath, 'another owner');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const action = jest.fn();
    await expect(withCrossProcessLock(lockPath, action, { timeoutMs: 30 })).rejects.toMatchObject({ code: 'ELOCKED' });
    expect(() => withCrossProcessLockSync(lockPath, action, { timeoutMs: 0 })).toThrow(/lock is busy/);
    expect(action).not.toHaveBeenCalled();
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('another owner');
  });

  it('does not unlink a replacement lock when releasing', async () => {
    await withCrossProcessLock(lockPath, () => {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(lockPath, 'replacement owner');
    });
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('replacement owner');
  });
});

describe('on Windows, a lock on its way out', () => {
  let dir;
  let lockPath;
  const realPlatform = process.platform;
  const asPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-lock-win-'));
    lockPath = path.join(dir, 'res.lock');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    asPlatform(realPlatform);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });

  const eperm = () => Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });

  it('releases by closing its handle before removing the file', async () => {
    const calls = [];
    const close = fs.closeSync;
    const unlink = fs.unlinkSync;
    jest.spyOn(fs, 'closeSync').mockImplementation((fd) => { calls.push('close'); return close(fd); });
    jest.spyOn(fs, 'unlinkSync').mockImplementation((p) => { calls.push('unlink'); return unlink(p); });
    await withCrossProcessLock(lockPath, () => {});
    expect(calls).toEqual(['close', 'unlink']);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('waits on EPERM, the open of a file still being deleted, instead of failing', () => {
    asPlatform('win32');
    const open = fs.openSync;
    let refused = 0;
    jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (refused < 2) { refused++; throw eperm(); }
      return open(...args);
    });
    const action = jest.fn(() => 'written');
    expect(withCrossProcessLockSync(lockPath, action, { timeoutMs: 2000 })).toBe('written');
    expect(refused).toBe(2);
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('a lasting EPERM is a real one: it surfaces as itself once the wait is over', async () => {
    asPlatform('win32');
    jest.spyOn(fs, 'openSync').mockImplementation(() => { throw eperm(); });
    await expect(withCrossProcessLock(lockPath, () => {}, { timeoutMs: 60 })).rejects.toMatchObject({ code: 'EPERM' });
  });

  it('elsewhere EPERM is an error at once', () => {
    asPlatform('linux');
    jest.spyOn(fs, 'openSync').mockImplementation(() => { throw eperm(); });
    const started = Date.now();
    expect(() => withCrossProcessLockSync(lockPath, () => {}, { timeoutMs: 2000 })).toThrow(/EPERM/);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

it('serializes an external synchronous MCP writer behind an asynchronous desktop writer', async () => {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-lock-process-'));
  const file = path.join(dir, 'shared.lock'), marker = path.join(dir, 'written');
  let child;
  let stderr = '';
  try {
    let completion;
    await withCrossProcessLock(file, async () => {
      child = spawn(process.execPath, ['-e', `const fs = require('fs'); const { withCrossProcessLockSync } = require(${JSON.stringify(path.resolve(__dirname, '../../src/shared/file-lock.js'))}); process.stdout.write('ready'); withCrossProcessLockSync(${JSON.stringify(file)}, () => fs.writeFileSync(${JSON.stringify(marker)}, 'child'), { timeoutMs: 2000 });`], { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stderr.on('data', chunk => { stderr += chunk; });
      completion = once(child, 'close');
      await once(child.stdout, 'data');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(fs.existsSync(marker)).toBe(false);
    });
    expect({ code: (await completion)[0], stderr }).toEqual({ code: 0, stderr: '' });
    expect(fs.readFileSync(marker, 'utf8')).toBe('child');
    expect(fs.existsSync(file)).toBe(false);
  } finally { child?.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
});
