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

const fs = require('fs');
const path = require('path');
const https = require('https');
const { getRemotes } = require('../utils/git');
const { dataDir } = require('../utils/paths');
const { listProjectSessionDirs } = require('../../shared/session-dirs');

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
    // The list names a session `cse_…`; the CLI prints and links it as
    // `session_…` with the same suffix, and `--teleport` takes either.
    url: `https://claude.ai/code/${row.id.replace(/^cse_/, 'session_')}`,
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

// ── The local copy of a session brought over ────────────────────────────────
//
// `claude --teleport` replays the cloud conversation and keeps it in memory: a
// local transcript, with an id of its own, is only written when something is
// recorded in it, the first message or even a local command such as /rename
// (checked against a real session, CLI 2.1.322). That transcript then holds
// the whole cloud history, and a `remote_session_change` attachment carrying
// the session's claude.ai URL, which is what identifies it here.
//
// The cloud session goes on existing on claude.ai, unchanged, and nothing on
// either side records that the two are related, so a second click on the
// same card would make a second copy. The app keeps the link itself, in
// cloud-session-links.json (terminal/teleportLink.js finds the copy).

/** A local transcript id: what `--resume` accepts. */
const LOCAL_ID_RE = /^[a-f0-9-]{8,64}$/;
/** Bytes of a transcript read to find the cloud session it came from. */
const HEAD_BYTES = 256 * 1024;

let _dirsFor = listProjectSessionDirs;
let _linksFile = path.join(dataDir, 'cloud-session-links.json');
let _linkWrites = Promise.resolve();

/** Whether a transcript's head mentions `needle`; false when unreadable. */
async function headMentions(file, needle) {
  let fh = null;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.toString('utf8', 0, bytesRead).includes(needle);
  } catch {
    return false; // removed meanwhile, or unreadable
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * A project's local transcripts. `ids` is every one of them, read from the
 * directory listing alone; with `exclude`, `fresh` lists the others, and with
 * `cloudId` each says whether it came from that cloud session.
 *
 * @param {string} projectPath
 * @param {{ exclude?: string[]|null, cloudId?: string|null }} [options]
 * @returns {Promise<{ ids: string[], fresh: Array<{ id: string, fromCloud: boolean }> }>}
 */
async function localSessions(projectPath, { exclude = null, cloudId = null } = {}) {
  const ids = [];
  const fresh = [];
  const skip = Array.isArray(exclude) ? new Set(exclude) : null;
  // `cse_X` and `session_X` are one session; the transcript links it as the latter.
  const needle = typeof cloudId === 'string' && SESSION_ID_RE.test(cloudId) ? cloudId.replace(/^(?:cse|session)_/, '') : null;
  for (const { dir, missing } of _dirsFor(projectPath)) {
    if (missing) continue; // a worktree that is gone: nothing new lands there
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      continue; // no session ever ran there
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!LOCAL_ID_RE.test(id)) continue;
      ids.push(id);
      if (skip && !skip.has(id)) {
        fresh.push({ id, fromCloud: needle ? await headMentions(path.join(dir, name), needle) : false });
      }
    }
  }
  return { ids, fresh };
}

/**
 * The stored links. Absent is empty; unreadable throws, so that a write never
 * replaces a file it could not read with the one link it was adding.
 */
function readLinks() {
  let raw;
  try {
    raw = fs.readFileSync(_linksFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || !data.links || typeof data.links !== 'object') {
    throw new Error('cloud-session-links.json does not hold a links map');
  }
  return data.links;
}

/**
 * Remember that a claude.ai session was brought over as a local transcript.
 * Writes are serialised: two teleports finishing together must not each
 * write the file back without the other's link.
 *
 * @param {{ cloudId: string, localSessionId: string, projectPath: string }} link
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
function linkSession({ cloudId, localSessionId, projectPath } = {}) {
  if (typeof cloudId !== 'string' || !SESSION_ID_RE.test(cloudId)) return Promise.resolve({ ok: false, error: 'invalid cloud session id' });
  if (typeof localSessionId !== 'string' || !LOCAL_ID_RE.test(localSessionId)) return Promise.resolve({ ok: false, error: 'invalid local session id' });
  if (typeof projectPath !== 'string' || !projectPath) return Promise.resolve({ ok: false, error: 'missing project path' });
  const write = _linkWrites.then(async () => {
    const links = readLinks();
    links[cloudId] = { localSessionId, projectPath, linkedAt: Date.now() };
    await fs.promises.mkdir(path.dirname(_linksFile), { recursive: true });
    const tmp = `${_linksFile}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, links }, null, 2), 'utf8');
    await fs.promises.rename(tmp, _linksFile);
    return { ok: true };
  });
  _linkWrites = write.catch(() => {});
  return write.catch(err => ({ ok: false, error: err.message }));
}

/**
 * The links whose local copy is still there, by cloud session id. A deleted
 * transcript drops its link, so the card offers a fresh teleport again.
 *
 * @returns {Object<string, { localSessionId: string, projectPath: string }>}
 */
function liveLinks() {
  let links;
  try {
    links = readLinks();
  } catch (err) {
    console.warn('[ClaudeCloudSessions] cloud-session-links.json is unreadable, ignoring it:', err.message);
    return {};
  }
  const out = {};
  for (const [cloudId, link] of Object.entries(links)) {
    if (!link || typeof link.localSessionId !== 'string' || !LOCAL_ID_RE.test(link.localSessionId)) continue;
    if (typeof link.projectPath !== 'string' || !link.projectPath) continue;
    const there = _dirsFor(link.projectPath).some(({ dir }) => fs.existsSync(path.join(dir, `${link.localSessionId}.jsonl`)));
    if (there) out[cloudId] = { localSessionId: link.localSessionId, projectPath: link.projectPath };
  }
  return out;
}

/** Drop the cached listings, so the next call reads again. */
function invalidate() {
  _cache.clear();
}

/**
 * Test seam: replace the HTTP GET, the token reader, `git remote`, the
 * session directories of a project and the links file.
 */
function _setTransport({ get, readToken, remotes, dirsFor, linksFile } = {}) {
  _get = get || getJson;
  _getRemotes = remotes || getRemotes;
  _readToken = readToken || ((accountId, force) => require('./UsageService').readOAuthToken(accountId, force));
  _dirsFor = dirsFor || listProjectSessionDirs;
  _linksFile = linksFile || path.join(dataDir, 'cloud-session-links.json');
  _linkWrites = Promise.resolve();
  _cache.clear();
}

module.exports = {
  SESSION_ID_RE,
  listSessions,
  repoSlugsByPath,
  localSessions,
  linkSession,
  liveLinks,
  repoSlugFromUrl,
  normalizeSession,
  invalidate,
  _setTransport,
};
