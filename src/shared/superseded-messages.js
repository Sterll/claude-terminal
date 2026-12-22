'use strict';

/**
 * Messages the CLI takes back.
 *
 * Two things make the CLI replace something it already sent: a refusal that
 * is retried on a fallback model, and a response it dropped from the
 * conversation, such as one whose tool call could not be parsed. Either way
 * the replacement assistant message names the uuids of what it replaces in
 * `supersedes` (SDK 0.3.355+), and those can be user messages too, such as
 * the refused attempt's tool results. After a refusal fallback the
 * end-of-turn `model_refusal_fallback` notice names the same messages again
 * in `retracted_message_uuids`. A consumer removes them on receipt, and
 * removing an uuid twice, or one it never drew, is a no-op.
 *
 * Shared by main (the history replay, which must not draw what was taken
 * back) and the renderer (the live transcript).
 */

/**
 * The fields that name taken-back messages, on the wire and as a transcript
 * line may spell them. The wire is snake_case; the CLI's own records use
 * camelCase (`supersedesUuids`, `retractedMessageUuids` in its field list),
 * and nothing documents which of the two a transcript line carries, so both
 * are read. Reading a field that is absent costs nothing.
 */
const SUPERSEDING_FIELDS = ['supersedes', 'supersedesUuids'];
const RETRACTING_FIELDS = ['retracted_message_uuids', 'retractedMessageUuids'];

function stringsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((uuid) => typeof uuid === 'string' && uuid.length > 0);
}

/**
 * The uuids a message takes back, in order, without duplicates.
 *
 * Only the main thread's messages count. The CLI does not put `supersedes`
 * on a subagent's messages, and a subagent frame is drawn in its own card,
 * so honouring a stray one there could only remove something of the main
 * transcript by mistake.
 *
 * @param {object} message an SDK message, or a transcript line
 * @returns {string[]}
 */
function supersededUuids(message) {
  if (!message || typeof message !== 'object') return [];
  if (message.parent_tool_use_id || message.isSidechain === true) return [];

  let fields = null;
  const isAssistant = message.type === 'assistant'
    || (!message.type && message.message?.role === 'assistant');
  if (isAssistant) fields = SUPERSEDING_FIELDS;
  else if (message.type === 'system' && message.subtype === 'model_refusal_fallback') fields = RETRACTING_FIELDS;
  if (!fields) return [];

  const out = [];
  const seen = new Set();
  for (const field of fields) {
    for (const uuid of stringsOf(message[field])) {
      if (seen.has(uuid)) continue;
      seen.add(uuid);
      out.push(uuid);
    }
  }
  return out;
}

module.exports = { supersededUuids };
