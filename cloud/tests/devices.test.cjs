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
const { createAccountKey, createBox, createItemId } = require('../../src/shared/cloud-crypto');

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

const createSyncServiceFor = pc => createSyncService(pc.syncDeps);
function computer(name) {
  const home = path.join(root, name);
  const file = relative => path.join(home, relative);
  const { token } = server.accounts.addDevice(account.id, { name });
  const pc = {
    home, file, token, calls: [],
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
  pc.syncDeps = {
    stateFile: file('.claude-terminal/cloud-sync.json'), sources: pc.sources, watch: false,
    request: async (method, url, body) => {
      if (offline) throw Object.assign(new Error('offline'), { code: 'offline' });
      pc.calls.push(`${method} ${url}`);
      const response = await fetch(base + url, { method, headers: { Authorization: `Bearer ${pc.token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      const json = await response.json();
      if (!response.ok) throw Object.assign(new Error(json.error), { code: json.code });
      return json;
    },
  };
  pc.sync = createSyncServiceFor(pc);
  pc.stop = () => pc.sync.stop();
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

// ── What an independent review broke ──

const SKILL = name => `.claude/skills/${name}`;
/** What the server holds for an item, and a way to tamper with it. */
const row = name => server.db.prepare('SELECT * FROM items WHERE id = ?').get(createItemId(key)(name));
const forge = (name, fields) => {
  const sid = createItemId(key)(name), { seq } = server.db.prepare('SELECT MAX(seq) AS seq FROM items').get();
  const next = { ...row(name), ...fields, seq: seq + 1 };
  server.db.prepare('UPDATE items SET rev = ?, blob = ?, seq = ? WHERE id = ?').run(next.rev, next.blob, next.seq, sid);
  server.db.prepare('UPDATE accounts SET seq = ?').run(next.seq);
};
const mcpOf = pc => pc.json('.claude.json').mcpServers;

test('what stops being syncable here stays everywhere else', async () => {
  const { win, mac } = await pair();
  win.write('.claude.json', { mcpServers: { web: { command: 'npx', env: { TOKEN: 'secret' } } } });
  await win.go(); await mac.go();
  // A linked worktree, and a server started from a path of this machine.
  mac.write('code/site/.git', `gitdir: ${mac.home}/main/.git/worktrees/site`);
  mac.write('.claude.json', { mcpServers: { web: { command: 'C:\\node.exe', env: { TOKEN: 'mine' } } } });
  await mac.go(); await win.go();
  assert.deepEqual(names(win), ['Site']); assert.deepEqual(mcpOf(win).web, { command: 'npx', env: { TOKEN: 'secret' } });
  // And what the others do to theirs leaves this one alone.
  const all = win.json('.claude.json'); all.mcpServers.web.args = ['-v']; win.write('.claude.json', all);
  await win.go(); await mac.go();
  assert.deepEqual(mcpOf(mac).web, { command: 'C:\\node.exe', env: { TOKEN: 'mine' } });
  // A submodule has a file for .git too, and is a project like another.
  mac.write('code/site/.git', 'gitdir: ../.git/modules/site');
  const store = mac.json(PROJECTS); store.projects[0].name = 'Renamed'; mac.write(PROJECTS, store);
  await mac.go(); await win.go();
  assert.deepEqual(names(win), ['Renamed']);
});

test('an item that cannot be read here is neither replaced nor deleted', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('demo')}/SKILL.md`, 'v1'); await win.join(); await mac.join();
  mac.write(`${SKILL('demo')}/SKILL.md`, 'edited on mac'); mac.write(`${SKILL('demo')}/big.bin`, 'x'.repeat(6 * 1024 * 1024));
  win.write(`${SKILL('demo')}/SKILL.md`, 'v2'); await win.go();
  await mac.sync.sync(); await mac.sync.sync();
  assert.equal(mac.read(`${SKILL('demo')}/SKILL.md`), 'edited on mac');
  assert.deepEqual(mac.sync.status().problems.map(p => p.item), ['skill/demo']);
  win.remove(SKILL('demo')); await win.go(); await mac.sync.sync();
  assert.ok(mac.has(`${SKILL('demo')}/big.bin`));
  // Readable again, the edit made here beats the deletion.
  mac.remove(`${SKILL('demo')}/big.bin`); await mac.go(); await win.go();
  assert.equal(win.read(`${SKILL('demo')}/SKILL.md`), 'edited on mac');
});

test('a write cut in the middle is finished later, and never sent as an edit', async () => {
  const win = computer('win'), mac = computer('mac');
  for (const f of ['SKILL.md', 'b.md', 'c.md']) win.write(`${SKILL('demo')}/${f}`, 'v1');
  await win.join(); await mac.join();
  for (const f of ['SKILL.md', 'b.md', 'c.md']) win.write(`${SKILL('demo')}/${f}`, 'v2');
  await win.go(); const { rev } = row('skill/demo');
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => { if (String(to).endsWith('c.md')) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return rename(from, to); };
  try { await mac.sync.sync(); await mac.sync.sync(); } finally { fs.promises.rename = rename; }
  assert.deepEqual(['SKILL.md', 'b.md', 'c.md'].map(f => mac.read(`${SKILL('demo')}/${f}`)), ['v2', 'v2', 'v1']);
  assert.match(mac.sync.status().problems[0].message, /locked/);
  assert.equal(row('skill/demo').rev, rev, 'the mix was not sent');
  assert.equal((await mac.sync.history()).length, 1, 'nor kept as a version, however often it is tried');
  await mac.go();
  assert.equal(mac.read(`${SKILL('demo')}/c.md`), 'v2'); assert.equal(row('skill/demo').rev, rev);
});

test('a write that keeps failing costs one old version and no second download', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('demo')}/SKILL.md`, 'account'); mac.write(`${SKILL('demo')}/SKILL.md`, 'mac before'); await win.join();
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => { if (String(to).includes('skills')) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return rename(from, to); };
  try { await mac.sync.start({ id: account.id, key }); for (let i = 0; i < 3; i++) await mac.sync.sync(); } finally { fs.promises.rename = rename; }
  assert.equal(server.db.prepare('SELECT COUNT(*) AS n FROM history').get().n, 1);
  const last = mac.calls.filter(call => call.startsWith('GET')).at(-1);
  assert.notEqual(last, 'GET /v2/items?since=0');
  assert.equal(mac.calls.filter(call => call.startsWith('POST')).length, 1, 'the old version, and nothing the server would refuse');
  await mac.go(); assert.equal(mac.read(`${SKILL('demo')}/SKILL.md`), 'account');
});

test('an app killed before the write keeps one old version, not one per launch', async () => {
  const win = computer('win'), mac = computer('mac'), state = '.claude-terminal/cloud-sync.json';
  win.write(`${SKILL('demo')}/SKILL.md`, 'account'); mac.write(`${SKILL('demo')}/SKILL.md`, 'mac before'); await win.join();
  const rename = fs.promises.rename;
  let killed = null;
  fs.promises.rename = async (from, to) => { if (String(to).includes('skills')) { killed ??= mac.read(state); throw new Error('killed'); } return rename(from, to); };
  try { await mac.sync.start({ id: account.id, key }); } finally { fs.promises.rename = rename; }
  await mac.stop(); mac.write(state, killed); // what the disk held at that instant
  mac.sync = createSyncServiceFor(mac); await mac.join();
  assert.equal(mac.read(`${SKILL('demo')}/SKILL.md`), 'account');
  assert.equal(server.db.prepare('SELECT COUNT(*) AS n FROM history').get().n, 1);
});

test('a folder of the same name that is no skill, and secrets of a server known on both sides, are kept', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('notes')}/SKILL.md`, 'skill'); win.write('.claude.json', { mcpServers: { web: { command: 'npx', env: { A: '1' } } } });
  mac.write(`${SKILL('notes')}/draft.txt`, 'mine'); mac.write('.claude.json', { mcpServers: { web: { command: 'npx', env: { A: 'a', B: 'b' } } } });
  await win.join(); await mac.sync.start({ id: account.id, key });
  assert.equal(mac.read(`${SKILL('notes')}/draft.txt`), 'mine'); assert.equal(mac.sync.status().problems.length, 1);
  assert.deepEqual(mcpOf(mac).web.env, { A: 'a', B: 'b' });
  await win.go(); assert.deepEqual(mcpOf(win).web.env, { A: '1', B: '' });
  mac.remove(SKILL('notes')); await mac.go(); assert.equal(mac.read(`${SKILL('notes')}/SKILL.md`), 'skill');
});

test('a short list that empties at once is a question too', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(PROJECTS, store(['a', 'b', 'c'].map(id => ({ id, name: id, path: win.home }))));
  mac.write(PROJECTS, store(['x', 'y', 'z', 'w', 'v'].map(id => ({ id, name: id, path: mac.home }))));
  await win.join(); await mac.join(); await win.go();
  win.write(PROJECTS, store([])); // the five waiting ones do not hide it
  await win.go();
  assert.deepEqual(win.sync.status().held, [{ type: 'project', count: 3 }]);
  await mac.go(); assert.equal((await mac.sources.listElsewhere()).length, 3);
});

