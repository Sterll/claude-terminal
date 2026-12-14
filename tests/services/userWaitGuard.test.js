/**
 * A chat session that waits on the user says so through a tool
 * (src/main/services/UserWaitGuard.js): `request_user_action` always reaches
 * the permission prompt, and a turn ending on a wait written in prose is sent
 * back once to ask it with the right tool. The MCP side
 * (resources/mcp-servers/tools/user-action.js) tells an answered call from
 * one nobody saw.
 */

const { createUserWaitGuard, waitsOnUser, PROMPT, BLOCK_REASON } = require('../../src/main/services/UserWaitGuard');
const { isUserActionTool } = require('../../src/shared/user-action');
const userAction = require('../../resources/mcp-servers/tools/user-action');

const TOOL = 'mcp__claude-terminal__request_user_action';

describe('what reads as waiting on the user', () => {
  test('a question at the end, in any of the shipped scripts', () => {
    expect(waitsOnUser('Done: the migration ran.\n\nWant me to open the PR?')).toBe('question');
    expect(waitsOnUser('Trois choses à trancher :\n1. Le nom ?\n2. La base ?\n\nJe m\'arrête là.')).toBe('question');
    expect(waitsOnUser('**On merge maintenant ?**')).toBe('question');
    expect(waitsOnUser('要我继续吗？')).toBe('question');
  });

  test('the next step handed to the user without a question mark', () => {
    expect(waitsOnUser('Crée la clé dans le dashboard Stripe, puis dis-moi quand c\'est fait.')).toBe('handoff');
    expect(waitsOnUser('Je délègue si tu dis OK.')).toBe('handoff');
    expect(waitsOnUser('Please run `npm login` and let me know.')).toBe('handoff');
    expect(waitsOnUser('Lance ceci de ton côté, puis j\'attends ton go :\n\n```bash\nnpm run seed\n```')).toBe('handoff');
  });

  test('a report that asks nothing, and question marks that ask nothing', () => {
    expect(waitsOnUser('The PR is merged and the session archived.')).toBeNull();
    expect(waitsOnUser('Fixed in `parse(a?.b)`, see https://x.test/run?id=4.\n\n```js\nconst y = a ? b : c;\n```')).toBeNull();
    expect(waitsOnUser('Rien à faire de ton côté : les tests confirment le correctif.')).toBeNull();
    expect(waitsOnUser('')).toBeNull();
    expect(waitsOnUser(undefined)).toBeNull();
  });

  test('only the end counts: a question answered earlier in the reply does not', () => {
    expect(waitsOnUser('Why did it fail? The cache was stale.\n\nI cleared it.\n\nThe build is green.\n\nAll merged.')).toBeNull();
  });
});

describe('the hooks of a tab session', () => {
  const { hooks } = createUserWaitGuard({ log: () => {} });
  const pre = hooks().PreToolUse[0].hooks[0];
  const stop = hooks().Stop[0].hooks[0];

  test('request_user_action always reaches the prompt, marked as shown', async () => {
    const res = await pre({ tool_name: TOOL, tool_input: { title: 'Create a key', instructions: 'Go to…' } });
    expect(res.hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      updatedInput: { title: 'Create a key', instructions: 'Go to…', shown: true },
    });
    expect(await pre({ tool_name: 'mcp__claude-terminal__project_list', tool_input: {} })).toEqual({});
    expect(await pre({ tool_name: 'Bash', tool_input: { command: 'ls' } })).toEqual({});
  });

  test('a turn ending on a prose wait is sent back once, with the way to ask it', async () => {
    const res = await stop({ stop_hook_active: false, last_assistant_message: 'On merge ?' });
    expect(res).toEqual({ decision: 'block', reason: BLOCK_REASON });
    expect(BLOCK_REASON).toMatch(/AskUserQuestion/);
    expect(BLOCK_REASON).toMatch(/request_user_action/);
    // A question another tab asks stays there: re-asking it is how the user answered twice.
    expect(BLOCK_REASON).toMatch(/another tab already puts to the user .*leave it to that tab, do not ask it again, and end your turn again without writing anything;/);
    // The second stop of the turn always ends it: no loop.
    expect(await stop({ stop_hook_active: true, last_assistant_message: 'On merge ?' })).toEqual({});
    expect(await stop({ stop_hook_active: false, last_assistant_message: 'Merged.' })).toEqual({});
    // An older CLI without the field: nothing to read, nothing done.
    expect(await stop({ stop_hook_active: false })).toEqual({});
  });

  test('the prompt names both tools', () => {
    expect(PROMPT).toMatch(/AskUserQuestion/);
    expect(PROMPT).toMatch(/request_user_action/);
    expect(PROMPT).not.toMatch(/—/);
    expect(BLOCK_REASON).not.toMatch(/—/);
  });
});

test('the tool is recognised whatever its server was registered as', () => {
  expect(isUserActionTool(TOOL)).toBe(true);
  expect(isUserActionTool('mcp__ct-dev__request_user_action')).toBe(true);
  expect(isUserActionTool('request_user_action')).toBe(false);
  expect(isUserActionTool('AskUserQuestion')).toBe(false);
  expect(isUserActionTool(null)).toBe(false);
});

describe('the MCP tool', () => {
  test('a call the user marked done says so, with their note', async () => {
    const res = await userAction.handle('request_user_action', { title: 'Create a key', instructions: '…', shown: true, note: 'Stored in .env as STRIPE_KEY' });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toMatch(/marked it done/);
    expect(res.content[0].text).toMatch(/STRIPE_KEY/);
  });

  test('a call nobody saw (a terminal tab, outside the app) says so', async () => {
    const res = await userAction.handle('request_user_action', { title: 'Create a key', instructions: '…' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Nobody was shown this/);
  });

  test('a call without a title is refused', async () => {
    expect((await userAction.handle('request_user_action', { instructions: 'x', shown: true })).isError).toBe(true);
  });
});

describe('the cron line of the prompt', () => {
  const { PROMPT, PROMPT_REMOTE } = require('../../src/main/services/UserWaitGuard');
  test('a tab session is told the app keeps its CronCreate jobs; a remote one, whose CLI keeps its own, is not', () => {
    expect(PROMPT).toMatch(/schedule it with CronCreate\. Claude Terminal keeps the job on disk/);
    expect(PROMPT_REMOTE).not.toMatch(/CronCreate/);
    expect(PROMPT_REMOTE).not.toMatch(/session_wait_until/);
  });
});
