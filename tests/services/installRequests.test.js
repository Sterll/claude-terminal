/**
 * The MCP plugin and skill installs, end to end.
 *
 * plugin_install, plugin_uninstall, marketplace_install and
 * marketplace_uninstall used to drop a trigger file nobody read and report
 * that the work "will run asynchronously in Claude Terminal". They now resolve
 * the exact target, hand it to InstallRequestService through the trigger
 * directory, and wait for its answer.
 *
 * The "app" here is the same loop services/index.js runs (read, unlink, hand
 * over), driving the real InstallRequestService with stand-in services.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const InstallRequestService = require('../../src/main/services/InstallRequestService');

let home;
let dataDir;
let app;
const saved = {};

function setEnv(key, value) {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function write(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
}

function loadTool(name) {
  jest.resetModules();
  const tool = require(`../../resources/mcp-servers/tools/${name}.js`);
  tool._setInstallTimeout(3000);
  return tool;
}

/** The trigger sweep of services/index.js, over the two install directories. */
function startApp(deps) {
  const calls = [];
  const timer = setInterval(() => {
    for (const kind of ['plugins', 'marketplace']) {
      const dir = path.join(dataDir, kind, 'triggers');
      let files;
      try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { continue; }
      for (const file of files) {
        const full = path.join(dir, file);
        let data;
        try { data = JSON.parse(fs.readFileSync(full, 'utf8')); fs.unlinkSync(full); } catch { continue; }
        calls.push({ kind, data });
        InstallRequestService.handleRequest(kind, data, { dataDir, now: () => Date.now(), ...deps });
      }
    }
  }, 50);
  return { calls, stop: () => clearInterval(timer) };
}

async function call(tool, name, args) {
  const res = await tool.handle(name, args);
  return { text: res.content[0].text, isError: !!res.isError };
}

const pluginsDir = () => path.join(home, '.claude', 'plugins');

function writeMarketplaces() {
  for (const [name, plugins] of [
    ['official', [{ name: 'frontend-design' }, { name: 'github' }]],
    ['other', [{ name: 'github' }]],
  ]) {
    write(path.join(pluginsDir(), 'marketplaces', name, '.claude-plugin', 'marketplace.json'), { name, plugins });
  }
  write(path.join(pluginsDir(), 'known_marketplaces.json'), {
    official: {
      source: { source: 'github', repo: 'acme/official' },
      installLocation: path.join(pluginsDir(), 'marketplaces', 'official'),
    },
    other: {
      source: { source: 'git', url: 'https://example.com/other.git' },
      installLocation: path.join(pluginsDir(), 'marketplaces', 'other'),
    },
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-install-req-'));
  dataDir = path.join(home, '.claude-terminal');
  fs.mkdirSync(dataDir, { recursive: true });
  setEnv('HOME', home);
  setEnv('USERPROFILE', home);
  setEnv('CT_DATA_DIR', dataDir);
});

afterEach(() => {
  if (app) { app.stop(); app = null; }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete saved[key];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('InstallRequestService', () => {
  const fresh = (extra) => ({ requestId: 'req_1_abc', timestamp: new Date().toISOString(), ...extra });

  test('runs a plugin install and answers it', async () => {
    const plugins = { installPlugin: jest.fn(async () => ({ success: true })) };
    const answer = await InstallRequestService.handleRequest('plugins',
      fresh({ action: 'install', plugin: 'github', marketplace: 'official' }),
      { dataDir, now: () => Date.now(), plugins });
    expect(plugins.installPlugin).toHaveBeenCalledWith('official', 'github');
    expect(answer).toEqual({ success: true, action: 'install' });
    const file = path.join(dataDir, 'plugins', 'responses', 'req_1_abc.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ requestId: 'req_1_abc', success: true, action: 'install' });
  });

  test('never runs a request in the old format or one nobody waits for any more', async () => {
    const plugins = { installPlugin: jest.fn(), uninstallPlugin: jest.fn() };
    const deps = { dataDir, now: () => Date.now(), plugins };
    // What the old tool wrote: no requestId
    expect(await InstallRequestService.handleRequest('plugins',
      { action: 'install', plugin: 'github', timestamp: new Date().toISOString() }, deps)).toBeNull();
    // Past the age a tool still waits
    const old = new Date(Date.now() - InstallRequestService.REQUEST_MAX_AGE_MS - 1000).toISOString();
    expect(await InstallRequestService.handleRequest('plugins',
      fresh({ action: 'install', plugin: 'github', marketplace: 'official', timestamp: old }), deps)).toBeNull();
    // A request id that is not a plain file name
    expect(await InstallRequestService.handleRequest('plugins',
      fresh({ requestId: '../../evil', action: 'uninstall', pluginKey: 'a@b' }), deps)).toBeNull();
    expect(plugins.installPlugin).not.toHaveBeenCalled();
    expect(plugins.uninstallPlugin).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dataDir, 'plugins', 'responses'))).toBe(false);
  });

  test('refuses a skill source that is not owner/repo, and reports a thrown install', async () => {
    const marketplace = { installSkill: jest.fn(async () => { throw new Error('Clone failed: nope'); }) };
    const deps = { dataDir, now: () => Date.now(), marketplace };
    const refused = await InstallRequestService.handleRequest('marketplace',
      fresh({ action: 'install', source: 'https://evil.example/x', skillId: 'x' }), deps);
    expect((await InstallRequestService.handleRequest('marketplace',
      fresh({ requestId: 'req_3_abc', action: 'install', source: '../..', skillId: 'x' }), deps)).success).toBe(false);
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/Invalid skill source/);
    expect(marketplace.installSkill).not.toHaveBeenCalled();

    const thrown = await InstallRequestService.handleRequest('marketplace',
      fresh({ requestId: 'req_2_abc', action: 'install', source: 'acme/skills', skillId: 'x' }), deps);
    expect(thrown).toEqual({ success: false, action: 'install', error: 'Clone failed: nope' });
  });
});

