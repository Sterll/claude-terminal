'use strict';

/**
 * Voice dictation: speak, and the words land where you would have typed them.
 *
 * One take at a time for the whole window, since there is one microphone.
 * A take is aimed at a tab when it starts (the chat's mic button aims at its
 * own tab, the push-to-talk key at the active one) and delivered there even if
 * the user switched tabs while speaking. Delivery is insertion, never sending:
 * a misheard word should be fixed before it becomes a prompt.
 *
 *   chat tab      -> the composer, at the caret if it has focus, else at the end
 *   terminal tab  -> xterm's paste path, so the `claude` CLI gets one bracketed
 *                    paste instead of a stream of keystrokes
 *
 * If the tab is gone by the time the text is ready, the text goes to the
 * clipboard rather than nowhere.
 *
 * Two engines: 'local' (Whisper on this machine's GPU, LocalWhisperEngine) and
 * 'groq' (the user's own Groq key, VoiceService in main). Whether the chosen
 * one is usable is checked before the microphone opens, so nobody talks for
 * twenty seconds into a setup error.
 */

const { cleanTranscript } = require('./transcript');
const { resolveVoiceLanguage, DEFAULT_LOCAL_VOICE_MODEL } = require('../../../shared/voice-models');

/**
 * Below this peak RMS the whole take was silence. Above the recorder's own
 * silence threshold (0.012) so a fan or a game in the background does not
 * count as speech, and Whisper never gets a chance to "hear" subtitles in it.
 */
const SPEECH_PEAK_RMS = 0.02;

/**
 * @param {Object} deps
 * @param {Object} deps.capture - a VoiceCaptureService
 * @param {Object} deps.localEngine - LocalWhisperEngine
 * @param {Object} deps.api - window.electron_api
 * @param {() => Object} deps.getSettings
 * @param {() => string} deps.getAppLanguage
 * @param {() => (string|number|null)} deps.getActiveTerminalId
 * @param {(id: string|number) => Object|null} deps.getTerminalData
 * @param {(opts: Object) => void} deps.toast - Toast.showToast
 * @param {() => void} deps.openVoiceSettings
 * @param {(text: string) => Promise<void>} deps.writeClipboard
 * @param {(key: string, params?: Object) => string} deps.t
 */
