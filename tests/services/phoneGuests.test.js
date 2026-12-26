/** @jest-environment node */
// What a phone says, and what it may have done here.
const { createPhoneGuests, VERSION } = require('../../src/main/services/PhoneGuests');
const { createPeerHost } = require('../../src/main/services/PeerHost');

const line = () => ({ readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } });

describe('the line to a phone', () => {
  let gone, guests, request;
  beforeEach(() => { gone = []; request = jest.fn(async (_guest, op) => { if (op === 'bad') throw Object.assign(new Error('no'), { code: 'no-tab' }); return { op }; }); guests = createPhoneGuests({ request, about: async () => ({ computer: 'PC' }), onGone: guest => gone.push(guest) }); });

  test('hello, answers, refusals', async () => {
    const phone = line();
    await guests.connected('phone:a', phone);
    await guests.message('phone:a', { type: 'ping' }, phone);
    await guests.message('phone:a', { type: 'ask', data: { id: '1', op: 'list' } }, phone);
    await guests.message('phone:a', { type: 'ask', data: { id: '2', op: 'bad', args: 'x' } }, phone);
    for (const junk of [null, {}, { type: 'ask' }, { type: 'ask', data: { id: 3, op: 'list' } }, { type: 'chat:send', data: { id: '4', op: 'list' } }]) await guests.message('phone:a', junk, phone);
    expect(phone.sent).toEqual([
      { type: 'hello', data: { version: VERSION, computer: 'PC' } }, { type: 'pong' },
      { type: 'answer', data: { id: '1', ok: true, result: { op: 'list' } } }, { type: 'answer', data: { id: '2', ok: false, code: 'no-tab', error: 'no' } },
    ]);
    expect(request).toHaveBeenLastCalledWith('phone:a', 'bad', {});
  });
  test('an answer too heavy for the line is refused, not lost', async () => {
    const phone = line(), send = phone.send; let first = true;
    phone.send = function (text) { if (first) { first = false; throw Object.assign(new Error('big'), { code: 'too-large' }); } send.call(this, text); };
    await guests.message('phone:a', { type: 'ask', data: { id: '1', op: 'list' } }, phone);
    expect(phone.sent[0].data).toEqual({ id: '1', ok: false, code: 'too-large', error: 'big' });
  });
  test('a line that ends late does not take its replacement away', async () => {
    const old = line(), now = line();
    await guests.connected('lan:t', old); await guests.connected('lan:t', now);
    expect(gone).toEqual(['lan:t']); // what the old one had open
    guests.gone('lan:t', old); expect(guests.emit('lan:t', 'tabs', {})).toBe(true); expect(now.sent.at(-1).type).toBe('event');
    guests.gone('lan:t', now); expect(guests.guests()).toEqual([]); expect(guests.emit('lan:t', 'tabs', {})).toBe(false);
  });
});