describe('plugin_install / plugin_uninstall', () => {
  test('installs the plugin the catalog names and says so once the app has done it', async () => {
    writeMarketplaces();
    const plugins = { installPlugin: jest.fn(async () => ({ success: true })) };
    app = startApp({ plugins });
    const { text, isError } = await call(loadTool('plugins'), 'plugin_install', { plugin: 'frontend-design' });
    expect(isError).toBe(false);
    expect(text).toMatch(/^Installed frontend-design@official\./);
    expect(plugins.installPlugin).toHaveBeenCalledWith('official', 'frontend-design');
  });

  test('passes the failure through', async () => {
    writeMarketplaces();
    app = startApp({ plugins: { installPlugin: async () => ({ success: false, error: 'Catalog not found' }) } });
    const { text, isError } = await call(loadTool('plugins'), 'plugin_install', { plugin: 'github@other' });
    expect(isError).toBe(true);
    expect(text).toBe('Could not install github@other: Catalog not found');
  });

  test('says the app did not answer, and takes the request back so it never runs later', async () => {
    writeMarketplaces();
    const tool = loadTool('plugins');
    tool._setInstallTimeout(300);
    const { text, isError } = await call(tool, 'plugin_install', { plugin: 'frontend-design' });
    expect(isError).toBe(true);
    expect(text).toMatch(/did not pick up the request to install frontend-design@official/);
    expect(fs.readdirSync(path.join(dataDir, 'plugins', 'triggers'))).toEqual([]);
  });

  test('uninstalls by bare name when only one installed plugin carries it', async () => {
    write(path.join(pluginsDir(), 'installed_plugins.json'), {
      version: 2,
      plugins: { 'github@official': [{ installPath: '/x', version: '1' }] },
    });
    const plugins = { uninstallPlugin: jest.fn(async () => ({ success: true })) };
    app = startApp({ plugins });
    const { text } = await call(loadTool('plugins'), 'plugin_uninstall', { plugin: 'github' });
    expect(text).toBe('Uninstalled github@official.');
    expect(plugins.uninstallPlugin).toHaveBeenCalledWith('github@official');
  });

  test('resolves the target before asking the app anything', () => {
    writeMarketplaces();
    const { resolvePluginInstall, listKnownMarketplaces, resolvePluginUninstall } = loadTool('plugins');
    const known = listKnownMarketplaces(JSON.parse(fs.readFileSync(path.join(pluginsDir(), 'known_marketplaces.json'), 'utf8')));

    expect(resolvePluginInstall('github', '', known).error).toMatch(/several marketplaces: official, other/);
    expect(resolvePluginInstall('github', 'https://example.com/other.git', known)).toEqual({ plugin: 'github', marketplace: 'other' });
    expect(resolvePluginInstall('github@official', '', known)).toEqual({ plugin: 'github', marketplace: 'official' });
    expect(resolvePluginInstall('github@official', 'other', known).error).toMatch(/names marketplace "official"/);
    expect(resolvePluginInstall('nope', '', known).error).toMatch(/none of the registered marketplaces/);
    expect(resolvePluginInstall('github', 'missing', known).error).toMatch(/is not registered/);
    expect(resolvePluginInstall('x', '', []).error).toMatch(/No marketplaces registered/);

    const installed = [{ key: 'a@one', name: 'a' }, { key: 'a@two', name: 'a' }];
    expect(resolvePluginUninstall('a', installed).error).toMatch(/Several installed plugins/);
    expect(resolvePluginUninstall('A@TWO', installed)).toEqual({ pluginKey: 'a@two' });
    expect(resolvePluginUninstall('b', installed).error).toMatch(/No installed plugin/);
  });
});

