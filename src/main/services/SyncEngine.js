/**
 * SyncEngine
 * Bidirectional sync of app entities between desktop and cloud server.
 * Desktop = source of truth. Timestamp + hash-based conflict detection.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dataDir, settingsFile, projectsFile, claudeDir } = require('../utils/paths');
const { bundleHandler, treeHandler } = require('../utils/syncBundles');
const { SELECTABLE_TYPES, itemPredicate } = require('../../shared/sync-selection');
const { updateClaudeConfig } = require('../utils/claudeConfig');

const SYNC_META_FILE = path.join(dataDir, 'sync-meta.json');
const PUSH_DEBOUNCE_MS = 2000;
const PUSH_RETRY_CAP_MS = 5 * 60 * 1000;
const PULL_INTERVAL_MS = 60000;
const SUPPRESS_DURATION_MS = 3000;
const FETCH_TIMEOUT_MS = 15000;

const ENTITY_TYPES = [
  'settings', 'projects', 'timetracking', 'mcp',
  'skills', 'agents', 'memory', 'hooks', 'plugins',
  'knowledge', 'workspaces', 'context',
];

/**
 * Sentinel returned by a handler `read()` when the local source simply does not
 * exist yet (ENOENT). Any other failure (permission denied, sharing violation,
 * malformed JSON, ...) must propagate so callers never confuse "nothing here"
 * with "we could not look", which would let cloud data silently clobber local.
 */
const MISSING = Symbol('missing');

/** True when the error means "this path does not exist", not "read failed". */
function isMissingError(err) {
  return !!err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
}

/**
 * Read + parse a JSON file that is about to be partially rewritten.
 * Returns null when the file does not exist yet; throws on any other failure so
 * we never rewrite a file whose current content we failed to read.
 */
async function readJsonForMerge(filePath) {
  let raw;
  try {
    raw = await fs.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (isMissingError(err)) return null;
    throw err;
  }
  return JSON.parse(raw);
}

/**
 * Context packs and prompt templates: one item each, across the global list and
 * every project list. Ids are namespaced because a pack and a template are free
 * to carry the same id.
 */
function contextSelection() {
  const KINDS = [['packs', 'pack'], ['templates', 'prompt']];
  const lists = side => [
    ...(Array.isArray(side && side.global) ? [side.global] : []),
    ...Object.values((side && side.projects) || {}).filter(Array.isArray),
  ];
  return {
    list: data => {
      const items = [], seen = new Set();
      for (const [key, prefix] of KINDS) {
        for (const list of lists(data && data[key])) {
          for (const entry of list) {
            if (!entry || !entry.id) continue;
            const id = prefix + ':' + entry.id;
            if (seen.has(id)) continue;
            seen.add(id);
            items.push({ id, label: entry.name || entry.title || entry.id });
          }
        }
      }
      return items;
    },
    filter: (data, isIncluded) => {
      if (!data || typeof data !== 'object') return data;
      const prune = (side, prefix) => {
        if (!side || typeof side !== 'object') return side;
        const keep = list => (Array.isArray(list) ? list.filter(entry => isIncluded(prefix + ':' + (entry && entry.id))) : list);
        return {
          ...side,
          ...(Array.isArray(side.global) ? { global: keep(side.global) } : {}),
          ...(side.projects ? { projects: Object.fromEntries(Object.entries(side.projects).map(([id, list]) => [id, keep(list)])) } : {}),
        };
      };
      return { ...data, packs: prune(data.packs, 'pack'), templates: prune(data.templates, 'prompt') };
    },
  };
}

/** Every local path an entity owns. Most own one; a tree owns its index too. */
function handlerPaths(handler) {
  if (Array.isArray(handler.paths)) return handler.paths;
  return handler.path ? [handler.path] : [];
}

