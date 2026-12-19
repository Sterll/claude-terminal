'use strict';

/**
 * Microphone capture for voice control.
 *
 * Records with MediaRecorder (opus in a WebM container, which Groq accepts as
 * is) rather than pulling raw samples through an AudioWorklet: a worklet has to
 * be loaded from a URL, and the app's `script-src 'self'` CSP blocks the blob
 * URL that would take. This path also skips resampling and sends roughly a
 * tenth of the bytes over IPC.
 *
 * Stopping is automatic. Electron's globalShortcut only reports the key press,
 * never the release, so hold-to-talk is impossible from a fullscreen game;
 * recording is toggled on and closed by a silence detector instead. An
 * AnalyserNode on the same stream watches the level - no worklet needed there
 * either.
 */

const DEFAULT_OPTIONS = {
  // Below this RMS the frame counts as silence. Deliberately low: a gaming
  // headset picks up fans and game audio bleed, and cutting someone off
  // mid-sentence is far worse than a little trailing silence.
  silenceThreshold: 0.012,
  // A level this high counts as someone speaking, not as room noise. Until
  // it is reached, silence never ends the take: people look for their words
  // first, and a quiet or badly chosen mic must not read as "said nothing"
  // a second after the click.
  speechThreshold: 0.02,
  // How long to wait for the first word before giving up.
  waitForSpeechMs: 8000,
  // How long the level must stay down, once someone spoke, before we stop.
  silenceHangoverMs: 1200,
  // Never wait forever if the mic is picking up constant noise.
  maxDurationMs: 30000,
  // Ignore silence during the first moments after speech started.
  leadInMs: 700,
};

function audioConstraints(deviceId) {
  return {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...(deviceId && deviceId !== 'default' ? { deviceId: { exact: deviceId } } : {}),
  };
}

/**
 * Open the microphone. A chosen mic that is gone (a headset unplugged) falls
 * back to the system default rather than failing every take until the user
 * finds the setting; `fellBack` says so.
 *
 * @returns {Promise<{stream: MediaStream, fellBack: boolean}>}
 */
async function openMicrophone(deviceId) {
  try {
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(deviceId) }), fellBack: false };
  } catch (err) {
    const chosenIsGone = deviceId && deviceId !== 'default'
      && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError');
    if (!chosenIsGone) throw err;
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(null) }), fellBack: true };
  }
}

/**
 * The microphones this machine has, for the picker in Settings → Voice.
 * Labels are empty until the page was once allowed to use the mic, so the
 * caller opens it first when it wants names.
 *
 * @returns {Promise<Array<{deviceId: string, label: string}>>}
 */
async function listMicrophones() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .map((d) => ({ deviceId: d.deviceId, label: d.label || '' }));
}

/**
 * A live level meter on one mic, with nothing recorded: what the settings'
 * test uses to show which microphone actually hears the user.
 *
 * @param {string|null} deviceId
 * @param {(rms: number) => void} onLevel
 * @returns {Promise<{stop: () => void, fellBack: boolean}>}
 */
async function openLevelMeter(deviceId, onLevel) {
  const { stream, fellBack } = await openMicrophone(deviceId);
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
    onLevel(Math.sqrt(sum / buffer.length));
  }, 80);
  let stopped = false;
  return {
    fellBack,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try { ctx.close(); } catch (_) { /* already closed */ }
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch (_) { /* already stopped */ }
      }
    },
  };
}

class VoiceCaptureService {
  constructor(opts = {}) {
    this._opts = { ...DEFAULT_OPTIONS, ...opts };
    this._stream = null;
    this._recorder = null;
    this._audioContext = null;
    this._analyser = null;
    this._chunks = [];
    this._levelTimer = null;
    this._startedAt = 0;
    this._lastLoudAt = 0;
    this._heardSpeech = false;
    this._fellBack = false;
    this._state = 'idle';
    this._listeners = { state: [], level: [] };
    this._settle = null;
  }

  get state() {
    return this._state;
  }

  get isRecording() {
    return this._state === 'recording';
  }

