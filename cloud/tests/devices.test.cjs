'use strict';
// The app's own sync code, on two or three made-up computers, against the real server.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../dist/app');
const { loadConfig } = require('../dist/config');
const { createSources } = require('../../src/main/utils/syncSources');
const { createSyncService } = require('../../src/main/services/SyncService');
const { createAccountKey } = require('../../src/shared/cloud-crypto');

const MARKERS = ['<!-- START -->', '<!-- END -->'];
let server, base, root, account, key, offline;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-devices-'));
  server = createServer({ ...loadConfig({ SIGNUPS: 'open' }), dataDir: ':memory:' }, { sendMail: null });
  base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
  account = await server.accounts.signUp('a@example.com', 'correct horse battery');
  key = createAccountKey();
  offline = false;
});
afterEach(async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); });

function computer(name) {
  const home = path.join(root, name);
  const file = relative => path.join(home, relative);
  const { token } = server.accounts.addDevice(account.id, { name });
  const pc = {
    home, file, calls: [],
    write(relative, value) { fs.mkdirSync(path.dirname(file(relative)), { recursive: true }); fs.writeFileSync(file(relative), typeof value === 'string' ? value : JSON.stringify(value)); },
    read: relative => fs.readFileSync(file(relative), 'utf8'),
    json: relative => JSON.parse(fs.readFileSync(file(relative), 'utf8')),
    has: relative => fs.existsSync(file(relative)),
    remove: relative => fs.rmSync(file(relative), { recursive: true }),
    age(relative, seconds) { const t = Date.now() / 1000 - seconds; fs.utimesSync(file(relative), t, t); },
  };
  pc.write('.claude-terminal/settings.json', {});
  pc.sources = createSources({
    home, machine: () => name, knowledgeMarkers: MARKERS, refreshKnowledge: async () => {},
    applySettings: async values => pc.write('.claude-terminal/settings.json', { ...pc.json('.claude-terminal/settings.json'), ...values }),
    updateClaudeConfig: async edit => { const config = pc.has('.claude.json') ? pc.json('.claude.json') : {}; edit(config); pc.write('.claude.json', config); },
  });
  pc.sync = createSyncService({
    stateFile: file('.claude-terminal/cloud-sync.json'), sources: pc.sources, watch: false,
    request: async (method, url, body) => {
      if (offline) throw Object.assign(new Error('offline'), { code: 'offline' });
      pc.calls.push(`${method} ${url}`);
      const response = await fetch(base + url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      const json = await response.json();
      if (!response.ok) throw Object.assign(new Error(json.error), { code: json.code });
      return json;
    },
  });
  pc.join = async () => { await pc.sync.start({ id: account.id, key }); clean(pc); };
  pc.go = async () => { await pc.sync.sync(); clean(pc); };
  return pc;
}
const clean = pc => { const { error, problems } = pc.sync.status(); assert.equal(error, null); assert.deepEqual(problems, []); };
const store = projects => ({ projects, folders: [], rootOrder: projects.map(p => p.id) });
const PROJECTS = '.claude-terminal/projects.json';
const names = pc => pc.json(PROJECTS).projects.map(p => p.name);

/** Windows and Mac, both signed in, with one project opened on each. */
async function pair() {
  const win = computer('win'), mac = computer('mac');
  fs.mkdirSync(win.file('dev/site'), { recursive: true }); fs.mkdirSync(mac.file('code/site'), { recursive: true });
  win.write(PROJECTS, store([{ id: 'p1', name: 'Site', path: win.file('dev/site') }]));
  mac.write(PROJECTS, store([]));
  await win.join(); await mac.join();
  await mac.sources.placeProject('p1', mac.file('code/site'));
  await mac.go(); await win.go();
  return { win, mac };
}

test('a project waits for its folder instead of arriving with a foreign path', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('dev/site/.git/config', '[core]\n[remote "origin"]\n\turl = https://token@github.com/me/site.git\n');
  win.write(PROJECTS, { projects: [{ id: 'p1', name: 'Site', path: win.file('dev/site'), folderId: 'f1', accountId: 'acc' }], folders: [{ id: 'f1', name: 'Work', parentId: null, children: ['p1'] }], rootOrder: ['f1'] });
  mac.write(PROJECTS, store([]));
  await win.join(); await mac.join();
  assert.deepEqual(mac.json(PROJECTS), store([]));
  assert.deepEqual(await mac.sources.listElsewhere(), [{ id: 'p1', name: 'Site', gitRemote: 'https://github.com/me/site.git', type: 'general' }]);

  fs.mkdirSync(mac.file('code'), { recursive: true });
  await mac.sources.placeProject('p1', mac.file('code'));
  const placed = mac.json(PROJECTS);
  assert.deepEqual([placed.projects[0].path, placed.projects[0].accountId, placed.projects[0].gitRemote], [mac.file('code'), undefined, undefined]);
  assert.deepEqual([placed.folders[0].children, placed.rootOrder], [['p1'], ['f1']]);
  await mac.go(); await win.go();
  assert.equal(win.json(PROJECTS).projects[0].path, win.file('dev/site'));
  assert.equal(win.json(PROJECTS).projects[0].accountId, 'acc');
});

