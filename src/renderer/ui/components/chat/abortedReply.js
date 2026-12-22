/**
 * A reply that was cut off before it finished.
 *
 * When an interrupt, an abort or a broken stream stops a reply and no retry
 * completes it, the CLI (SDK 0.3.339+) keeps what was streamed as an ordinary
 * assistant message carrying `aborted: true`: no stop_reason ever arrived and
 * the text may end mid-word. Drawn like any other reply, it read as complete.
 * This marks it, live and on replay (where the flag rides on the replayed text
 * message as `aborted`, see `collectLineMessages` in claude.ipc.js).
 *
 * Only a message whose last block is text is marked. The cut is at the end of
 * the message, so a text block followed by a tool call or a thinking block was
 * itself complete, and marking it would point at the wrong thing.
 *
 * The marker is plain markup with no listener of its own (the tooltip is a
 * `title`), so a reply held as markup by TranscriptPruner keeps it when it is
 * rebuilt. It is a child of the message element, never of `.chat-msg-content`:
 * finalizing a streamed block rewrites that element's innerHTML.
 */

const MARKER_CLASS = 'chat-msg-aborted';

/**
 * Whether a message's content ends on a text block (the part that was cut).
 * @param {Array<object>|undefined} content
 * @returns {boolean}
 */
function endsOnText(content) {
  if (!Array.isArray(content)) return false;
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (!block || typeof block !== 'object') continue;
    // An empty text block says nothing about where the reply stopped
    if (block.type === 'text' && !block.text) continue;
    return block.type === 'text';
  }
  return false;
}

/**
 * Whether a live SDK frame is a main-thread reply that was cut off mid-text.
 * A subagent's frames belong to its card, not to the conversation.
 * @param {object} message - An SDK message as forwarded on `chat-message`
 * @returns {boolean}
 */
function isCutReply(message) {
  return Boolean(message)
    && message.type === 'assistant'
    && message.aborted === true
    && !message.parent_tool_use_id
    && endsOnText(message.message?.content);
}

/**
 * The marker's markup.
 * @param {{t: Function, escapeHtml: Function}} deps
 * @returns {string}
 */
function abortedMarkerHtml({ t, escapeHtml }) {
  const label = t('chat.replyCutOff') || 'Reply interrupted';
  const hint = t('chat.replyCutOffHint') || 'This reply stopped before it finished, so its last words may be missing.';
  return `<div class="${MARKER_CLASS}" title="${escapeHtml(hint)}">`
    + '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/></svg>'
    + `<span>${escapeHtml(label)}</span>`
    + '</div>';
}

/**
 * Put the marker at the end of an assistant message element, once.
 * @param {HTMLElement|null} el - The `.chat-msg-assistant` element
 * @param {{t: Function, escapeHtml: Function}} deps
 * @returns {boolean} whether the element carries the marker afterwards
 */
function markReplyAborted(el, deps) {
  if (!el || typeof el.querySelector !== 'function') return false;
  if (el.querySelector(`:scope > .${MARKER_CLASS}`)) return true;
  el.classList.add('aborted');
  el.insertAdjacentHTML('beforeend', abortedMarkerHtml(deps));
  return true;
}

module.exports = { MARKER_CLASS, endsOnText, isCutReply, abortedMarkerHtml, markReplyAborted };
