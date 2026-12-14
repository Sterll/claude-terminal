/**
 * The agents' waits as the app keeps them: the tracker's open waits, the log
 * in ~/.claude-terminal/agent-waits.json, and what feeds them.
 *
 * Started at boot (renderer.js). Every change of the tabs is a snapshot, and
 * so is a one-minute tick, which is what lets the tracker notice a machine
 * that slept (services/dashboard/waits.js). Waits still open when the app
 * quits are counted up to that moment, written synchronously: an awaited
 * write does not survive the window unloading (see TerminalSessionService).
 *
 * The log is the only copy of what it holds. A file that exists and cannot
 * be read latches saving off for the session, like timetracking.json: the
 * empty log in memory is not the user's, and writing it would erase theirs.
 */

'use strict';

const { fs, path } = window.electron_nodeModules;
const W = require('./waits');

const TICK_MS = 60 * 1000;
const SAVE_DEBOUNCE_MS = 2000;

let log = { version: 1, days: {} };
let open = new Map();
let lastTickAt = null;
let loadFailed = false;
let saveTimer = null;
let tickTimer = null;
let unsubscribe = null;
let tmpSeq = 0;

function filePath() {
  const { dataDir } = require('../../utils/paths');
  return path.join(dataDir, 'agent-waits.json');
}

/** Absent is a fresh start; present and unreadable latches saving off. */
function load() {
  const file = filePath();
  try {
    if (!fs.existsSync(file)) return;
    const content = fs.readFileSync(file, 'utf8');
    if (!content || !content.trim()) throw new Error('file is empty');
    const data = JSON.parse(content);
    const days = data && typeof data === 'object' && !Array.isArray(data) ? W.normalizeDays(data.days) : null;
    if (!days) throw new Error('not a waits log');
    // A day that cannot be used is dropped and the rest kept: one bad entry
    // is not a reason to stop recording, a file of the wrong shape is.
    log = { version: 1, days };
  } catch (e) {
    loadFailed = true;
    console.error('[AgentWaits] agent-waits.json unreadable, nothing is saved this session:', e.message);
  }
}

/**
 * A temp file of its own per write: the quit-time save can start while a
 * debounced async one is still between its write and its rename, and a
 * shared name would let one rename the other's half-written file.
 */
function tmpPath(file) {
  tmpSeq += 1;
  return `${file}.${Date.now().toString(36)}-${tmpSeq.toString(36)}.tmp`;
}

function serialize() {
  return JSON.stringify(log, null, 2);
}

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (loadFailed) return;
  const file = filePath();
  const tmp = tmpPath(file);
  try {
    await fs.promises.writeFile(tmp, serialize(), 'utf8');
    await fs.promises.rename(tmp, file);
  } catch (e) {
    console.error('[AgentWaits] save failed:', e.message);
    // A name per write would otherwise leave one stray file per failure.
    try { await fs.promises.unlink(tmp); } catch (_) { /* never written */ }
  }
}

function saveSync() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (loadFailed) return;
  const file = filePath();
  const tmp = tmpPath(file);
  try {
    fs.writeFileSync(tmp, serialize(), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error('[AgentWaits] save failed:', e.message);
    try { fs.unlinkSync(tmp); } catch (_) { /* never written */ }
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveNow(); }, SAVE_DEBOUNCE_MS);
}

function terminals() {
  return require('../../state/terminals.state').terminalsState.get().terminals;
}

/** One snapshot: finished waits go to the log, the rest stay open. */
function step(now = Date.now()) {
  const res = W.trackWaits(open, terminals(), now, lastTickAt);
  open = res.open;
  lastTickAt = now;
  if (!res.closed.length) return;
  // Runs inside the tabs' state listener, after `open` has moved on: a throw
  // would lose these waits for good, so one that fails is logged and the
  // others are kept.
  for (const wait of res.closed) {
    try { W.addWait(log, wait); } catch (e) { console.error('[AgentWaits] wait not recorded:', e.message); }
  }
  W.prune(log, now);
  scheduleSave();
}

function start() {
  if (unsubscribe) return;
  load();
  step();
  unsubscribe = require('../../state/terminals.state').terminalsState.subscribe(() => step());
  tickTimer = setInterval(() => step(), TICK_MS);
}

/** The app is quitting: what still waits has waited until now. */
function flushAtQuit(now = Date.now()) {
  const closed = W.closeAll(open, now);
  open = new Map();
  if (!closed.length && !saveTimer) return;
  for (const wait of closed) W.addWait(log, wait);
  saveSync();
}

/** This week's figure, the waits still running included. */
function summary(now = Date.now()) {
  return W.weekSummary(log, now, [...open.values()]);
}

function _reset() {
  unsubscribe?.();
  unsubscribe = null;
  clearInterval(tickTimer);
  clearTimeout(saveTimer);
  tickTimer = null;
  saveTimer = null;
  log = { version: 1, days: {} };
  open = new Map();
  lastTickAt = null;
  loadFailed = false;
}

module.exports = { start, step, flushAtQuit, summary, saveNow, _reset, _state: () => ({ log, open, loadFailed }) };
