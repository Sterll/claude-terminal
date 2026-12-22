// A replayed conversation leaves out what the CLI took back.
//
// The live chat removes the messages a replacement names in `supersedes` (or
// a refusal fallback's notice names in `retracted_message_uuids`), so a replay
// that drew them would show a different conversation than the one the user
// had. Both readers are covered: the tail read backwards (the default window)
// and the forward read (`limit: 0`, and a fork's `until`).

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-history-superseded-'));

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() }
}));

jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: () => global.__CT_TMP_HOME__
}));

global.__CT_TMP_HOME__ = TMP_HOME;

const { loadSessionHistory } = require('../../src/main/ipc/claude.ipc');

const PROJECT_PATH = '/tmp/superseded-project';
const SESSION_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

function writeLines(lines) {
  const dir = path.join(TMP_HOME, '.claude', 'projects', PROJECT_PATH.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

const user = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const assistant = (uuid, content, extra = {}) => ({ type: 'assistant', uuid, message: { role: 'assistant', content }, ...extra });
const result = (uuid, toolUseId) => ({
  type: 'user', uuid,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'out' }] }
});

/** A refused attempt (text, a tool call and its result) replaced by a fallback answer. */
function refusedThenReplaced(replacementExtra) {
  return [
    user('u1', 'first question'),
    assistant('a1', [{ type: 'text', text: 'first answer' }]),
    user('u2', 'second question'),
    assistant('x1', [{ type: 'text', text: 'refused attempt' }]),
    assistant('x2', [{ type: 'tool_use', id: 't-x', name: 'Bash', input: { command: 'ls' } }]),
    result('xr', 't-x'),
    assistant('b1', [{ type: 'text', text: 'fallback answer' }], replacementExtra),
    user('u3', 'third question'),
    assistant('a3', [{ type: 'text', text: 'third answer' }]),
  ];
}

const texts = (messages) => messages.map((m) => m.text || m.toolUseId || m.role);

const EXPECTED = ['first question', 'first answer', 'second question', 'fallback answer', 'third question', 'third answer'];

describe('replaying a conversation with superseded messages', () => {
  test('the tail read leaves them out', async () => {
    writeLines(refusedThenReplaced({ supersedes: ['x1', 'x2', 'xr'] }));
    const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID);
    expect(texts(history.messages)).toEqual(EXPECTED);
    expect(history.total).toBe(EXPECTED.length);
    expect(history.truncated).toBe(false);
  });

  test('the forward read leaves them out and counts without them', async () => {
    writeLines(refusedThenReplaced({ supersedes: ['x1', 'x2', 'xr'] }));
    const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 0 });
    expect(texts(history.messages)).toEqual(EXPECTED);
    expect(history.total).toBe(EXPECTED.length);
  });

  test('a fork read up to a later message leaves them out too', async () => {
    writeLines(refusedThenReplaced({ supersedes: ['x1', 'x2', 'xr'] }));
    const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { until: 'u3' });
    expect(texts(history.messages)).toEqual(EXPECTED.slice(0, 5));
  });

  test("the CLI's own spelling and the fallback notice are honoured", async () => {
    const lines = refusedThenReplaced({ supersedesUuids: ['x1', 'x2'] });
    lines.splice(7, 0, { type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['x1', 'xr'] });
    writeLines(lines);
    for (const options of [{}, { limit: 0 }]) {
      const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID, options);
      expect(texts(history.messages)).toEqual(EXPECTED);
    }
  });

  test('a short window is counted without them', async () => {
    writeLines(refusedThenReplaced({ supersedes: ['x1', 'x2', 'xr'] }));
    // Four messages back from the end, realigned on a user turn. Counting the
    // three taken back would have stopped the window short of the second question.
    const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID, { limit: 4 });
    expect(texts(history.messages)).toEqual(EXPECTED.slice(2));
    expect(history.truncated).toBe(true);
  });

  test('a conversation without any is unchanged', async () => {
    writeLines(refusedThenReplaced({}));
    const history = await loadSessionHistory(PROJECT_PATH, SESSION_ID);
    expect(texts(history.messages)).toEqual([
      'first question', 'first answer', 'second question', 'refused attempt', 't-x', 't-x',
      'fallback answer', 'third question', 'third answer',
    ]);
  });
});
