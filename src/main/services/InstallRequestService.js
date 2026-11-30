/**
 * Install Request Service
 *
 * Runs the plugin and skill installs the MCP tools ask for, and answers them.
 *
 * `plugin_install`, `plugin_uninstall`, `marketplace_install` and
 * `marketplace_uninstall` have always dropped a JSON file into
 * `plugins/triggers/` or `marketplace/triggers/` and told the caller the work
 * "will run asynchronously in Claude Terminal". Nothing read those directories,
 * so all four tools reported an install that never happened.
 *
 * The MCP server cannot do the work itself: it is a plain node process that
 * ships without `src/main`, and the install logic (catalog lookup, copy,
 * installed_plugins.json, git clone of a skill) lives in PluginService and
 * MarketplaceService. So the tool resolves the exact target, writes a request
 * with a `requestId`, and waits for `<kind>/responses/<requestId>.json`, which
 * this service writes once the install is done. The tool can then say what
 * actually happened.
 *
 * The trigger directories are swept by the generic MCP trigger poller in
 * services/index.js, which unlinks each file before handing it here. Two rules
 * keep a request from running when nobody is waiting for it any more:
 *   - no `requestId`: a file in the old format, written by a tool version that
 *     never waited. It may be weeks old, so it is dropped, never run;
 *   - older than REQUEST_MAX_AGE_MS: the tool has given up and told its caller
 *     the app did not answer, so running it now would be a surprise.
 */

const fs = require('fs');
const path = require('path');

/** A tool waits at most a few minutes (a skill is a git clone); past this nobody is listening. */
const REQUEST_MAX_AGE_MS = 5 * 60 * 1000;

const REQUEST_ID = /^req_[A-Za-z0-9_]{1,64}$/;
/** `owner/repo` on GitHub, as skills.sh reports a skill's source; no `.` or `..` part. */
const GITHUB_SOURCE = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

function defaultDeps() {
  return {
    dataDir: require('../utils/paths').dataDir,
    plugins: require('./PluginService'),
    marketplace: require('./MarketplaceService'),
    now: () => Date.now(),
  };
}

/**
 * Whether a request is one the tool is still waiting on.
 * @returns {string|null} why it must not run, or null
 */
function staleReason(data, now) {
  if (!data || typeof data !== 'object') return 'not an object';
  if (typeof data.requestId !== 'string' || !REQUEST_ID.test(data.requestId)) return 'no request id';
  const at = Date.parse(data.timestamp);
  if (!Number.isFinite(at)) return 'no timestamp';
  if (now - at > REQUEST_MAX_AGE_MS) return 'expired';
  return null;
}

/** Atomic, so the polling tool never reads half a response. */
function writeResponse(dataDir, kind, requestId, payload) {
  const dir = path.join(dataDir, kind, 'responses');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${requestId}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ requestId, ...payload }), 'utf8');
  fs.renameSync(tmp, file);
}

async function runPlugin(data, plugins) {
  if (data.action === 'install') {
    if (typeof data.marketplace !== 'string' || typeof data.plugin !== 'string') {
      return { success: false, error: 'Plugin install needs a plugin and a marketplace name' };
    }
    return plugins.installPlugin(data.marketplace, data.plugin);
  }
  if (data.action === 'uninstall') {
    if (typeof data.pluginKey !== 'string') {
      return { success: false, error: 'Plugin uninstall needs a plugin key (name@marketplace)' };
    }
    return plugins.uninstallPlugin(data.pluginKey);
  }
  return { success: false, error: `Unknown plugin action: ${data.action}` };
}

async function runSkill(data, marketplace) {
  if (data.action === 'install') {
    if (typeof data.source !== 'string' || !GITHUB_SOURCE.test(data.source)) {
      return { success: false, error: `Invalid skill source: '${data.source}' (expected owner/repo)` };
    }
    if (typeof data.skillId !== 'string') return { success: false, error: 'Skill install needs a skill id' };
    const result = await marketplace.installSkill({
      source: data.source,
      skillId: data.skillId,
      name: typeof data.name === 'string' && data.name ? data.name : data.skillId,
      installs: Number.isFinite(data.installs) ? data.installs : 0,
    });
    return { success: true, ...result };
  }
  if (data.action === 'uninstall') {
    if (typeof data.skillId !== 'string') return { success: false, error: 'Skill uninstall needs a skill id' };
    return { success: true, ...marketplace.uninstallSkill(data.skillId) };
  }
  return { success: false, error: `Unknown skill action: ${data.action}` };
}

/**
 * Handle one request swept from `<kind>/triggers/`.
 *
 * @param {'plugins'|'marketplace'} kind
 * @param {object} data - the parsed trigger file
 * @param {object} [deps] - injected in tests
 * @returns {Promise<object|null>} what was answered, or null when the request was dropped
 */
async function handleRequest(kind, data, deps = defaultDeps()) {
  const reason = staleReason(data, deps.now());
  if (reason) {
    console.warn(`[InstallRequests] Dropped a ${kind} request (${reason}); it was not run`);
    return null;
  }

  let result;
  try {
    result = kind === 'plugins'
      ? await runPlugin(data, deps.plugins)
      : await runSkill(data, deps.marketplace);
  } catch (e) {
    result = { success: false, error: e && e.message ? e.message : String(e) };
  }
  if (!result || typeof result !== 'object') result = { success: false, error: 'No result' };

  const payload = { success: !!result.success, action: data.action };
  if (!result.success) payload.error = result.error || 'Failed';
  if (result.path) payload.path = result.path;

  try {
    writeResponse(deps.dataDir, kind, data.requestId, payload);
  } catch (e) {
    console.warn(`[InstallRequests] Could not answer ${data.requestId}:`, e.message);
  }
  console.log(`[InstallRequests] MCP ${kind} ${data.action}: ${payload.success ? 'done' : payload.error}`);
  return payload;
}

module.exports = { handleRequest, staleReason, REQUEST_MAX_AGE_MS };
