/**
 * A conversation's dated wait, above the composer (shared/session-wait.js).
 *
 * While it waits: until when, why, whether it will resume on its own (a
 * switch: the user decides that per wait, even for one the session set), and
 * Change / Lift. Once the date has come: the same line says so, and Resume
 * sends the prompt the wait was left with.
 *
 * A sibling of ChatView like chat/followupChips.js: reads the tab's `wait`
 * (services/SessionWaits.js puts it there), owns its listeners and its destroy().
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const S = require('../../../../shared/session-wait');
const { CLOCK_ICON, waitDateLabel, openWaitDialog } = require('../terminal/sessionWait');

/**
 * @param {Object} deps
 * @param {HTMLElement} deps.hostEl the banner's slot above the composer
 * @param {() => any} deps.getTerminalId
 */
function createWaitBanner({ hostEl, getTerminalId }) {
  const terminals = () => require('../../../state/terminals.state');
  const waits = () => require('../../../services/SessionWaits');
  let last = null;
  let destroyed = false;

  const td = () => {
    const id = getTerminalId();
    return id != null ? terminals().getTerminal(id) : null;
  };

  function html(wait) {
    const due = S.isDue(wait);
    const date = waitDateLabel(wait.at);
    const head = due ? t('sessionWait.due', { date }) : t('sessionWait.until', { date });
    const by = wait.setBy === 'session' ? `<span class="chat-wait-by">${escapeHtml(t('sessionWait.setBySession'))}</span>` : '';
    const reason = wait.reason ? `<div class="chat-wait-reason">${escapeHtml(wait.reason)}</div>` : '';
    const actions = due
      ? `<button class="chat-wait-btn chat-wait-btn--primary" data-wait-action="resume">${escapeHtml(t('sessionWait.resume'))}</button>
         <button class="chat-wait-btn" data-wait-action="clear">${escapeHtml(t('sessionWait.clear'))}</button>`
      : `<label class="chat-wait-auto" title="${escapeHtml(t('sessionWait.dialogAutoHint'))}">
           <input type="checkbox" data-wait-action="auto"${wait.auto ? ' checked' : ''}>
           <span>${escapeHtml(t('sessionWait.autoToggle'))}</span>
         </label>
         <button class="chat-wait-btn" data-wait-action="edit">${escapeHtml(t('sessionWait.edit'))}</button>
         <button class="chat-wait-btn" data-wait-action="clear">${escapeHtml(t('sessionWait.clear'))}</button>`;
    return `<div class="chat-wait-card${due ? ' chat-wait-card--due' : ''}">
      <span class="chat-wait-icon">${CLOCK_ICON}</span>
      <div class="chat-wait-body">
        <div class="chat-wait-head">${escapeHtml(head)}${by}</div>
        ${reason}
      </div>
      <div class="chat-wait-actions">${actions}</div>
    </div>`;
  }

  function draw() {
    if (destroyed) return;
    const wait = td()?.wait || null;
    const key = wait ? `${wait.at}|${wait.dueAt || ''}|${wait.auto}|${wait.reason}|${wait.setBy}|${S.isDue(wait)}` : '';
    if (key === last) return;
    last = key;
    hostEl.innerHTML = wait ? html(wait) : '';
    hostEl.hidden = !wait;
  }

  async function onClick(e) {
    const el = e.target.closest('[data-wait-action]');
    if (!el || el.dataset.waitAction === 'auto') return;
    const id = getTerminalId();
    if (id == null) return;
    const action = el.dataset.waitAction;
    if (action === 'resume') {
      el.disabled = true;
      const sent = await waits().resumeNow(id);
      if (!sent) el.disabled = false;
    } else if (action === 'clear') {
      waits().clearFor(id);
    } else if (action === 'edit') {
      const data = td();
      if (data && window.electron_api?.sessionWait) {
        openWaitDialog(data, { api: window.electron_api.sessionWait, modal: require('../Modal') });
      }
    }
  }

  function onChange(e) {
    const el = e.target.closest('[data-wait-action="auto"]');
    const id = getTerminalId();
    if (el && id != null) waits().setAuto(id, el.checked);
  }

  hostEl.addEventListener('click', onClick);
  hostEl.addEventListener('change', onChange);
  const unsubscribe = terminals().terminalsState.subscribe(draw);
  // A date passing changes the banner without any tab changing: look again each minute.
  const timer = setInterval(draw, 60 * 1000);
  draw();

  return {
    draw,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearInterval(timer);
      unsubscribe?.();
      hostEl.removeEventListener('click', onClick);
      hostEl.removeEventListener('change', onChange);
    },
  };
}

module.exports = { createWaitBanner };