test('Windows does not take the right to run off a script', async () => {
  const win = computer('win');
  const windows = createSources({ home: win.home, machine: () => 'w', knowledgeMarkers: MARKERS, refreshKnowledge: async () => {}, platform: 'win32' });
  const skill = windows.list.find(source => source.type === 'skill');
  const files = { 'SKILL.md': { d: 'YQ==' }, 'run.sh': { x: 1, d: 'YQ==' } };
  await skill.write(new Map([['demo', { files }]]));
  const read = async () => (await skill.read({})).get('demo').value.files;
  assert.deepEqual(await read(), files);
  win.write(`${SKILL('demo')}/run.sh`, 'b'); assert.equal((await read())['run.sh'].x, 1);
  await skill.write(new Map([['demo', { files: { 'SKILL.md': { d: 'YQ==' }, 'run.sh': { d: 'YQ==' } } }]]));
  assert.equal((await read())['run.sh'].x, undefined);
});

test('settings replaced by joining can be brought back', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude-terminal/settings.json', { accentColor: '#111' }); mac.write('.claude-terminal/settings.json', { accentColor: '#222' });
  await win.join(); await mac.join();
  const [version] = await mac.sync.history();
  assert.deepEqual([version.type, version.label], ['setting', 'accentColor: #222']);
  await mac.sync.restore(version.n); await win.go();
  assert.equal(win.json('.claude-terminal/settings.json').accentColor, '#222');
  assert.equal((await win.sync.history()).length, 1, 'moving a slider does not fill the history');
});

