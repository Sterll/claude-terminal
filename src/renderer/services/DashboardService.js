/**
 * Dashboard Service
 * Handles dashboard data loading, rendering and operations
 */

// Use preload API instead of direct ipcRenderer
const api = window.electron_api;
const { fs, path } = window.electron_nodeModules;
const { projectsState, settingsState, setGitPulling, setGitPushing, setGitMerging, setMergeInProgress, getGitOperation, getProjectTimes, getProjectSessions, getFolder, getProject, countProjectsRecursive } = require('../state');
const { showConfirm, createModal, showModal, closeModal } = require('../ui/components/Modal');
const { escapeHtml } = require('../utils');
const { sanitizeColor } = require('../utils/color');
const { isSafeImage, avatarColor } = require('../utils/projectImage');
const { formatDuration, redactUrlCredentials } = require('../utils/format');
const { copyText } = require('../utils/clipboard');
const { t } = require('../i18n');
const registry = require('../../project-types/registry');
const KanbanPanel = require('../ui/panels/KanbanPanel');
const Timeline = require('./ProjectTimeline');
const Brief = require('./dashboard/briefing');
const { isRemoteProject, can } = require('../../shared/remote-capabilities');
const remotePathLib = require('../../shared/remote-path');
const nestedRepos = require('../utils/nestedRepos');
const { mountEmptyState } = require('../ui/components/EmptyState');

// Per-project active view: 'overview' | 'kanban' | 'timeline'
const _dashViews = new Map();
// Async results belong to a render, not to the legacy project-detail selection.
const _dashboardRenders = new WeakMap();
const _dashboardLoads = new Map();
const _commitHistoryLoads = new WeakMap();

// Per-project timeline preferences, kept in memory only: they are a reading
// posture rather than a setting, and should not survive a restart the way an
// accent colour does.
const _timelineDays = new Map();   // projectId -> 7 | 14 | 30
const _timelineKinds = new Map();  // projectId -> Set<kind> | null (null = all)

const TIMELINE_RANGES = [7, 14, 30];

// Stored reference to session-recap-updated handler for cleanup
let _sessionRecapHandler = null;

// ========== CACHE SYSTEM (LRU with size limit) ==========
const MAX_CACHE_SIZE = 50; // Max cached projects
const dashboardCache = new Map(); // projectId -> { data, timestamp, loading }
const CACHE_TTL = 30000; // 30 seconds cache validity

/**
 * Collected timeline events, per project. Short-lived and separate from the
 * dashboard cache: changing the period or a filter chip re-renders from the
 * same events rather than paying for six round trips again.
 */
const _timelineCache = new Map(); // projectId -> { events, failed, at }
const TIMELINE_TTL = 30000;

/** Drop a project's collected events so the next render refetches. */
function invalidateTimeline(projectId) {
  _timelineCache.delete(projectId);
}

/**
 * The commit a dashboard's git read was taken at, or null when there is none to
 * compare: no repository, an unborn branch, or a host that dropped mid-read.
 * Null is never equal to a stored sha, so anything keyed on it recomputes
 * rather than trusting a figure it cannot date.
 * @param {Object} gitInfo
 * @returns {string|null}
 */
function headSha(gitInfo) {
  const sha = gitInfo && gitInfo.commit && gitInfo.commit.fullHash;
  return typeof sha === 'string' && sha ? sha : null;
}

const DISK_CACHE_FILE = '.claude-terminal';

/**
 * Evict oldest entries when cache exceeds MAX_CACHE_SIZE.
 * Also removes expired entries opportunistically.
 */
function evictCache() {
  const now = Date.now();
  // First pass: remove expired entries
  for (const [key, entry] of dashboardCache.entries()) {
    if (now - entry.timestamp > CACHE_TTL * 4) {
      dashboardCache.delete(key);
    }
  }
  // Second pass: if still over limit, remove oldest by insertion order (Map preserves order)
  while (dashboardCache.size > MAX_CACHE_SIZE) {
    const firstKey = dashboardCache.keys().next().value;
    dashboardCache.delete(firstKey);
  }
}

// Periodic cache cleanup to prevent unbounded growth
let _cacheCleanupInterval = setInterval(evictCache, 60000);

// ========== DISK CACHE ==========

/**
 * Get disk cache file path for a project
 * @param {string} projectPath
 * @returns {string}
 */
function getDiskCachePath(projectPath) {
  // A remote (SSH) project's cache stays on this machine, under
  // ~/.claude-terminal/remote-cache/<projectId>/: the app never writes its own
  // files into a repository on someone's host (design/remote-ssh.md 5.5).
  if (remotePathLib.isRemotePath(projectPath)) {
    const project = (projectsState.get().projects || []).find(p => p.path === projectPath);
    if (!project || typeof project.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(project.id)) return null;
    return path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'remote-cache', project.id, 'dashboard.json');
  }
  return path.join(projectPath, DISK_CACHE_FILE);
}

/**
 * Read disk cache for a project.
 * Returns the payload alongside the timestamp it was written at, so a cache
 * that is still fresh can be honoured instead of being treated as expired.
 * @param {string} projectPath
 * @returns {Promise<{ data: Object, timestamp: number }|null>}
 */
async function readDiskCache(projectPath) {
  try {
    const filePath = getDiskCachePath(projectPath);
    if (!filePath) return null;
    const raw = await fs.promises.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.dashboard) return null;
    return { data: parsed.dashboard, timestamp: parseDiskCacheTimestamp(parsed._updatedAt) };
  } catch (e) {
    return null;
  }
}

/**
 * Convert the persisted `_updatedAt` ISO string into a usable timestamp.
 * Missing, unparsable or future-dated values fall back to 0, which makes the
 * entry explicitly stale (displayed instantly, but revalidated right away)
 * rather than trusted forever.
 * @param {string} updatedAt
 * @returns {number}
 */
function parseDiskCacheTimestamp(updatedAt) {
  if (!updatedAt) return 0;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  // Clock skew / tampered file: never let a cache look fresher than "now".
  return Math.min(ts, Date.now());
}

// Pending disk cache writes (batched to avoid blocking the UI thread)
const _pendingDiskWrites = new Map(); // projectPath → data
let _diskWriteTimer = null;

async function _flushDiskWrites() {
  const writes = [..._pendingDiskWrites.entries()];
  _pendingDiskWrites.clear();
  await Promise.all(writes.map(async ([projectPath, data]) => {
    const filePath = getDiskCachePath(projectPath);
    if (!filePath) return;
    const payload = { _version: 1, _updatedAt: new Date().toISOString(), dashboard: data };
    try {
      if (remotePathLib.isRemotePath(projectPath)) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, JSON.stringify(payload), 'utf-8');
    } catch (_) {}
  }));
}

/**
 * Write disk cache for a project (async + debounced to avoid UI blocking)
 * @param {string} projectPath
 * @param {Object} data
 */
function writeDiskCache(projectPath, data) {
  _pendingDiskWrites.set(projectPath, data);
  if (_diskWriteTimer) clearTimeout(_diskWriteTimer);
  _diskWriteTimer = setTimeout(_flushDiskWrites, 1000);
}

// ========== PROJECT TYPE DETECTION ==========

const PROJECT_TYPE_MARKERS = [
  // Order matters: more specific first
  { type: 'fivem',      label: 'FiveM',      color: '#F97316', files: ['fxmanifest.lua', '__resource.lua'] },
  { type: 'next',       label: 'Next.js',    color: '#000000', deps: ['next'] },
  { type: 'nuxt',       label: 'Nuxt',       color: '#00DC82', deps: ['nuxt'] },
  { type: 'svelte',     label: 'Svelte',     color: '#FF3E00', deps: ['svelte'] },
  { type: 'angular',    label: 'Angular',    color: '#DD0031', files: ['angular.json'] },
  { type: 'react',      label: 'React',      color: '#61DAFB', deps: ['react'] },
  { type: 'vue',        label: 'Vue',        color: '#42B883', deps: ['vue'] },
  { type: 'electron',   label: 'Electron',   color: '#9FEAF9', deps: ['electron'] },
  { type: 'express',    label: 'Express',    color: '#68A063', deps: ['express'] },
  { type: 'nestjs',     label: 'NestJS',     color: '#E0234E', deps: ['@nestjs/core'] },
  { type: 'typescript', label: 'TypeScript', color: '#3178C6', files: ['tsconfig.json'] },
  { type: 'node',       label: 'Node.js',    color: '#68A063', files: ['package.json'] },
  { type: 'rust',       label: 'Rust',       color: '#DEA584', files: ['Cargo.toml'] },
  { type: 'go',         label: 'Go',         color: '#00ADD8', files: ['go.mod'] },
  { type: 'python',     label: 'Python',     color: '#3776AB', files: ['requirements.txt', 'pyproject.toml', 'setup.py', 'Pipfile'] },
  { type: 'ruby',       label: 'Ruby',       color: '#CC342D', files: ['Gemfile'] },
  { type: 'java',       label: 'Java',       color: '#ED8B00', files: ['pom.xml', 'build.gradle', 'build.gradle.kts'] },
  { type: 'csharp',     label: 'C#',         color: '#512BD4', files: ['*.sln', '*.csproj'] },
  { type: 'php',        label: 'PHP',        color: '#777BB4', files: ['composer.json'] },
  { type: 'dart',       label: 'Flutter',    color: '#02569B', files: ['pubspec.yaml'] },
  { type: 'cpp',        label: 'C/C++',      color: '#00599C', files: ['CMakeLists.txt', 'Makefile'] },
  { type: 'lua',        label: 'Lua',        color: '#000080', files: ['*.lua'] },
];

/**
 * Parse package.json dependencies
 * @param {string} projectPath
 * @returns {Promise<Set<string>>}
 */
async function getPackageDeps(projectPath) {
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    const pkg = JSON.parse(await fs.promises.readFile(pkgPath, 'utf-8'));
    return new Set([
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {})
    ]);
  } catch (e) {
    return new Set();
  }
}

/**
 * Detect project type from marker files.
 * Optimisation: readdir once + getPackageDeps once (lazy), then pure in-memory checks.
 * @param {string} projectPath
 * @returns {Promise<{ type: string, label: string, color: string }|null>}
 */
async function detectProjectType(projectPath) {
  // A remote project's files are on its host: its type comes from the listing
  // that comes back with its stats (detectRemoteProjectType), never from fs.
  if (remotePathLib.isRemotePath(projectPath)) return null;
  try {
    // Read directory listing once (covers all *.ext glob patterns + exact filenames)
    let dirEntries = null;
    const getDirEntries = async () => {
      if (dirEntries === null) {
        try { dirEntries = await fs.promises.readdir(projectPath); } catch { dirEntries = []; }
      }
      return dirEntries;
    };

    // Parse package.json once (lazy)
    let deps = null;
    const getDeps = async () => {
      if (deps === null) deps = await getPackageDeps(projectPath);
      return deps;
    };

    for (const marker of PROJECT_TYPE_MARKERS) {
      // Check file markers using cached dir listing
      if (marker.files) {
        const entries = await getDirEntries();
        const hasFile = marker.files.some(f => {
          if (f.startsWith('*.')) {
            const ext = f.slice(1); // e.g. '.lua'
            return entries.some(e => e.endsWith(ext));
          }
          return entries.includes(f);
        });
        if (hasFile) {
          if (!marker.deps) return { type: marker.type, label: marker.label, color: marker.color };
        } else if (!marker.deps) {
          continue;
        }
      }

      // Check dependency markers (package.json parsed at most once)
      if (marker.deps) {
        const d = await getDeps();
        if (d.size === 0) continue;
        if (marker.deps.some(dep => d.has(dep))) {
          return { type: marker.type, label: marker.label, color: marker.color };
        }
      }
    }

    return null;
  } catch (e) {
    return null;
  }
}

/**
 * Project type of a remote project, from the root listing and package.json
 * dependencies its stats request brings back. The same markers, in the same
 * order, as detectProjectType().
 * @param {{ rootEntries?: string[], packageDeps?: string[] }|null} stats
 * @returns {{ type: string, label: string, color: string }|null}
 */
function detectRemoteProjectType(stats) {
  if (!stats || !Array.isArray(stats.rootEntries)) return null;
  const entries = stats.rootEntries;
  const deps = new Set(Array.isArray(stats.packageDeps) ? stats.packageDeps : []);
  for (const marker of PROJECT_TYPE_MARKERS) {
    if (marker.files) {
      const hasFile = marker.files.some(f => (f.startsWith('*.') ? entries.some(e => e.endsWith(f.slice(1))) : entries.includes(f)));
      if (hasFile) {
        if (!marker.deps) return { type: marker.type, label: marker.label, color: marker.color };
      } else if (!marker.deps) {
        continue;
      }
    }
    if (marker.deps) {
      if (deps.size === 0) continue;
      if (marker.deps.some(dep => deps.has(dep))) return { type: marker.type, label: marker.label, color: marker.color };
    }
  }
  return null;
}

/** The host of a remote project (state, label), or null for a local one. */
function _remoteHost(project) {
  if (!isRemoteProject(project)) return null;
  return require('../state/remoteHosts.state').getProjectHost(project);
}

/**
 * Load all disk caches into memory for instant display
 * Call this at app startup before API preload
 */
async function loadAllDiskCaches() {
  const projects = projectsState.get().projects;
  if (!projects || projects.length === 0) return;

  let loaded = 0;
  const BATCH_SIZE = 5;
  const uncached = projects.filter(p => !getCachedData(p.id));

  for (let i = 0; i < uncached.length; i += BATCH_SIZE) {
    const batch = uncached.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map(async (project) => {
      const disk = await readDiskCache(project.path);
      if (disk) {
        if (!disk.data.projectType) {
          disk.data.projectType = await detectProjectType(project.path);
        }
        // Keep the write time: a cache still within CACHE_TTL is honoured and
        // spares a full rescan at launch, an older one is revalidated as usual.
        return { id: project.id, data: disk.data, timestamp: disk.timestamp };
      }
      const projectType = await detectProjectType(project.path);
      if (projectType) {
        // Type only, no dashboard payload yet -> always needs a real refresh.
        return { id: project.id, data: { projectType }, timestamp: 0 };
      }
      return null;
    }));

    for (const result of results) {
      if (result && !getCachedData(result.id)) {
        dashboardCache.set(result.id, {
          data: result.data,
          timestamp: result.timestamp,
          loading: false
        });
        loaded++;
      }
    }
  }

  if (loaded > 0) {
    // Disk cache loaded
    window.dispatchEvent(new CustomEvent('dashboard-preload-progress'));
  }
}

/**
 * Get cached dashboard data
 * @param {string} projectId
 * @returns {Object|null}
 */
function getCachedData(projectId) {
  const cached = dashboardCache.get(projectId);
  if (!cached) return null;
  return cached.data;
}

/**
 * Check if cache is still valid
 * @param {string} projectId
 * @returns {boolean}
 */
function isCacheValid(projectId) {
  const cached = dashboardCache.get(projectId);
  if (!cached) return false;
  return Date.now() - cached.timestamp < CACHE_TTL;
}

/**
 * Set cache data (memory + disk)
 * @param {string} projectId
 * @param {Object} data
 */
function setCacheData(projectId, data) {
  dashboardCache.set(projectId, {
    data,
    timestamp: Date.now(),
    loading: false
  });
  // Enforce LRU size limit
  if (dashboardCache.size > MAX_CACHE_SIZE) {
    evictCache();
  }

  // Persist to disk asynchronously
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (project) {
    writeDiskCache(project.path, data);
  }
}

/**
 * Set loading state
 * @param {string} projectId
 * @param {boolean} loading
 */
function setCacheLoading(projectId, loading) {
  const cached = dashboardCache.get(projectId);
  if (cached) {
    cached.loading = loading;
  } else {
    dashboardCache.set(projectId, { data: null, timestamp: 0, loading });
  }
}

/**
 * Invalidate cache for a project
 * @param {string} projectId
 */
function invalidateCache(projectId) {
  dashboardCache.delete(projectId);
  // The timeline reads five sources the dashboard cache knows nothing about, so
  // a manual refresh has to drop both or the refreshed view shows stale events.
  invalidateTimeline(projectId);
  _dashboardLoads.delete(projectId);
}

/**
 * Clear all cache
 */
function clearAllCache() {
  dashboardCache.clear();
  _timelineCache.clear();
  _dashboardLoads.clear();
}

/**
 * Get full git info for dashboard
 * @param {string} projectPath
 * @returns {Promise<Object>}
 */
async function getGitInfoFull(projectPath) {
  try {
    return await api.git.infoFull(projectPath);
  } catch (e) {
    console.error('Error getting full git info:', e);
    return { isGitRepo: false };
  }
}

/**
 * Get basic git info for a project
 * @param {string} projectPath
 * @returns {Promise<Object>}
 */
async function getGitInfo(projectPath) {
  try {
    return await api.git.info(projectPath);
  } catch (e) {
    console.error('Error getting git info:', e);
    return { isGitRepo: false };
  }
}

