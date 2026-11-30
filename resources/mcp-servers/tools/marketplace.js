'use strict';

/**
 * Marketplace & Discovery Tools Module for Claude Terminal MCP
 *
 * Provides tools for searching and installing skills from the skills.sh marketplace,
 * and for browsing the official MCP server registry.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { runInstallRequest } = require('./_installRequests');

// -- Logging ------------------------------------------------------------------

function log(...args) {
  process.stderr.write(`[ct-mcp:marketplace] ${args.join(' ')}\n`);
}

// -- Data access --------------------------------------------------------------

function getDataDir() {
  return process.env.CT_DATA_DIR || '';
}

function getSkillsDir() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return path.join(home, '.claude', 'skills');
}

/** marketplace.json from the CT data directory; empty when absent or unreadable (read only). */
function loadMarketplaceManifest() {
  const file = path.join(getDataDir(), 'marketplace.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log('Error reading marketplace.json:', e.message);
  }
  return {};
}

/**
 * The skills recorded in marketplace.json. MarketplaceService writes
 * `installed` as an object keyed by skill id; an array is accepted too so an
 * older or hand-edited manifest still lists. Anything else lists nothing.
 */
function listMarketplaceSkills(manifest) {
  const installed = (manifest && (manifest.installed || manifest.skills)) || [];
  if (Array.isArray(installed)) return installed.filter(skill => skill && typeof skill === 'object');
  if (typeof installed !== 'object') return [];
  return Object.entries(installed)
    .filter(([, skill]) => skill && typeof skill === 'object')
    .map(([id, skill]) => ({ ...skill, name: skill.name || skill.skillId || id }));
}

// -- HTTP helper --------------------------------------------------------------

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 10000 }, (res) => {
      const { statusCode } = res;

      // Follow redirects (301, 302, 307, 308)
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.resume();
        return httpGet(res.headers.location).then(resolve, reject);
      }

      if (statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${statusCode} from ${url}`));
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(JSON.parse(body));
        } catch (_) {
          resolve(body);
        }
      });
      res.on('error', reject);
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request timeout (10s) for ${url}`));
    });

    req.on('error', reject);
  });
}

// -- Tool definitions ---------------------------------------------------------

const tools = [
  {
    name: 'marketplace_search',
    description: 'Search for skills on the skills.sh marketplace.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query for skills' },
        limit: { type: 'number', description: 'Maximum number of results (default: 10, max: 30)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'marketplace_featured',
    description: 'Get featured/popular skills from the skills.sh marketplace.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum number of results (default: 10)' },
      },
    },
  },
  {
    name: 'marketplace_install',
    description: 'Install a skill from the skills.sh marketplace into ~/.claude/skills. Claude Terminal clones and registers it, and this call waits for the result.',
    inputSchema: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'The skill\'s Install id from marketplace_search (owner/repo/skill), or a bare skill id when only one repository publishes it' },
        source: { type: 'string', description: 'Optional GitHub repository (owner/repo) publishing the skill, when skill is a bare id' },
      },
      required: ['skill'],
    },
  },
  {
    name: 'marketplace_uninstall',
    description: 'Uninstall a skill that was installed from the marketplace (see marketplace_installed). Skills written by hand are never removed.',
    inputSchema: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'Skill id or name to uninstall' },
      },
      required: ['skill'],
    },
  },
  {
    name: 'marketplace_installed',
    description: 'List all skills currently installed in Claude Terminal.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'mcp_registry_search',
    description: 'Search the official MCP server registry for MCP servers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query for MCP servers' },
        limit: { type: 'number', description: 'Maximum number of results (default: 10)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'mcp_registry_detail',
    description: 'Get detailed information about a specific MCP server from the registry.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server ID or name from the MCP registry' },
      },
      required: ['server'],
    },
  },
];

// -- Formatting helpers -------------------------------------------------------

function formatSkillResult(skill) {
  const parts = [skill.name || skill.slug || '(unknown)'];
  if (skill.description) parts.push(`  ${skill.description}`);
  if (skill.author) parts.push(`  Author: ${skill.author}`);
  if (skill.source) parts.push(`  Repository: ${skill.source}`);
  if (skill.installs != null) parts.push(`  Installs: ${skill.installs}`);
  if (skill.downloads != null) parts.push(`  Downloads: ${skill.downloads}`);
  if (skill.slug) parts.push(`  Slug: ${skill.slug}`);
  // What marketplace_install takes
  if (skill.source && skill.skillId) parts.push(`  Install id: ${skill.source}/${skill.skillId}`);
  return parts.join('\n');
}

