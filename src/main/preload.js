/**
 * Preload Script
 * Exposes IPC API to renderer with context isolation
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');
// Only Electron is available in this sandbox. All I/O stays behind guarded IPC.
const bootstrap = ipcRenderer.sendSync('renderer-bootstrap');
// contextBridge copies a thrown Error with its message and stack only: a
// custom property such as `code` never reaches the renderer. The code is
// therefore also written at the head of the message, the way Node words its
// own fs errors ("ENOENT: no such file..."), and the renderer reads it back
// with `errorCode()` from src/renderer/utils/fsErrors.js.
function unwrap(reply) {
  if (reply?.ok) return reply.value;
  const code = reply?.error?.code;
  let message = reply?.error?.message || 'Access denied';
  if (typeof code === 'string' && code && !message.startsWith(code + ':')) message = code + ': ' + message;
  throw Object.assign(new Error(message), { code });
}
function restore(method, value, args) {
  const entry = item => ({ ...item, isDirectory: () => item.directory, isFile: () => item.file });
  if (method === 'stat') return entry(value);
  if (method === 'readdir' && args[1]?.withFileTypes) return value.map(entry);
  return value;
}
const fileApi = { promises: {} };
for (const method of ['exists', 'readFile', 'writeFile', 'readdir', 'stat', 'mkdir', 'rm', 'copyFile', 'unlink', 'rename', 'access']) {
  fileApi[method + 'Sync'] = (...args) => restore(method, unwrap(ipcRenderer.sendSync('renderer-fs-sync', method, args)), args);
  if (method !== 'exists') fileApi.promises[method] = async (...args) => restore(method, unwrap(await ipcRenderer.invoke('renderer-fs', method, args)), args);
}
// Cache repeated pure path calculations; use the host's native path semantics
// for drive letters, UNC names and separators on every supported platform.
//
// This list must cover every path method the renderer actually calls, and it
// is duplicated in `src/main/utils/rendererFiles.js` because a sandboxed
// preload can only require electron, events, timers and url — it cannot pull a
// shared constant. `tests/security/rendererBridgeSurface.test.js` is what keeps
// the two halves and the renderer's real usage in agreement; extend it rather
// than trusting this comment.
const pathApi = { sep: bootstrap.sep }, pathCache = new Map();
for (const method of ['join', 'dirname', 'basename', 'relative', 'resolve', 'extname', 'normalize', 'isAbsolute']) {
  pathApi[method] = (...args) => {
    const key = JSON.stringify([method, args]);
    if (pathCache.has(key)) return pathCache.get(key);
    const value = unwrap(ipcRenderer.sendSync('renderer-path', method, args));
    if (pathCache.size >= 1024) pathCache.clear();
    pathCache.set(key, value);
    return value;
  };
}
contextBridge.exposeInMainWorld('electron_nodeModules', {
  path: pathApi, fs: fileApi, os: { homedir: () => bootstrap.homedir },
  process: { env: bootstrap.env, resourcesPath: bootstrap.resourcesPath, platform: bootstrap.platform },
  __dirname: bootstrap.appRoot
});

// Helper to create safe IPC listener that returns unsubscribe function.
//
// One ipcRenderer listener per channel, fanned out here to every subscriber.
// Each chat tab subscribes to the same handful of channels (chat-message,
// chat-task-update, issue-links-changed...), so attaching one ipcRenderer
// listener per subscriber tripped Node's MaxListenersExceededWarning as soon
// as eleven chat tabs were open, without anything leaking. A throwing
// subscriber is logged and no longer keeps the ones after it from running.
const channelSubscribers = new Map();
function createListener(channel) {
  return (callback) => {
    let subscribers = channelSubscribers.get(channel);
    if (!subscribers) {
      subscribers = new Set();
      channelSubscribers.set(channel, subscribers);
      ipcRenderer.on(channel, (event, ...args) => {
        for (const deliver of [...subscribers]) {
          if (!subscribers.has(deliver)) continue;
          try { deliver(...args); } catch (error) { console.error(`[preload] ${channel} listener failed:`, error); }
        }
      });
    }
    // A fresh wrapper per subscription, so the same callback subscribed twice
    // is delivered twice and unsubscribing one leaves the other, as before.
    const deliver = (...args) => callback(...args);
    subscribers.add(deliver);
    return () => { subscribers.delete(deliver); };
  };
}

// Expose protected API to renderer
contextBridge.exposeInMainWorld('electron_api', {
  operations: { cancel: id => ipcRenderer.invoke('operation-cancel', id), onProgress: createListener('operation-progress') },
  getPathForFile: file => webUtils.getPathForFile(file),
  // ==================== TERMINAL ====================
  terminal: {
    create: (params) => ipcRenderer.invoke('terminal-create', params),
    input: (params) => ipcRenderer.send('terminal-input', params),
    resize: (params) => ipcRenderer.send('terminal-resize', params),
    kill: (params) => ipcRenderer.send('terminal-kill', params),
    // Remote (SSH) tabs only: reopen one whose connection dropped, by its id.
    respawn: (params) => ipcRenderer.invoke('terminal-respawn', params),
    // Settings: the shells and terminal applications installed here.
    shellOptions: () => ipcRenderer.invoke('terminal-shell-options'),
    // The terminal application chosen in Settings, on a local folder.
    openExternal: (params) => ipcRenderer.invoke('terminal-open-external', params),
    onData: createListener('terminal-data'),
    onExit: createListener('terminal-exit'),
    // A remote tab's ssh exited 255: the connection was lost, the tab stays.
    onDisconnected: createListener('terminal-disconnected')
  },

  // ==================== GIT ====================
  git: {
    info: (projectPath) => ipcRenderer.invoke('git-info', projectPath),
    infoFull: (projectPath) => ipcRenderer.invoke('git-info-full', projectPath),
    availability: (force) => ipcRenderer.invoke('git-availability', { force: !!force }),
    statusQuick: (params) => ipcRenderer.invoke('git-status-quick', params),
    nestedRepos: (params) => ipcRenderer.invoke('git-nested-repos', params),
    statusDetailed: (params) => ipcRenderer.invoke('git-status-detailed', params),
    branches: (params) => ipcRenderer.invoke('git-branches', params),
    currentBranch: (params) => ipcRenderer.invoke('git-current-branch', params),
    sessionSummary: (params) => ipcRenderer.invoke('git-session-summary', params),
    sessionOverview: (params) => ipcRenderer.invoke('git-session-overview', params),
    mergeInProgress: (params) => ipcRenderer.invoke('git-merge-in-progress', params),
    mergeConflicts: (params) => ipcRenderer.invoke('git-merge-conflicts', params),
    pull: (params) => ipcRenderer.invoke('git-pull', params),
    push: (params) => ipcRenderer.invoke('git-push', params),
    pushBranch: (params) => ipcRenderer.invoke('git-push-branch', params),
    checkout: (params) => ipcRenderer.invoke('git-checkout', params),
    merge: (params) => ipcRenderer.invoke('git-merge', params),
    mergeAbort: (params) => ipcRenderer.invoke('git-merge-abort', params),
    mergeContinue: (params) => ipcRenderer.invoke('git-merge-continue', params),
    clone: (params) => ipcRenderer.invoke('git-clone', params),
    stageFiles: (params) => ipcRenderer.invoke('git-stage-files', params),
    commit: (params) => ipcRenderer.invoke('git-commit', params),
    generateCommitMessage: (params) => ipcRenderer.invoke('git-generate-commit-message', params),
    generateMultiCommit: (params) => ipcRenderer.invoke('git-generate-multi-commit', params),
    createBranch: (params) => ipcRenderer.invoke('git-create-branch', params),
    deleteBranch: (params) => ipcRenderer.invoke('git-delete-branch', params),
    commitHistory: (params) => ipcRenderer.invoke('git-commit-history', params),
    fileDiff: (params) => ipcRenderer.invoke('git-file-diff', params),
    commitDetail: (params) => ipcRenderer.invoke('git-commit-detail', params),
    cherryPick: (params) => ipcRenderer.invoke('git-cherry-pick', params),
    revert: (params) => ipcRenderer.invoke('git-revert', params),
    unstageFiles: (params) => ipcRenderer.invoke('git-unstage-files', params),
    stashApply: (params) => ipcRenderer.invoke('git-stash-apply', params),
    stashDrop: (params) => ipcRenderer.invoke('git-stash-drop', params),
    stashSave: (params) => ipcRenderer.invoke('git-stash-save', params),
    // Worktrees
    worktreeList: (params) => ipcRenderer.invoke('git-worktree-list', params),
    worktreeCreate: (params) => ipcRenderer.invoke('git-worktree-create', params),
    worktreeRemove: (params) => ipcRenderer.invoke('git-worktree-remove', params),
    worktreeLock: (params) => ipcRenderer.invoke('git-worktree-lock', params),
    worktreeUnlock: (params) => ipcRenderer.invoke('git-worktree-unlock', params),
    worktreePrune: (params) => ipcRenderer.invoke('git-worktree-prune', params),
    worktreeDetect: (params) => ipcRenderer.invoke('git-worktree-detect', params),
    worktreeDiff: (params) => ipcRenderer.invoke('git-worktree-diff', params),
    worktreeDiffStats: (params) => ipcRenderer.invoke('git-worktree-diff-stats', params),
    generateSessionRecap: (context) => ipcRenderer.invoke('git-generate-session-recap', context),
    generatePrDescription: (params) => ipcRenderer.invoke('git-generate-pr-description', params),
    // New git operations
    deleteRemoteBranch: (params) => ipcRenderer.invoke('git-delete-remote-branch', params),
    fetch: (params) => ipcRenderer.invoke('git-fetch', params),
    renameBranch: (params) => ipcRenderer.invoke('git-rename-branch', params),
    rebase: (params) => ipcRenderer.invoke('git-rebase', params),
    rebaseAbort: (params) => ipcRenderer.invoke('git-rebase-abort', params),
    rebaseContinue: (params) => ipcRenderer.invoke('git-rebase-continue', params),
    fileHistory: (params) => ipcRenderer.invoke('git-file-history', params),
    commitFileDiffs: (params) => ipcRenderer.invoke('git-commit-file-diffs', params),
    commitFileDiff: (params) => ipcRenderer.invoke('git-commit-file-diff', params),
    blame: (params) => ipcRenderer.invoke('git-blame', params),
    tagList: (params) => ipcRenderer.invoke('git-tag-list', params),
    tagCreate: (params) => ipcRenderer.invoke('git-tag-create', params),
    tagDelete: (params) => ipcRenderer.invoke('git-tag-delete', params),
    tagPush: (params) => ipcRenderer.invoke('git-tag-push', params),
    remotes: (params) => ipcRenderer.invoke('git-remotes', params),
    resolveConflict: (params) => ipcRenderer.invoke('git-resolve-conflict', params),
    branchOrphanCommits: (params) => ipcRenderer.invoke('git-branch-orphan-commits', params),
    // New git features
    discardFiles: (params) => ipcRenderer.invoke('git-discard-files', params),
    stashPop: (params) => ipcRenderer.invoke('git-stash-pop', params),
    stashShow: (params) => ipcRenderer.invoke('git-stash-show', params),
    commitAmend: (params) => ipcRenderer.invoke('git-commit-amend', params),
    rebaseInProgress: (params) => ipcRenderer.invoke('git-rebase-in-progress', params),
    reset: (params) => ipcRenderer.invoke('git-reset', params),
    searchHistory: (params) => ipcRenderer.invoke('git-search-history', params),
    remoteAdd: (params) => ipcRenderer.invoke('git-remote-add', params),
    remoteRemove: (params) => ipcRenderer.invoke('git-remote-remove', params),
  },

  // ==================== WEBAPP ====================
  webapp: {
    start: (params) => ipcRenderer.invoke('webapp-start', params),
    stop: (params) => ipcRenderer.invoke('webapp-stop', params),
    input: (params) => ipcRenderer.send('webapp-input', params),
    resize: (params) => ipcRenderer.send('webapp-resize', params),
    detectFramework: (params) => ipcRenderer.invoke('webapp-detect-framework', params),
    getPort: (params) => ipcRenderer.invoke('webapp-get-port', params),
    getAxeSource: () => ipcRenderer.invoke('webapp-get-axe-source'),
    onData: createListener('webapp-data'),
    onExit: createListener('webapp-exit'),
    onPortDetected: createListener('webapp-port-detected')
  },

  // ==================== FIVEM ====================
  fivem: {
    start: (params) => ipcRenderer.invoke('fivem-start', params),
    stop: (params) => ipcRenderer.invoke('fivem-stop', params),
    input: (params) => ipcRenderer.send('fivem-input', params),
    resize: (params) => ipcRenderer.send('fivem-resize', params),
    scanResources: (params) => ipcRenderer.invoke('fivem-scan-resources', params),
    resourceCommand: (params) => ipcRenderer.invoke('fivem-resource-command', params),
    createResource: (params) => ipcRenderer.invoke('fivem-create-resource', params),
    readManifest: (params) => ipcRenderer.invoke('fivem-read-manifest', params),
    writeManifest: (params) => ipcRenderer.invoke('fivem-write-manifest', params),
    onData: createListener('fivem-data'),
    onExit: createListener('fivem-exit')
  },

  // ==================== MINECRAFT ====================
  minecraft: {
    start: (params) => ipcRenderer.invoke('minecraft-start', params),
    stop: (params) => ipcRenderer.invoke('minecraft-stop', params),
    input: (params) => ipcRenderer.send('minecraft-input', params),
    resize: (params) => ipcRenderer.send('minecraft-resize', params),
    detect: (params) => ipcRenderer.invoke('minecraft-detect', params),
    getStatus: (params) => ipcRenderer.invoke('minecraft-get-status', params),
    onData: createListener('minecraft-data'),
    onExit: createListener('minecraft-exit'),
    onStatus: createListener('minecraft-status'),
    onPlayerCount: createListener('minecraft-playercount')
  },

  // ==================== DISCORD ====================
  discord: {
    start: (params) => ipcRenderer.invoke('discord-start', params),
    stop: (params) => ipcRenderer.invoke('discord-stop', params),
    input: (params) => ipcRenderer.send('discord-input', params),
    resize: (params) => ipcRenderer.send('discord-resize', params),
    detectLibrary: (params) => ipcRenderer.invoke('discord-detect-library', params),
    scanCommands: (params) => ipcRenderer.invoke('discord-scan-commands', params),
    onData: createListener('discord-data'),
    onExit: createListener('discord-exit'),
    onStatusChange: createListener('discord-status-change')
  },

  // ==================== PYTHON ====================
  python: {
    detectInfo: (params) => ipcRenderer.invoke('python-detect-info', params)
  },

  // ==================== API ====================
  api: {
    start: (params) => ipcRenderer.invoke('api-start', params),
    stop: (params) => ipcRenderer.invoke('api-stop', params),
    input: (params) => ipcRenderer.send('api-input', params),
    resize: (params) => ipcRenderer.send('api-resize', params),
    detectFramework: (params) => ipcRenderer.invoke('api-detect-framework', params),
    getPort: (params) => ipcRenderer.invoke('api-get-port', params),
    detectRoutes: (params) => ipcRenderer.invoke('api-detect-routes', params),
    onRequestProgress: createListener('api-request-progress'),
    cancelRequest: (requestId) => ipcRenderer.invoke('api-cancel-request', requestId),
    testRequest: (params) => ipcRenderer.invoke('api-test-request', params),
    onData: createListener('api-data'),
    onExit: createListener('api-exit'),
    onPortDetected: createListener('api-port-detected')
  },

  // ==================== MCP ====================
  mcp: {
    saveServer: (name, config) => ipcRenderer.invoke('mcp-save-server', { name, config }),
    saveConfig: (servers, knownIds) => ipcRenderer.invoke('mcp-save-config', servers, knownIds),
    start: (params) => ipcRenderer.invoke('mcp-start', params),
    stop: (params) => ipcRenderer.invoke('mcp-stop', params),
    onOutput: createListener('mcp-output'),
    onExit: createListener('mcp-exit')
  },

  // ==================== DIALOG & SYSTEM ====================
  dialog: {
    selectFolder: (options) => ipcRenderer.invoke('select-folder', options),
    selectFile: (params) => ipcRenderer.invoke('select-file', params),
    saveFileDialog: (params) => ipcRenderer.invoke('save-file-dialog', params),
    openInExplorer: (path) => ipcRenderer.send('open-in-explorer', path),
    openInEditor: (params) => ipcRenderer.invoke('open-in-editor', params),
    openExternal: (url) => ipcRenderer.send('open-external', url),
    watchFile: (filePath) => ipcRenderer.invoke('watch-file', filePath),
    unwatchFile: (filePath) => ipcRenderer.invoke('unwatch-file', filePath),
    onFileChanged: createListener('file-changed')
  },

  // ==================== EXPLORER FILE WATCHER ====================
  explorer: {
    startWatch: (projectPath) => ipcRenderer.send('explorer:watchDir', projectPath),
    stopWatch: () => ipcRenderer.send('explorer:stopWatch'),
    watchDir: (dirPath) => ipcRenderer.send('explorer:watchDir', dirPath),
    unwatchDir: (dirPath) => ipcRenderer.send('explorer:unwatchDir', dirPath),
    // Remote directories are polled only while the explorer is on screen.
    setVisible: (visible) => ipcRenderer.send('explorer:setVisible', visible === true),
    onChanges: createListener('explorer:changes'),
    onWatchLimitWarning: createListener('explorer:watchLimitWarning')
  },

  window: {
    minimize: () => ipcRenderer.send('window-minimize'),
    maximize: () => ipcRenderer.send('window-maximize'),
    close: () => ipcRenderer.send('window-close'),
    setTitle: (title) => ipcRenderer.send('set-window-title', title),
    onCtrlArrow: createListener('ctrl-arrow'),
    onCtrlTab: createListener('ctrl-tab'),
    setCtrlTabEnabled: (enabled) => ipcRenderer.send('set-ctrl-tab-enabled', enabled)
  },

  app: {
    quit: () => ipcRenderer.send('app-quit'),
    getVersion: () => ipcRenderer.invoke('get-app-version'),
    getLaunchAtStartup: () => ipcRenderer.invoke('get-launch-at-startup'),
    setLaunchAtStartup: (enabled) => ipcRenderer.invoke('set-launch-at-startup', enabled),
    installUpdate: () => ipcRenderer.send('update-install'),
    clipboardRead: () => ipcRenderer.invoke('clipboard-read'),
    clipboardWrite: (text) => ipcRenderer.invoke('clipboard-write', text),
    setBadgeCount: (count, label) => ipcRenderer.send('app-set-badge-count', count, label)
  },

  // ==================== NOTIFICATIONS ====================
  notification: {
    show: (params) => ipcRenderer.send('show-notification', params),
    onClicked: createListener('notification-clicked')
  },

  // ==================== GITHUB ====================
  github: {
    startAuth: () => ipcRenderer.invoke('github-start-auth'),
    openAuthUrl: (url) => ipcRenderer.invoke('github-open-auth-url', url),
    pollToken: (params) => ipcRenderer.invoke('github-poll-token', params),
    cancelAuth: () => ipcRenderer.invoke('github-cancel-auth'),
    authStatus: () => ipcRenderer.invoke('github-auth-status'),
    logout: () => ipcRenderer.invoke('github-logout'),
    setToken: (token) => ipcRenderer.invoke('github-set-token', token),
    workflowRuns: (remoteUrl) => ipcRenderer.invoke('github-workflow-runs', { remoteUrl }),
    workflowJobs: (remoteUrl, runId) => ipcRenderer.invoke('github-workflow-jobs', { remoteUrl, runId }),
    jobLogs: (remoteUrl, jobId) => ipcRenderer.invoke('github-job-logs', { remoteUrl, jobId }),
    pullRequests: (params) => ipcRenderer.invoke('github-pull-requests', params),
    createPR: (params) => ipcRenderer.invoke('github-create-pr', params),
    workflowRunsPaginated: (params) => ipcRenderer.invoke('github-workflow-runs-paginated', params),
    checkRuns: (params) => ipcRenderer.invoke('github-check-runs', params),
    mergePR: (params) => ipcRenderer.invoke('github-merge-pr', params),
    issues: (params) => ipcRenderer.invoke('github-issues', params),
    createIssue: (params) => ipcRenderer.invoke('github-create-issue', params),
    closeIssue: (params) => ipcRenderer.invoke('github-close-issue', params),
    // Rate limiting
    rateLimit: () => ipcRenderer.invoke('github-rate-limit'),
    onRateLimitUpdate: createListener('github-rate-limit-update'),
    // GitHub Enterprise config
    configure: (config) => ipcRenderer.invoke('github-configure', config),
    // PR Reviews
    prReviews: (params) => ipcRenderer.invoke('github-pr-reviews', params),
    createPRReview: (params) => ipcRenderer.invoke('github-create-pr-review', params),
    prComments: (params) => ipcRenderer.invoke('github-pr-comments', params),
    // Workflow dispatch
    workflows: (params) => ipcRenderer.invoke('github-workflows', params),
    dispatchWorkflow: (params) => ipcRenderer.invoke('github-dispatch-workflow', params),
    // Repo browser
    listRepos: (params) => ipcRenderer.invoke('github-list-repos', params),
  },

  // ==================== MCP REGISTRY ====================
  mcpRegistry: {
    browse: (limit, cursor) => ipcRenderer.invoke('mcp-registry-browse', { limit, cursor }),
    search: (query, limit) => ipcRenderer.invoke('mcp-registry-search', { query, limit }),
    detail: (name) => ipcRenderer.invoke('mcp-registry-detail', { name }),
  },

  // ==================== PLUGINS ====================
  plugins: {
    installed: () => ipcRenderer.invoke('plugin-installed'),
    catalog: () => ipcRenderer.invoke('plugin-catalog'),
    marketplaces: () => ipcRenderer.invoke('plugin-marketplaces'),
    readme: (marketplace, pluginName) => ipcRenderer.invoke('plugin-readme', { marketplace, pluginName }),
    install: (marketplace, pluginName) => ipcRenderer.invoke('plugin-install', { marketplace, pluginName }),
    uninstall: (pluginKey) => ipcRenderer.invoke('plugin-uninstall', { pluginKey }),
    addMarketplace: (url) => ipcRenderer.invoke('plugin-add-marketplace', { url }),
    checkUpdates: () => ipcRenderer.invoke('plugin-check-updates')
  },

  // ==================== MARKETPLACE ====================
  marketplace: {
    search: (query, limit) => ipcRenderer.invoke('marketplace-search', { query, limit }),
    featured: (limit) => ipcRenderer.invoke('marketplace-featured', { limit }),
    readme: (source, skillId) => ipcRenderer.invoke('marketplace-readme', { source, skillId }),
    install: (skill) => ipcRenderer.invoke('marketplace-install', { skill }),
    uninstall: (skillId) => ipcRenderer.invoke('marketplace-uninstall', { skillId }),
    installed: () => ipcRenderer.invoke('marketplace-installed'),
    checkUpdates: () => ipcRenderer.invoke('marketplace-check-updates')
  },

  // ==================== WORKSPACE ====================
  workspace: {
    list: () => ipcRenderer.invoke('workspace-list'),
    overview: (workspaceId) => ipcRenderer.invoke('workspace-overview', { workspaceId }),
    searchDocs: (params) => ipcRenderer.invoke('workspace-search-docs', params),
    readDoc: (params) => ipcRenderer.invoke('workspace-read-doc', params),
    writeDoc: (params) => ipcRenderer.invoke('workspace-write-doc', params),
    createDoc: (params) => ipcRenderer.invoke('workspace-create-doc', params),
    deleteDoc: (params) => ipcRenderer.invoke('workspace-delete-doc', params),
  },

  // ==================== PROJECT TYPE EXTENSIONS ====================
  // Declarative only — an extension is data this bridge carries, never code it
  // loads. See design/project-type-extensions.md.
  projectTypes: {
    listExtensions: () => ipcRenderer.invoke('project-types:list-extensions'),
    ensureDir: () => ipcRenderer.invoke('project-types:ensure-dir'),
  },

  // ==================== SSH (remote projects) ====================
  // Every call names a host by profile id; main reads host, user, port and
  // options from its own remote-hosts.json. See design/remote-ssh.md.
  ssh: {
    listProfiles: () => ipcRenderer.invoke('ssh-profiles-list'),
    saveProfile: (profile) => ipcRenderer.invoke('ssh-profile-save', profile),
    deleteProfile: (profileId) => ipcRenderer.invoke('ssh-profile-delete', { profileId }),
    testProfile: (profileId) => ipcRenderer.invoke('ssh-profile-test', { profileId }),
    pickIdentityFile: () => ipcRenderer.invoke('ssh-pick-identity-file'),
    verifyHost: (profileId) => ipcRenderer.invoke('ssh-verify-host', { profileId }),
    connect: (profileId) => ipcRenderer.invoke('ssh-connect', { profileId }),
    disconnect: (profileId) => ipcRenderer.invoke('ssh-disconnect', { profileId }),
    status: (profileId) => ipcRenderer.invoke('ssh-status', { profileId }),
    networkOnline: () => ipcRenderer.send('ssh-network-online'),
    browse: (profileId, path) => ipcRenderer.invoke('ssh-browse', { profileId, path }),
    mkdir: (profileId, path) => ipcRenderer.invoke('ssh-mkdir', { profileId, path }),
    init: (profileId, path) => ipcRenderer.invoke('ssh-init', { profileId, path }),
    clone: (params) => ipcRenderer.invoke('ssh-clone', params),
    // Remote project files, async only: `{ op, path, ... }` with paths as
    // ssh-remote:// URIs, authorised in main (src/renderer/utils/projectFs.js
    // is the renderer side).
    fs: (request) => ipcRenderer.invoke('ssh-fs', request),
    onStatusChanged: createListener('ssh-status-changed'),
  },

  // ==================== KNOWLEDGE (global memory) ====================
  vault: {
    status: (opts) => ipcRenderer.invoke('vault-status', opts || {}),
    known: () => ipcRenderer.invoke('vault-known'),
    connect: (knownId) => ipcRenderer.invoke('vault-connect', knownId ? { knownId } : {}),
    disconnect: () => ipcRenderer.invoke('vault-disconnect'),
    setOptions: (opts) => ipcRenderer.invoke('vault-set-options', opts),
    search: (query, opts) => ipcRenderer.invoke('vault-search', { query, ...(opts || {}) }),
    read: (path) => ipcRenderer.invoke('vault-read', { path }),
    resolve: (target, from) => ipcRenderer.invoke('vault-resolve', { target, from }),
    appendDaily: (text, heading) => ipcRenderer.invoke('vault-append-daily', { text, heading }),
    createNote: (params) => ipcRenderer.invoke('vault-create-note', params),
    openInObsidian: (path) => ipcRenderer.invoke('vault-open-in-obsidian', { path }),
    reveal: () => ipcRenderer.invoke('vault-reveal'),
  },
  knowledge: {
    list: () => ipcRenderer.invoke('knowledge-list'),
    get: (ref) => ipcRenderer.invoke('knowledge-get', { ref }),
    write: (params) => ipcRenderer.invoke('knowledge-write', params),
    delete: (ref) => ipcRenderer.invoke('knowledge-delete', { ref }),
    setPinned: (ref, pinned) => ipcRenderer.invoke('knowledge-set-pinned', { ref, pinned }),
    setEnabled: (enabled) => ipcRenderer.invoke('knowledge-set-enabled', { enabled }),
    search: (query) => ipcRenderer.invoke('knowledge-search', { query }),
    preview: () => ipcRenderer.invoke('knowledge-preview'),
    sync: () => ipcRenderer.invoke('knowledge-sync'),
  },

  // ==================== ARTIFACTS ====================
  artifacts: {
    list: (options) => ipcRenderer.invoke('artifacts-list', options || {}),
    get: (id) => ipcRenderer.invoke('artifacts-get', { id }),
    versions: (groupKey) => ipcRenderer.invoke('artifacts-versions', { groupKey }),
    save: (artifact) => ipcRenderer.invoke('artifacts-save', artifact),
    saveMany: (artifacts) => ipcRenderer.invoke('artifacts-save-many', { artifacts }),
    delete: (id) => ipcRenderer.invoke('artifacts-delete', { id }),
    deleteWhere: (filter) => ipcRenderer.invoke('artifacts-delete-where', filter),
    stats: () => ipcRenderer.invoke('artifacts-stats'),
    // Fired after any mutation, including ones made by the MCP tools.
    onChanged: (callback) => {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on('artifacts-changed', handler);
      return () => ipcRenderer.removeListener('artifacts-changed', handler);
    },
  },

  // ==================== PROJECT ====================
  project: {
    initGit: params => ipcRenderer.invoke('project-init-git', params),
    scaffold: params => ipcRenderer.invoke('project-scaffold', params),
    scanTodos: (projectPath) => ipcRenderer.invoke('scan-todos', projectPath),
    stats: (projectPath) => ipcRenderer.invoke('project-stats', projectPath),
    onQuickActionRun: createListener('quickaction:run'),
    onQuickActionChanged: createListener('quickaction:changed'),
    onProjectsChanged: createListener('mcp-project:changed'),
    onProjectOpen: createListener('mcp-project:open'),
  },

  // ==================== CLAUDE ====================
  claude: {
    // Archived sessions are left out unless `{ includeArchived: true }`
    sessions: (projectPath, options) => ipcRenderer.invoke('claude-sessions', projectPath, { includeArchived: !!options?.includeArchived }),
    // `{ sessions, disconnected, host }`: what a remote project's views need to
    // say "history lives on <host>" instead of showing an empty list
    sessionListing: (projectPath, options) => ipcRenderer.invoke('claude-sessions', projectPath, { withStatus: true, includeArchived: !!options?.includeArchived }),
    sessionReplay: (params) => ipcRenderer.invoke('claude-session-replay', params),
    sessionChanges: (params) => ipcRenderer.invoke('claude-session-changes', params),
    deleteSession: (params) => ipcRenderer.invoke('claude-delete-session', params),
    // { projectPath, sessionId, archived } -> { success, archived } or { success: false, code?, error, disconnected? }
    setSessionArchived: (params) => ipcRenderer.invoke('claude-set-session-archived', params),
    exportSession: (params) => ipcRenderer.invoke('claude-export-session', params),
    moveSession: (params) => ipcRenderer.invoke('claude-move-session', params),
    sessionBrief: (params) => ipcRenderer.invoke('claude-session-brief', params),
    generateSessionBrief: (params) => ipcRenderer.invoke('claude-session-brief-generate', params),
    // Folders Claude Code was already used in here: { success, folders: [{ path, name, lastActivity, sessionCount }] }
    discoverProjects: (exclude) => ipcRenderer.invoke('claude-discover-projects', { exclude }),
    // Sessions on claude.ai/code: { ok, sessions, truncated, repos, links } or { ok: false, reason, repos, links }.
    // `repos` maps each given local project path to the GitHub repositories it is a checkout of;
    // `links` maps a cloud session already brought over to its local copy.
    cloudSessions: (params) => ipcRenderer.invoke('claude-cloud-sessions', params),
    // { ok, ids, fresh }: a project's local transcripts, and those not in `exclude`
    cloudLocalSessions: (params) => ipcRenderer.invoke('claude-cloud-local-sessions', params),
    // Remember the local copy of a claude.ai session: { cloudId, localSessionId, projectPath }
    linkCloudSession: (params) => ipcRenderer.invoke('claude-cloud-link', params)
  },

  // ==================== ACCOUNTS (multi Claude OAuth) ====================
  accounts: {
    list: () => ipcRenderer.invoke('accounts-list'),
    usage: (maxAgeMs, force) => ipcRenderer.invoke('accounts-usage', { maxAgeMs, force }),
    capture: (name) => ipcRenderer.invoke('accounts-capture', { name }),
    login: (name) => ipcRenderer.invoke('accounts-login-start', { name }),
    reconnect: (id) => ipcRenderer.invoke('accounts-login-start', { reconnectId: id }),
    loginCode: (code) => ipcRenderer.invoke('accounts-login-code', { code }),
    loginCancel: () => ipcRenderer.invoke('accounts-login-cancel'),
    onLoginProgress: createListener('accounts-login-progress'),
    switch: (id) => ipcRenderer.invoke('accounts-switch', { id }),
    setDefault: (id) => ipcRenderer.invoke('accounts-set-default', { id }),
    setColor: (id, color) => ipcRenderer.invoke('accounts-update', { id, color }),
    rename: (id, name) => ipcRenderer.invoke('accounts-rename', { id, name }),
    remove: (id) => ipcRenderer.invoke('accounts-remove', { id }),
    automationsUsing: (id) => ipcRenderer.invoke('accounts-automations', { id }),
    syncActive: () => ipcRenderer.invoke('accounts-sync-active'),
    onChanged: createListener('accounts-changed')
  },

  // ==================== CHAT (Agent SDK) ====================
  // Claude in Chrome: drive the user's browser through the official extension.
  chrome: {
    status: (params) => ipcRenderer.invoke('chrome-status', params || {}),
    installHost: () => ipcRenderer.invoke('chrome-install-host'),
    removeHost: () => ipcRenderer.invoke('chrome-remove-host'),
    openStore: () => ipcRenderer.invoke('chrome-open-store')
  },

  chat: {
    start: (params) => ipcRenderer.invoke('chat-start', params),
    send: (params) => ipcRenderer.invoke('chat-send', params),
    close: (params) => ipcRenderer.send('chat-close', params),
    interrupt: (params) => ipcRenderer.send('chat-interrupt', params),
    respondPermission: (params) => ipcRenderer.invoke('chat-permission-response', params),
    alwaysAllow: (params) => ipcRenderer.send('chat-always-allow', params),
    setModel: (params) => ipcRenderer.invoke('chat-set-model', params),
    setEffort: (params) => ipcRenderer.invoke('chat-set-effort', params),
    setPermissionMode: (params) => ipcRenderer.invoke('chat-set-permission-mode', params),
    modelCatalog: (params) => ipcRenderer.invoke('chat-model-catalog', params || {}),
    modelAccess: (params) => ipcRenderer.invoke('chat-model-access', params || {}),
    apiReachable: () => ipcRenderer.invoke('chat-api-reachable'),
    onModelCatalogChanged: createListener('chat-model-catalog-changed'),
    onMessage: createListener('chat-message'),
    onError: createListener('chat-error'),
    onAccountLimit: createListener('chat-account-limit'),
    prepareSwitchAccount: (params) => ipcRenderer.invoke('chat-prepare-switch-account', params),
    handoffSummary: (params) => ipcRenderer.invoke('chat-handoff-summary', params),
    onDone: createListener('chat-done'),
    onIdle: createListener('chat-idle'),
    onInitializing: createListener('chat-initializing'),
    onPermissionRequest: createListener('chat-permission-request'),
    onPermissionResolved: createListener('chat-permission-resolved'),
    // A topic's pilot (services/PilotReports.js): main asks whether a tab has
    // one to report to, and hands over what a session reported.
    onPilotChildQuery: createListener('chat-pilot-child-query'),
    answerPilotChild: (params) => ipcRenderer.invoke('chat-pilot-child-answer', params),
    // ...and whether a tab owes that pilot a word, where only the renderer knows.
    pilotOwes: (params) => ipcRenderer.invoke('chat-pilot-owes', params),
    onPilotReport: createListener('chat-pilot-report'),
    onForkRejected: createListener('chat-fork-rejected'),
    generateTabName: (params) => ipcRenderer.invoke('chat-generate-tab-name', params),
    loadHistory: (params) => ipcRenderer.invoke('chat-load-history', params),
    loadToolOutput: (params) => ipcRenderer.invoke('chat-tool-output', params),
    findMedia: (params) => ipcRenderer.invoke('chat-find-media', params),
    loadToolImage: (params) => ipcRenderer.invoke('chat-tool-image', params),
    loadSubagentHistory: (params) => ipcRenderer.invoke('chat-subagent-history', params),
    generateSkillAgent: (params) => ipcRenderer.invoke('chat-generate-skill-agent', params),
    cancelGeneration: (params) => ipcRenderer.send('chat-cancel-generation', params),
    onGenerationProgress: createListener('chat-generation-progress'),
    onGenerationComplete: createListener('chat-generation-complete'),
    enhancePrompt: (params) => ipcRenderer.invoke('chat-enhance-prompt', params),
    onPromptSuggestion: createListener('chat-prompt-suggestion'),
    rewindFiles: (params) => ipcRenderer.invoke('chat-rewind-files', params),
    getContextUsage: (params) => ipcRenderer.invoke('chat-get-context-usage', params),
    stopTask: (params) => ipcRenderer.invoke('chat-stop-task', params),
    onTaskUpdate: createListener('chat-task-update'),
    onBackgroundTasks: createListener('chat-background-tasks'),
    backgroundWork: (params) => ipcRenderer.invoke('chat-background-work', params),
    withdrawMessage: (params) => ipcRenderer.invoke('chat-withdraw-message', params),
    respondElicitation: (params) => ipcRenderer.send('chat-elicitation-response', params),
    onElicitationRequest: createListener('chat-elicitation-request'),
    reloadSkills: (params) => ipcRenderer.invoke('chat-reload-skills', params || {}),
    reloadPlugins: (params) => ipcRenderer.invoke('chat-reload-plugins', params || {}),
    reconnectMcp: (params) => ipcRenderer.invoke('chat-reconnect-mcp', params || {}),
    analyzeSession: (params) => ipcRenderer.invoke('chat-analyze-session', params),
    applyClaudeMd: (params) => ipcRenderer.invoke('claude-md-apply', params),
    analyzeSessionForWorkspace: (params) => ipcRenderer.invoke('workspace-analyze-session', params),
    analyzeProjectForWorkspace: (params) => ipcRenderer.invoke('workspace-analyze-project', params),
  },

  // ==================== HOOKS ====================
  hooks: {
    install: () => ipcRenderer.invoke('hooks-install'),
    remove: () => ipcRenderer.invoke('hooks-remove'),
    status: () => ipcRenderer.invoke('hooks-status'),
    verify: () => ipcRenderer.invoke('hooks-verify'),
    onEvent: createListener('hook-event'),
    resolvePermission: (requestId, decision) => ipcRenderer.send('hooks-resolve-permission', { requestId, decision })
  },

  // ==================== REMOTE CONTROL ====================
  remote: {
    getPin: () => ipcRenderer.invoke('remote:get-pin'),
    generatePin: () => ipcRenderer.invoke('remote:generate-pin'),
    getServerInfo: () => ipcRenderer.invoke('remote:get-server-info'),
    startServer: () => ipcRenderer.invoke('remote:start-server'),
    stopServer: () => ipcRenderer.invoke('remote:stop-server'),
    getClients: () => ipcRenderer.invoke('remote:get-clients'),
    disconnectClient: (params) => ipcRenderer.invoke('remote:disconnect-client', params),
    onUserMessage: createListener('remote:user-message'),
  },

  // ==================== CLAUDE REMOTE CONTROL ====================
  // Claude Code's Remote Control (claude.ai / mobile app). Distinct from
  // `remote` above, which is this app's own local-network PWA.
  remoteControl: {
    getStatus: () => ipcRenderer.invoke('remote-control:status'),
    disable: () => ipcRenderer.invoke('remote-control:disable'),
    // Per-chat-tab control: the footer button and the `/remote-control` command.
    enableSession: (sessionId) => ipcRenderer.invoke('remote-control:enable-session', { sessionId }),
    disableSession: (sessionId) => ipcRenderer.invoke('remote-control:disable-session', { sessionId }),
    getSessionStatus: (sessionId) => ipcRenderer.invoke('remote-control:session-status', { sessionId }),
    listSessions: () => ipcRenderer.invoke('remote-control:list-sessions'),
    onSessionStatus: createListener('remote-control:session-status-changed'),
  },

  // ==================== ERROR LOG ====================
  errorLog: {
    getEntries: (filters) => ipcRenderer.invoke('errorlog-get-entries', filters),
    getStats: () => ipcRenderer.invoke('errorlog-get-stats'),
    getPatterns: () => ipcRenderer.invoke('errorlog-get-patterns'),
    clear: () => ipcRenderer.invoke('errorlog-clear'),
    export: () => ipcRenderer.invoke('errorlog-export'),
    log: (data) => ipcRenderer.send('errorlog-log', data),
    onEntry: createListener('errorlog:entry'),
    onPatternAlert: createListener('errorlog:pattern-alert'),
    onCleared: createListener('errorlog:cleared'),
  },

  // ==================== COST ====================
  cost: {
    getReport: (range) => ipcRenderer.invoke('cost-get-report', range),
    getAutomations: (range) => ipcRenderer.invoke('cost-get-automations', range),
    getQuota: (args) => ipcRenderer.invoke('cost-get-quota', args),
  },

  // ==================== TELEMETRY ====================
  telemetry: {
    getStatus: () => ipcRenderer.invoke('telemetry:get-status'),
  },

  // ==================== DISCORD RICH PRESENCE ====================
  discordRpc: {
    applySettings: (params) => ipcRenderer.invoke('discord-rpc:apply-settings', params),
    status: () => ipcRenderer.invoke('discord-rpc:status'),
  },

  // ==================== CLOUD ====================
  cloud: {
    ready: (legacyServer) => ipcRenderer.invoke('cloud:ready', legacyServer),
    getState: () => ipcRenderer.invoke('cloud:state'),
    signIn: (address) => ipcRenderer.invoke('cloud:sign-in', address),
    cancelSignIn: () => ipcRenderer.invoke('cloud:cancel-sign-in'),
    signInWithLink: (text) => ipcRenderer.invoke('cloud:sign-in-with-link', text),
    enterRecoveryKey: (text) => ipcRenderer.invoke('cloud:enter-recovery-key', text),
    getRecoveryKey: () => ipcRenderer.invoke('cloud:recovery-key'),
    createDeviceLink: () => ipcRenderer.invoke('cloud:device-link'),
    signOut: () => ipcRenderer.invoke('cloud:sign-out'),
    removeDevice: (id) => ipcRenderer.invoke('cloud:remove-device', id),
    deleteAccount: (password) => ipcRenderer.invoke('cloud:delete-account', password),
    manageBilling: () => ipcRenderer.invoke('cloud:billing'),
    refresh: () => ipcRenderer.invoke('cloud:refresh'),
    setPaused: (paused) => ipcRenderer.invoke('cloud:set-paused', paused),
    syncNow: () => ipcRenderer.invoke('cloud:sync-now'),
    settleDeletion: (params) => ipcRenderer.invoke('cloud:settle-deletion', params),
    getHistory: () => ipcRenderer.invoke('cloud:history'),
    restore: (n) => ipcRenderer.invoke('cloud:restore', n),
    getProjectsElsewhere: () => ipcRenderer.invoke('cloud:projects-elsewhere'),
    locateProject: (id) => ipcRenderer.invoke('cloud:locate-project', id),
    cloneProject: (id) => ipcRenderer.invoke('cloud:clone-project', id),
    hideProject: (id) => ipcRenderer.invoke('cloud:hide-project', id),
    settingsApplied: (id) => ipcRenderer.send('cloud:settings-applied', id),
    onChanged: createListener('cloud:changed'),
    onApplied: createListener('cloud:applied'),
    onApplySettings: createListener('cloud:apply-settings'),
    setDrivable: (allowed) => ipcRenderer.invoke('cloud:set-drivable', allowed),
  },

  // ==================== OTHER COMPUTERS ====================
  peer: {
    up: () => ipcRenderer.invoke('peer:up'),
    request: (deviceId, op, args) => ipcRenderer.invoke('peer:request', { deviceId, op, args }),
    onEvent: createListener('peer:event'),
    pushTabs: (tabs) => ipcRenderer.send('peer:tabs', tabs),
    onCommand: createListener('peer:command'),
    commandDone: (answer) => ipcRenderer.send('peer:command-done', answer),
  },

  // ==================== USAGE ====================
  usage: {
    getData: (accountId = null) => ipcRenderer.invoke('get-usage-data', accountId),
    refresh: (accountId = null, force = false) => ipcRenderer.invoke('refresh-usage', accountId, force),
    setFocus: (accountId = null) => ipcRenderer.invoke('set-usage-focus', accountId),
    startMonitor: (intervalMs) => ipcRenderer.invoke('start-usage-monitor', intervalMs),
    stopMonitor: () => ipcRenderer.invoke('stop-usage-monitor'),
    onDataUpdated: (callback) => ipcRenderer.on('usage-data-updated', (event, data) => callback(data)),
    onLimitReached: createListener('usage-limit-reached')
  },

  // ==================== QUICK PICKER ====================
  quickPicker: {
    select: (project) => ipcRenderer.send('quick-pick-select', project),
    close: () => ipcRenderer.send('quick-pick-close'),
    onReloadProjects: createListener('reload-projects'),
    onOpenProject: createListener('open-project'),
    onNavigateTab: createListener('navigate-to-tab')
  },

  // ==================== TRAY ====================
  tray: {
    updateAccentColor: (color) => ipcRenderer.send('update-accent-color', color),
    onOpenTerminal: createListener('open-terminal-current-project'),
    onShowSessions: createListener('show-sessions-panel'),
    onOpenNewWorktree: createListener('open-new-worktree'),
    onOpenQuickPicker: createListener('open-quick-picker'),
    updateGlobalShortcuts: (payload) => ipcRenderer.send('update-global-shortcuts', payload)
  },

  // ==================== UPDATES ====================
  updates: {
    onStatus: createListener('update-status'),
    checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
    releaseNotes: (version) => ipcRenderer.invoke('get-release-notes', version)
  },

  // ==================== SETUP WIZARD ====================
  setupWizard: {
    complete: (settings) => ipcRenderer.invoke('setup-wizard-complete', settings),
    skip: () => ipcRenderer.send('setup-wizard-skip'),
    rerun: () => ipcRenderer.send('setup-wizard-rerun'),
    claudeCodeStatus: () => ipcRenderer.invoke('setup-claude-code-status'),
    installClaudeCode: () => ipcRenderer.invoke('setup-claude-code-install'),
    onClaudeCodeProgress: createListener('setup-claude-code-progress'),
    // Emitted by main after the wizard is re-run from the settings panel,
    // with the settings it just persisted to settings.json
    onSettingsChanged: createListener('settings-changed-externally')
  },

  // ==================== APP LIFECYCLE ====================
  lifecycle: {
    onWillQuit: createListener('app-will-quit'),
    // Main stopped runaway processes a Claude session left behind (OrphanReaper)
    onOrphansReaped: createListener('orphan-reaper:reaped')
  },

  // ==================== DATABASE ====================
  database: {
    secureBackups: () => ipcRenderer.invoke('database-secure-backups'),
    backupStatus: () => ipcRenderer.invoke('database-backup-status'),
    recoverBackup: () => ipcRenderer.invoke('database-recover-backup'),
    exportTable: params => ipcRenderer.invoke('database-export', params),
    testConnection:  (config)  => ipcRenderer.invoke('database-test-connection', config),
    connect:         (params)  => ipcRenderer.invoke('database-connect', params),
    disconnect:      (params)  => ipcRenderer.invoke('database-disconnect', params),
    getSchema:       (params)  => ipcRenderer.invoke('database-get-schema', params),
    executeQuery:    (params)  => ipcRenderer.invoke('database-execute-query', params),
    redis:           (params)  => ipcRenderer.invoke('database-redis', params),
    detect:         (params)  => ipcRenderer.invoke('database-detect', params),
    saveConnections: (params)  => ipcRenderer.invoke('database-save-connections', params),
    loadConnections: ()        => ipcRenderer.invoke('database-load-connections'),
    refreshMcp:      ()        => ipcRenderer.invoke('database-refresh-mcp'),
    getCredential:   (params)  => ipcRenderer.invoke('database-get-credential', params),
    setCredential:   (params)  => ipcRenderer.invoke('database-set-credential', params),
  },

  // ==================== TIME TRACKING ====================
  time: {
    getStats: (config) => ipcRenderer.invoke('time:get-stats', config),
  },

  // ==================== ISSUE TRACKERS ====================
  // Ticket providers (Linear, GitHub...). A key crosses the bridge once, into
  // `connect`; nothing on this side ever receives one back, only a masked form.
  issueTrackers: {
    providers: () => ipcRenderer.invoke('issue-trackers:providers'),
    connections: () => ipcRenderer.invoke('issue-trackers:connections'),
    connect: (provider, secret) => ipcRenderer.invoke('issue-trackers:connect', provider, secret),
    // The account the app is already signed in to: whether there is one, and connecting with it.
    appAccount: (provider) => ipcRenderer.invoke('issue-trackers:app-account', provider),
    connectAppAccount: (provider) => ipcRenderer.invoke('issue-trackers:connect-app-account', provider),
    disconnect: (connectionId) => ipcRenderer.invoke('issue-trackers:disconnect', connectionId),
    test: (connectionId) => ipcRenderer.invoke('issue-trackers:test', connectionId),
    metadata: (connectionId, opts) => ipcRenderer.invoke('issue-trackers:metadata', connectionId, opts),
    listIssues: (connectionId, query, cursor) => ipcRenderer.invoke('issue-trackers:list-issues', connectionId, query, cursor),
    getIssue: (connectionId, key) => ipcRenderer.invoke('issue-trackers:get-issue', connectionId, key),
    updateIssue: (connectionId, key, patch) => ipcRenderer.invoke('issue-trackers:update-issue', connectionId, key, patch),
    addComment: (connectionId, key, body) => ipcRenderer.invoke('issue-trackers:add-comment', connectionId, key, body),
    createIssue: (connectionId, input) => ipcRenderer.invoke('issue-trackers:create-issue', connectionId, input),
    // A tracker connected, disconnected or re-checked: what connections() said is stale.
    onConnectionsChanged: createListener('issue-trackers-changed'),
  },
  // Which tickets each Claude session works on (see IssueLinkService).
  issueLinks: {
    get: (sessionKey) => ipcRenderer.invoke('issue-links:get', sessionKey),
    link: (sessionKey, link, opts) => ipcRenderer.invoke('issue-links:link', sessionKey, link, opts),
    confirm: (sessionKey, refs) => ipcRenderer.invoke('issue-links:confirm', sessionKey, refs),
    dismiss: (sessionKey, refs) => ipcRenderer.invoke('issue-links:dismiss', sessionKey, refs),
    rekey: (from, to) => ipcRenderer.invoke('issue-links:rekey', from, to),
    copy: (from, to) => ipcRenderer.invoke('issue-links:copy', from, to),
    counts: () => ipcRenderer.invoke('issue-links:counts'),
    observeText: (sessionKey, text, source, evidence) => ipcRenderer.invoke('issue-links:observe-text', sessionKey, text, source, evidence),
    onChanged: createListener('issue-links-changed'),
  },

  // ==================== VOICE ====================
  // The renderer captures the microphone and sends raw PCM16 @ 16 kHz. The Groq
  // key stays in main and in the OS credential store: nothing here ever returns
  // it, only a masked form.
  // A region of the screen, drawn by the user (windows/CaptureWindow.js)
  capture: {
    region: (opts) => ipcRenderer.invoke('capture-region', opts),
    copy: (args) => ipcRenderer.invoke('capture-copy', args),
    onShortcut: createListener('capture:shortcut'),
  },

  voice: {
    transcribe: (pcmBuffer, opts) => ipcRenderer.invoke('voice:transcribe', pcmBuffer, opts),
    hasKey: () => ipcRenderer.invoke('voice:has-key'),
    setKey: (key) => ipcRenderer.invoke('voice:set-key', key),
    clearKey: () => ipcRenderer.invoke('voice:clear-key'),
    testKey: (key) => ipcRenderer.invoke('voice:test-key', key),
    models: () => ipcRenderer.invoke('voice:models'),
    onPushToTalk: createListener('voice:push-to-talk'),
    // Local engine: models downloaded and verified by main, served over ct-voice://
    localStatus: () => ipcRenderer.invoke('voice:local-status'),
    localDownload: (id) => ipcRenderer.invoke('voice:local-download', id),
    localCancel: (id) => ipcRenderer.invoke('voice:local-cancel', id),
    localRemove: (id) => ipcRenderer.invoke('voice:local-remove', id),
    onLocalProgress: createListener('voice:local-progress'),
  },

  // ==================== HTML PREVIEW ====================
  preview: {
    register: (html) => ipcRenderer.invoke('preview:register', html),
  },

  // ==================== PARALLEL TASKS ====================
  parallel: {
    startRun:    (p) => ipcRenderer.invoke('parallel-run-start', p),
    cancelRun:   (p) => ipcRenderer.invoke('parallel-run-cancel', p),
    confirmRun:  (p) => ipcRenderer.invoke('parallel-run-confirm', p),
    refineRun:   (p) => ipcRenderer.invoke('parallel-run-refine', p),
    cleanupRun:  (p) => ipcRenderer.invoke('parallel-run-cleanup', p),
    mergeRun:     (p) => ipcRenderer.invoke('parallel-merge-run', p),
    cancelMerge:  (p) => ipcRenderer.invoke('parallel-merge-cancel', p),
    removeHistory: (p) => ipcRenderer.invoke('parallel-history-remove', p),
    getHistory:  (p) => ipcRenderer.invoke('parallel-history', p),
    onRunStatus:  createListener('parallel-run-status'),
    onTaskUpdate: createListener('parallel-task-update'),
    onTaskOutput: createListener('parallel-task-output'),
  },

  // ==================== SESSION WAITS ====================
  // Conversations on hold until a date (shared/session-wait.js).
  sessionWait: {
    list: () => ipcRenderer.invoke('session-wait:list'),
    set: (args) => ipcRenderer.invoke('session-wait:set', args),
    update: (cliSessionId, patch) => ipcRenderer.invoke('session-wait:update', { cliSessionId, patch }),
    clear: (cliSessionId) => ipcRenderer.invoke('session-wait:clear', { cliSessionId }),
    rekey: (from, to) => ipcRenderer.invoke('session-wait:rekey', { from, to }),
    deleteCron: (id) => ipcRenderer.invoke('session-wait:cron-delete', { id }),
    cronFired: (id, dueAt) => ipcRenderer.invoke('session-wait:cron-fired', { id, dueAt }),
    onChanged: createListener('session-waits-changed'),
    onDue: createListener('session-wait-due'),
    onCronDue: createListener('session-cron-due'),
  },

  // Whether the user is away from this computer
  away: {
    get: () => ipcRenderer.invoke('away-get'),
    set: (on) => ipcRenderer.invoke('away-set', on),
    onChanged: createListener('away-changed'),
  },

  // ==================== CONVERSATION SEARCH ====================
  conversationSearch: {
    open: () => ipcRenderer.invoke('conversation-search:open'),
    // A project is named by its id, never a path
    query: ({ query, projectId, days } = {}) => ipcRenderer.invoke('conversation-search:query', { query, projectId, days }),
    onProgress: createListener('conversation-search:progress'),
  },

  // ==================== WORKFLOW AUTOMATION ====================
  workflow: {
    getTriggerStatuses: () => ipcRenderer.invoke('workflow-trigger-status'),
    retryTrigger: id => ipcRenderer.invoke('workflow-retry-trigger', { id }),
    onTriggerStatus: createListener('workflow-trigger-status'),
    // CRUD
    list:             ()             => ipcRenderer.invoke('workflow-list'),
    get:              (id)           => ipcRenderer.invoke('workflow-get', { id }),
    save:             (workflow)     => ipcRenderer.invoke('workflow-save', { workflow }),
    delete:           (id)           => ipcRenderer.invoke('workflow-delete', { id }),
    enable:           (id, enabled)  => ipcRenderer.invoke('workflow-enable', { id, enabled }),
    // Execution
    trigger:          (id, opts)     => ipcRenderer.invoke('workflow-trigger', { id, opts }),
    testNode:         (step, ctx)    => ipcRenderer.invoke('workflow-test-node', { step, ctx }),
    cancel:           (runId)        => ipcRenderer.invoke('workflow-cancel', { runId }),
    approveWait:      (runId, stepId, data) => ipcRenderer.invoke('workflow-approve-wait', { runId, stepId, data }),
    // History
    getRuns:          (workflowId, limit) => ipcRenderer.invoke('workflow-runs', { workflowId, limit }),
    getRecentRuns:    (limit)        => ipcRenderer.invoke('workflow-recent-runs', { limit }),
    clearAllRuns:     ()             => ipcRenderer.invoke('workflow-clear-runs'),
    getRun:           (runId)        => ipcRenderer.invoke('workflow-run-get', { runId }),
    getRunResult:     (runId)        => ipcRenderer.invoke('workflow-run-result', { runId }),
    getActiveRuns:    ()             => ipcRenderer.invoke('workflow-active-runs'),
    // Graph & utilities
    getDependencyGraph: ()           => ipcRenderer.invoke('workflow-dependency-graph'),
    validateCron:     (expr)         => ipcRenderer.invoke('workflow-validate-cron', { expr }),
    getNodeRegistry:  ()             => ipcRenderer.invoke('workflow:get-node-registry'),
    // Trigger event emitters (one-way notify from renderer)
    notifyProjectOpened: (payload)   => ipcRenderer.send('workflow-notify-project-opened', payload || {}),
    // Real-time event listeners
    onRunStart:       createListener('workflow-run-start'),
    onRunEnd:         createListener('workflow-run-end'),
    onRunQueued:      createListener('workflow-run-queued'),
    onStepUpdate:     createListener('workflow-step-update'),
    onAgentMessage:   createListener('workflow-agent-message'),
    onLoopProgress:   createListener('workflow-loop-progress'),
    onNotifyDesktop:  createListener('workflow-notify-desktop'),
    onListUpdated:    createListener('workflow-list-updated'),
    // Main -> renderer request to run a workflow (sent by the Quick Picker).
    // Distinct from `trigger` above: that one is an invoke (renderer -> main)
    // on the same channel name, this one only receives webContents.send().
    onQuickPickTrigger: createListener('workflow-trigger'),
  },

  // ==================== CONTROL TOWER ====================
  controlTower: {
    // Fired by main process when an MCP interrupt trigger is received
    onInterrupt: createListener('control-tower:interrupt'),
  },

  // ==================== MCP TERMINAL ====================
  mcpTerminal: {
    onCreate: createListener('mcp-terminal:create'),
    onSend: createListener('mcp-terminal:send'),
    onClose: createListener('mcp-terminal:close'),
  },

  // ==================== MCP TABS (orchestration layer) ====================
  // The renderer receives `mcp-tab:<action>` events from main and must write
  // a response JSON to `<dataDir>/tabs/responses/<requestId>.json` to complete
  // the request. Actions:
  //   Phase 1: create, send, close
  //   Phase 2: wait, wait_any, read, permission
  //   Phase 3: navigate (switch the active sidebar panel)
  mcpTab: {
    onCreate: createListener('mcp-tab:create'),
    onSend: createListener('mcp-tab:send'),
    onClose: createListener('mcp-tab:close'),
    onWait: createListener('mcp-tab:wait'),
    onWaitAny: createListener('mcp-tab:wait_any'),
    onRead: createListener('mcp-tab:read'),
    onPermission: createListener('mcp-tab:permission'),
    onNavigate: createListener('mcp-tab:navigate'),
    onUiState: createListener('mcp-tab:ui_state'),
  }
});
