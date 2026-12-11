/**
 * ClaudeCloudSessionsService
 * The Claude Code sessions that live on claude.ai/code, so they can be found
 * from here and continued on this computer.
 *
 * A session started on claude.ai/code (or in the Claude app's cloud
 * environment) runs on Anthropic's machines and leaves nothing in
 * ~/.claude/projects, so every session list in this app was blind to it: a
 * user whose work so far happened there had no way to see it, let alone carry
 * it over. The CLI already knows how: `claude --teleport <id>` fetches the
 * session's branch and conversation into a local checkout of its repository,
 * after which it is an ordinary local session. This service only supplies the
 * list the CLI's own picker shows, with enough to match each session to a
 * project of this app. The teleport itself stays the CLI's job, in a terminal
 * tab (TerminalService `teleportSessionId`): the Agent SDK behind the chat
 * view has no teleport, and the CLI's refusals (a dirty working tree, a
 * checkout of another repository) are worded for a terminal.
 *
 * The list comes from the endpoint the CLI reads for that picker,
 * `GET /v1/code/sessions`, with the account's OAuth token. It is not a
 * documented API, so every failure is reported as a reason the UI can show,
 * never thrown: a list that cannot be read must not take the sessions modal
 * down with it, and the terminal's `/teleport` remains the fallback.
 *
 * The same filter as the CLI applies: archived sessions, Remote Control
 * mirrors of local sessions (`environment_kind: bridge`, which already exist
 * on the machine that shares them) and pool placeholders are left out.
 */

'use strict';

const https = require('https');
const { getRemotes } = require('../utils/git');

const API_HOST = 'api.anthropic.com';
const API_PATH = '/v1/code/sessions';
const ANTHROPIC_VERSION = '2023-06-01';

/** What `claude --teleport` accepts, and what keeps an id out of a shell. */
const SESSION_ID_RE = /^(?:session|cse)_[A-Za-z0-9_-]{1,128}$/;

const PAGE_SIZE = 100;
/** Pages read at most per listing; the CLI's picker stops at 10. */
const MAX_PAGES = 5;
/** Sessions kept before the reading stops, newest first. */
const MAX_SESSIONS = 100;
const REQUEST_TIMEOUT_MS = 15000;
/** How long a listing is reused, per account, unless asked to look again. */
const CACHE_MS = 60 * 1000;
/** `git remote` processes run at once when matching projects. */
const REMOTES_CONCURRENCY = 6;

/** Titles the service gives sessions it pre-warms; never a user's session. */
function isPlaceholderTitle(title) {
  return title.includes('__CBU_POOLED__') || title === '__warming__' || title.startsWith('ditto:');
}

/**
 * `owner/name` of a GitHub repository, from a clone URL or a remote.
 *
 * Lower-cased, because GitHub is and a remote typed by hand often is not.
 * Hosts other than github.com are kept as a prefix so that a GitHub
 * Enterprise repository never matches a github.com one of the same name.
 *
 * @param {string} url - https, ssh (`git@host:owner/name`) or `ssh://` form
 * @returns {string|null}
 */
function repoSlugFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const raw = url.trim();
  let host;
  let pathPart;
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(raw);
  if (scp) {
    host = scp[1];
    pathPart = scp[2];
  } else {
    try {
      const parsed = new URL(raw);
      host = parsed.hostname;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  }
  const parts = pathPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const slug = `${parts[0]}/${parts[1]}`.toLowerCase();
  const h = (host || '').toLowerCase();
  return !h || h === 'github.com' || h === 'www.github.com' ? slug : `${h}/${slug}`;
}

/** The session's repository, from its source first and its outcome second. */
function repoOf(row) {
  const config = row && row.config ? row.config : {};
  const source = Array.isArray(config.sources)
    ? config.sources.find(s => s && s.type === 'git_repository' && typeof s.url === 'string')
    : null;
  if (source) {
    const slug = repoSlugFromUrl(source.url);
    if (slug) return { slug, url: source.url, revision: typeof source.revision === 'string' ? source.revision : null };
  }
  const outcome = Array.isArray(config.outcomes)
    ? config.outcomes.find(o => o && o.git_info && typeof o.git_info.repo === 'string')
    : null;
  if (outcome) {
    const info = outcome.git_info;
    const host = typeof info.host === 'string' && info.host ? info.host : 'github.com';
    const slug = repoSlugFromUrl(`https://${host}/${info.repo}`);
    if (slug) return { slug, url: `https://${host}/${info.repo}`, revision: null };
  }
  return null;
}

/** The branch the session works on: what it pushes to, else what it started from. */
function branchOf(row, repo) {
  const outcomes = Array.isArray(row?.config?.outcomes) ? row.config.outcomes : [];
  for (const o of outcomes) {
    const branches = o && o.git_info && Array.isArray(o.git_info.branches) ? o.git_info.branches : [];
    const named = branches.find(b => typeof b === 'string' && b) || branches.find(b => b && typeof b.name === 'string')?.name;
    if (named) return named;
  }
  return repo && repo.revision ? repo.revision : null;
}

/** `running`, `waiting` or `idle`: all a row needs to say about a live session. */
function activityOf(row) {
  const s = String(row.worker_status || '').toLowerCase();
  if (s === 'running' || s === 'working') return 'running';
  if (s === 'requires_action' || s === 'waiting') return 'waiting';
  return 'idle';
}

