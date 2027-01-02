const { createAwayGuard } = require('../../src/main/services/AwayGuard');
const { createUserWaitGuard } = require('../../src/main/services/UserWaitGuard');
const { readAside } = require('../../src/shared/away');

const question = (...texts) => ({ tool_name: 'AskUserQuestion', tool_input: { questions: texts.map((q) => ({ question: q, header: 'h', options: [] })) } });
const action = (title) => ({ tool_name: 'mcp__claude-terminal__request_user_action', tool_input: { title, steps: [] } });

describe('a session while the user is away', () => {
  let away, pilot, internal, ask, back, end;
  const reasonOf = (answer) => answer.hookSpecificOutput?.permissionDecisionReason || null;
  const stop = (text = 'All done.', extra = {}) => end({ last_assistant_message: text, ...extra });

  beforeEach(() => {
    away = true;
    pilot = false;
    internal = false;
    const guard = createAwayGuard({ isAway: () => away, waitsElsewhere: () => pilot });
    const hooks = guard.hooksFor(() => 'tab-1');
    const wait = createUserWaitGuard().hooks({ aside: guard.turnEnd(() => 'tab-1'), internal: () => internal });
    ask = (input) => hooks.PreToolUse.find((m) => new RegExp(m.matcher).test(input.tool_name)).hooks[0](input);
    back = (input = {}) => hooks.PostToolUse[0].hooks[0](input);
    end = wait.Stop[0].hooks[0];
  });

  it('puts its first question aside, then asks everything together', async () => {
    const answer = await ask(question('Which database?'));
    expect(answer.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(readAside(reasonOf(answer))).toBe('Which database?');
    expect(await ask(question('Which database?', 'Deploy?'))).toEqual({});
    // Asked and answered from a phone: the next one starts over.
    expect(reasonOf(await ask(question('Another one?')))).not.toBeNull();
  });

  it('does not let an action through because a question was put aside', async () => {
    await ask(question('Which database?'));
    expect(readAside(reasonOf(await ask(action('Create an API key'))))).toBe('Create an API key');
    expect(await ask(question('Which database?'))).toEqual({});
    expect(await ask(action('Create an API key'))).toEqual({});
  });

  it('is sent back once when it ends its turn without having asked', async () => {
    await ask(question('Which database?'));
    const sent = await stop();
    expect(sent).toMatchObject({ decision: 'block' });
    expect(sent.reason).toContain('- Which database?');
    expect(await ask(action('Sign in'))).toEqual({});
    await ask(question('Which database?'));
    expect(await stop('', { stop_hook_active: true })).toEqual({});
    expect(await stop()).toEqual({});
  });

  it('is asked again later when it stopped to wait on its own background work', async () => {
    await ask(question('Which database?'));
    await stop();
    await stop('', { stop_hook_active: true, background_tasks: [{ id: 'b1' }] });
    expect(await stop()).toMatchObject({ decision: 'block' });
    await stop('', { stop_hook_active: true });
    expect(await stop()).toEqual({});
  });

  it('asks at once a question it was sent back for writing in prose', async () => {
    expect(await stop('Should I deploy it?')).toMatchObject({ decision: 'block' });
    expect(await ask(question('Should I deploy it?'))).toEqual({});
  });

  it('never breaks into a turn the app runs on its own', async () => {
    await ask(question('Which database?'));
    internal = true;
    expect(await stop('The summary.')).toEqual({});
    internal = false;
    expect(await stop()).toMatchObject({ decision: 'block' });
  });

  it('hears that the user is back, once, and then asks freely', async () => {
    expect(await back()).toEqual({});
    await ask(question('Which database?'));
    expect(await back()).toEqual({});
    away = false;
    expect(await back({ agent_id: 'sub' })).toEqual({});
    expect((await back()).hookSpecificOutput.additionalContext).toContain('Which database?');
    expect(await back()).toEqual({});
    expect(await ask(question('Which database?'))).toEqual({});
    expect(await ask(question('And this?'))).toEqual({});
    expect(await stop()).toEqual({});
  });

  it('leaves to the pilot what goes through the pilot', async () => {
    pilot = true;
    expect(await ask(question('Which database?'))).toEqual({});
    expect(await stop()).toEqual({});
  });

  it('changes nothing while the user is here', async () => {
    away = false;
    expect(await ask(question('Which database?'))).toEqual({});
    expect(await stop()).toEqual({});
  });
});
