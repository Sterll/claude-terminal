'use strict';
/**
 * Issue tracker connections: which providers the user connected, to which
 * workspace, and a client for each.
 *
 * A connection is a provider (an adapter from `src/main/issue-trackers/`) plus
 * a credential. The credential lives in the OS credential store, under one
 * keychain account per connection; `~/.claude-terminal/issue-trackers.json`
 * holds the rest (workspace, user, date) and never a secret. Nothing here
 * returns a key to the renderer, only a masked form.
 *
 * Design note: `design/issue-trackers.md`.
 */

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const { dataDir } = require('../utils/paths');
const registry = require('../issue-trackers/_registry');
const { trackerError } = require('../issue-trackers/_contract');
const {
  PRIORITY_LEVELS,
  LIMITS,
  sanitizePerson,
  sanitizeComment,
  sanitizeIssue,
  sanitizeIssueDetail,
  sanitizeMetadata,
  normalizeQuery,
  NO_CONNECTION,
} = require('../../shared/issue-trackers');

const STORE_FILE = path.join(dataDir, 'issue-trackers.json');
const STORE_VERSION = 1;
const KEYCHAIN_SERVICE = 'claude-terminal';

/** Teams, states, people and labels change rarely; filters can live with ten minutes. */
const METADATA_TTL_MS = 10 * 60 * 1000;

const keychainAccount = (connectionId) => `issue-tracker:${connectionId}`;

/**
 * A connection id the store does not have: disconnected, or never there. Not
 * one of the adapter codes, which describe what a provider answered: here no
 * provider was asked, and the UI says "no longer connected" rather than
 * "not found", which would send the user looking for a deleted ticket.
 */
function noConnection(connectionId) {
  const err = new Error(`No connection ${connectionId}`);
  err.code = NO_CONNECTION;
  return err;
}

/**
 * Enough of a key to tell two apart: its last four characters, and nothing
 * of a key too short for four to be a small part of it.
 */
function maskKey(key) {
  if (!key) return null;
  const str = String(key);
  if (str.length < 16) return '••••';
  return `••••${str.slice(-4)}`;
}

/** The credential store, loaded lazily so nothing native loads until it is used. */
const keytarSecrets = {
  get: (account) => require('keytar').getPassword(KEYCHAIN_SERVICE, account),
  set: (account, value) => require('keytar').setPassword(KEYCHAIN_SERVICE, account, value),
  delete: (account) => require('keytar').deletePassword(KEYCHAIN_SERVICE, account),
};

function httpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function cleanWorkspace(raw) {
  const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : null;
  if (!id || !name) return null;
  return { id, name, url: httpsUrl(raw.url) };
}

/**
 * @param {object} deps
 * @param {string} deps.storePath
 * @param {{ get: Function, set: Function, delete: Function }} deps.secrets
 * @param {{ get: Function, describe: Function }} deps.registry
 * @param {typeof fetch} deps.fetch
 * @param {() => string} [deps.now]
 * @param {() => void} [deps.onConnectionsChanged] after every write of the
 *   connection store, so windows drop the list they read before it
 */