/** `owner/repo` on GitHub, as skills.sh reports a skill's source; no `.` or `..` part. */
const GITHUB_SOURCE = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const SKILL_ID = /^[\w.-]+$/;

/**
 * Which skill of which repository a marketplace_install call means.
 * `owner/repo/skill` and `skill` + `source` are taken as given; a bare id is
 * looked up on skills.sh and must be published by exactly one repository.
 *
 * @param {(skillId: string) => Promise<object[]>} search - skills.sh results for a query
 * @returns {Promise<{ source: string, skillId: string, name: string, installs: number } | { error: string }>}
 */
async function resolveSkillInstall(skillArg, sourceArg, search) {
  const raw = String(skillArg).trim();
  let source = sourceArg ? String(sourceArg).trim() : '';
  let skillId = raw;

  const slash = raw.lastIndexOf('/');
  if (slash > 0) {
    if (source && source !== raw.slice(0, slash)) {
      return { error: `"${raw}" names repository "${raw.slice(0, slash)}" but source "${source}" was given.` };
    }
    source = raw.slice(0, slash);
    skillId = raw.slice(slash + 1);
  }
  if (!SKILL_ID.test(skillId) || skillId.includes('..')) return { error: `Invalid skill id: "${skillId}".` };
  if (source && !GITHUB_SOURCE.test(source)) return { error: `Invalid repository: "${source}" (expected owner/repo).` };

  let results;
  try {
    results = await search(skillId);
  } catch (err) {
    if (source) return { source, skillId, name: skillId, installs: 0 };
    return { error: `Could not look the skill up on skills.sh: ${err.message}` };
  }
  const exact = (results || []).filter(r => r && typeof r.skillId === 'string'
    && r.skillId.toLowerCase() === skillId.toLowerCase()
    && typeof r.source === 'string' && GITHUB_SOURCE.test(r.source));

  if (source) {
    const listed = exact.find(r => r.source.toLowerCase() === source.toLowerCase());
    return listed
      ? { source: listed.source, skillId: listed.skillId, name: listed.name || listed.skillId, installs: listed.installs || 0 }
      : { source, skillId, name: skillId, installs: 0 };
  }
  if (!exact.length) {
    return { error: `No skill with the id "${skillId}" on skills.sh. Use marketplace_search and pass the Install id it shows.` };
  }
  if (exact.length > 1) {
    const ids = exact
      .sort((a, b) => (b.installs || 0) - (a.installs || 0))
      .map(r => `${r.source}/${r.skillId} (${r.installs || 0} installs)`);
    return { error: `Several repositories publish "${skillId}": ${ids.join(', ')}. Pass the one you want as skill.` };
  }
  const [only] = exact;
  return { source: only.source, skillId: only.skillId, name: only.name || only.skillId, installs: only.installs || 0 };
}

/**
 * Which marketplace-installed skill a marketplace_uninstall call means, by id
 * or name. Only skills marketplace.json records: anything else under
 * ~/.claude/skills was put there by hand and is not this tool's to delete.
 *
 * @returns {{ skillId: string } | { error: string }}
 */
function resolveSkillUninstall(skillArg, installedSkills) {
  const wanted = String(skillArg).trim().toLowerCase();
  const match = installedSkills.find(s => String(s.skillId || '').toLowerCase() === wanted)
    || installedSkills.find(s => String(s.name || '').toLowerCase() === wanted);
  if (!match) {
    return { error: `"${skillArg}" was not installed from the marketplace, so it is not removed. marketplace_installed lists the skills this tool can uninstall.` };
  }
  return { skillId: match.skillId || match.name };
}

/** What a request that came back without an answer means for the caller. */
function unansweredMessage(state, what) {
  if (state === 'not-picked-up') {
    return `Claude Terminal did not pick up the request to ${what}. Is the app running? Nothing was changed.`;
  }
  return `Claude Terminal is still working on the request to ${what}. Check with marketplace_installed in a moment.`;
}

async function searchSkillsSh(query) {
  const data = await httpGet(`https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=30`);
  return Array.isArray(data) ? data : (data.results || data.skills || []);
}

/** How long an install waits for the app: a skill is a git clone. Shortened by the tests. */
let installTimeoutMs = 150000;
let searchImpl = searchSkillsSh;

function formatRegistryResult(server) {
  const parts = [server.name || server.id || '(unknown)'];
  if (server.description) parts.push(`  ${server.description}`);
  if (server.author) parts.push(`  Author: ${server.author}`);
  if (server.tools && Array.isArray(server.tools)) {
    parts.push(`  Tools: ${server.tools.length}`);
  } else if (server.toolCount != null) {
    parts.push(`  Tools: ${server.toolCount}`);
  }
  return parts.join('\n');
}

