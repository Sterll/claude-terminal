'use strict';

/**
 * Local speech-to-text: Whisper on the GPU, in a worker, with no account and
 * no audio leaving the machine.
 *
 * Owns the worker (dist/voice-worker.bundle.js) and its lifecycle. The worker
 * is created on the first take and terminated after a quiet spell, because a
 * loaded turbo model holds several hundred megabytes of GPU memory that a game
 * started afterwards would rather have. Reloading it costs about 3 s.
 *
 * WebGPU is required, not preferred: the WASM backend took 25 s for 8.8 s of
 * speech in measurement, which is not dictation.
 */

const { getLocalVoiceModel, WHISPER_LANGUAGES } = require('../../../shared/voice-models');
const { decodeToMono16k } = require('./audio');

const WORKER_URL = 'dist/voice-worker.bundle.js';
const IDLE_UNLOAD_MS = 10 * 60 * 1000;
const LOAD_TIMEOUT_MS = 120 * 1000;
const TRANSCRIBE_TIMEOUT_MS = 60 * 1000;

let worker = null;
let loadedModelId = null;
let loadPromise = null;
let idleTimer = null;
let nextId = 1;
const pending = new Map(); // id -> { resolve, timer }
let supportPromise = null;

/**
 * Whether this machine can run the local engine at all.
 * @returns {Promise<{ok: boolean, reason?: 'no-webgpu'|'no-adapter'|'no-f16'}>}
 */
function checkSupport() {
  if (!supportPromise) {
    supportPromise = (async () => {
      if (typeof navigator === 'undefined' || !navigator.gpu) return { ok: false, reason: 'no-webgpu' };
      let adapter = null;
      try {
        adapter = await navigator.gpu.requestAdapter();
      } catch { /* treated as no adapter */ }
      if (!adapter) return { ok: false, reason: 'no-adapter' };
      // Both shipped models use fp16 weights on the GPU.
      if (!adapter.features?.has?.('shader-f16')) return { ok: false, reason: 'no-f16' };
      return { ok: true };
    })();
  }
  return supportPromise;
}

function armIdleUnload() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(unload, IDLE_UNLOAD_MS);
}

/** Drop the worker and the GPU memory it holds. The next take reloads. */
function unload() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (worker) worker.terminate();
  worker = null;
  loadedModelId = null;
  loadPromise = null;
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: 'The local voice engine was stopped.' });
  }
  pending.clear();
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(WORKER_URL, { type: 'module' });
  worker.onmessage = (event) => {
    const msg = event.data || {};
    if (msg.type === 'result' || msg.type === 'error') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg.type === 'result' ? { ok: true, text: msg.text, ms: msg.ms } : { ok: false, error: msg.error });
    }
  };
  worker.onerror = (event) => {
    console.error('[Voice] local engine worker failed:', event.message);
    unload();
  };
  return worker;
}

function loadModel(model) {
  if (loadedModelId === model.id) return Promise.resolve({ ok: true });
  if (loadPromise) return loadPromise;
  const w = ensureWorker();
  loadPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      w.removeEventListener('message', onMessage);
      resolve({ ok: false, error: 'The local voice model took too long to load.' });
    }, LOAD_TIMEOUT_MS);
    function onMessage(event) {
      const msg = event.data || {};
      if (msg.type !== 'loaded' && msg.type !== 'load-error') return;
      clearTimeout(timer);
      w.removeEventListener('message', onMessage);
      if (msg.type === 'loaded') {
        loadedModelId = model.id;
        resolve({ ok: true, ms: msg.ms });
      } else {
        resolve({ ok: false, error: msg.error });
      }
    }
    w.addEventListener('message', onMessage);
    w.postMessage({ type: 'load', model });
  }).finally(() => { loadPromise = null; });
  return loadPromise;
}

/**
 * Load a model ahead of the first take, so pressing the key right after
 * opening the app does not wait three seconds.
 */
async function warmUp(modelId) {
  const model = getLocalVoiceModel(modelId);
  if (!model || !(await checkSupport()).ok) return { ok: false };
  const res = await loadModel(model);
  if (res.ok) armIdleUnload();
  return res;
}

/**
 * @param {ArrayBuffer} encoded - the MediaRecorder take
 * @param {Object} opts
 * @param {string} opts.modelId
 * @param {string|null} opts.language - ISO code, null to detect
 * @returns {Promise<{ok: boolean, text?: string, error?: string, unsupported?: string}>}
 */
async function transcribe(encoded, { modelId, language }) {
  const model = getLocalVoiceModel(modelId);
  if (!model) return { ok: false, error: `Unknown voice model "${modelId}".` };
  const support = await checkSupport();
  if (!support.ok) return { ok: false, unsupported: support.reason, error: 'This machine cannot run the local voice engine.' };

  let audio;
  try {
    audio = await decodeToMono16k(encoded);
  } catch (err) {
    return { ok: false, error: `Could not decode the recording: ${err.message}` };
  }

  const loaded = await loadModel(model);
  if (!loaded.ok) {
    unload();
    return loaded;
  }

  const id = nextId++;
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'The local voice engine took too long to answer.' });
    }, TRANSCRIBE_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    worker.postMessage(
      { type: 'transcribe', id, audio, language: language ? WHISPER_LANGUAGES[language] || null : null },
      [audio.buffer]
    );
  });
  armIdleUnload();
  return result;
}

module.exports = { checkSupport, transcribe, warmUp, unload, _resetForTests: () => { unload(); supportPromise = null; } };
