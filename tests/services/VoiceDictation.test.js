/**
 * Voice dictation: one take, from the key press to the words in a tab.
 *
 * Every dependency is a fake, so what is checked is the contract between
 * them: setup is verified before the microphone opens, a take is delivered
 * to the tab it was aimed at (not the one active when it ends), silence and
 * hallucinations never reach a composer, and words are never lost.
 */

const { createVoiceDictation, SPEECH_PEAK_RMS } = require('../../src/renderer/services/voice/VoiceDictation');

function makeCapture() {
  const levelListeners = new Set();
  let resolveTake = null;
  const capture = {
    start: jest.fn(() => new Promise((resolve) => { resolveTake = resolve; })),
    stop: jest.fn(),
    cancel: jest.fn(() => resolveTake?.({ ok: false, cancelled: true })),
    on: jest.fn((event, fn) => {
      if (event === 'level') levelListeners.add(fn);
      return () => levelListeners.delete(fn);
    }),
    // Test helpers
    speak(rms) { for (const fn of levelListeners) fn(rms); },
    finish(take = { ok: true, audio: new ArrayBuffer(8), durationMs: 2000, mimeType: 'audio/webm' }) { resolveTake(take); },
  };
  return capture;
}

function setup(overrides = {}) {
  const chatInsert = jest.fn(() => true);
  const terminalPaste = jest.fn();
  const terminals = new Map([
    [1, { mode: 'chat', name: 'Chat A', chatView: { insertDictation: chatInsert } }],
    [2, { mode: 'terminal', name: 'Shell', terminal: { paste: terminalPaste } }],
    [3, { mode: 'terminal', type: 'fivem', name: 'FiveM', terminal: { paste: jest.fn() } }],
  ]);
  const capture = makeCapture();
  const localEngine = {
    checkSupport: jest.fn(async () => ({ ok: true })),
    transcribe: jest.fn(async () => ({ ok: true, text: ' Bonjour Claude.' })),
    warmUp: jest.fn(async () => ({ ok: true })),
  };
  const api = {
    voice: {
      hasKey: jest.fn(async () => ({ ok: true, hasKey: true })),
      localStatus: jest.fn(async () => ({ ok: true, models: [{ id: 'turbo', installed: true }] })),
      transcribe: jest.fn(async () => ({ ok: true, text: 'Depuis Groq.' })),
    },
  };
  const deps = {
    capture,
    localEngine,
    api,
    getSettings: () => ({ voiceEngine: 'local', voiceLocalModel: 'turbo', voiceLanguage: 'app' }),
    getAppLanguage: () => 'fr',
    getActiveTerminalId: () => 1,
    getTerminalData: (id) => terminals.get(id) || null,
    toast: jest.fn(),
    openVoiceSettings: jest.fn(),
    writeClipboard: jest.fn(async () => {}),
    t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
    ...overrides,
  };
  const dictation = createVoiceDictation(deps);
  return { dictation, deps, capture, localEngine, api, terminals, chatInsert, terminalPaste };
}

/** Let the awaited readiness checks settle so the take is recording. */
const flush = () => new Promise((r) => setTimeout(r, 0));

async function recordAndFinish(ctx, { id = null, rms = 0.1, take } = {}) {
  const done = ctx.dictation.toggle(id);
  await flush();
  expect(ctx.dictation.getState().phase).toBe('recording');
  ctx.capture.speak(rms);
  ctx.capture.finish(take);
  await done;
}

test('a take from the active chat tab lands in its composer, cleaned, unsent', async () => {
  const ctx = setup();
  await recordAndFinish(ctx);
  expect(ctx.localEngine.transcribe).toHaveBeenCalledWith(expect.any(ArrayBuffer), { modelId: 'turbo', language: 'fr' });
  expect(ctx.chatInsert).toHaveBeenCalledWith('Bonjour Claude.');
  expect(ctx.dictation.getState()).toEqual({ phase: 'idle', targetId: null, level: 0 });
});

test('the local model is loaded while the user is still talking', async () => {
  const ctx = setup();
  const done = ctx.dictation.toggle();
  await flush();
  expect(ctx.localEngine.warmUp).toHaveBeenCalledWith('turbo');
  ctx.capture.speak(0.1);
  ctx.capture.finish();
  await done;
});

test('a terminal tab gets the words through xterm paste', async () => {
  const ctx = setup({ getActiveTerminalId: () => 2 });
  await recordAndFinish(ctx);
  expect(ctx.terminalPaste).toHaveBeenCalledWith('Bonjour Claude.');
});

test('the take goes to the tab it was aimed at, even if another became active', async () => {
  let active = 1;
  const ctx = setup({ getActiveTerminalId: () => active });
  const done = ctx.dictation.toggle();
  await flush();
  active = 2;
  ctx.capture.speak(0.1);
  ctx.capture.finish();
  await done;
  expect(ctx.chatInsert).toHaveBeenCalled();
  expect(ctx.terminalPaste).not.toHaveBeenCalled();
});

test('the Groq engine sends the webm take with the model and language', async () => {
  const ctx = setup({ getSettings: () => ({ voiceEngine: 'groq', voiceGroqModel: 'whisper-large-v3', voiceLanguage: 'en' }) });
  await recordAndFinish(ctx);
  expect(ctx.api.voice.transcribe).toHaveBeenCalledWith(expect.any(ArrayBuffer), {
    format: 'webm', durationMs: 2000, model: 'whisper-large-v3', language: 'en',
  });
  expect(ctx.chatInsert).toHaveBeenCalledWith('Depuis Groq.');
});

