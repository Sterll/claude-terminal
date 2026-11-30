/**
 * Issue #265: the MCP plugin and skill listings read the files Claude Code and
 * the app actually write.
 *
 *  - `plugin_list` treated `installed_plugins.json` as an array of plugins. The
 *    CLI writes `{ version: 2, plugins: { "<name>@<marketplace>": [entry] } }`,
 *    so `plugins.length` was undefined and every install read as "No plugins
 *    installed."
 *  - `plugin_catalog` made the same mistake with `known_marketplaces.json`, an
 *    object keyed by marketplace name.
 *  - `marketplace_installed` iterated `marketplace.json`'s `installed`, which
 *    MarketplaceService writes as an object keyed by skill id: "marketplaceSkills
 *    is not iterable".
 *  - `app_info` looked for package.json two levels up from tools/, which is
 *    `resources/` in a clone and outside app.asar in a build: always "unknown".
 *
 * The fixtures below are the shapes found on a real machine.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

let home;
let dataDir;
const saved = {};

function setEnv(key, value) {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function load(module) {
  jest.resetModules();
  return require(`../../resources/mcp-servers/tools/${module}.js`);
}

function write(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2), 'utf8');
}

async function text(module, tool, args = {}) {
  const res = await load(module).handle(tool, args);
  return { text: res.content[0].text, isError: !!res.isError };
}

const pluginsDir = () => path.join(home, '.claude', 'plugins');

function writeInstalledV2() {
  const cache = path.join(pluginsDir(), 'cache', 'claude-plugins-official');
  write(path.join(cache, 'frontend-design', '1.1.1', '.claude-plugin', 'plugin.json'), {
    name: 'frontend-design',
    description: 'Distinctive frontend design',
  });
  write(path.join(pluginsDir(), 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'frontend-design@claude-plugins-official': [{
        scope: 'user',
        installPath: path.join(cache, 'frontend-design', '1.1.1'),
        version: '1.1.1',
        installedAt: '2026-01-02T23:47:58.004Z',
      }],
      'claude-code-wakatime@wakatime': [{
        scope: 'project',
        installPath: path.join(pluginsDir(), 'cache', 'wakatime', 'claude-code-wakatime', '2.0.0'),
        version: '2.0.0',
      }],
      'empty@nowhere': [],
    },
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-plugin-mcp-'));
  dataDir = path.join(home, '.claude-terminal');
  fs.mkdirSync(dataDir, { recursive: true });
  setEnv('HOME', home);
  setEnv('USERPROFILE', home);
  setEnv('CT_DATA_DIR', dataDir);
  setEnv('CT_APP_VERSION', undefined);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete saved[key];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('plugin_list', () => {
  test('lists the plugins of a version 2 installed_plugins.json', async () => {
    writeInstalledV2();
    const { text: out, isError } = await text('plugins', 'plugin_list');
    expect(isError).toBe(false);
    expect(out).toMatch(/^Installed plugins \(2\)/);
    expect(out).toContain('frontend-design v1.1.1');
    expect(out).toContain('Description: Distinctive frontend design');
    expect(out).toContain('Marketplace: claude-plugins-official');
    expect(out).toContain('claude-code-wakatime v2.0.0');
    expect(out).toContain('Marketplace: wakatime');
    expect(out).toContain('Scope: project');
    expect(out).not.toContain('empty');
  });

  test('says none when the file is missing or holds no plugin', async () => {
    expect((await text('plugins', 'plugin_list')).text).toBe('No plugins installed.');
    write(path.join(pluginsDir(), 'installed_plugins.json'), { version: 2, plugins: {} });
    expect((await text('plugins', 'plugin_list')).text).toBe('No plugins installed.');
  });

  test('still reads a list of entries', () => {
    const { listInstalledPlugins } = load('plugins');
    expect(listInstalledPlugins({ plugins: [{ name: 'a' }, null] })).toEqual([{ name: 'a' }]);
    expect(listInstalledPlugins([{ name: 'b' }])).toEqual([{ name: 'b' }]);
    expect(listInstalledPlugins({ plugins: 'nope' })).toEqual([]);
    expect(listInstalledPlugins(null)).toEqual([]);
  });
});

describe('plugin_catalog', () => {
  function writeMarketplaces() {
    const official = path.join(pluginsDir(), 'marketplaces', 'claude-plugins-official');
    write(path.join(official, '.claude-plugin', 'marketplace.json'), {
      name: 'claude-plugins-official',
      plugins: [
        { name: 'frontend-design', description: 'Distinctive frontend design', version: '1.1.1' },
        { name: 'github', description: 'GitHub tools' },
      ],
    });
    write(path.join(pluginsDir(), 'known_marketplaces.json'), {
      'claude-plugins-official': {
        source: { source: 'github', repo: 'anthropics/claude-plugins-official' },
        installLocation: official,
        lastUpdated: '2026-11-29T23:47:26.754Z',
      },
      wakatime: {
        source: { source: 'git', url: 'https://github.com/wakatime/claude-code-wakatime.git' },
        installLocation: path.join(pluginsDir(), 'marketplaces', 'wakatime'),
      },
    });
  }

  test('lists the marketplaces of known_marketplaces.json', async () => {
    writeMarketplaces();
    const { text: out } = await text('plugins', 'plugin_catalog');
    expect(out).toMatch(/^Known marketplaces \(2\)/);
    expect(out).toContain('URL: https://github.com/anthropics/claude-plugins-official');
    expect(out).toContain('Plugins: 2');
    expect(out).toContain('URL: https://github.com/wakatime/claude-code-wakatime.git');
  });

  test('lists what one marketplace offers and what is installed from it', async () => {
    writeMarketplaces();
    writeInstalledV2();
    const { text: out, isError } = await text('plugins', 'plugin_catalog', { marketplace: 'claude-plugins-official' });
    expect(isError).toBe(false);
    expect(out).toContain('- frontend-design v1.1.1 [installed]');
    expect(out).toContain('- github\n  GitHub tools');
  });

  test('says none when no marketplace is registered', async () => {
    expect((await text('plugins', 'plugin_catalog')).text).toMatch(/^No marketplaces registered/);
  });
});

describe('marketplace_installed', () => {
  test('lists the skills marketplace.json keys by id, without listing them twice', async () => {
    const skillsDir = path.join(home, '.claude', 'skills');
    write(path.join(skillsDir, 'shadcn-ui', 'SKILL.md'), '---\nname: shadcn-ui\n---\n');
    write(path.join(skillsDir, 'local-only', 'SKILL.md'), '---\nname: local-only\ndescription: Mine\n---\n');
    write(path.join(dataDir, 'marketplace.json'), {
      installed: {
        'shadcn-ui': {
          skillId: 'shadcn-ui',
          name: 'shadcn-ui',
          source: 'google-labs-code/stitch-skills',
          installedAt: '2026-02-10T23:59:41.841Z',
          path: path.join(skillsDir, 'shadcn-ui'),
        },
      },
    });

    const { text: out, isError } = await text('marketplace', 'marketplace_installed');
    expect(isError).toBe(false);
    expect(out).toMatch(/^Installed skills \(2\)/);
    expect(out).toContain('Source: marketplace (google-labs-code/stitch-skills)');
    expect(out).toContain('local-only');
    expect(out.match(/shadcn-ui/g)).toHaveLength(1);
  });

  test('reads an array, and ignores a manifest of the wrong type', () => {
    const { listMarketplaceSkills } = load('marketplace');
    expect(listMarketplaceSkills({ installed: [{ name: 'a' }] })).toEqual([{ name: 'a' }]);
    expect(listMarketplaceSkills({ installed: { b: { skillId: 'b' } } })).toEqual([{ skillId: 'b', name: 'b' }]);
    expect(listMarketplaceSkills({ installed: 'x' })).toEqual([]);
    expect(listMarketplaceSkills({})).toEqual([]);
  });
});

describe('app_info version', () => {
  test('uses the version the app passes in the env', async () => {
    setEnv('CT_APP_VERSION', '9.8.7');
    expect((await text('settings', 'app_info')).text).toContain('Version: 9.8.7');
  });

  test('falls back to the repository package.json from a clone', async () => {
    const { version } = require('../../package.json');
    expect((await text('settings', 'app_info')).text).toContain(`Version: ${version}`);
  });
});