function parseFrontmatter(content) {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return {};
  const meta = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      meta[key] = value;
    }
  }
  return meta;
}

// -- Tool handler -------------------------------------------------------------

async function handle(name, args) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  try {
    // -- marketplace_search ---------------------------------------------------
    if (name === 'marketplace_search') {
      if (!args.query) return fail('Missing required parameter: query');

      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 30);
      const query = encodeURIComponent(args.query);
      const url = `https://skills.sh/api/search?q=${query}&limit=${limit}`;

      let data;
      try {
        data = await httpGet(url);
      } catch (err) {
        return fail(`Failed to search skills.sh: ${err.message}`);
      }

      const results = Array.isArray(data) ? data : (data.results || data.skills || []);
      if (!results.length) return ok(`No skills found for "${args.query}".`);

      const lines = results.slice(0, limit).map(formatSkillResult);
      return ok(`Marketplace search results for "${args.query}" (${lines.length}):\n\n${lines.join('\n\n')}`);
    }

    // -- marketplace_featured -------------------------------------------------
    if (name === 'marketplace_featured') {
      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 30);
      const url = `https://skills.sh/api/featured?limit=${limit}`;

      let data;
      try {
        data = await httpGet(url);
      } catch (err) {
        return fail(`Failed to fetch featured skills: ${err.message}`);
      }

      const results = Array.isArray(data) ? data : (data.results || data.skills || []);
      if (!results.length) return ok('No featured skills available.');

      const lines = results.slice(0, limit).map(formatSkillResult);
      return ok(`Featured skills (${lines.length}):\n\n${lines.join('\n\n')}`);
    }

    // -- marketplace_install --------------------------------------------------
    if (name === 'marketplace_install') {
      if (!args.skill) return fail('Missing required parameter: skill');
      const target = await resolveSkillInstall(args.skill, args.source, searchImpl);
      if (target.error) return fail(target.error);

      const label = `${target.source}/${target.skillId}`;
      const result = await runInstallRequest('marketplace', {
        action: 'install', ...target,
      }, { timeoutMs: installTimeoutMs });
      if (result.state !== 'done') return fail(unansweredMessage(result.state, `install ${label}`));
      if (!result.success) return fail(`Could not install ${label}: ${result.error || 'unknown error'}`);
      return ok(`Installed skill ${label}${result.path ? ` into ${result.path}` : ''}. New Claude sessions load it.`);
    }

    // -- marketplace_uninstall ------------------------------------------------
    if (name === 'marketplace_uninstall') {
      if (!args.skill) return fail('Missing required parameter: skill');
      const target = resolveSkillUninstall(args.skill, listMarketplaceSkills(loadMarketplaceManifest()));
      if (target.error) return fail(target.error);

      const result = await runInstallRequest('marketplace', {
        action: 'uninstall', skillId: target.skillId,
      }, { timeoutMs: installTimeoutMs });
      if (result.state !== 'done') return fail(unansweredMessage(result.state, `uninstall ${target.skillId}`));
      if (!result.success) return fail(`Could not uninstall ${target.skillId}: ${result.error || 'unknown error'}`);
      return ok(`Uninstalled skill ${target.skillId}.`);
    }

    // -- marketplace_installed ------------------------------------------------
    if (name === 'marketplace_installed') {
      const installedSkills = [];

      // Source 1: marketplace.json from CT data directory
      const marketplaceSkills = listMarketplaceSkills(loadMarketplaceManifest());
      const seenNames = new Set();

      for (const skill of marketplaceSkills) {
        const skillName = skill.name || skill.slug || '(unknown)';
        seenNames.add(skillName.toLowerCase());
        if (skill.skillId) seenNames.add(String(skill.skillId).toLowerCase());
        if (typeof skill.path === 'string') seenNames.add(path.basename(skill.path).toLowerCase());
        const parts = [skillName];
        if (skill.description) parts.push(`  ${skill.description}`);
        if (skill.installedAt || skill.installedDate) {
          parts.push(`  Installed: ${skill.installedAt || skill.installedDate}`);
        }
        parts.push(typeof skill.source === 'string' && skill.source
          ? `  Source: marketplace (${skill.source})`
          : '  Source: marketplace');
        installedSkills.push(parts.join('\n'));
      }

      // Source 2: ~/.claude/skills/ directory (SKILL.md files)
      const skillsDir = getSkillsDir();
      try {
        if (fs.existsSync(skillsDir)) {
          const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;

            const skillMdPath = path.join(skillsDir, entry.name, 'SKILL.md');
            if (!fs.existsSync(skillMdPath)) continue;

            // Skip if already listed from marketplace.json
            if (seenNames.has(entry.name.toLowerCase())) continue;

            const parts = [entry.name];
            try {
              const content = fs.readFileSync(skillMdPath, 'utf8');
              const meta = parseFrontmatter(content);
              if (meta.description) parts.push(`  ${meta.description}`);
              if (meta.author) parts.push(`  Author: ${meta.author}`);
            } catch (_) {}

            // Check directory modified time as proxy for install date
            try {
              const stat = fs.statSync(path.join(skillsDir, entry.name));
              parts.push(`  Installed: ${stat.mtime.toISOString().split('T')[0]}`);
            } catch (_) {}

            parts.push('  Source: local');
            installedSkills.push(parts.join('\n'));
          }
        }
      } catch (e) {
        log('Error scanning skills directory:', e.message);
      }

      if (!installedSkills.length) return ok('No skills installed.');

      return ok(`Installed skills (${installedSkills.length}):\n\n${installedSkills.join('\n\n')}`);
    }

    // -- mcp_registry_search --------------------------------------------------
    if (name === 'mcp_registry_search') {
      if (!args.query) return fail('Missing required parameter: query');

      const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 30);
      const query = encodeURIComponent(args.query);
      const url = `https://registry.modelcontextprotocol.io/v0.1/servers?q=${query}&limit=${limit}`;

      let data;
      try {
        data = await httpGet(url);
      } catch (err) {
        return fail(`Failed to search MCP registry: ${err.message}`);
      }

      const results = Array.isArray(data) ? data : (data.results || data.servers || []);
      if (!results.length) return ok(`No MCP servers found for "${args.query}".`);

      const lines = results.slice(0, limit).map(formatRegistryResult);
      return ok(`MCP Registry search results for "${args.query}" (${lines.length}):\n\n${lines.join('\n\n')}`);
    }

    // -- mcp_registry_detail --------------------------------------------------
    if (name === 'mcp_registry_detail') {
      if (!args.server) return fail('Missing required parameter: server');

      const serverId = encodeURIComponent(args.server);
      const url = `https://registry.modelcontextprotocol.io/v0.1/servers/${serverId}`;

      let data;
      try {
        data = await httpGet(url);
      } catch (err) {
        return fail(`Failed to fetch MCP server details: ${err.message}`);
      }

      if (!data || typeof data === 'string') {
        return fail(`MCP server "${args.server}" not found in registry.`);
      }

      let output = `# ${data.name || data.id || args.server}\n`;
      if (data.description) output += `${data.description}\n`;
      output += '\n';
      if (data.author) output += `Author: ${data.author}\n`;
      if (data.version) output += `Version: ${data.version}\n`;
      if (data.license) output += `License: ${data.license}\n`;
      if (data.repository || data.repo) output += `Repository: ${data.repository || data.repo}\n`;
      if (data.homepage) output += `Homepage: ${data.homepage}\n`;

      // Tools list
      if (data.tools && Array.isArray(data.tools) && data.tools.length) {
        output += `\n## Tools (${data.tools.length})\n`;
        for (const tool of data.tools) {
          if (typeof tool === 'string') {
            output += `  - ${tool}\n`;
          } else {
            output += `  - ${tool.name || '?'}`;
            if (tool.description) output += `: ${tool.description}`;
            output += '\n';
          }
        }
      }

      // Install instructions
      if (data.install || data.installation) {
        const installInfo = data.install || data.installation;
        output += '\n## Installation\n';
        if (typeof installInfo === 'string') {
          output += `${installInfo}\n`;
        } else if (installInfo.command) {
          output += `Command: ${installInfo.command}\n`;
        } else if (installInfo.npm) {
          output += `npm: ${installInfo.npm}\n`;
        }
      }

      // Config example
      if (data.config || data.configuration) {
        const config = data.config || data.configuration;
        output += '\n## Configuration\n';
        output += `${typeof config === 'string' ? config : JSON.stringify(config, null, 2)}\n`;
      }

      return ok(output);
    }

    return fail(`Unknown marketplace tool: ${name}`);
  } catch (error) {
    log(`Error in ${name}:`, error.message);
    return fail(`Marketplace error: ${error.message}`);
  }
}

// -- Cleanup ------------------------------------------------------------------

async function cleanup() {}

// -- Exports ------------------------------------------------------------------

module.exports = {
  tools, handle, cleanup,
  listMarketplaceSkills, resolveSkillInstall, resolveSkillUninstall,
  _setInstallTimeout(ms) { installTimeoutMs = ms; },
  _setSearch(fn) { searchImpl = fn; },
};
