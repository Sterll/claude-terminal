// A replay puts the images of a question's answer back with that question:
// the CLI records them as an attachment line, or as a user line when the turn
// ended before it could hand them over.

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-history-question-images-'));

jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), removeHandler: jest.fn() } }));
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => global.__CT_TMP_HOME__ }));
global.__CT_TMP_HOME__ = TMP_HOME;

const { loadSessionHistory } = require('../../src/main/ipc/claude.ipc');
const { questionImagesText } = require('../../src/shared/question-images');

const PROJECT_PATH = '/tmp/question-images-project';
const SESSION_ID = 'bbbbbbbb-cccc-dddd-eeee-000000000001';
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } };
const content = [{ type: 'text', text: questionImagesText('toolu_q', 1) }, image];

afterAll(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

async function replay(line, options) {
  const dir = path.join(TMP_HOME, '.claude', 'projects', PROJECT_PATH.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }, line];
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return (await loadSessionHistory(PROJECT_PATH, SESSION_ID, options)).messages;
}

const expected = { role: 'question_images', toolUseId: 'toolu_q', images: [{ base64: 'QUJD', mediaType: 'image/png' }] };

test.each([
  ['the attachment the CLI writes', { type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: content } }],
  ['a plain user line', { type: 'user', uuid: 'q1', message: { role: 'user', content } }],
])('%s comes back as the images of its question', async (_name, line) => {
  for (const options of [undefined, { limit: 0 }]) {
    const messages = await replay(line, options);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject(expected);
  }
});

test('any other queued message is a message, not the images of a question', async () => {
  const messages = await replay({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'and then this' } });
  expect(messages.map((m) => [m.role, m.text])).toEqual([['user', 'go'], ['user', 'and then this']]);
});

test('questions answered in the chat come back with the ones answered on the card', async () => {
  const toolUseResult = { answers: { 'A?': 'yes' }, annotations: { 'B?': { unanswered: 'replied_in_chat' } } };
  const [, answer] = await replay({ type: 'user', uuid: 'r1', toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'x' }] } });
  expect(answer).toMatchObject({ role: 'tool_result', answers: { 'A?': 'yes' }, repliedInChat: ['B?'] });
});