describe('marketplace_install / marketplace_uninstall', () => {
  const searchResults = [
    { id: 'shadcn-ui/ui/shadcn', source: 'shadcn-ui/ui', skillId: 'shadcn', name: 'shadcn', installs: 435480 },
    { id: 'vercel-labs/json-render/shadcn', source: 'vercel-labs/json-render', skillId: 'shadcn', name: 'shadcn', installs: 2489 },
    { id: 'google-labs-code/stitch-skills/shadcn-ui', source: 'google-labs-code/stitch-skills', skillId: 'shadcn-ui', name: 'shadcn-ui', installs: 56371 },
  ];
  const search = async () => searchResults;

  test('installs the skill an Install id names and reports where it went', async () => {
    const marketplace = { installSkill: jest.fn(async () => ({ success: true, path: '/home/x/.claude/skills/shadcn' })) };
    app = startApp({ marketplace });
    const tool = loadTool('marketplace');
    tool._setSearch(search);
    const { text, isError } = await call(tool, 'marketplace_install', { skill: 'shadcn-ui/ui/shadcn' });
    expect(isError).toBe(false);
    expect(text).toBe('Installed skill shadcn-ui/ui/shadcn into /home/x/.claude/skills/shadcn. New Claude sessions load it.');
    expect(marketplace.installSkill).toHaveBeenCalledWith({ source: 'shadcn-ui/ui', skillId: 'shadcn', name: 'shadcn', installs: 435480 });
  });

  test('a bare id must name one repository', async () => {
    const { resolveSkillInstall } = loadTool('marketplace');
    expect((await resolveSkillInstall('shadcn', '', search)).error)
      .toMatch(/Several repositories publish "shadcn": shadcn-ui\/ui\/shadcn \(435480 installs\), vercel-labs\/json-render\/shadcn/);
    expect(await resolveSkillInstall('shadcn-ui', '', search))
      .toEqual({ source: 'google-labs-code/stitch-skills', skillId: 'shadcn-ui', name: 'shadcn-ui', installs: 56371 });
    expect(await resolveSkillInstall('shadcn', 'vercel-labs/json-render', search))
      .toEqual({ source: 'vercel-labs/json-render', skillId: 'shadcn', name: 'shadcn', installs: 2489 });
    expect((await resolveSkillInstall('missing', '', search)).error).toMatch(/No skill with the id "missing"/);
    expect((await resolveSkillInstall('../x', '', search)).error).toMatch(/Invalid repository/);
    expect((await resolveSkillInstall('a/..', '', search)).error).toMatch(/Invalid skill id/);
    expect((await resolveSkillInstall('x', '../..', search)).error).toMatch(/Invalid repository/);
    expect((await resolveSkillInstall('x', 'not a repo', search)).error).toMatch(/Invalid repository/);
  });

  test('only removes a skill marketplace.json records, never one written by hand', async () => {
    write(path.join(dataDir, 'marketplace.json'), {
      installed: { 'shadcn-ui': { skillId: 'shadcn-ui', name: 'shadcn-ui', source: 'google-labs-code/stitch-skills' } },
    });
    fs.mkdirSync(path.join(home, '.claude', 'skills', 'my-own'), { recursive: true });
    const marketplace = { uninstallSkill: jest.fn(() => ({ success: true })) };
    app = startApp({ marketplace });
    const tool = loadTool('marketplace');

    const refused = await call(tool, 'marketplace_uninstall', { skill: 'my-own' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/was not installed from the marketplace/);

    const done = await call(tool, 'marketplace_uninstall', { skill: 'shadcn-ui' });
    expect(done.text).toBe('Uninstalled skill shadcn-ui.');
    expect(marketplace.uninstallSkill).toHaveBeenCalledTimes(1);
    expect(marketplace.uninstallSkill).toHaveBeenCalledWith('shadcn-ui');
  });
});
