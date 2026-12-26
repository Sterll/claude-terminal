// Images attached to an answer reach the CLI before the answer does, so it
// hands both to the model in the same turn.

jest.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/mock/app' },
  BrowserWindow: { getAllWindows: () => [] },
}));
jest.mock('child_process', () => ({ exec: jest.fn(), execSync: jest.fn(), execFileSync: jest.fn(() => '') }));
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({}), { virtual: true });

const chatService = require('../../src/main/services/ChatService');
const { parseQuestionImagesText } = require('../../src/shared/question-images');

const IMAGE = { base64: 'QUJD', mediaType: 'image/png' };
const ANSWER = { behavior: 'allow', updatedInput: { questions: [], answers: { 'Which look?': 'this [Image 1]' } } };

describe('images attached to a question', () => {
  let order, requestId, written;

  function ask(toolName = 'AskUserQuestion') {
    const answered = chatService._handlePermission('s1', toolName, {}, { toolUseID: 'toolu_q' });
    answered.then(() => order.push({ answered: true }), () => {});
    return answered;
  }

  beforeEach(() => {
    order = [];
    chatService._send = jest.fn((channel, data) => { if (channel === 'chat-permission-request') requestId = data.requestId; });
    chatService.sessions.set('s1', { alwaysAllow: false, messageQueue: { push: (m) => order.push(m), written: () => new Promise((r) => { written = r; }) } });
  });
  afterEach(() => {
    chatService.sessions.delete('s1');
    chatService.pendingPermissions.clear();
  });

  test('go into the queue ahead of the answer, naming its tool call', async () => {
    const answered = ask();
    expect(chatService.resolvePermission(requestId, ANSWER, { images: [IMAGE] })).toBe(true);
    // The answer waits for the images to be written
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toHaveLength(1);
    written();
    await expect(answered).resolves.toBe(ANSWER);

    expect(order).toHaveLength(2);
    const [text, image] = order[0].message.content;
    expect(parseQuestionImagesText(text.text)).toEqual({ toolUseId: 'toolu_q', count: 1 });
    expect(image).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
    expect(order[0].uuid).toEqual(expect.any(String));
    expect(order[1]).toEqual({ answered: true });
  });

  test('an answer without images sends nothing more', async () => {
    const answered = ask();
    chatService.resolvePermission(requestId, ANSWER);
    await answered;
    expect(order).toEqual([{ answered: true }]);
  });

  test.each([
    ['ExitPlanMode', { behavior: 'deny', message: 'not that [Image 1]' }],
    ['Bash', { behavior: 'deny', message: 'not that [Image 1]' }],
    ['mcp__claude-terminal__request_user_action', { behavior: 'allow', updatedInput: { note: '[Image 1]' } }],
  ])('go with the reply to %s too, which is not called a question', async (tool, reply) => {
    const answered = ask(tool);
    chatService.resolvePermission(requestId, reply, { images: [IMAGE] });
    written();
    await expect(answered).resolves.toBe(reply);
    const { text } = order[0].message.content[0];
    expect(parseQuestionImagesText(text)).toEqual({ toolUseId: 'toolu_q', count: 1 });
    expect(text).not.toContain('question.');
  });

  test('a session closed while the images are written gets no answer', async () => {
    const answered = ask();
    chatService.resolvePermission(requestId, ANSWER, { images: [IMAGE] });
    chatService.sessions.delete('s1');
    written();
    await expect(answered).rejects.toThrow('Session closed');
  });

  test('nothing is sent for a question already settled', async () => {
    const question = ask();
    chatService.resolvePermission(requestId, ANSWER);
    expect(chatService.resolvePermission(requestId, ANSWER, { images: [IMAGE] })).toBe(false);
    await question;
    expect(order).toEqual([{ answered: true }]);
  });
});