function computeHash(data) {
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

class SyncEngine {
  constructor() {
    this._cloudUrl = null;
    this._apiKey = null;
    this._handlers = {};
    this._syncMeta = {};
    this._watchers = {};
    this._pushQueue = new Set();
    this._pushTimer = null;
    this._pullTimer = null;
    this._pulling = false;
    this._pushing = false;
    this._pushPromise = null;
    this._pushFailed = false;
    this._pushBackoff = 0;
    // Entity types this relay rejects outright (HTTP 400). An older relay only
    // knows the nine types it shipped with, and retrying a 400 forever would
    // hold the whole panel in an error state over one entity it cannot store.
    this._unsupported = new Set();
    this._suppressPaths = new Set();
    this._suppressTimers = new Set();
    this._status = 'idle';
    this._pullFailed = null;
    this._conflicts = [];
    // Why each entity last failed, so the panel can say "skills: Sync refuses
    // symbolic links" instead of a bare red dot. A failure that only reaches
    // console.error is a failure the user never learns about.
    this._entityErrors = {};
    this._started = false;
    this._onStatusChange = null;
    this._onConflict = null;
    this._onProjectsMerged = null;
    this._settingsGetter = null;
  }

  setCallbacks({ onStatusChange, onConflict, onProjectsMerged, getSettings }) {
    this._onStatusChange = onStatusChange;
    this._onConflict = onConflict;
    this._onProjectsMerged = onProjectsMerged || null;
    this._settingsGetter = getSettings;
  }

  /**
   * Merge cloud projects data with local data, preserving local paths.
   * Paths are machine-specific and must not be overwritten by cloud sync.
   */
  _mergeProjectsData(localData, cloudData) {
    const localProjects = localData.projects || [];
    const cloudProjects = cloudData.projects || [];
    const localFolders = localData.folders || [];
    const cloudFolders = cloudData.folders || [];
    const localRootOrder = localData.rootOrder || [];
    const cloudRootOrder = cloudData.rootOrder || [];

    const localById = new Map(localProjects.map(p => [p.id, p]));
    const cloudById = new Map(cloudProjects.map(p => [p.id, p]));

    // Merge projects: cloud metadata wins, local path wins
    const mergedProjects = [];
    const mergedIds = new Set();

    for (const cp of cloudProjects) {
      const lp = localById.get(cp.id);
      if (lp) {
        // Project exists on both: keep local path, take cloud metadata
        mergedProjects.push({ ...cp, path: lp.path });
      } else {
        // New from cloud: add as-is (path will likely be missing on this machine)
        mergedProjects.push(cp);
      }
      mergedIds.add(cp.id);
    }

    // Keep local-only projects (not in cloud)
    for (const lp of localProjects) {
      if (!mergedIds.has(lp.id)) {
        mergedProjects.push(lp);
      }
    }

    // Merge folders: cloud wins for shared, keep local-only
    const cloudFolderIds = new Set(cloudFolders.map(f => f.id));
    const mergedFolders = [
      ...cloudFolders,
      ...localFolders.filter(f => !cloudFolderIds.has(f.id)),
    ];

    // Merge rootOrder: cloud order first, then local-only items
    const cloudOrderSet = new Set(cloudRootOrder);
    const localOnlyRootItems = localRootOrder.filter(id => !cloudOrderSet.has(id));
    const mergedRootOrder = [...cloudRootOrder, ...localOnlyRootItems];

    return {
      projects: mergedProjects,
      folders: mergedFolders,
      rootOrder: mergedRootOrder,
    };
  }

  _emitStatus() {
    if (this._onStatusChange) {
      this._onStatusChange(this.getStatus());
    }
  }

  _setStatus(status) {
    if (this._status !== status) {
      this._status = status;
      this._emitStatus();
    }
  }

  // ── Entity Handler Registration ──

  _registerHandlers() {
    const homeDir = require('os').homedir();
    const claudeJsonPath = path.join(homeDir, '.claude.json');
    const claudeSettingsPath = path.join(claudeDir, 'settings.json');
    const timetrackingFile = path.join(dataDir, 'timetracking.json');
    const skillsDir = path.join(claudeDir, 'skills');
    const agentsDir = path.join(claudeDir, 'agents');
    const claudeMdPath = path.join(claudeDir, 'CLAUDE.md');
    const pluginsFile = path.join(claudeDir, 'plugins', 'installed_plugins.json');
    const knowledgeDir = path.join(dataDir, 'knowledge');
    const workspacesDir = path.join(dataDir, 'workspaces');
    const workspacesFile = path.join(dataDir, 'workspaces.json');
    const contextPacksFile = path.join(dataDir, 'context-packs.json');
    const promptTemplatesFile = path.join(dataDir, 'prompt-templates.json');

    this._handlers = {
      settings: {
        settingKey: 'cloudSyncSettings',
        path: settingsFile,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(settingsFile, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          const data = JSON.parse(raw);
          // Strip sensitive cloud credentials from sync
          const { cloudApiKey, cloudServerUrl, ...rest } = data;
          return rest;
        },
        write: async (data) => {
          // Merge: keep local cloud credentials (throws if the local file is
          // unreadable, so we never drop credentials we simply could not read)
          const local = (await readJsonForMerge(settingsFile)) || {};
          const merged = { ...data, cloudApiKey: local.cloudApiKey, cloudServerUrl: local.cloudServerUrl, cloudAutoConnect: local.cloudAutoConnect };
          await this._atomicWrite(settingsFile, JSON.stringify(merged, null, 2));
        },
        sanitize: (data) => {
          const { cloudApiKey, cloudServerUrl, cloudAutoConnect, ...rest } = data;
          return rest;
        },
      },

      projects: {
        settingKey: 'cloudSyncProjects',
        path: projectsFile,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(projectsFile, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          return JSON.parse(raw);
        },
        write: async (data) => {
          // Smart merge: preserve local paths (they are machine-specific).
          // Throws on a genuine read failure so a transient lock can never turn
          // the merge into a full overwrite of the local project list.
          const localData = await readJsonForMerge(projectsFile);

          const merged = localData ? this._mergeProjectsData(localData, data) : data;
          await this._atomicWrite(projectsFile, JSON.stringify(merged, null, 2));

          if (this._onProjectsMerged) this._onProjectsMerged();
        },
        sanitize: (data) => data,
      },

      timetracking: {
        settingKey: 'cloudSyncTimeTracking',
        path: timetrackingFile,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(timetrackingFile, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          return JSON.parse(raw);
        },
        write: async (data) => {
          await this._atomicWrite(timetrackingFile, JSON.stringify(data, null, 2));
        },
        sanitize: (data) => data,
      },

      mcp: {
        settingKey: 'cloudSyncMcpConfigs',
        path: claudeJsonPath,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(claudeJsonPath, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          const full = JSON.parse(raw);
          return Object.fromEntries(Object.entries(full.mcpServers || {}).filter(([name]) => name !== 'claude-terminal'));
        },
        write: async (data) => {
          await updateClaudeConfig(full => {
            const local = full.mcpServers || {};
            full.mcpServers = Object.fromEntries(Object.entries(data).filter(([name]) => name !== 'claude-terminal').map(([name, config]) => {
              const merged = { ...config };
              // Environment and authorization headers belong to this machine.
              // Never install a redacted placeholder or a legacy cloud secret.
              for (const field of ['env', 'headers']) {
                if (config[field] || local[name]?.[field]) merged[field] = { ...local[name]?.[field] };
              }
              return [name, merged];
            }));
            if (local['claude-terminal']) full.mcpServers['claude-terminal'] = local['claude-terminal'];
          });
        },
        sanitize: (data) => Object.fromEntries(Object.entries(data).filter(([name]) => name !== 'claude-terminal').map(([name, config]) => {
          const safe = { ...config };
          for (const field of ['env', 'headers']) {
            if (safe[field]) safe[field] = Object.fromEntries(Object.keys(safe[field]).map(key => [key, '***REDACTED***']));
          }
          return [name, safe];
        })),
      },

      ...Object.fromEntries([['skills', skillsDir], ['agents', agentsDir]].map(([kind, root]) => [kind, bundleHandler({
        root, kind, previous: () => this._syncMeta[kind]?.bundleEntries || [],
        atomicWrite: (file, content) => this._atomicWrite(file, content),
      })])),

      memory: {
        settingKey: 'cloudSyncMemory',
        path: claudeMdPath,
        read: async () => {
          try {
            return await fs.promises.readFile(claudeMdPath, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
        },
        write: async (data) => {
          if (typeof data !== 'string') return;
          await fs.promises.mkdir(path.dirname(claudeMdPath), { recursive: true });
          await this._atomicWrite(claudeMdPath, data);
        },
        sanitize: (data) => data,
      },

      hooks: {
        settingKey: 'cloudSyncHooksConfig',
        path: claudeSettingsPath,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(claudeSettingsPath, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          const full = JSON.parse(raw);
          return full.hooks || {};
        },
        write: async (data) => {
          // Throws if settings.json exists but is malformed — writing `{ hooks }`
          // over it would destroy permissions/env/model/statusLine
          const full = (await readJsonForMerge(claudeSettingsPath)) || {};
          full.hooks = data;
          await this._atomicWrite(claudeSettingsPath, JSON.stringify(full, null, 2));
        },
        sanitize: (data) => data,
      },

      plugins: {
        settingKey: 'cloudSyncPlugins',
        path: pluginsFile,
        read: async () => {
          let raw;
          try {
            raw = await fs.promises.readFile(pluginsFile, 'utf8');
          } catch (err) {
            if (isMissingError(err)) return MISSING;
            throw err;
          }
          return JSON.parse(raw);
        },
        write: async (data) => {
          await fs.promises.mkdir(path.dirname(pluginsFile), { recursive: true });
          await this._atomicWrite(pluginsFile, JSON.stringify(data, null, 2));
        },
        sanitize: (data) => data,
      },

      // Global knowledge: index.json plus one markdown file per entry. Facts
      // that apply to every project have no reason to stop at one machine.
      knowledge: treeHandler({
        root: knowledgeDir,
        indexFile: path.join(knowledgeDir, 'index.json'),
        settingKey: 'cloudSyncKnowledge',
        previous: () => this._syncMeta.knowledge?.treeFiles || [],
        atomicWrite: (file, content) => this._atomicWrite(file, content),
        selection: {
          // One item per knowledge entry: `entries/<slug>.md` plus its row in
          // the index, which is what the app reads to know the entry exists.
          idOf: name => (name.startsWith('entries/') && name.endsWith('.md')
            ? name.slice('entries/'.length, -'.md'.length) : null),
          fromIndex: index => (index.entries || []).map(entry => ({ id: entry.slug, label: entry.title || entry.slug })),
          filterIndex: (index, isIncluded) => ({ ...index, entries: (index.entries || []).filter(entry => isIncluded(entry.slug)) }),
        },
      }),

      // Workspace knowledge base: workspaces.json names them, workspaces/<id>/
      // holds the docs and concept links.
      workspaces: treeHandler({
        root: workspacesDir,
        indexFile: workspacesFile,
        settingKey: 'cloudSyncWorkspaces',
        previous: () => this._syncMeta.workspaces?.treeFiles || [],
        atomicWrite: (file, content) => this._atomicWrite(file, content),
        selection: {
          // One item per workspace: everything under `<id>/` plus its row in
          // workspaces.json.
          idOf: name => (name.includes('/') ? name.slice(0, name.indexOf('/')) : null),
          fromIndex: index => (index.workspaces || []).map(ws => ({ id: ws.id, label: ws.name || ws.id })),
          filterIndex: (index, isIncluded) => ({ ...index, workspaces: (index.workspaces || []).filter(ws => isIncluded(ws.id)) }),
        },
      }),

      // Context packs and prompt templates travel together: they are the two
      // halves of the @context / @prompt mentions, and half of them is useless.
      context: {
        settingKey: 'cloudSyncContext',
        path: contextPacksFile,
        paths: [contextPacksFile, promptTemplatesFile],
        read: async () => {
          // Throws on a malformed file rather than reporting it as absent,
          // which would push `null` and delete the other machine's copy.
          const packs = await readJsonForMerge(contextPacksFile);
          const templates = await readJsonForMerge(promptTemplatesFile);
          if (packs === null && templates === null) return MISSING;
          return { packs, templates };
        },
        write: async (data) => {
          if (!data || typeof data !== 'object') throw new Error('Invalid context payload');
          if (data.packs != null) await this._atomicWrite(contextPacksFile, JSON.stringify(data.packs, null, 2));
          if (data.templates != null) await this._atomicWrite(promptTemplatesFile, JSON.stringify(data.templates, null, 2));
        },
        sanitize: (data) => data,
        isEmpty: (data) => !data || (data.packs == null && data.templates == null),
        selection: contextSelection(),
      },
    };
  }

  // ── Lifecycle ──

  async start(cloudUrl, apiKey) {
    if (this._started) return;
    this._cloudUrl = cloudUrl.replace(/\/$/, '');
    this._apiKey = apiKey;
    this._started = true;

    this._registerHandlers();
    this._loadSyncMeta();
    this._startWatchers();
    this._setStatus('syncing');

    // Initial pull, then an initial push. The file watchers are the only other
    // thing that queues a push, so anything that changed while the app was shut
    // down never left this machine: that is how 13 local agents stayed behind an
    // empty cloud copy for eight months. Pull first so the cloud's own newer
    // copy lands before we offer ours.
    try {
      await this.pullAll();
    } catch (err) {
      console.error('[SyncEngine] Initial pull failed:', err.message);
      this._setStatus('error');
    }

    try {
      await this.pushAll();
    } catch (err) {
      console.error('[SyncEngine] Initial push failed:', err.message);
    }

    // Periodic pull
    this._pullTimer = setInterval(() => {
      if (!this._pulling && !this._pushing) {
        this.pullAll().catch(err => {
          console.error('[SyncEngine] Periodic pull failed:', err.message);
        });
      }
    }, PULL_INTERVAL_MS);
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    this._stopWatchers();
    if (this._pushTimer) { clearTimeout(this._pushTimer); this._pushTimer = null; }
    if (this._pullTimer) { clearInterval(this._pullTimer); this._pullTimer = null; }
    for (const timer of this._suppressTimers) clearTimeout(timer);
    this._suppressTimers.clear();
    this._suppressPaths.clear();
    this._saveSyncMeta();
    this._pushQueue.clear();
    this._setStatus('idle');
  }

  getStatus() {
    return {
      status: this._status,
      started: this._started,
      lastSync: this._lastSyncAt || null,
      pendingPush: this._pushQueue.size,
      conflicts: this._conflicts.length,
      entityErrors: { ...this._entityErrors },
    };
  }

  /**
   * The one place the status string is decided. Call it once the caller's own
   * in-flight flag is cleared, never while it is still set.
   */
  _resolveStatus() {
    if (this._conflicts.length) return 'conflict';
    if (this._pushFailed || Object.keys(this._entityErrors).length) return 'error';
    if (this._pushing || this._pulling || this._pushQueue.size) return 'syncing';
    return 'idle';
  }

  /**
   * Stop offering an entity this relay has no slot for. Said once, in the
   * panel, next to that entity's own toggle, rather than retried forever.
   */
  _parkUnsupported(type) {
    this._unsupported.add(type);
    this._pushQueue.delete(type);
    this._setEntityError(type, 'This relay does not know this entity type yet: redeploy the cloud server');
  }

  _setEntityError(type, message) { this._entityErrors[type] = message; }
  _clearEntityError(type) { delete this._entityErrors[type]; }

  getConflicts() {
    return [...this._conflicts];
  }

  // ── Sync Meta Persistence ──

  _loadSyncMeta() {
    try {
      if (fs.existsSync(SYNC_META_FILE)) {
        this._syncMeta = JSON.parse(fs.readFileSync(SYNC_META_FILE, 'utf8'));
      }
    } catch (e) {
      console.warn('[SyncEngine] Failed to load sync meta:', e.message);
      this._syncMeta = {};
    }
  }

  _saveSyncMeta() {
    try {
      fs.writeFileSync(SYNC_META_FILE, JSON.stringify(this._syncMeta, null, 2), 'utf8');
    } catch (e) {
      console.warn('[SyncEngine] Failed to save sync meta:', e.message);
    }
  }

  // ── File Watchers ──

  _startWatchers() {
    for (const [type, handler] of Object.entries(this._handlers)) {
      for (const watchPath of handlerPaths(handler)) {
        try {
          if (handler.isDir && watchPath === handler.path && !fs.existsSync(watchPath)) {
            fs.mkdirSync(watchPath, { recursive: true });
          }
          // A file that does not exist yet is watched through its parent
          // directory and filtered on its name. Skipping it outright meant the
          // first time the user created one, nothing was pushed until restart.
          const viaParent = !fs.existsSync(watchPath);
          const name = path.basename(watchPath);
          const target = viaParent ? path.dirname(watchPath) : watchPath;
          if (viaParent && !fs.existsSync(target)) continue;

          // `recursive` is only valid on a directory, and an entity can own a
          // directory *and* a file beside it (a tree and its index).
          const recursive = !viaParent && watchPath === handler.path && !!handler.isDir;
          const watcher = fs.watch(target, { recursive }, (event, filename) => {
            if (viaParent && filename !== name) return;
            if (this._suppressPaths.has(watchPath)) return;
            this._queuePush(type);
          });
          watcher.on('error', () => {}); // Ignore watcher errors
          (this._watchers[type] = this._watchers[type] || []).push(watcher);
        } catch (e) {
          console.warn(`[SyncEngine] Failed to watch ${type}:`, e.message);
        }
      }
    }
  }

  _stopWatchers() {
    for (const watchers of Object.values(this._watchers)) {
      for (const watcher of watchers) { try { watcher.close(); } catch { /* */ } }
    }
    this._watchers = {};
  }

  /**
   * Ignore watcher events for a path we are about to write ourselves, so
   * applying the cloud copy does not queue a push of it straight back.
   * The timer is tracked because `stop()` has to be able to leave nothing
   * armed: it used to outlive the engine by its full duration.
   */
  _suppressPath(filePath) {
    this._suppressPaths.add(filePath);
    const timer = setTimeout(() => {
      this._suppressPaths.delete(filePath);
      this._suppressTimers.delete(timer);
    }, SUPPRESS_DURATION_MS);
    this._suppressTimers.add(timer);
  }

  // ── Push (Local -> Cloud) ──

  _queuePush(entityType) {
    if (!this._started) return;
    this._pushQueue.add(entityType);
    if (this._pushTimer) clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(() => this._flushPushQueue(), PUSH_DEBOUNCE_MS);
  }

  async _flushPushQueue() {
    if (this._pushPromise) return this._pushPromise;
    if (!this._started || this._pushQueue.size === 0) return;
    this._pushPromise = this._drainPushQueue();
    try { await this._pushPromise; }
    finally { this._pushPromise = null; }
  }

  async _drainPushQueue() {
    this._pushing = true;
    this._pushFailed = false;
    this._setStatus('syncing');
    try {
      while (this._started && this._pushQueue.size) {
        const types = [...this._pushQueue];
        for (const type of types) {
          if (!this._started) break;
          this._pushQueue.delete(type);
          // A push that parked the entity (this relay rejects the type) set the
          // message that explains it: do not clear what just succeeded at
          // saying why nothing will be sent.
          try { await this._pushEntity(type); if (!this._unsupported.has(type)) this._clearEntityError(type); }
          catch (err) {
            this._pushQueue.add(type);
            this._pushFailed = true;
            this._setEntityError(type, err.message);
            console.error(`[SyncEngine] Push ${type} failed:`, err.message);
          }
        }
        // Keep failed entries for the next attempt instead of spinning offline.
        if (this._pushFailed) break;
      }
    } finally {
      this._pushing = false;
      this._saveSyncMeta();
      if (this._started) {
        if (!this._pushQueue.size && !this._pushFailed && !this._conflicts.length) this._lastSyncAt = Date.now();
        this._setStatus(this._resolveStatus());
        if (this._pushQueue.size) {
          // A failure that is not going away (offline, an entity this relay
          // rejects) must not spin at the debounce interval for the life of the
          // process. The first retry stays immediate, then it backs off.
          const delay = this._pushFailed
            ? Math.min(PUSH_DEBOUNCE_MS * 2 ** this._pushBackoff++, PUSH_RETRY_CAP_MS)
            : PUSH_DEBOUNCE_MS;
          if (this._pushTimer) clearTimeout(this._pushTimer);
          this._pushTimer = setTimeout(() => this._flushPushQueue(), delay);
        } else {
          this._pushBackoff = 0;
        }
      }
    }
  }

  /**
   * Offer every enabled entity to the cloud. Cheap: `_pushEntity` returns
   * without a request when the local hash still matches the last sync, so this
   * only costs one request per entity that actually drifted.
   */
  async pushAll() {
    if (!this._started) return;
    for (const type of ENTITY_TYPES) {
      if (this._unsupported.has(type)) continue;
      if (this._handlers[type] && this._isEntityEnabled(type)) this._pushQueue.add(type);
    }
    await this._flushPushQueue();
  }

  /** The predicate for one entity, read from the shared selection in settings. */
  _itemFilter(type) {
    return itemPredicate(this._settingsGetter ? this._settingsGetter() : {}, type);
  }

  /**
   * Read an entity as it should travel: the local payload minus the items held
   * back. Every caller goes through here, because a push and the local half of
   * a pull comparison must hash exactly the same bytes.
   */
  async _readEntity(type) {
    const handler = this._handlers[type];
    const data = await handler.read();
    if (data === MISSING || data === null || data === undefined) return data;
    return handler.selection ? handler.selection.filter(data, this._itemFilter(type)) : data;
  }

  /**
   * Apply an entity locally. The payload is filtered again on the way in: an
   * item this machine holds back is left exactly as it is on disk, never
   * created, never updated and never deleted.
   */
  async _writeEntity(type, data) {
    const handler = this._handlers[type];
    const payload = handler.selection ? handler.selection.filter(data, this._itemFilter(type)) : data;
    await handler.write(payload);
    return payload;
  }

  /**
   * Every selectable item of every entity, with whether it travels. Read from
   * the unfiltered local payload, since the held-back ones are precisely the
   * ones the user needs to see in order to tick them again.
   */
  async listItems() {
    const out = {};
    for (const type of SELECTABLE_TYPES) {
      const handler = this._handlers[type];
      if (!handler || !handler.selection) continue;
      const included = this._itemFilter(type);
      try {
        const data = await handler.read();
        const items = data === MISSING || data == null ? [] : handler.selection.list(data);
        out[type] = items
          .map(item => ({ ...item, included: included(item.id) }))
          .sort((a, b) => a.label.localeCompare(b.label));
      } catch (err) {
        out[type] = { error: err.message };
      }
    }
    return out;
  }

  async _pushEntity(type) {
    const handler = this._handlers[type];
    if (!handler) return;

    // Check toggle
    if (!this._isEntityEnabled(type)) return;
    if (this._unsupported.has(type)) return;

    // A read failure throws and is logged by the caller: never push partial data
    const data = await this._readEntity(type);
    if (data === MISSING || data === null || data === undefined) return;

    const sanitized = handler.sanitize ? handler.sanitize(data) : data;
    const hash = computeHash(sanitized);

    // Skip if unchanged from last sync
    const meta = this._syncMeta[type];
    if (meta && meta.lastSyncedHash === hash) return;

    // First push of this entity from this machine. The server only checks for a
    // conflict when it is handed a clientHash, so pushing without one
    // overwrites whatever the other machine uploaded - with an empty copy too,
    // which is how a fresh install could erase the cloud. So look first.
    if (!meta) {
      const probe = await this._fetch(`/api/sync/entities/${type}`);
      if (probe.ok) {
        const envelope = await probe.json();
        if (envelope.hash === hash) {
          // Identical on both sides: adopt the server's hash, send nothing.
          this._syncMeta[type] = {
            ...handler.syncMeta?.(data),
            lastSyncedHash: envelope.hash,
            lastSyncedAt: envelope.updatedAt || Date.now(),
          };
          return;
        }
        // Nothing here to lose: leave it to the pull, which will apply the
        // cloud copy. Anything else is the user's call, not ours.
        if (!handler.isEmpty?.(data)) this._addConflict(type, data, envelope.data);
        return;
      }
      if (probe.status === 400) { this._parkUnsupported(type); return; }
      if (probe.status !== 404) throw new Error(`HTTP ${probe.status}: ${await probe.text()}`);
    }

    const clientHash = meta?.lastSyncedHash || undefined;
    const resp = await this._fetch(`/api/sync/entities/${type}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: sanitized, clientHash }),
    });

    if (resp.status === 409) {
      // Conflict
      const body = await resp.json();
      this._addConflict(type, data, body.serverData?.data);
      return;
    }

    if (resp.status === 400) { this._parkUnsupported(type); return; }

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
    }

    const result = await resp.json();
    this._syncMeta[type] = {
      ...handler.syncMeta?.(data),
      lastSyncedHash: result.hash || hash,
      lastSyncedAt: result.updatedAt || Date.now(),
    };
  }

  async forcePush(type) {
    if (!this._started) throw new Error('Sync engine not started');
    const handler = this._handlers[type];
    if (!handler) throw new Error(`Unknown entity type: ${type}`);

    const data = await this._readEntity(type);
    if (data === MISSING || data === null) return;
    const sanitized = handler.sanitize ? handler.sanitize(data) : data;

    // Force push without clientHash (no conflict check)
    const resp = await this._fetch(`/api/sync/entities/${type}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: sanitized }),
    });

    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const result = await resp.json();
    this._syncMeta[type] = {
      ...handler.syncMeta?.(data),
      lastSyncedHash: result.hash || computeHash(sanitized),
      lastSyncedAt: result.updatedAt || Date.now(),
    };
    this._saveSyncMeta();
  }

  // ── Pull (Cloud -> Local) ──

  async pullAll() {
    if (!this._started || this._pulling) return;
    this._pulling = true;

    try {
      this._setStatus('syncing');

      const resp = await this._fetch('/api/sync/manifest');
      if (!resp.ok) throw new Error(`Manifest fetch failed: HTTP ${resp.status}`);
      const { manifest } = await resp.json();

      for (const [type, info] of Object.entries(manifest)) {
        if (!this._handlers[type]) continue;
        if (!this._isEntityEnabled(type)) continue;

        const meta = this._syncMeta[type];
        // Server has changes we haven't synced
        if (!meta || meta.lastSyncedHash !== info.hash) {
          // One entity that cannot be read or written must not stop the rest:
          // a single failing bundle used to abort every entity after it.
          try { await this._pullEntity(type); this._clearEntityError(type); }
          catch (err) {
            this._setEntityError(type, err.message);
            console.error(`[SyncEngine] Pull ${type} failed:`, err.message);
          }
        }
      }

      this._lastSyncAt = Date.now();
      this._saveSyncMeta();
    } catch (err) {
      console.error('[SyncEngine] Pull failed:', err.message);
      this._pullFailed = err.message;
    } finally {
      this._pulling = false;
      this._setStatus(this._pullFailed ? 'error' : this._resolveStatus());
      this._pullFailed = null;
    }
  }

  async _pullEntity(type) {
    const handler = this._handlers[type];
    if (!handler) return;

    const resp = await this._fetch(`/api/sync/entities/${type}`);
    if (resp.status === 404) return; // Entity doesn't exist on server
    if (!resp.ok) throw new Error(`Pull ${type} failed: HTTP ${resp.status}`);

    const envelope = await resp.json();
    const meta = this._syncMeta[type];

    // Check if local also changed (conflict detection).
    // A read failure here is NOT "no local data": applying the cloud copy would
    // silently destroy local state we were merely unable to inspect. Abort.
    let localData;
    try {
      localData = await this._readEntity(type);
    } catch (err) {
      console.error(
        `[SyncEngine] Aborting pull for ${type}: could not read local data (${err.message}). ` +
        `Cloud data was NOT applied — local files are left untouched. Will retry on the next pull.`
      );
      throw err;
    }

    // An empty local store has nothing to lose and takes the cloud copy: that
    // is the whole point of setting up a second machine.
    if (localData !== MISSING && !handler.isEmpty?.(localData)) {
      const localHash = computeHash(handler.sanitize ? handler.sanitize(localData) : localData);
      if (!meta) {
        // Never synced here, and both sides hold data. Applying the cloud copy
        // would silently revert local work, so the user decides.
        if (localHash !== envelope.hash) {
          this._addConflict(type, localData, envelope.data);
          return;
        }
      } else if (localHash !== meta.lastSyncedHash && envelope.hash !== meta.lastSyncedHash) {
        // Both sides changed since last sync -> conflict
        this._addConflict(type, localData, envelope.data);
        return;
      }
    }

    // Apply cloud data locally
    for (const owned of handlerPaths(handler)) this._suppressPath(owned);
    let applied;
    try {
      applied = await this._writeEntity(type, envelope.data);
    } catch (err) {
      // Handler writes abort rather than rewrite a file they failed to read back
      console.error(
        `[SyncEngine] Aborting pull for ${type}: write failed (${err.message}). Sync meta left unchanged.`
      );
      throw err;
    }

    // The remembered file list is what the next read builds its deletion
    // markers from, so it must describe what was actually applied here.
    this._syncMeta[type] = {
      ...handler.syncMeta?.(applied),
      lastSyncedHash: envelope.hash,
      lastSyncedAt: envelope.updatedAt,
    };
  }

  async onRemoteChange(entityType) {
    if (!this._started || !this._handlers[entityType]) return;
    if (!this._isEntityEnabled(entityType)) return;
    try {
      await this._pullEntity(entityType);
      this._saveSyncMeta();
      this._emitStatus();
    } catch (err) {
      console.error(`[SyncEngine] Remote change pull for ${entityType} failed:`, err.message);
    }
  }

  // ── Force Full Sync ──

  async forceFullSync() {
    if (!this._started) throw new Error('Sync engine not started');
    this._setStatus('syncing');

    await this.pushAll();

    // Then pull
    await this.pullAll();
  }

  // ── Conflict Management ──

  _addConflict(entityType, localData, cloudData) {
    // Don't add duplicate conflicts for same entity
    const existing = this._conflicts.findIndex(c => c.entityType === entityType);
    if (existing >= 0) {
      this._conflicts[existing] = { entityType, localData, cloudData, detectedAt: Date.now() };
    } else {
      this._conflicts.push({ entityType, localData, cloudData, detectedAt: Date.now() });
    }
    if (this._onConflict) {
      this._onConflict(this._conflicts);
    }
  }

  async resolveConflict(entityType, resolution) {
    const idx = this._conflicts.findIndex(c => c.entityType === entityType);
    if (idx < 0) throw new Error(`No conflict for ${entityType}`);

    const conflict = this._conflicts[idx];
    const handler = this._handlers[entityType];

    if (resolution === 'local') {
      // Push local data to cloud (force, no conflict check)
      await this.forcePush(entityType);
    } else if (resolution === 'cloud') {
      // Write cloud data locally
      for (const owned of handlerPaths(handler)) this._suppressPath(owned);
      const applied = await this._writeEntity(entityType, conflict.cloudData);
      // Update meta to match cloud
      const hash = computeHash(conflict.cloudData);
      this._syncMeta[entityType] = { ...handler.syncMeta?.(applied), lastSyncedHash: hash, lastSyncedAt: Date.now() };
      this._saveSyncMeta();
    }

    this._conflicts.splice(idx, 1);
    this._emitStatus();
  }

  async resolveAllConflicts(resolution) {
    const types = this._conflicts.map(c => c.entityType);
    for (const type of types) {
      await this.resolveConflict(type, resolution);
    }
  }

  // ── Helpers ──

  _isEntityEnabled(type) {
    if (!this._settingsGetter) return true;
    const settings = this._settingsGetter();
    if (!settings.cloudAutoSync) return false;
    const handler = this._handlers[type];
    if (!handler?.settingKey) return true;
    return settings[handler.settingKey] !== false;
  }

  async _fetch(urlPath, opts = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const headers = { ...opts.headers, 'Authorization': `Bearer ${this._apiKey}` };
      return await fetch(`${this._cloudUrl}${urlPath}`, { ...opts, headers, signal: controller.signal });
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`Sync request timed out`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _atomicWrite(filePath, content) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      await fs.promises.mkdir(dir, { recursive: true });
    }
    const tmpPath = filePath + '.tmp.' + crypto.randomBytes(4).toString('hex');
    await fs.promises.writeFile(tmpPath, content, 'utf8');
    await fs.promises.rename(tmpPath, filePath);
  }
}

const syncEngine = new SyncEngine();
module.exports = { syncEngine, SyncEngine, MISSING };
