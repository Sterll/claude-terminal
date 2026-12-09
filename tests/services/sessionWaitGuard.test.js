/**
 * How a chat session puts itself on hold until a date
 * (src/main/services/SessionWaitGuard.js): the `session_wait_until` call is
 * recorded for the calling conversation, and a turn ending on a date in prose
 * is sent back once to set the wait. The MCP side
 * (resources/mcp-servers/tools/session-wait.js) tells a recorded call from
 * one that came from outside a chat tab.
 */

const { createSessionWaitGuard, blockReason } = require('../../src/main/services/SessionWaitGuard');
const sessionWaitTool = require('../../resources/mcp-servers/tools/session-wait');

const TOOL = 'mcp__claude-terminal__session_wait_until';
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
const AT = new Date(2026, 11, 16, 9, 0).toISOString();

function setup({ ctx = { tabId: 't1', cwd: '/repo', projectId: 'p1', cliSessionId: 'conv-1' }, current = null, setResult = null } = {}) {
  const waits = {
    set: jest.fn(async (args) => setResult || { success: true, wait: { cliSessionId: args.cliSessionId, at: AT, auto: false } }),
    get: jest.fn(async () => current),
  };
  const guard = createSessionWaitGuard({ waits, now: () => NOW, log: () => {} });
  const hooks = guard.hooksFor(() => ctx);
  return { waits, pre: hooks.PreToolUse[0].hooks[0], stop: hooks.Stop[0].hooks[0], hooks };
}

describe('session_wait_until, called by a tab\'s session', () => {
  test('is recorded for the calling conversation and goes through marked recorded', async () => {
    const { waits, pre } = setup();
    const out = await pre({ tool_name: TOOL, tool_input: { until: '2026-12-16', reason: 'window closes', prompt: 'Review v2' } });
    expect(waits.set).toHaveBeenCalledWith({
      cliSessionId: 'conv-1', until: '2026-12-16', reason: 'window closes', prompt: 'Review v2', projectId: 'p1', cwd: '/repo', setBy: 'session',
    });
    expect(out.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { until: '2026-12-16', reason: 'window closes', prompt: 'Review v2', recorded: true, at: AT, auto: false },
    });
  });

  test('a date the store refuses is denied with what to send instead', async () => {
    const { pre } = setup({ setResult: { success: false, error: 'past' } });
    const out = await pre({ tool_name: TOOL, tool_input: { until: '2026-12-01' } });
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/already past/);
  });

  test('a conversation without an id yet records nothing', async () => {
    const { waits, pre } = setup({ ctx: { tabId: 't1' } });
    const out = await pre({ tool_name: TOOL, tool_input: { until: '2026-12-16' } });
    expect(waits.set).not.toHaveBeenCalled();
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  test('other tools pass untouched, and a failing store never holds the session up', async () => {
    const { pre, waits } = setup();
    expect(await pre({ tool_name: 'mcp__claude-terminal__notification_send', tool_input: {} })).toEqual({});
    waits.set.mockRejectedValueOnce(new Error('disk full'));
    expect(await pre({ tool_name: TOOL, tool_input: { until: '2026-12-16' } })).toEqual({});
  });
});

describe('a turn that ends on a date in prose', () => {
  const reply = 'Plus rien n\'est en cours de mon côté. La suite démarre le 16/12, avec la revue de la v2. Ma proposition de rappel tient toujours.';

  test('is sent back once to set the wait, naming the date', async () => {
    const { stop } = setup();
    const out = await stop({ last_assistant_message: reply });
    expect(out).toEqual({ decision: 'block', reason: blockReason(new Date(2026, 11, 16)) });
    expect(out.reason).toMatch(/2026-12-16/);
    expect(out.reason).toMatch(/session_wait_until/);
  });

  test('not on its second stop, nor once the conversation already waits', async () => {
    expect(await setup().stop({ last_assistant_message: reply, stop_hook_active: true })).toEqual({});
    expect(await setup({ current: { at: AT, dueAt: null } }).stop({ last_assistant_message: reply })).toEqual({});
    // A wait that already came due does not count: this is the next one.
    expect((await setup({ current: { at: AT, dueAt: 'x' } }).stop({ last_assistant_message: reply })).decision).toBe('block');
  });

  test('not when the date is behind, nor when UserWaitGuard sends the turn back for a question', async () => {
    const { stop } = setup();
    expect(await stop({ last_assistant_message: 'Déployé en production le 08/12 à 18:28 UTC.' })).toEqual({});
    expect(await stop({ last_assistant_message: 'La suite démarre le 16/12. On lance la revue ?' })).toEqual({});
  });

  test('a date is offered once per conversation: a deadline the work keeps naming is not sent back at every turn', async () => {
    const { stop } = setup();
    expect((await stop({ last_assistant_message: reply })).decision).toBe('block');
    // The next turn, after the session chose not to wait, names it again.
    expect(await stop({ last_assistant_message: 'Fixed the lint. The review is still on 16/12.' })).toEqual({});
    // Another date is still offered.
    expect((await stop({ last_assistant_message: 'Then the rollout starts on 18/12.' })).decision).toBe('block');
  });

  test('a score is not a date: "11/12 tests pass" is not the 11th of December', async () => {
    const { stop } = setup();
    expect(await stop({ last_assistant_message: 'All green now: 11/12 tests pass, the last one is skipped.' })).toEqual({});
    expect(await stop({ last_assistant_message: 'CI: 11/12 checks passed.' })).toEqual({});
  });

  test('only the last words count: a date in an earlier paragraph is not the next step', async () => {
    const { stop } = setup();
    const text = 'Planned for 2026-12-20 at first.\n\nThen we merged.\n\nAll done here.';
    expect(await stop({ last_assistant_message: text })).toEqual({});
  });
});

describe('the MCP tool', () => {
  test('a recorded call says when the conversation comes back, and how', async () => {
    const out = await sessionWaitTool.handle('session_wait_until', { until: '2026-12-16', recorded: true, at: AT, auto: false });
    expect(out.isError).toBeUndefined();
    expect(out.content[0].text).toMatch(/^Recorded: this conversation waits until 2026-12-16 09:00 \(local time\)\./);
    expect(out.content[0].text).toMatch(/card/);
    const auto = await sessionWaitTool.handle('session_wait_until', { until: '2026-12-16', recorded: true, at: AT, auto: true });
    expect(auto.content[0].text).toMatch(/sends your prompt/);
  });

  test('a call from outside a chat tab says nothing was recorded', async () => {
    const out = await sessionWaitTool.handle('session_wait_until', { until: '2026-12-16' });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/Nothing was recorded/);
    expect((await sessionWaitTool.handle('session_wait_until', {})).isError).toBe(true);
  });
});