test('audit 1: a deleted project stays deleted', async () => {
  const { win, mac } = await pair();
  win.write(PROJECTS, store([]));
  await win.go(); await mac.go();
  assert.deepEqual(names(mac), []);
  mac.write(PROJECTS, store([{ id: 'p2', name: 'Other', path: mac.home }]));
  await mac.go(); await win.go(); await mac.go();
  assert.deepEqual(names(win), []);
  assert.equal((await win.sources.listElsewhere()).length, 1);
  assert.ok(mac.has('code/site'), 'the files are never touched');
});

test('audit 2: renaming a project again and again never stalls', async () => {
  const { win, mac } = await pair();
  for (const name of ['v2', 'v3', 'v4', 'v5']) {
    const all = win.json(PROJECTS); all.projects[0].name = name; win.write(PROJECTS, all);
    await win.go(); await mac.go();
    assert.deepEqual(names(mac), [name]);
    assert.equal(mac.json(PROJECTS).projects[0].path, mac.file('code/site'));
  }
});

test('audit 3: time worked on two computers adds up', async () => {
  const { win, mac } = await pair();
  const session = (n, hours) => { const start = Date.now() - hours * 3600_000; return { id: n, startTime: new Date(start).toISOString(), endTime: new Date(start + 600_000).toISOString(), duration: 600_000 }; };
  win.write('.claude-terminal/timetracking.json', { global: { sessions: [session('a', 3)] }, projects: { p1: { sessions: [session('a', 3)] } } });
  mac.write('.claude-terminal/timetracking.json', { global: { sessions: [session('b', 1)] }, projects: { p1: { sessions: [session('b', 1)] } } });
  // Time travels every ten minutes; joining sends it at once.
  await win.join(); await mac.join(); await win.join();
  for (const [pc, other] of [[win, 'mac'], [mac, 'win']]) {
    const days = Object.entries(pc.json('.claude-terminal/time-devices.json').days);
    assert.equal(days.length, 1);
    assert.ok(days[0][0].startsWith(`${other}/`));
    assert.equal(days[0][1].projects.p1[0][2], 600_000);
    assert.equal(pc.json('.claude-terminal/timetracking.json').global.sessions.length, 1);
  }
  assert.equal((await win.sync.history()).length, 0);
});

test('audit 4: nothing that belongs to one machine reaches the other', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/settings.json', { hooks: { Stop: [{ hooks: [{ command: 'C:\\hook.js' }] }] } });
  win.write('.claude/plugins/installed_plugins.json', { plugins: { x: [{ installPath: 'C:\\x' }] } });
  win.write('.claude-terminal/settings.json', { accentColor: '#fff', remotePersistentPinValue: '123456', skipPermissions: true, editor: 'C:\\code.exe' });
  win.write('.claude.json', { mcpServers: { web: { command: 'npx', args: ['web'], env: { TOKEN: 'secret' } }, local: { command: 'C:\\tool.exe' }, 'claude-terminal': { command: 'node' } } });
  await win.join(); await mac.join();
  assert.deepEqual(mac.json('.claude-terminal/settings.json'), { accentColor: '#fff' });
  assert.equal(mac.has('.claude/settings.json') || mac.has('.claude/plugins'), false);
  assert.deepEqual(mac.json('.claude.json').mcpServers, { web: { command: 'npx', args: ['web'], env: { TOKEN: '' } } });
  const all = mac.json('.claude.json'); all.mcpServers.web.env.TOKEN = 'mine'; all.mcpServers.web.args = ['web', '-v']; mac.write('.claude.json', all);
  await mac.go(); await win.go();
  assert.deepEqual(win.json('.claude.json').mcpServers.web, { command: 'npx', args: ['web', '-v'], env: { TOKEN: 'secret' } });
  assert.equal(win.json('.claude.json').mcpServers.local.command, 'C:\\tool.exe');
});