/**
 * Get project statistics (lines of code, etc.)
 * @param {string} projectPath
 * @returns {Promise<Object>}
 */
async function getProjectStats(projectPath) {
  try {
    return await api.project.stats(projectPath);
  } catch (e) {
    console.error('Error getting project stats:', e);
    return { files: 0, lines: 0, byExtension: {} };
  }
}

/**
 * Get GitHub Actions workflow runs for a project
 * @param {string} remoteUrl - Git remote URL
 * @returns {Promise<Object>}
 */
async function getWorkflowRuns(remoteUrl) {
  const ghHostname = settingsState.get().githubHostname || 'github.com';
  if (!remoteUrl || !remoteUrl.includes(ghHostname)) {
    // Not a GitHub repo
    return { runs: [], notGitHub: true };
  }

  try {
    const result = await api.github.workflowRuns(remoteUrl);
    // Workflow runs fetched
    return result;
  } catch (e) {
    console.error('[Dashboard] Error fetching workflow runs:', e);
    return { runs: [], error: e.message };
  }
}

/**
 * Get GitHub Pull Requests for a project
 * @param {string} remoteUrl - Git remote URL
 * @returns {Promise<Object>}
 */
async function getPullRequests(remoteUrl) {
  const ghHostname = settingsState.get().githubHostname || 'github.com';
  if (!remoteUrl || !remoteUrl.includes(ghHostname)) {
    return { pullRequests: [], notGitHub: true };
  }

  try {
    const result = await api.github.pullRequests({ remoteUrl });
    return result;
  } catch (e) {
    console.error('[Dashboard] Error fetching pull requests:', e);
    return { pullRequests: [], error: e.message };
  }
}

/**
 * Load full dashboard data for a project
 * @param {string} projectPath
 * @returns {Promise<Object>}
 */
async function loadDashboardData(projectPath, { lightweight = false } = {}) {
  const local = await loadLocalDashboardData(projectPath, { lightweight });
  const remote = await loadRemoteDashboardData(local.gitInfo);
  return { ...local, ...remote };
}

/**
 * Everything that can be read from the machine itself.
 *
 * Kept apart from the GitHub half because that half is a network round-trip:
 * blocking the first paint on it is what made opening a project feel slow,
 * while the sections it feeds are a small part of the page.
 *
 * @param {string} projectPath
 * @param {{lightweight?: boolean}} options
 * @returns {Promise<Object>} dashboard data with empty GitHub sections
 */
async function loadLocalDashboardData(projectPath, { lightweight = false } = {}) {
  // The 500-commit history is only consumed by the detailed project view
  // (contribution graph, heatmaps, health). Skip it during the bulk preload
  // to avoid saturating the main process with 8 heavy `git log` in parallel.
  //
  // detectProjectType only needs the path, so it joins the batch rather than
  // waiting behind the git calls as it used to.
  const [gitInfo, stats, commitHistory30d, projectType] = await Promise.all([
    getGitInfoFull(projectPath),
    getProjectStats(projectPath),
    lightweight
      ? Promise.resolve(null)
      : api.git.commitHistory({ projectPath, skip: 0, limit: 500 }).catch(() => []),
    detectProjectType(projectPath)
  ]);

  // commitHistory30d === null marks "not loaded yet" (lightweight preload);
  // ensureCommitHistory() fills it lazily when the detail view is opened.
  return {
    gitInfo,
    stats,
    projectType,
    commitHistory30d,
    workflowRuns: { runs: [] },
    pullRequests: { pullRequests: [] }
  };
}

/**
 * The GitHub half: workflow runs and pull requests.
 * @param {Object} gitInfo - as returned by getGitInfoFull
 * @returns {Promise<Object>} empty when the project has no GitHub remote
 */
async function loadRemoteDashboardData(gitInfo) {
  if (!gitInfo?.isGitRepo || !gitInfo.remoteUrl) return null;

  const [workflowRuns, pullRequests] = await Promise.all([
    getWorkflowRuns(gitInfo.remoteUrl),
    getPullRequests(gitInfo.remoteUrl)
  ]);
  return { workflowRuns, pullRequests };
}

/**
 * Lazily load the 500-commit history for the detailed view if it was skipped
 * during the lightweight preload. Enriches the shared cache object in place.
 * @param {Object} project - { id, path }
 * @param {Object} data - Cached dashboard data
 * @returns {Promise<Object>} data enriched with commitHistory30d (always an array)
 */
async function ensureCommitHistory(project, data) {
  if (!data || Array.isArray(data.commitHistory30d)) return data;
  if (_commitHistoryLoads.has(data)) return _commitHistoryLoads.get(data);
  if (!data.gitInfo?.isGitRepo) {
    data.commitHistory30d = [];
    return data;
  }

  const loading = (async () => {
    try {
      const history = await api.git.commitHistory({ projectPath: project.path, skip: 0, limit: 500 });
      data.commitHistory30d = Array.isArray(history) ? history : [];
    } catch (e) {
      console.error('[Dashboard] Failed to load commit history:', e);
      data.commitHistory30d = [];
    }
    return data;
  })();
  _commitHistoryLoads.set(data, loading);
  try {
    return await loading;
  } finally {
    _commitHistoryLoads.delete(data);
  }
}

/** Share local scans and GitHub requests between preloading and the open view. */
function loadProjectDashboard(project) {
  if (_dashboardLoads.has(project.id)) return _dashboardLoads.get(project.id);
  const load = {};
  _dashboardLoads.set(project.id, load);
  setCacheLoading(project.id, true);
  const isCurrent = () => _dashboardLoads.get(project.id) === load;
  const data = {
    gitInfo: {}, stats: null, commitHistory30d: null,
    workflowRuns: { runs: [] }, pullRequests: { pullRequests: [] },
    ...getCachedData(project.id)
  };
  const remote = isRemoteProject(project);
  load.git = Promise.all([getGitInfoFull(project.path), detectProjectType(project.path)]).then(async ([gitInfo, projectType]) => {
    // A folder grouping several repositories: list them instead of saying
    // "not a git repository".
    if (gitInfo && gitInfo.isGitRepo === false && !gitInfo.disconnected && !gitInfo.gitUnavailable) {
      const repos = await nestedRepos.listNestedRepos(project);
      if (repos.length) gitInfo = { ...gitInfo, nestedRepos: repos };
    }
    if (remote) {
      // A host that dropped mid-load says nothing about the repository: keep
      // the last known answer rather than repaint it as "not a git repo". The
      // type comes with the stats, below.
      if (gitInfo && gitInfo.disconnected && data.gitInfo && data.gitInfo.isGitRepo) gitInfo = data.gitInfo;
      projectType = data.projectType || null;
    }
    Object.assign(data, { gitInfo, projectType, commitHistory30d: null });
    // Keep partial data usable while GitHub responds, without marking it fresh.
    if (isCurrent()) dashboardCache.set(project.id, { data, timestamp: 0, loading: true });
    return data;
  });
  // Counting lines reads every source file; it must not hold up the Git panel.
  const countLines = () => getProjectStats(project.path).then(stats => {
    if (remote) {
      // Same rule as git: a failed remote count keeps the last known figures.
      if (stats && stats.reason && data.stats) return data;
      const type = detectRemoteProjectType(stats);
      if (type || !data.projectType) data.projectType = type;
    }
    data.stats = stats;
    return data;
  });
  // A line count is a property of the committed tree, so it is reused when HEAD
  // has not moved since the cached one was taken. That is what makes the disk
  // cache worth having across restarts: the 30 s TTL expires between two
  // launches, and recounting meant reading every tracked file of every project
  // again (measured: 7 333 files, 92 MB, ~1.8 s over 22 projects) for a figure
  // that cannot have changed. Only taken when there is a cached count *and* a
  // sha to compare, so a first load still starts counting immediately rather
  // than waiting on git.
  const cachedStats = data.stats;
  const cachedStatsSha = data.statsSha;
  load.stats = (cachedStats && cachedStatsSha)
    ? load.git.then(() => (headSha(data.gitInfo) === cachedStatsSha ? data : countLines()))
    : countLines();
  const github = load.git.then(async () => {
    Object.assign(data, await loadRemoteDashboardData(data.gitInfo));
  });
  load.complete = Promise.all([load.git, load.stats, github]).then(() => {
    // Stamped here, not in countLines(): the count runs concurrently with the
    // git read, so inside countLines() `data.gitInfo` is still the previous
    // load's, and stamping there would file a fresh count under a stale commit.
    // Dating it from the git read of this same load is as accurate as the pair.
    data.statsSha = headSha(data.gitInfo);
    if (isCurrent()) setCacheData(project.id, data);
    return data;
  }).finally(() => {
    if (isCurrent()) {
      _dashboardLoads.delete(project.id);
      setCacheLoading(project.id, false);
    }
  });
  return load;
}

/**
 * Execute git pull for a project
 * @param {string} projectId
 * @param {Function} onComplete - Callback when complete
 * @returns {Promise<Object>}
 */
async function gitPull(projectId, onComplete) {
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (!project) return { success: false, error: 'Project not found' };

  setGitPulling(projectId, true);

  try {
    const result = await api.git.pull({ projectPath: project.path });
    setGitPulling(projectId, false, result);
    // If there are merge conflicts, set the merge in progress state
    if (result.hasConflicts) {
      setMergeInProgress(projectId, true, result.conflicts);
    }
    if (onComplete) onComplete(result);
    return result;
  } catch (e) {
    const result = { success: false, error: e.message };
    setGitPulling(projectId, false, result);
    if (onComplete) onComplete(result);
    return result;
  }
}

/**
 * Execute git push for a project
 * @param {string} projectId
 * @param {Function} onComplete - Callback when complete
 * @returns {Promise<Object>}
 */
async function gitPush(projectId, onComplete) {
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (!project) return { success: false, error: 'Project not found' };

  setGitPushing(projectId, true);

  try {
    const result = await api.git.push({ projectPath: project.path });
    setGitPushing(projectId, false, result);
    if (onComplete) onComplete(result);
    return result;
  } catch (e) {
    const result = { success: false, error: e.message };
    setGitPushing(projectId, false, result);
    if (onComplete) onComplete(result);
    return result;
  }
}

/**
 * Check quick git status
 * @param {string} projectPath
 * @returns {Promise<Object>}
 */
async function getGitStatusQuick(projectPath) {
  try {
    return await api.git.statusQuick({ projectPath });
  } catch (e) {
    return { isGitRepo: false };
  }
}

/**
 * Abort merge for a project
 * @param {string} projectId
 * @param {Function} onComplete - Callback when complete
 * @returns {Promise<Object>}
 */
async function gitMergeAbort(projectId, onComplete) {
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (!project) return { success: false, error: 'Project not found' };

  try {
    const result = await api.git.mergeAbort({ projectPath: project.path });
    if (result.success) {
      setMergeInProgress(projectId, false, []);
    }
    if (onComplete) onComplete(result);
    return result;
  } catch (e) {
    const result = { success: false, error: e.message };
    if (onComplete) onComplete(result);
    return result;
  }
}

/**
 * Check if merge is in progress
 * @param {string} projectPath
 * @returns {Promise<boolean>}
 */
async function isMergeInProgress(projectPath) {
  try {
    return await api.git.mergeInProgress({ projectPath });
  } catch (e) {
    return false;
  }
}

/**
 * Get merge conflicts
 * @param {string} projectPath
 * @returns {Promise<Array>}
 */
async function getMergeConflicts(projectPath) {
  try {
    return await api.git.mergeConflicts({ projectPath });
  } catch (e) {
    return [];
  }
}

/**
 * Format number with thousands separator
 * @param {number} n
 * @returns {string}
 */
function formatNumber(n) {
  return n?.toLocaleString('fr-FR') || '0';
}

/**
 * Build sync badges HTML
 * @param {Object} aheadBehind
 * @returns {string}
 */
function buildSyncBadges(aheadBehind) {
  if (!aheadBehind) return '';

  let badges = '';

  if (!aheadBehind.hasRemote) {
    badges += `<span class="sync-badge no-remote"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg> ${t('git.noRemote')}</span>`;
    return badges;
  }

  if (aheadBehind.notTracking) {
    badges += `<span class="sync-badge not-tracking"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg> ${t('git.notTracking')}</span>`;
    return badges;
  }

  if (aheadBehind.behind > 0) {
    badges += `<span class="sync-badge pull"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8z"/></svg> ${aheadBehind.behind} ${t('git.toPull')}</span>`;
  }
  if (aheadBehind.ahead > 0) {
    badges += `<span class="sync-badge push"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 4v2h14V4H5zm0 10h4v6h6v-6h4l-7-7-7 7z"/></svg> ${aheadBehind.ahead} ${t('git.toPush')}</span>`;
  }
  if (aheadBehind.ahead === 0 && aheadBehind.behind === 0) {
    badges += `<span class="sync-badge synced"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg> ${t('git.synced')}</span>`;
  }

  return badges;
}

/**
 * Build file list HTML for a category
 * @param {Array} fileList
 * @param {string} title
 * @param {string} badgeClass
 * @returns {string}
 */
function buildFileListHtml(fileList, title, badgeClass) {
  if (!fileList || fileList.length === 0) return '';

  const filesHtml = fileList.slice(0, 10).map(f => `
    <div class="file-item ${f.type}">
      <span class="file-status-icon ${f.type}"></span>
      <span class="file-name">${escapeHtml(f.file)}</span>
    </div>
  `).join('');

  const moreHtml = fileList.length > 10
    ? `<div class="file-item more">${t('git.andMore', { count: fileList.length - 10 })}</div>`
    : '';

  return `
    <div class="file-group">
      <div class="file-group-title"><span class="file-badge ${badgeClass}">${fileList.length}</span> ${title}</div>
      <div class="file-list">${filesHtml}${moreHtml}</div>
    </div>
  `;
}

/**
 * Build commits list HTML
 * @param {Array} commits
 * @returns {string}
 */
