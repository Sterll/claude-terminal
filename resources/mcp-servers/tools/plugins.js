'use strict';

/**
 * Plugins Tools Module for Claude Terminal MCP
 *
 * Provides Claude Code plugin management tools: list, install, uninstall, catalog.
 */

const fs = require('fs');
const path = require('path');
const { runInstallRequest } = require('./_installRequests');

// -- Logging ------------------------------------------------------------------

function log(...args) {
  process.stderr.write(`[ct-mcp:plugins] ${args.join(' ')}\n`);
}

// -- Data access --------------------------------------------------------------

function getClaudeDir() {
  return path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude');
}

function loadInstalledPlugins() {
  const file = path.join(getClaudeDir(), 'plugins', 'installed_plugins.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log('Error reading installed_plugins.json:', e.message);
  }
  return null;
}

function loadKnownMarketplaces() {
  const file = path.join(getClaudeDir(), 'plugins', 'known_marketplaces.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log('Error reading known_marketplaces.json:', e.message);
  }
  return null;
}

/**
 * The installed plugins in installed_plugins.json, one per plugin key.
 *
 * Claude Code writes `{ version: 2, plugins: { "<name>@<marketplace>": [entry, ...] } }`,
 * one array per key whose first entry is the active install (PluginService reads it
 * the same way). A bare entry object instead of an array, and a top-level array of
 * entries, are accepted so a different shape lists rather than reads as empty.
 */
function listInstalledPlugins(data) {
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data)) return data.filter(p => p && typeof p === 'object');
  const plugins = data.plugins;
  if (Array.isArray(plugins)) return plugins.filter(p => p && typeof p === 'object');
  if (!plugins || typeof plugins !== 'object') return [];

  const list = [];
  for (const [key, value] of Object.entries(plugins)) {
    const entry = Array.isArray(value) ? value[0] : value;
    if (!entry || typeof entry !== 'object') continue;
    const at = key.lastIndexOf('@');
    list.push({
      ...entry,
      key,
      name: entry.name || (at > 0 ? key.slice(0, at) : key),
      marketplace: entry.marketplace || (at > 0 ? key.slice(at + 1) : ''),
    });
  }
  return list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** The plugin's own manifest, for its description. Missing or unreadable is not an error. */
