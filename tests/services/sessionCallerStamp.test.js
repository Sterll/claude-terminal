/**
 * A chat session's call to tab_send or terminal_create carries the tab it
 * comes from (src/main/services/SessionCallerStamp.js), since the shared MCP
 * server cannot tell its callers apart.
 */

const { createSessionCallerStamp, MATCHER } = require('../../src/main/services/SessionCallerStamp');

const pre = (tabId) => createSessionCallerStamp().hooksFor(() => ({ tabId })).PreToolUse[0].hooks[0];

describe('the calling tab, stamped on a message to another tab', () => {
  test('tab_send and terminal_create get the caller\'s tab, and nothing is decided for them', async () => {
    const hook = pre('t-12');
    const sent = await hook({ tool_name: 'mcp__claude-terminal__tab_send', tool_input: { tabId: 't-3', content: 'Go on' } });
    expect(sent).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { tabId: 't-3', content: 'Go on', callerTabId: 't-12' } } });
    // No permissionDecision: the call still goes through the session's permissions.
    expect(sent.hookSpecificOutput).not.toHaveProperty('permissionDecision');

    const created = await hook({ tool_name: 'mcp__claude-terminal__terminal_create', tool_input: { project: 'demo', mode: 'chat', prompt: 'Fix the export' } });
    expect(created.hookSpecificOutput.updatedInput).toEqual({ project: 'demo', mode: 'chat', prompt: 'Fix the export', callerTabId: 't-12' });
  });

  test('a caller the model wrote itself is replaced by the real one', async () => {
    const res = await pre('t-12')({ tool_name: 'mcp__claude-terminal__tab_send', tool_input: { tabId: 't-3', content: 'x', callerTabId: 't-99' } });
    expect(res.hookSpecificOutput.updatedInput.callerTabId).toBe('t-12');
  });

  test('any other tool, or a session without a tab, goes as it was', async () => {
    expect(await pre('t-12')({ tool_name: 'mcp__claude-terminal__tab_list', tool_input: {} })).toEqual({});
    expect(await pre('t-12')({ tool_name: 'Bash', tool_input: { command: 'ls' } })).toEqual({});
    expect(await pre(null)({ tool_name: 'mcp__claude-terminal__tab_send', tool_input: { tabId: 't-3', content: 'x' } })).toEqual({});
    expect(await pre('t-12')(null)).toEqual({});
  });

  test('its matcher only lets the two tools through', () => {
    const re = new RegExp(MATCHER);
    expect(re.test('mcp__claude-terminal__tab_send')).toBe(true);
    expect(re.test('mcp__claude-terminal__terminal_create')).toBe(true);
    expect(re.test('mcp__claude-terminal__tab_send_all')).toBe(false);
    expect(re.test('mcp__claude-terminal__terminal_send_command')).toBe(false);
  });
});
