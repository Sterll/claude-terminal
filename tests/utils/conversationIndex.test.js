/**
 * @jest-environment node
 *
 * The index behind the search across every past conversation
 * (src/main/utils/conversationIndex.js): what it keeps of a transcript and
 * what it leaves out, how it follows transcripts that grow, shrink or go, and
 * what a search answers.
 *
 * Real files throughout, in a throwaway home: it is a reader of files the CLI
 * writes, so a fake file system would test the fake.
 */

const realOs = require('os');
const fs = require('fs');
const path = require('path');

const mockHome = { dir: '' };
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome.dir }));

const { ConversationIndex, VERSION, MAX_MESSAGE_CHARS, _internals } = require('../../src/main/utils/conversationIndex');
const T = require('../helpers/transcripts');

const { user, claude, toolResult, queued } = T;
const DAY = 86400000;
const NOW = Date.parse('2026-06-15T12:00:00Z');

let home; let projectsRoot; let dataDir; let warnings;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'ct-conversation-index-'));
  mockHome.dir = home;
  projectsRoot = path.join(home, '.claude', 'projects');
  dataDir = path.join(home, '.claude-terminal');
  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  warnings = [];
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const indexDir = () => path.join(dataDir, 'search-index');
const open = () => new ConversationIndex({ projectsRoot, dataDir, warn: (w) => warnings.push(w) });
const cwdOf = (name) => path.join(home, 'code', name);
const write = (name, sessionId, lines) => T.write(projectsRoot, cwdOf(name), sessionId, lines);
const setProjects = (...names) => fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({
  projects: names.map((n) => (typeof n === 'string' ? { id: `p-${n}`, name: n, path: cwdOf(n) } : n)),
}));
const ids = (answer) => answer.conversations.map((c) => c.sessionId);
const textOf = (excerpt) => excerpt.parts.map((p) => p.text).join('');
const find = (index, query, more = {}) => index.search({ query, now: NOW, ...more });

/** Every message the index keeps of one transcript, as `role: text`. */
async function kept(lines) {
  write('shop', 's1', lines);
  const index = open();
  await index.sync();
  const extract = fs.readdirSync(indexDir()).find((f) => f.endsWith('.jsonl'));
  if (!extract) return [];
  return fs.readFileSync(path.join(indexDir(), extract), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).map(([, role, , text]) => `${role}: ${text}`);
}

