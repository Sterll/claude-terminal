/**
 * What the CLI says to the user on its own, outside of a reply: a warning, or
 * the model that answered in place of another. Shared by the history reader
 * (main) and the live chat, so a conversation reads the same once reopened.
 */

'use strict';

/**
 * @param {object} message a `system` message, live or from a transcript
 * @returns {string} what to show, empty when there is nothing to
 */
function cliNoticeText(message) {
  if (message?.type !== 'system' || typeof message.content !== 'string') return '';
  if (message.subtype === 'informational') {
    // `info` is for a verbose view only, and progress lines name their call.
    if (!message.level || message.level === 'info' || message.tool_use_id || message.toolUseID) return '';
    return message.content.trim();
  }
  // A subagent's fallback leaves the conversation's own model alone.
  if (message.subtype === 'model_refusal_fallback' && message.scope !== 'local') return message.content.trim();
  return '';
}

module.exports = { cliNoticeText };
