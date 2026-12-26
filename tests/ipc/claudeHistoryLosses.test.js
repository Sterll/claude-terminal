// What a transcript records in its own way, and a reopened conversation needs:
// failures, messages that came in during a turn, PDFs, cited files, warnings.

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-history-losses-'));

jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), removeHandler: jest.fn() } }));
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => global.__CT_TMP_HOME__ }));
global.__CT_TMP_HOME__ = TMP_HOME;

const { loadSessionHistory, parseSessionReplay } = require('../../src/main/ipc/claude.ipc');
const { toolOutcome, HANDLED_BY_APP } = require('../../src/shared/tool-outcome');

const PROJECT = '/tmp/history-losses';
const SID = 'bbbbbbbb-cccc-dddd-eeee-000000000002';
afterAll(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

const user = (content, more) => ({ type: 'user', uuid: `u${Math.random()}`, message: { role: 'user', content }, ...more });
const call = (id, name = 'Bash') => ({ type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
const result = (id, content, isError) => user([{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }]);
const queued = (prompt, more) => ({ type: 'attachment', uuid: 'q', attachment: { type: 'queued_command', commandMode: 'prompt', prompt, ...more } });

function write(lines) {
  const dir = path.join(TMP_HOME, '.claude', 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
const read = async (lines, options) => { write(lines); return (await loadSessionHistory(PROJECT, SID, options)).messages; };

test.each([
  [false, 'x', 'done'],
  [true, 'Exit code 1', 'failed'],
  [true, "The user doesn't want to proceed with this tool use.", 'refused'],
  [true, 'User denied this action', 'refused'],
  [true, '[Tool call interrupted: the session ended', 'stopped'],
  [true, `No scheduled jobs.\n${HANDLED_BY_APP}, so`, 'done'],
])('is_error %s, "%s" is %s', (isError, text, outcome) => expect(toolOutcome(isError, text)).toBe(outcome));

test('a failure is told from a success, in the chat and in Session Replay', async () => {
  const lines = [user('go'), call('a'), result('a', 'ok'), call('b'), result('b', 'Exit code 1', true)];
  for (const options of [undefined, { limit: 0 }]) {
    const results = (await read(lines, options)).filter((m) => m.role === 'tool_result');
    expect(results.map((m) => !!m.isError)).toEqual([false, true]);
  }
  const { steps } = await parseSessionReplay(PROJECT, SID);
  expect(steps.filter((s) => s.type === 'tool').map((s) => s.outcome)).toEqual([undefined, 'failed']);
});

test('the copies the CLI logs of its requests are not results', async () => {
  const messages = await read([user('go'), call('a'), result('a', 'ok'), { ...result('a', 'ok'), type: 'api-request-blob' }]);
  expect(messages.filter((m) => m.role === 'tool_result')).toHaveLength(1);
});

test('a message that came in during a turn is kept, and opens no turn', async () => {
  const lines = [
    user('go'), call('a'), result('a', 'ok'),
    queued('and this'),
    queued('<agent-message from="x">\nhi\n</agent-message>', { isMeta: true, origin: { kind: 'peer', from: 'x' } }),
    queued('done', { commandMode: 'task-notification' }),
    queued('reminder', { isMeta: true }),
    call('b'), result('b', 'ok'),
  ];
  const kept = (await read(lines, { limit: 0 })).filter((m) => m.midTurn);
  expect(kept.map((m) => m.text)).toEqual(['and this', '<agent-message from="x">\nhi\n</agent-message>']);
  expect(kept[0].uuid).toBeUndefined();
  // A page never opens on one: it would open in the middle of a turn.
  expect((await read(lines, { limit: 5 }))[0].role).toBe('tool_result');
  expect((await parseSessionReplay(PROJECT, SID)).steps.filter((s) => s.type === 'prompt').map((s) => s.text)).toContain('and this');
});

test('a PDF alone, a cited file and a warning come back', async () => {
  const messages = await read([
    user([{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QUJD' } }]),
    user([{ type: 'text', text: '[Context: a.js]\nWHOLE' }, { type: 'text', text: 'read it' }]),
    { type: 'system', subtype: 'informational', level: 'warning', content: 'Careful' },
    { type: 'system', subtype: 'informational', level: 'info', content: 'Chatter' },
  ]);
  expect(messages).toHaveLength(3);
  expect(messages[0]).toMatchObject({ role: 'user', text: '', documents: 1 });
  expect(messages[1]).toMatchObject({ typedText: 'read it', mentions: ['a.js'] });
  expect(messages[2]).toEqual({ role: 'notice', icon: 'warning', text: 'Careful' });
});