function readPluginManifest(installPath) {
  if (typeof installPath !== 'string' || !installPath) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(installPath, '.claude-plugin', 'plugin.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The registered marketplaces in known_marketplaces.json, an object keyed by
 * marketplace name (`{ "<name>": { source, installLocation, lastUpdated } }`).
 * An array of `{ name, url }` is accepted too.
 */
function listKnownMarketplaces(data) {
  if (!data || typeof data !== 'object') return [];
  const raw = Array.isArray(data) ? data : (Array.isArray(data.marketplaces) ? data.marketplaces : null);
  if (raw) return raw.filter(m => m && typeof m === 'object');

  return Object.entries(data)
    .filter(([, m]) => m && typeof m === 'object')
    .map(([name, m]) => {
      const source = m.source && typeof m.source === 'object' ? m.source : {};
      const url = m.url
        || source.url
        || (source.repo ? `https://github.com/${source.repo}` : '')
        || source.path
        || '';
      const catalog = readMarketplaceCatalog(m);
      const pluginCount = catalog ? catalog.plugins.length : null;
      return { ...m, name: m.name || name, url, pluginCount };
    });
}

/** A marketplace's own catalog (`.claude-plugin/marketplace.json`), or null when not cloned. */
function readMarketplaceCatalog(marketplace) {
  if (!marketplace || typeof marketplace.installLocation !== 'string' || !marketplace.installLocation) return null;
  try {
    const catalog = JSON.parse(fs.readFileSync(
      path.join(marketplace.installLocation, '.claude-plugin', 'marketplace.json'), 'utf8'));
    return catalog && Array.isArray(catalog.plugins) ? catalog : null;
  } catch {
    return null;
  }
}

/**
 * Which plugin of which registered marketplace a plugin_install call means.
 * `plugin` may be `name` or `name@marketplace`; `marketplace` a name or a URL.
 * Without a marketplace, every registered catalog is searched and the name must
 * be unique among them.
 *
 * @returns {{ plugin: string, marketplace: string } | { error: string }}
 */
function resolvePluginInstall(pluginArg, marketplaceArg, marketplaces) {
  let pluginName = String(pluginArg).trim();
  let wanted = marketplaceArg ? String(marketplaceArg).trim() : '';
  const at = pluginName.lastIndexOf('@');
  if (at > 0) {
    const fromKey = pluginName.slice(at + 1);
    pluginName = pluginName.slice(0, at);
    if (wanted && wanted.toLowerCase() !== fromKey.toLowerCase()) {
      return { error: `"${pluginArg}" names marketplace "${fromKey}" but marketplace "${wanted}" was given.` };
    }
    wanted = fromKey;
  }
  if (!pluginName) return { error: 'Missing plugin name.' };
  if (!marketplaces.length) {
    return { error: 'No marketplaces registered. Add one in Claude Terminal (Plugins, Marketplaces) first.' };
  }

  let candidates = marketplaces;
  if (wanted) {
    const target = wanted.toLowerCase();
    candidates = marketplaces.filter(m =>
      (m.name || '').toLowerCase() === target || (m.url || '').toLowerCase() === target);
    if (!candidates.length) {
      return { error: `Marketplace "${wanted}" is not registered. Use plugin_catalog to see the registered ones.` };
    }
  }

  const matches = [];
  for (const m of candidates) {
    const catalog = readMarketplaceCatalog(m);
    const entry = catalog && catalog.plugins.find(p => p && typeof p.name === 'string'
      && p.name.toLowerCase() === pluginName.toLowerCase());
    if (entry) matches.push({ plugin: entry.name, marketplace: m.name });
  }

  if (!matches.length) {
    return {
      error: wanted
        ? `Plugin "${pluginName}" is not in the catalog of "${candidates[0].name}". Use plugin_catalog with that marketplace to see what it offers.`
        : `Plugin "${pluginName}" is in none of the registered marketplaces. Use plugin_catalog to browse them.`,
    };
  }
  if (matches.length > 1) {
    return {
      error: `Plugin "${pluginName}" is offered by several marketplaces: ${matches.map(m => m.marketplace).join(', ')}. `
        + 'Pass marketplace, or the plugin as name@marketplace.',
    };
  }
  return matches[0];
}

/**
 * Which installed plugin a plugin_uninstall call means: `name@marketplace`
 * exactly, or a bare name that only one installed plugin carries.
 *
 * @returns {{ pluginKey: string } | { error: string }}
 */
function resolvePluginUninstall(pluginArg, installed) {
  const wanted = String(pluginArg).trim().toLowerCase();
  const byKey = installed.find(p => String(p.key || '').toLowerCase() === wanted);
  if (byKey) return { pluginKey: byKey.key };
  const byName = installed.filter(p => String(p.name || '').toLowerCase() === wanted && p.key);
  if (byName.length === 1) return { pluginKey: byName[0].key };
  if (byName.length > 1) {
    return { error: `Several installed plugins are named "${pluginArg}": ${byName.map(p => p.key).join(', ')}. Pass the full name@marketplace.` };
  }
  return { error: `No installed plugin named "${pluginArg}". Use plugin_list to see what is installed.` };
}

/** What a request that came back without an answer means for the caller. */
function unansweredMessage(state, what) {
  if (state === 'not-picked-up') {
    return `Claude Terminal did not pick up the request to ${what}. Is the app running? Nothing was changed.`;
  }
  return `Claude Terminal is still working on the request to ${what}. Check with plugin_list in a moment.`;
}

// -- Tool definitions ---------------------------------------------------------

const tools = [
  {
    name: 'plugin_list',
    description: 'List all Claude Code plugins currently installed.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'plugin_install',
    description: 'Install a Claude Code plugin from one of the registered marketplaces (see plugin_catalog). Claude Terminal runs the install and this call waits for the result.',
    inputSchema: {
      type: 'object',
      properties: {
        plugin: { type: 'string', description: 'Plugin name, or name@marketplace' },
        marketplace: { type: 'string', description: 'Marketplace name or URL. Needed only when several registered marketplaces offer a plugin of that name.' },
      },
      required: ['plugin'],
    },
  },
  {
    name: 'plugin_uninstall',
    description: 'Uninstall a Claude Code plugin. Claude Terminal removes it and this call waits for the result.',
    inputSchema: {
      type: 'object',
      properties: {
        plugin: { type: 'string', description: 'Installed plugin name, or name@marketplace (see plugin_list)' },
      },
      required: ['plugin'],
    },
  },
  {
    name: 'plugin_catalog',
    description: 'Browse available plugins from registered marketplaces.',
    inputSchema: {
      type: 'object',
      properties: {
        marketplace: { type: 'string', description: 'Specific marketplace URL to browse. If omitted, lists all known marketplaces.' },
      },
    },
  },
];

// -- Tool handler -------------------------------------------------------------

/** How long an install or uninstall waits for the app. Shortened by the tests. */
let installTimeoutMs = 60000;

async function handle(name, args) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  try {
    if (name === 'plugin_list') {
      const plugins = listInstalledPlugins(loadInstalledPlugins());
      if (!plugins.length) return ok('No plugins installed.');

      const lines = plugins.map(p => {
        const manifest = readPluginManifest(p.installPath);
        const description = p.description || (manifest && manifest.description) || '';
        const parts = [`${p.name || '(unnamed)'}`];
        if (p.version) parts[0] += ` v${p.version}`;
        if (description) parts.push(`  Description: ${description}`);
        if (p.marketplace) parts.push(`  Marketplace: ${p.marketplace}`);
        if (p.scope) parts.push(`  Scope: ${p.scope}`);
        if (p.source) parts.push(`  Source: ${typeof p.source === 'string' ? p.source : JSON.stringify(p.source)}`);
        return parts.join('\n');
      });

      return ok(`Installed plugins (${plugins.length}):\n\n${lines.join('\n\n')}`);
    }

    if (name === 'plugin_install') {
      if (!args.plugin) return fail('Missing required parameter: plugin');
      const target = resolvePluginInstall(args.plugin, args.marketplace, listKnownMarketplaces(loadKnownMarketplaces()));
      if (target.error) return fail(target.error);

      const label = `${target.plugin}@${target.marketplace}`;
      const result = await runInstallRequest('plugins', {
        action: 'install', plugin: target.plugin, marketplace: target.marketplace,
      }, { timeoutMs: installTimeoutMs });
      if (result.state !== 'done') return fail(unansweredMessage(result.state, `install ${label}`));
      if (!result.success) return fail(`Could not install ${label}: ${result.error || 'unknown error'}`);
      return ok(`Installed ${label}. New Claude sessions load it; a running session needs a restart to see it.`);
    }

    if (name === 'plugin_uninstall') {
      if (!args.plugin) return fail('Missing required parameter: plugin');
      const target = resolvePluginUninstall(args.plugin, listInstalledPlugins(loadInstalledPlugins()));
      if (target.error) return fail(target.error);

      const result = await runInstallRequest('plugins', {
        action: 'uninstall', pluginKey: target.pluginKey,
      }, { timeoutMs: installTimeoutMs });
      if (result.state !== 'done') return fail(unansweredMessage(result.state, `uninstall ${target.pluginKey}`));
      if (!result.success) return fail(`Could not uninstall ${target.pluginKey}: ${result.error || 'unknown error'}`);
      return ok(`Uninstalled ${target.pluginKey}.`);
    }

    if (name === 'plugin_catalog') {
      const data = loadKnownMarketplaces();
      if (!data) return ok('No marketplaces registered. Add marketplaces in Claude Terminal settings.');

      const marketplaces = listKnownMarketplaces(data);
      if (!marketplaces.length) return ok('No marketplaces registered. Add marketplaces in Claude Terminal settings.');

      if (args.marketplace) {
        const target = args.marketplace.toLowerCase();
        const found = marketplaces.find(m =>
          (m.url || '').toLowerCase() === target ||
          (m.name || '').toLowerCase() === target
        );

        if (!found) return fail(`Marketplace "${args.marketplace}" not found. Use plugin_catalog without arguments to see all known marketplaces.`);

        let output = `# ${found.name || found.url}\n`;
        output += `URL: ${found.url || '?'}\n`;
        if (found.description) output += `Description: ${found.description}\n`;
        if (found.pluginCount != null) output += `Plugins: ${found.pluginCount}\n`;

        // The marketplace's own catalog, so "browse" actually lists what it offers
        const installed = new Set(listInstalledPlugins(loadInstalledPlugins()).map(p => p.key));
        const catalog = readMarketplaceCatalog(found);
        const entries = catalog ? catalog.plugins : [];
        const rows = entries
          .filter(p => p && typeof p.name === 'string')
          .map(p => {
            const flag = installed.has(`${p.name}@${found.name}`) ? ' [installed]' : '';
            const head = `- ${p.name}${p.version ? ` v${p.version}` : ''}${flag}`;
            return p.description ? `${head}\n  ${p.description}` : head;
          });
        if (rows.length) output += `\n${rows.join('\n')}\n`;
        return ok(output);
      }

      const lines = marketplaces.map(m => {
        const parts = [`${m.name || m.url || '(unnamed)'}`];
        if (m.url) parts.push(`  URL: ${m.url}`);
        if (m.description) parts.push(`  Description: ${m.description}`);
        if (m.pluginCount != null) parts.push(`  Plugins: ${m.pluginCount}`);
        return parts.join('\n');
      });

      return ok(`Known marketplaces (${marketplaces.length}):\n\n${lines.join('\n\n')}`);
    }

    return fail(`Unknown plugin tool: ${name}`);
  } catch (error) {
    log(`Error in ${name}:`, error.message);
    return fail(`Plugin error: ${error.message}`);
  }
}

// -- Cleanup ------------------------------------------------------------------

async function cleanup() {}

// -- Exports ------------------------------------------------------------------

module.exports = {
  tools, handle, cleanup,
  listInstalledPlugins, listKnownMarketplaces, resolvePluginInstall, resolvePluginUninstall,
  _setInstallTimeout(ms) { installTimeoutMs = ms; },
};
