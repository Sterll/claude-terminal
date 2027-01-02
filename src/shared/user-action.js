'use strict';

/**
 * Something only the user can do (create an API key, run a command on their
 * own machine, sign in somewhere), asked by a chat session through the
 * Claude Terminal MCP server's `request_user_action` tool.
 *
 * The tool goes through the permission prompt like AskUserQuestion does
 * (main/services/UserWaitGuard.js forces it), so the session waits on the
 * user the way it waits on a question: its tab says so, instead of looking
 * at rest after a turn that ended on instructions in prose.
 *
 * Shared by main (ChatService: never auto-approved, never timed out) and the
 * renderer (its card in the chat, its tab's tooltip).
 */

const { isRepliedInChat } = require('./replied-in-chat');

const USER_ACTION_TOOL = 'request_user_action';

/** The full name the CLI gives the tool: `mcp__<server>__request_user_action`. */
const USER_ACTION_TOOL_NAME = /^mcp__.+__request_user_action$/;

/** Whether a tool name is that tool, whatever the MCP server was registered as. */
function isUserActionTool(toolName) {
  return typeof toolName === 'string' && USER_ACTION_TOOL_NAME.test(toolName);
}

/**
 * What the model reads back when the user says they cannot do it: the deny
 * message of the permission prompt. In English, like the rest of the protocol.
 * @param {string} [reason] what is in the way, as the user wrote it
 */
function cannotMessage(reason) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  return `The user cannot do it${why ? `: ${why}` : '.'} Do not wait for it: find another way, or say what stays blocked.`;
}

// How each ending reads in the tool_result, the only record a transcript keeps
// of it: the MCP tool's answer to "Done" (resources/mcp-servers/tools/
// user-action.js), cannotMessage() above, and the CLI's own line for a call cut
// short (an interrupted turn, a session that ended while it waited).
const DONE = /^The user marked it done\./;
const DONE_NOTE = /\nTheir note: ([\s\S]*?)(?:\nCheck the result[\s\S]*)?$/;
const CANNOT = /^(?:Error:\s*)?The user cannot do it(?::\s*([\s\S]*?))?\.?\s+Do not wait for it\b/;
const CANNOT_LOOSE = /^(?:Error:\s*)?The user cannot do it\b/;
const INTERRUPTED = /^\[(?:Tool call|Request) interrupted|doesn't want to proceed with this tool use/i;

/**
 * How a `request_user_action` call ended, read from its tool_result, so an
 * answered card can be drawn again from the transcript as the user left it.
 *
 * `none` covers both a call that has no result yet and one that ended without
 * the user's answer (refused before anyone saw it).
 *
 * @param {string|null|undefined} output the tool_result text
 * @returns {{ outcome: 'done'|'cannot'|'replied'|'interrupted'|'none', note: string }}
 */
function readUserActionResult(output) {
  const text = typeof output === 'string' ? output.trim() : '';
  if (!text) return { outcome: 'none', note: '' };
  if (DONE.test(text)) {
    const m = DONE_NOTE.exec(text);
    return { outcome: 'done', note: m ? m[1].trim() : '' };
  }
  const cannot = CANNOT.exec(text);
  if (cannot) return { outcome: 'cannot', note: (cannot[1] || '').trim() };
  if (CANNOT_LOOSE.test(text)) return { outcome: 'cannot', note: '' };
  if (isRepliedInChat(text)) return { outcome: 'replied', note: '' };
  if (INTERRUPTED.test(text)) return { outcome: 'interrupted', note: '' };
  return { outcome: 'none', note: '' };
}

module.exports = { USER_ACTION_TOOL, isUserActionTool, cannotMessage, readUserActionResult };