test('a kind of item from a newer version waits for the update instead of being deleted', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write('.claude-terminal/prompt-templates.json', { global: [{ id: 'g', name: 'P' }] }); mac.write('.claude-terminal/prompt-templates.json', { global: [] });
  await win.join();
  const list = mac.sources.list.splice(0); mac.sources.list.push(...list.filter(source => source.type !== 'prompt'));
  const old = mac.sync; mac.sync = createSyncServiceFor(mac); await mac.join(); await mac.stop();
  mac.sources.list.splice(0, Infinity, ...list); mac.sync = old; await mac.join();
  assert.equal(mac.json('.claude-terminal/prompt-templates.json').global.length, 1);
  await win.go(); assert.equal(win.json('.claude-terminal/prompt-templates.json').global.length, 1);
});

test('a dishonest server can neither delete nor bring back an old version', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('demo')}/SKILL.md`, 'v1'); await win.join(); await mac.join();
  const old = row('skill/demo').blob;
  win.write(`${SKILL('demo')}/SKILL.md`, 'v2'); await win.go(); await mac.go();
  forge('skill/demo', { rev: 9, blob: old }); await mac.sync.sync();
  assert.equal(mac.read(`${SKILL('demo')}/SKILL.md`), 'v2'); assert.equal(mac.sync.status().problems.length, 1);
  forge('skill/demo', { rev: 10, blob: '' }); await mac.sync.sync();
  const box = createBox(createAccountKey(), 'sync'), sid = createItemId(key)('skill/demo');
  forge('skill/demo', { rev: 11, blob: box.seal({ name: 'skill/demo', value: null, at: Date.now(), rev: 11 }, sid) }); await mac.sync.sync();
  assert.equal(mac.read(`${SKILL('demo')}/SKILL.md`), 'v2');
});

test('two addresses of one repository are not an edit', async () => {
  const { win, mac } = await pair();
  win.write('dev/site/.git/config', '[remote "origin"]\n\turl = https://github.com/me/site.git\n');
  mac.write('code/site/.git/config', '[remote "origin"]\n\turl = git@github.com:me/site.git\n');
  const linux = computer('linux'); linux.write(PROJECTS, store([])); await win.go(); await linux.join(); await linux.sources.placeProject('p1', linux.home);
  for (let i = 0; i < 2; i++) for (const pc of [win, mac, linux]) await pc.go();
  const { rev } = row('project/p1');
  for (let i = 0; i < 2; i++) for (const pc of [win, mac, linux]) await pc.go();
  assert.equal(row('project/p1').rev, rev);
  const all = linux.json(PROJECTS); all.projects[0].name = 'New'; linux.write(PROJECTS, all); await linux.go();
  const late = computer('late'); late.write(PROJECTS, store([])); await late.join();
  assert.ok((await late.sources.listElsewhere())[0].gitRemote, 'edited where there is no repository, the address stays known');
});

test('a folder moved into a new one stays there', async () => {
  const { win, mac } = await pair();
  const at = folders => ({ projects: win.json(PROJECTS).projects.map(p => ({ ...p, folderId: 'f1' })), folders, rootOrder: [folders.at(-1).id] });
  win.write(PROJECTS, at([{ id: 'f1', name: 'Work', parentId: null, children: ['p1'] }])); await win.go(); await mac.go();
  win.write(PROJECTS, at([{ id: 'f1', name: 'Work', parentId: 'f2', children: ['p1'] }, { id: 'f2', name: 'All', parentId: null, children: ['f1'] }]));
  await win.go(); await mac.go(); await win.go();
  for (const pc of [win, mac]) assert.deepEqual(pc.json(PROJECTS).folders.map(f => [f.id, f.parentId]).sort(), [['f1', 'f2'], ['f2', null]]);
});

test('a server restored from a backup gets back what it lost', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('a')}/SKILL.md`, 'v1'); win.write(`${SKILL('gone')}/SKILL.md`, 'x'); await win.join(); await mac.join();
  const backup = ['items', 'history'].map(table => [table, server.db.prepare(`SELECT * FROM ${table}`).all()]), { seq } = server.db.prepare('SELECT seq FROM accounts').get();
  win.write(`${SKILL('a')}/SKILL.md`, 'v2'); await win.go(); win.write(`${SKILL('a')}/SKILL.md`, 'v3'); win.write(`${SKILL('b')}/SKILL.md`, 'new'); win.remove(SKILL('gone'));
  await win.go(); await mac.go();
  for (const [table, rows] of backup) { server.db.exec(`DELETE FROM ${table}`); for (const r of rows) server.db.prepare(`INSERT INTO ${table} (${Object.keys(r)}) VALUES (${Object.keys(r).map(() => '?')})`).run(...Object.values(r)); }
  server.db.prepare('UPDATE accounts SET seq = ?').run(seq);
  await win.go(); await mac.go(); await win.go();
  const fresh = computer('fresh'); await fresh.join();
  for (const pc of [win, mac, fresh]) assert.deepEqual([pc.read(`${SKILL('a')}/SKILL.md`), pc.read(`${SKILL('b')}/SKILL.md`), pc.has(SKILL('gone'))], ['v3', 'new', false]);
});