function buildCommitsHtml(commits) {
  if (!commits || commits.length === 0) return '';

  return `
    <div class="dashboard-section">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 8c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm8.94 3c-.46-4.17-3.77-7.48-7.94-7.94V1h-2v2.06C6.83 3.52 3.52 6.83 3.06 11H1v2h2.06c.46 4.17 3.77 7.48 7.94 7.94V23h2v-2.06c4.17-.46 7.48-3.77 7.94-7.94H23v-2h-2.06zM12 19c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z"/></svg> ${t('git.recentCommits')}</h3>
      <div class="commits-list">
        ${commits.map(c => `
          <div class="commit-item">
            <span class="commit-hash">${c.hash}</span>
            <span class="commit-message">${escapeHtml(c.message || '')}</span>
            <span class="commit-meta">${escapeHtml(c.author || '')} - ${c.date || ''}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/**
 * Build changed files section HTML
 * @param {Object} files
 * @returns {string}
 */
function buildChangedFilesHtml(files) {
  const stagedCount = files?.staged?.length || 0;
  const unstagedCount = files?.unstaged?.length || 0;
  const untrackedCount = files?.untracked?.length || 0;
  const totalChanges = stagedCount + unstagedCount + untrackedCount;

  if (totalChanges === 0) return '';

  return `
    <div class="dashboard-section">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zM6 20V4h7v5h5v11H6z"/></svg> ${t('git.changedFiles')} <span class="section-count">${totalChanges}</span></h3>
      <div class="changed-files">
        ${buildFileListHtml(files.staged, t('git.staged'), 'staged')}
        ${buildFileListHtml(files.unstaged, t('git.unstaged'), 'unstaged')}
        ${buildFileListHtml(files.untracked, t('git.untracked'), 'untracked')}
      </div>
    </div>
  `;
}
/**
 * A project dashboard's views: what is going on now (the Cockpit), the
 * project itself, its Kanban board and its timeline.
 */
const VIEW_TABS = [
  { view: 'cockpit', icon: 'cockpit', labelKey: 'dashboard.views.cockpit' },
  { view: 'overview', icon: 'projects', labelKey: 'dashboard.views.project' },
  { view: 'kanban', icon: 'board', labelKey: 'kanban.tab' },
  { view: 'timeline', icon: 'timeline', labelKey: 'timeline.tab' },
];

/**
 * The all-projects dashboard's views: what is going on now (the Cockpit) and
 * the projects themselves. Kanban and Timeline are a project's.
 */
const OVERVIEW_VIEW_TABS = [
  { view: 'cockpit', icon: 'cockpit', labelKey: 'dashboard.views.cockpit' },
  { view: 'projects', icon: 'projects', labelKey: 'dashboard.views.projects' },
];
/** The all-projects dashboard's key wherever a project's id keys a view. */
const OVERVIEW_KEY = '*';

/** Glyphs for the views, drawn beside their label in the switch. */
const VIEW_ICONS = {
  // A gauge: the Cockpit is where what is going on now is read.
  cockpit: '<path d="M12 4a9 9 0 00-9 9c0 1.9.6 3.7 1.6 5.2l1.6-1.2A7 7 0 1119 13a7 7 0 01-1.2 4l1.6 1.2A9 9 0 0012 4zm4.2 4.4l-5.2 4.1a1.6 1.6 0 102.3 2.2z"/>',
  board: '<path d="M4 4h5v16H4zm6.5 0h5v10h-5zM17 4h3v13h-3z"/>',
  timeline: '<path d="M4 5h2v14H4zm4.5 2H20v3H8.5zm0 7H16v3H8.5z"/>',
};

/** The view a dashboard opens on when none was picked there: the Cockpit. */
const _defaultViews = { project: 'cockpit', overview: 'cockpit' };

/**
 * The view a dashboard shows: the one last picked there, kept across
 * restarts in settings (`dashboardViews`, keyed by project id, `*` for the
 * all-projects one), else the Cockpit.
 */
function viewOf(key, tabs = key === OVERVIEW_KEY ? OVERVIEW_VIEW_TABS : VIEW_TABS) {
  let view = _dashViews.get(key);
  if (!view) {
    try { view = require('../state/settings.state').getSetting('dashboardViews')?.[key]; } catch (e) { /* default below */ }
  }
  if (tabs.some(tab => tab.view === view)) return view;
  return _defaultViews[key === OVERVIEW_KEY ? 'overview' : 'project'];
}

function setView(key, view) {
  _dashViews.set(key, view);
  try {
    const settings = require('../state/settings.state');
    settings.setSetting('dashboardViews', { ...(settings.getSetting('dashboardViews') || {}), [key]: view });
  } catch (e) { /* kept for the session only */ }
}

/**
 * Open the Cockpit next time the dashboard is shown, wherever it opens: the
 * Dashboard tab's badge counts what waits on the user, which is the Cockpit's.
 */
function focusCockpit() {
  setView(OVERVIEW_KEY, 'cockpit');
  const state = projectsState.get();
  const project = state.projects?.[state.selectedProjectFilter];
  if (project?.id) setView(project.id, 'cockpit');
}

function buildViewTabsHtml(projectId, tabsList = projectId === OVERVIEW_KEY ? OVERVIEW_VIEW_TABS : VIEW_TABS) {
  const view = viewOf(projectId, tabsList);
  const tabs = tabsList.map(tab => {
    const glyph = VIEW_ICONS[tab.icon]
      ? `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${VIEW_ICONS[tab.icon]}</svg>`
      : Brief.icon(tab.icon);
    return `
      <button class="dashboard-view-tab${view === tab.view ? ' active' : ''}" data-view="${tab.view}"
              role="tab" aria-selected="${view === tab.view}">
        ${glyph}<span>${escapeHtml(t(tab.labelKey))}</span>
      </button>`;
  }).join('');
  return `<div class="dashboard-view-tabs dash-view-switch" role="tablist">${tabs}</div>`;
}

// ── Timeline view ────────────────────────────────────────────────────────────
//
// The dashboard already answers "what is the state of this project". The
// timeline answers the other half — "what happened to it" — by merging the six
// per-project record sets the app keeps in separate screens. All of the
// collection and normalisation lives in ProjectTimeline; this only draws.

/** One inline SVG per source, sized to sit in the 22px gutter dot. */
const TIMELINE_ICONS = {
  commit: '<circle cx="12" cy="12" r="4"/><path d="M2 12h6M16 12h6" stroke="currentColor" stroke-width="2" fill="none"/>',
  session: '<path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>',
  time: '<path d="M12 2a10 10 0 100 20 10 10 0 000-20zm1 11h-5v-2h3V6h2z"/>',
  workflow: '<path d="M4 4h6v6H4zM14 14h6v6h-6zM7 10v4h7" stroke="currentColor" stroke-width="2" fill="none"/>',
  parallel: '<path d="M4 5h6v4H4zM4 15h6v4H4zM14 10h6v4h-6z"/>',
  artifact: '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6" fill="none" stroke="currentColor" stroke-width="2"/>',
};

/**
 * Build the timeline toolbar: period, per-source filter chips, copy button.
 * @param {string} projectId
 * @param {Object} counts - output of Timeline.countByKind, over the whole window
 * @param {number} days
 * @param {Set<string>|null} activeKinds - null means "all"
 */
function buildTimelineToolbarHtml(projectId, counts, days, activeKinds) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  const ranges = TIMELINE_RANGES.map(d => `
    <button class="timeline-range${d === days ? ' active' : ''}" data-days="${d}">${t('timeline.days', { count: d })}</button>
  `).join('');

  // A source with nothing in the window is shown disabled rather than hidden,
  // so the set of chips stays stable while the user changes the period.
  const chips = Timeline.KINDS.map(kind => {
    const n = counts[kind] || 0;
    const on = !activeKinds || activeKinds.has(kind);
    return `
      <button class="timeline-chip timeline-chip-${kind}${on ? ' active' : ''}${n ? '' : ' empty'}"
              data-kind="${kind}"${n ? '' : ' disabled'}>
        <svg viewBox="0 0 24 24" fill="currentColor">${TIMELINE_ICONS[kind]}</svg>
        <span>${escapeHtml(Timeline.kindLabel(kind))}</span>
        <b>${n}</b>
      </button>`;
  }).join('');

  return `
    <div class="timeline-toolbar">
      <div class="timeline-ranges" role="group" aria-label="${escapeHtml(t('timeline.period'))}">${ranges}</div>
      <div class="timeline-chips">
        <button class="timeline-chip timeline-chip-all${activeKinds ? '' : ' active'}" data-kind="">
          <span>${escapeHtml(t('timeline.filterAll'))}</span><b>${total}</b>
        </button>
        ${chips}
      </div>
      <button class="btn-icon-small timeline-copy" title="${escapeHtml(t('timeline.copyMarkdown'))}" ${total ? '' : 'disabled'}>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
      </button>
    </div>`;
}

/**
 * Build the grouped event list.
 * @param {Array} groups - output of Timeline.groupByDay
 * @param {string[]} failed - sources that could not be read
 * @param {number} now - injected so the day headings agree with the grouping
 */
function buildTimelineListHtml(groups, failed, now, unavailable = []) {
  const failedNote = failed.length ? `
    <div class="timeline-warning">
      ${escapeHtml(t('timeline.sourcesFailed', { sources: failed.map(Timeline.kindLabel).join(', ') }))}
    </div>` : '';
  // A remote project's sessions while its host is away: where they are,
  // rather than a timeline that silently has none.
  const hostNotes = (unavailable || []).map(u => `
    <div class="timeline-warning">
      ${escapeHtml(t('ssh.terminal.historyOnHost', { host: u.host || t('ssh.unknownHost') }))}
    </div>`).join('');
  const warning = failedNote + hostNotes;

  if (!groups.length) {
    return `${warning}
      <div class="timeline-empty">
        <p>${escapeHtml(t('timeline.empty'))}</p>
        <span>${escapeHtml(t('timeline.emptyHint'))}</span>
      </div>`;
  }

  const days = groups.map(group => `
    <section class="timeline-day">
      <header class="timeline-day-head">
        <h4>${escapeHtml(Timeline.dayLabel(group.ts, now))}</h4>
        <span>${escapeHtml(t('timeline.eventCount', { count: group.events.length }))}</span>
      </header>
      <ol class="timeline-events">
        ${group.events.map(e => `
          <li class="timeline-event kind-${e.kind}${e.tone ? ` tone-${e.tone}` : ''}">
            <time class="timeline-event-time">${escapeHtml(Timeline.clockTime(e.ts))}</time>
            <span class="timeline-event-dot" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="currentColor">${TIMELINE_ICONS[e.kind] || ''}</svg>
            </span>
            <div class="timeline-event-body">
              <span class="timeline-event-title">${escapeHtml(e.title)}</span>
              ${e.subtitle ? `<span class="timeline-event-sub">${escapeHtml(e.subtitle)}</span>` : ''}
            </div>
            <span class="timeline-event-kind">${escapeHtml(Timeline.kindLabel(e.kind))}</span>
          </li>`).join('')}
      </ol>
    </section>`).join('');

  return `${warning}<div class="timeline-list">${days}</div>`;
}

/**
 * Build git status section HTML
 * @param {Object} gitInfo
 * @returns {string}
 */
function buildGitStatusHtml(gitInfo) {
  if (!gitInfo.isGitRepo && gitInfo.nestedRepos?.length) return buildNestedReposHtml(gitInfo.nestedRepos);
  if (!gitInfo.isGitRepo) {
    return `
      <div class="dashboard-no-git">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>
        <p>${t('git.notGitRepo')}</p>
      </div>
    `;
  }

  const { aheadBehind, files, branches, stashes, latestTag, recentCommits, branch } = gitInfo;

  // Stashes HTML
  let stashesHtml = '';
  if (stashes && stashes.length > 0) {
    stashesHtml = `
      <div class="dashboard-mini-section">
        <span class="mini-label"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 21h14v-2H5v2zm0-4h14v-2H5v2zm0-4h14v-2H5v2zm0-4h14V7H5v2zm0-6v2h14V3H5z"/></svg> ${stashes.length} ${t('git.stashes')}</span>
      </div>
    `;
  }

  // Tag HTML
  let tagHtml = '';
  if (latestTag) {
    tagHtml = `
      <div class="dashboard-mini-section">
        <span class="mini-label"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg> ${latestTag.name}</span>
        ${latestTag.commitsBehind > 0 ? `<span class="tag-behind">${t('dashboard.tagCommitsBehind', { count: latestTag.commitsBehind })}</span>` : ''}
      </div>
    `;
  }

  return `
    <div class="dashboard-git-header">
      <div class="git-branch">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 2a3 3 0 0 0-3 3c0 1.28.81 2.38 1.94 2.81A4 4 0 0 0 9 12H6a3 3 0 0 0 0 6 3 3 0 0 0 2.94-2.41A4 4 0 0 0 13 12v-1.17A3 3 0 0 0 15 8a3 3 0 0 0-3-3 3 3 0 0 0-2.24 1.01A4 4 0 0 0 6 2z"/></svg>
        <span class="branch-name">${branch}</span>
        <span class="branch-count">${(branches?.local?.length || 0) + (branches?.remote?.length || 0) || 1} ${t('git.branches')}</span>
      </div>
      <div class="git-sync-status">${buildSyncBadges(aheadBehind)}</div>
    </div>
    ${tagHtml}
    ${stashesHtml}
    ${buildChangedFilesHtml(files)}
    ${buildCommitsHtml(recentCommits)}
  `;
}

/**
 * The repositories in the sub-folders of a folder project, one row each with
 * its branch, drift and pending changes. A row opens the Git tab on it.
 * @param {Array} repos
 * @returns {string}
 */
function buildNestedReposHtml(repos) {
  const rows = repos.map((repo) => {
    const sync = [repo.ahead ? `↑${repo.ahead}` : '', repo.behind ? `↓${repo.behind}` : ''].filter(Boolean).join(' ');
    return `
      <button type="button" class="dash-nested-repo" data-nested-repo="${escapeHtml(repo.path)}" title="${escapeHtml(t('dashboard.nestedRepos.open', { name: repo.name }))}">
        <span class="dash-nested-repo-name">${escapeHtml(repo.name)}</span>
        <span class="dash-nested-repo-branch">${BRANCH_ICON}${escapeHtml(repo.branch || '-')}</span>
        ${sync ? `<span class="dash-nested-repo-sync">${escapeHtml(sync)}</span>` : ''}
        ${repo.changes
          ? `<span class="dash-nested-repo-changes">${escapeHtml(t('dashboard.filesChanged', { count: repo.changes }))}</span>`
          : `<span class="dash-nested-repo-clean">${escapeHtml(t('dashboard.nestedRepos.clean'))}</span>`}
      </button>`;
  }).join('');
  return `
    <div class="dashboard-git-header dash-nested-repos-header">
      <div class="git-branch">
        ${BRANCH_ICON}
        <span class="branch-name">${escapeHtml(t('dashboard.nestedRepos.title', { count: repos.length }))}</span>
      </div>
    </div>
    <div class="dash-nested-repos">${rows}</div>
  `;
}

/**
 * Build session recaps section HTML (last 5 sessions for a project).
 * @param {string} projectId
 * @returns {string}
 */
async function buildSessionRecapsHtml(projectId) {
  try {
    const { getRecaps } = require('./SessionRecapService');
    const recaps = await getRecaps(projectId);
    if (!recaps || recaps.length === 0) return '';

    const itemsHtml = recaps.map(recap => {
      const ageMs = Date.now() - (recap.timestamp || 0);
      const ageMins = Math.floor(ageMs / 60000);
      const ageHours = Math.floor(ageMins / 60);
      const ageDays = Math.floor(ageHours / 24);

      let timeLabel;
      if (ageMins < 1) timeLabel = t('dashboard.sessionRecaps.ago.justNow');
      else if (ageMins < 60) timeLabel = t('dashboard.sessionRecaps.ago.minutes', { n: ageMins });
      else if (ageDays === 1) timeLabel = t('dashboard.sessionRecaps.ago.yesterday');
      else if (ageDays > 1) timeLabel = t('dashboard.sessionRecaps.ago.days', { n: ageDays });
      else timeLabel = t('dashboard.sessionRecaps.ago.hours', { n: ageHours });

      const duration = formatDuration(recap.durationMs || 0);

      let summaryHtml;
      if (recap.isRich && recap.summary && recap.summary.includes('•')) {
        const bullets = recap.summary.split('\n')
          .filter(line => line.trim())
          .map(line => `<li>${escapeHtml(line.replace(/^•\s*/, ''))}</li>`)
          .join('');
        summaryHtml = `<ul class="session-recap-bullets">${bullets}</ul>`;
      } else {
        summaryHtml = `<p class="session-recap-text">${escapeHtml(recap.summary || '')}</p>`;
      }

      return `
        <div class="session-recap-item">
          <div class="session-recap-meta">
            <span class="session-recap-time">${escapeHtml(timeLabel)}</span>
            <span class="session-recap-sep">·</span>
            <span class="session-recap-duration">${escapeHtml(duration)}</span>
          </div>
          ${summaryHtml}
        </div>`;
    }).join('');

    return `
      <div class="dashboard-section session-recaps-section">
        <h3>
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>
          ${t('dashboard.sessionRecaps.title')}
        </h3>
        <div class="session-recaps-list">
          ${itemsHtml}
        </div>
      </div>`;
  } catch (e) {
    console.warn('[Dashboard] buildSessionRecapsHtml error:', e.message);
    return '';
  }
}

/**
 * Build code stats section HTML
 * @param {Object} stats
 * @param {Object} gitInfo
 * @returns {string}
 */
function buildStatsHtml(stats, gitInfo) {
  if (!stats) return '';

  const topExtensions = Object.entries(stats.byExtension || {})
    .sort((a, b) => (b[1]?.lines || 0) - (a[1]?.lines || 0))
    .slice(0, 5);

  let extensionsHtml = '';
  if (topExtensions.length > 0) {
    const maxLines = topExtensions[0]?.[1]?.lines || 1;
    extensionsHtml = `
      <div class="extensions-breakdown">
        ${topExtensions.map(([ext, data]) => `
          <div class="ext-row">
            <span class="ext-name">${ext}</span>
            <div class="ext-bar-container">
              <div class="ext-bar" data-bar-width="${((data?.lines || 0) / maxLines * 100).toFixed(1)}%" style="width: 0"></div>
            </div>
            <span class="ext-stats">${t('dashboard.extFiles', { count: formatNumber(data?.files || 0), lines: formatNumber(data?.lines || 0) })}</span>
          </div>
        `).join('')}
      </div>
    `;
  }

  return `
    <div class="dashboard-section">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM9 17H7v-7h2v7zm4 0h-2V7h2v10zm4 0h-2v-4h2v4z"/></svg> ${t('dashboard.codeStats')}</h3>
      <div class="code-stats-grid">
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${stats.lines || 0}">0</div>
          <div class="code-stat-label">${t('dashboard.linesOfCode')}</div>
        </div>
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${stats.files || 0}">0</div>
          <div class="code-stat-label">${t('dashboard.sourceFiles')}</div>
        </div>
        ${gitInfo.isGitRepo ? `
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${gitInfo.totalCommits || 0}">0</div>
          <div class="code-stat-label">${t('dashboard.totalCommits')}</div>
        </div>
        ` : ''}
      </div>
      ${extensionsHtml}
    </div>
  `;
}

/**
 * Build Claude Activity section HTML (hooks-only data)
 * Shows tool usage stats and session count when hooks are enabled.
 * @returns {string}
 */