/**
 * One API row as the renderer sees it, or null when the CLI's picker would
 * not show it either.
 *
 * @param {Object} row
 * @returns {Object|null}
 */
function normalizeSession(row) {
  if (!row || typeof row !== 'object') return null;
  if (typeof row.id !== 'string' || !SESSION_ID_RE.test(row.id)) return null;
  if (row.status === 'archived') return null;
  if (row.environment_kind === 'bridge') return null;
  const title = typeof row.title === 'string' ? row.title.replace(/\s+/g, ' ').trim() : '';
  if (!title || isPlaceholderTitle(title)) return null;
  const repo = repoOf(row);
  return {
    id: row.id,
    title,
    activity: activityOf(row),
    repo: repo ? repo.slug : null,
    repoUrl: repo ? repo.url : null,
    branch: branchOf(row, repo),
    createdAt: row.created_at || null,
    lastActivityAt: row.last_event_at || row.updated_at || row.created_at || null,
    environmentKind: typeof row.environment_kind === 'string' ? row.environment_kind : null,
    url: `https://claude.ai/code/${row.id}`,
  };
}

/** One GET, as `{ status, json }`. Rejects only on a network failure. */
function getJson(path, token) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      hostname: API_HOST,
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
      },
      timeout: REQUEST_TIMEOUT_MS,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let json;
        try { json = JSON.parse(body); } catch { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

let _get = getJson;
let _getRemotes = getRemotes;
let _readToken = (accountId, force) => require('./UsageService').readOAuthToken(accountId, force);
const _cache = new Map();

/**
 * The account's cloud sessions, newest activity first.
 *
 * @param {Object} [options]
 * @param {string|null} [options.accountId] - null is the machine-wide login
 * @param {boolean} [options.force] - read again rather than reuse the last minute's answer
 * @returns {Promise<{ ok: true, sessions: Object[], truncated: boolean, fetchedAt: number }
 *   | { ok: false, reason: 'signed_out'|'unauthorized'|'unavailable'|'network', status?: number }>}
 */
async function listSessions({ accountId = null, force = false } = {}) {
  const key = accountId || '';
  const cached = _cache.get(key);
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_MS) return cached;

  let token;
  try {
    token = await _readToken(accountId, false);
  } catch {
    token = null;
  }
  if (!token) return { ok: false, reason: 'signed_out' };

  const seen = new Set();
  const sessions = [];
  let cursor = null;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const path = `${API_PATH}?limit=${PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    let res;
    try {
      res = await _get(path, token);
    } catch {
      return { ok: false, reason: 'network' };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized', status: res.status };
    if (res.status !== 200 || !res.json || !Array.isArray(res.json.data)) {
      return { ok: false, reason: 'unavailable', status: res.status };
    }
    for (const row of res.json.data) {
      const session = normalizeSession(row);
      if (!session || seen.has(session.id)) continue;
      seen.add(session.id);
      sessions.push(session);
    }
    cursor = typeof res.json.next_cursor === 'string' && res.json.next_cursor ? res.json.next_cursor : null;
    if (!cursor) break;
    if (sessions.length >= MAX_SESSIONS || page === MAX_PAGES - 1) {
      truncated = true;
      break;
    }
  }

  sessions.sort((a, b) => (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0));
  const result = { ok: true, sessions: sessions.slice(0, MAX_SESSIONS), truncated, fetchedAt: Date.now() };
  _cache.set(key, result);
  return result;
}

/**
 * The repositories each local project is a checkout of, for matching.
 *
 * Every remote counts, not only `origin`: a fork checked out with the original
 * as `upstream` is a checkout of both, and the CLI itself checks the remote
 * when it teleports and says so if it disagrees.
 *
 * @param {string[]} projectPaths
 * @returns {Promise<Object<string, string[]>>} slugs by project path
 */
async function repoSlugsByPath(projectPaths) {
  const out = {};
  const paths = Array.isArray(projectPaths)
    ? [...new Set(projectPaths.filter(p => typeof p === 'string' && p))].slice(0, 500)
    : [];
  // A few git processes at a time: the Connectivity screen asks for every
  // project at once, and a hundred concurrent spawns is what that would be.
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const p = paths[next++];
      try {
        const remotes = await _getRemotes(p);
        const slugs = new Set();
        for (const r of remotes || []) {
          for (const u of [r.fetchUrl, r.pushUrl]) {
            const slug = repoSlugFromUrl(u);
            if (slug) slugs.add(slug);
          }
        }
        if (slugs.size) out[p] = [...slugs];
      } catch {
        // Not a git repository, or git is missing: no match, nothing to report.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(REMOTES_CONCURRENCY, paths.length) }, worker));
  return out;
}

/** Drop the cached listings, so the next call reads again. */
function invalidate() {
  _cache.clear();
}

/** Test seam: replace the HTTP GET, the token reader and `git remote`. */
function _setTransport({ get, readToken, remotes } = {}) {
  _get = get || getJson;
  _getRemotes = remotes || getRemotes;
  _readToken = readToken || ((accountId, force) => require('./UsageService').readOAuthToken(accountId, force));
  _cache.clear();
}

module.exports = {
  SESSION_ID_RE,
  listSessions,
  repoSlugsByPath,
  repoSlugFromUrl,
  normalizeSession,
  invalidate,
  _setTransport,
};