test('projects waiting for a folder stay with the account they came from', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(PROJECTS, store([{ id: 'p1', name: 'Site', path: win.home }])); mac.write(PROJECTS, store([]));
  await win.join(); await mac.join(); assert.equal((await mac.sources.listElsewhere()).length, 1);
  await mac.sync.reset(); win.write(PROJECTS, store([])); await win.go();
  await mac.join(); await win.go();
  assert.deepEqual([await mac.sources.listElsewhere(), await win.sources.listElsewhere()], [[], []]);
});

test('signing in to another account does not carry over what the first one was waiting for', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(PROJECTS, store([{ id: 'p1', name: 'Site', path: win.home }])); mac.write(PROJECTS, store([]));
  await win.join(); await mac.join(); assert.equal((await mac.sources.listElsewhere()).length, 1);
  const other = await server.accounts.signUp('b@example.com', 'correct horse battery'), otherKey = createAccountKey();
  await mac.sync.reset(); mac.token = server.accounts.addDevice(other.id, { name: 'mac' }).token;
  await mac.sync.start({ id: other.id, key: otherKey }); clean(mac);
  assert.deepEqual(await mac.sources.listElsewhere(), []);
  const project = createItemId(otherKey)('project/p1');
  assert.equal(server.db.prepare('SELECT COUNT(*) AS n FROM items WHERE account_id = ? AND id = ?').get(other.id, project).n, 0);
});

