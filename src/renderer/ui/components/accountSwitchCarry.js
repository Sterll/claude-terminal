/**
 * What a conversation takes along when it moves to another Claude account.
 *
 * The prompt cache is never shared between organizations, and every saved
 * account is usually its own organization. A conversation resumed on another
 * account therefore has nothing in cache there: its first turn re-reads the
 * whole history, written to the cache at twice the input price, where an
 * ordinary turn reads it back at a small fraction of it. On a 600k-token
 * conversation that one turn weighs as much as dozens of ordinary ones, which
 * is the jump users saw on the 5-hour gauge right after a switch.
 *
 * So both places that move a conversation (the offer a usage limit opens, and
 * the project's account menu) say what the move costs and offer the cheaper
 * way: carry on from a handoff summary instead of the full history. The
 * summary is preselected every time: the full history is the expensive one,
 * so it is picked for one move and never becomes the default of the next.
 */

const { t } = require('../../i18n');
const { escapeHtml } = require('../../utils/dom');
const { formatTokenCount } = require('./chat/contextUsage');

/**
 * Below this, re-reading the history on the new account costs little and a
 * summary would only lose detail, so no choice is offered.
 */
const CARRY_MIN_TOKENS = 50000;

const CARRIES = new Set(['full', 'summary']);

// Radios sharing a name are one group across the whole document, and several
// dialogs can be up at once (every tab of an account hits its limit within
// seconds). With one name for all, each new dialog unchecked the one under it,
// which then showed no choice and moved its conversation with the full history.
let groupCount = 0;

/**
 * @param {number} tokens - the context that would be re-read
 * @returns {boolean} whether the choice is worth offering
 */
function carryWorthOffering(tokens) {
  return Number(tokens) >= CARRY_MIN_TOKENS;
}

/**
 * The choice, as two selectable cards.
 *
 * Still a fieldset of radios underneath, so the keyboard and screen readers
 * get a real radio group; only the look is drawn by hand. The full history
 * carries its cost as a chip, since that number is the whole argument for the
 * other card and used to sit mid-sentence in a long grey paragraph.
 *
 * @param {Object} opts
 * @param {number} opts.tokens - context that would be re-read
 * @returns {string} HTML
 */
function carryChoiceHtml({ tokens }) {
  const group = `account-carry-${++groupCount}`;
  const size = formatTokenCount(tokens);
  const option = (value, label, hint, cost = '') => `
    <label class="account-carry-option">
      <input type="radio" name="${group}" value="${value}"${value === 'summary' ? ' checked' : ''}>
      <span class="account-carry-text">
        <span class="account-carry-head">
          <span class="account-carry-label">${escapeHtml(label)}</span>
          ${cost ? `<span class="account-carry-cost">${escapeHtml(cost)}</span>` : ''}
        </span>
        <span class="account-carry-hint">${escapeHtml(hint)}</span>
      </span>
    </label>`;
  return `
    <fieldset class="account-carry">
      <legend class="account-carry-title">${escapeHtml(t('accounts.carryTitle'))}</legend>
      ${option('summary', t('accounts.carrySummary'), t('accounts.carrySummaryHint'))}
      ${option('full', t('accounts.carryFull'), t('accounts.carryFullHint'), t('accounts.carryFullCost', { tokens: size }))}
    </fieldset>`;
}

/**
 * @param {ParentNode} root - where carryChoiceHtml was inserted
 * @returns {'full'|'summary'|null} null when no choice was on screen
 */
function readCarryChoice(root) {
  const picked = root?.querySelector?.('.account-carry input:checked');
  return picked && CARRIES.has(picked.value) ? picked.value : null;
}

module.exports = {
  CARRY_MIN_TOKENS,
  carryWorthOffering,
  carryChoiceHtml,
  readCarryChoice,
};