test('the server never holds a readable word', async () => {
  const win = computer('win');
  win.write('.claude/skills/topsecret/SKILL.md', 'topsecret content');
  await win.join();
  const dump = JSON.stringify(server.db.prepare('SELECT * FROM items').all());
  assert.ok(dump.length > 100);
  assert.equal(dump.includes('topsecret'), false);
  assert.equal(Buffer.from(server.db.prepare('SELECT blob FROM items').get().blob, 'base64').includes('topsecret'), false);
});

test('skills travel whole: new files, removed files, deletion', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/skills/demo/SKILL.md', 'v1'); win.write('.claude/skills/demo/lib/a.txt', 'a'); win.write('.claude/skills/demo/b.txt', 'b');
  win.write('.claude/agents/one.md', 'agent');
  await win.join(); await mac.join();
  assert.equal(mac.read('.claude/skills/demo/lib/a.txt'), 'a');
  assert.equal(mac.read('.claude/agents/one.md'), 'agent');
  mac.write('.claude/skills/demo/SKILL.md', 'v2'); mac.remove('.claude/skills/demo/b.txt');
  await mac.go(); await win.go();
  assert.equal(win.read('.claude/skills/demo/SKILL.md'), 'v2');
  assert.equal(win.has('.claude/skills/demo/b.txt'), false);
  win.remove('.claude/skills/demo'); await win.go(); await mac.go();
  assert.equal(mac.has('.claude/skills/demo'), false);
});

test('two offline edits: the later one wins, the other can be brought back', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/skills/demo/SKILL.md', 'v1');
  await win.join(); await mac.join();
  win.write('.claude/skills/demo/SKILL.md', 'from win'); win.age('.claude/skills/demo/SKILL.md', 60);
  mac.write('.claude/skills/demo/SKILL.md', 'from mac'); mac.age('.claude/skills/demo/SKILL.md', 5);
  // The older edit is sent last and must still lose.
  await mac.go(); await win.go(); await mac.go();
  assert.equal(win.read('.claude/skills/demo/SKILL.md'), 'from mac');
  assert.equal(mac.read('.claude/skills/demo/SKILL.md'), 'from mac');
  const versions = await mac.sync.history();
  const texts = await Promise.all(versions.map(async v => v.label));
  assert.deepEqual(texts, ['demo', 'demo']);
  await mac.sync.restore(versions[0].n); await win.go();
  assert.equal(win.read('.claude/skills/demo/SKILL.md'), 'from win');
});

test('an edit beats a deletion made elsewhere', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/skills/demo/SKILL.md', 'v1');
  await win.join(); await mac.join();
  win.remove('.claude/skills/demo'); mac.write('.claude/skills/demo/SKILL.md', 'v2');
  await win.go(); await mac.go(); await win.go();
  assert.equal(win.read('.claude/skills/demo/SKILL.md'), 'v2');
});

test('a computer that joins keeps its own extras, and its old copies go to the history', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/skills/shared/SKILL.md', 'account');
  mac.write('.claude/skills/shared/SKILL.md', 'older mac copy'); mac.write('.claude/skills/only-mac/SKILL.md', 'mac');
  await win.join(); await mac.join(); await win.go();
  assert.equal(mac.read('.claude/skills/shared/SKILL.md'), 'account');
  assert.equal(win.read('.claude/skills/only-mac/SKILL.md'), 'mac');
  const [version] = await mac.sync.history();
  await mac.sync.restore(version.n);
  assert.equal(mac.read('.claude/skills/shared/SKILL.md'), 'older mac copy');
});