test('a full account keeps what it cannot save elsewhere', async () => {
  const win = computer('win'), mac = computer('mac');
  win.write(`${SKILL('demo')}/SKILL.md`, 'account'); mac.write(`${SKILL('demo')}/SKILL.md`, 'mac '.repeat(20)); await win.join();
  win.write(`${SKILL('other')}/SKILL.md`, 'fine'); await win.go();
  server.items.config.maxAccountBytes = 1;
  await mac.sync.start({ id: account.id, key });
  assert.equal(mac.sync.status().error.code, 'quota');
  assert.match(mac.read(`${SKILL('demo')}/SKILL.md`), /^mac/); assert.equal(mac.read(`${SKILL('other')}/SKILL.md`), 'fine');
});

test('nothing to do costs one read and no write', async () => {
  const { win } = await pair();
  win.calls.length = 0;
  await win.go();
  assert.equal(win.calls.length, 1, win.calls.join());
  assert.match(win.calls[0], /^GET/);
});

test('a setting on "default" (null) is a value, not a deletion: it travels, and two computers fall silent', async () => {
  const SETTINGS = '.claude-terminal/settings.json';
  const win = computer('win'), mac = computer('mac');
  win.write(SETTINGS, { chatModel: null, chatAutoCompactWindow: null }); mac.write(SETTINGS, { chatModel: 'opus', chatAutoCompactWindow: null });
  await win.join(); await mac.join();
  assert.deepEqual(mac.json(SETTINGS), { chatModel: null, chatAutoCompactWindow: null });
  const { head } = await win.syncDeps.request('GET', '/v2/items?since=0');
  for (let i = 0; i < 3; i++) { await win.go(); await mac.go(); }
  assert.equal((await win.syncDeps.request('GET', '/v2/items?since=0')).head, head, 'nothing was sent again');

  win.write(SETTINGS, { chatModel: 'opus', chatAutoCompactWindow: 200000 });
  await win.go(); await mac.go();
  assert.deepEqual(mac.json(SETTINGS), { chatModel: 'opus', chatAutoCompactWindow: 200000 });
  mac.write(SETTINGS, { chatModel: null, chatAutoCompactWindow: 200000 });
  await mac.go(); await win.go(); await mac.go();
  assert.deepEqual([win.json(SETTINGS).chatModel, mac.json(SETTINGS).chatModel], [null, null]);
});