function buildClaudeActivityHtml() {
  let stats;
  try {
    const { getActiveProvider, getDashboardStats } = require('../events');
    if (getActiveProvider() !== 'hooks') return '';
    stats = getDashboardStats();
  } catch (e) { return ''; }

  if (!stats || stats.hookSessionCount === 0) return '';

  const entries = Object.entries(stats.toolStats)
    .sort((a, b) => b[1].count - a[1].count);

  if (entries.length === 0) return '';

  const totalCalls = entries.reduce((sum, [, v]) => sum + v.count, 0);
  const totalErrors = entries.reduce((sum, [, v]) => sum + v.errors, 0);
  const maxCount = entries[0]?.[1]?.count || 1;

  const barsHtml = entries.slice(0, 8).map(([name, data]) => `
    <div class="ext-row">
      <span class="ext-name">${escapeHtml(name)}</span>
      <div class="ext-bar-container">
        <div class="ext-bar" data-bar-width="${(data.count / maxCount * 100).toFixed(1)}%" style="width: 0"></div>
      </div>
      <span class="ext-stats">${formatNumber(data.count)}${data.errors > 0 ? ` <span style="color:var(--color-error,#ef4444)">(${data.errors} err)</span>` : ''}</span>
    </div>
  `).join('');

  return `
    <div class="dashboard-section">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 10.12h-6.78l2.74-2.82c-2.73-2.7-7.15-2.8-9.88-.1a6.887 6.887 0 0 0 0 9.79c2.73 2.7 7.15 2.7 9.88 0 1.36-1.35 2.04-2.96 2.04-4.9h2c0 2.35-.93 4.72-2.79 6.54-3.72 3.64-9.75 3.64-13.47 0-3.72-3.64-3.72-9.53 0-13.17 3.72-3.64 9.74-3.65 13.47-.01L21 2v8.12z"/></svg> ${t('dashboard.claudeActivity') || 'Claude Activity'}</h3>
      <div class="code-stats-grid">
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${stats.hookSessionCount}">0</div>
          <div class="code-stat-label">${t('dashboard.sessions') || 'Sessions'}</div>
        </div>
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${totalCalls}">0</div>
          <div class="code-stat-label">${t('dashboard.toolCalls') || 'Tool calls'}</div>
        </div>
        ${totalErrors > 0 ? `
        <div class="code-stat">
          <div class="code-stat-value" data-count-to="${totalErrors}">0</div>
          <div class="code-stat-label">${t('dashboard.toolErrors') || 'Errors'}</div>
        </div>
        ` : ''}
      </div>
      <div class="extensions-breakdown">
        ${barsHtml}
      </div>
    </div>
  `;
}

// ========== PROJECT INSIGHTS ==========

const EXT_COLORS = {
  '.ts': '#3178C6', '.tsx': '#3178C6', '.js': '#f1e05a', '.jsx': '#f1e05a',
  '.py': '#3776AB', '.css': '#563d7c', '.scss': '#c6538c', '.html': '#e34c26',
  '.vue': '#42B883', '.svelte': '#FF3E00', '.go': '#00ADD8', '.rs': '#DEA584',
  '.java': '#ED8B00', '.lua': '#000080', '.json': '#6d6d6d', '.md': '#083fa1',
  '.rb': '#CC342D', '.php': '#777BB4', '.c': '#555555', '.cpp': '#00599C',
  '.h': '#555555', '.swift': '#F05138', '.kt': '#A97BFF', '.sql': '#e38c00'
};

/**
 * Build 30-day commit heatmap
 * @param {Array} commits - Commit history array with isoDate field
 * @returns {string}
 */
function buildInsightsHeatmapHtml(commits) {
  if (!commits || commits.length === 0) return '';

  const now = new Date();
  const dayMs = 86400000;
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  // Build map of day offset → count (0 = today, 29 = 30 days ago)
  const dayCounts = new Array(30).fill(0);
  for (const c of commits) {
    const d = new Date(c.isoDate || c.date);
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const daysAgo = Math.floor((todayStart - dayStart) / dayMs);
    if (daysAgo >= 0 && daysAgo < 30) dayCounts[29 - daysAgo]++;
  }

  const max = Math.max(...dayCounts, 1);

  const barsHtml = dayCounts.map((count, i) => {
    const px = count > 0 ? Math.max(3, Math.round((count / max) * 56)) : 0;
    const daysAgo = 29 - i;
    const d = new Date(todayStart - daysAgo * dayMs);
    const label = `${d.getDate()}/${d.getMonth() + 1}: ${t('dashboard.insights.commitsOnDay', { count })}`;
    return `<div class="heatmap-bar${count === 0 ? ' empty' : ''}" data-bar-height="${px}px" title="${label}" style="height: 0"></div>`;
  }).join('');

  return `
    <div class="insights-heatmap">
      <div class="insights-sub-label">${t('dashboard.insights.commitActivity')}</div>
      <div class="heatmap-bars">${barsHtml}</div>
      <div class="heatmap-labels"><span>30d</span><span>${t('dashboard.insights.today')}</span></div>
    </div>
  `;
}

/**
 * Build time vs commits correlation cards
 * @param {string} projectId
 * @param {Array} commits
 * @returns {string}
 */
function buildInsightsTimeVsCommitsHtml(projectId, commits) {
  if (!commits) return '';

  const now = new Date();
  const dayMs = 86400000;

  // Week boundaries (Monday to Sunday)
  const dayOfWeek = now.getDay() || 7; // 1=Mon..7=Sun
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek + 1).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  // Count commits
  let weekCommits = 0, monthCommits = 0;
  for (const c of commits) {
    const ts = new Date(c.isoDate || c.date).getTime();
    if (ts >= weekStart) weekCommits++;
    if (ts >= monthStart) monthCommits++;
  }

  // Time from sessions
  const sessions = getProjectSessions(projectId) || [];
  let weekTime = 0, monthTime = 0;
  for (const s of sessions) {
    const st = new Date(s.startTime).getTime();
    const dur = s.duration || 0;
    if (st >= weekStart) weekTime += dur;
    if (st >= monthStart) monthTime += dur;
  }

  const clockSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67V7z"/></svg>';
  const commitSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 12c0-2.76-2.24-5-5-5s-5 2.24-5 5 2.24 5 5 5 5-2.24 5-5zm-5 3c-1.65 0-3-1.35-3-3s1.35-3 3-3 3 1.35 3 3-1.35 3-3 3zM2 13h4v-2H2v2zm16 0h4v-2h-4v2z"/></svg>';

  return `
    <div class="insights-time-commits">
      <div class="insights-period-card">
        <div class="insights-period-label">${t('dashboard.insights.thisWeek')}</div>
        <div class="insights-period-row">
          <span class="insights-metric">${clockSvg} <strong>${formatDuration(weekTime)}</strong></span>
          <span class="insights-metric">${commitSvg} <strong>${weekCommits}</strong></span>
        </div>
      </div>
      <div class="insights-period-card">
        <div class="insights-period-label">${t('dashboard.insights.thisMonth')}</div>
        <div class="insights-period-row">
          <span class="insights-metric">${clockSvg} <strong>${formatDuration(monthTime)}</strong></span>
          <span class="insights-metric">${commitSvg} <strong>${monthCommits}</strong></span>
        </div>
      </div>
    </div>
  `;
}

/**
 * Build hour distribution chart (24h)
 * @param {Array} commits
 * @returns {string}
 */
function buildInsightsHourDistributionHtml(commits) {
  if (!commits || commits.length === 0) return '';

  const hourCounts = new Array(24).fill(0);
  for (const c of commits) {
    const h = new Date(c.isoDate || c.date).getHours();
    hourCounts[h]++;
  }

  const max = Math.max(...hourCounts, 1);

  const barsHtml = hourCounts.map((count, h) => {
    const px = count > 0 ? Math.max(3, Math.round((count / max) * 46)) : 0;
    const title = t('dashboard.insights.commitsAtHour', { hour: h, count });
    return `
      <div class="hour-bar-col" title="${title}">
        <div class="hour-bar${count === 0 ? ' empty' : ''}" data-bar-height="${px}px" style="height: 0"></div>
        <span class="hour-label">${h}</span>
      </div>
    `;
  }).join('');

  return `
    <div class="insights-hour-dist">
      <div class="insights-sub-label">${t('dashboard.insights.hourDistribution')}</div>
      <div class="hour-bars">${barsHtml}</div>
    </div>
  `;
}

/**
 * Build stacked language bar
 * @param {Object} stats - { byExtension }
 * @returns {string}
 */
function buildInsightsLanguagesHtml(stats) {
  if (!stats || !stats.byExtension || Object.keys(stats.byExtension).length === 0) return '';

  const sorted = Object.entries(stats.byExtension)
    .sort((a, b) => b[1].lines - a[1].lines)
    .slice(0, 6);

  const totalLines = sorted.reduce((sum, [, v]) => sum + v.lines, 0);
  if (totalLines === 0) return '';

  const segmentsHtml = sorted.map(([ext, data]) => {
    const pct = (data.lines / totalLines * 100).toFixed(1);
    const color = EXT_COLORS[ext] || 'var(--accent)';
    return `<div class="lang-segment" data-bar-width="${pct}%" style="width: 0; background: ${color}" title="${ext} ${pct}%"></div>`;
  }).join('');

  const legendHtml = sorted.map(([ext, data]) => {
    const pct = (data.lines / totalLines * 100).toFixed(0);
    const color = EXT_COLORS[ext] || 'var(--accent)';
    return `<span class="lang-legend-item"><span class="lang-dot" style="background: ${color}"></span>${ext} ${pct}%</span>`;
  }).join('');

  return `
    <div class="insights-languages">
      <div class="insights-sub-label">${t('dashboard.insights.topLanguages')}</div>
      <div class="lang-stacked-bar">${segmentsHtml}</div>
      <div class="lang-legend">${legendHtml}</div>
    </div>
  `;
}

/**
 * Build project health badges
 * @param {Object} gitInfo
 * @param {Object} workflowRuns
 * @param {Array} commits
 * @returns {string}
 */
function buildInsightsHealthHtml(gitInfo, workflowRuns, commits) {
  const badges = [];

  // CI status
  const hasCi = workflowRuns?.runs?.length > 0;
  badges.push(`<span class="health-badge ${hasCi ? 'good' : 'neutral'}">
    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM10 17l-3.5-3.5 1.41-1.41L10 14.17l5.59-5.59L17 10l-7 7z"/></svg>
    ${hasCi ? t('dashboard.insights.hasCi') : t('dashboard.insights.noCi')}
  </span>`);

  // Remote
  const hasRemote = !!gitInfo.remoteUrl;
  badges.push(`<span class="health-badge ${hasRemote ? 'good' : 'neutral'}">
    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>
    ${hasRemote ? t('dashboard.insights.hasRemote') : t('dashboard.insights.noRemote')}
  </span>`);

  // Days since last commit
  if (commits && commits.length > 0) {
    const lastCommitDate = new Date(commits[0].isoDate || commits[0].date);
    const daysAgo = Math.floor((Date.now() - lastCommitDate.getTime()) / 86400000);
    if (daysAgo === 0) {
      badges.push(`<span class="health-badge good">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>
        ${t('dashboard.insights.lastCommitToday')}
      </span>`);
    } else {
      const cls = daysAgo <= 3 ? 'info' : daysAgo <= 7 ? 'warn' : 'danger';
      badges.push(`<span class="health-badge ${cls}">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67V7z"/></svg>
        ${t('dashboard.insights.lastCommitDays', { count: daysAgo })}
      </span>`);
    }
  }

  // Ahead/Behind
  if (gitInfo.aheadBehind) {
    const { ahead, behind } = gitInfo.aheadBehind;
    if (ahead > 0) {
      badges.push(`<span class="health-badge info">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z"/></svg>
        ${t('dashboard.insights.ahead', { count: ahead })}
      </span>`);
    }
    if (behind > 0) {
      badges.push(`<span class="health-badge warn">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8 8-8z"/></svg>
        ${t('dashboard.insights.behind', { count: behind })}
      </span>`);
    }
    if (ahead === 0 && behind === 0 && gitInfo.remoteUrl) {
      badges.push(`<span class="health-badge good">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z"/></svg>
        ${t('dashboard.insights.synced')}
      </span>`);
    }
  }

  if (badges.length === 0) return '';

  return `
    <div class="insights-health">
      ${badges.join('')}
    </div>
  `;
}

/**
 * Build GitHub-style contribution graph (52 weeks x 7 days)
 * @param {Array} commits - Commit history array
 * @returns {string}
 */
function buildContributionGraphHtml(commits) {
  if (!commits || commits.length === 0) return '';

  const now = new Date();
  const dayMs = 86400000;

  // Start from Sunday of 51 weeks ago
  const todayDay = now.getDay(); // 0=Sun
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const gridStart = todayStart - ((51 * 7) + todayDay) * dayMs;

  // Count commits per day
  const dayCounts = new Map();
  for (const c of commits) {
    const d = new Date(c.isoDate || c.date);
    const dayKey = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    dayCounts.set(dayKey, (dayCounts.get(dayKey) || 0) + 1);
  }

  // Calculate quartile thresholds
  const values = [...dayCounts.values()].filter(v => v > 0).sort((a, b) => a - b);
  const max = values.length > 0 ? values[values.length - 1] : 0;
  const getLevel = (count) => {
    if (count === 0) return 0;
    if (max <= 4) return Math.min(count, 4);
    const q1 = values[Math.floor(values.length * 0.25)] || 1;
    const q2 = values[Math.floor(values.length * 0.5)] || 2;
    const q3 = values[Math.floor(values.length * 0.75)] || 3;
    if (count <= q1) return 1;
    if (count <= q2) return 2;
    if (count <= q3) return 3;
    return 4;
  };

  // Build cells (7 rows x 52 cols, column-first)
  const totalDays = 52 * 7;
  let cellsHtml = '';
  const monthLabels = [];
  let lastMonth = -1;

  for (let i = 0; i < totalDays; i++) {
    const ts = gridStart + i * dayMs;
    if (ts > todayStart) {
      cellsHtml += `<div class="contrib-cell"></div>`;
      continue;
    }
    const d = new Date(ts);
    const count = dayCounts.get(ts) || 0;
    const level = getLevel(count);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const tooltip = count > 0 ? `${count} commit(s) — ${dateStr}` : `${t('kanban.noCards')} — ${dateStr}`;
    cellsHtml += `<div class="contrib-cell level-${level}" title="${tooltip}"></div>`;

    // Track month labels (on first Sunday of each month)
    if (d.getDay() === 0 && d.getMonth() !== lastMonth) {
      lastMonth = d.getMonth();
      const col = Math.floor(i / 7);
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      monthLabels.push(`<span style="grid-column:${col + 1}">${monthNames[d.getMonth()]}</span>`);
    }
  }

  const dayLabels = ['', 'Mon', '', 'Wed', '', 'Fri', ''];

  return `
    <div class="contrib-graph">
      <div class="insights-sub-label">${t('dashboard.insights.contributionGraph')}</div>
      <div class="contrib-month-labels">${monthLabels.join('')}</div>
      <div class="contrib-wrapper">
        <div class="contrib-day-labels">${dayLabels.map(d => `<span>${d}</span>`).join('')}</div>
        <div class="contrib-grid">${cellsHtml}</div>
      </div>
      <div class="contrib-legend">
        <span>${t('dashboard.insights.less')}</span>
        <div class="contrib-cell level-0"></div>
        <div class="contrib-cell level-1"></div>
        <div class="contrib-cell level-2"></div>
        <div class="contrib-cell level-3"></div>
        <div class="contrib-cell level-4"></div>
        <span>${t('dashboard.insights.more')}</span>
      </div>
    </div>
  `;
}

/**
 * Build complete Project Insights section
 * @param {Object} data - Dashboard data
 * @param {string} projectId
 * @returns {string}
 */
function buildProjectInsightsHtml(data, projectId) {
  const { gitInfo, stats, workflowRuns, commitHistory30d } = data;
  if (!gitInfo?.isGitRepo && (!stats?.files || stats.files === 0)) return '';

  const isGit = gitInfo?.isGitRepo;
  const content = [
    isGit ? buildContributionGraphHtml(commitHistory30d) : '',
    isGit ? buildInsightsHeatmapHtml(commitHistory30d) : '',
    isGit ? buildInsightsTimeVsCommitsHtml(projectId, commitHistory30d) : '',
    isGit ? buildInsightsHourDistributionHtml(commitHistory30d) : '',
    buildInsightsLanguagesHtml(stats),
    isGit ? buildInsightsHealthHtml(gitInfo, workflowRuns, commitHistory30d) : ''
  ].filter(Boolean).join('');

  if (!content) return '';

  return `
    <div class="dashboard-section insights-section" data-animate="4">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM9 17H7v-7h2v7zm4 0h-2V7h2v10zm4 0h-2v-4h2v4z"/></svg> ${t('dashboard.insights.title')}</h3>
      ${content}
    </div>
  `;
}

/**
 * Build contributors section HTML
 * @param {Array} contributors
 * @returns {string}
 */
