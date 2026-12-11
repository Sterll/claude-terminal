'use strict';

/**
 * Which tab a call to another tab comes from.
 *
 * Every session of the app shares the Claude Terminal MCP server, so
 * `tab_send` and `terminal_create` cannot tell which session called them. An
 * SDK hook on each tab's session can: it adds the calling tab's id
 * (`callerTabId`) to the call's input on its way, and the tab tools pass it
 * on, so the receiving side can say which session wrote.
 *
 * The stamp changes the input only. It sets no permission decision, so the
 * call still goes through the session's permissions exactly as before. A
 * `callerTabId` the model wrote itself is replaced by the real one.
 *
 * A session in a terminal tab has no SDK hook, so its calls name no one. A
 * failure here never holds a session up: the call then goes as it was.
 */

/** The tools whose input names the calling tab. */
const MATCHER = '^mcp__.+__(tab_send|terminal_create)$';
const STAMPED_TOOL = new RegExp(MATCHER);

/** Changes the input, decides nothing: permissions stay the session's. */
const stamp = (updatedInput) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } });

function createSessionCallerStamp() {
  /**
   * The SDK hooks of one tab's session.
   * @param {() => { tabId?: string|null }} getCtx read at each call
   */
  function hooksFor(getCtx) {
    async function pre(input) {
      try {
        if (typeof input?.tool_name !== 'string' || !STAMPED_TOOL.test(input.tool_name)) return {};
        const tabId = getCtx()?.tabId;
        if (typeof tabId !== 'string' || !tabId) return {};
        const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
        return stamp({ ...toolInput, callerTabId: tabId });
      } catch (_) {
        return {};
      }
    }
    return { PreToolUse: [{ matcher: MATCHER, hooks: [pre] }] };
  }

  return { hooksFor };
}

module.exports = { createSessionCallerStamp, MATCHER };
