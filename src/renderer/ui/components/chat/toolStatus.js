/**
 * The mark at the end of a tool's line: at work, done, failed, refused by the
 * user, or stopped before it answered. One place for the chat's cards, their
 * groups, a subagent's rows and Session Replay, so a failure never wears the
 * same check as a success.
 *
 * A settled mark keeps the `complete` class whatever the outcome: that is what
 * says the call is over. The outcome is a class of its own beside it.
 */

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils/dom');

const CHECK = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
const BARRED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M6.5 6.5l11 11"/></svg>';
const DASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 12h12"/></svg>';
const SPINNER = '<div class="chat-tool-spinner"></div>';

const ICONS = { done: CHECK, failed: CROSS, refused: BARRED, stopped: DASH, running: SPINNER };
const LABELS = { failed: 'chat.toolFailed', refused: 'chat.toolRefused', stopped: 'chat.toolStopped' };
const OUTCOMES = ['failed', 'refused', 'stopped'];

/**
 * Puts a mark on a status element.
 * @param {Element|null} el
 * @param {'running'|'done'|'failed'|'refused'|'stopped'} outcome
 */
function setToolStatus(el, outcome) {
  if (!el) return;
  const running = outcome === 'running';
  el.classList.toggle('running', running);
  el.classList.toggle('complete', !running);
  for (const name of OUTCOMES) el.classList.toggle(name, name === outcome);
  el.innerHTML = ICONS[outcome] || CHECK;
  const label = LABELS[outcome] ? t(LABELS[outcome]) : '';
  if (label) {
    el.title = label;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', label);
  } else {
    for (const name of ['title', 'role', 'aria-label']) el.removeAttribute(name);
  }
}

/** The same mark as markup, for a view drawn as a string. Nothing for a call that went well. */
function toolStatusHtml(outcome) {
  if (!LABELS[outcome]) return '';
  const label = escapeHtml(t(LABELS[outcome]));
  return `<span class="tool-outcome ${outcome}" role="img" title="${label}" aria-label="${label}">${ICONS[outcome]}</span>`;
}

/**
 * A group's mark, from its cards: at work while one is, else how many failed.
 * A card says how it ended on `data-tool-done`, since a custom card has no
 * mark of its own.
 */
function syncGroupStatus(group) {
  const outcomes = [...group.querySelectorAll('.chat-tool-group-items > .chat-tool-card')].map(card => card.dataset.toolDone || 'running');
  const failed = outcomes.filter(outcome => outcome === 'failed').length;
  const status = group.querySelector('.chat-tool-group-status');
  if (outcomes.includes('running')) setToolStatus(status, 'running');
  else if (failed) setToolStatus(status, 'failed');
  // Turned down or cut short, but only when that is all there is
  else setToolStatus(status, outcomes.every(outcome => outcome === outcomes[0]) ? outcomes[0] : 'done');

  let count = group.querySelector('.chat-tool-group-failed');
  if (!failed) { count?.remove(); return; }
  if (!count) {
    count = document.createElement('span');
    count.className = 'chat-tool-group-failed';
    group.querySelector('.chat-tool-group-badge')?.after(count);
  }
  count.textContent = t('chat.toolsFailed', { count: failed });
}

module.exports = { setToolStatus, syncGroupStatus, toolStatusHtml };
