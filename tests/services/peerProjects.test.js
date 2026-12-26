/** @jest-environment node */
// A project seen from a phone, on a real repository.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

jest.setTimeout(60_000);
const git = require('../../src/main/utils/git');
const { createProjectOperations } = require('../../src/main/services/peerProjects');

let root, dir, operations, commands, open;
const run = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const ask = (op, args) => operations[op]('phone:a', { projectId: 'p1', ...args });
const committed = () => run('-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
const refused = code => expect.objectContaining({ code });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-projects-')); dir = path.join(root, 'site'); fs.mkdirSync(dir);
  run('init', '-b', 'main'); for (const [key, value] of [['user.name', 'Test'], ['user.email', 't@example.com'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) run('config', key, value);
  write('a.js', 'one\ntwo\n'); write('b.js', 'b\n'); write('src/[id].js', 'id\n'); write('src/i.js', 'i\n');
  run('add', '.'); run('commit', '-m', 'first');
  commands = []; open = new Set();
  operations = createProjectOperations({
    git, projectOf: async id => { if (id !== 'p1') throw Object.assign(new Error('no'), { code: 'no-project' }); return { id, path: dir }; },
    sessionsOf: async () => [{ sessionId: 's1', title: 'One', modified: '2026-12-01T00:00:00Z', messageCount: 3 }, { sessionId: 's2', firstPrompt: 'Two <context-handoff previous-session="x"> a cut summ', worktree: 'w', cwd: 'C:\\w' }],
    proposeMessage: async (_path, files) => ({ success: true, message: `feat: ${files.map(file => file.path).join()}` }),
    command: async command => { commands.push(command); return { tabId: 't' }; }, openSessions: () => open,
  });
});
afterEach(() => { git.shutdownGit?.(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test('what changed, and each change as a diff', async () => {
  write('a.js', 'one\nTWO\n'); write('new.txt', 'x\ny\n'); write('bin.dat', 'a\0b');
  const state = await ask('git');
  expect(state).toMatchObject({ branch: 'main', total: 3, hasRemote: false, commits: [{ subject: 'first', author: 'Test' }] });
  expect(state.files.map(file => file.path).sort()).toEqual(['a.js', 'bin.dat', 'new.txt']);
  expect((await ask('git-diff', { file: 'a.js' })).diff).toMatch(/-two\n\+TWO/);
  expect((await ask('git-diff', { file: 'new.txt' })).diff).toBe('@@ -0,0 +1,2 @@\n+x\n+y');
  expect(await ask('git-diff', { file: 'bin.dat' })).toEqual({ diff: '', reason: 'binary' });
});

test('only a file git just listed can be read', async () => {
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret'); write('new.txt', 'x');
  for (const file of ['../secret.txt', path.join(root, 'secret.txt'), 'a.js', '--output=x', '', null, { a: 1 }]) await expect(ask('git-diff', { file })).rejects.toEqual(refused('no-file'));
  await expect(ask('git', { projectId: 'other' })).rejects.toEqual(refused('no-project'));
});

test('a commit takes the files chosen and leaves the rest as it was', async () => {
  write('a.js', 'A\n'); write('b.js', 'B\n'); write('src/[id].js', 'ID\n'); write('src/i.js', 'I\n'); write('été.txt', 'e\n');
  run('add', 'b.js');
  await ask('git-commit', { files: ['src/[id].js', 'été.txt'], message: 'two of them' });
  expect(committed()).toEqual(['src/[id].js', 'été.txt']);
  expect(run('diff', '--cached', '--name-only').trim()).toBe('b.js');
  await ask('git-commit', { files: ['a.js', 'b.js', 'src/i.js'], message: 'the rest' });
  expect((await ask('git')).files).toEqual([]);
});

test('a removed file and a renamed one are committed whole', async () => {
  fs.rmSync(path.join(dir, 'b.js')); run('mv', 'a.js', 'c.js'); write('src/i.js', 'I\n');
  const { files } = await ask('git');
  await ask('git-commit', { files: files.map(file => file.path).filter(name => name !== 'src/i.js'), message: 'moves' });
  expect(run('ls-files').trim().split('\n').sort()).toEqual(['c.js', 'src/[id].js', 'src/i.js']);
  expect((await ask('git')).files.map(file => file.path)).toEqual(['src/i.js']);
});

test('no message, no file, no repository: said', async () => {
  write('a.js', 'A\n');
  await expect(ask('git-commit', { files: ['a.js'], message: ' ' })).rejects.toEqual(refused('invalid'));
  await expect(ask('git-commit', { files: ['b.js'], message: 'x' })).rejects.toEqual(refused('no-file'));
  expect(await ask('git-message', { files: ['a.js'] })).toEqual({ message: 'feat: a.js' });
  fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true, maxRetries: 5 });
  await expect(ask('git')).rejects.toEqual(refused('no-repository'));
});

test('a new branch is published, then pushed', async () => {
  execFileSync('git', ['init', '--bare', '-b', 'main', path.join(root, 'origin.git')], { stdio: 'pipe' }); run('remote', 'add', 'origin', path.join(root, 'origin.git'));
  await ask('git-push'); expect(await ask('git')).toMatchObject({ tracked: true, ahead: 0 });
  write('a.js', 'A\n'); await ask('git-commit', { files: ['a.js'], message: 'x' }); expect((await ask('git')).ahead).toBe(1);
  await ask('git-push'); expect((await ask('git')).ahead).toBe(0);
});

test('files to cite: by words, the name first, never an ignored one', async () => {
  write('.gitignore', 'node_modules\n'); write('node_modules/i.js', ''); write('docs/index-old.md', ''); write('index.js', '');
  expect((await ask('files', { query: 'index' })).files).toEqual(['index.js', 'docs/index-old.md']);
  expect((await ask('files', { query: 'SRC id' })).files).toEqual(['src/[id].js']);
  expect((await ask('files', { query: '' })).files).not.toContain('node_modules/i.js');
});

test('past conversations: those not already open, resumed by their id', async () => {
  open.add('s1');
  expect((await ask('sessions')).sessions).toEqual([{ sessionId: 's2', title: 'Two', at: 0, messages: 0, branch: null }]);
  await ask('resume', { sessionId: 's2' }); expect(commands[0]).toMatchObject({ type: 'resume', projectId: 'p1', sessionId: 's2', cwd: 'C:\\w' });
  await expect(ask('resume', { sessionId: '../x' })).rejects.toEqual(refused('no-session'));
});
