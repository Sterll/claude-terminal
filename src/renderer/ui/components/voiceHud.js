'use strict';

/**
 * The floating pill that says a dictation is under way: listening (with the
 * voice level), or transcribing, and for which tab. A terminal tab has no
 * button of its own, and a push-to-talk take often starts while the app is on
 * a second screen, so this is the one place every take shows up.
 *
 * Escape cancels a take while the pill is up, as does its × button.
 */

const { t } = require('../../i18n');

/**
 * @param {Object} [opts]
 * @param {() => Object} [opts.getDictation] - injected by tests
 * @param {Document} [opts.doc]
 */
function mountVoiceHud({ getDictation, doc = document } = {}) {
  const dictation = (getDictation || (() => require('../../services/voice/VoiceDictation').getVoiceDictation()))();

  const el = doc.createElement('div');
  el.className = 'voice-hud';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.hidden = true;
  el.innerHTML = `
    <span class="voice-hud-dot" aria-hidden="true"></span>
    <span class="voice-hud-bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
    <span class="voice-hud-text"></span>
    <button type="button" class="voice-hud-cancel"></button>`;
  doc.body.appendChild(el);

  const textEl = el.querySelector('.voice-hud-text');
  const cancelBtn = el.querySelector('.voice-hud-cancel');
  cancelBtn.textContent = '×';
  cancelBtn.title = t('voice.cancel');
  cancelBtn.setAttribute('aria-label', t('voice.cancel'));
  cancelBtn.addEventListener('click', () => dictation.cancel());

  function render(state) {
    const visible = state.phase === 'recording' || state.phase === 'transcribing';
    el.hidden = !visible;
    if (!visible) return;
    el.dataset.phase = state.phase;
    const label = dictation.describeTarget(state.targetId)?.label || '';
    textEl.textContent = state.phase === 'recording'
      ? (label ? t('voice.listeningFor', { tab: label }) : t('voice.listening'))
      : t('voice.transcribing');
    cancelBtn.hidden = state.phase !== 'recording';
    el.style.setProperty('--voice-level', Math.min(1, (state.level || 0) * 6).toFixed(2));
  }

  // Capture phase: an xterm or the composer would otherwise eat the Escape.
  const onKeydown = (e) => {
    if (e.key !== 'Escape' || dictation.getState().phase !== 'recording') return;
    e.preventDefault();
    e.stopPropagation();
    dictation.cancel();
  };
  doc.addEventListener('keydown', onKeydown, true);
  const unsubscribe = dictation.subscribe(render);
  render(dictation.getState());

  return {
    el,
    destroy() {
      unsubscribe();
      doc.removeEventListener('keydown', onKeydown, true);
      el.remove();
    },
  };
}

module.exports = { mountVoiceHud };
