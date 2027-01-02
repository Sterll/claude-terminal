'use strict';

/**
 * The worker thread of the search across conversations: owns the index
 * (conversationIndex.js) and answers ConversationSearchService.
 *
 * In:  { id, op: 'open' }                      someone is about to search
 *      { id, op: 'search', request }           see ConversationIndex.search
 *      { id, op: 'build' }                     catch up quietly, nobody waits
 * Out: { id, result } | { id, error }
 *      { progress: { building, first, done, total, percent, changed } }
 *
 * A build gives way: it stops between chunks long enough for a search to be
 * answered, and when nobody is waiting for it, it rests as long as it works,
 * since a thread has no priority of its own to lower.
 */

const { parentPort, workerData } = require('worker_threads');

// How long a build runs before looking up. A chunk takes a few ms to read.
const SLICE_MS = 30;
// A search asked this long after the last look at the transcripts starts a new
// one: the conversation it is after may be the one just had.
const FRESH_MS = 30000;

/**
 * @param {{ on: Function, postMessage: Function }} port
 * @param {object} index a ConversationIndex
 */
function serve(port, index) {
  let syncing = null;
  let syncedAt = 0;
  let urgent = false;

  function pacer() {
    let since = Date.now();
    return async () => {
      const worked = Date.now() - since;
      if (worked < SLICE_MS) return;
      await new Promise((resolve) => { if (urgent) setImmediate(resolve); else setTimeout(resolve, worked); });
      since = Date.now();
    };
  }

  function sync() {
    if (syncing) return syncing;
    const first = index.isNew;
    const say = (p) => port.postMessage({ progress: { building: true, first, done: p.done, total: p.total, percent: p.bytesTotal ? Math.floor((p.bytesDone / p.bytesTotal) * 100) : 100 } });
    syncing = index.sync({ breathe: pacer(), onProgress: say })
      .then(({ changed }) => {
        syncedAt = Date.now();
        port.postMessage({ progress: { building: false, first, changed } });
      }, (err) => {
        // The transcripts could not be listed. What was indexed still answers.
        port.postMessage({ progress: { building: false, first, changed: 0, failed: true } });
        throw err;
      })
      .finally(() => { syncing = null; });
    return syncing;
  }

  /** Whether an answer given now may miss conversations. */
  const behind = () => Boolean(syncing) || (!syncedAt && index.isNew);
  const warnOf = (err) => port.postMessage({ warn: err && err.message ? err.message : String(err) });

  port.on('message', (message) => {
    const { id, op, request } = message || {};
    const answer = (result) => port.postMessage({ id, result });
    const fail = (err) => port.postMessage({ id, error: err && err.message ? err.message : String(err) });
    try {
      if (op === 'open') {
        urgent = true;
        answer({ building: behind() });
        sync().catch(warnOf);
      } else if (op === 'search') {
        urgent = true;
        // Answered from what is indexed so far, then the transcripts are looked at
        answer({ ...index.search(request || {}), building: behind() });
        if (!syncing && Date.now() - syncedAt > FRESH_MS) sync().catch(warnOf);
      } else if (op === 'build') {
        sync().then(() => answer({}), fail);
      } else {
        fail(new Error(`Unknown operation: ${op}`));
      }
    } catch (err) {
      fail(err);
    }
  });
}

if (parentPort && workerData && workerData.conversationIndex) {
  const { ConversationIndex } = require('./conversationIndex');
  serve(parentPort, new ConversationIndex({
    ...workerData.conversationIndex,
    warn: (message) => parentPort.postMessage({ warn: message }),
  }));
}

module.exports = { serve, SLICE_MS };