describe('setup is checked before the microphone opens', () => {
  test('no Groq key', async () => {
    const ctx = setup({ getSettings: () => ({ voiceEngine: 'groq' }) });
    ctx.api.voice.hasKey.mockResolvedValue({ ok: true, hasKey: false });
    await ctx.dictation.toggle();
    expect(ctx.capture.start).not.toHaveBeenCalled();
    expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.needsGroqKey', action: 'voice.openSettings' }));
    ctx.deps.toast.mock.calls[0][0].onAction();
    expect(ctx.deps.openVoiceSettings).toHaveBeenCalled();
  });

  test('local model not downloaded', async () => {
    const ctx = setup();
    ctx.api.voice.localStatus.mockResolvedValue({ ok: true, models: [{ id: 'turbo', installed: false }] });
    await ctx.dictation.toggle();
    expect(ctx.capture.start).not.toHaveBeenCalled();
    expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.needsLocalModel' }));
  });

  test('no usable GPU', async () => {
    const ctx = setup();
    ctx.localEngine.checkSupport.mockResolvedValue({ ok: false, reason: 'no-webgpu' });
    await ctx.dictation.toggle();
    expect(ctx.capture.start).not.toHaveBeenCalled();
    expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.localUnsupported' }));
  });

  test('a project console is not a dictation target', async () => {
    const ctx = setup({ getActiveTerminalId: () => 3 });
    await ctx.dictation.toggle();
    expect(ctx.capture.start).not.toHaveBeenCalled();
    expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.unsupportedTab' }));
  });

  test('no tab at all', async () => {
    const ctx = setup({ getActiveTerminalId: () => null });
    await ctx.dictation.toggle();
    expect(ctx.capture.start).not.toHaveBeenCalled();
    expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.noTab' }));
  });
});

test('a silent take is never transcribed, and points at the microphone setting', async () => {
  const ctx = setup();
  await recordAndFinish(ctx, { rms: SPEECH_PEAK_RMS / 2 });
  expect(ctx.localEngine.transcribe).not.toHaveBeenCalled();
  expect(ctx.chatInsert).not.toHaveBeenCalled();
  expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.nothingHeardMic', action: 'voice.openSettings' }));
});

test('the take opens the microphone chosen in the settings', async () => {
  const ctx = setup({ getSettings: () => ({ voiceEngine: 'local', voiceLocalModel: 'turbo', voiceInputDevice: 'headset-1' }) });
  await recordAndFinish(ctx);
  expect(ctx.capture.start).toHaveBeenCalledWith({ deviceId: 'headset-1' });
});

test('a chosen microphone that is gone is said, and the take still goes through', async () => {
  const ctx = setup();
  await recordAndFinish(ctx, { take: { ok: true, audio: new ArrayBuffer(8), durationMs: 2000, fellBack: true } });
  expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.micFellBack' }));
  expect(ctx.chatInsert).toHaveBeenCalledWith('Bonjour Claude.');
});

test('a hallucinated credit line never reaches the composer', async () => {
  const ctx = setup();
  ctx.localEngine.transcribe.mockResolvedValue({ ok: true, text: " Sous-titres réalisés par la communauté d'Amara.org" });
  await recordAndFinish(ctx);
  expect(ctx.chatInsert).not.toHaveBeenCalled();
});

test('pressing the key again ends the take instead of starting another', async () => {
  const ctx = setup();
  const done = ctx.dictation.toggle();
  await flush();
  await ctx.dictation.toggle();
  expect(ctx.capture.stop).toHaveBeenCalled();
  expect(ctx.capture.start).toHaveBeenCalledTimes(1);
  ctx.capture.speak(0.1);
  ctx.capture.finish();
  await done;
});

test('cancel drops the take silently', async () => {
  const ctx = setup();
  const done = ctx.dictation.toggle();
  await flush();
  ctx.dictation.cancel();
  await done;
  expect(ctx.localEngine.transcribe).not.toHaveBeenCalled();
  expect(ctx.deps.toast).not.toHaveBeenCalled();
  expect(ctx.dictation.getState().phase).toBe('idle');
});

test('a tab closed while the user spoke: the words go to the clipboard', async () => {
  const ctx = setup();
  const done = ctx.dictation.toggle();
  await flush();
  ctx.terminals.delete(1);
  ctx.capture.speak(0.1);
  ctx.capture.finish();
  await done;
  expect(ctx.deps.writeClipboard).toHaveBeenCalledWith('Bonjour Claude.');
  expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'voice.copiedInstead' }));
});

test('a transcription error is said, and the state returns to idle', async () => {
  const ctx = setup();
  ctx.localEngine.transcribe.mockResolvedValue({ ok: false, error: 'GPU lost' });
  await recordAndFinish(ctx);
  expect(ctx.deps.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'GPU lost', type: 'error' }));
  expect(ctx.dictation.getState().phase).toBe('idle');
});

test('subscribers see the phases in order, with the target tab', async () => {
  const ctx = setup();
  const phases = [];
  ctx.dictation.subscribe((s) => {
    if (phases[phases.length - 1] !== s.phase) phases.push(s.phase);
  });
  await recordAndFinish(ctx, { id: 1 });
  expect(phases).toEqual(['checking', 'recording', 'transcribing', 'idle']);
});