function buildContributorsHtml(contributors) {
  if (!contributors || contributors.length === 0) return '';

  return `
    <div class="dashboard-section">
      <h3><svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg> ${t('dashboard.contributors')}</h3>
      <div class="contributors-list">
        ${contributors.map(c => `
          <div class="contributor-item">
            <span class="contributor-name">${escapeHtml(c.name)}</span>
            <span class="contributor-commits">${c.commits} ${t('git.commits')}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/**
 * Build GitHub Actions workflow runs section HTML
 * @param {Object} workflowRuns - { runs, authenticated, notGitHub, notFound }
 * @returns {string}
 */
function buildWorkflowRunsHtml(workflowRuns) {
  if (!workflowRuns || workflowRuns.notGitHub || workflowRuns.notFound) return '';
  if (!workflowRuns.authenticated) return '';
  if (!workflowRuns.runs || workflowRuns.runs.length === 0) return '';

  const getStatusIcon = (status, conclusion) => {
    if (status === 'in_progress' || status === 'queued') {
      return '<svg class="workflow-icon running" viewBox="0 0 24 24" fill="currentColor"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>';
    }
    if (conclusion === 'success') {
      return '<svg class="workflow-icon success" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
    }
    if (conclusion === 'failure') {
      return '<svg class="workflow-icon failure" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
    }
    if (conclusion === 'cancelled') {
      return '<svg class="workflow-icon cancelled" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z"/></svg>';
    }
    // skipped, neutral, etc.
    return '<svg class="workflow-icon skipped" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>';
  };

  const getStatusClass = (status, conclusion) => {
    if (status === 'in_progress' || status === 'queued') return 'running';
    if (conclusion === 'success') return 'success';
    if (conclusion === 'failure') return 'failure';
    if (conclusion === 'cancelled') return 'cancelled';
    return 'skipped';
  };

  const formatTime = (dateStr) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return t('time.justNow') || 'just now';
    if (diffMins < 60) return `${diffMins}m`;
    if (diffHours < 24) return `${diffHours}h`;
    return `${diffDays}d`;
  };

  return `
    <div class="dashboard-section workflow-runs-section">
      <h3>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM10 17l-3.5-3.5 1.41-1.41L10 14.17l4.59-4.59L16 11l-6 6z"/></svg>
        GitHub Actions
        <button class="workflow-dispatch-btn" title="${t('github.runWorkflow') || 'Run workflow'}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M8 5v14l11-7z"/></svg>
        </button>
      </h3>
      <div class="workflow-runs-list">
        ${workflowRuns.runs.map(run => `
          <div class="workflow-run-item ${getStatusClass(run.status, run.conclusion)}" data-url="${escapeHtml(run.url)}">
            <div class="workflow-run-status">
              ${getStatusIcon(run.status, run.conclusion)}
            </div>
            <div class="workflow-run-info">
              <div class="workflow-run-name">${escapeHtml(run.name)}</div>
              <div class="workflow-run-meta">
                <span class="workflow-branch">${escapeHtml(run.branch)}</span>
                <span class="workflow-commit">${run.commit}</span>
                <span class="workflow-time">${formatTime(run.createdAt)}</span>
              </div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/**
 * Build GitHub Pull Requests section HTML
 * @param {Object} pullRequestsData - { pullRequests, authenticated, notGitHub, notFound }
 * @returns {string}
 */
function buildPullRequestsHtml(pullRequestsData) {
  if (!pullRequestsData || pullRequestsData.notGitHub || pullRequestsData.notFound) return '';
  if (!pullRequestsData.authenticated) return '';
  if (!pullRequestsData.pullRequests || pullRequestsData.pullRequests.length === 0) return '';

  const getStateIcon = (state, draft) => {
    if (draft) {
      // Draft icon (circle with dashed outline)
      return '<svg class="pr-icon draft" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z"/></svg>';
    }
    if (state === 'merged') {
      // Merge icon
      return '<svg class="pr-icon merged" viewBox="0 0 24 24" fill="currentColor"><path d="M7 3a3 3 0 0 0-2 5.24V15.76a3 3 0 1 0 2 0V10.7a7.03 7.03 0 0 0 5 2.23 3 3 0 1 0 0-2 5.02 5.02 0 0 1-4.39-3.17A3 3 0 0 0 7 3z"/></svg>';
    }
    if (state === 'closed') {
      // X icon
      return '<svg class="pr-icon closed" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
    }
    // Open (git-pull-request icon)
    return '<svg class="pr-icon open" viewBox="0 0 24 24" fill="currentColor"><path d="M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 7a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm0 4v6.76a3 3 0 1 0 2 0V11H6zm1 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2zM18 7a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm0 4v6.76a3 3 0 1 0 2 0V11h-2zm1 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2z"/></svg>';
  };

  const getStateClass = (state, draft) => {
    if (draft) return 'draft';
    return state; // open, merged, closed
  };

  const formatTime = (dateStr) => {
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return t('time.justNow') || 'just now';
    if (diffMins < 60) return `${diffMins}m`;
    if (diffHours < 24) return `${diffHours}h`;
    return `${diffDays}d`;
  };

  return `
    <div class="dashboard-section pull-requests-section">
      <h3>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 7a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm0 4v6.76a3 3 0 1 0 2 0V11H6zm1 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2zM18 7a1 1 0 1 1 0-2 1 1 0 0 1 0 2zm0 4v6.76a3 3 0 1 0 2 0V11h-2zm1 9a1 1 0 1 1 0-2 1 1 0 0 1 0 2z"/></svg>
        ${t('dashboard.pullRequests')}
      </h3>
      <div class="pull-requests-list">
        ${pullRequestsData.pullRequests.map(pr => `
          <div class="pull-request-item ${getStateClass(pr.state, pr.draft)}" data-url="${escapeHtml(pr.url)}">
            <div class="pull-request-status">
              ${getStateIcon(pr.state, pr.draft)}
            </div>
            <div class="pull-request-info">
              <div class="pull-request-title">
                <span class="pr-number">#${pr.number}</span>
                ${escapeHtml(pr.title)}
              </div>
              <div class="pull-request-meta">
                <span class="pr-author">${escapeHtml(pr.author)}</span>
                ${pr.labels.length > 0 ? `<span class="pr-labels">${pr.labels.map(l => { const c = sanitizeColor('#' + l.color) || '#888'; return `<span class="pr-label" style="background: ${c}20; color: ${c}; border-color: ${c}40">${escapeHtml(l.name)}</span>`; }).join('')}</span>` : ''}
                <span class="pr-time">${formatTime(pr.updatedAt)}</span>
              </div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/**
 * Render the dashboard HTML with given data
 * @param {HTMLElement} container
 * @param {Object} project
 * @param {Object} data - { gitInfo, stats, workflowRuns, pullRequests }
 * @param {Object} options
 * @param {boolean} isRefreshing - Show refresh indicator
 */
/**
 * Render the timeline view and wire its controls.
 *
 * Split out of renderDashboardHtml rather than inlined because it is the only
 * view that loads its own data; the overview is handed everything it needs.
 */
async function renderTimelineView(container, project, data, options, isRefreshing, isCurrent) {
  const days = _timelineDays.get(project.id) || Timeline.DEFAULT_DAYS;
  const activeKinds = _timelineKinds.get(project.id) || null;

  const wireViewTabs = () => {
    container.querySelectorAll('.dashboard-view-tab').forEach(btn => {
      btn.addEventListener('click', async () => {
        setView(project.id, btn.dataset.view);
        await renderDashboard(container, project, options);
      });
    });
  };

  /** Redraw the body, re-binding the view tabs that innerHTML just replaced. */
  const paint = (bodyHtml) => {
    if (!isCurrent()) return;
    container.innerHTML = `${buildViewTabsHtml(project.id)}<div class="timeline-view">${bodyHtml}</div>`;
    wireViewTabs();
  };

  let cached = _timelineCache.get(project.id);
  if (!cached || Date.now() - cached.at > TIMELINE_TTL) {
    paint(`<div class="timeline-loading"><span class="refresh-spinner"></span> ${escapeHtml(t('dashboard.loadingInfo'))}</div>`);
    // Reuse the 500-commit history the dashboard has already paid for when it
    // is there; ensureCommitHistory() only fills it for the detailed view.
    const collected = await Timeline.collect(project, { commitHistory: data?.commitHistory30d });
    cached = { ...collected, at: Date.now() };
    _timelineCache.set(project.id, cached);

    // The user may have switched away while the six sources were loading.
    if (!isCurrent() || viewOf(project.id) !== 'timeline') return;
  }

  const windowed = Timeline.groupByDay(cached.events, { days });
  const counts = Timeline.countByKind(windowed.flatMap(g => g.events));
  const groups = activeKinds
    ? windowed
      .map(g => ({ ...g, events: g.events.filter(e => activeKinds.has(e.kind)) }))
      .filter(g => g.events.length)
    : windowed;

  const now = Date.now();
  paint(
    buildTimelineToolbarHtml(project.id, counts, days, activeKinds) +
    buildTimelineListHtml(groups, cached.failed, now, cached.unavailable)
  );

  const rerender = () => renderTimelineView(container, project, data, options, isRefreshing, isCurrent);

  container.querySelectorAll('.timeline-range').forEach(btn => {
    btn.addEventListener('click', () => {
      _timelineDays.set(project.id, Number(btn.dataset.days));
      rerender();
    });
  });

  container.querySelectorAll('.timeline-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.kind;
      if (!kind) {                       // the "All" chip clears the filter
        _timelineKinds.delete(project.id);
        return rerender();
      }
      // Start from "everything" so the first click on a chip reads as
      // "only this one" rather than "all but this one".
      const next = activeKinds ? new Set(activeKinds) : new Set([kind]);
      if (activeKinds) {
        if (next.has(kind)) next.delete(kind); else next.add(kind);
      }
      if (!next.size) _timelineKinds.delete(project.id);
      else _timelineKinds.set(project.id, next);
      rerender();
    });
  });

  container.querySelector('.timeline-copy')?.addEventListener('click', async () => {
    const { showSuccess, showError } = require('../ui/components/Toast');
    try {
      await copyText(Timeline.toMarkdown(groups, project));
      showSuccess(t('timeline.copied'));
    } catch (e) {
      showError(e.message);
    }
  });
}

// ==================== BRIEFING (top of the project view) ====================

const BRANCH_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 2a3 3 0 0 0-3 3c0 1.28.81 2.38 1.94 2.81A4 4 0 0 0 9 12H6a3 3 0 0 0 0 6 3 3 0 0 0 2.94-2.41A4 4 0 0 0 13 12v-1.17A3 3 0 0 0 15 8a3 3 0 0 0-3-3 3 3 0 0 0-2.24 1.01A4 4 0 0 0 6 2z"/></svg>';

/**
 * The project's glyph, the same one the projects column draws: its picture,
 * its type's icon, its emoji, or its initial in a square tinted with its
 * colour. `.project-glyph` is global (ambience.css), so the dashboard only
 * adds the size it wants.
 *
 * `project.image` is re-checked here rather than trusted: projects.json is
 * writable by other processes.
 */
function projectGlyphHtml(project, extraClass = '') {
  const cls = `project-glyph${extraClass ? ` ${extraClass}` : ''}`;
  if (isSafeImage(project.image)) {
    return `<span class="${cls} project-image"><img src="${project.image}" alt="" draggable="false"></span>`;
  }
  const color = sanitizeColor(project.color) || avatarColor(project.name);
  let typeIcon = null;
  try {
    typeIcon = registry.forProject(project).getProjectIcon({ project, escapeHtml, t }) || null;
  } catch { typeIcon = null; }
  if (typeIcon) return `<span class="${cls}" style="--pc:${color}">${typeIcon}</span>`;
  if (project.icon) return `<span class="${cls} project-emoji-icon" style="--pc:${color}">${escapeHtml(project.icon)}</span>`;
  const initial = escapeHtml((project.name || '?').trim().charAt(0).toUpperCase() || '?');
  return `<span class="${cls} project-avatar" style="--pc:${color}">${initial}</span>`;
}

/** Branch, sync state and pending changes, on one line under the title. */
function buildBranchLineHtml(gitInfo = {}, { trailingSep = true } = {}) {
  const tail = trailingSep ? '<span class="dash-sub-sep">·</span>' : '';
  if (!gitInfo.isGitRepo && gitInfo.nestedRepos?.length) {
    const repos = gitInfo.nestedRepos;
    const parts = [`<span class="dash-sub-item dash-branch">${BRANCH_ICON}${escapeHtml(t('dashboard.nestedRepos.title', { count: repos.length }))}</span>`];
    const changed = repos.reduce((sum, r) => sum + (r.changes || 0), 0);
    if (changed) parts.push(`<span class="dash-sub-item tone-warning">${escapeHtml(t('dashboard.filesChanged', { count: changed }))}</span>`);
    return parts.join('<span class="dash-sub-sep">·</span>') + tail;
  }
  if (!gitInfo.isGitRepo) {
    return gitInfo.isGitRepo === false
      ? `<span class="dash-sub-item">${escapeHtml(t('dashboard.brief.noGit'))}</span>${tail}`
      : '';
  }
  const parts = [`<span class="dash-sub-item dash-branch">${BRANCH_ICON}${escapeHtml(gitInfo.branch || '')}</span>`];
  const ab = gitInfo.aheadBehind || {};
  if (ab.hasRemote && !ab.notTracking) {
    if (!ab.ahead && !ab.behind) {
      parts.push(`<span class="dash-sub-item tone-success">${escapeHtml(t('dashboard.brief.synced'))}</span>`);
    } else {
      const sync = [ab.ahead ? `↑${ab.ahead}` : '', ab.behind ? `↓${ab.behind}` : ''].filter(Boolean).join(' ');
      parts.push(`<span class="dash-sub-item tone-info">${sync}</span>`);
    }
  }
  const files = gitInfo.files || {};
  const changed = (files.staged?.length || 0) + (files.unstaged?.length || 0) + (files.untracked?.length || 0);
  if (changed) parts.push(`<span class="dash-sub-item tone-warning">${escapeHtml(t('dashboard.filesChanged', { count: changed }))}</span>`);
  return parts.join('<span class="dash-sub-sep">·</span>') + tail;
}

// ── Remote (SSH) projects in the briefing ──
//
// The briefing reads three things a remote project keeps elsewhere. Its
// sessions and TODO count are on the host, and are asked for (with the URI,
// through the same claude-sessions and scan-todos handlers) only while the
// host is connected: a read on a host that is not would connect it, which is
// the user's call, and the page already says it shows last known data. Its
// cost is priced from this machine's transcripts, which a remote CLI never
// writes, so it is withheld with the reason (the `costReport` row) rather
// than shown as $0. Time tracking is keyed by project id and is unaffected.

/** Cost figures are this machine's transcripts: none for a remote project. */
function _costWithheld(project) {
  return !can(project, 'costReport').ok;
}

/** The reason a remote project shows no cost, for a tooltip. */
function _costWithheldReason(project) {
  return t(can(project, 'costReport').reasonKey || 'ssh.disabled.costReport');
}

/**
 * Whether the briefing may ask the project's host for its sessions and TODOs:
 * always for a local project, only while the host is connected for a remote one.
 */
function _briefMayAskHost(project, data) {
  if (!isRemoteProject(project)) return true;
  if (data && data.remoteOffline) return false;
  const host = _remoteHost(project);
  return !!host && host.state === 'connected';
}

/** The project's cost load, or null when its cost is not this machine's to report. */
function _projectCost(project) {
  return _costWithheld(project) ? null : Brief.loadProjectCost(project.id).value;
}

/** The body of the Resume card. */
function buildResumeBodyHtml(project, data) {
  if (!_briefMayAskHost(project, data)) {
    const host = (data && data.remoteOffline && data.remoteOffline.hostLabel)
      || (_remoteHost(project) || {}).hostLabel
      || (project.remote && project.remote.hostLabel)
      || t('ssh.unknownHost');
    return `<div class="dash-empty-line">${escapeHtml(t('ssh.terminal.historyOnHost', { host }))}</div>`;
  }
  return Brief.buildResumeHtml(Brief.loadSessions(project).value ?? null, Brief.loadLatestRecap(project.id).value);
}

function buildProjectMetricsHtml(project, data) {
  const withheld = _costWithheld(project);
  const cost = _projectCost(project);
  const week = Brief.weekStart();
  const time = Brief.timeSince(getProjectSessions(project.id), getProjectTimes(project.id), week);
  const commits = Brief.commitsSince(data.commitHistory30d, week);
  const commitsByDay = Brief.commitsByDay(data.commitHistory30d);
  return Brief.buildMetricsHtml([
    withheld ? {
      key: 'cost',
      icon: 'cost',
      value: '-',
      label: t('dashboard.brief.metrics.costWeek'),
      title: _costWithheldReason(project),
    } : {
      key: 'cost',
      icon: 'cost',
      value: cost ? Brief.formatUsd(cost.weekCost) : cost === null ? '-' : '…',
      pending: cost === undefined,
      label: t('dashboard.brief.metrics.costWeek'),
      spark: cost ? Brief.lastDays(7).map(day => cost.byDay[day] || 0) : null,
    },
    { key: 'time', icon: 'time', value: formatDuration(time), label: t('dashboard.brief.metrics.timeWeek') },
    {
      key: 'commits',
      icon: 'commit',
      value: commits === null ? '…' : String(commits),
      pending: commits === null,
      label: t('dashboard.brief.metrics.commitsWeek'),
      spark: commits === null ? null : Brief.lastDays(7).map(day => commitsByDay[day] || 0),
    },
    Brief.ciMetric(data.workflowRuns, data.pullRequests),
  ]);
}