  /** @param {'state'|'level'} event */
  on(event, fn) {
    if (this._listeners[event]) this._listeners[event].push(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const list = this._listeners[event];
    if (!list) return;
    const i = list.indexOf(fn);
    if (i !== -1) list.splice(i, 1);
  }

  _emit(event, payload) {
    for (const fn of this._listeners[event] || []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[Voice] ${event} listener failed:`, err);
      }
    }
  }

  _setState(state) {
    if (this._state === state) return;
    this._state = state;
    this._emit('state', state);
  }

  /** Whether this environment can record at all. */
  static isSupported() {
    return typeof navigator !== 'undefined'
      && !!navigator.mediaDevices?.getUserMedia
      && typeof MediaRecorder !== 'undefined';
  }

  /** Pick a container MediaRecorder supports and Groq accepts. */
  static pickMimeType() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
    ];
    for (const type of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(type)) {
        return type;
      }
    }
    return '';
  }

  /**
   * Start recording. Resolves with the captured audio once silence, the max
   * duration, or an explicit stop() ends it.
   *
   * @param {Object} [opts] { deviceId? }
   * @returns {Promise<{ok: boolean, audio?: ArrayBuffer, mimeType?: string, durationMs?: number, fellBack?: boolean, error?: string, cancelled?: boolean}>}
   */
  async start(opts = {}) {
    if (this._state !== 'idle') {
      return { ok: false, error: 'Already recording.' };
    }
    if (!VoiceCaptureService.isSupported()) {
      return { ok: false, error: 'Microphone capture is not available in this environment.' };
    }

    this._setState('starting');

    try {
      const opened = await openMicrophone(opts.deviceId);
      this._stream = opened.stream;
      this._fellBack = opened.fellBack;
    } catch (err) {
      this._setState('idle');
      return { ok: false, error: this._describeMicFailure(err) };
    }

    try {
      const mimeType = VoiceCaptureService.pickMimeType();
      this._recorder = new MediaRecorder(this._stream, mimeType ? { mimeType } : undefined);
      this._chunks = [];

      this._recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this._chunks.push(e.data);
      };

      const finished = new Promise((resolve) => { this._settle = resolve; });

      this._recorder.onstop = async () => {
        const durationMs = Date.now() - this._startedAt;
        const blob = new Blob(this._chunks, { type: this._recorder?.mimeType || 'audio/webm' });
        this._teardown();

        if (!blob.size) {
          this._setState('idle');
          this._settle?.({ ok: false, error: 'Nothing was recorded.' });
          return;
        }

        this._setState('idle');
        this._settle?.({
          ok: true,
          audio: await blob.arrayBuffer(),
          mimeType: blob.type,
          durationMs,
          fellBack: this._fellBack,
        });
      };

      this._recorder.onerror = (e) => {
        this._teardown();
        this._setState('idle');
        this._settle?.({ ok: false, error: `Recorder failed: ${e.error?.message || 'unknown error'}` });
      };

      this._startedAt = Date.now();
      this._lastLoudAt = this._startedAt;
      this._heardSpeech = false;
      this._recorder.start(250);
      this._startSilenceWatch();
      this._setState('recording');

      return finished;
    } catch (err) {
      this._teardown();
      this._setState('idle');
      return { ok: false, error: `Could not start recording: ${err.message}` };
    }
  }

  /** Stop and keep the audio. */
  stop() {
    if (this._recorder && this._recorder.state !== 'inactive') {
      this._recorder.stop();
    }
  }

  /** Stop and throw the audio away — Escape while speaking. */
  cancel() {
    if (this._state === 'idle') return;
    const settle = this._settle;
    if (this._recorder && this._recorder.state !== 'inactive') {
      this._recorder.onstop = null;
      this._recorder.stop();
    }
    this._teardown();
    this._setState('idle');
    settle?.({ ok: false, cancelled: true });
  }

  /** Toggle, since a global hotkey can only report a press. */
  async toggle(opts = {}) {
    if (this._state === 'recording') {
      this.stop();
      return null;
    }
    return this.start(opts);
  }

  // ── Silence detection ──────────────────────────────────────────────────────

  _startSilenceWatch() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this._audioContext = new AudioCtx();
      const source = this._audioContext.createMediaStreamSource(this._stream);
      this._analyser = this._audioContext.createAnalyser();
      this._analyser.fftSize = 1024;
      source.connect(this._analyser);
    } catch (err) {
      // Without a level meter the recording still works; it just needs an
      // explicit stop or the max-duration cutoff.
      console.warn('[Voice] level analysis unavailable:', err.message);
      return;
    }

    const buffer = new Float32Array(this._analyser.fftSize);

    this._levelTimer = setInterval(() => {
      if (!this._analyser || this._state !== 'recording') return;

      this._analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
      const rms = Math.sqrt(sum / buffer.length);

      this._emit('level', rms);

      const now = Date.now();
      const elapsed = now - this._startedAt;

      if (rms >= this._opts.silenceThreshold) this._lastLoudAt = now;
      if (rms >= this._opts.speechThreshold) this._heardSpeech = true;

      if (elapsed >= this._opts.maxDurationMs) {
        this.stop();
        return;
      }
      // Nobody spoke yet: wait for the first word, not for a silence.
      if (!this._heardSpeech) {
        if (elapsed >= this._opts.waitForSpeechMs) this.stop();
        return;
      }
      // Give the speaker a moment to get going before silence can end it.
      if (elapsed < this._opts.leadInMs) return;
      if (now - this._lastLoudAt >= this._opts.silenceHangoverMs) this.stop();
    }, 100);
  }

  // ── Cleanup ────────────────────────────────────────────────────────────────

  _teardown() {
    if (this._levelTimer) {
      clearInterval(this._levelTimer);
      this._levelTimer = null;
    }
    if (this._audioContext) {
      try { this._audioContext.close(); } catch (_) { /* already closed */ }
      this._audioContext = null;
    }
    this._analyser = null;
    if (this._stream) {
      // Releases the OS mic indicator; leaving this out keeps the mic "in use".
      for (const track of this._stream.getTracks()) {
        try { track.stop(); } catch (_) { /* already stopped */ }
      }
      this._stream = null;
    }
    this._recorder = null;
    this._chunks = [];
  }

  _describeMicFailure(err) {
    switch (err?.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return 'Microphone access denied. Allow it in Windows privacy settings, then retry.';
      case 'NotFoundError':
        return 'No microphone found.';
      case 'NotReadableError':
        return 'The microphone is already in use by another application.';
      case 'OverconstrainedError':
        return 'The selected microphone is unavailable. Pick another in Settings > Voice.';
      default:
        return `Could not open the microphone: ${err?.message || 'unknown error'}`;
    }
  }
}

module.exports = { VoiceCaptureService, DEFAULT_OPTIONS, listMicrophones, openLevelMeter };
