'use strict';

/**
 * Request/response with Claude Terminal for the plugin and skill installs.
 *
 * The install logic lives in the app's main process (PluginService,
 * MarketplaceService), which this server does not ship with. A tool writes
 * `<kind>/triggers/<requestId>.json`, the app's trigger poller hands it to
 * InstallRequestService, and that writes `<kind>/responses/<requestId>.json`
 * when the work is done. The tool waits for it, so it can report what actually
 * happened instead of "will run asynchronously".
 *
 * Not a tool module: the loader skips files starting with `_`.
 */

const fs = require('fs');
const path = require('path');

const POLL_MS = 400;

function getDataDir() {
  return process.env.CT_DATA_DIR || '';
}

function newRequestId() {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Ask the app to run one request and wait for its answer.
 *
 * On timeout the request is taken back if it is still waiting, so a closed app
 * does not run it at its next start. If the app already took it, it is still
 * running and the caller is told so rather than told it failed.
 *
 * @param {'plugins'|'marketplace'} kind
 * @param {object} payload - `action` plus the action's fields
 * @param {{ timeoutMs?: number, pollMs?: number }} [opts]
 * @returns {Promise<{ state: 'done', success: boolean, error?: string, path?: string }
 *                  | { state: 'not-picked-up' } | { state: 'still-running' }>}
 */
async function runInstallRequest(kind, payload, { timeoutMs = 60000, pollMs = POLL_MS } = {}) {
  const base = path.join(getDataDir(), kind);
  const triggerDir = path.join(base, 'triggers');
  const responseDir = path.join(base, 'responses');
  fs.mkdirSync(triggerDir, { recursive: true });
  fs.mkdirSync(responseDir, { recursive: true });

  const requestId = newRequestId();
  const triggerFile = path.join(triggerDir, `${requestId}.json`);
  const responseFile = path.join(responseDir, `${requestId}.json`);

  // Written under another extension and renamed, so the poller (which only
  // reads *.json) never parses half a request.
  const tmp = `${triggerFile}.tmp`;
  // `origin`, not `source`: a skill install's payload has a `source` of its own
  // (the GitHub repository), which the envelope must not overwrite.
  fs.writeFileSync(tmp, JSON.stringify({
    ...payload,
    requestId,
    origin: 'mcp',
    timestamp: new Date().toISOString(),
  }), 'utf8');
  fs.renameSync(tmp, triggerFile);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    if (!fs.existsSync(responseFile)) continue;
    let data = null;
    try { data = JSON.parse(fs.readFileSync(responseFile, 'utf8')); } catch { /* unreadable answer */ }
    try { fs.unlinkSync(responseFile); } catch { /* already gone */ }
    if (!data) return { state: 'done', success: false, error: 'Unreadable answer from Claude Terminal' };
    return { state: 'done', success: !!data.success, error: data.error, path: data.path };
  }

  try {
    fs.unlinkSync(triggerFile);
    return { state: 'not-picked-up' };
  } catch {
    return { state: 'still-running' };
  }
}

module.exports = { runInstallRequest };
