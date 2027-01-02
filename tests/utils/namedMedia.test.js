/** @jest-environment node */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findNamedMedia } = require('../../src/main/utils/namedMedia');

let root, project;
const put = (...parts) => {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  return file;
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'named-media-')));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A transcript, oldest line first, read from its end as the handler does. */
const transcript = (...lines) => async (onLine) => {
  for (const line of lines.reverse()) if (onLine(Buffer.from(JSON.stringify(line)))) return;
};
const at = (cwd, input) => ({ type: 'assistant', cwd, message: { content: input ? [{ type: 'tool_use', name: 'Bash', input }] : [] } });
const find = (names, walkFromEnd = null) => findNamedMedia({ names, projectPath: project, walkFromEnd });

test('in the project, before the session has a transcript', async () => {
  const file = put('project', 'out', 'a.png');
  expect(await find(['out/a.png', 'gone.png'])).toEqual({ 'out/a.png': file });
});

test('the folder the session is in now wins over the project and the ones before', async () => {
  put('project', 'a.png');
  put('project', 'old', 'a.png');
  const now = put('project', 'new', 'a.png');
  expect(await find(['a.png'], transcript(at(path.join(project, 'old')), at(path.join(project, 'new'))))).toEqual({ 'a.png': now });
});

test('a parent of the folder, inside the project only', async () => {
  const inside = put('project', 'tools', 'renders', 'a.png');
  put('outside.png');
  const deep = path.join(project, 'tools', 'scripts', 'x');
  expect(await find(['renders/a.png', 'outside.png'], transcript(at(deep)))).toEqual({ 'renders/a.png': inside });
});

test('the folder a call just wrote to, relative to where it ran', async () => {
  const relative = put('project', 'tools', 'renders', 'v3', 'slash.mp4');
  const absolute = put('scratch', 'choice.png');
  const lines = transcript(
    at(path.join(project, 'tools'), { command: 'python render.py --out renders/v3/slash.json' }),
    at(path.join(project, 'tools'), { command: `cp x "${path.join(root, 'scratch', 'sheet.txt')}"` }),
  );
  expect(await find(['slash.mp4', 'choice.png'], lines)).toEqual({ 'slash.mp4': relative, 'choice.png': absolute });
});

test('a folder with a space or an accent in it', async () => {
  const file = put('mes vidéos', 'a.png');
  expect(await find(['a.png'], transcript(at(project, { file_path: path.join(root, 'mes vidéos', 'notes.md') })))).toEqual({ 'a.png': file });
});

test('an absolute path is that file or nothing', async () => {
  const file = put('elsewhere', 'b.webp');
  put('project', 'c.webp');
  expect(await find([file, path.join(root, 'elsewhere', 'c.webp')])).toEqual({ [file]: file });
});

test('only images and videos, never a folder, a network path or another file', async () => {
  put('project', 'secret.txt');
  fs.mkdirSync(path.join(project, 'dir.png'));
  expect(await find(['secret.txt', 'dir.png', '//server/a.png', null, 3])).toEqual({});
  expect(await findNamedMedia({ names: ['a.png'], projectPath: '//server/share', walkFromEnd: null })).toEqual({});
  expect(await findNamedMedia({ names: 'a.png', projectPath: project, walkFromEnd: null })).toEqual({});
});

test('a transcript is not read whole', async () => {
  let read = 0;
  await find(['a.png'], async (onLine) => { while (!onLine(Buffer.from('{}')) && read < 1e5) read++; });
  expect(read).toBeLessThan(2000);
});

test('a line holding an image says its folder, and its megabytes are not searched', async () => {
  const file = put('project', 'shots', 'a.png');
  const huge = Buffer.from(`{"message":{"content":[{"type":"tool_use"},"${'A/'.repeat(1 << 20)}"]},"cwd":${JSON.stringify(path.join(project, 'shots'))}}`);
  expect(await find(['a.png'], async (onLine) => { onLine(huge); })).toEqual({ 'a.png': file });
});
