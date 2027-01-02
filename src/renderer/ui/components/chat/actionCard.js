/**
 * What a `request_user_action` card (shared/user-action.js) leaves in the
 * conversation once it is answered.
 *
 * The live card is a permission card underneath, and a permission card folds
 * away once answered because the tool card above it says what ran. This one
 * has no tool card above it, so folding it away took the request off the
 * screen with nothing in its place: the steps, the note sent with "Done", the
 * reason sent with "I can't", and where in the conversation it was answered.
 * It stays instead, as one line saying how it ended, the user's words under
 * it, and the steps a click away. A replayed conversation draws the same card
 * from the transcript, where the tool_result is the only record of the answer.
 */

const { escapeHtml } = require('../../../utils');
const { t } = require('../../../i18n');
const { readUserActionResult } = require('../../../../shared/user-action');
const { readTaggedAnswer } = require('../../../../shared/question-images');
const { answerImagesHtml } = require('./questionImages');

const OUTCOMES = ['done', 'cannot', 'replied', 'interrupted', 'none'];

const ICONS = {
  done: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
  cannot: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
  replied: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>',
  interrupted: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
  none: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 11h14v2H5z"/></svg>',
};

const CHEVRON = '<svg class="chat-action-chevron" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>';

function outcomeLabel(outcome) {
  switch (outcome) {
    case 'done': return t('chat.userActionOutcomeDone');
    case 'cannot': return t('chat.userActionOutcomeCannot');
    case 'replied': return t('chat.repliedInChat');
    case 'interrupted': return t('chat.interrupted');
    default: return t('chat.userActionOutcomeNone');
  }
}

/**
 * The title and steps a call asked for, as the card showed them.
 * @param {object} [input] the tool input
 * @returns {{ title: string, steps: string }}
 */
function actionFromInput(input) {
  return {
    title: typeof input?.title === 'string' ? input.title.trim() : '',
    steps: typeof input?.instructions === 'string' ? input.instructions.trim() : '',
  };
}

/**
 * @param {{ title?: string, steps?: string, outcome?: string, note?: string, images?: Array<{ base64: string, mediaType: string }> }} action
 * @param {(markdown: string) => string} renderMarkdown
 * @returns {string}
 */
function settledActionHtml(action, renderMarkdown) {
  const outcome = OUTCOMES.includes(action.outcome) ? action.outcome : 'none';
  const { title = '', steps = '', images = [] } = action;
  // One field, so every image is the note's: its tags are for the model
  const note = readTaggedAnswer(action.note || '', images).text;
  const replyLabel = outcome === 'cannot' ? t('chat.userActionReplyReason') : t('chat.userActionReplyNote');
  return `
    <button type="button" class="chat-action-summary" aria-expanded="false"${steps ? ` title="${escapeHtml(t('chat.userActionShowSteps'))}"` : ' disabled'}>
      <span class="chat-action-outcome-icon">${ICONS[outcome]}</span>
      <span class="chat-action-outcome">${escapeHtml(outcomeLabel(outcome))}</span>
      ${title ? `<span class="chat-action-summary-title">${escapeHtml(title)}</span>` : ''}
      ${steps ? CHEVRON : ''}
    </button>
    ${note ? `<div class="chat-action-reply"><span class="chat-action-reply-label">${escapeHtml(replyLabel)}</span><span class="chat-action-reply-text">${escapeHtml(note)}</span></div>` : ''}
    ${answerImagesHtml(images)}
    ${steps ? `<div class="chat-action-steps chat-msg-content" hidden>${renderMarkdown(steps)}</div>` : ''}
  `;
}

/**
 * Turn a card into its answered form, in place: a live card the user just
 * answered, one answered from another surface, or one built for the replay.
 *
 * @param {HTMLElement} card
 * @param {{ title?: string, steps?: string, outcome?: string, note?: string }} action
 * @param {(markdown: string) => string} renderMarkdown
 */
function settleActionCard(card, action, renderMarkdown) {
  const outcome = OUTCOMES.includes(action.outcome) ? action.outcome : 'none';
  card.classList.remove('allowed', 'denied', 'stale', 'collapsing', 'expanded', ...OUTCOMES.map(o => `outcome-${o}`));
  card.classList.add('chat-action-card', 'resolved', 'settled', `outcome-${outcome}`);
  card.dataset.outcome = outcome;
  card.style.maxHeight = '';
  card.innerHTML = settledActionHtml({ ...action, outcome }, renderMarkdown);
}

/**
 * An answered card for a call the live view never drew a card for: a replayed
 * conversation, or a result that arrived without its prompt.
 *
 * @param {object} input the tool input
 * @param {string|null|undefined} output the tool_result text
 * @param {(markdown: string) => string} renderMarkdown
 * @param {Array<{ base64: string, mediaType: string }>} [images] sent with the answer
 * @returns {HTMLElement}
 */
function buildSettledActionCard(input, output, renderMarkdown, images) {
  const el = document.createElement('div');
  el.className = 'chat-perm-card chat-action-card';
  settleActionCard(el, { ...actionFromInput(input), ...readUserActionResult(output), images }, renderMarkdown);
  return el;
}

/** Show or hide the steps of an answered card. */
function toggleActionSteps(card) {
  const steps = card?.querySelector(':scope > .chat-action-steps');
  const button = card?.querySelector(':scope > .chat-action-summary');
  if (!steps || !button) return;
  const open = steps.hidden;
  steps.hidden = !open;
  card.classList.toggle('expanded', open);
  button.setAttribute('aria-expanded', String(open));
  button.title = open ? t('chat.userActionHideSteps') : t('chat.userActionShowSteps');
}

module.exports = { actionFromInput, settledActionHtml, settleActionCard, buildSettledActionCard, toggleActionSteps };
