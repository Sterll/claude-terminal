'use strict';

// Shared by Electron and the external MCP process. An old lock is not proof
// its owner is dead. Leave abandoned locks for recovery with all writers stopped.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

/**
 * Why an exclusive open can fail while another writer holds or is releasing
 * the lock. On Windows a file removed while a handle on it is still open
 * stays "delete pending" until that handle closes, and opening it fails with
 * EPERM instead of EEXIST: a lock on its way out, not a permission problem.
 * Read per call, so a test can stand in for either platform.
 */
function isHeld(error) {
  return error.code === 'EEXIST' || (process.platform === 'win32' && error.code === 'EPERM');
}

/** `{ release }` when the lock is ours, `{ held }` (the open's error) when it is not. */
function tryAcquire(file) {
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) { if (isHeld(error)) return { held: error }; throw error; }
  const owner = `${process.pid} ${randomUUID()}`;
  try { fs.writeSync(fd, owner); }
  catch (error) { fs.closeSync(fd); fs.unlinkSync(file); throw error; }
  return {
    release: () => {
      let mine = false;
      try { mine = fs.readFileSync(file, 'utf8') === owner; }
      catch (error) { if (error.code !== 'ENOENT') { fs.closeSync(fd); throw error; } }
      // Close first: removed with its handle still open, the file would stay
      // "delete pending" on Windows, and the next writer would get EPERM.
      fs.closeSync(fd);
      // Never remove a replacement lock, even if a recovery tool intervened.
      if (!mine) return;
      try { fs.unlinkSync(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
  };
}

/** Out of time: a lasting EPERM was a real one after all, and says so. */
function busy(file, held) {
  if (held?.code === 'EPERM') return held;
  return Object.assign(new Error(`Storage lock is busy: ${file}. Retry; only remove an abandoned lock after stopping all app/MCP writers.`), { code: 'ELOCKED' });
}

async function withCrossProcessLock(file, fn, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { release, held } = tryAcquire(file);
    if (release) {
      try { return await fn(); } finally { release(); }
    }
    if (Date.now() >= deadline) throw busy(file, held);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function withCrossProcessLockSync(file, fn, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const { release, held } = tryAcquire(file);
    if (release) {
      try { return fn(); } finally { release(); }
    }
    if (Date.now() >= deadline) throw busy(file, held);
    Atomics.wait(sleeper, 0, 0, 25);
  }
}

module.exports = { withCrossProcessLock, withCrossProcessLockSync };
