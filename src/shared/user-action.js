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

const USER_ACTION_TOOL = 'request_user_action';

/** The full name the CLI gives the tool: `mcp__<server>__request_user_action`. */
const USER_ACTION_TOOL_NAME = /^mcp__.+__request_user_action$/;

/** Whether a tool name is that tool, whatever the MCP server was registered as. */
function isUserActionTool(toolName) {
  return typeof toolName === 'string' && USER_ACTION_TOOL_NAME.test(toolName);
}

module.exports = { USER_ACTION_TOOL, isUserActionTool };
