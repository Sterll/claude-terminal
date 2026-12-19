'use strict';

/**
 * Turn a MediaRecorder take (opus in WebM) into what Whisper reads: mono
 * Float32 samples at 16 kHz.
 *
 * Done on the main thread because AudioContext is not available in a worker;
 * decoding and resampling a 30 s take is a few milliseconds, and the
 * transcription itself runs in the worker.
 */

const WHISPER_SAMPLE_RATE = 16000;

/**
 * @param {ArrayBuffer} encoded
 * @param {Object} [deps] - injected by tests
 * @returns {Promise<Float32Array>}
 */
async function decodeToMono16k(encoded, deps = {}) {
  const AudioCtx = deps.AudioContext || window.AudioContext;
  const OfflineCtx = deps.OfflineAudioContext || window.OfflineAudioContext;

  const ctx = new AudioCtx();
  let decoded;
  try {
    // decodeAudioData detaches its argument; keep the caller's buffer usable.
    decoded = await ctx.decodeAudioData(encoded.slice(0));
  } finally {
    try { ctx.close(); } catch { /* already closed */ }
  }

  const frames = Math.max(1, Math.ceil(decoded.duration * WHISPER_SAMPLE_RATE));
  // A one-channel destination downmixes every input channel for us.
  const offline = new OfflineCtx(1, frames, WHISPER_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

module.exports = { decodeToMono16k, WHISPER_SAMPLE_RATE };
