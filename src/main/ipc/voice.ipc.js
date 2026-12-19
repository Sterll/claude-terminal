'use strict';

/**
 * Voice IPC — microphone transcription, Groq credentials, and the local
 * engine's model files.
 *
 * The renderer owns audio capture (getUserMedia lives there) and sends the
 * recording over for Groq, or transcribes it itself with a local model.
 * Everything touching the key or the network stays in main: the key is read
 * from the OS credential store here and never crosses back to the renderer,
 * which only ever sees a masked form, and local models are downloaded and
 * verified here, then served to the renderer over `ct-voice://`.
 */

const fs = require('fs');
const { ipcMain, protocol, net } = require('electron');
const { pathToFileURL } = require('url');
const { VOICE_SCHEME } = require('../../shared/voice-models');

// Required on first use, not at load: main.js loads this file before the
// single-instance lock to register the scheme, and VoiceService pulls keytar,
// a native module a second instance about to quit has no use for.
let _voiceService = null;
let _voiceModels = null;
const voiceService = () => (_voiceService ??= require('../services/VoiceService'));
const voiceModels = () => (_voiceModels ??= require('../services/VoiceModelService'));

/**
 * Register `ct-voice` as privileged. Must run before `app.whenReady()`.
 *
 * The local speech engine runs in a renderer worker, and its model files and
 * onnxruntime wasm are served from here rather than fetched from the network
 * (see VoiceModelService). `supportFetchAPI` and `corsEnabled` are what let a
 * worker `fetch()` the scheme; `stream` lets a 370 MB graph go out without
 * being buffered whole.
 */
function registerVoiceScheme() {
  protocol.registerSchemesAsPrivileged([
    { scheme: VOICE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  ]);
}

/**
 * Serve `ct-voice://`. Must run after `app.whenReady()`.
 *
 * transformers.js probes each file with a `Range: bytes=0-0` request before
 * loading it, and treats anything but a 2xx as "absent" (which is how a
 * missing answer silently became a null audio processor in the prototype).
 * The probe gets a one-byte 206 with the real size, the actual read the file.
 */
function registerVoiceProtocol() {
  protocol.handle(VOICE_SCHEME, async (request) => {
    const file = voiceModels().resolveVoiceUrl(request.url);
    if (!file) return new Response('Not found', { status: 404 });
    let size;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      return new Response('Not found', { status: 404 });
    }
    if (request.headers.get('range') === 'bytes=0-0') {
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { 'content-range': `bytes 0-0/${size}`, 'content-length': '1' },
      });
    }
    return net.fetch(pathToFileURL(file).toString());
  });
}

function registerVoiceHandlers() {
  /**
   * 'voice:transcribe'
   * @param {ArrayBuffer} audioBuffer - webm/opus from MediaRecorder, or raw PCM16
   * @param {Object} opts { format?, durationMs?, model?, language? }
   */
  ipcMain.handle('voice:transcribe', async (_event, audioBuffer, opts = {}) => {
    try {
      const audio = Buffer.from(audioBuffer || new ArrayBuffer(0));
      return await voiceService().transcribe(audio, {
        format: opts.format || 'webm',
        durationMs: opts.durationMs,
        model: opts.model,
        language: opts.language || null,
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 'voice:has-key' — whether a key is stored, never the key itself. */
  ipcMain.handle('voice:has-key', async () => {
    try {
      const key = await voiceService().getApiKey();
      return { ok: true, hasKey: !!key, masked: voiceService().maskKey(key) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 'voice:set-key' — store a key in the OS credential store. */
  ipcMain.handle('voice:set-key', async (_event, key) => {
    try {
      await voiceService().setApiKey(key);
      return { ok: true, masked: voiceService().maskKey(key) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 'voice:clear-key' */
  ipcMain.handle('voice:clear-key', async () => {
    try {
      await voiceService().clearApiKey();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /**
   * 'voice:test-key'
   * Validates a key before the user relies on it mid-game. Falls back to the
   * stored key when called with nothing, so the settings panel can re-check.
   */
  ipcMain.handle('voice:test-key', async (_event, key) => {
    try {
      const candidate = key || await voiceService().getApiKey();
      if (!candidate) return { ok: false, error: 'No API key to test.' };
      return await voiceService().testApiKey(candidate);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 'voice:models' — model list for the settings picker. */
  ipcMain.handle('voice:models', async () => ({
    ok: true,
    models: Object.entries(voiceService().MODELS).map(([id, meta]) => ({
      id,
      label: meta.label,
      multilingual: meta.multilingual,
    })),
    defaultModel: voiceService().DEFAULT_MODEL,
    sampleRate: voiceService().SAMPLE_RATE,
  }));

  // ── Local engine: model files ────────────────────────────────────────────

  /** 'voice:local-status' — which local models are on disk or downloading. */
  ipcMain.handle('voice:local-status', async () => {
    try {
      return { ok: true, models: voiceModels().status() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /**
   * 'voice:local-download' — resolves once the model is verified on disk.
   * Progress goes to the window that asked, as 'voice:local-progress'.
   */
  ipcMain.handle('voice:local-download', async (event, id) => {
    const sender = event.sender;
    return voiceModels().download(String(id || ''), {
      onProgress: (p) => {
        if (!sender.isDestroyed()) sender.send('voice:local-progress', p);
      },
    });
  });

  /** 'voice:local-cancel' */
  ipcMain.handle('voice:local-cancel', async (_event, id) => ({ ok: voiceModels().cancel(String(id || '')) }));

  /** 'voice:local-remove' */
  ipcMain.handle('voice:local-remove', async (_event, id) => {
    try {
      return voiceModels().remove(String(id || ''));
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { registerVoiceHandlers, registerVoiceScheme, registerVoiceProtocol };
