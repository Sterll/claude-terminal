/**
 * How a tool call ended, from its result. Shared by the history reader (main)
 * and the chat, live and replayed.
 *
 * `is_error` covers more than failures: a call the user turned down or cut
 * short carries it too, and so does a scheduled job the app took over from the
 * CLI, which is declined on purpose with the job kept (SessionWaitGuard.js).
 */

'use strict';

const { isRepliedInChat } = require('./replied-in-chat');

/** How SessionWaitGuard's answer to a call it handled itself begins. */
const HANDLED_BY_APP = 'Claude Terminal handles scheduled jobs for this conversation itself';

const REFUSED = /^\s*(?:The user doesn't want to (?:proceed with this tool use|take this action)|User denied this action|Denied from (?:Control Tower|claude\.ai))/;
const STOPPED = /^\s*\[(?:Request interrupted by user|Tool call interrupted)/;

/**
 * @param {boolean} isError the result's `is_error`
 * @param {string} [text] what the result says
 * @returns {'done'|'failed'|'refused'|'stopped'}
 */
function toolOutcome(isError, text = '') {
  if (isError !== true) return 'done';
  const said = String(text || '');
  // A card the user answered in the chat is answered, not failed
  if (said.includes(HANDLED_BY_APP) || isRepliedInChat(said)) return 'done';
  if (REFUSED.test(said)) return 'refused';
  return STOPPED.test(said) ? 'stopped' : 'failed';
}

module.exports = { toolOutcome, HANDLED_BY_APP };
