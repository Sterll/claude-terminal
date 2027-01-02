'use strict';

/**
 * The search across every past conversation, main side: starts the worker
 * thread that holds the index (utils/conversationIndexWorker.js), carries
 * questions to it and its progress to the windows, and stops it once nobody
 * has searched for a while, which gives its memory back.
 *
 * Nothing of the work is done here. A first build reads gigabytes of
 * transcripts, and even the one line that lists them would be felt on this
 * event loop, which every terminal and chat goes through.
 *
 * The index catches up in the background some minutes after launch, so that
 * the first search does not begin with the wait, and again each time the
 * search is opened, which then only reads what was written since.
 */

const path = require('path');

const WORKER_FILE = path.join(__dirname, '..', 'utils', 'conversationIndexWorker.js');
/** After launch: late enough to stay out of the way of the tabs being restored. */
const BACKGROUND_DELAY_MS = 3 * 60 * 1000;
/** Kept this long after the last search. Starting again reads the extracts anew. */
const IDLE_MS = 10 * 60 * 1000;
const MAX_QUERY = 500;
const MAX_DAYS = 3650;

function createWorker() {
  const { Worker } = require('worker_threads');
  const { dataDir } = require('../utils/paths');
  const { claudeProjectsRoot } = require('../../shared/session-dirs');
  return new Worker(WORKER_FILE, {
    workerData: { conversationIndex: { dataDir, projectsRoot: claudeProjectsRoot() } },
    // Past this something is wrong with the index: the worker ends rather than
    // taking the app's memory with it.
    resourceLimits: { maxOldGenerationSizeMb: 1024 },
  });
}

function broadcast(progress) {
  const { BrowserWindow } = require('electron');
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('conversation-search:progress', progress);
  }
}

class ConversationSearchService {
  /** @param {{ createWorker?: () => object, broadcast?: (progress: object) => void, idleMs?: number }} [deps] */
  constructor(deps = {}) {
    this._createWorker = deps.createWorker || createWorker;
    this._broadcast = deps.broadcast || broadcast;
    this._idleMs = deps.idleMs || IDLE_MS;
    this._worker = null;
    this._pending = new Map(); // id -> { resolve, reject }
    this._nextId = 1;
    this._searched = false;
    this._idleTimer = null;
    this._backgroundTimer = null;
  }

  /** Someone opened the search: get the index up to date. */
  open() {
    this._searched = true;
    return this._ask({ op: 'open' });
  }

  /**
   * @param {{ query?: string, projectId?: string|null, days?: number }} args
   * @returns {Promise<object>} see ConversationIndex.search, and `building`
   *   when the answer may still miss conversations
   */
  search({ query, projectId = null, days = 0 } = {}) {
    this._searched = true;
    return this._ask({
      op: 'search',
      request: {
        query: String(query || '').slice(0, MAX_QUERY),
        projectId: typeof projectId === 'string' && projectId ? projectId : null,
        days: Number.isFinite(days) && days > 0 ? Math.min(days, MAX_DAYS) : 0,
      },
    });
  }

  /** Catch up some time after launch, when nothing else is going on. */
  scheduleBackground(delayMs = BACKGROUND_DELAY_MS) {
    clearTimeout(this._backgroundTimer);
    this._backgroundTimer = setTimeout(() => {
      this._ask({ op: 'build' })
        .catch((err) => console.warn('[ConversationSearch] background build failed:', err.message))
        .then(() => { if (!this._searched) this.stop(); });
    }, delayMs);
    this._backgroundTimer.unref?.();
  }

  _ask(message) {
    let worker;
    try {
      worker = this._ensureWorker();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = this._nextId++;
    this._restartIdle();
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      worker.postMessage({ id, ...message });
    });
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    const worker = this._createWorker();
    this._worker = worker;
    // Only what this worker was asked fails with it: one started since has its own.
    const lost = (err) => {
      if (this._worker !== worker) return;
      this._worker = null;
      const waiting = [...this._pending.values()];
      this._pending.clear();
      for (const { reject } of waiting) reject(err);
    };
    worker.on('message', (message) => this._onMessage(message));
    worker.on('error', (err) => {
      console.warn('[ConversationSearch] worker failed:', err.message);
      lost(err);
      this._broadcast({ building: false, failed: true });
    });
    worker.on('exit', () => lost(new Error('The conversation search stopped')));
    // The app does not wait for it to quit
    worker.unref?.();
    return worker;
  }

  _onMessage({ id, result, error, progress, warn } = {}) {
    if (progress) { this._broadcast(progress); return; }
    if (warn) { console.warn('[ConversationSearch]', warn); return; }
    const waiting = this._pending.get(id);
    if (!waiting) return;
    this._pending.delete(id);
    if (error) waiting.reject(new Error(error));
    else waiting.resolve(result);
  }

  _restartIdle() {
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this._searched = false;
      if (this._pending.size) this._restartIdle();
      else this.stop();
    }, this._idleMs);
    this._idleTimer.unref?.();
  }

  /** End the worker. What it was writing is whole or not there (temp, then rename). */
  stop() {
    clearTimeout(this._idleTimer);
    const worker = this._worker;
    this._worker = null;
    for (const { reject } of this._pending.values()) reject(new Error('The conversation search stopped'));
    this._pending.clear();
    worker?.terminate?.();
  }

  destroy() {
    clearTimeout(this._backgroundTimer);
    this.stop();
  }
}

module.exports = new ConversationSearchService();
module.exports.ConversationSearchService = ConversationSearchService;