function createVoiceDictation(deps) {
  const { capture, localEngine, api, getSettings, getAppLanguage, getActiveTerminalId, getTerminalData, toast, openVoiceSettings, writeClipboard, t } = deps;

  let state = { phase: 'idle', targetId: null, level: 0 };
  const listeners = new Set();

  function setState(patch) {
    state = { ...state, ...patch };
    for (const fn of listeners) {
      try {
        fn(state);
      } catch (err) {
        console.error('[Voice] listener failed:', err);
      }
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function engineOf(settings) {
    return settings.voiceEngine === 'groq' ? 'groq' : 'local';
  }

  /** What a tab can take, or why it cannot. */
  function describeTarget(id) {
    if (id === null || id === undefined) return { ok: false, reason: 'no-tab' };
    const td = getTerminalData(id);
    if (!td) return { ok: false, reason: 'no-tab' };
    if (td.mode === 'chat' && typeof td.chatView?.insertDictation === 'function') {
      return { ok: true, kind: 'chat', label: td.name || '' };
    }
    // `type` marks a project-type console (FiveM, WebApp...), which reads
    // commands, not prose.
    if (td.mode !== 'chat' && !td.type && typeof td.terminal?.paste === 'function') {
      return { ok: true, kind: 'terminal', label: td.name || '' };
    }
    return { ok: false, reason: 'unsupported-tab' };
  }

  function setupToast(message) {
    toast({
      message,
      type: 'warning',
      action: t('voice.openSettings'),
      onAction: () => openVoiceSettings(),
    });
  }

  /** Whether the chosen engine can run, checked before the mic opens. */
  async function checkReady(settings) {
    if (engineOf(settings) === 'groq') {
      const res = await api.voice.hasKey().catch(() => null);
      return res?.hasKey ? { ok: true } : { ok: false, message: t('voice.needsGroqKey') };
    }
    const support = await localEngine.checkSupport();
    if (!support.ok) return { ok: false, message: t('voice.localUnsupported') };
    const modelId = settings.voiceLocalModel || DEFAULT_LOCAL_VOICE_MODEL;
    const status = await api.voice.localStatus().catch(() => null);
    const row = status?.models?.find((m) => m.id === modelId);
    return row?.installed ? { ok: true, modelId } : { ok: false, message: t('voice.needsLocalModel') };
  }

  async function transcribeTake(take, settings) {
    const language = resolveVoiceLanguage(settings.voiceLanguage, getAppLanguage());
    if (engineOf(settings) === 'groq') {
      return api.voice.transcribe(take.audio, {
        format: 'webm',
        durationMs: take.durationMs,
        model: settings.voiceGroqModel || undefined,
        language,
      });
    }
    return localEngine.transcribe(take.audio, {
      modelId: settings.voiceLocalModel || DEFAULT_LOCAL_VOICE_MODEL,
      language,
    });
  }

  async function deliver(targetId, text) {
    const target = describeTarget(targetId);
    const td = target.ok ? getTerminalData(targetId) : null;
    try {
      if (target.kind === 'chat' && td.chatView.insertDictation(text)) return true;
      if (target.kind === 'terminal') {
        td.terminal.paste(text);
        return true;
      }
    } catch (err) {
      console.error('[Voice] delivery failed:', err);
    }
    // The tab closed or changed mode while the user spoke: keep the words.
    try {
      await writeClipboard(text);
      toast({ message: t('voice.copiedInstead'), type: 'info' });
    } catch {
      toast({ message: t('voice.lost', { text }), type: 'warning', duration: 0 });
    }
    return false;
  }

  /**
   * Start a take aimed at `terminalId` (the active tab when omitted), or end
   * the one running. The push-to-talk key can only report presses, so the
   * same gesture starts and stops; silence ends a take on its own too.
   *
   * @param {string|number|null} [terminalId]
   */
  async function toggle(terminalId = null) {
    if (state.phase === 'recording') {
      capture.stop();
      return;
    }
    if (state.phase !== 'idle') return;

    const targetId = terminalId ?? getActiveTerminalId();
    const target = describeTarget(targetId);
    if (!target.ok) {
      toast({ message: t(target.reason === 'no-tab' ? 'voice.noTab' : 'voice.unsupportedTab'), type: 'info' });
      return;
    }

    setState({ phase: 'checking', targetId });
    const settings = getSettings();
    const ready = await checkReady(settings);
    if (!ready.ok) {
      setState({ phase: 'idle', targetId: null, level: 0 });
      setupToast(ready.message);
      return;
    }
    // Load the local model while the user talks: the first take after a
    // launch would otherwise wait about three seconds after they stop.
    if (ready.modelId) localEngine.warmUp(ready.modelId);

    let peak = 0;
    const offLevel = capture.on('level', (rms) => {
      if (rms > peak) peak = rms;
      setState({ level: rms });
    });
    setState({ phase: 'recording', level: 0 });
    let take;
    try {
      take = await capture.start({ deviceId: settings.voiceInputDevice || null });
    } finally {
      offLevel();
    }

    if (!take?.ok) {
      setState({ phase: 'idle', targetId: null, level: 0 });
      if (!take?.cancelled) toast({ message: take?.error || t('voice.failed'), type: 'error' });
      return;
    }
    if (take.fellBack) toast({ message: t('voice.micFellBack'), type: 'info' });
    if (peak < SPEECH_PEAK_RMS) {
      setState({ phase: 'idle', targetId: null, level: 0 });
      // Silence from start to end is most often the wrong microphone.
      setupToast(t('voice.nothingHeardMic'));
      return;
    }

    setState({ phase: 'transcribing', level: 0 });
    let res;
    try {
      res = await transcribeTake(take, settings);
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    setState({ phase: 'idle', targetId: null, level: 0 });

    if (!res?.ok) {
      if (res?.tooShort) {
        toast({ message: t('voice.nothingHeard'), type: 'info' });
      } else if (res?.needsKey) {
        setupToast(t('voice.needsGroqKey'));
      } else {
        toast({ message: res?.error || t('voice.failed'), type: 'error' });
      }
      return;
    }

    const text = cleanTranscript(res.text);
    if (!text) {
      toast({ message: t('voice.nothingHeard'), type: 'info' });
      return;
    }
    await deliver(targetId, text);
  }

  /** Escape while speaking: drop the take. */
  function cancel() {
    if (state.phase === 'recording') capture.cancel();
  }

  return {
    toggle,
    cancel,
    subscribe,
    getState: () => state,
    describeTarget,
  };
}

let instance = null;

/** The window's one dictation, wired to the real services on first use. */
function getVoiceDictation() {
  if (instance) return instance;
  const { VoiceCaptureService } = require('../VoiceCaptureService');
  const localEngine = require('./LocalWhisperEngine');
  const { getSettings } = require('../../state/settings.state');
  const { getActiveTerminal, getTerminal } = require('../../state/terminals.state');
  const { t, getCurrentLanguage } = require('../../i18n');
  const Toast = require('../../ui/components/Toast');
  instance = createVoiceDictation({
    capture: new VoiceCaptureService(),
    localEngine,
    api: window.electron_api,
    getSettings,
    getAppLanguage: getCurrentLanguage,
    getActiveTerminalId: getActiveTerminal,
    getTerminalData: getTerminal,
    toast: (opts) => Toast.showToast(opts),
    openVoiceSettings: () => document.dispatchEvent(new CustomEvent('ct-open-settings', { detail: { tab: 'voice' } })),
    writeClipboard: (text) => navigator.clipboard.writeText(text),
    t,
  });
  return instance;
}

module.exports = { createVoiceDictation, getVoiceDictation, SPEECH_PEAK_RMS };
