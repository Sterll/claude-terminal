'use strict';

/**
 * The chat composer's microphone button.
 *
 * A click starts a dictation aimed at this tab, a second click ends it (so
 * does a pause in speech). The words land in the composer, unsent. The button
 * only reflects takes aimed at its own tab: a push-to-talk take for another
 * tab leaves it alone.
 *
 * The level of the voice drives `--voice-level` (0..1), which the stylesheet
 * turns into the ring around the button while it listens.
 */

const { t } = require('../../../i18n');

/**
 * @param {Object} opts
 * @param {HTMLButtonElement} opts.buttonEl
 * @param {string|number|null} opts.terminalId - the tab this composer belongs to
 * @param {() => Object} [opts.getDictation] - injected by tests
 */
function createVoiceButton({ buttonEl, terminalId, getDictation }) {
  if (!buttonEl) return { destroy() {} };
  const dictation = (getDictation || (() => require('../../../services/voice/VoiceDictation').getVoiceDictation()))();

  function render(state) {
    const mine = state.targetId != null && state.targetId === terminalId;
    const phase = mine ? state.phase : 'idle';
    buttonEl.classList.toggle('recording', phase === 'recording');
    buttonEl.classList.toggle('busy', phase === 'checking' || phase === 'transcribing');
    buttonEl.setAttribute('aria-pressed', phase === 'recording' ? 'true' : 'false');
    // RMS of speech sits around 0.02-0.2; spread that over the ring.
    const level = phase === 'recording' ? Math.min(1, (state.level || 0) * 6) : 0;
    buttonEl.style.setProperty('--voice-level', level.toFixed(2));
    const key = phase === 'recording' ? 'voice.buttonStop' : phase === 'transcribing' ? 'voice.transcribing' : 'voice.buttonStart';
    buttonEl.title = t(key);
    buttonEl.setAttribute('aria-label', t(key));
  }

  const onClick = (e) => {
    e.preventDefault();
    dictation.toggle(terminalId);
  };
  buttonEl.addEventListener('click', onClick);
  const unsubscribe = dictation.subscribe(render);
  render(dictation.getState());

  return {
    destroy() {
      unsubscribe();
      buttonEl.removeEventListener('click', onClick);
    },
  };
}

module.exports = { createVoiceButton };