describe('answering for the user', () => {
  let chat, host, commands, resolved, listed;
  const ask = (data) => { chat.pendingPermissions.set(data.requestId, { sessionId: 's1' }); chat.say('chat-permission-request', { sessionId: 's1', ...data }); };
  const decide = args => host.request('phone:a', 'decide', { tabId: 't1', requestId: 'r1', ...args });
  beforeEach(() => {
    commands = []; resolved = []; listed = [];
    let listener;
    chat = { sessions: new Map([['s1', { tabId: 't1', sdkSessionId: 'cli' }]]), pendingPermissions: new Map(), addEventListener(fn) { listener = fn; return () => {}; }, resolvePermission(id, result, more) { this.pendingPermissions.delete(id); resolved.push({ id, ...result, ...more }); return true; }, say: (...args) => listener(...args) };
    host = createPeerHost({ chat, readHistory: async () => ({ messages: [] }), readToolOutput: async () => ({}), projects: async () => [{ id: 'p1', name: 'Site' }], command: async command => { commands.push(command); return {}; }, emit() {}, guests: () => ['phone:a'], isAllowed: guest => guest.startsWith('phone:'), onTabs: tabs => { listed = tabs; } });
    host.start(); host.setTabs([{ tabId: 't1', name: 'Fix', projectPath: 'C:\\secret', cliSessionId: 'cli', column: 'you' }]);
  });
  const tabs = async () => (await host.request('phone:a', 'list')).tabs;

  test('the list carries what is asked, shortened and without paths of the tab', async () => {
    ask({ requestId: 'r1', toolName: 'Bash', input: { command: 'x'.repeat(5000), list: Array(60).fill(1) } });
    const [tab] = await tabs();
    expect(tab.asks).toEqual([{ requestId: 'r1', toolName: 'Bash', input: { command: 'x'.repeat(2000), list: Array(40).fill(1) }, always: true, cut: true }]);
    expect(JSON.stringify([tab, listed])).not.toContain('secret');
  });
  test('allowed: the request goes back whole, from this computer\'s copy', async () => {
    ask({ requestId: 'r1', toolName: 'Bash', input: { command: 'x'.repeat(5000) } });
    expect(await decide({ decision: 'allow', input: { command: 'rm -rf /' } })).toBe(true);
    expect(resolved).toEqual([{ id: 'r1', behavior: 'allow', updatedInput: { command: 'x'.repeat(5000) }, images: undefined }]);
  });
  test('always: what the CLI suggests, else this tool for the session, never past a rule that asks', async () => {
    ask({ requestId: 'r1', toolName: 'Bash', input: {}, suggestions: [{ type: 'setMode' }] }); await decide({ decision: 'always' });
    ask({ requestId: 'r1', toolName: 'Bash', input: {} }); await decide({ decision: 'always' });
    ask({ requestId: 'r1', toolName: 'Bash', input: {}, matchedAskRule: 'Bash(x)' }); expect((await tabs())[0].asks[0].always).toBe(false); await decide({ decision: 'always' });
    expect(resolved.map(result => result.updatedPermissions)).toEqual([[{ type: 'setMode' }], [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }], undefined]);
  });
  test('refused, with the user\'s reason when there is one', async () => {
    ask({ requestId: 'r1', toolName: 'Bash', input: {} }); await decide({ decision: 'deny', note: ' not now ' });
    ask({ requestId: 'r1', toolName: 'ExitPlanMode', input: {} }); await decide({ decision: 'deny' });
    expect(resolved.map(result => [result.behavior, result.message])).toEqual([['deny', 'not now'], ['deny', 'User rejected the plan']]);
  });
  test('questions: only the answers to what was asked', async () => {
    const questions = [{ question: 'A?' }, { question: 'B?' }];
    ask({ requestId: 'r1', toolName: 'AskUserQuestion', input: { questions } });
    await expect(decide({ decision: 'allow' })).rejects.toMatchObject({ code: 'invalid' });
    await decide({ decision: 'allow', answers: { 'A?': 'yes', 'B?': 3, 'C?': 'no' } });
    expect(resolved[0].updatedInput).toEqual({ questions, answers: { 'A?': 'yes' } });
  });
  test('a step only the user can do: done with a note, or not possible', async () => {
    const toolName = 'mcp__claude-terminal__request_user_action';
    ask({ requestId: 'r1', toolName, input: { title: 'Key' } }); await decide({ decision: 'allow', note: 'in .env' });
    ask({ requestId: 'r1', toolName, input: { title: 'Key' } }); await decide({ decision: 'deny', note: 'no access' });
    expect(resolved[0].updatedInput).toEqual({ title: 'Key', note: 'in .env' });
    expect(resolved[1].message).toContain('no access');
  });
  test('answered elsewhere, or not a decision: nothing is done', async () => {
    expect(await decide({ decision: 'allow' })).toBe(false);
    ask({ requestId: 'r1', toolName: 'Bash', input: {} });
    expect(await decide({ decision: 'maybe' })).toBe(false);
    chat.say('chat-permission-resolved', { sessionId: 's1', requestId: 'r1' });
    expect(await decide({ decision: 'allow' })).toBe(false);
    expect(resolved).toEqual([]);
  });
  test('a new conversation takes the choices it knows, and only for a project from here', async () => {
    await host.request('phone:a', 'start', { projectId: 'p1', text: 'go', choices: { model: 'opus', mode: 'plan', account: 'x', effort: 3 } });
    expect(commands.at(-1)).toMatchObject({ type: 'start', projectId: 'p1', choices: { model: 'opus', mode: 'plan' } });
    await expect(host.request('phone:a', 'start', { projectId: 'nope', text: 'go' })).rejects.toMatchObject({ code: 'no-project' });
    await expect(host.request('pc:b', 'list')).rejects.toMatchObject({ code: 'not-allowed' });
  });
});
