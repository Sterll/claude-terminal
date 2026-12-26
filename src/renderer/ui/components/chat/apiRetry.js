/**
 * The line that says Claude's API did not answer and the CLI is trying again.
 *
 * The CLI retries up to ten times with growing delays, minutes in all, during
 * which the chat only looked like it was thinking. The line follows the last
 * attempt and goes away with the first sign of an answer: what is worth keeping
 * is the error at the end, which the turn reports on its own.
 */

const { t } = require('../../../i18n');

/** A first retry half a second later is over before it can be read. */
const QUIET_DELAY_MS = 2000;

const REASONS = {
  authentication_failed: 'chat.retryAuth',
  oauth_org_not_allowed: 'chat.retryAuth',
  rate_limit: 'chat.retryLimit',
  overloaded: 'chat.retryOverloaded',
  server_error: 'chat.retryServer',
};

/** @param {{ messagesEl: Element, onShow?: (text: string) => void }} deps */
function createApiRetry({ messagesEl, onShow = () => {} }) {
  let el = null;

  function clear() {
    el?.remove();
    el = null;
  }

  /** @param {object} message the SDK's `api_retry` */
  function show(message) {
    const { attempt = 1, max_retries: max = 0, retry_delay_ms: delay = 0, error_status: status, error } = message;
    if (attempt < 2 && delay < QUIET_DELAY_MS) return;
    const reason = t(status == null && !message.no_response ? 'chat.retryConnection' : REASONS[error] || 'chat.retryServer');
    const seconds = Math.max(1, Math.round(delay / 1000));
    const text = t('chat.retryAttempt', { reason, attempt, max: Math.max(max, attempt), seconds });
    if (!el) {
      el = document.createElement('div');
      el.className = 'chat-system-notice chat-api-retry';
      el.setAttribute('role', 'status');
      el.innerHTML = '<span class="chat-tool-spinner"></span><span class="chat-system-notice-text"></span>';
    }
    el.querySelector('.chat-system-notice-text').textContent = text;
    messagesEl.appendChild(el);
    onShow(text);
  }

  return { show, clear };
}

module.exports = { createApiRetry };