/**
 * The three cards of the briefing. Built here rather than inline so the first
 * paint and `wireBriefing`'s repaint cannot describe the same card two ways.
 */
function buildResumeCardHtml(project, data) {
  return Brief.cardHtml('resume', t('dashboard.brief.resume.title'),
    buildResumeBodyHtml(project, data), 'dash-resume', { icon: 'resume' });
}

function buildTodoCardHtml(project, data, gitOps) {
  const items = projectTodoItems(project, data, gitOps);
  return Brief.cardHtml('todo', t('dashboard.brief.todo.title'),
    Brief.buildTodoHtml(items), '', { icon: 'attention', count: items.length });
}

function buildActivityCardHtml(project, data) {
  const days = projectActivityDays(project, data);
  return Brief.cardHtml('activity', t('dashboard.brief.activity.title', { days: Brief.ACTIVITY_DAYS }),
    Brief.buildActivityHtml(days), 'dash-activity',
    { icon: 'activity', trailing: Brief.activityLegendHtml(days) });
}

function projectTodoItems(project, data, gitOps) {
  return Brief.todoItems({
    gitInfo: data.gitInfo || {},
    workflowRuns: data.workflowRuns,
    pullRequests: data.pullRequests,
    conflicts: gitOps?.mergeInProgress ? (gitOps.conflicts || []) : [],
    todoCount: _briefMayAskHost(project, data) ? Brief.loadTodoCount(project).value : null,
  });
}

function projectActivityDays(project, data) {
  const cost = _projectCost(project);
  const commits = Brief.commitsByDay(data.commitHistory30d);
  return Brief.lastDays(Brief.ACTIVITY_DAYS).map(date => ({
    date,
    cost: cost ? (cost.byDay[date] || 0) : null,
    commits: commits[date] || 0,
  }));
}

function replaceSlot(root, selector, html) {
  const el = root.querySelector(selector);
  if (!el) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = html.trim();
  if (tmp.firstElementChild) el.replaceWith(tmp.firstElementChild);
}

/**
 * Fill the briefing as its sources arrive: cost and sessions come from the
 * transcripts, the TODO count from a scan of the tree. Each lands on its own,
 * and the blocks repaint from the shared cache rather than one by one.
 */
function wireBriefing(container, project, data, options, gitOps, isCurrent) {
  const brief = container.querySelector('.dash-brief');
  if (!brief) return;

  brief.addEventListener('click', (e) => {
    const resume = e.target.closest('[data-resume]');
    if (resume) {
      options.onTaskSessionOpen?.(project, resume.dataset.resume);
      return;
    }
    const connect = e.target.closest('[data-action="connect-github"]');
    if (connect) {
      // Connecting announces itself (onGitHubAuthChanged), which repaints the
      // dashboard from fresh data.
      require('../ui/components/GitHubConnectModal').connectGitHub({ reconnect: connect.dataset.expired === 'true' });
      return;
    }
    const link = e.target.closest('.dash-todo-item[data-url]');
    if (link) api.dialog.openExternal(link.dataset.url);
  });

  const repaint = () => {
    if (!isCurrent() || !brief.isConnected) return;
    replaceSlot(brief, '.dash-metrics', buildProjectMetricsHtml(project, data));
    replaceSlot(brief, '[data-dash="resume"]', buildResumeCardHtml(project, data));
    replaceSlot(brief, '[data-dash="todo"]', buildTodoCardHtml(project, data, gitOps));
    replaceSlot(brief, '[data-dash="activity"]', buildActivityCardHtml(project, data));
  };

  const loads = [Brief.loadLatestRecap(project.id)];
  if (!_costWithheld(project)) loads.push(Brief.loadProjectCost(project.id));
  if (_briefMayAskHost(project, data)) loads.push(Brief.loadSessions(project), Brief.loadTodoCount(project));
  for (const load of loads) {
    if (load.pending) load.ready.then(repaint, () => {});
  }
}

/** "<host> is not connected: last known figures" above a remote project's dashboard. */
function buildRemoteOfflineNoteHtml(project, offline) {
  const label = offline.hostLabel || (project.remote && project.remote.hostLabel) || t('ssh.unknownHost');
  const state = String(offline.state || 'idle');
  return `<div class="dashboard-remote-note" role="status"><span class="ssh-state-dot state-${escapeHtml(state)}" aria-hidden="true"></span><span>${escapeHtml(t('ssh.git.dashboardOffline', { host: label }))}</span></div>`;
}

/**
 * The path the dashboard header shows and copies: the project path for a local
 * project, `user@host:/remote/path` for a remote one.
 */
function _projectPathLabel(project) {
  if (!isRemoteProject(project)) return project.path;
  return require('../ui/components/RemoteHostBadge').projectLocation(project) || project.path;
}

/**
 * A remote project whose record names another type than general (synced from
 * another machine, or edited by hand): its type dashboard is hidden
 * (registry.forProject), and this says why rather than leaving the type's
 * section silently missing. '' for every local project and every general one.
 */
function buildRemoteTypeNoteHtml(project) {
  if (!isRemoteProject(project)) return '';
  if (!project.type || project.type === 'general' || project.type === 'standalone') return '';
  const reason = t(can(project, 'typeDashboards').reasonKey || 'ssh.disabled.typeDashboards');
  return `<div class="dashboard-remote-note dashboard-remote-type-note" role="note" title="${escapeHtml(reason)}"><span>${escapeHtml(reason)}</span></div>`;
}

function renderDashboardHtml(container, project, data, options, isRefreshing = false, isCurrent = () => true) {
  const {
    terminalCount = 0,
    fivemStatus = 'stopped',
    onOpenFolder,
    onOpenClaude,
    onGitPull,
    onGitPush,
    onMergeAbort,
    onCopyPath,
  } = options;

  const currentView = viewOf(project.id);

  if (currentView === 'cockpit') {
    renderCockpitView(container, {
      projectId: project.id,
      tabsHtml: buildViewTabsHtml(project.id),
      onView: (view) => { setView(project.id, view); renderDashboard(container, project, options); },
    });
    return;
  }

  if (currentView === 'timeline') {
    void renderTimelineView(container, project, data, options, isRefreshing, isCurrent).catch(error => {
      console.error('Error loading dashboard timeline:', error);
      const view = container.querySelector('.timeline-view');
      if (isCurrent() && view) view.textContent = t('dashboard.loadError');
    });
    return;
  }

  if (currentView === 'kanban') {
    container.innerHTML = buildViewTabsHtml(project.id);
    const kanbanWrap = document.createElement('div');
    kanbanWrap.style.cssText = 'flex:1;overflow:hidden;display:flex;flex-direction:column;min-height:0';
    container.appendChild(kanbanWrap);
    KanbanPanel.render(kanbanWrap, project, {
      onSessionOpen: options.onTaskSessionOpen,
    });
    container.querySelectorAll('.dashboard-view-tab').forEach(btn => {
      btn.addEventListener('click', async () => {
        setView(project.id, btn.dataset.view);
        await renderDashboard(container, project, options);
      });
    });
    return;
  }

  const { gitInfo = {}, stats, workflowRuns, pullRequests } = data;
  const typeHandler = registry.forProject(project);
  const dashboardBadge = typeHandler.getDashboardBadge(project);
  const gitOps = getGitOperation(project.id);
  const hasMergeConflict = gitOps.mergeInProgress && gitOps.conflicts.length > 0;
  const projectTimes = getProjectTimes(project.id);
  const typeStatsHtml = typeHandler.getDashboardStats({ fivemStatus, projectIndex: projectsState.get().projects.findIndex(p => p.id === project.id), project, t }) || '';
  // A remote project's path is an ssh-remote:// URI naming a profile id: show
  // and copy where it lives (user@host:/path) instead. Its folder has no local
  // window to open, so that button says why rather than looking available.
  const pathLabel = _projectPathLabel(project);
  const openFolderCap = can(project, 'openInExplorer');

  // Build HTML
  container.innerHTML = `
    ${buildViewTabsHtml(project.id)}
    ${data.remoteOffline ? buildRemoteOfflineNoteHtml(project, data.remoteOffline) : ''}${buildRemoteTypeNoteHtml(project)}
    ${isRefreshing ? `<div class="dashboard-refresh-indicator"><span class="refresh-spinner"></span> ${t('dashboard.refreshing')}</div>` : ''}
    ${hasMergeConflict ? `
    <div class="dashboard-merge-alert">
      <div class="merge-alert-header">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>
        <strong>${t('git.mergeConflict')}</strong> - ${t('git.filesInConflict', { count: gitOps.conflicts.length })}
      </div>
      <div class="merge-alert-files">
        ${gitOps.conflicts.slice(0, 5).map(f => `<code>${escapeHtml(f)}</code>`).join('')}
        ${gitOps.conflicts.length > 5 ? `<span class="more-files">${t('git.andMore', { count: gitOps.conflicts.length - 5 })}</span>` : ''}
      </div>
      <div class="merge-alert-hint">${t('git.resolveConflicts')}</div>
    </div>
    ` : ''}
    <div class="dashboard-project-header dash-header" data-animate="0">
      ${projectGlyphHtml(project, 'dash-project-glyph')}
      <div class="dashboard-project-title">
        <div class="dash-title-row">
          <h2>${escapeHtml(project.name)}</h2>
          ${dashboardBadge ? `<span class="dashboard-project-type ${dashboardBadge.cssClass}">${escapeHtml(dashboardBadge.text)}</span>` : ''}
        </div>
        <div class="dash-subline">
          ${buildBranchLineHtml(gitInfo)}
          <button class="dash-path btn-copy-path" title="${t('dashboard.copyPath')}">
            <code>${escapeHtml(pathLabel)}</code>
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
          </button>
        </div>
      </div>
      <div class="dashboard-project-actions">
        <button class="btn-secondary${openFolderCap.ok ? '' : ' is-disabled'}" id="dash-btn-open-folder"${openFolderCap.ok ? '' : ` aria-disabled="true" title="${escapeHtml(t(openFolderCap.reasonKey))}"`}>
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/></svg>
          <span>${escapeHtml(t('dashboard.openFolder'))}</span>
        </button>
        ${gitInfo.isGitRepo && gitInfo.aheadBehind?.hasRemote ? `
        <button class="btn-secondary" id="dash-btn-git-pull" ${!gitInfo.aheadBehind?.notTracking && gitInfo.aheadBehind?.behind === 0 ? 'disabled' : ''}>
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
          <span>${escapeHtml(t('dashboard.pull'))}</span>
          ${gitInfo.aheadBehind?.behind > 0 ? `<b class="dash-action-count">${gitInfo.aheadBehind.behind}</b>` : ''}
        </button>
        <button class="btn-secondary" id="dash-btn-git-push" ${!gitInfo.aheadBehind?.notTracking && gitInfo.aheadBehind?.ahead === 0 ? 'disabled' : ''}>
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 15h6V9h4l-7-7-7 7h4zM5 18v2h14v-2H5z"/></svg>
          <span>${escapeHtml(t('dashboard.push'))}</span>
          ${gitInfo.aheadBehind?.ahead > 0 ? `<b class="dash-action-count">${gitInfo.aheadBehind.ahead}</b>` : ''}
        </button>
        ${hasMergeConflict ? `
        <button class="btn-danger" id="dash-btn-merge-abort">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          <span>${escapeHtml(t('dashboard.abortMerge'))}</span>
        </button>
        ` : ''}
        ` : ''}
        <button class="btn-primary" id="dash-btn-claude">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.89 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10z"/></svg>
          <span>${escapeHtml(t('dashboard.openClaude'))}</span>
        </button>
      </div>
    </div>

    ${typeStatsHtml.trim() ? `<div class="dashboard-quick-stats dash-type-stats" data-animate="1">${typeStatsHtml}</div>` : ''}

    <div class="dash-brief" data-animate="1">
      ${buildProjectMetricsHtml(project, data)}
      <div class="dash-row">
        ${buildResumeCardHtml(project, data)}
        ${buildTodoCardHtml(project, data, gitOps)}
      </div>
      ${buildActivityCardHtml(project, data)}
    </div>

    <details class="dash-more" data-animate="2">
      <summary>
        <span class="dash-more-icon">${Brief.icon('stats')}</span>
        <span class="dash-more-title">${escapeHtml(t('dashboard.brief.more'))}</span>
        <svg class="dash-more-chevron" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.6 16.6L13.2 12 8.6 7.4 10 6l6 6-6 6z"/></svg>
      </summary>
      <div class="dashboard-quick-stats">
        <div class="quick-stat">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.89 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10z"/></svg>
          <span>${terminalCount} ${t('dashboard.terminals')}</span>
        </div>
        <div class="quick-stat time-stat">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>
          <span class="time-today">${formatDuration(projectTimes.today)}</span>
          <span class="time-sep">/</span>
          <span class="time-total">${formatDuration(projectTimes.total)}</span>
        </div>
        ${gitInfo.isGitRepo && gitInfo.remoteUrl ? `
        <div class="quick-stat">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>
          <span class="remote-url">${escapeHtml(redactUrlCredentials(gitInfo.remoteUrl).replace(/^https?:\/\//, '').replace(/\.git$/, '').substring(0, 40))}</span>
        </div>
        ` : ''}
      </div>

      <div class="dashboard-grid">
        <div class="dashboard-col">
          ${gitInfo.isGitRepo === undefined ? '' : buildGitStatusHtml(gitInfo)}
          ${buildWorkflowRunsHtml(workflowRuns)}
          ${buildPullRequestsHtml(pullRequests)}
        </div>
        <div class="dashboard-col">
          <div class="dashboard-session-recaps" hidden></div>
          ${buildStatsHtml(stats, gitInfo)}
          ${buildClaudeActivityHtml()}
          ${gitInfo.isGitRepo ? buildContributorsHtml(gitInfo.contributors) : ''}
        </div>
      </div>

      ${buildProjectInsightsHtml(data, project.id)}
    </details>
  `;

  // A refresh must display final values too (entrance animations only run once).
  container.querySelectorAll('[data-count-to]').forEach(el => {
    el.textContent = formatNumber(Number(el.dataset.countTo));
  });
  container.querySelectorAll('[data-bar-width]').forEach(el => { el.style.width = el.dataset.barWidth; });
  container.querySelectorAll('[data-bar-height]').forEach(el => { el.style.height = el.dataset.barHeight; });

  // Session recaps must not delay the rest of the page or update a newer view.
  const recapSlot = container.querySelector('.dashboard-session-recaps');
  const updateRecaps = async () => {
    const html = await buildSessionRecapsHtml(project.id);
    if (!isCurrent() || container.querySelector('.dashboard-session-recaps') !== recapSlot) return;
    recapSlot.innerHTML = html;
    recapSlot.hidden = !html;
  };
  if (_sessionRecapHandler) window.removeEventListener('session-recap-updated', _sessionRecapHandler);
  _sessionRecapHandler = e => {
    if (e.detail?.projectId === project.id) void updateRecaps();
  };
  window.addEventListener('session-recap-updated', _sessionRecapHandler);
  void updateRecaps();

  wireBriefing(container, project, data, options, gitOps, isCurrent);

  // Attach click handlers for workflow runs
  container.querySelectorAll('.workflow-run-item').forEach(item => {
    item.addEventListener('click', () => {
      const url = item.dataset.url;
      if (url) {
        api.dialog.openExternal(url);
      }
    });
    item.style.cursor = 'pointer';
  });

  // Workflow dispatch button
  const dispatchBtn = container.querySelector('.workflow-dispatch-btn');
  if (dispatchBtn && gitInfo.remoteUrl) {
    dispatchBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showWorkflowDispatchModal(gitInfo.remoteUrl);
    });
  }

  // Start polling if any workflow runs are in-progress
  if (workflowRuns?.runs?.some(r => r.status === 'in_progress' || r.status === 'queued') && gitInfo.remoteUrl) {
    startWorkflowPolling(gitInfo.remoteUrl, project.id);
  } else {
    stopWorkflowPolling();
  }

  // Setup rate limit listener (once)
  setupRateLimitListener();

  // Attach click handlers for pull requests
  container.querySelectorAll('.pull-request-item').forEach(item => {
    item.addEventListener('click', () => {
      const url = item.dataset.url;
      if (url) {
        api.dialog.openExternal(url);
      }
    });
    item.style.cursor = 'pointer';
  });

  // Attach event listeners
  container.querySelectorAll('[data-nested-repo]').forEach(btn => {
    btn.addEventListener('click', () => {
      nestedRepos.selectRepo(project.id, btn.dataset.nestedRepo);
      document.querySelector('.nav-tab[data-tab="git"]')?.click();
    });
  });

  container.querySelector('#dash-btn-open-folder')?.addEventListener('click', () => {
    if (onOpenFolder) onOpenFolder(project.path);
  });

  container.querySelector('#dash-btn-claude')?.addEventListener('click', () => {
    if (onOpenClaude) onOpenClaude(project);
  });

  container.querySelector('#dash-btn-git-pull')?.addEventListener('click', async () => {
    const btn = container.querySelector('#dash-btn-git-pull');
    if (!btn) return;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner"></span> ${t('git.pulling')}`;
    if (onGitPull) await onGitPull(project.id);
    // Invalidate cache and re-render
    invalidateCache(project.id);
    if (isCurrent()) renderDashboard(container, project, options);
  });

  container.querySelector('#dash-btn-git-push')?.addEventListener('click', async () => {
    const btn = container.querySelector('#dash-btn-git-push');
    if (!btn) return;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner"></span> ${t('git.pushing')}`;
    if (onGitPush) await onGitPush(project.id);
    // Invalidate cache and re-render
    invalidateCache(project.id);
    if (isCurrent()) renderDashboard(container, project, options);
  });

  container.querySelector('#dash-btn-merge-abort')?.addEventListener('click', async () => {
    const btn = container.querySelector('#dash-btn-merge-abort');
    if (!btn) return;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner"></span> ${t('git.aborting')}`;
    if (onMergeAbort) await onMergeAbort(project.id);
    // Invalidate cache and re-render
    invalidateCache(project.id);
    if (isCurrent()) renderDashboard(container, project, options);
  });

  container.querySelector('.btn-copy-path')?.addEventListener('click', () => {
    copyText(pathLabel);
    if (onCopyPath) onCopyPath(pathLabel);
  });

  // View tab switcher
  container.querySelectorAll('.dashboard-view-tab').forEach(btn => {
    btn.addEventListener('click', async () => {
      setView(project.id, btn.dataset.view);
      await renderDashboard(container, project, options);
    });
  });
}

/**
 * Animate a counter element from 0 to target value
 * @param {HTMLElement} el - Element to animate
 * @param {number} target - Target number
 * @param {number} duration - Animation duration in ms
 */
function animateCounter(el, target, duration = 600) {
  if (!el || target === 0) {
    if (el) el.textContent = '0';
    return;
  }

  const start = performance.now();

  function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
  }

  function tick(now) {
    const elapsed = now - start;
    const progress = Math.min(elapsed / duration, 1);
    const easedProgress = easeOutCubic(progress);
    const current = Math.round(easedProgress * target);
    el.textContent = current.toLocaleString('fr-FR');

    if (progress < 1) {
      requestAnimationFrame(tick);
    }
  }

  requestAnimationFrame(tick);
}

