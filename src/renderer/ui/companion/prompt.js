/**
 * The companion is asked for, not imposed.
 *
 * Nothing walks along the bottom of the window until the user has said yes,
 * once: in the setup wizard (its own step), or, for a profile that skipped the
 * wizard or predates the question, in this modal at the first launch.
 * `companionPromptDone` is the latch and `companionEnabled` the answer; the
 * companion is shown only when both are set (`isCompanionShown`).
 *
 * The modal waits its turn behind the other first-launch modals (What's new,
 * the account and project onboarding, the navigation chooser, telemetry
 * consent) rather than stacking on them, and gives up for this launch if one
 * stays open, without latching, so the next launch asks again.
 */

const { createModal, showModal, closeModal } = require('../components/Modal');
const { escapeHtml } = require('../../utils/dom');
const { t } = require('../../i18n');
const { spriteSvg } = require('./sprite');

/** @param {object} s settings */
function isCompanionShown(s) {
  return !!s && s.companionPromptDone === true && s.companionEnabled !== false;
}

/**
 * Show the question. Resolves true for yes, false for no; closing it any other
 * way (Escape, the cross, the backdrop) counts as no.
 * @returns {Promise<boolean>}
 */
function showCompanionPrompt() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const modal = createModal({
      id: 'companion-prompt-modal',
      title: t('companion.promptTitle'),
      size: 'small',
      content: `
        <div class="ctc-prompt">
          <div class="ctc-prompt-sprite">${spriteSvg('happy', [0, 0], {}, 6)}</div>
          <p class="ctc-prompt-intro">${escapeHtml(t('companion.promptIntro'))}</p>
          <p class="ctc-prompt-hint">${escapeHtml(t('companion.promptHint'))}</p>
        </div>`,
      buttons: [
        { label: t('companion.promptNo'), action: 'cancel', onClick: (m) => { closeModal(m); finish(false); } },
        { label: t('companion.promptYes'), action: 'confirm', primary: true, onClick: (m) => { closeModal(m); finish(true); } },
      ],
      onClose: () => finish(false),
    });
    showModal(modal);
  });
}

/** Any modal on screen, the shared `#modal-overlay` or a Modal.js one. */
function anyModalOpen() {
  return !!document.querySelector('.modal-overlay.active');
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask once, when no other modal is open.
 * @param {{
 *   getSetting: (key: string) => any,
 *   setSetting: (key: string, value: any) => void,
 *   show?: () => Promise<boolean>,
 *   isBusy?: () => boolean,
 *   delay?: (ms: number) => Promise<void>,
 *   attempts?: number,
 *   interval?: number,
 * }} deps
 * @returns {Promise<boolean|null>} the answer, or null when not asked
 */
async function maybeAskForCompanion({
  getSetting,
  setSetting,
  show = showCompanionPrompt,
  isBusy = anyModalOpen,
  delay = wait,
  attempts = 30,
  interval = 2000,
}) {
  if (getSetting('companionPromptDone')) return null;
  // Hidden on purpose before this question existed: that was an answer.
  if (getSetting('companionEnabled') === false) {
    setSetting('companionPromptDone', true);
    return null;
  }
  for (let i = 0; isBusy(); i++) {
    if (i >= attempts) return null;
    await delay(interval);
  }
  // Answered meanwhile (the ambience popover's switch).
  if (getSetting('companionPromptDone')) return null;
  const yes = await show();
  setSetting('companionEnabled', yes);
  setSetting('companionPromptDone', true);
  return yes;
}

module.exports = { isCompanionShown, showCompanionPrompt, maybeAskForCompanion };