function createIssueTrackerService({
  storePath,
  secrets,
  registry: trackers,
  fetch,
  now = () => new Date().toISOString(),
  clock = () => Date.now(),
  onConnectionsChanged = () => {},
}) {
  const clients = new Map();
  const metadataCache = new Map();
  // The listing runs on every prompt and tool call: the credential store is
  // read once per connection for its mask, not each time.
  const maskCache = new Map();
  let queue = Promise.resolve();

  /** Store mutations run one after the other: each is a whole-file read-modify-write. */
  function exclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  /**
   * Absent is a fresh install. Unreadable throws: answering it with an empty
   * list would make the next connect rewrite the file with that one entry,
   * and every other connection's key would be orphaned in the keychain.
   */
  async function readStore() {
    let raw;
    try {
      raw = await fsp.readFile(storePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return { version: STORE_VERSION, connections: [] };
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Refusing to modify ${path.basename(storePath)}: it is not valid JSON (${err.message})`, { cause: err });
    }
    if (!parsed || !Array.isArray(parsed.connections)) {
      throw new Error(`Refusing to modify ${path.basename(storePath)}: it has no connections list`);
    }
    return parsed;
  }

  async function writeStore(store) {
    await fsp.mkdir(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
    try {
      await fsp.copyFile(storePath, `${storePath}.bak`);
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`[IssueTrackers] Could not back up ${path.basename(storePath)}: ${err.message}`);
    }
    await fsp.rename(tmp, storePath);
    // A listener that throws must not turn a stored connection into a failed connect.
    try { onConnectionsChanged(); } catch (err) { console.warn(`[IssueTrackers] connections listener failed: ${err.message}`); }
  }

  function providerOf(id) {
    const def = trackers.get(id);
    if (!def) throw trackerError('PROVIDER', `Unknown issue tracker: ${id}`);
    return def;
  }

  /** A credential store that cannot be read (or keytar failing to load) costs the mask, not the list. */
  async function maskFor(connectionId) {
    if (maskCache.has(connectionId)) return maskCache.get(connectionId);
    try {
      const masked = maskKey(await secrets.get(keychainAccount(connectionId)));
      maskCache.set(connectionId, masked);
      return masked;
    } catch {
      return null; // not cached: the next listing tries again
    }
  }

  /**
   * The server the app is set to use for a provider, for one that can be
   * self-hosted. Anything but https is refused rather than dropped: without
   * it the key would go to the provider's public server instead.
   */
  function serverOf(def) {
    const server = def.server ? def.server() : null;
    if (server != null && !httpsUrl(server)) throw trackerError('PROVIDER', `${def.name}: the server address in the settings is not an https URL`);
    return server || null;
  }

  async function publicConnection(entry) {
    const maskedKey = await maskFor(entry.id);
    const def = trackers.get(entry.provider);
    return {
      id: entry.id,
      provider: entry.provider,
      providerName: def ? def.name : entry.provider,
      workspace: entry.workspace,
      user: entry.user,
      connectedAt: entry.connectedAt,
      server: entry.server || null,
      maskedKey,
      available: !!def,
    };
  }

  /** Ask the provider who the key belongs to: the only proof that it works. */
  async function identify(def, secret, server) {
    const me = await def.createClient({ secret, fetch, server }).whoAmI();
    const user = sanitizePerson(me?.user);
    const workspace = cleanWorkspace(me?.workspace);
    if (!user || !workspace) throw trackerError('PROVIDER', `${def.name} did not say which account this key belongs to`);
    return { user, workspace };
  }

  function forget(connectionId) {
    clients.delete(connectionId);
    metadataCache.delete(connectionId);
    maskCache.delete(connectionId);
  }

  /** The stored connection and its client, built once and reused. */
  async function resolve(connectionId) {
    const store = await readStore();
    const entry = store.connections.find((c) => c.id === connectionId);
    if (!entry) throw noConnection(connectionId);
    if (!clients.has(connectionId)) {
      const secret = await secrets.get(keychainAccount(connectionId));
      if (!secret) throw trackerError('AUTH', 'No API key is stored for this connection');
      clients.set(connectionId, providerOf(entry.provider).createClient({ secret, fetch, server: entry.server || null }));
    }
    return { entry, client: clients.get(connectionId) };
  }

  /** Adapter output that had to be fixed is logged once per call, never silently kept. */
  function report(connectionId, what, problems) {
    if (problems.length) {
      console.warn(`[IssueTrackers] ${connectionId} ${what}: ${problems.length} problem(s), first: ${problems[0]}`);
    }
  }

  /**
   * Check a key with the provider, then store it. Connecting a workspace
   * that is already connected replaces its key instead of adding a twin.
   * The provider is asked before the store is taken, so a slow one holds
   * no other write behind it.
   */
  async function connect(providerId, secret) {
    const def = providerOf(providerId);
    const key = String(secret || '').trim();
    if (!key) throw trackerError('AUTH', 'The API key is empty');
    const server = serverOf(def);
    const { user, workspace } = await identify(def, key, server);

    return exclusive(async () => {
      const store = await readStore();
      const existing = store.connections.find((c) => c.provider === def.id && c.workspace?.id === workspace.id);
      const entry = {
        id: existing ? existing.id : `${def.id}-${crypto.randomBytes(6).toString('hex')}`,
        provider: def.id,
        workspace,
        user,
        connectedAt: existing ? existing.connectedAt : now(),
        ...(server ? { server } : {}),
      };

      await secrets.set(keychainAccount(entry.id), key);
      store.version = STORE_VERSION;
      store.connections = existing
        ? store.connections.map((c) => (c.id === entry.id ? entry : c))
        : [...store.connections, entry];
      try {
        await writeStore(store);
      } catch (err) {
        if (!existing) await secrets.delete(keychainAccount(entry.id)).catch(() => {});
        throw err;
      }
      forget(entry.id);
      return publicConnection(entry);
    });
  }

  /** The credential the app already holds for a provider, or null. Never leaves this process. */
  async function appCredential(def) {
    const secret = def.auth.appAccount ? await def.auth.appAccount() : null;
    return typeof secret === 'string' && secret ? secret : null;
  }

  return {
    listProviders() {
      return trackers.describe();
    },

    async listConnections() {
      const store = await readStore();
      return Promise.all(store.connections.map(publicConnection));
    },

    connect,

    /** Whether `connectAppAccount` has something to connect with. A yes or no, nothing about the account. */
    async hasAppAccount(providerId) {
      return !!(await appCredential(providerOf(providerId)));
    },

    /**
     * Connect with the account the app is already signed in to: its
     * credential is read here, checked and stored like a typed key. The
     * renderer only says "use it", and gets a connection back.
     */
    async connectAppAccount(providerId) {
      const def = providerOf(providerId);
      const secret = await appCredential(def);
      if (!secret) throw trackerError('PROVIDER', `no ${def.name} account is connected in the app`);
      return connect(def.id, secret);
    },

    disconnect(connectionId) {
      return exclusive(async () => {
        const store = await readStore();
        const remaining = store.connections.filter((c) => c.id !== connectionId);
        if (remaining.length !== store.connections.length) {
          store.connections = remaining;
          await writeStore(store);
        }
        forget(connectionId);
        await secrets.delete(keychainAccount(connectionId)).catch(() => {});
      });
    },

    /** Re-check a stored key and refresh the names it reports. The provider is asked outside the store's queue. */
    async test(connectionId) {
      const before = (await readStore()).connections.find((c) => c.id === connectionId);
      if (!before) throw noConnection(connectionId);
      const secret = await secrets.get(keychainAccount(connectionId));
      if (!secret) throw trackerError('AUTH', 'No API key is stored for this connection');
      const { user, workspace } = await identify(providerOf(before.provider), secret, before.server || null);
      if (workspace.id !== before.workspace.id) {
        throw trackerError('AUTH', `This key now belongs to ${workspace.name}, not ${before.workspace.name}`);
      }
      return exclusive(async () => {
        const store = await readStore();
        // Disconnected while the provider answered: nothing left to refresh.
        const entry = store.connections.find((c) => c.id === connectionId);
        if (!entry) throw noConnection(connectionId);
        Object.assign(entry, { user, workspace });
        await writeStore(store);
        return publicConnection(entry);
      });
    },

    /** The adapter client for a connection, created once and reused. */
    async client(connectionId) {
      return (await resolve(connectionId)).client;
    },

    /** What the filter bar and the board need, cached per connection. */
    async metadata(connectionId, { refresh = false } = {}) {
      const hit = metadataCache.get(connectionId);
      if (hit && !refresh && clock() - hit.at < METADATA_TTL_MS) return hit.value;
      const { client } = await resolve(connectionId);
      const { metadata, problems } = sanitizeMetadata(await client.metadata());
      report(connectionId, 'metadata', problems);
      metadataCache.set(connectionId, { at: clock(), value: metadata });
      return metadata;
    },

    /** One page of issues. An issue the sanitiser cannot use is dropped, not shown half-empty. */
    async listIssues(connectionId, rawQuery, cursor = null) {
      const { entry, client } = await resolve(connectionId);
      const page = await client.listIssues(normalizeQuery(rawQuery), typeof cursor === 'string' ? cursor : null);
      const issues = [];
      const problems = [];
      for (const raw of Array.isArray(page?.issues) ? page.issues : []) {
        const res = sanitizeIssue(raw, entry.provider);
        if (res.issue) issues.push(res.issue);
        problems.push(...res.problems);
      }
      report(connectionId, 'issues', problems);
      return { issues, next: typeof page?.next === 'string' ? page.next : null };
    },

    async getIssue(connectionId, key) {
      const { entry, client } = await resolve(connectionId);
      const { issue, problems } = sanitizeIssueDetail(await client.getIssue(String(key || '')), entry.provider);
      report(connectionId, `issue ${key}`, problems);
      if (!issue) throw trackerError('PROVIDER', `${entry.provider} returned an unusable issue for ${key}`);
      return issue;
    },

    /**
     * Change a ticket's state, assignee or priority. Only what the adapter
     * declares writable gets through, and it is refused before any request:
     * a read-only tracker must not be asked to write.
     */
    async updateIssue(connectionId, key, patch) {
      const { entry, client } = await resolve(connectionId);
      const write = providerOf(entry.provider).capabilities.write;
      const input = patch && typeof patch === 'object' ? patch : {};
      const clean = {};
      const refuse = (field) => trackerError('PROVIDER', `${entry.provider} does not allow changing ${field}`);
      if ('stateId' in input) {
        if (!write.includes('state')) throw refuse('the state');
        if (typeof input.stateId !== 'string' || !input.stateId) throw trackerError('PROVIDER', 'A state id is required');
        clean.stateId = input.stateId;
      }
      if ('assigneeId' in input) {
        if (!write.includes('assignee')) throw refuse('the assignee');
        if (input.assigneeId !== null && (typeof input.assigneeId !== 'string' || !input.assigneeId)) {
          throw trackerError('PROVIDER', 'An assignee id, or null to unassign, is required');
        }
        clean.assigneeId = input.assigneeId;
      }
      if ('priority' in input) {
        if (!write.includes('priority')) throw refuse('the priority');
        if (!PRIORITY_LEVELS.includes(input.priority)) throw trackerError('PROVIDER', `Priority must be one of ${PRIORITY_LEVELS.join(', ')}`);
        clean.priority = input.priority;
      }
      if (!Object.keys(clean).length) throw trackerError('PROVIDER', 'Nothing to update');
      const { issue, problems } = sanitizeIssue(await client.updateIssue(String(key || ''), clean), entry.provider);
      report(connectionId, `update ${key}`, problems);
      if (!issue) throw trackerError('PROVIDER', `${entry.provider} returned an unusable issue for ${key}`);
      return issue;
    },

    /**
     * A new ticket: a title, a description, the container it goes in (a
     * team, a repository). Refused before any request when the tracker does
     * not create tickets, or the title is missing.
     */
    async createIssue(connectionId, input) {
      const { entry, client } = await resolve(connectionId);
      if (!providerOf(entry.provider).capabilities.write.includes('create')) {
        throw trackerError('PROVIDER', `${entry.provider} does not allow creating tickets`);
      }
      const raw = input && typeof input === 'object' ? input : {};
      const title = typeof raw.title === 'string' ? raw.title.trim().replace(/\s+/g, ' ') : '';
      if (!title) throw trackerError('PROVIDER', 'A ticket needs a title');
      if (title.length > LIMITS.title) throw trackerError('PROVIDER', 'The title is too long');
      const description = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : null;
      if (description && description.length > LIMITS.description) throw trackerError('PROVIDER', 'The description is too long');
      const containerId = typeof raw.containerId === 'string' && raw.containerId ? raw.containerId : null;
      const { issue, problems } = sanitizeIssue(await client.createIssue({ title, description, containerId }), entry.provider);
      report(connectionId, 'create', problems);
      if (!issue) throw trackerError('PROVIDER', `${entry.provider} returned an unusable new ticket`);
      return issue;
    },

    /** Post a markdown comment on a ticket. */
    async addComment(connectionId, key, body) {
      const { entry, client } = await resolve(connectionId);
      if (!providerOf(entry.provider).capabilities.write.includes('comment')) {
        throw trackerError('PROVIDER', `${entry.provider} does not allow comments`);
      }
      const text = typeof body === 'string' ? body.trim() : '';
      if (!text) throw trackerError('PROVIDER', 'The comment is empty');
      if (text.length > LIMITS.commentBody) throw trackerError('PROVIDER', 'The comment is too long');
      const { comment, problems } = sanitizeComment(await client.addComment(String(key || ''), text));
      report(connectionId, `comment on ${key}`, problems);
      if (!comment) throw trackerError('PROVIDER', `${entry.provider} returned an unusable comment`);
      return comment;
    },
  };
}

/** Open chat and terminal tabs show or hide their Tickets from this. */
function broadcastConnectionsChanged() {
  try {
    const { BrowserWindow } = require('electron');
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('issue-trackers-changed');
    }
  } catch {
    // No windows (tests, shutdown): nothing to tell.
  }
}

const service = createIssueTrackerService({
  storePath: STORE_FILE,
  secrets: keytarSecrets,
  registry,
  // Read at call time, so the global is whatever it is when the request goes out.
  fetch: (...args) => globalThis.fetch(...args),
  onConnectionsChanged: broadcastConnectionsChanged,
});

module.exports = service;
module.exports.createIssueTrackerService = createIssueTrackerService;
module.exports.maskKey = maskKey;
