/**
 * Local Whisper, in a module worker (bundled to dist/voice-worker.bundle.js).
 *
 * transformers.js on onnxruntime-web's WebGPU build. Nothing here reaches the
 * network: every URL transformers.js builds for huggingface.co is rewritten to
 * `ct-voice://models/...`, which main serves from the files it downloaded and
 * hash-checked (VoiceModelService), and the wasm comes from `ct-voice://ort/`.
 * The URLs are rewritten in `env.fetch` rather than by pointing `remoteHost` at
 * the scheme because transformers.js only probes http(s) URLs for a file's
 * existence: with a custom host every probe answered "absent", and the audio
 * processor silently loaded as null.
 *
 * Messages in:  { type: 'load', model }            model: an entry of LOCAL_VOICE_MODELS
 *               { type: 'transcribe', id, audio, language }
 * Messages out: { type: 'loaded', modelId, ms } | { type: 'load-error', error }
 *               { type: 'result', id, text, ms } | { type: 'error', id, error }
 */

import { pipeline, env } from '@huggingface/transformers';

const HF_HOST = 'https://huggingface.co/';
const nativeFetch = self.fetch.bind(self);

env.allowLocalModels = false;
env.useBrowserCache = false;
env.fetch = (url, options) => {
  const target = String(url);
  return nativeFetch(target.startsWith(HF_HOST) ? `ct-voice://models/${target.slice(HF_HOST.length)}` : target, options);
};
env.backends.onnx.wasm.wasmPaths = 'ct-voice://ort/';

let current = null; // { modelId, asr }
let loading = null; // Promise of the model being loaded

async function load(model) {
  if (current?.modelId === model.id) return current;
  if (loading) await loading.catch(() => {});
  if (current?.modelId === model.id) return current;

  if (current) {
    try { await current.asr.dispose(); } catch { /* GPU memory goes with the worker anyway */ }
    current = null;
  }
  loading = pipeline('automatic-speech-recognition', model.repo, {
    device: 'webgpu',
    dtype: model.dtype,
    revision: model.revision,
  });
  try {
    current = { modelId: model.id, asr: await loading };
    return current;
  } finally {
    loading = null;
  }
}

self.onmessage = async (event) => {
  const msg = event.data || {};

  if (msg.type === 'load') {
    const started = performance.now();
    try {
      await load(msg.model);
      self.postMessage({ type: 'loaded', modelId: msg.model.id, ms: Math.round(performance.now() - started) });
    } catch (err) {
      self.postMessage({ type: 'load-error', error: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === 'transcribe') {
    const started = performance.now();
    try {
      if (!current) throw new Error('No model loaded.');
      const out = await current.asr(msg.audio, {
        task: 'transcribe',
        ...(msg.language ? { language: msg.language } : {}),
        // Takes are capped at 30 s by the recorder, Whisper's own window, but
        // a chunked call costs nothing when there is a single chunk.
        chunk_length_s: 30,
      });
      self.postMessage({ type: 'result', id: msg.id, text: out?.text || '', ms: Math.round(performance.now() - started) });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, error: String(err?.message || err) });
    }
  }
};