test('a folder that vanishes is a question, not an order', async () => {
  const win = computer('win'), mac = computer('mac');
  for (let i = 0; i < 6; i++) win.write(`.claude/skills/s${i}/SKILL.md`, String(i));
  await win.join(); await mac.join();
  for (let i = 0; i < 6; i++) win.remove(`.claude/skills/s${i}`);
  await win.go(); await mac.go();
  assert.deepEqual(win.sync.status().held, [{ type: 'skill', count: 6 }]);
  assert.ok(mac.has('.claude/skills/s0'));
  await win.sync.settleDeletion('skill', false);
  assert.ok(win.has('.claude/skills/s5'));
  for (let i = 0; i < 6; i++) win.remove(`.claude/skills/s${i}`);
  await win.go(); await win.sync.settleDeletion('skill', true); await mac.go();
  assert.equal(mac.has('.claude/skills/s0'), false);
});

test('a file being written is not an empty one', async () => {
  const { win, mac } = await pair();
  const whole = win.read(PROJECTS);
  win.write(PROJECTS, whole.slice(0, 20));
  await win.sync.sync();
  assert.equal(win.sync.status().problems.length, 2); // projects and their folders
  await mac.go();
  assert.deepEqual(names(mac), ['Site']);
  win.write(PROJECTS, whole); await win.go();
  assert.deepEqual(names(win), ['Site']);
});

test('offline work is sent when the network is back', async () => {
  const win = computer('win'), mac = computer('mac');
  await win.join(); await mac.join();
  offline = true;
  win.write('.claude/skills/demo/SKILL.md', 'offline');
  await win.sync.sync();
  assert.equal(win.sync.status().error.code, 'offline');
  offline = false;
  await win.go(); await mac.go();
  assert.equal(mac.read('.claude/skills/demo/SKILL.md'), 'offline');
});

test('CLAUDE.md, knowledge, workspaces, packs and prompts travel', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude/CLAUDE.md', `My rules\n\n${MARKERS[0]}\nwin block\n${MARKERS[1]}\n`);
  mac.write('.claude/CLAUDE.md', `${MARKERS[0]}\nmac block\n${MARKERS[1]}\n`);
  win.write('.claude-terminal/knowledge/index.json', { entries: [{ id: 'k', slug: 'vps', title: 'VPS' }] }); win.write('.claude-terminal/knowledge/entries/vps.md', 'text');
  win.write('.claude-terminal/workspaces.json', { workspaces: [{ id: 'ws-1', name: 'Team' }] }); win.write('.claude-terminal/workspaces/ws-1/docs/a.md', 'doc');
  win.write('.claude-terminal/context-packs.json', { global: [{ id: 'g', name: 'G' }], projects: { p1: [{ id: 'x', name: 'X' }] } });
  win.write('.claude-terminal/prompt-templates.json', { global: [{ id: 'g', name: 'P' }], projects: {} });
  await win.join(); await mac.join();
  assert.equal(mac.read('.claude/CLAUDE.md'), `My rules\n\n${MARKERS[0]}\nmac block\n${MARKERS[1]}\n`);
  assert.equal(mac.read('.claude-terminal/knowledge/entries/vps.md'), 'text');
  assert.equal(mac.json('.claude-terminal/knowledge/index.json').entries[0].title, 'VPS');
  assert.equal(mac.read('.claude-terminal/workspaces/ws-1/docs/a.md'), 'doc');
  assert.deepEqual(mac.json('.claude-terminal/context-packs.json'), { global: [{ id: 'g', name: 'G' }], projects: { p1: [{ id: 'x', name: 'X' }] } });
  mac.write('.claude-terminal/prompt-templates.json', { global: [], projects: {} });
  await mac.go(); await win.go();
  assert.deepEqual(win.json('.claude-terminal/prompt-templates.json').global, []);
});

test('a hostile name from the account cannot leave its folder', async () => {
  const mac = computer('mac');
  await mac.join();
  const skill = mac.sources.list.find(source => source.type === 'skill');
  for (const name of ['../evil', '..', 'a/b', 'a\\b', 'C:x', 'x.']) await assert.rejects(skill.write(new Map([[name, { files: { 'SKILL.md': { d: '' } } }]])));
  await assert.rejects(skill.write(new Map([['ok', { files: { 'SKILL.md': { d: '' }, '../../out.txt': { d: '' } } }]])));
  assert.equal(mac.has('.claude/skills/ok'), false);
});

test('nothing to do costs one read and no write', async () => {
  const { win } = await pair();
  win.calls.length = 0;
  await win.go();
  assert.equal(win.calls.length, 1, win.calls.join());
  assert.match(win.calls[0], /^GET/);
});