/**
 * Animate dashboard sections, counters and bars into view
 * @param {HTMLElement} container - Dashboard container
 */
function animateDashboardIn(container) {
  // Stagger sections with data-animate
  const sections = container.querySelectorAll('[data-animate]');
  sections.forEach(section => {
    const index = parseInt(section.dataset.animate, 10);
    section.style.opacity = '0';
    section.style.transform = 'translateY(8px)';
    section.style.transition = 'opacity 250ms ease, transform 250ms ease';

    setTimeout(() => {
      section.style.opacity = '1';
      section.style.transform = 'translateY(0)';
    }, 50 + index * 60);
  });

  // Animate counters
  const counters = container.querySelectorAll('[data-count-to]');
  counters.forEach(el => {
    const target = parseInt(el.dataset.countTo, 10) || 0;
    animateCounter(el, target, 600);
  });

  // Animate extension bars after a delay
  const bars = container.querySelectorAll('[data-bar-width]');
  setTimeout(() => {
    bars.forEach(bar => {
      bar.style.transition = 'width 500ms cubic-bezier(0.22, 1, 0.36, 1)';
      bar.style.width = bar.dataset.barWidth;
    });
  }, 300);

  // Animate vertical bars (heatmap, hour distribution)
  const vBars = container.querySelectorAll('[data-bar-height]');
  setTimeout(() => {
    vBars.forEach(bar => {
      bar.style.transition = 'height 500ms cubic-bezier(0.22, 1, 0.36, 1)';
      bar.style.height = bar.dataset.barHeight;
    });
  }, 400);
}

/** Render immediately, then fill local, history and GitHub data as they arrive. */
async function renderDashboard(container, project, options = {}) {
  const render = {};
  _dashboardRenders.set(container, render);
  const isCurrent = () => _dashboardRenders.get(container) === render;
  stopWorkflowPolling();

  let data = getCachedData(project.id) || {};

  // A remote (SSH) project whose host is not connected: show what was last
  // known (memory, else the local remote-cache file) with a note, ask the host
  // nothing, and render again once it connects.
  const remoteHost = _remoteHost(project);
  if (remoteHost && remoteHost.state !== 'connected') {
    if (!data.gitInfo) {
      const disk = await readDiskCache(project.path);
      if (!isCurrent()) return;
      if (disk) data = { ...disk.data, ...data };
    }
    renderDashboardHtml(container, project, { ...data, remoteOffline: { hostLabel: remoteHost.hostLabel, state: remoteHost.state } }, options, false, isCurrent);
    animateDashboardIn(container);
    _renderWhenHostConnects(container, project, options, isCurrent);
    return;
  }

  const cacheValid = isCacheValid(project.id) && !!data.gitInfo && !!data.stats && !_dashboardLoads.has(project.id);
  let pending = cacheValid ? (Array.isArray(data.commitHistory30d) ? 0 : 1) : 3;
  let painted = false;
  const paint = () => {
    if (!isCurrent()) return;
    // Do not rebuild an active sub-view when background dashboard data arrives.
    if (painted && viewOf(project.id) !== 'overview') return;
    renderDashboardHtml(container, project, data, options, pending > 0, isCurrent);
    if (!painted) animateDashboardIn(container);
    painted = true;
  };

  try {
    // Includes type-only disk caches and cold starts: header/actions need no IPC.
    paint();
    // The timeline collects its own sources; overview scans would duplicate
    // them. The Cockpit reads the tabs and needs none of them.
    if (viewOf(project.id) === 'timeline' || viewOf(project.id) === 'cockpit') return;
    if (cacheValid) {
      if (pending) {
        await ensureCommitHistory(project, data);
        pending = 0;
        paint();
      }
      return;
    }

    const load = loadProjectDashboard(project);
    await Promise.all([
      load.git.then(async local => {
        data = local;
        paint();
        await ensureCommitHistory(project, local);
        pending--;
        paint();
      }),
      load.stats.then(local => {
        data = local;
        pending--;
        paint();
      }),
      load.complete.then(complete => {
        data = complete;
        pending--;
        paint();
      })
    ]);
    if (getCachedData(project.id) === data) writeDiskCache(project.path, data);
  } catch (e) {
    console.error('Error loading dashboard:', e);
    if (!isCurrent()) return;
    // Keep project actions available; retry this view rather than reload the app.
    container.querySelector('.dashboard-refresh-indicator')?.remove();
    const error = document.createElement('div');
    error.className = 'dashboard-error';
    error.innerHTML = `<p>${escapeHtml(t('dashboard.loadError'))}</p>
      <button class="btn-secondary dashboard-retry-btn">${escapeHtml(t('dashboard.retry'))}</button>`;
    container.prepend(error);
    error.querySelector('button').addEventListener('click', () => {
      invalidateCache(project.id);
      renderDashboard(container, project, options);
    });
  }
}

/** Re-render a remote project's dashboard once its host is connected, if it is still the one shown. */
function _renderWhenHostConnects(container, project, options, isCurrent) {
  const { remoteHostsState, getProjectHost } = require('../state/remoteHosts.state');
  const off = remoteHostsState.subscribe(() => {
    if (!isCurrent()) { off(); return; }
    const host = getProjectHost(project);
    if (!host || host.state !== 'connected') return;
    off();
    renderDashboard(container, project, options);
  });
}

/** Leave the view while allowing in-flight requests to finish warming the cache. */
function cancelRender(container) {
  _dashboardRenders.delete(container);
  stopWorkflowPolling();
  // The Cockpit's board: the container stays in the page, hidden, so the
  // board would otherwise keep reading pull requests for nobody.
  require('../ui/components/MoveBoard').unmount(container);
  if (_sessionRecapHandler) {
    window.removeEventListener('session-recap-updated', _sessionRecapHandler);
    _sessionRecapHandler = null;
  }
}

/**
 * Get all projects for dashboard dropdown
 * @returns {Array}
 */
function getDashboardProjects() {
  return projectsState.get().projects.map((p, index) => ({
    ...p,
    index
  }));
}

let _preloadLock = false;

/**
 * Preload dashboard data for all projects in background
 * This should be called at app startup to warm up the cache
 */
async function preloadAllProjects() {
  // Prevent concurrent preload runs
  if (_preloadLock) return;
  _preloadLock = true;

  try {
    await _preloadAllProjectsInner();
  } finally {
    _preloadLock = false;
  }
}