describe('what is kept of a transcript', () => {
  test('what the user typed and what was answered in prose, nothing else', async () => {
    expect(await kept([
      { type: 'mode', mode: 'default' },
      user('Add an idempotency key'),
      claude([{ type: 'thinking', thinking: 'secret thought' }, { type: 'text', text: 'I will look first.' }]),
      claude([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat secret-command' } }]),
      toolResult('secret output "type":"user" and more'),
      user([{ type: 'image', source: { type: 'base64', data: 'QUJD' } }, { type: 'text', text: 'like this drawing' }]),
      claude('Done.'),
    ])).toEqual([
      'user: Add an idempotency key',
      'assistant: I will look first.',
      'user: like this drawing',
      'assistant: Done.',
    ]);
  });

  test('a subagent, the plumbing of the CLI and its reminders are not what anybody said', async () => {
    expect(await kept([
      user('visible <system-reminder>injected words</system-reminder>'),
      user('the subagent brief', NOW, { isSidechain: true }),
      claude('the subagent answer', NOW, { isSidechain: true }),
      user('a caveat', NOW, { isMeta: true }),
      user('the summary of a compaction', NOW, { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
      user('<system-reminder>only a reminder</system-reminder>'),
      user('<task-notification>a task ended</task-notification>'),
      user('<local-command-stdout>printed by a command</local-command-stdout>'),
      user('[Request interrupted by user for tool use]'),
      claude('API Error: 500', NOW, { isApiErrorMessage: true }),
    ])).toEqual(['user: visible']);
  });

  test('a slash command is what was typed, and a mention is not the file it resolved to', async () => {
    expect(await kept([
      user('<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>the webhook</command-args>'),
      user([{ type: 'text', text: '[Context: @file src/pay.js]\nwhole content of the file' }, { type: 'text', text: 'explain this' }]),
      user('<bash-input>npm test</bash-input>'),
    ])).toEqual(['user: /review the webhook', 'user: explain this', 'user: npm test']);
  });

  test('a message sent during a turn is one, a notice queued the same way is not', async () => {
    expect(await kept([
      queued('and rename the column'),
      queued([{ type: 'text', text: 'with a picture' }]),
      queued('a task ended', NOW, { commandMode: 'task-notification' }),
    ])).toEqual(['user: and rename the column', 'user: with a picture']);
  });

  test('what the CLI took back is not found any more', async () => {
    const refused = claude('the refused answer');
    expect(await kept([
      user('go on'), refused, claude('the answer that stands', NOW, { supersedes: [refused.uuid] }),
    ])).toEqual(['user: go on', 'assistant: the answer that stands']);
  });

  // Built by the modules that send them, so a change there fails here
  test('the app\'s own messages: its requests are dropped, what people said in them is kept', async () => {
    const { buildHandoffRequest, buildHandoffSeed } = require('../../src/renderer/ui/components/chat/contextHandoff');
    const { IDLE_COMPACT_COMMAND } = require('../../src/renderer/ui/components/chat/idleCompact');
    const { formatMessage } = require('../../src/renderer/ui/components/chat/sessionMessages');
    const { formatReport } = require('../../src/renderer/ui/components/chat/relayedReports');
    const { answerText } = require('../../src/renderer/ui/components/chat/interruptedQuestion');
    const { questionImagesText } = require('../../src/shared/question-images');

    const messages = await kept([
      ...['context', 'account', 'idle'].map((reason) => user(buildHandoffRequest(300000, { reason }))),
      user(IDLE_COMPACT_COMMAND),
      user([{ type: 'text', text: questionImagesText('toolu_1', 2) }]),
      user(buildHandoffSeed({ text: 'carry on with the refund', summary: 'The whole summary', previousSessionId: 'abc', tokens: 300000 })),
      user(formatMessage({ text: 'Rebase on main first', from: 'Checkout review', tab: 'tab-1' })),
      user(formatReport({ kind: 'done', from: 'Refund worker', tab: 'tab-2', lines: ['The refund landed'] })),
      user(answerText({ 'Which table?': 'The old one' })),
    ]);
    expect(messages).toEqual([
      'user: carry on with the refund',
      'session: Rebase on main first',
      'session: The refund landed',
      'user: Which table?\nThe old one',
    ]);
  });

  test('the app\'s own one-shot sessions are not conversations', async () => {
    write('shop', 'naming', [user('Title for: "payment idempotency"'), claude('Payment idempotency')]);
    write('shop', 'naming2', [user('Title for these messages, oldest first:\n1. "payment"'), claude('Payment')]);
    write('shop', 'brief', [user('The session transcript, condensed: what the user wrote, what Claude replied, and one line per tool call.\npayment'), claude('{"about":"payment"}')]);
    write('shop', 'recap', [user('User requests: payment\nTools used: Edit\nDuration: 5 min'), claude('- payment')]);
    write('shop', 'real', [user('payment bug'), claude('fixed the payment')]);
    const index = open();
    await index.sync();
    expect(ids(find(index, 'payment'))).toEqual(['real']);
  });

  test('a message of several megabytes is kept up to a limit, and does not stop what follows', async () => {
    const big = `needle at the start ${'x'.repeat(9 * 1024 * 1024)} needle at the end`;
    write('shop', 's1', [user(big), toolResult('y'.repeat(6 * 1024 * 1024)), claude('after the big one')]);
    const index = open();
    await index.sync();
    expect(find(index, 'needle start').total).toBe(1);
    expect(find(index, '"at the end"').total).toBe(0);
    expect(find(index, 'after big').total).toBe(1);
    const [extract] = fs.readdirSync(indexDir()).filter((f) => f.endsWith('.jsonl'));
    expect(fs.statSync(path.join(indexDir(), extract)).size).toBeLessThan(MAX_MESSAGE_CHARS + 2000);
  });

  test('a line that is not JSON is passed over', async () => {
    expect(await kept([user('before'), '{"type":"user","message":{"role":"us', user('after')])).toEqual(['user: before', 'user: after']);
  });

  test('a tool result is not even parsed: they are most of the bytes', () => {
    const parse = jest.spyOn(JSON, 'parse');
    try {
      const line = Buffer.from(JSON.stringify(toolResult('output')));
      _internals.readLine(line, _internals.newEntry('d/s.jsonl'), { messages: [], dir: 'd', changed: false });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});

describe('following the transcripts', () => {
  test('a last line still being written is read once it is whole', async () => {
    const file = write('shop', 's1', [user('first words')]);
    const line = JSON.stringify(claude('the unfinished answer'));
    fs.appendFileSync(file, line.slice(0, 120));
    const index = open();
    await index.sync();
    expect(find(index, 'first').total).toBe(1);
    expect(find(index, 'unfinished').total).toBe(0);

    fs.appendFileSync(file, `${line.slice(120)}\n`);
    expect((await index.sync()).changed).toBe(1);
    expect(find(index, 'unfinished').total).toBe(1);
  });

  test('what was appended is read from where the last read stopped, by the next start too', async () => {
    const file = write('shop', 's1', [user('first words')]);
    await open().sync();
    const before = fs.statSync(file).size;
    T.append(file, [claude('second words')]);

    const index = open();
    expect(index.isNew).toBe(false);
    const read = jest.spyOn(fs, 'readSync');
    try {
      expect((await index.sync()).changed).toBe(1);
      // The mark before the offset, then only what was added, then its own mark
      const positions = read.mock.calls.filter(([, , , length]) => length > 256).map(([, , , , position]) => position);
      for (const position of positions) expect(position).toBeGreaterThanOrEqual(before);
      expect(read.mock.calls.every(([, , , , position]) => position > 0 || before <= 256)).toBe(true);
    } finally {
      read.mockRestore();
    }
    const answer = find(index, 'words');
    expect(answer.messages).toBe(2);
  });

  test('nothing new costs no read at all', async () => {
    write('shop', 's1', [user('first words')]);
    await open().sync();
    const index = open();
    const read = jest.spyOn(fs, 'openSync');
    try {
      expect((await index.sync()).changed).toBe(0);
      expect(read.mock.calls.filter(([file]) => String(file).startsWith(projectsRoot))).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  test('a transcript that shrank is read again from its start', async () => {
    const file = write('shop', 's1', [user('first words'), claude('a long answer that will be gone')]);
    const index = open();
    await index.sync();
    fs.writeFileSync(file, T.toText([user('only this')]));
    await index.sync();
    expect(find(index, 'gone').total).toBe(0);
    expect(find(index, 'words').total).toBe(0);
    expect(find(index, 'only this').total).toBe(1);
  });

  test('another file under the same name, longer than the first, is read again too', async () => {
    const file = write('shop', 's1', [user('first words')]);
    const index = open();
    await index.sync();
    fs.writeFileSync(file, T.toText([user('replaced from the start'), claude('and longer than what was there before')]));
    await index.sync();
    expect(find(index, 'first').total).toBe(0);
    expect(find(index, 'replaced').total).toBe(1);
    expect(find(index, 'longer').total).toBe(1);
  });

  test('a deleted transcript leaves the index, and its extract goes', async () => {
    const file = write('shop', 's1', [user('first words')]);
    write('shop', 's2', [user('other words')]);
    const index = open();
    await index.sync();
    fs.rmSync(file);
    // At once in the answers, before any sync
    expect(ids(find(index, 'words'))).toEqual(['s2']);
    expect((await index.sync()).changed).toBe(1);
    expect(fs.readdirSync(indexDir()).filter((f) => f.endsWith('.jsonl'))).toHaveLength(1);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(indexDir(), 'manifest.json'), 'utf8')).files)).toHaveLength(1);
  });

  test('transcripts that cannot be listed empty nothing', async () => {
    write('shop', 's1', [user('first words')]);
    const index = open();
    await index.sync();
    const list = jest.spyOn(fs, 'readdirSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    await expect(index.sync()).rejects.toThrow('denied');
    list.mockRestore();
    expect(find(index, 'words').total).toBe(1);
  });

  test('a manifest that is unreadable, or of another version, is built again', async () => {
    write('shop', 's1', [user('first words')]);
    await open().sync();
    const manifest = path.join(indexDir(), 'manifest.json');
    for (const text of ['{"version":1,"files":{"a', JSON.stringify({ version: VERSION + 1, files: { x: {} } }), '[]']) {
      fs.writeFileSync(manifest, text);
      const index = open();
      expect(index.isNew).toBe(true);
      await index.sync();
      expect(find(index, 'words').total).toBe(1);
      expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).version).toBe(VERSION);
    }
  });

  test('a damaged or missing extract is read again from its transcript', async () => {
    write('shop', 's1', [user('first words'), claude('second words')]);
    for (const damage of [(f) => fs.writeFileSync(f, '["u","user",1,"first wo'), (f) => fs.rmSync(f)]) {
      await open().sync();
      damage(path.join(indexDir(), fs.readdirSync(indexDir()).find((f) => f.endsWith('.jsonl'))));
      const index = open();
      expect(find(index, 'words').total).toBe(0);
      await index.sync();
      expect(find(index, 'words').messages).toBe(2);
    }
  });

  test('an extract ahead of its manifest is not counted twice', async () => {
    const file = write('shop', 's1', [user('first words')]);
    await open().sync();
    const manifest = path.join(indexDir(), 'manifest.json');
    const stopped = fs.readFileSync(manifest);
    T.append(file, [claude('second words')]);
    await open().sync();
    fs.writeFileSync(manifest, stopped); // the app ended between the two writes
    const index = open();
    await index.sync();
    expect(find(index, 'words').messages).toBe(2);
  });

  test('only its own directory is written to, and no temporary file stays', async () => {
    write('shop', 's1', [user('first words')]);
    setProjects('shop');
    const before = fs.readdirSync(dataDir);
    const index = open();
    await index.sync();
    find(index, 'words');
    expect(fs.readdirSync(dataDir).sort()).toEqual([...before, 'search-index'].sort());
    expect(fs.readdirSync(indexDir()).filter((f) => !/^(manifest\.json|[0-9a-f]+\.jsonl)$/.test(f))).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('says how far a build is, and gives way between chunks', async () => {
    write('shop', 's1', [user('a')]);
    write('shop', 's2', [user('b')]);
    const said = [];
    const breathe = jest.fn(async () => {});
    await open().sync({ onProgress: (p) => said.push({ ...p }), breathe });
    expect(said[0]).toMatchObject({ done: 0, total: 2, bytesDone: 0 });
    const last = said[said.length - 1];
    expect(last).toMatchObject({ done: 2, total: 2 });
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(breathe).toHaveBeenCalledTimes(2);
  });

  test('a search during a build answers with what is indexed so far, the newest conversations first', async () => {
    const older = write('shop', 'old', [user('same words')]);
    write('shop', 'new', [user('same words')]);
    fs.utimesSync(older, new Date(NOW - DAY), new Date(NOW - DAY));
    const index = open();
    const answers = [];
    await index.sync({ breathe: async () => { answers.push(ids(find(index, 'words'))); } });
    // While the first is read, then while the second is
    expect(answers).toEqual([[], ['new']]);
    expect(find(index, 'words').total).toBe(2);
  });

  test('no transcripts at all is an empty answer, not an error', async () => {
    fs.rmSync(projectsRoot, { recursive: true });
    const index = open();
    expect(await index.sync()).toEqual({ changed: 0 });
    expect(find(index, 'words')).toMatchObject({ conversations: [], total: 0 });
  });
});

describe('what a search answers', () => {
  test('conversations, those with the most matching messages first, then the latest', async () => {
    write('shop', 'one-old', [user('webhook', NOW - 5 * DAY)]);
    write('shop', 'one-new', [user('webhook', NOW - DAY)]);
    write('shop', 'three', [user('webhook', NOW - 9 * DAY), claude('the webhook', NOW - 9 * DAY), claude('webhook again', NOW - 9 * DAY)]);
    write('shop', 'none', [user('nothing of it', NOW)]);
    const index = open();
    await index.sync();
    const answer = find(index, 'webhook');
    expect(ids(answer)).toEqual(['three', 'one-new', 'one-old']);
    expect(answer).toMatchObject({ total: 3, messages: 5, terms: ['webhook'] });
    expect(answer.conversations[0]).toMatchObject({ matches: 3, at: NOW - 9 * DAY });
  });

  test('every word within one message, not across the conversation', async () => {
    write('shop', 'split', [user('the webhook'), claude('the retry')]);
    write('shop', 'whole', [claude('the webhook has a retry')]);
    const index = open();
    await index.sync();
    expect(ids(find(index, 'webhook retry'))).toEqual(['whole']);
  });

  test('up to three excerpts, the passages where the words are together before the others', async () => {
    const apart = `webhook ${'filler '.repeat(60)} retry`;
    const lines = [claude('webhook retry, together', NOW - DAY), ...Array.from({ length: 4 }, (_, i) => claude(`${apart} ${i}`, NOW - DAY + i))];
    write('shop', 's1', lines);
    const index = open();
    await index.sync();
    const [found] = find(index, 'webhook retry').conversations;
    expect(found.matches).toBe(5);
    expect(found.excerpts).toHaveLength(3);
    expect(textOf(found.excerpts[0])).toBe('webhook retry, together');
    expect(found.excerpts[0]).toMatchObject({ uuid: lines[0].uuid, role: 'assistant', at: NOW - DAY });
    expect(found.excerpts[0].parts.filter((p) => p.hit).map((p) => p.text)).toEqual(['webhook', 'retry']);
  });

  test('only one project, and its worktrees with it', async () => {
    setProjects('shop', 'site');
    const worktree = path.join(home, 'code', 'shop-fix');
    fs.mkdirSync(path.join(cwdOf('shop'), '.git', 'worktrees', 'shop-fix'), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(cwdOf('shop'), '.git', 'worktrees', 'shop-fix', 'gitdir'), `${path.join(worktree, '.git')}\n`);
    write('shop', 'in-shop', [user('webhook')]);
    write('shop-fix', 'in-worktree', [user('webhook')]);
    write('site', 'in-site', [user('webhook')]);
    write('elsewhere', 'nowhere', [user('webhook', NOW, { cwd: cwdOf('elsewhere') })]);
    const index = open();
    await index.sync();
    expect(ids(find(index, 'webhook')).sort()).toEqual(['in-shop', 'in-site', 'in-worktree', 'nowhere']);
    const inShop = find(index, 'webhook', { projectId: 'p-shop' });
    expect(ids(inShop).sort()).toEqual(['in-shop', 'in-worktree']);
    expect(inShop.conversations.find((c) => c.sessionId === 'in-worktree')).toMatchObject({ projectId: 'p-shop', projectName: 'shop', cwd: worktree, worktree: 'shop-fix' });
    expect(find(index, 'webhook', { projectId: 'p-unknown' }).total).toBe(0);
  });

  test('a conversation outside every project says where it ran, and whether that is still there', async () => {
    write('gone', 's1', [user('webhook', NOW, { cwd: cwdOf('gone') })]);
    write('here', 's2', [user('webhook', NOW, { cwd: cwdOf('here') })]);
    fs.mkdirSync(cwdOf('here'), { recursive: true });
    const index = open();
    await index.sync();
    const byId = Object.fromEntries(find(index, 'webhook').conversations.map((c) => [c.sessionId, c]));
    expect(byId.s1).toMatchObject({ projectId: null, projectName: 'gone', cwd: cwdOf('gone'), folderExists: false });
    expect(byId.s2).toMatchObject({ projectId: null, projectName: 'here', folderExists: true });
  });

  test('a project added since the last search is known at once', async () => {
    write('shop', 's1', [user('webhook')]);
    setProjects();
    const index = open();
    await index.sync();
    expect(find(index, 'webhook', { projectId: 'p-shop' }).total).toBe(0);
    setProjects('shop');
    const file = path.join(dataDir, 'projects.json');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    expect(find(index, 'webhook', { projectId: 'p-shop' }).total).toBe(1);

    // Caught while it is being written: what was known stays known
    fs.writeFileSync(file, '{"projects":[{"id":');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 4000));
    expect(find(index, 'webhook', { projectId: 'p-shop' }).total).toBe(1);
  });

  test('a remote project owns no transcript of this computer', async () => {
    setProjects({ id: 'remote', name: 'remote', path: 'ssh-remote://h1/home/me/shop', remote: { profileId: 'h1' } });
    write('shop', 's1', [user('webhook')]);
    const index = open();
    await index.sync();
    expect(find(index, 'webhook').conversations[0].projectId).toBeNull();
    expect(find(index, 'webhook', { projectId: 'remote' }).total).toBe(0);
  });

  test('a period counts the messages said in it, not the whole conversation', async () => {
    write('shop', 'long', [user('webhook', NOW - 40 * DAY), claude('webhook', NOW - 2 * DAY)]);
    write('shop', 'old', [user('webhook', NOW - 40 * DAY)]);
    const index = open();
    await index.sync();
    expect(find(index, 'webhook', { days: 7 })).toMatchObject({ total: 1, messages: 1 });
    expect(ids(find(index, 'webhook', { days: 90 }))).toEqual(['long', 'old']);
  });

  test('an archived conversation is found, and marked', async () => {
    const file = write('shop', 'put-away', [user('webhook', NOW - 2 * DAY)]);
    const back = write('shop', 'back', [user('webhook', NOW - 2 * DAY), user('webhook', NOW)]);
    for (const [f, id] of [[file, 'put-away'], [back, 'back']]) {
      const dir = path.join(path.dirname(f), id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'archived.json'), JSON.stringify({ archived: true, at: new Date(NOW - DAY).toISOString(), by: 'sdk' }));
    }
    const index = open();
    await index.sync();
    const marks = Object.fromEntries(find(index, 'webhook').conversations.map((c) => [c.sessionId, c.archived]));
    // A prompt sent after it was archived takes it out of the archive
    expect(marks).toEqual({ 'put-away': true, back: false });
  });

  test('titles as the sessions list has them: the name given, the CLI\'s, then the first prompt', async () => {
    write('shop', 'named', [user('webhook'), { type: 'ai-title', aiTitle: 'From the CLI', sessionId: 'named' }]);
    write('shop', 'renamed', [user('webhook'), { type: 'custom-title', customTitle: 'Chosen in the CLI', sessionId: 'renamed' }]);
    write('shop', 'titled', [user('webhook'), { type: 'ai-title', aiTitle: 'From the CLI', sessionId: 'titled' }]);
    write('shop', 'bare', [user('webhook   and\nmore')]);
    fs.writeFileSync(path.join(dataDir, 'session-names.json'), JSON.stringify({ named: { name: 'Mine', custom: true } }));
    const index = open();
    await index.sync();
    const titles = Object.fromEntries(find(index, 'webhook').conversations.map((c) => [c.sessionId, [c.title, c.titleLocked]]));
    expect(titles).toEqual({
      named: ['Mine', true],
      renamed: ['Chosen in the CLI', true],
      titled: ['From the CLI', false],
      bare: ['webhook and more', false],
    });
  });

  test('a session that left two transcripts is one conversation, its latest', async () => {
    const first = write('shop', 's1', [user('webhook before the move')]);
    fs.utimesSync(first, new Date(NOW - DAY), new Date(NOW - DAY));
    write('shop-fix', 's1', [user('webhook before the move'), claude('webhook after it')]);
    const index = open();
    await index.sync();
    const answer = find(index, 'webhook');
    expect(answer.total).toBe(1);
    expect(answer.conversations[0].matches).toBe(2);
  });

  test('the number of conversations returned is bounded, not the count', async () => {
    for (let i = 0; i < 5; i++) write('shop', `s${i}`, [user('webhook')]);
    const index = open();
    await index.sync();
    const answer = find(index, 'webhook', { limit: 2 });
    expect(answer.conversations).toHaveLength(2);
    expect(answer.total).toBe(5);
  });

  test('a query that asks for nothing opens no extract', async () => {
    write('shop', 's1', [user('a webhook')]);
    const index = open();
    await index.sync();
    for (const query of ['', '  ', 'a', '"']) expect(find(index, query)).toMatchObject({ conversations: [], total: 0 });
  });
});
