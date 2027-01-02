'use strict';

/**
 * Can this machine reach the API right now?
 *
 * Asked while a chat waits for the network to come back (renderer
 * chat/autoResume.js), instead of sending the turn again to find out: a refused
 * turn leaves an error in the transcript and makes the CLI retry for minutes.
 *
 * Any HTTP answer is a yes, whatever its status: the request carries no login,
 * so a 404 or a 401 is what a reachable API says. Through Electron's `net`, for
 * the system's proxy and certificates.
 */

const TIMEOUT_MS = 8000;

/**
 * @param {Object} [deps]
 * @param {(url: string, opts: Object) => Promise<any>} [deps.fetch]
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @returns {Promise<boolean>}
 */
async function apiReachable({ fetch = (...args) => require('electron').net.fetch(...args), env = process.env } = {}) {
  let url;
  try {
    url = new URL(env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com');
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    await fetch(url.origin, { method: 'HEAD', signal: controller.signal, cache: 'no-store', credentials: 'omit' });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { apiReachable };
