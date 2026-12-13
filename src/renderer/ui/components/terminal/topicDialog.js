/**
 * New topic dialog
 *
 * What a topic is made of, asked once: its name and its colour, like Chrome's
 * tab group editor. The colour offered is the one the caller passes, which is
 * the first one no open topic uses (topics.js pickColor), so accepting the
 * defaults keeps the topics apart on the bar.
 *
 * When the tab the topic is made from can pilot it (topics.js canPilot), the
 * dialog also offers to make it the topic's pilot, unticked. A pilot is a
 * commitment (it takes the topic's name, stays a chat and stays open while
 * the topic's other sessions are), and most topics only group tabs: a tab
 * that turned pilot on its own was a tab that would no longer close. Ticked,
 * TerminalManager._newTopicFromTab makes it the pilot; unticked, the topic is
 * only a group, as before pilots existed.
 */

const { createModal, showModal, closeModal } = require('../Modal');
const { escapeHtml } = require('../../../utils/dom');
const { t } = require('../../../i18n');
const { COLORS, NAME_MAX } = require('./topics');

/** A palette colour's name, from the colours the customize picker names. */
function colorName(color) {
  return t(`customize.colors.${color === 'purple' ? 'violet' : color}`);
}

/**
 * @param {Object} [options]
 * @param {string} [options.name] - the name offered
 * @param {string} [options.color] - the colour offered, a topics.js COLORS key
 * @param {boolean} [options.canPilot] - whether the tab could pilot the topic,
 *   which is what offers the choice
 * @returns {Promise<{ name: string, color: string, pilot: boolean }|null>} null
 *   when dismissed; `pilot` is true only when the choice was offered and ticked
 */
function showNewTopicDialog({ name = '', color, canPilot = false } = {}) {
  return new Promise((resolve) => {
    let picked = COLORS.includes(color) ? color : COLORS[0];
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const swatches = COLORS.map(c => `
      <button type="button" class="topic-dialog-swatch${c === picked ? ' selected' : ''}" data-color="${c}" data-topic-color="${c}"
        title="${escapeHtml(colorName(c))}" aria-label="${escapeHtml(colorName(c))}" aria-pressed="${c === picked}"></button>`).join('');

    const modal = createModal({
      id: 'topic-new-modal',
      title: t('topics.newTitle'),
      size: 'small',
      content: `
        <p class="topic-dialog-intro">${escapeHtml(t('topics.newMessage'))}</p>
        <div class="form-group">
          <label for="topic-new-name">${escapeHtml(t('topics.nameLabel'))}</label>
          <input type="text" id="topic-new-name" maxlength="${NAME_MAX}" autocomplete="off" spellcheck="false"
            value="${escapeHtml(name)}" placeholder="${escapeHtml(t('topics.namePlaceholder'))}">
        </div>
        <div class="form-group">
          <label id="topic-new-color-label">${escapeHtml(t('tabs.topicGroupColor'))}</label>
          <div class="topic-dialog-swatches" role="group" aria-labelledby="topic-new-color-label">${swatches}</div>
        </div>
        ${canPilot ? `<div class="form-group topic-dialog-pilot">
          <label class="checkbox-label"><input type="checkbox" id="topic-new-pilot" aria-describedby="topic-new-pilot-hint"> ${escapeHtml(t('topics.pilotOption'))}</label>
          <p class="topic-dialog-pilot-hint" id="topic-new-pilot-hint">${escapeHtml(t('topics.pilotOptionHint'))}</p>
        </div>` : ''}
      `,
      buttons: [
        { label: t('common.cancel'), action: 'cancel', onClick: (m) => { closeModal(m); settle(null); } },
        { label: t('common.create'), action: 'confirm', primary: true, onClick: () => submit() },
      ],
      onClose: () => settle(null),
    });

    const input = modal.querySelector('#topic-new-name');
    const createBtn = modal.querySelector('[data-action="confirm"]');
    // A topic needs a name (topics.js normalizeTopic drops a blank one).
    const sync = () => { createBtn.disabled = !input.value.trim(); };
    const submit = () => {
      if (!input.value.trim()) return;
      closeModal(modal);
      settle({ name: input.value, color: picked, pilot: !!modal.querySelector('#topic-new-pilot')?.checked });
    };

    modal.querySelectorAll('.topic-dialog-swatch').forEach(btn => {
      btn.onclick = () => {
        picked = btn.dataset.color;
        modal.querySelectorAll('.topic-dialog-swatch').forEach(other => {
          const on = other === btn;
          other.classList.toggle('selected', on);
          other.setAttribute('aria-pressed', String(on));
        });
      };
    });
    input.oninput = sync;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    };
    sync();

    showModal(modal);
    // The name offered is selected, so typing replaces it. After showModal's
    // own frame, the one that shows the overlay and gives the field focus.
    requestAnimationFrame(() => { if (document.activeElement === input) input.select(); });
  });
}

module.exports = { showNewTopicDialog };