async function _preloadAllProjectsInner() {
  const projects = projectsState.get().projects;
  if (!projects || projects.length === 0) return;

  const PROJECT_TIMEOUT = 15000; // 15s max per project (reduced from 20s)

  function withTimeout(promise, ms, name) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms for ${name}`)), ms); })
    ]).finally(() => clearTimeout(timer));
  }

  // Yield to the event loop between batches so UI stays responsive
  function yieldToUI() {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  // Load projects in parallel batches. Kept at 4 to avoid saturating the main
  // process with too many concurrent git/scan operations (which caused every
  // project to hit the 15s timeout).
  const BATCH_SIZE = 4;
  for (let i = 0; i < projects.length; i += BATCH_SIZE) {
    const batch = projects.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (project) => {
      // Skip if already cached
      if (isCacheValid(project.id)) return;

      // Remote (SSH) projects are not preloaded: their host connects only when
      // the user opens one, and a synchronous existsSync on a URI would be a
      // pointless round trip that can only answer false.
      if (isRemoteProject(project)) return;

      // Skip projects whose path doesn't exist (e.g. synced from another machine)
      const { fs: nodeFs } = window.electron_nodeModules;
      if (project.path && !nodeFs.existsSync(project.path)) return;

      try {
        await withTimeout(
          loadProjectDashboard(project).complete,
          PROJECT_TIMEOUT,
          project.name
        );
      } catch (e) {
        console.error(`[Dashboard] Failed to preload ${project.name}:`, e.message);
      }
    }));

    // Notify after each batch so overview can refresh progressively
    window.dispatchEvent(new CustomEvent('dashboard-preload-progress'));

    // Yield to UI between batches to prevent renderer freeze
    await yieldToUI();
  }
}

/**
 * Build overview HTML grid for all projects
 * @param {Array} projects - All projects
 * @param {Object} options - { dataMap, timesMap }
 * @returns {string}
 */
function buildOverviewCardHtml(project, dataMap, timesMap) {
  const data = dataMap[project.id];
  const hasData = !!data;
  const gitInfo = data?.gitInfo || {};
  const projectType = data?.projectType || null;

  const ci = Brief.ciState(data?.workflowRuns);
  const ciHtml = ci
    ? `<span class="overview-ci ${ci}" title="CI: ${ci}">${Brief.icon(ci === 'failure' ? 'warn' : 'ci')}</span>`
    : '';
  const typeBadgeHtml = projectType
    ? `<span class="overview-type-badge" style="--type-color: ${sanitizeColor(projectType.color) || '#888'}">${escapeHtml(projectType.label)}</span>`
    : '';

  const costs = Brief.loadAllProjectsCost().value;
  const costWithheld = _costWithheld(project);
  const projectCost = costWithheld ? null : costs?.byProject?.[project.id];
  const costValue = costWithheld ? '-' : costs === undefined ? '…' : Brief.formatUsd(projectCost?.weekCost || 0);
  const week = Brief.weekStart();
  const time = Brief.timeSince(getProjectSessions(project.id), timesMap[project.id] || getProjectTimes(project.id), week);
  const spark = Brief.lastDays(7).map(day => projectCost?.byDay?.[day] || 0);

  const lastCommit = gitInfo.recentCommits?.[0] || null;
  const foot = lastCommit
    ? `<span class="dash-card-commit">${escapeHtml(lastCommit.message || '')}</span>${lastCommit.date ? `<span class="dash-card-date">${escapeHtml(lastCommit.date)}</span>` : ''}`
    : `<span class="dash-card-commit muted">${escapeHtml(hasData || projectType ? t('dashboard.brief.overview.noCommit') : t('dashboard.noData'))}</span>`;

  const projectIndex = projectsState.get().projects.findIndex(p => p.id === project.id);
  return `
    <div class="overview-card dash-project-card ${!hasData && !projectType ? 'loading' : ''}" data-project-index="${projectIndex}">
      <div class="overview-card-header">
        ${projectGlyphHtml(project, 'dash-card-glyph')}
        <span class="overview-project-name">${escapeHtml(project.name)}</span>
        <div class="overview-header-badges">${typeBadgeHtml}${ciHtml}</div>
      </div>
      <div class="dash-subline dash-card-sub">${buildBranchLineHtml(gitInfo, { trailingSep: false })}</div>
      <div class="dash-card-stats">
        <div${costWithheld ? ` title="${escapeHtml(_costWithheldReason(project))}"` : ''}><div class="dash-card-value${costs === undefined && !costWithheld ? ' pending' : ''}">${escapeHtml(costValue)}</div><div class="dash-card-label">${escapeHtml(t('dashboard.brief.metrics.costWeek'))}</div></div>
        <div><div class="dash-card-value">${escapeHtml(formatDuration(time))}</div><div class="dash-card-label">${escapeHtml(t('dashboard.brief.metrics.timeWeek'))}</div></div>
        ${Brief.sparklineHtml(spark)}
      </div>
      <div class="dash-card-foot">${foot}</div>
    </div>
  `;
}

const TONE_ORDER = { danger: 0, warning: 1, purple: 2, info: 3, muted: 4 };

/**
 * The Cockpit: what is going on now. The sessions in columns by who has the
 * move, grouped by topic (MoveBoard). A project's Cockpit shows that
 * project's sessions alone.
 * @param {HTMLElement} container
 * @param {{ projectId: string|null, tabsHtml: string, headHtml?: string, onView: (view: string) => void }} opts
 *   `headHtml` sits above the board.
 */
function renderCockpitView(container, { projectId, tabsHtml, headHtml = '', onView }) {
  container.innerHTML = `${tabsHtml}<div class="cockpit-view">
    ${headHtml}
    <section class="move-board-host" hidden></section>
    <div class="cockpit-board-empty" hidden>${escapeHtml(t('dashboard.views.noSessions'))}</div>
  </div>`;
  container.querySelectorAll('.dashboard-view-tab').forEach(btn => {
    btn.addEventListener('click', () => onView(btn.dataset.view));
  });
  const boardHost = container.querySelector('.move-board-host');
  require('../ui/components/MoveBoard').mount(boardHost, { projectId });
  // The board hides itself with no session; say so rather than leave a gap.
  const empty = container.querySelector('.cockpit-board-empty');
  const syncEmpty = () => { if (empty) empty.hidden = !boardHost.hidden; };
  syncEmpty();
  if (typeof MutationObserver !== 'undefined') new MutationObserver(syncEmpty).observe(boardHost, { attributes: true, attributeFilter: ['hidden'] });
}

/**
 * How long Claude sessions waited on the user this week (dashboard/waitLog),
 * against the same days of last week. Less is better, so a fall is green.
 * Above the board on the all-projects Cockpit: the board says who has the
 * move now, this says how long sessions waited for it over the week.
 */
function waitedMetric() {
  const w = require('./dashboard/waitLog').summary();
  const delta = w.change === null ? null : {
    text: t('dashboard.brief.metrics.vsLastWeek', { change: `${w.change > 0 ? '+' : ''}${w.change}%` }),
    title: t('dashboard.brief.metrics.vsLastWeekTitle'),
    // No change is neither a gain nor a loss: muted, like the figure itself.
    tone: w.change > 0 ? 'danger' : w.change < 0 ? 'success' : 'muted',
  };
  return {
    key: 'waited',
    icon: 'wait',
    value: formatDuration(w.ms),
    label: t('dashboard.brief.metrics.waitedWeek'),
    title: t('dashboard.brief.metrics.waitedTitle', { count: w.count, longest: formatDuration(w.longestMs) }),
    delta,
  };
}

/** The week across every project: what it cost, what it took, what waits. */
function buildOverviewTopHtml(projects, dataMap, timesMap) {
  const week = Brief.weekStart();
  const costs = Brief.loadAllProjectsCost().value;
  let timeTotal = 0;
  let active = 0;
  const items = [];
  let githubItem = null;
  projects.forEach((project) => {
    const time = Brief.timeSince(getProjectSessions(project.id), timesMap[project.id] || getProjectTimes(project.id), week);
    timeTotal += time;
    if (time > 0 || costs?.byProject?.[project.id]?.weekCost > 0) active++;
    const data = dataMap[project.id];
    if (!data) return;
    const projectIndex = projectsState.get().projects.findIndex(p => p.id === project.id);
    for (const item of Brief.todoItems({ gitInfo: data.gitInfo || {}, workflowRuns: data.workflowRuns, pullRequests: data.pullRequests })) {
      // GitHub's login is the machine's, not a project's: one line for all of
      // them, not one per project on GitHub.
      if (item.connectGitHub) {
        githubItem = githubItem && githubItem.expired ? githubItem : item;
        continue;
      }
      items.push({ ...item, project: project.name, projectIndex, url: undefined });
    }
  });
  if (githubItem) items.push({ ...githubItem, url: undefined });
  items.sort((a, b) => (TONE_ORDER[a.tone] ?? 9) - (TONE_ORDER[b.tone] ?? 9));
  const shown = items.slice(0, 8);
  const more = items.length - shown.length;

  const weekLabel = new Date(week).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  // One sparkline for the week across every project, summed from the per-project
  // days the cost report already carries.
  const days = Brief.lastDays(7);
  const costSpark = days.map(day => Object.values(costs?.byProject || {})
    .reduce((sum, p) => sum + (p.byDay?.[day] || 0), 0));
  return `
    <div class="dash-overview-head">
      <h2>${escapeHtml(t('dashboard.overview'))}</h2>
      <span class="dash-muted">${escapeHtml(t('dashboard.brief.overview.week', { date: weekLabel }))}</span>
    </div>
    <div class="dash-brief">
      ${Brief.buildMetricsHtml([
        { key: 'cost', icon: 'cost', value: costs === undefined ? '…' : Brief.formatUsd(costs?.weekTotal || 0), pending: costs === undefined, label: t('dashboard.brief.metrics.costWeek'), spark: costSpark },
        { key: 'time', icon: 'time', value: formatDuration(timeTotal), label: t('dashboard.brief.metrics.timeWeek') },
        { key: 'active', icon: 'projects', value: `${active} / ${projects.length}`, label: t('dashboard.brief.overview.activeProjects') },
        { key: 'todo', icon: 'attention', value: String(items.length), label: t('dashboard.brief.overview.toHandle'), tone: items.some(i => i.tone === 'danger') ? 'danger' : items.length ? 'warning' : 'success' },
      ])}
      ${Brief.cardHtml('todo', t('dashboard.brief.todo.title'),
        Brief.buildTodoHtml(shown, { withProject: true })
        + (more > 0 ? `<div class="dash-muted dash-more-line">${escapeHtml(t('dashboard.brief.overview.more', { count: more }))}</div>` : ''),
        '', { icon: 'attention', count: items.length })}
    </div>
  `;
}

function buildOverviewHtml(projects, options = {}) {
  const { dataMap = {}, timesMap = {} } = options;

  if (projects.length === 0) {
    return `<div class="dashboard-empty">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z"/></svg>
      <p>${t('projects.noProjects')}</p>
    </div>`;
  }

  const state = projectsState.get();
  const { folders, rootOrder } = state;

  // If no rootOrder (legacy), fall back to flat grid
  if (!rootOrder || rootOrder.length === 0) {
    const cardsHtml = projects.map(p => buildOverviewCardHtml(p, dataMap, timesMap)).join('');
    return `<div class="overview-grid">${cardsHtml}</div>`;
  }

  function renderFolderSection(folder) {
    const projectCount = countProjectsRecursive(folder.id);
    if (projectCount === 0) return '';

    const safeFolderColor = sanitizeColor(folder.color);
    const colorStyle = safeFolderColor ? `style="color: ${safeFolderColor}"` : '';
    const folderIcon = folder.icon
      ? `<span class="overview-section-emoji">${folder.icon}</span>`
      : `<svg viewBox="0 0 24 24" fill="currentColor" ${colorStyle}><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/></svg>`;

    let contentHtml = '';
    let pendingCards = '';
    const children = folder.children || [];
    for (const childId of children) {
      const childFolder = folders.find(f => f.id === childId);
      if (childFolder) {
        if (pendingCards) {
          contentHtml += `<div class="overview-grid">${pendingCards}</div>`;
          pendingCards = '';
        }
        contentHtml += renderFolderSection(childFolder);
      } else {
        const childProject = projects.find(p => p.id === childId);
        if (childProject && childProject.folderId === folder.id) {
          pendingCards += buildOverviewCardHtml(childProject, dataMap, timesMap);
        }
      }
    }
    if (pendingCards) {
      contentHtml += `<div class="overview-grid">${pendingCards}</div>`;
    }

    return `
      <div class="overview-section">
        <div class="overview-section-header">
          <span class="overview-section-icon">${folderIcon}</span>
          <span class="overview-section-name" ${colorStyle}>${escapeHtml(folder.name)}</span>
          <span class="overview-section-count">${projectCount}</span>
        </div>
        ${contentHtml}
      </div>
    `;
  }

  let html = '';
  let rootCardsHtml = '';

  for (const itemId of rootOrder) {
    const folder = folders.find(f => f.id === itemId);
    if (folder) {
      // Flush any pending root cards before the folder section
      if (rootCardsHtml) {
        html += `<div class="overview-grid">${rootCardsHtml}</div>`;
        rootCardsHtml = '';
      }
      html += renderFolderSection(folder);
    } else {
      const project = projects.find(p => p.id === itemId);
      if (project) {
        rootCardsHtml += buildOverviewCardHtml(project, dataMap, timesMap);
      }
    }
  }

  // Flush remaining root cards
  if (rootCardsHtml) {
    html += `<div class="overview-grid">${rootCardsHtml}</div>`;
  }

  return `<div class="overview-container">${html}</div>`;
}

/**
 * Render overview dashboard for all projects
 * @param {HTMLElement} container - Container element
 * @param {Array} projects - All projects
 * @param {Object} options - { dataMap, timesMap, onCardClick }
 */
const _overviewRenders = new WeakMap();

function renderOverview(container, projects, options = {}) {
  cancelRender(container);
  const { onCardClick, dataMap = {}, timesMap = {} } = options;
  const token = {};
  const firstPaint = !container.querySelector('.dash-overview');
  _overviewRenders.set(container, token);

  // No project yet: the overview is where a new user lands first, so it says
  // what a project gives them and opens the same wizard as the sidebar's "+".
  if (!projects.length) {
    mountEmptyState(container, {
      id: 'dashboard',
      icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z"/></svg>',
      title: t('emptyStates.dashboard.title'),
      purpose: t('emptyStates.dashboard.purpose'),
      action: { id: 'dash-empty-add-project', label: t('emptyStates.common.addProject'), onClick: () => document.getElementById('btn-new-project')?.click() },
      links: [{ id: 'dash-empty-open-remote', label: t('emptyStates.common.openRemote'), onClick: () => document.getElementById('btn-new-remote-project')?.click() }],
    });
    return;
  }

  // The Cockpit first: what is going on now. Projects is the rest of this page.
  const tabsHtml = buildViewTabsHtml(OVERVIEW_KEY);
  if (viewOf(OVERVIEW_KEY) === 'cockpit') {
    renderCockpitView(container, {
      projectId: null,
      tabsHtml,
      headHtml: `<div class="dash-brief cockpit-week">${Brief.buildMetricsHtml([waitedMetric()])}</div>`,
      onView: (view) => { setView(OVERVIEW_KEY, view); renderOverview(container, projects, options); },
    });
    return;
  }

  container.innerHTML = `${tabsHtml}<div class="dash-overview">${buildOverviewTopHtml(projects, dataMap, timesMap)}${buildOverviewHtml(projects, options)}</div>`;
  container.querySelectorAll('.dashboard-view-tab').forEach(btn => {
    btn.addEventListener('click', () => { setView(OVERVIEW_KEY, btn.dataset.view); renderOverview(container, projects, options); });
  });

  container.querySelectorAll('.dash-todo-item[data-project-index]').forEach(item => {
    item.addEventListener('click', () => onCardClick?.(parseInt(item.dataset.projectIndex, 10)));
  });
  container.querySelectorAll('.dash-overview [data-action="connect-github"]').forEach(btn => {
    btn.addEventListener('click', () => {
      require('../ui/components/GitHubConnectModal').connectGitHub({ reconnect: btn.dataset.expired === 'true' });
    });
  });

  // Costs come from the transcripts and land after the first paint.
  const costs = Brief.loadAllProjectsCost();
  if (costs.pending) {
    costs.ready.then(() => {
      if (_overviewRenders.get(container) === token && container.querySelector('.dash-overview')) {
        renderOverview(container, projects, options);
      }
    }, () => {});
  }

  // Attach click handlers
  container.querySelectorAll('.overview-card').forEach(card => {
    card.addEventListener('click', () => {
      const index = parseInt(card.dataset.projectIndex);
      if (onCardClick) onCardClick(index);
    });
  });

  if (!firstPaint) return;
  // Animate cards in
  const cards = container.querySelectorAll('.overview-card');
  cards.forEach((card, i) => {
    card.style.opacity = '0';
    card.style.transform = 'translateY(8px)';
    card.style.transition = 'opacity 200ms ease, transform 200ms ease';
    setTimeout(() => {
      card.style.opacity = '1';
      card.style.transform = 'translateY(0)';
    }, 30 + i * 40);
  });
}

// ==================== WORKFLOW POLLING ====================
let _workflowPollingTimer = null;
const WORKFLOW_POLL_INTERVAL = 30000; // 30 seconds

function startWorkflowPolling(remoteUrl, projectId) {
  stopWorkflowPolling();
  _workflowPollingTimer = setInterval(async () => {
    try {
      const result = await api.github.workflowRuns(remoteUrl);
      if (!result?.runs?.length) { stopWorkflowPolling(); return; }

      const hasInProgress = result.runs.some(r => r.status === 'in_progress' || r.status === 'queued');

      // Update DOM in-place
      const container = document.getElementById('project-content');
      if (container) {
        const section = container.querySelector('.workflow-runs-section');
        if (section) {
          const newHtml = buildWorkflowRunsHtml(result);
          if (newHtml) {
            const tmp = document.createElement('div');
            tmp.innerHTML = newHtml;
            const newSection = tmp.firstElementChild;
            section.replaceWith(newSection);
            // Re-bind click handlers
            newSection.querySelectorAll('.workflow-run-item').forEach(item => {
              if (item.dataset.url) {
                item.style.cursor = 'pointer';
                item.addEventListener('click', () => api.dialog.openExternal(item.dataset.url));
              }
            });
            // Re-bind dispatch button
            const dispatchBtn = newSection.querySelector('.workflow-dispatch-btn');
            if (dispatchBtn) {
              dispatchBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                showWorkflowDispatchModal(remoteUrl);
              });
            }
          }
        }
      }

      if (!hasInProgress) stopWorkflowPolling();
    } catch (e) {
      console.error('[Dashboard] Workflow polling error:', e);
    }
  }, WORKFLOW_POLL_INTERVAL);
}

function stopWorkflowPolling() {
  if (_workflowPollingTimer) {
    clearInterval(_workflowPollingTimer);
    _workflowPollingTimer = null;
  }
}

// ==================== WORKFLOW DISPATCH MODAL ====================
async function showWorkflowDispatchModal(remoteUrl) {
  const modal = createModal({
    title: t('github.runWorkflow') || 'Run workflow',
    size: 'small',
    content: `
      <div class="workflow-dispatch-form">
        <div class="settings-row" style="margin-bottom: 12px;">
          <label style="display: block; margin-bottom: 4px; color: var(--text-secondary); font-size: var(--font-sm);">${t('github.selectWorkflow') || 'Select workflow'}</label>
          <select id="dispatch-workflow-select" class="git-pr-select" style="width: 100%;">
            <option value="">${t('common.loading') || 'Loading...'}</option>
          </select>
        </div>
        <div class="settings-row" style="margin-bottom: 12px;">
          <label style="display: block; margin-bottom: 4px; color: var(--text-secondary); font-size: var(--font-sm);">${t('github.workflowRef') || 'Branch'}</label>
          <input type="text" id="dispatch-workflow-ref" class="git-pr-input" placeholder="main" style="width: 100%;" />
        </div>
        <button id="dispatch-workflow-btn" class="git-pr-create-btn" style="width: 100%;">${t('github.dispatchWorkflow') || 'Dispatch'}</button>
      </div>
    `
  });

  showModal(modal);

  // Load workflows
  try {
    const result = await api.github.workflows({ remoteUrl });
    const select = document.getElementById('dispatch-workflow-select');
    if (!select) return;
    if (result.workflows && result.workflows.length > 0) {
      select.innerHTML = result.workflows.map(w =>
        `<option value="${w.id}">${escapeHtml(w.name)}</option>`
      ).join('');
    } else {
      select.innerHTML = `<option value="">${t('github.noWorkflows') || 'No workflows found'}</option>`;
    }
  } catch (e) {
    console.error('[Dashboard] Error loading workflows:', e);
  }

  // Pre-fill branch from current project
  const refInput = document.getElementById('dispatch-workflow-ref');
  try {
    const openedId = projectsState.get().openedProjectId;
    if (openedId) {
      const project = getProject(openedId);
      if (project?.path) {
        const gitInfo = await api.git.infoFull(project.path);
        if (gitInfo?.branch && refInput) {
          refInput.value = gitInfo.branch;
        }
      }
    }
  } catch (e) { /* ignore */ }

  // Dispatch button handler
  const dispatchBtn = document.getElementById('dispatch-workflow-btn');
  if (dispatchBtn) {
    dispatchBtn.addEventListener('click', async () => {
      const select = document.getElementById('dispatch-workflow-select');
      const workflowId = select?.value;
      const ref = refInput?.value?.trim();
      if (!workflowId || !ref) return;

      dispatchBtn.disabled = true;
      dispatchBtn.textContent = '...';
      try {
        const result = await api.github.dispatchWorkflow({ remoteUrl, workflowId: parseInt(workflowId), ref });
        if (result.success) {
          closeModal(modal);
          const { showToast } = require('../ui/components/Toast');
          showToast({ type: 'success', message: t('github.workflowDispatched') || 'Workflow dispatched successfully' });
          // Refresh workflow runs after a short delay
          setTimeout(async () => {
            const openedId = projectsState.get().openedProjectId;
            if (openedId) invalidateCache(openedId);
          }, 2000);
        } else {
          const { showToast } = require('../ui/components/Toast');
          showToast({ type: 'error', message: result.error || 'Dispatch failed' });
          dispatchBtn.disabled = false;
          dispatchBtn.textContent = t('github.dispatchWorkflow') || 'Dispatch';
        }
      } catch (e) {
        const { showToast } = require('../ui/components/Toast');
        showToast({ type: 'error', message: e.message });
        dispatchBtn.disabled = false;
        dispatchBtn.textContent = t('github.dispatchWorkflow') || 'Dispatch';
      }
    });
  }
}

// ==================== RATE LIMIT LISTENER ====================
let _rateLimitListenerSetup = false;
function setupRateLimitListener() {
  if (_rateLimitListenerSetup) return;
  _rateLimitListenerSetup = true;
  api.github.onRateLimitUpdate((state) => {
    const { showToast } = require('../ui/components/Toast');
    if (state.remaining === 0) {
      const resetDate = new Date(state.reset * 1000);
      const resetTime = resetDate.toLocaleTimeString();
      showToast({
        type: 'error',
        message: t('github.rateLimitExhausted', { time: resetTime }) || `GitHub API rate limit reached. Resets at ${resetTime}.`,
        duration: 10000,
      });
    } else if (state.remaining !== null && state.remaining < 10) {
      const nowSec = Math.floor(Date.now() / 1000);
      const minutes = Math.max(1, Math.ceil((state.reset - nowSec) / 60));
      showToast({
        type: 'warning',
        message: t('github.rateLimitWarning', { remaining: state.remaining, minutes }) || `GitHub API: ${state.remaining} calls remaining (resets in ${minutes}min)`,
        duration: 5000,
      });
    }
  });
}

module.exports = {
  focusCockpit,
  // Tests of the Project and Projects pages open them by default, as they did
  // before the Cockpit came first.
  _setDefaultViews: (views) => Object.assign(_defaultViews, views),
  getGitInfo,
  getGitInfoFull,
  getProjectStats,
  loadDashboardData,
  loadLocalDashboardData,
  loadRemoteDashboardData,
  gitPull,
  gitPush,
  gitMergeAbort,
  isMergeInProgress,
  getMergeConflicts,
  getGitStatusQuick,
  getDashboardProjects,
  renderDashboard,
  cancelRender,
  renderOverview,
  formatNumber,
  getGitOperation,
  // Workflow polling & dispatch
  startWorkflowPolling,
  stopWorkflowPolling,
  showWorkflowDispatchModal,
  setupRateLimitListener,
  // Cache management
  getCachedData,
  isCacheValid,
  invalidateCache,
  clearAllCache,
  loadAllDiskCaches,
  preloadAllProjects,
  // Remote (SSH) projects
  detectRemoteProjectType,
  getDiskCachePath,
  cleanup() {
    if (_cacheCleanupInterval) {
      clearInterval(_cacheCleanupInterval);
      _cacheCleanupInterval = null;
    }
    if (_sessionRecapHandler) {
      window.removeEventListener('session-recap-updated', _sessionRecapHandler);
      _sessionRecapHandler = null;
    }
  },
};
