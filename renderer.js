/**
 * Claude Terminal - Renderer Process
 * Main entry point - orchestrates all modules
 */

// With contextIsolation: true, we use the preload API
// The API is exposed via contextBridge in preload.js
const api = window.electron_api;
const { path, fs, process: nodeProcess, __dirname } = window.electron_nodeModules;
const { fileExists, fsp, ensureDirs } = require('./src/renderer/utils/fs-async');
const { matchesSessionQuery } = require('./src/renderer/utils/sessionSearch');
const nestedRepos = require('./src/renderer/utils/nestedRepos');
const { createTerminalTicketsButton } = require('./src/renderer/ui/components/terminal/ticketsButton');
const { applyNavigationMode, isSidebarNavigation, isProjectsPopoverOpen } = require('./src/renderer/ui/navigationMode');

document.body.classList.add(`platform-${nodeProcess.platform}`);

// Pause all CSS animations when window is hidden to reduce CPU usage
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('background-paused', document.hidden);
});

// macOS never reports the document hidden for a visible-but-unfocused window,
// so the class above misses the common case. This pauses the perpetual
// indicator animations (spinners, pulses, cursor) on blur — each one forces
// the compositor to produce frames whose cost scales with the whole DOM.
require('./src/renderer/services/IdleAnimationPauser').init();

// Import all modules from src/renderer
const {
  // Utils
  escapeHtml,
  applyAccentColor,
  ensureDirectories,
  dataDir,
  skillsDir,
  agentsDir,
  claudeSettingsFile,
  claudeConfigFile,

  // State
  projectsState,
  terminalsState,
  updateTerminal,
  settingsState,
  fivemState,
  contextMenuState,
  dragState,
  getFolder,
  getProject,
  getProjectIndex,
  loadProjects,
  saveProjects,
  loadSettings,
  saveSettings,
  saveSettingsImmediate,
  getSetting,
  setSetting,
  isNotificationsEnabled,
  toggleNotifications,
  createFolder,
  deleteFolder,
  renameFolder,
  renameProject,
  setSelectedProjectFilter,
  setOpenedProjectId,
  getProjectAccount,
  openProjectTab,
  closeProjectTab,
  getOpenProjects,
  generateProjectId,
  updateProject,
  checkMissingPaths,
  initializeState,

  // Core
  core,

  // Services
  services: { DashboardService, FivemService, TimeTrackingDashboard, GitTabService },

  // UI Components
  ProjectList,
  ProjectBar,
  TerminalManager,
  FileExplorer,
  showContextMenu,
  hideContextMenu,

  // Features
  initKeyboardShortcuts,
  registerShortcut,
  clearAllShortcuts,
  getKeyFromEvent,
  normalizeKey,
  openQuickPicker,

  // i18n
  t,
  initI18n,
  setLanguage,
  getCurrentLanguage,
  getAvailableLanguages,
  onLanguageChange,

  // Time Tracking
  getProjectTimes,
  getGlobalTimes,

  // Themes
  TERMINAL_THEMES,

  // Quick Actions
  QuickActions,

  // Error Log
  initErrorLogListeners
} = require('./src/renderer');

const registry = require('./src/project-types/registry');
const ThemeEngine = require('./src/renderer/ambience/ThemeEngine');
const { mergeTranslations } = require('./src/renderer/i18n');
const ModalComponent = require('./src/renderer/ui/components/Modal');
const WhatsNew = require('./src/renderer/ui/components/WhatsNew');
const { createFileLinkHistory } = require('./src/renderer/features/FileLinkHistory');
const { ticketForNewTab } = require('./src/renderer/features/mcpTabTicket');
const { messageForTab: sessionMessageFor } = require('./src/renderer/ui/components/chat/sessionMessages');
const { topicForSpawn, ledByForSpawn, ledByAfterMessage } = require('./src/renderer/ui/components/terminal/topics');
const Discovery = require('./src/renderer/services/discovery');
const { MemoryEditor, GitChangesPanel, ShortcutsManager, SettingsPanel, SkillsAgentsPanel, PluginsPanel, MarketplacePanel, McpPanel, CloudPanel, ConnectivityPanel, WorkspacePanel, ErrorLogPanel, FilesPanel, ArtifactsPanel, CostPanel } = require('./src/renderer/ui/panels');
// Not re-exported by the panels index: ConnectivityPanel embeds it as a sub-tab,
// but its polling lifecycle is driven from the tab registry below.
const RemotePanel = require('./src/renderer/ui/panels/RemotePanel');
// SSH remote projects (design/remote-ssh.md). Not the PWA "remote" above.
const RemoteProjectModal = require('./src/renderer/ui/components/RemoteProjectModal');
const { refuseForRemote } = require('./src/renderer/ui/components/RemoteHostBadge');
const { isRemoteProject, sameProject, can: remoteCan } = require('./src/shared/remote-capabilities');
const remotePathLib = require('./src/shared/remote-path');
const { remoteHostsState, onRemoteProjectOpened, getProjectHost } = require('./src/renderer/state/remoteHosts.state');

// ========== LAZILY-SPLIT PANELS ==========
//
// The five heaviest panels are kept out of the startup bundle. esbuild code
// splitting (`splitting: true` + `format: 'esm'` in scripts/build-renderer.js)
// gives each import() below a chunk of its own in dist/, fetched the first
// time its tab is opened. Together that is ~12k lines — DatabasePanel,
// WorkflowPanel (which drags in the graph engine, the 13 workflow fields and
// the 12 trigger types behind it), ControlTowerPanel, SessionReplayPanel and
// ParallelTaskPanel — that every session used to parse and evaluate at boot,
// including the sessions that never open any of those tabs.
//
// These are dynamic imports INSIDE the single esbuild graph rather than a
// standalone bundle per panel, and that distinction is the whole design. Each
// panel reaches src/renderer/state/*, the DI container and i18n transitively;
// bundling it on its own would hand every one of those a second live copy, so
// a subscription would fire on one copy while the UI reads the other.
// Splitting hoists the shared modules into shared chunks, evaluated once.
//
// They are dropped from src/renderer/ui/panels/index.js for the same reason a
// lazy require() would not have been enough: that index is CommonJS, so the
// require() is a side effect esbuild cannot shake out and the panel ships
// eagerly whether or not anything reads the binding.
const _LAZY_PANELS = {
  IssuesPanel: {
    root: 'tickets-panel-root',
    load: () => import('./src/renderer/ui/panels/IssuesPanel'),
    init: (P) => P.init({
      api,
      showToast,
      openSettings: (subTab) => _switchToSettingsTab(subTab),
      getProjects: () => {
        const s = projectsState.get();
        return { projects: s.projects || [], openedProjectId: s.openedProjectId || null };
      },
      startSession: (project, opts) => startChatFromTicket(project, opts),
      // The open topics a ticket's session can join, a pilot's first (its
      // sessions report to it), each with the projects its tabs belong to (a
      // worktree tab counts for its parent project).
      getTopics: () => {
        const terminals = terminalsState.get().terminals;
        return TerminalManager.listTopics().map(({ tabIds, ...topic }) => {
          const projectIds = new Set();
          for (const tabId of tabIds) {
            const td = terminals.get(tabId);
            const projectId = td?.parentProjectId || td?.project?.id;
            if (projectId) projectIds.add(projectId);
          }
          return { ...topic, hasPilot: TerminalManager.pilotOf(topic.id) != null, projectIds: [...projectIds] };
        }).sort((a, b) => b.hasPilot - a.hasPilot);
      },
    })
  },
  DatabasePanel: {
    root: 'database-content',
    load: () => import('./src/renderer/ui/panels/DatabasePanel'),
    init: (P) => P.init({ api, showModal, closeModal, showToast, projectsState, path, fs })
  },
  WorkflowPanel: {
    root: 'workflow-panel',
    load: () => import('./src/renderer/ui/panels/WorkflowPanel'),
    init: (P) => P.init({ api, showToast, path, fs })
  },
  ControlTowerPanel: {
    root: 'ct-panel-root',
    load: () => import('./src/renderer/ui/panels/ControlTowerPanel')
  },
  SessionReplayPanel: {
    root: 'tab-session-replay',
    load: () => import('./src/renderer/ui/panels/SessionReplayPanel')
  },
  ParallelTaskPanel: {
    root: 'tab-tasks',
    load: () => import('./src/renderer/ui/panels/ParallelTaskPanel'),
    init: (P) => P.init({
      api,
      showToast,
      showModal,
      closeModal,
      projectsState,
      openTerminalAtPath: (worktreePath) => {
        // Switch to Claude tab and open a terminal at the worktree path
        document.querySelector('[data-tab="claude"]')?.click();
        const openedId = projectsState.get().openedProjectId;
        const project = projectsState.get().projects.find(p => p.id === openedId)
          || projectsState.get().projects[0];
        if (project) {
          TerminalManager.createTerminal(project, { cwd: worktreePath, runClaude: false });
        }
      }
    })
  }
};

/** name -> the panel module, once its chunk has arrived. */
const _lazyPanelModules = new Map();
/** name -> the in-flight import, so a chunk is fetched at most once. */
const _lazyPanelPending = new Map();
/** Tabs whose chunk is on its way, so a second click is inert rather than a second mount. */
const _lazyPanelActivating = new Set();

/**
 * The panel module if its chunk is already in memory, else null. Never starts
 * a fetch: for the callers that only refresh a panel already on screen.
 * @param {string} name
 * @returns {object|null}
 */
function lazyPanelIfLoaded(name) {
  return _lazyPanelModules.get(name) || null;
}

/**
 * Fetch a split panel chunk (once) and run the one-time init() that used to
 * happen at startup. Resolves to null instead of rejecting when the chunk
 * cannot be loaded, so a missing file costs one tab rather than the app.
 * @param {string} name
 * @returns {Promise<object|null>}
 */
function loadLazyPanel(name) {
  const loaded = _lazyPanelModules.get(name);
  if (loaded) return Promise.resolve(loaded);
  const pending = _lazyPanelPending.get(name);
  if (pending) return pending;
  const entry = _LAZY_PANELS[name];
  const promise = entry.load().then((mod) => {
    // esbuild exposes a CommonJS module's exports as the default export.
    const panel = mod.default || mod;
    try {
      entry.init?.(panel);
    } catch (err) {
      // The panel is still mountable; only its context injection failed.
      console.error(`[panels] init failed for "${name}":`, err);
    }
    _lazyPanelModules.set(name, panel);
    return panel;
  }).catch((err) => {
    console.error(`[panels] failed to load "${name}":`, err);
    _lazyPanelPending.delete(name); // a later click may still succeed
    return null;
  });
  _lazyPanelPending.set(name, promise);
  return promise;
}

// ── Renderer halves of the project types ────────────────────────────────────
//
// Same reasoning as _LAZY_PANELS above, and the same mechanism. These modules
// are the FiveM/webapp/API/Discord side of the app: 362 KB that only a user who
// owns that kind of project ever needs, and that every user used to parse at
// startup because a require() inside a function body is still a static edge as
// far as esbuild is concerned.
//
// Code splitting (not a bundle per type) is what keeps this safe: ApiState and
// DiscordState are observable state modules, and they are reached both from
// here and from their type's own index.js. One module graph means esbuild
// hoists each into a single shared chunk, so both importers see one instance
// and a subscription cannot fire on a copy the UI is not reading.
const _typeModules = new Map();

/**
 * Load a project-type renderer module once, memoized by name.
 * Resolves to null rather than rejecting: the caller is usually an IPC handler
 * for a server that is already running, and an unhandled rejection there is a
 * worse outcome than a dropped log line.
 * @param {string} name
 * @param {() => Promise<any>} loader
 * @returns {Promise<any|null>}
 */
function _typeModule(name, loader) {
  if (!_typeModules.has(name)) {
    _typeModules.set(name, loader().then((mod) => mod.default || mod).catch((err) => {
      console.error(`[project-types] failed to load "${name}":`, err);
      _typeModules.delete(name); // a later call may still succeed
      return null;
    }));
  }
  return _typeModules.get(name);
}

const _webappService = () => _typeModule('webapp/RendererService', () => import('./src/project-types/webapp/renderer/WebAppRendererService'));
const _webappPanel = () => _typeModule('webapp/TerminalPanel', () => import('./src/project-types/webapp/renderer/WebAppTerminalPanel'));
const _apiService = () => _typeModule('api/RendererService', () => import('./src/project-types/api/renderer/ApiRendererService'));
const _apiState = () => _typeModule('api/State', () => import('./src/project-types/api/renderer/ApiState'));
const _discordService = () => _typeModule('discord/RendererService', () => import('./src/project-types/discord/renderer/DiscordRendererService'));
const _discordState = () => _typeModule('discord/State', () => import('./src/project-types/discord/renderer/DiscordState'));

/**
 * Spinner in the root the panel is about to fill, so a tab waiting on its
 * chunk reads as loading rather than as broken. Drawn inside the panel root
 * rather than over the whole tab so the screen's own header stays put, and
 * wiped by the panel's first render.
 * @param {string} name
 */
function _showLazyPanelLoading(name) {
  const root = document.getElementById(_LAZY_PANELS[name]?.root);
  if (!root || root.querySelector('.lazy-panel-loading')) return;
  const el = document.createElement('div');
  el.className = 'lazy-panel-loading';
  el.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;flex:1 1 auto;min-height:200px;color:var(--text-muted);font-size:var(--font-sm)';
  el.innerHTML = `<div class="loading-spinner"></div><div>${escapeHtml(t('common.loading'))}</div>`;
  root.appendChild(el);
}

/** @param {string} name */
function _clearLazyPanelLoading(name) {
  document.getElementById(_LAZY_PANELS[name]?.root)?.querySelector('.lazy-panel-loading')?.remove();
}

/**
 * Run `use` with a split panel, fetching its chunk first when needed.
 *
 * Three things this has to get right, all of which exist only because opening
 * these tabs became asynchronous: a blank tab while the chunk is in flight
 * reads as a broken tab; a second click during the fetch must not mount the
 * panel twice; and a chunk that never arrives must leave the app usable.
 * @param {string} name
 * @param {string} tabId
 * @param {(panel: object) => void} use
 */
function withLazyPanel(name, tabId, use) {
  const loaded = lazyPanelIfLoaded(name);
  if (loaded) return use(loaded); // warm: the same synchronous path as before
  if (_lazyPanelActivating.has(tabId)) return; // already on its way
  _lazyPanelActivating.add(tabId);
  _showLazyPanelLoading(name);
  return loadLazyPanel(name).then((panel) => {
    _lazyPanelActivating.delete(tabId);
    _clearLazyPanelLoading(name);
    if (!panel) {
      showToast({ type: 'error', title: t('common.errorOccurred'), message: name });
      return;
    }
    // The user may have moved on while the chunk loaded; mounting into a tab
    // nobody is looking at would start its timers behind their back.
    if (_currentTabId !== tabId) return;
    use(panel);
  });
}

// ========== LOCAL MODAL FUNCTIONS ==========
// These work with the existing HTML modal elements in index.html
function showModal(title, content, footer = '') {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = content;
  const footerEl = document.getElementById('modal-footer');
  footerEl.innerHTML = footer;
  footerEl.style.display = footer ? 'flex' : 'none';
  document.getElementById('modal-overlay').classList.add('active');
}

function closeModal() {
  const pendingCreation = document.getElementById('form-project')?.dataset.operationId;
  if (pendingCreation) api.operations.cancel(pendingCreation);
  document.getElementById('modal-overlay').classList.remove('active');
  document.getElementById('modal')?.classList.remove('modal--sessions', 'modal--whats-new');
}

// ========== LOCAL STATE ==========
const localState = {
  fivemServers: new Map(),
  gitOperations: new Map(),
  gitRepoStatus: new Map(),
  gitStatusInitialized: false,
  // Dashboard scope: 'project' (the project bar's active tab) or 'overview'.
  dashboardScope: 'project',
  // Same split for the Files screen: 'project' or 'overview'.
  filesScope: 'project'
};

// ========== I18N STATIC TEXT UPDATES ==========
// Update all elements with data-i18n attribute
function updateStaticTranslations() {
  // Single DOM scan with union selector instead of 4 separate scans
  const elements = document.querySelectorAll('[data-i18n],[data-i18n-title],[data-i18n-placeholder],[data-i18n-aria-label]');
  elements.forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
    const titleKey = el.getAttribute('data-i18n-title');
    if (titleKey) el.title = t(titleKey);
    const phKey = el.getAttribute('data-i18n-placeholder');
    if (phKey) el.placeholder = t(phKey);
    const ariaKey = el.getAttribute('data-i18n-aria-label');
    if (ariaKey) el.setAttribute('aria-label', t(ariaKey));
  });
}

// Listen for language changes
onLanguageChange(() => {
  updateStaticTranslations();
});

/**
 * What the project sidebar and the project bar actually draw, as one string.
 *
 * Used to tell "the list changed" apart from "the selection moved": the latter
 * fires on every tab switch and must not rebuild the list. Only the fields both
 * views render are included, so a change nobody can see costs no repaint.
 *
 * @param {{projects: Array, folders: Array, rootOrder: Array}} state
 * @returns {string}
 */
function _projectsSignature(state) {
  const projects = (state.projects || []).map(p => [
    p.id, p.name, p.path, p.type, p.folderId, p.color, p.icon,
    p.pathMissing ? 1 : 0,
    (p.tags || []).join(','),
    (p.quickActions || []).filter(a => a.pinned).map(a => a.id).join(','),
  ].join(''));
  const folders = (state.folders || []).map(f => [
    f.id, f.name, f.parentId, f.color, f.collapsed ? 1 : 0, (f.children || []).join(','),
  ].join(''));
  return [projects.join(''), folders.join(''), (state.rootOrder || []).join(',')].join('');
}

// ========== KEYBOARD SHORTCUTS (extracted to ShortcutsManager module) ==========
// ========== INITIALIZATION ==========
const { initClaudeEvents, switchProvider, getDashboardStats, setNotificationFn } = require('./src/renderer/events');
const { loadSessionData, clearProjectSessions, saveTerminalSessions } = require('./src/renderer/services/TerminalSessionService');

// Settings opened before the boot below reached SettingsPanel.init (a click
// in the first seconds, a slow disk, a first launch) did nothing at all: the
// panel had no instance yet, and the click was lost. An opening asked for
// before then waits for it (_switchToSettingsTab).
let _settingsPanelReady;
const settingsPanelReady = new Promise((resolve) => { _settingsPanelReady = resolve; });

(async () => {
  await ensureDirectories();

  // Initialize core OOP infrastructure (ApiProvider + ServiceContainer)
  core.initCore(window.electron_api, window.electron_nodeModules);

  await initializeState(); // Loads settings, projects AND initializes time tracking
  initErrorLogListeners();

  // Verify hooks integrity (handler exists, launcher exists, paths current,
  // all hooks present). Only once settings are loaded: run from the top level
  // of this module, it read the default `hooksEnabled: false` and never ran,
  // so a deleted launcher left every hook failing until hooks were toggled.
  if (getSetting('hooksEnabled')) {
    api.hooks.verify().then(result => {
      if (result.repaired) {
        console.log('[Hooks] Auto-repaired:', result.details);
      }
    }).catch(e => console.error('[Hooks] Verify failed:', e));
  }

  // Restore saved panel widths (must be after settings are loaded)
  const savedMemoryWidth = settingsState.get().memorySidebarWidth;
  if (savedMemoryWidth) {
    const memorySidebar = document.querySelector('.memory-sidebar');
    if (memorySidebar) memorySidebar.style.width = savedMemoryWidth + 'px';
  }

  // Apply body classes for settings that affect global CSS
  if (getSetting('showTabModeToggle') === false) {
    document.body.classList.add('hide-tab-mode-toggle');
  }

  initI18n(settingsState.get().language); // Initialize i18n with saved language preference
  _applyTabsOrder(); // Restore custom tab order before applying visibility
  applyPinnedTabs(); // Apply sidebar tab visibility from settings
  _initSidebarDragDrop(); // Enable drag & drop reordering in sidebar

  // Apply tooltips for collapsed sidebar
  if (localStorage.getItem('sidebar-collapsed') === 'true') {
    _applySidebarTooltips(true);
  }

  // Dashboard disk caches, before the tab restore below rather than after.
  // Restoring the dashboard tab renders the overview, which preloads whatever
  // it finds missing; loaded afterwards, every cache was still missing at that
  // moment and booting onto the dashboard swept all projects for data that was
  // already on disk. A handful of small JSON reads, so this is awaited.
  await DashboardService.loadAllDiskCaches().catch(e => {
    console.error('Error loading disk caches:', e);
  });

  // Restore last active tab from settings
  const savedActiveTab = settingsState.get().activeTab;
  if (savedActiveTab && savedActiveTab !== 'claude') {
    if (savedActiveTab === 'settings') {
      document.getElementById('btn-settings')?.click();
    } else {
      const savedTab = document.querySelector(`.nav-tab[data-tab="${savedActiveTab}"]`);
      if (savedTab && !savedTab.classList.contains('nav-tab--hidden')) {
        savedTab.click();
      }
    }
  }
  // Before the session restore below: restoring a tab calls filterByProject(),
  // which asks which navigation is mounted to decide whether the tools row has
  // to name the project. Applied later, that question got answered wrong for
  // every tab restored at boot.
  applyNavigationMode(settingsState.get().navigationMode);

  // Booting straight onto Claude clicks no tab, so nothing would have set the
  // screen-scoped bits of the docked column.
  document.body.dataset.activeTab = document.body.dataset.activeTab || 'claude';
  syncOverviewEntry();
  syncFilesDock();

  // Contextual feature suggestions (services/discovery). Its "Show me" goes
  // through the same navigation the sidebar uses, like What's new below.
  Discovery.setCallbacks({
    onOpenTab: (tab) => document.querySelector(`.nav-tab[data-tab="${tab}"]`)?.click(),
    onOpenSetting: ({ tab, anchor }) => {
      _leaveCurrentTab('settings');
      registry.ensureAllLoaded().then(() => SettingsPanel.focusSetting({ tab, anchor }));
    },
  });
  Discovery.init().catch((err) => console.warn('[renderer] discovery init failed:', err?.message));

  // First launch on a new version: say what moved, since the update banner's
  // "What's new" was only ever shown before the restart. A profile with no
  // projects is a fresh install and has nothing to catch up on.
  WhatsNew.setCallbacks({
    onOpenTab: (tab) => document.querySelector(`.nav-tab[data-tab="${tab}"]`)?.click(),
    onOpenSetting: (key) => {
      // The button says "turn it on", so it turns it on rather than dropping
      // the user in Settings to find the switch themselves.
      if (key === 'filesDockedInChat') {
        setFilesDocked(true);
        document.querySelector('.nav-tab[data-tab="claude"]')?.click();
        return;
      }
      _switchToSettingsTab();
    }
  });
  WhatsNew.maybeShow({
    showModal,
    closeModal,
    hasHistory: (projectsState.get().projects || []).length > 0,
  }).catch(() => {});

  // First launch with no Claude login anywhere on the machine: offer to
  // connect an account right away rather than letting the first terminal or
  // chat fail with "Not logged in". Never stacks on What's new, which a fresh
  // profile (no projects) does not get.
  // GitHub connected or reconnected from any view (GitHubConnectModal): the
  // dashboard's CI and pull requests were read without it.
  require('./src/renderer/ui/components/GitHubConnectModal').onGitHubAuthChanged(() => {
    DashboardService.clearAllCache();
    if (document.body.dataset.activeTab === 'dashboard') renderDashboardForScope();
  });

  // Then, once that modal is settled (never both at once), offer to add the
  // folders Claude Code was already used in on this machine.
  const isFreshProfile = (projectsState.get().projects || []).length === 0;
  (async () => {
    try {
      await require('./src/renderer/ui/components/AccountLoginModal').maybeShowAccountOnboarding({
        accountsState: require('./src/renderer/state').accountsState,
        getSetting,
        setSetting,
        isFreshProfile,
      });
    } catch (err) {
      console.warn('[renderer] account onboarding failed:', err?.message);
    }
    try {
      await require('./src/renderer/ui/components/ProjectImportModal').maybeShowProjectImport({
        getSetting,
        setSetting,
        isFreshProfile,
        getProjects: () => projectsState.get().projects || [],
        addProject: require('./src/renderer/state').addProject,
        onAdded: (added) => added.forEach(p => checkProjectGitStatus(p)),
      });
    } catch (err) {
      console.warn('[renderer] project import failed:', err?.message);
    }
    // Last, the companion: hidden until the user says they want it. Left
    // until the navigation chooser and the telemetry consent have had their
    // turn (both on timers), then it waits for any modal still open.
    try {
      await new Promise((r) => setTimeout(r, 5000));
      await require('./src/renderer/ui/companion/prompt').maybeAskForCompanion({ getSetting, setSetting });
    } catch (err) {
      console.warn('[renderer] companion prompt failed:', err?.message);
    }
  })();

  // Two things that break silently until they are needed: git missing from
  // the machine, and a saved account whose login was lost. Said once at
  // startup, after the first paint, so neither competes with the boot.
  setTimeout(() => {
    GitTabService.warnIfGitMissing().catch(() => {});
  }, 4000);
  setTimeout(() => {
    require('./src/renderer/ui/components/AccountLoginModal').warnSignedOutAccounts()
      .catch((err) => console.warn('[renderer] signed-out account check failed:', err?.message));
  }, 20000);

  // Initialize Claude event bus and provider (hooks or scraping)
  initClaudeEvents();

  // Conversations on hold until a date: on their tabs, and back when it comes.
  require('./src/renderer/services/SessionWaits').init({ notify: showNotification });
  // What a topic's sessions report to its pilot, and main's questions about who reports to whom.
  require('./src/renderer/services/PilotReports').init();

  // The sessions board's count on the Dashboard tab and the dock, from boot.
  require('./src/renderer/ui/components/MoveBoard').startMoveBadges();
  // How long sessions wait on the user: the dashboard's "agents waited on you".
  require('./src/renderer/services/dashboard/waitLog').start();

  // Restore terminal sessions from previous run
  try {
    const { setSkipExplorerCapture } = require('./src/renderer/services/TerminalSessionService');
    setSkipExplorerCapture(true);
    const sessionData = await loadSessionData();
    if (sessionData && sessionData.projects) {
      const projects = projectsState.get().projects;

      for (const projectId of Object.keys(sessionData.projects)) {
        const saved = sessionData.projects[projectId];
        const project = projects.find(p => p.id === projectId);
        if (!project) continue;
        // Remote (SSH) projects restore nothing at startup: their tabs need the
        // host, and nothing may connect before the user opens the project.
        // They are held until then (TerminalManager.restoreRemoteTabs).
        if (isRemoteProject(project)) {
          require('./src/renderer/services/TerminalSessionService').stashRemoteTabs(projectId, saved);
          continue;
        }
        if (!(await fileExists(project.path))) continue;
        if (!saved.tabs || saved.tabs.length === 0) continue;

        // restoredIds[i] is the tab saved at tabs[i]: the split layout's indices.
        const restoredIds = [];
        for (const tab of saved.tabs) {
          const cwd = (await fileExists(tab.cwd)) ? tab.cwd : project.path;
          const restoredId = await TerminalManager.createTerminal(project, {
            runClaude: !tab.isBasic,
            cwd,
            mode: tab.mode || null,
            skipPermissions: settingsState.get().skipPermissions,
            resumeSessionId: (!tab.isBasic && tab.claudeSessionId) ? tab.claudeSessionId : null,
            name: tab.name || null,
            nameCustom: tab.nameCustom || false,
          });
          restoredIds.push(restoredId ?? null);
          if (tab.pinned && restoredId != null) {
            try { TerminalManager.setTabPinned(restoredId, true); } catch (e) { /* ignore */ }
          }
          if (tab.topic && restoredId != null) TerminalManager.setTabTopic(restoredId, tab.topic, { restore: true });
          // Its role in the topic, and the reports waiting on its card (services/PilotReports.js).
          if (restoredId != null) TerminalManager.restorePilot(restoredId, tab);
          // Put on hold by another session: still so until a message reaches it.
          if (tab.onHold && restoredId != null) TerminalManager.restoreHold(restoredId, tab.onHold);
        }

        // The saved index names the tab. The cwd cannot once several tabs share
        // the project folder (the last match won); it stays the fallback for
        // files written before the index was saved.
        const activeByIndex = Number.isInteger(saved.activeTabIndex) ? restoredIds[saved.activeTabIndex] : null;
        if (activeByIndex != null) {
          TerminalManager.setActiveTerminal(activeByIndex);
        } else if (saved.activeCwd) {
          const terminals = terminalsState.get().terminals;
          let activeId = null;
          terminals.forEach((td, id) => {
            if (td.project?.id === projectId && td.cwd === saved.activeCwd) {
              activeId = id;
            }
          });
          if (activeId !== null) {
            TerminalManager.setActiveTerminal(activeId);
          }
        }

        // After the active tab: a restored split focuses its own pane.
        TerminalManager.restoreSplitLayout(projectId, saved.split, restoredIds);
      }

      if (sessionData.lastOpenedProjectId) {
        const idx = projects.findIndex(p => p.id === sessionData.lastOpenedProjectId);
        if (idx !== -1) {
          setSelectedProjectFilter(idx);
          TerminalManager.filterByProject(idx);
          // A restored Dashboard tab activates before this point, so it fell back
          // to Overview for lack of a project — re-resolve now that we have one.
          if (document.body.dataset.activeTab === 'dashboard') renderDashboardForScope();
          else ProjectBar.setOverviewActive(false);
        }
      }

      // Schedule silence-based scroll per restored terminal (waits for PTY replay to finish)
      terminalsState.get().terminals.forEach((td, id) => {
        if (td.terminal && typeof td.terminal.scrollToBottom === 'function') {
          TerminalManager.scheduleScrollAfterRestore(id);
        }
      });
    }
  } catch (err) {
    console.error('[SessionRestore] Error restoring terminal sessions:', err);
  }
  // Re-enable explorer state capture after restore loop completes
  try {
    const { setSkipExplorerCapture: clearSkip, setRestoreSettled } = require('./src/renderer/services/TerminalSessionService');
    clearSkip(false);
    // Saves were held while the restore ran: write what it produced.
    setRestoreSettled();
    saveTerminalSessions();
  } catch (e) { /* ignore */ }
  // The restored tabs are there: a wait that came due while the app was
  // closed can be brought back without opening its tab a second time.
  require('./src/renderer/services/SessionWaits').ready();

  // Restored tabs with nothing active would leave the bar looking selected-less
  // and every project-scoped screen empty — fall back to the first tab.
  if (projectsState.get().selectedProjectFilter === null) {
    const [firstOpen] = getOpenProjects();
    if (firstOpen) selectProjectFromBar(getProjectIndex(firstOpen.id));
  }

  // Initialize project types registry. discoverAll() registers seven identities
  // and no behaviour; the hooks arrive with ensureLoadedMany() below.
  registry.discoverAll();
  registry.loadAllTranslations(mergeTranslations);
  registry.injectAllStyles();

  // The behaviour half of every type the user actually owns, awaited here so
  // that every registry.get(project.type) from the first render onwards finds a
  // fully-formed type. A machine with only plain projects never fetches the
  // FiveM, Minecraft, Discord or API renderers at all — which is the whole
  // point — and the wizard and the settings panel load the rest on demand.
  await registry.ensureLoadedMany(projectsState.get().projects.map(p => p.type));

  // A project of a type nothing has loaded yet can turn up at any moment: the
  // new-project wizard is only one way in, and drag-drop, the MCP
  // project_create tool, a cloud sync pull and the three-way merge with
  // another process are the others. Watching the list covers all of them at
  // once, and the repaint is what makes the type's own sidebar buttons appear
  // with it rather than at the next launch. ensureLoadedMany() resolves to the
  // empty array when there is nothing new, which is the case every other time
  // this fires.
  projectsState.subscribe((state) => {
    registry.ensureLoadedMany(state.projects.map(p => p.type))
      .then(loaded => { if (loaded.length) ProjectList.render(); });
  });

  // Repaint when the list itself changed rather than when a new *type* arrived.
  // Every mutation made from the UI calls ProjectList.render() on its own, but
  // the ones that come from outside this renderer have nobody to do that for
  // them — the MCP project tools, a cloud sync pull, and the three-way merge
  // that adopts another process's writes all reach state through loadProjects()
  // alone, so the sidebar stayed on the previous list until the next restart.
  // Both renders are rAF-debounced, so the duplicate on a local edit collapses.
  let _lastProjectsSignature = _projectsSignature(projectsState.get());
  projectsState.subscribe((state) => {
    const signature = _projectsSignature(state);
    if (signature === _lastProjectsSignature) return;
    _lastProjectsSignature = signature;
    ProjectList.render();
    ProjectBar.render();
    if (document.body.dataset.activeTab === 'dashboard') renderDashboardForScope();
  });

  // Third-party project types, if the user has opted in. Deliberately not
  // awaited: extensions are cosmetic (an icon, a name, a colour in the wizard)
  // and boot must not wait on a disk scan for a feature that is off by default.
  // loadExtensions() is written never to reject — see the file's header.
  require('./src/renderer/services/ProjectTypeExtensionLoader')
    .loadExtensions({ mergeTranslations });

  // The full dashboard sweep is deliberately NOT run at startup; the disk
  // caches loaded above are. preloadAllProjects() loads every project's
  // dashboard: ~10 git spawns each, every tracked source file read for the line
  // count, and the GitHub calls. Measured over 22 projects that is ~4 s of
  // main-process work at every launch, for dashboards nobody is looking at yet,
  // and it competes for the IPC the renderer needs to finish booting. A git
  // spawn costs ~40 ms on Windows, so the cost is the number of projects, which
  // is exactly what made launching slow as the list grew.
  //
  // Both consumers ask for the data themselves, so nothing is left unfilled:
  // renderOverviewDashboard() preloads what it is missing when the overview is
  // shown, and renderProjectDashboard() loads one project when it is opened.
  // checkAllProjectsGitStatus() still runs the light sweep the project list
  // badges need.
  updateStaticTranslations(); // Apply translations to static HTML elements
  applyAccentColor(settingsState.get().accentColor || '#d97706');
  if (settingsState.get().compactProjects !== false) {
    document.body.classList.add('compact-projects');
  }
  if (settingsState.get().reduceMotion) {
    document.body.classList.add('reduce-motion');
  }
  // App theme: tokens, ambient scene, soundscape and layout. Driven by settings
  // from here on, so it has to start after reduce-motion is on the body.
  ThemeEngine.init({
    settingsState,
    setSetting,
    applyAccentColor,
    registerTerminalTheme: (xtermTheme) => { TERMINAL_THEMES.ambient = xtermTheme; },
    applyTerminalTheme: (id) => TerminalManager.updateAllTerminalsTheme(id),
  });
  require('./src/renderer/ui/components/AmbiencePopover').mountAmbiencePopover({
    anchor: document.getElementById('titlebar-time'),
    settingsState,
    setSetting,
  });
  // The pixel Claude companion (settings.companionEnabled).
  try {
    require('./src/renderer/ui/companion/ClaudeCompanion').initCompanion({
      settingsState,
      setSetting,
      focusTerminal: (terminalId) => focusTerminalTab(terminalId),
    });
  } catch (e) {
    console.error('[Companion] failed to start:', e);
  }
  // A soft press on every clickable control (src/renderer/ui/pressFeedback.js).
  require('./src/renderer/ui/pressFeedback').initPressFeedback();
  // Focus layout (settings.layoutMode): one header instead of four rows.
  // Mounted after the ambience button, which it moves into its header.
  require('./src/renderer/ui/focusLayout').createFocusLayout({
    settingsState,
    projectsState,
    openPalette: () => openCommandPalette(),
    openNewProject: () => openNewProject(),
    selectProject: (project) => {
      const index = getProjectIndex(project.id);
      if (index === -1 || index == null) return;
      setSelectedProjectFilter(index);
      selectProjectFromBar(index);
      ProjectList.render();
    },
  });
  // Asked once, after the rest is on screen so the previews sit over the real app
  setTimeout(promptNavigationModeChoice, 1200);
  // Restore notification bell state from persisted settings
  document.getElementById('btn-notifications').classList.toggle('active', isNotificationsEnabled());

  // ========== PANELS INIT (must run after state is loaded) ==========
  MemoryEditor.init({ showModal, closeModal, showToast });

  // Tickets for Claude sessions in terminal mode; chat tabs have their own tab.
  // Toasts go straight to the component: this one carries an action button.
  const sessionBar = document.querySelector('.session-actions');
  if (sessionBar) {
    createTerminalTicketsButton({
      api,
      hostEl: sessionBar,
      terminalsState,
      activateTerminal: (id) => TerminalManager.setActiveTerminal(id),
      showToast: (opts) => ToastComponent.showToast(opts),
    });
  }

  ShortcutsManager.init({
    settingsState, saveSettings,
    switchToSettingsTab: (...args) => _switchToSettingsTab(...args),
    terminalsState, TerminalManager,
    projectsState, setSelectedProjectFilter, ProjectList,
    showSessionsModal,
    createTerminalForProject, FileExplorer
  });

  SettingsPanel.init({
    api, settingsState, saveSettings, saveSettingsImmediate,
    showToast, showModal, closeModal,
    applyAccentColor, TerminalManager, TERMINAL_THEMES,
    QuickActions, TimeTrackingDashboard, ShortcutsManager
  });
  _settingsPanelReady();

  SkillsAgentsPanel.init({
    api, fs, path, skillsDir, agentsDir, getSetting, showToast,
    loadMarketplaceContent: () => MarketplacePanel.loadMarketplaceContent(),
    searchMarketplace: (q) => MarketplacePanel.searchMarketplace(q),
    loadMarketplaceFeatured: () => MarketplacePanel.loadMarketplaceFeatured(),
    setMarketplaceSearchQuery: (q) => MarketplacePanel.setSearchQuery(q)
  });

  PluginsPanel.init({
    api, showModal, closeModal, showToast
  });

  MarketplacePanel.init({
    api, showModal, closeModal, skillsDir, path, fs
  });

  McpPanel.init({
    api, showModal, closeModal, showToast,
    claudeConfigFile, claudeSettingsFile,
    projectsState, path, fs
  });

  // WorkflowPanel, ParallelTaskPanel and DatabasePanel are split out of the
  // startup bundle: their init() moved into _LAZY_PANELS and runs the first
  // time their tab is opened. Each one only stored a context object and
  // subscribed to language changes behind an "am I rendered yet" guard, so
  // nothing here had to happen at boot.

  // Share notification fn with event bus consumer so hooks use the same logic
  setNotificationFn(showNotification);

  // Render project list now that projects are loaded
  ProjectList.render();

  // Initial git status check for all projects
  checkAllProjectsGitStatus();

  // ── Cloud auto-connect on startup ──
  _tryCloudAutoConnect();

  // Initialize keyboard shortcuts (needs settingsState loaded)
  ShortcutsManager.registerAllShortcuts();

  // Track last opened project for session restore
  projectsState.subscribe((state) => {
    if (state.selectedProjectFilter !== null && state.selectedProjectFilter !== undefined) {
      const project = state.projects[state.selectedProjectFilter];
      if (project) {
        saveTerminalSessions();
      }
    }
  });
})();

// ========== CLOUD AUTO-CONNECT ==========
async function _tryCloudAutoConnect() {
  try {
    const settings = settingsState.get();
    if (settings.cloudAutoConnect === false) return;
    if (!settings.cloudServerUrl || !settings.cloudApiKey) return;

    // Check if already connected
    const status = await api.cloud.status();
    if (status.connected) return;

    await api.cloud.connect({
      serverUrl: settings.cloudServerUrl,
      apiKey: settings.cloudApiKey,
    });
  } catch (e) {
    console.warn('[CloudAutoConnect] Failed:', e.message);
  }
}

// ========== NOTIFICATIONS ==========
/** The theme's colours for the desktop notification window, which has no stylesheet of ours. */
function notificationTheme() {
  const css = getComputedStyle(document.documentElement);
  const read = (name) => css.getPropertyValue(name).trim();
  return { surface: read('--ct-surface'), text: read('--ct-text'), textSecondary: read('--text-secondary'), accent: read('--accent') };
}

// Returns true if a notification was actually shown, false if it was suppressed
// (notifications disabled, or the window is focused with the terminal that fired
// on screen, as the active tab or a pane of a split view).
// Callers that block on a response (e.g. permission requests) use this to avoid deadlock.
function showNotification(type, title, body, terminalId, extraOptions) {
  if (!isNotificationsEnabled()) return false;
  if (document.hasFocus() && TerminalManager.isTerminalShown(terminalId)) return false;
  const { buttons, autoDismiss, meta } = extraOptions || {};
  const defaultButtons = [{ label: t('terminals.notifBtnShow'), action: 'show', style: 'primary' }];
  // A finished task is news, not a question: it goes sooner than one that asks.
  const defaultDismiss = (type || 'done') === 'done' ? 5000 : 8000;
  api.notification.show({
    type: type || 'done',
    title,
    body,
    terminalId,
    autoDismiss: autoDismiss !== undefined ? autoDismiss : defaultDismiss,
    buttons: buttons || defaultButtons,
    meta: Object.assign({ notifType: type || 'done', theme: notificationTheme() }, meta || {})
  });
  return true;
}

api.notification.onClicked(({ terminalId, answerText }) => {
  if (terminalId) {
    if (answerText) {
      // Answer silently — no UI switch, window stays in background
      const questionCard = document.querySelector('.chat-question-card:not(.resolved)');
      if (questionCard) {
        const options = questionCard.querySelectorAll('.chat-question-option');
        for (const opt of options) {
          if (opt.dataset.label === answerText) {
            opt.click();
            break;
          }
        }
        const submitBtn = questionCard.querySelector('.chat-question-submit');
        if (submitBtn) submitBtn.click();
      } else {
        // Fallback: PTY terminal session — type the answer as keyboard input
        api.terminal.input(terminalId, answerText + '\r');
      }
      return;
    }

    // No answer (action: show) — bring window to front and switch to terminal
    focusTerminalTab(terminalId);
  }
});

/**
 * Show a terminal tab wherever it is: the Claude screen, its project's filter,
 * then the tab itself. Used by notification clicks and the companion.
 */
function focusTerminalTab(terminalId) {
  document.querySelector('[data-tab="claude"]')?.click();
  const termData = terminalsState.get().terminals.get(terminalId);
  if (termData && termData.projectIndex != null) {
    setSelectedProjectFilter(termData.projectIndex);
    ProjectList.render();
    TerminalManager.filterByProject(termData.projectIndex);
  }
  TerminalManager.setActiveTerminal(terminalId);
}


// ========== GIT STATUS ==========
async function checkAllProjectsGitStatus() {
  const projects = projectsState.get().projects;
  // Check all projects in parallel (batches of 5 to avoid overwhelming IPC)
  const BATCH_SIZE = 5;
  let selectedProjectHandled = false;
  for (let i = 0; i < projects.length; i += BATCH_SIZE) {
    const batch = projects.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (project) => {
      // Remote (SSH) projects are left out of the startup sweep: a dead host
      // must never slow startup, and their host connects only when opened.
      if (isRemoteProject(project)) {
        localState.gitRepoStatus.set(project.id, { isGitRepo: false });
        return;
      }
      // Skip projects whose path doesn't exist (e.g. synced from another machine)
      // Use async access() to avoid blocking the renderer thread on slow/network paths
      if (project.path) {
        try { await fsp.access(project.path); } catch {
          localState.gitRepoStatus.set(project.id, { isGitRepo: false });
          return;
        }
      }
      try {
        // Run statusQuick and currentBranch in parallel instead of sequentially
        const [result, branch] = await Promise.all([
          api.git.statusQuick({ projectPath: project.path }),
          api.git.currentBranch({ projectPath: project.path }).catch(() => null)
        ]);
        const status = { isGitRepo: result.isGitRepo };
        if (result.isGitRepo && branch) {
          status.branch = branch;
        }
        localState.gitRepoStatus.set(project.id, status);
      } catch (e) {
        localState.gitRepoStatus.set(project.id, { isGitRepo: false });
      }
    }));

    // Progressive render: if the currently selected project was in this batch,
    // update buttons immediately instead of waiting for all batches to complete
    if (!selectedProjectHandled) {
      const currentState = projectsState.get();
      const selIdx = currentState.selectedProjectFilter;
      if (selIdx !== null && currentState.projects[selIdx]) {
        const selId = currentState.projects[selIdx].id;
        if (localState.gitRepoStatus.has(selId)) {
          showFilterGitActions(selId);
          selectedProjectHandled = true;
        }
      }
    }
  }
  localState.gitStatusInitialized = true;
  ProjectList.render();

  // Final update: use fresh state to avoid stale projects reference
  const currentState = projectsState.get();
  const selectedFilter = currentState.selectedProjectFilter;
  if (selectedFilter !== null && currentState.projects[selectedFilter]) {
    showFilterGitActions(currentState.projects[selectedFilter].id);
  }
}

/**
 * Fill in the git status of remote projects when their host connects. Tracks
 * each host's last state, so a status broadcast that changes nothing (a retry
 * timer, a capabilities refresh) does not query again.
 */
function watchRemoteGitStatus() {
  const lastState = new Map(); // profileId -> state
  remoteHostsState.subscribe(() => {
    const projects = projectsState.get().projects || [];
    const nowConnected = new Set();
    const seen = new Set();
    for (const project of projects) {
      const host = getProjectHost(project);
      if (!host || !host.profileId || seen.has(host.profileId)) continue;
      seen.add(host.profileId);
      if (host.state === 'connected' && lastState.get(host.profileId) !== 'connected') nowConnected.add(host.profileId);
      lastState.set(host.profileId, host.state);
    }
    if (nowConnected.size === 0) return;
    for (const project of projects) {
      const host = getProjectHost(project);
      if (host && nowConnected.has(host.profileId)) checkProjectGitStatus(project);
    }
  });
}

async function checkProjectGitStatus(project) {
  // A remote project is only asked while its host is connected: a read on a
  // host that is not would connect it (or wait on it), and that is the user's
  // call. watchRemoteGitStatus() fills it in once the host is up.
  if (isRemoteProject(project) && getProjectHost(project)?.state !== 'connected') {
    localState.gitRepoStatus.set(project.id, { isGitRepo: false });
    return;
  }
  try {
    const result = await api.git.statusQuick({ projectPath: project.path });
    const status = { isGitRepo: result.isGitRepo };
    if (result.isGitRepo) {
      try {
        status.branch = await api.git.currentBranch({ projectPath: project.path });
      } catch (_) {}
    }
    localState.gitRepoStatus.set(project.id, status);
  } catch (e) {
    localState.gitRepoStatus.set(project.id, { isGitRepo: false });
  }
  ProjectList.render();

  // Update filter if this project is selected
  const selectedFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;
  if (selectedFilter !== null && projects[selectedFilter]?.id === project.id) {
    showFilterGitActions(project.id);
  }
}

// ========== TOAST NOTIFICATIONS ==========
// One implementation, in ui/components/Toast.js. This file used to carry a second
// one that rendered a different DOM into a different container while sharing the
// same CSS classes, so the same notification looked different depending on which
// module raised it.
const ToastComponent = require('./src/renderer/ui/components/Toast');

/**
 * Show a toast notification
 * @param {Object} options - Toast options
 * @param {string} options.type - 'success' | 'error' | 'warning' | 'info'
 * @param {string} options.title - Toast title
 * @param {string} options.message - Toast message
 * @param {number} options.duration - Duration in ms (0 for no auto-hide)
 * @returns {HTMLElement} the toast element
 */
function showToast({ type = 'info', title, message, duration = 5000 }) {
  return ToastComponent.showToast({ type, title, message, duration });
}

// Backward compatible wrapper for showGitToast
function showGitToast({ success, title, message, details = [], duration = 5000 }) {
  // Format details into the message if available
  let fullMessage = message || '';
  if (details && Array.isArray(details) && details.length > 0) {
    const detailsText = details.map(d => `${d.icon} ${d.text}`).join('  •  ');
    fullMessage = fullMessage ? `${fullMessage}\n${detailsText}` : detailsText;
  }

  return showToast({
    type: success ? 'success' : 'error',
    title,
    message: fullMessage,
    duration
  });
}

// Parse git output to extract useful info
function parseGitPullOutput(output) {
  const details = [];

  if (!output) return { message: t('git.alreadyUpToDate'), details };

  // Already up to date
  if (output.includes('Already up to date') || output.includes('Déjà à jour')) {
    return { message: t('git.alreadyUpToDate'), details: [{ icon: '✓', text: t('git.noChanges') }] };
  }

  // Fast-forward merge
  const filesChanged = output.match(/(\d+) files? changed/);
  const insertions = output.match(/(\d+) insertions?\(\+\)/);
  const deletions = output.match(/(\d+) deletions?\(-\)/);
  const commits = output.match(/(\d+) commits?/);

  if (filesChanged) {
    details.push({ icon: '📄', text: t('git.filesChanged', { count: filesChanged[1] }) });
  }
  if (insertions) {
    details.push({ icon: '+', text: t('git.insertions', { count: insertions[1] }) });
  }
  if (deletions) {
    details.push({ icon: '-', text: t('git.deletions', { count: deletions[1] }) });
  }

  return { message: '', details };
}

function parseGitPushOutput(output) {
  const details = [];

  if (!output) return { message: t('git.changesPushed'), details };

  // Everything up-to-date
  if (output.includes('Everything up-to-date')) {
    return { message: t('git.alreadySynchronized'), details: [{ icon: '✓', text: t('git.noChangesToPush') }] };
  }

  // Extract branch info
  const branchMatch = output.match(/(\w+)\.\.(\w+)\s+(\S+)\s+->\s+(\S+)/);
  if (branchMatch) {
    details.push({ icon: '↑', text: `${branchMatch[3]} → ${branchMatch[4]}` });
  }

  return { message: t('git.changesPushed'), details };
}

// ========== GIT OPERATIONS ==========

// Refresh dashboard async (stale-while-revalidate pattern)
function refreshDashboardAsync(projectId) {
  const projects = projectsState.get().projects;
  const projectIndex = projects.findIndex(p => p.id === projectId);

  // Only refresh if dashboard tab is active and this project is selected
  const dashboardTab = document.querySelector('[data-tab="dashboard"]');
  const isDashboardActive = dashboardTab?.classList.contains('active');
  const isProjectSelected = localState.dashboardScope === 'project'
    && projectsState.get().selectedProjectFilter === projectIndex;

  if (isDashboardActive && isProjectSelected && projectIndex !== -1) {
    // Invalidate cache to force refresh, but keep old data visible
    DashboardService.invalidateCache(projectId);

    // Re-render - will show old data immediately then update when new data loads
    const content = document.getElementById('dashboard-content');
    const project = projects[projectIndex];
    if (content && project) {
      const terminalCount = TerminalManager.countTerminalsForProject(projectIndex);
      const fivemStatus = localState.fivemServers.get(projectIndex)?.status || 'stopped';

      DashboardService.renderDashboard(content, project, {
        terminalCount,
        fivemStatus,
        onOpenFolder: (p) => { if (!refuseForRemote(p, 'openInExplorer')) api.dialog.openInExplorer(p); },
        onOpenClaude: (proj) => {
          createTerminalForProject(proj);
          document.querySelector('[data-tab="claude"]')?.click();
        },
        onGitPull: (pid) => gitPull(pid),
        onGitPush: (pid) => gitPush(pid),
        onMergeAbort: (pid) => gitMergeAbort(pid),
        onCopyPath: () => {},
        onTaskSessionOpen: async (proj, sessionId) => {
          const switchToClaude = () => {
            document.querySelector('[data-tab="claude"]')?.click();
            setSelectedProjectFilter(projectIndex);
            ProjectList.render();
            TerminalManager.filterByProject(projectIndex);
          };
          // Find existing terminal with this session
          const terms = terminalsState.get().terminals;
          for (const [id, td] of terms) {
            if (td.claudeSessionId === sessionId) {
              switchToClaude();
              TerminalManager.setActiveTerminal(id);
              return;
            }
          }
          // No terminal found → resume session
          await TerminalManager.resumeSession(proj, sessionId, { skipPermissions: settingsState.get().skipPermissions });
          switchToClaude();
        },
        onTaskRender: () => { refreshDashboardAsync(projectId); }
      });
    }
  }
}

async function gitPull(projectId, overridePath) {
  const project = getProject(projectId);
  if (!project) return;
  localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pulling: true });
  ProjectList.render();
  try {
    const result = await api.git.pull({ projectPath: overridePath || project.path });

    // Handle merge conflicts
    if (result.hasConflicts) {
      localState.gitOperations.set(projectId, {
        ...localState.gitOperations.get(projectId),
        pulling: false,
        mergeInProgress: true,
        conflicts: result.conflicts || [],
        lastResult: result
      });
      ProjectList.render();

      showGitToast({
        success: false,
        title: t('git.mergeConflicts'),
        message: t('git.conflictHint', { count: result.conflicts?.length || 0 }),
        duration: 8000
      });

      // Refresh dashboard to show conflict UI
      refreshDashboardAsync(projectId);
      return;
    }

    localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pulling: false, lastResult: result });
    ProjectList.render();

    if (result.success) {
      const parsed = parseGitPullOutput(result.output);
      showGitToast({
        success: true,
        title: t('git.pullSuccessful'),
        message: parsed.message,
        details: parsed.details,
        duration: 4000
      });

      // Refresh dashboard async - keep old data, load new in background
      refreshDashboardAsync(projectId);
    } else {
      showGitToast({
        success: false,
        title: t('git.pullError'),
        message: result.error || t('common.errorOccurred'),
        duration: 6000
      });
    }
  } catch (e) {
    localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pulling: false });
    ProjectList.render();
    showGitToast({
      success: false,
      title: t('git.pullError'),
      message: e.message || t('common.errorOccurred'),
      duration: 6000
    });
  }
}

async function gitPush(projectId, overridePath) {
  const project = getProject(projectId);
  if (!project) return;
  localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pushing: true });
  ProjectList.render();
  try {
    const result = await api.git.push({ projectPath: overridePath || project.path });
    localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pushing: false, lastResult: result });
    ProjectList.render();

    if (result.success) {
      const parsed = parseGitPushOutput(result.output);
      showGitToast({
        success: true,
        title: t('git.pushSuccessful'),
        message: parsed.message,
        details: parsed.details,
        duration: 4000
      });

      // Refresh dashboard async - keep old data, load new in background
      refreshDashboardAsync(projectId);
    } else {
      showGitToast({
        success: false,
        title: t('git.pushError'),
        message: result.error || t('common.errorOccurred'),
        duration: 6000
      });
    }
  } catch (e) {
    localState.gitOperations.set(projectId, { ...localState.gitOperations.get(projectId), pushing: false });
    ProjectList.render();
    showGitToast({
      success: false,
      title: t('git.pushError'),
      message: e.message || t('common.errorOccurred'),
      duration: 6000
    });
  }
}

async function gitMergeAbort(projectId) {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const result = await api.git.mergeAbort({ projectPath: project.path });

    if (result.success) {
      // Clear merge state
      localState.gitOperations.set(projectId, {
        ...localState.gitOperations.get(projectId),
        mergeInProgress: false,
        conflicts: [],
        lastResult: result
      });
      ProjectList.render();

      showGitToast({
        success: true,
        title: t('git.mergeAborted'),
        message: t('git.mergeAbortedSuccess'),
        duration: 4000
      });

      // Refresh dashboard
      refreshDashboardAsync(projectId);
    } else {
      showGitToast({
        success: false,
        title: t('git.abortError'),
        message: result.error || t('common.errorOccurred'),
        duration: 6000
      });
    }
  } catch (e) {
    showGitToast({
      success: false,
      title: t('git.abortError'),
      message: e.message || t('common.errorOccurred'),
      duration: 6000
    });
  }
}

// ========== FIVEM ==========
async function startFivemServer(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;
  localState.fivemServers.set(projectIndex, { status: 'starting', logs: [] });
  ProjectList.render();
  try {
    await api.fivem.start({
      projectIndex,
      projectPath: project.path,
      runCommand: project.fivemConfig?.runCommand || project.runCommand
    });
    localState.fivemServers.set(projectIndex, { status: 'running', logs: [] });
  } catch (e) {
    localState.fivemServers.set(projectIndex, { status: 'stopped', logs: [] });
  }
  ProjectList.render();
}

async function stopFivemServer(projectIndex) {
  await api.fivem.stop({ projectIndex });
  localState.fivemServers.set(projectIndex, { status: 'stopped', logs: localState.fivemServers.get(projectIndex)?.logs || [] });
  ProjectList.render();
}

function openFivemConsole(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  // Create FiveM console as a terminal tab (same location as other terminals)
  TerminalManager.createTypeConsole(project, projectIndex);
}

// Register FiveM listeners - write to TerminalManager's FiveM console
api.fivem.onData(({ projectIndex, data }) => {
  // Update local state logs
  const server = localState.fivemServers.get(projectIndex) || { status: 'running', logs: [] };
  server.logs.push(data);
  if (server.logs.join('').length > 10000) server.logs = [server.logs.join('').slice(-10000)];
  localState.fivemServers.set(projectIndex, server);

  // Write to TerminalManager's FiveM console
  TerminalManager.writeTypeConsole(projectIndex, 'fivem', data);
});

api.fivem.onExit(({ projectIndex, code }) => {
  localState.fivemServers.set(projectIndex, { status: 'stopped', logs: localState.fivemServers.get(projectIndex)?.logs || [] });

  // Write exit message to console
  TerminalManager.writeTypeConsole(projectIndex, 'fivem', `\r\n[Server exited with code ${code}]\r\n`);

  ProjectList.render();
});

// Legacy FiveM listeners via the service (kept for compatibility)
FivemService.registerFivemListeners(
  // onData callback - update local state
  (projectIndex, data) => {
    const server = localState.fivemServers.get(projectIndex) || { status: 'running', logs: [] };
    server.logs.push(data);
    if (server.logs.join('').length > 10000) server.logs = [server.logs.join('').slice(-10000)];
    localState.fivemServers.set(projectIndex, server);
  },
  // onExit callback - update status
  (projectIndex, code) => {
    localState.fivemServers.set(projectIndex, { status: 'stopped', logs: localState.fivemServers.get(projectIndex)?.logs || [] });
    ProjectList.render();
  },
  // onError callback - update error UI
  (projectIndex, error) => {
    TerminalManager.handleTypeConsoleError(projectIndex, error);
  }
);

// ========== WEBAPP ==========
async function startWebAppServer(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  const mod = await _webappService();
  if (!mod) return;
  await mod.startDevServer(projectIndex);
  ProjectList.render();
}

async function stopWebAppServer(projectIndex) {
  const mod = await _webappService();
  if (!mod) return;
  await mod.stopDevServer(projectIndex);
  ProjectList.render();
}

function openWebAppConsole(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  TerminalManager.createTypeConsole(project, projectIndex);
}

function refreshWebAppInfoPanel(projectIndex) {
  // Find webapp console wrapper and re-render info if the Info tab is active
  const consoleTerminal = TerminalManager.getTypeConsoleTerminal(projectIndex, 'webapp');
  if (!consoleTerminal) return;
  const wrappers = document.querySelectorAll('.terminal-wrapper.webapp-wrapper');
  wrappers.forEach(wrapper => {
    const activeTab = wrapper.querySelector('.webapp-view-tab.active');
    if (activeTab && activeTab.dataset.view === 'info') {
      const projects = projectsState.get().projects;
      const project = projects[projectIndex];
      if (project) {
        // The panel is on screen already, so redrawing one of its views a tick
        // later is invisible; what must not happen is throwing at it.
        _webappPanel().then(mod => mod && mod.renderInfoView(wrapper, projectIndex, project, { t }));
      }
    }
  });
}

// Register WebApp listeners - write to TerminalManager's WebApp console
api.webapp.onData(({ projectIndex, data }) => {
  TerminalManager.writeTypeConsole(projectIndex, 'webapp', data);
});

api.webapp.onExit(({ projectIndex, code }) => {
  TerminalManager.writeTypeConsole(projectIndex, 'webapp', `\r\n[Dev server exited with code ${code}]\r\n`);
  ProjectList.render();
});

api.webapp.onPortDetected(({ projectIndex, port }) => {
  ProjectList.render();
  // Re-render Info panel if currently visible
  refreshWebAppInfoPanel(projectIndex);
});

// ========== MCP Terminal (create/send/close from MCP tools) ==========

// Pending send commands queued while a terminal is still being created
const _mcpPendingSends = new Map(); // projectId -> [{ command, timestamp }]
// Track the last terminal created by MCP per project
const _mcpLastCreatedTerminal = new Map(); // projectId -> terminalId

if (api.mcpTerminal) {
  api.mcpTerminal.onCreate(async (data) => {
    try {
      const project = getProject(data.projectId);
      if (!project) {
        console.warn(`[MCP Terminal] Project not found: ${data.projectId}`);
        return;
      }
      const mode = data.mode || 'terminal';
      console.log(`[MCP Terminal] Creating terminal for "${project.name}" (${mode})`);

      // For chat mode, pass initialPrompt from pending sends if any
      let initialPrompt = null;
      if (mode === 'chat') {
        const pending = _mcpPendingSends.get(data.projectId);
        if (pending && pending.length > 0) {
          initialPrompt = pending.shift().command;
          if (!pending.length) _mcpPendingSends.delete(data.projectId);
        }
      }

      await TerminalManager.createTerminal(project, {
        mode,
        runClaude: mode === 'chat',
        initialPrompt,
        background: true,
      });

      // Track the last created terminal for this project
      const terminals = terminalsState.get().terminals;
      let lastId = null;
      for (const [id, td] of terminals) {
        if (td.project?.id === data.projectId) lastId = id;
      }
      if (lastId !== null) _mcpLastCreatedTerminal.set(data.projectId, lastId);

      // Flush remaining pending sends for PTY terminals
      if (mode !== 'chat' && lastId !== null) {
        const pending = _mcpPendingSends.get(data.projectId);
        if (pending && pending.length > 0) {
          for (const p of pending) {
            api.terminal.input({ id: lastId, data: p.command + '\r' });
          }
          _mcpPendingSends.delete(data.projectId);
        }
      }
    } catch (e) {
      console.error('[MCP Terminal] Create error:', e);
    }
  });

  api.mcpTerminal.onSend((data) => {
    try {
      const terminals = terminalsState.get().terminals;

      // Find the best target: prefer last MCP-created terminal, then last terminal for project
      let targetId = _mcpLastCreatedTerminal.get(data.projectId) || null;
      if (targetId && !terminals.has(targetId)) {
        _mcpLastCreatedTerminal.delete(data.projectId);
        targetId = null;
      }
      if (targetId === null) {
        // Fallback: find the LAST (most recent) terminal for this project
        for (const [id, td] of terminals) {
          if (td.project?.id === data.projectId) targetId = id;
        }
      }

      if (targetId === null) {
        // No terminal yet - queue the command for when one is created
        console.log(`[MCP Terminal] No terminal yet for ${data.projectId}, queuing command`);
        if (!_mcpPendingSends.has(data.projectId)) _mcpPendingSends.set(data.projectId, []);
        _mcpPendingSends.get(data.projectId).push({ command: data.command, timestamp: Date.now() });
        // Auto-expire queued commands after 30s
        setTimeout(() => {
          const pending = _mcpPendingSends.get(data.projectId);
          if (pending) {
            const now = Date.now();
            const filtered = pending.filter(p => now - p.timestamp < 30000);
            if (filtered.length) _mcpPendingSends.set(data.projectId, filtered);
            else _mcpPendingSends.delete(data.projectId);
          }
        }, 30000);
        return;
      }

      const termData = terminals.get(targetId);
      // Same refusal as tab_send: typing into a tab that shows the CLI's
      // approval dialog would answer it Yes.
      if (termData?.mode !== 'chat' && TerminalManager.refusesAgentInput(termData)) {
        console.warn(`[MCP Terminal] Refused send to terminal ${targetId}: it is waiting on a permission prompt`);
        return;
      }
      console.log(`[MCP Terminal] Sending to terminal ${targetId} (mode=${termData?.mode || '?'}): ${data.command}`);

      if (termData?.mode === 'chat' && termData?.chatView) {
        // Chat tab: use ChatView.sendMessage() instead of PTY input
        termData.chatView.sendMessage(data.command, [], [], { background: true });
      } else {
        // PTY terminal: write to node-pty
        api.terminal.input({ id: targetId, data: data.command + '\r' });
      }
    } catch (e) {
      console.error('[MCP Terminal] Send error:', e);
    }
  });

  api.mcpTerminal.onClose((data) => {
    try {
      const terminals = terminalsState.get().terminals;
      let targetId = null;
      if (data.terminalId) {
        // Support both string (chat-xxx) and numeric IDs
        targetId = terminals.has(data.terminalId) ? data.terminalId : parseInt(data.terminalId, 10);
      } else {
        // Find the LAST terminal for this project (most likely the one user wants to close)
        for (const [id, td] of terminals) {
          if (td.project?.id === data.projectId) targetId = id;
        }
      }
      if (targetId === null || !terminals.has(targetId)) {
        console.warn(`[MCP Terminal] No terminal found to close for project: ${data.projectId}`);
        return;
      }
      console.log(`[MCP Terminal] Closing terminal ${targetId}`);
      if (TerminalManager.closeTerminal(targetId, { background: true, closedBy: 'mcp-terminal' }) === false) {
        console.warn(`[MCP Terminal] ${targetId} not closed: a pilot whose sessions are still open`);
      }
    } catch (e) {
      console.error('[MCP Terminal] Close error:', e);
    }
  });
}

// ========== MCP Tab orchestration (phase 1: create/send/close) ==========
// Response pattern: main forwards mcp-tab:<action> with { requestId, ... };
// we apply the action, then write the result to
// `<dataDir>/tabs/responses/<requestId>.json`. The MCP tool polls for it.

function _writeTabResponse(requestId, payload) {
  if (!requestId) return;
  try {
    const respDir = path.join(dataDir, 'tabs', 'responses');
    if (!fs.existsSync(respDir)) fs.mkdirSync(respDir, { recursive: true });
    const file = path.join(respDir, `${requestId}.json`);
    fsp.writeFile(file, JSON.stringify(payload)).catch(() => {});
  } catch (_) {}
}

if (api.mcpTab) {
  api.mcpTab.onCreate(async (data) => {
    const requestId = data.requestId;
    try {
      const project = getProject(data.projectId);
      if (!project) {
        _writeTabResponse(requestId, { ok: false, error: `Project not found: ${data.projectId}` });
        return;
      }
      const mode = data.mode === 'chat' ? 'chat' : 'terminal';
      // The ticket the new session works on, looked up before the tab opens
      // so it is linked from the start, as the Tickets panel links one.
      const ticket = mode === 'chat' && data.ticket
        ? await ticketForNewTab(api.issueTrackers, data.ticket)
        : { link: null, key: null, note: null };
      const existingTabIds = new Set(
        Array.from(terminalsState.get().terminals.values())
          .map(t => t.tabId)
          .filter(Boolean)
      );

      // Honor bypass-permissions: prefer the explicit MCP flag, fall back
      // to the user's global setting (same default as creating a tab from
      // the UI). `_createChatTerminal` applies per-project overrides on top.
      const skipPermissions = typeof data.skipPermissions === 'boolean'
        ? data.skipPermissions
        : !!settingsState.get().skipPermissions;

      // A session another one opens joins the caller's topic, unless told
      // otherwise (terminal/topics.js topicForSpawn): what it opens to split
      // or relaunch its work stays in its group.
      const topic = topicForSpawn(data, terminalsState.get().terminals);
      const caller = data.callerTabId ? TerminalManager.getTabByTabId(data.callerTabId) : null;
      // In a topic that has a pilot, a session of the topic that is not its
      // pilot leads what it opens there (terminal/topics.js ledByForSpawn):
      // it briefed it, so it hears when the new session's work lands or waits
      // on it, which the topic's pilot never heard of.
      const ledBy = ledByForSpawn(caller?.data, topic, mode, terminalsState.get().terminals);

      // Its first message is the calling session's, not the user's: framed
      // with who sent it (chat/sessionMessages.js), like every later one.
      const brief = mode === 'chat' && data.prompt
        ? sessionMessageFor(data.prompt, {
          // The topic it joins, and its lead there: a brief from the topic's
          // pilot, or from the session that leads it, says so.
          to: { data: { mode, topic, ...(ledBy ? { ledBy } : {}) } },
          from: caller,
          fromTabId: data.callerTabId,
          terminals: terminalsState.get().terminals,
        })
        : null;

      // In the background: an agent's tab never takes the user off theirs,
      // nor off the project on screen, nor out of the field they type in.
      await TerminalManager.createTerminal(project, {
        mode,
        runClaude: mode === 'chat',
        skipPermissions,
        background: true,
        // A name the agent gave is kept: the first message does not rename it.
        ...(data.name ? { name: data.name, nameCustom: true } : {}),
        ...(brief ? { initialPrompt: brief } : {}),
        ...(ticket.link ? { initialTickets: [ticket.link] } : {}),
        ...(topic ? { topic } : {}),
        // Led by the session that opened it, which hears its done and ready
        // reports (services/PilotReports.js); its tab says so.
        ...(ledBy ? { ledBy } : {}),
      });

      // Find the tabId that was just created (the new one for this project).
      const terminals = terminalsState.get().terminals;
      let created = null;
      let createdId = null;
      for (const [id, td] of terminals) {
        if (td.tabId && !existingTabIds.has(td.tabId) && td.project?.id === project.id) {
          created = td;
          createdId = id;
          break;
        }
      }
      const newTabId = created?.tabId || null;
      if (!newTabId) {
        _writeTabResponse(requestId, { ok: false, error: 'Tab was created but tabId could not be resolved' });
        return;
      }
      // Opened for a ticket: the session works on it, as one opened from a
      // Tickets tab does. Its Tickets tab knows it, and a report it sends a
      // pilot can become a ticket in the same tracker (services/TicketSessions.js).
      if (ticket.link) require('./src/renderer/services/TicketSessions').markTicket(createdId, ticket.link.ref, ticket.link.connectionId);
      // Who opened it: while it works, what it sends back will wake its
      // opener, which may rest meanwhile (services/PilotReports.js wakesItself).
      // Read only as a turn ends, never drawn: no redraw to notify.
      if (data.callerTabId) created.openedBy = data.callerTabId;
      // The tab tools read tabs.json: the new tab is in it before the caller
      // learns its id, or a tab_send sent right away finds nothing.
      _writeTabsSnapshot({ sync: true });
      // The topic it joined, read back from the tab, and why none when the
      // caller could expect one: the model relays it rather than assume.
      const joined = created.topic?.name || null;
      const topicNote = !joined && topic ? 'This kind of tab cannot be in a topic.'
        : !joined && !data.topic && !data.callerTabId ? 'Not in a topic: the calling session could not be told apart (only a chat session passes its topic on).'
          : null;
      // The caller leads it: said up front, so it expects the reports, and
      // knows which ones do not come to it.
      const pilotNote = ledBy ? 'You lead this session: you are told when its work lands or waits on you (its done and ready reports). Its questions and the work it finds go to the topic\'s pilot.' : null;
      _writeTabResponse(requestId, {
        ok: true, tabId: newTabId, mode, projectId: project.id, skipPermissions, topic: joined,
        ...(topicNote ? { topicNote } : {}),
        ...(pilotNote ? { pilotNote } : {}),
        ...(ticket.link ? { ticket: ticket.key } : {}),
        ...(ticket.note ? { ticketNote: ticket.note } : {}),
      });
    } catch (e) {
      console.error('[MCP Tab] create error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  api.mcpTab.onSend((data) => {
    const requestId = data.requestId;
    try {
      // To a chat tab it goes framed as the sending session's message
      // (chat/sessionMessages.js): the session reading it knows the user did
      // not write it, and the chat draws it apart from the user's prompts.
      const to = TerminalManager.getTabByTabId(data.tabId);
      const from = data.callerTabId ? TerminalManager.getTabByTabId(data.callerTabId) : null;
      const content = sessionMessageFor(data.content, {
        to,
        from,
        fromTabId: data.callerTabId,
        // Whether the sender leads the receiver, as the session that opened it.
        terminals: terminalsState.get().terminals,
      });
      // Who hears the end of what it is given now (terminal/topics.js
      // ledByAfterMessage): read before the message lifts the hold it may answer.
      const ledBy = ledByAfterMessage(from?.data, to?.data);
      // A send can also put a chat session on hold until the next message
      // reaches it (`hold`: why, in a line), named after the tab that sent it
      // (`callerTabId`, stamped by that session's hook, main/services/SessionCallerStamp.js).
      const hold = typeof data.hold === 'string' && data.hold.trim() ? { reason: data.hold, by: data.callerTabId || null } : null;
      const result = TerminalManager.sendToTab(data.tabId, content, { background: true, ...(hold ? { hold } : {}) });
      // Who wrote to it last: while it works on that, what it sends back will
      // wake the sender, which may rest meanwhile (services/PilotReports.js wakesItself).
      // Read only as a turn ends, never drawn: no redraw to notify.
      if (result?.ok && data.callerTabId && data.callerTabId !== data.tabId) {
        const target = TerminalManager.getTabByTabId(data.tabId)?.data;
        if (target) target.briefedBy = data.callerTabId;
      }
      if (result?.ok && ledBy !== undefined && to) {
        updateTerminal(to.id, { ledBy });
        // Its tab says whether the topic's pilot took the end of its work over.
        TerminalManager.refreshLedMarks?.();
        saveTerminalSessions();
      }
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] send error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  api.mcpTab.onClose((data) => {
    const requestId = data.requestId;
    try {
      const result = TerminalManager.closeTabByTabId(data.tabId, { background: true, closedBy: 'mcp' });
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] close error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 3: switch the active sidebar panel.
  // Clicks the real nav element rather than reimplementing the switch, so scroll
  // save/restore, the leave/activate hooks and activeTab persistence all stay in
  // one place (see the .nav-tab onclick handler).
  api.mcpTab.onNavigate((data) => {
    const requestId = data.requestId;
    try {
      const target = String(data.tab || '').trim();
      if (!target) {
        _writeTabResponse(requestId, { ok: false, error: 'Missing "tab"' });
        return;
      }

      const from = document.querySelector('.nav-tab[data-tab].active')?.dataset.tab
        || (document.getElementById('btn-settings')?.classList.contains('active') ? 'settings' : null);

      // Settings is a standalone button, not a data-tab entry.
      if (target === 'settings') {
        const btn = document.getElementById('btn-settings');
        if (!btn) {
          _writeTabResponse(requestId, { ok: false, error: 'Settings button not found' });
          return;
        }
        btn.click();
        _writeTabResponse(requestId, { ok: true, from, to: 'settings', wasHidden: false });
        return;
      }

      const el = document.querySelector(`.nav-tab[data-tab="${CSS.escape(target)}"]`);
      if (!el) {
        const available = [...document.querySelectorAll('.nav-tab[data-tab]')].map(n => n.dataset.tab);
        _writeTabResponse(requestId, {
          ok: false,
          error: `Unknown tab "${target}"`,
          available,
        });
        return;
      }

      // Unpinned tabs live in the More menu but the element still exists and
      // still switches correctly — worth reporting so the caller can say so.
      const wasHidden = el.classList.contains('nav-tab--hidden');
      el.click();

      _writeTabResponse(requestId, { ok: true, from, to: target, wasHidden });
    } catch (e) {
      console.error('[MCP Tab] navigate error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 3: read back what the user is currently looking at. Purely DOM-derived
  // so it stays truthful even if a panel was opened by a click rather than by
  // ui_navigate.
  api.mcpTab.onUiState((data) => {
    const requestId = data.requestId;
    try {
      const settingsOpen = !!document.getElementById('btn-settings')?.classList.contains('active');
      const activeTab = document.querySelector('.nav-tab[data-tab].active')?.dataset.tab || null;

      const visible = [];
      const hidden = [];
      document.querySelectorAll('.nav-tab[data-tab]').forEach((el) => {
        (el.classList.contains('nav-tab--hidden') ? hidden : visible).push(el.dataset.tab);
      });

      _writeTabResponse(requestId, {
        ok: true,
        current: settingsOpen ? 'settings' : activeTab,
        settingsOpen,
        visible,
        hidden,
      });
    } catch (e) {
      console.error('[MCP Tab] ui_state error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 2: wait for a single tab to reach a terminal status.
  api.mcpTab.onWait(async (data) => {
    const requestId = data.requestId;
    try {
      const result = await TerminalManager.waitForTab(data.tabId, {
        targetStatuses: Array.isArray(data.targetStatuses) && data.targetStatuses.length
          ? data.targetStatuses
          : ['idle', 'awaiting_permission', 'error'],
        timeoutMs: data.timeoutMs,
      });
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] wait error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 2: wait for any of a list of tabs.
  api.mcpTab.onWaitAny(async (data) => {
    const requestId = data.requestId;
    try {
      const result = await TerminalManager.waitForAny(data.tabIds || [], {
        targetStatuses: Array.isArray(data.targetStatuses) && data.targetStatuses.length
          ? data.targetStatuses
          : ['idle', 'awaiting_permission', 'error'],
        timeoutMs: data.timeoutMs,
      });
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] wait_any error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 2: read buffered output / chat messages.
  api.mcpTab.onRead((data) => {
    const requestId = data.requestId;
    try {
      const result = TerminalManager.readOutputForTab(data.tabId, {
        afterCursor: data.afterCursor || 0,
        maxEntries: data.maxEntries || 200,
      });
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] read error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });

  // Phase 2: respond to a pending permission on a chat tab.
  api.mcpTab.onPermission((data) => {
    const requestId = data.requestId;
    try {
      const result = TerminalManager.respondPermissionForTab(data.tabId, {
        action: data.action,
        message: data.message || '',
        requestId: data.permissionRequestId || null,
      });
      _writeTabResponse(requestId, result);
    } catch (e) {
      console.error('[MCP Tab] permission error:', e);
      _writeTabResponse(requestId, { ok: false, error: e.message });
    }
  });
}

// Sync terminals.json + tabs.json so MCP tools can read tab state
// `terminals.json` is kept for the legacy `terminal_*` tools (backward compat).
// `tabs.json` is the rich state consumed by the `tab_*` orchestration tools.
let _termSyncTimer = null;
const { deriveTabStatus, getClosedTabs } = require('./src/renderer/state/terminals.state');

function _buildTabsSnapshot() {
  const termState = terminalsState.get();
  const terminals = termState.terminals;
  const legacy = [];
  const rich = [];
  for (const [id, td] of terminals) {
    // File viewers and type consoles (fivem/webapp/api) are not MCP tabs.
    if (td.type === 'file' || td.type === 'fivem' || td.type === 'webapp' || td.type === 'api') continue;

    legacy.push({
      id,
      projectId: td.project?.id || null,
      projectName: td.project?.name || td.name || '?',
      mode: td.mode || 'terminal',
      started: td.createdAt || null,
      tabId: td.tabId || null,
    });

    if (!td.tabId) continue;
    const status = deriveTabStatus(td);
    const details = td.mode === 'chat'
      ? {
          claudeSessionId: td.claudeSessionId || null,
          lastMessageRole: td.lastMessageRole || null,
          tokensUsed: typeof td.tokensUsed === 'number' ? td.tokensUsed : null,
          contextWindow: typeof td.contextWindow === 'number' ? td.contextWindow : null,
          pendingPermission: td.pendingPermission
            ? { requestId: td.pendingPermission.requestId || null, tool: td.pendingPermission.tool || null, summary: td.pendingPermission.summary || null }
            : null,
          // Put on hold by another session (tab_send `hold`) until a message
          // reaches it (terminal/sessionHold.js).
          held: td.onHold
            ? { reason: td.onHold.reason || '', byTabId: td.onHold.by || null, since: td.onHold.at || null }
            : null,
        }
      : {
          lastCommand: td.lastCommand || null,
          isPromptReady: td.status === 'ready',
          exitCode: typeof td.exitCode === 'number' ? td.exitCode : null,
          claudeSessionId: td.claudeSessionId || null,
        };

    rich.push({
      tabId: td.tabId,
      ptyId: typeof id === 'number' ? id : null,
      projectId: td.project?.id || null,
      projectName: td.project?.name || td.name || null,
      mode: td.mode || 'terminal',
      title: td.name || null,
      status,
      createdAt: td.createdAt || null,
      lastActivityAt: td.lastActivityAt || null,
      details,
    });
  }
  // The focused tab, so "the current conversation" is resolvable from outside.
  // lastActivityAt is NOT a substitute: a tab building in the background beats
  // the tab the user is actually looking at.
  const activeTd = termState.activeTerminal != null ? terminals.get(termState.activeTerminal) : null;
  // Tabs closed in the last few minutes, with who closed them, so the tab
  // tools can answer that rather than `Tab not found`.
  return { legacy, rich, activeTabId: activeTd?.tabId || null, closed: getClosedTabs() };
}

/**
 * @param {{ sync?: boolean }} [opts] `sync` when a tool is about to be told
 *   about a tab and must find it in the file (a tab just opened for it)
 */
function _writeTabsSnapshot({ sync = false } = {}) {
  try {
    const { legacy, rich, activeTabId, closed } = _buildTabsSnapshot();
    const legacyPath = path.join(dataDir, 'terminals.json');
    const richPath = path.join(dataDir, 'tabs.json');
    const legacyText = JSON.stringify(legacy, null, 2);
    const richText = JSON.stringify({ updatedAt: Date.now(), activeTabId, tabs: rich, closed }, null, 2);
    if (sync) {
      fs.writeFileSync(legacyPath, legacyText);
      fs.writeFileSync(richPath, richText);
      return;
    }
    fsp.writeFile(legacyPath, legacyText).catch(() => {});
    fsp.writeFile(richPath, richText).catch(() => {});
  } catch (_) {}
}

terminalsState.subscribe(() => {
  if (_termSyncTimer) clearTimeout(_termSyncTimer);
  _termSyncTimer = setTimeout(_writeTabsSnapshot, 500);
});
// Periodic refresh so lastActivityAt stays fresh even without state events
setInterval(_writeTabsSnapshot, 3000);

// ========== API ==========
async function startApiServer(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  const mod = await _apiService();
  if (!mod) return;
  await mod.startApiServer(projectIndex);
  ProjectList.render();
}

async function stopApiServer(projectIndex) {
  const mod = await _apiService();
  if (!mod) return;
  await mod.stopApiServer(projectIndex);
  ProjectList.render();
}

function openApiConsole(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  TerminalManager.createTypeConsole(project, projectIndex);
}

// Register API listeners - state + TerminalManager console
api.api.onData(({ projectIndex, data }) => {
  _apiState().then(mod => mod && mod.addApiLog(projectIndex, data));
  TerminalManager.writeTypeConsole(projectIndex, 'api', data);
});

api.api.onExit(({ projectIndex, code }) => {
  _apiState().then(mod => {
    if (!mod) return;
    mod.setApiServerStatus(projectIndex, 'stopped');
    mod.setApiPort(projectIndex, null);
    ProjectList.render();
  });
  TerminalManager.writeTypeConsole(projectIndex, 'api', `\r\n[API server exited with code ${code}]\r\n`);
});

api.api.onPortDetected(({ projectIndex, port }) => {
  _apiState().then(mod => {
    if (!mod) return;
    mod.setApiPort(projectIndex, port);
    ProjectList.render();
  });
});

// ========== DISCORD ==========
async function startDiscordBot(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  const mod = await _discordService();
  if (!mod) return;
  await mod.startBot(projectIndex);
  ProjectList.render();
}

async function stopDiscordBot(projectIndex) {
  const mod = await _discordService();
  if (!mod) return;
  await mod.stopBot(projectIndex);
  ProjectList.render();
}

function openDiscordConsole(projectIndex) {
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  TerminalManager.createTypeConsole(project, projectIndex);
}

async function scanDiscordCommands(projectIndex) {
  const mod = await _discordService();
  if (!mod) return;
  await mod.scanCommands(projectIndex);
}

// Register Discord listeners - write to TerminalManager's Discord console
api.discord.onData(({ projectIndex, data }) => {
  _discordState().then(mod => {
    if (!mod) return;
    mod.addDiscordLog(projectIndex, data);
    mod.setDiscordServerStatus(projectIndex, 'running');
  });
  TerminalManager.writeTypeConsole(projectIndex, 'discord', data);
});

api.discord.onExit(({ projectIndex, code }) => {
  _discordState().then(mod => {
    if (!mod) return;
    mod.setDiscordServerStatus(projectIndex, 'stopped');
    ProjectList.render();
  });
  TerminalManager.writeTypeConsole(projectIndex, 'discord', `\r\n[Bot exited with code ${code}]\r\n`);
});

api.discord.onStatusChange(({ projectIndex, status, botName, guildCount }) => {
  _discordState().then(mod => {
    if (!mod) return;
    if (status) mod.setDiscordServerStatus(projectIndex, status);
    if (botName !== undefined || guildCount !== undefined) {
      mod.setDiscordBotInfo(projectIndex, { botName, guildCount });
    }
    ProjectList.render();
  });
});

// ========== DELETE PROJECT ==========
async function deleteProjectUI(projectId) {
  const project = getProject(projectId);
  if (!project) return;
  const projectIndex = getProjectIndex(projectId);

  // Capture cloud state before deletion
  const wasCloudSynced = cloudConnected && cloudUploadStatus.get(projectId)?.synced;
  const projectName = project.name || path.basename(project.path);

  const confirmed = await ModalComponent.showConfirm({
    title: t('projects.deleteProject') || 'Delete project',
    message: t('projects.confirmDelete', { name: project.name }) || `Delete "${project.name}"?`,
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;

  // Stop any type-specific running processes (e.g., FiveM server)
  const deleteTypeHandler = registry.forProject(project);
  if (deleteTypeHandler.onProjectDelete) {
    deleteTypeHandler.onProjectDelete(project, projectIndex);
  }

  // Close all terminals associated with this project
  let closedTerminalCount = 0;
  const terminals = terminalsState.get().terminals;
  const terminalIdsToClose = [];
  terminals.forEach((term, id) => {
    if (term.projectIndex === projectIndex) {
      terminalIdsToClose.push(id);
    }
  });
  terminalIdsToClose.forEach(id => {
    TerminalManager.closeTerminal(id, { closedBy: 'project-removed' });
    closedTerminalCount++;
  });
  if (closedTerminalCount > 0) {
    showToast({
      type: 'info',
      title: t('projects.terminalsClosedWithProject', { count: closedTerminalCount })
    });
  }

  const projects = projectsState.get().projects.filter(p => p.id !== projectId);
  let rootOrder = projectsState.get().rootOrder;
  if (project.folderId === null) {
    rootOrder = rootOrder.filter(id => id !== projectId);
  }

  projectsState.set({ projects, rootOrder });
  saveProjects();
  clearProjectSessions(projectId);

  if (projectsState.get().selectedProjectFilter === projectIndex) {
    setSelectedProjectFilter(null);
  }
  ProjectList.render();
  TerminalManager.filterByProject(projectsState.get().selectedProjectFilter);

  // Propose to delete cloud copy if project was synced
  if (wasCloudSynced) {
    const cloudConfirmed = await ModalComponent.showConfirm({
      title: t('cloud.deleteCloudCopyTitle'),
      message: t('cloud.deleteCloudCopyMessage', { name: projectName }),
      confirmLabel: t('cloud.deleteCloudCopyConfirm'),
      cancelLabel: t('cloud.deleteCloudCopyKeep'),
      danger: true,
    });
    if (cloudConfirmed) {
      try {
        await api.cloud.deleteProject({ projectId, projectName });
        showToast({ type: 'success', title: t('cloud.deleteSuccess'), message: projectName });
      } catch (err) {
        showToast({ type: 'error', title: t('cloud.deleteError'), message: err.message });
      }
    }
  }
  cloudUploadStatus.delete(projectId);
}

// ========== TERMINAL CREATION WRAPPER ==========
function createTerminalForProject(project) {
  TerminalManager.createTerminal(project, {
    skipPermissions: settingsState.get().skipPermissions
  });
}

/**
 * A claude.ai/code session continued in a local project: the project shown as
 * if picked in the sidebar, and a terminal tab running `claude --teleport`,
 * which checks out the session's branch and brings its conversation over.
 *
 * A session brought over before resumes its local copy instead, in the
 * project that copy was made in and in the default tab mode: a second
 * teleport would only make a second copy.
 */
function teleportCloudSession(project, session) {
  if (!session?.id) return null;
  const projects = projectsState.get().projects;
  const local = session.local
    ? projects.find((p) => p.path === session.local.projectPath) || null
    : null;
  const target = local || project;
  if (!target) return null;
  const projectIndex = projects.findIndex((p) => p.id === target.id);
  document.querySelector('[data-tab="claude"]')?.click();
  if (projectIndex !== -1) {
    setSelectedProjectFilter(projectIndex);
    ProjectList.render();
    TerminalManager.filterByProject(projectIndex);
  }
  const name = _truncateModalText(session.title || '', 40) || null;
  if (local) {
    return TerminalManager.resumeSession(local, session.local.localSessionId, {
      skipPermissions: settingsState.get().skipPermissions,
      name,
    });
  }
  return TerminalManager.createTerminal(target, {
    teleportSessionId: session.id,
    skipPermissions: settingsState.get().skipPermissions,
    name,
  });
}

/**
 * Clone the repository of a claude.ai session that has no checkout here yet,
 * then continue the session in the new project (or just open it, from the
 * group's own "Clone" button).
 */
function cloneForCloudSession(group, session) {
  if (!group?.repoUrl) return;
  openNewProject({
    presetRepoUrl: group.repoUrl,
    onCreated: session ? (project) => teleportCloudSession(project, session) : null,
  });
}

/**
 * A chat started from the Tickets screen: on the chosen project, shown as if
 * picked in the sidebar, with the ticket linked and its content in the
 * composer, unsent. With `worktree`, in its own git worktree, its brief in
 * the composer all the same (services/TicketSessions.js). With `topic`, the
 * session opens in that topic.
 */
async function startChatFromTicket(project, { draftPrompt, initialTickets, topic = null, worktree = null }) {
  const projectIndex = projectsState.get().projects.findIndex((p) => p.id === project.id);
  document.querySelector('[data-tab="claude"]')?.click();
  if (projectIndex !== -1) {
    setSelectedProjectFilter(projectIndex);
    ProjectList.render();
    TerminalManager.filterByProject(projectIndex);
  }
  if (worktree) {
    try {
      const { id } = await require('./src/renderer/services/TicketSessions').launch({ project, topic, ...worktree });
      return id;
    } catch (e) {
      // The ticket's session, or a session in its worktree, is already open:
      // that one is shown rather than a second one opened beside it.
      if (e.code === 'SESSION_EXISTS' && TerminalManager.revealTab(e.tabId)) {
        showToast({ type: 'info', message: e.message });
        return e.tabId;
      }
      showToast({ type: 'error', title: t('ticketSessions.worktreeFailed'), message: e.message });
      return null;
    }
  }
  return TerminalManager.createTerminal(project, {
    mode: 'chat',
    skipPermissions: settingsState.get().skipPermissions,
    draftPrompt,
    initialTickets,
    topic,
  });
}

function createBasicTerminalForProject(project) {
  TerminalManager.createTerminal(project, {
    runClaude: false
  });
}

// ========== WORKTREE CREATION ==========
async function openNewWorktreeModal(project) {
  // Load existing worktrees first
  let existingWorktrees = [];
  try {
    const wtResult = await api.git.worktreeList({ projectPath: project.path });
    if (wtResult?.success && wtResult.worktrees?.length > 1) {
      // Exclude main worktree (current project path)
      existingWorktrees = wtResult.worktrees.filter(wt => !wt.isMain);
    }
  } catch (_) {}

  const existingHtml = existingWorktrees.length > 0 ? `
    <div class="worktree-section">
      <p class="worktree-section-label">${escapeHtml(t('projects.worktreeExisting'))}</p>
      <div class="worktree-existing-list">
        ${existingWorktrees.map(wt => {
          const branchLabel = wt.detached ? wt.head?.substring(0, 7) : (wt.branch || '?');
          const wtDisplay = isRemoteProject(project) ? (remotePathLib.tryParse(wt.path)?.path || wt.path) : wt.path;
          const shortPath = wtDisplay.replace(/\\/g, '/').split('/').slice(-2).join('/');
          return `<button class="worktree-existing-item" data-wt-path="${escapeHtml(wt.path)}" data-wt-branch="${escapeHtml(branchLabel)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M6 3v12m0 0a3 3 0 100 6 3 3 0 000-6zm12-6a3 3 0 100-6 3 3 0 000 6zm0 0c0 4.5-1.5 6-6 6"/></svg>
            <span class="worktree-existing-branch">${escapeHtml(branchLabel)}</span>
            <span class="worktree-existing-path">${escapeHtml(shortPath)}</span>
          </button>`;
        }).join('')}
      </div>
    </div>
    <div class="worktree-divider"></div>` : '';

  const html = `
    <div class="worktree-modal-body">
      <div class="worktree-project-badge">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg>
        <span>${escapeHtml(project.name || project.path)}</span>
      </div>
      ${existingHtml}
      <div class="worktree-section">
        ${existingWorktrees.length > 0 ? `<p class="worktree-section-label">${escapeHtml(t('projects.worktreeCreateNew'))}</p>` : ''}
        <div class="worktree-input-wrap">
          <span class="worktree-branch-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="15" height="15"><path stroke-linecap="round" stroke-linejoin="round" d="M6 3v12m0 0a3 3 0 100 6 3 3 0 000-6zm12-6a3 3 0 100-6 3 3 0 000 6zm0 0c0 4.5-1.5 6-6 6"/></svg>
          </span>
          <input type="text" id="worktree-branch-input" class="worktree-input"
            placeholder="${t('projects.worktreeBranchPlaceholder')}"
            autocomplete="off" spellcheck="false">
        </div>
        <p class="worktree-hint">${t('projects.worktreeBranchLabel')}</p>
      </div>
    </div>
    <div class="worktree-modal-footer">
      <button class="worktree-btn-cancel" onclick="closeModal()">
        ${t('common.cancel')}
      </button>
      <button class="worktree-btn-create" id="worktree-create-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"/></svg>
        ${t('projects.worktreeCreate')}
      </button>
    </div>`;

  showModal(t('projects.newWorktree'), html);

  // Wire existing worktree buttons
  document.querySelectorAll('.worktree-existing-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const wtPath = btn.dataset.wtPath;
      const wtBranch = btn.dataset.wtBranch;
      closeModal();
      TerminalManager.createTerminal(project, {
        skipPermissions: settingsState.get().skipPermissions,
        cwd: wtPath,
        name: wtBranch
      });
    });
  });

  const input = document.getElementById('worktree-branch-input');
  const createBtn = document.getElementById('worktree-create-btn');
  if (!input || !createBtn) return;

  input.focus();

  async function doCreate() {
    const branchName = input.value.trim();
    if (!branchName) { input.focus(); return; }

    createBtn.disabled = true;
    createBtn.innerHTML = `<span class="worktree-btn-spinner"></span>${t('projects.worktreeCreating')}`;

    // Worktree path: sibling folder named <project>-<branch> (slashes → dashes).
    // A remote project's path is an ssh-remote:// URI: POSIX rules on its host,
    // never the local path module (win32 here would make a drive path of it).
    const safeBranch = branchName.replace(/[/\\:*?"<>|]/g, '-');
    const pathOps = isRemoteProject(project) ? remotePathLib : window.electron_nodeModules.path;
    const basePath = pathOps.dirname(project.path);
    const projectBase = pathOps.basename(project.path);
    const worktreePath = pathOps.join(basePath, `${projectBase}-${safeBranch}`);

    const result = await api.git.worktreeCreate({
      projectPath: project.path,
      worktreePath,
      newBranch: branchName
    });

    if (!result.success) {
      createBtn.disabled = false;
      createBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="13" height="13"><path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"/></svg>${t('projects.worktreeCreate')}`;
      showToast({ type: 'error', title: t('projects.worktreeError', { error: result.error }) });
      return;
    }

    closeModal();
    showToast({ type: 'success', title: t('projects.worktreeSuccess', { branch: branchName }) });

    // Open a tab in the same project, with the worktree path as cwd
    TerminalManager.createTerminal(project, {
      skipPermissions: settingsState.get().skipPermissions,
      cwd: worktreePath,
      name: safeBranch
    });
  }

  createBtn.addEventListener('click', doCreate);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doCreate();
  });
}

// ========== SESSIONS MODAL ==========
// Pin storage for modal (shared with TerminalManager via same file)
const _modalPinsFile = path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-pins.json');
let _modalPinsCache = null;

async function _loadModalPins() {
  if (_modalPinsCache) return _modalPinsCache;
  try {
    const raw = await fsp.readFile(_modalPinsFile, 'utf8');
    _modalPinsCache = JSON.parse(raw);
  } catch { _modalPinsCache = {}; }
  return _modalPinsCache;
}

async function _saveModalPins() {
  try { await fsp.writeFile(_modalPinsFile, JSON.stringify(_modalPinsCache || {}, null, 2), 'utf8'); } catch {}
}

// Names given to sessions inside Claude Terminal, written by the Sessions panel.
// Read fresh on every modal open rather than cached, so a rename made in the
// panel shows up here instead of the two lists disagreeing.
// Entries are `{ name, custom }`; bare strings predate the flag (non-custom).
const _modalNamesFile = path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-names.json');

async function _loadModalNames() {
  try {
    const raw = JSON.parse(await fsp.readFile(_modalNamesFile, 'utf8')) || {};
    const normalized = {};
    for (const [sid, entry] of Object.entries(raw)) {
      if (typeof entry === 'string') normalized[sid] = { name: entry, custom: false };
      else if (entry && entry.name) normalized[sid] = { name: entry.name, custom: !!entry.custom };
    }
    return normalized;
  } catch { return {}; }
}

async function _toggleModalPin(sessionId) {
  const pins = await _loadModalPins();
  if (pins[sessionId]) delete pins[sessionId]; else pins[sessionId] = true;
  _modalPinsCache = pins;
  await _saveModalPins();
  return !!pins[sessionId];
}

// Archiving, shared with the Sessions panel: the toggle state, the card
// button, the IPC call and its messages
const sessionArchive = require('./src/renderer/ui/components/terminal/sessionArchive');

// SVG sprites for session modal
const MODAL_SVG_DEFS = `<svg style="display:none" xmlns="http://www.w3.org/2000/svg">
  <symbol id="sm-chat" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></symbol>
  <symbol id="sm-bolt" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></symbol>
  <symbol id="sm-msg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></symbol>
  <symbol id="sm-clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></symbol>
  <symbol id="sm-branch" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></symbol>
  <symbol id="sm-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></symbol>
  <symbol id="sm-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></symbol>
  <symbol id="sm-search" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></symbol>
  <symbol id="sm-pin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 11V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v7"/><path d="M5 17h14"/><path d="M7 11l-2 6h14l-2-6"/></symbol>
  <symbol id="sm-move" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h5a2 2 0 0 0 2-2V6a2 2 0 0 1 2-2h7"/><polyline points="17 1 21 5 17 9"/></symbol>
  <symbol id="sm-monitor" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></symbol>
  <symbol id="sm-cloud" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></symbol>
  ${sessionArchive.archiveSymbols('sm')}
</svg>`;

// The sessions modal shows the same records as the Sessions panel, so it
// reads them with the same code. It used to carry its own copy of all four
// of these, and the copy had drifted: its date formatter knew only French.
const {
  cleanSessionText: _cleanModalSessionText,
  formatRelativeTime: _formatModalTime,
  truncateText: _truncateModalText,
  groupSessionsByTime: _groupModalSessions,
} = require('./src/renderer/ui/components/terminal/sessionCards');
const {
  loadCloudSessions,
  mountProjectCloudSessions,
} = require('./src/renderer/ui/components/terminal/cloudSessions');

async function _preprocessModalSessions(sessions) {
  const now = Date.now();
  const pins = await _loadModalPins();
  const names = await _loadModalNames();
  return sessions.map(session => {
    const promptResult = _cleanModalSessionText(session.firstPrompt);
    const summaryResult = _cleanModalSessionText(session.summary);
    const skillName = promptResult.skillName || summaryResult.skillName;
    const nameEntry = names[session.sessionId] || { name: '', custom: false };
    // A deliberately chosen name — renamed here or in Claude Code — outranks
    // every generated one and stays locked against auto renames on resume.
    const lockedName = nameEntry.custom ? nameEntry.name : session.customTitle;
    const customName = lockedName || nameEntry.name;
    let displayTitle = '', displaySubtitle = '', isSkill = false;
    // Same order as the Sessions panel: a name given inside Claude Terminal wins,
    // then the title Claude Code carries in the transcript (`custom-title`, else
    // `ai-title`), then the opening prompt, which can run to thousands of chars
    if (customName) { displayTitle = customName; displaySubtitle = (session.title !== customName ? session.title : '') || summaryResult.text || promptResult.text; }
    else if (session.title) { displayTitle = session.title; displaySubtitle = summaryResult.text || promptResult.text; }
    else if (summaryResult.text) { displayTitle = summaryResult.text; displaySubtitle = promptResult.text; }
    else if (promptResult.text) { displayTitle = promptResult.text; }
    else if (skillName) { displayTitle = '/' + skillName; isSkill = true; }
    else { displayTitle = t('newProject.untitledConversation'); }
    const hoursAgo = (now - new Date(session.modified).getTime()) / 3600000;
    const freshness = hoursAgo < 1 ? 'hot' : hoursAgo < 24 ? 'warm' : '';
    const searchText = (displayTitle + ' ' + displaySubtitle + ' ' + (session.gitBranch || '')
      + ' ' + customName).toLowerCase();
    const pinned = !!pins[session.sessionId];
    return { ...session, displayTitle, displaySubtitle, isSkill, nameLocked: Boolean(lockedName), freshness, searchText, pinned };
  });
}

// ── Moving a session to another project ──────────────────────────────────────

/**
 * True when a tab is currently running this Claude session.
 * Claude Code appends to the transcript as it goes, so moving the file under a
 * live session would corrupt it — the main process catches that too, but asking
 * here lets the UI explain it instead of failing mid-copy.
 */
function _isSessionLive(sessionId) {
  for (const termData of terminalsState.get().terminals.values()) {
    if (termData?.claudeSessionId === sessionId) return true;
  }
  return false;
}

function _moveSessionErrorMessage(result) {
  switch (result?.code) {
    case 'session-live': return t('sessions.move.errorLive');
    case 'collision': return t('sessions.move.errorCollision');
    case 'not-found': return t('sessions.move.errorNotFound');
    default: return result?.error || t('sessions.move.errorGeneric');
  }
}

/**
 * Ask which project to move a session to, then move it.
 * @param {object} session - Preprocessed session card data
 * @param {object} fromProject
 * @param {Function} onFinish - Called once the picker closes, moved or not
 */
function _showMoveSessionModal(session, fromProject, onFinish) {
  // A remote session lives on its host and is never re-filed from here
  if (refuseForRemote(fromProject, 'sessionMove')) return;
  if (_isSessionLive(session.sessionId)) {
    showToast({ type: 'warning', title: t('sessions.move.title'), message: t('sessions.move.errorLive') });
    return;
  }

  // A local transcript cannot be moved onto a host either
  const targets = projectsState.get().projects.filter(p => p.path !== fromProject.path && !isRemoteProject(p));
  if (targets.length === 0) {
    showToast({ type: 'info', title: t('sessions.move.title'), message: t('sessions.move.noTarget') });
    return;
  }

  // The sessions list and this picker share the one modal element, and the
  // sessions-only sizing would otherwise carry over
  document.getElementById('modal')?.classList.remove('modal--sessions');
  showModal(t('sessions.move.title'), `
    <div class="move-session">
      <p class="move-session-intro">${escapeHtml(t('sessions.move.intro', { name: _truncateModalText(session.displayTitle, 60) }))}</p>
      <div class="move-session-list">
        ${targets.map(p => `
          <button class="move-session-target" data-target-path="${escapeHtml(p.path)}">
            <span class="move-session-target-name">${escapeHtml(p.name)}</span>
            <span class="move-session-target-path">${escapeHtml(p.path)}</span>
          </button>`).join('')}
      </div>
      <p class="move-session-note">${escapeHtml(t('sessions.move.note'))}</p>
    </div>
  `);

  const listEl = document.querySelector('.move-session-list');
  listEl?.addEventListener('click', async (e) => {
    const btn = e.target.closest('.move-session-target');
    if (!btn || btn.disabled) return;
    listEl.querySelectorAll('.move-session-target').forEach(b => { b.disabled = true; });
    btn.classList.add('is-moving');

    const result = await api.claude.moveSession({
      sessionId: session.sessionId,
      fromProjectPath: fromProject.path,
      toProjectPath: btn.dataset.targetPath
    });

    const targetName = btn.querySelector('.move-session-target-name').textContent;
    closeModal();

    if (!result?.success) {
      showToast({ type: 'error', title: t('sessions.move.title'), message: _moveSessionErrorMessage(result) });
      // The picker replaced the sessions list, so bring the list back either way
      onFinish?.();
      return;
    }

    const strays = (result.warnings || []).find(w => w.startsWith('left-sidecars:'));
    showToast({
      type: 'success',
      title: t('sessions.move.done'),
      // A session that ran across several worktrees left traces in each of them
      message: strays
        ? t('sessions.move.doneStrays', { count: Number(strays.split(':')[1]) })
        : targetName
    });
    onFinish?.();
  });
}

function _buildModalCardHtml(s, index) {
  const freshClass = s.freshness ? ` session-card--${s.freshness}` : '';
  const pinnedClass = s.pinned ? ' session-card--pinned' : '';
  const archivedClass = s.archived ? ' session-card--archived' : '';
  const animClass = index < 10 ? ' session-card--anim' : ' session-card--instant';
  const skillClass = s.isSkill ? ' session-card-icon--skill' : '';
  const titleSkillClass = s.isSkill ? ' session-card-title--skill' : '';
  const iconId = s.isSkill ? 'sm-bolt' : 'sm-chat';
  const pinTitle = s.pinned ? t('sessions.unpin') : t('sessions.pin');

  return `<div class="session-card${freshClass}${pinnedClass}${archivedClass}${animClass}" data-sid="${s.sessionId}" style="--ci:${index < 10 ? index : 0}">
<div class="session-card-icon${skillClass}"><svg width="16" height="16"><use href="#${iconId}"/></svg></div>
<div class="session-card-body">
<span class="session-card-title${titleSkillClass}">${escapeHtml(_truncateModalText(s.displayTitle, 80))}</span>
${s.displaySubtitle ? `<span class="session-card-subtitle">${escapeHtml(_truncateModalText(s.displaySubtitle, 120))}</span>` : ''}
</div>
<div class="session-card-meta">
<span class="session-meta-item"><svg width="11" height="11"><use href="#sm-msg"/></svg>${s.messageCount}</span>
<span class="session-meta-item"><svg width="11" height="11"><use href="#sm-clock"/></svg>${_formatModalTime(s.modified)}</span>
${s.gitBranch ? `<span class="session-meta-branch"><svg width="10" height="10"><use href="#sm-branch"/></svg>${escapeHtml(s.gitBranch)}</span>` : ''}
</div>
<button class="session-card-pin" data-pin-sid="${s.sessionId}" title="${pinTitle}"><svg width="13" height="13"><use href="#sm-pin"/></svg></button>
<button class="session-card-move" data-move-sid="${s.sessionId}" title="${escapeHtml(t('sessions.move.title'))}"><svg width="13" height="13"><use href="#sm-move"/></svg></button>
${sessionArchive.archiveButtonHtml(s, 'sm')}
<div class="session-card-arrow"><svg width="12" height="12"><use href="#sm-arrow"/></svg></div>
</div>`;
}

async function showSessionsModal(project) {
  if (!project) return;

  // A remote project's transcripts live on its host and are read over the
  // channel. While the host is not connected, say where they are rather than
  // "no conversations".
  let remoteListing = null;
  // Archived sessions come too and are hidden below until asked for
  const listOptions = { includeArchived: true };
  if (isRemoteProject(project)) {
    try {
      remoteListing = await api.claude.sessionListing(project.path, listOptions);
    } catch (_) {
      remoteListing = null;
    }
    if (!remoteListing || remoteListing.disconnected) {
      const hostLabel = getProjectHost(project)?.hostLabel || t('ssh.unknownHost');
      showModal(t('terminals.resumeConversation') || 'Resume a conversation', `
        <div class="sessions-modal-empty">
          <p>${escapeHtml(t('ssh.terminal.historyOnHost', { host: hostLabel }))}</p>
          <button class="modal-btn primary" id="sessions-modal-remote-new">${escapeHtml(t('terminals.newConversation'))}</button>
        </div>
      `);
      const newBtn = document.getElementById('sessions-modal-remote-new');
      if (newBtn) newBtn.onclick = () => { closeModal(); createTerminalForProject(project); };
      return;
    }
  }

  // Sessions on claude.ai/code get a tab of their own. Local projects only:
  // the teleport writes into a checkout on this computer. Started before the
  // local read so the two overlap, and read with the project's account, which
  // is the one the teleport will run under.
  const withCloud = !isRemoteProject(project);
  const cloudListing = withCloud
    ? loadCloudSessions(api, { accountId: getProjectAccount(project.id) || null, projectPaths: [project.path] })
    : null;

  try {
    const sessions = remoteListing ? (remoteListing.sessions || []) : await api.claude.sessions(project.path, listOptions);
    const archivedCount = sessionArchive.countArchived(sessions);
    const visible = sessionArchive.visibleSessions(sessions);

    // With a claude.ai tab the dialog stays up even with no local session: a
    // user whose work so far happened on claude.ai is exactly who opens it.
    if ((!sessions || sessions.length === 0) && !withCloud) {
      showModal(t('terminals.resumeConversation') || 'Resume a conversation', `
        <div class="sessions-modal-empty">
          <p>${t('terminals.noTerminals') || 'No conversations yet'}</p>
          <button class="modal-btn primary" onclick="closeModal(); createTerminalForProject(projectsState.get().projects[${getProjectIndex(project.id)}])">
            ${t('terminals.newConversation') || 'New conversation'}
          </button>
        </div>
      `);
      return;
    }

    // Add sessions-modal-wide class to make the modal wider
    const modalEl = document.getElementById('modal');
    modalEl?.classList.add('modal--sessions');

    const processed = await _preprocessModalSessions(visible);
    const groups = _groupModalSessions(processed);
    const flatSessions = [];
    groups.forEach(g => g.sessions.forEach(s => flatSessions.push(s)));
    const sessionMap = new Map(flatSessions.map(s => [s.sessionId, s]));

    let cardIndex = 0;
    const groupsHtml = groups.map(group => {
      const cardsHtml = group.sessions.map(session => {
        const html = _buildModalCardHtml(session, cardIndex);
        cardIndex++;
        return html;
      }).join('');
      return `<div class="session-group" data-group-key="${group.key}">
        <div class="session-group-label">
          <span class="session-group-text">${group.label}</span>
          <span class="session-group-count">${group.sessions.length}</span>
          <span class="session-group-line"></span>
        </div>
        ${cardsHtml}
      </div>`;
    }).join('');

    const localCount = visible.length;
    // Open on claude.ai when there is nothing here to resume, archived or not
    let activeSource = withCloud && (sessions || []).length === 0 ? 'cloud' : 'local';
    const sourceTabsHtml = withCloud ? `
        <div class="sessions-source-tabs" role="tablist">
          <button class="sessions-source-tab${activeSource === 'local' ? ' active' : ''}" role="tab" data-source="local" aria-selected="${activeSource === 'local'}">
            <svg width="13" height="13"><use href="#sm-monitor"/></svg>
            <span>${escapeHtml(t('cloudSessions.localTab'))}</span>
            <span class="sessions-source-count">${localCount}</span>
          </button>
          <button class="sessions-source-tab sessions-source-tab--cloud${activeSource === 'cloud' ? ' active' : ''}" role="tab" data-source="cloud" aria-selected="${activeSource === 'cloud'}">
            <svg width="13" height="13"><use href="#sm-cloud"/></svg>
            <span>${escapeHtml(t('connectivity.claudeTab'))}</span>
            <span class="sessions-source-count" data-cloud-count></span>
          </button>
        </div>` : '';
    const localPaneHtml = localCount
      ? groupsHtml
      : `<div class="sessions-modal-empty"><p>${escapeHtml(archivedCount ? t('sessions.archive.allArchived') : (t('terminals.noTerminals') || 'No conversations yet'))}</p></div>`;

    showModal(t('terminals.resumeConversation') || 'Resume a conversation', `
      ${MODAL_SVG_DEFS}
      <div class="sessions-modal-modern">
        ${sourceTabsHtml}
        <div class="sessions-modal-toolbar">
          <div class="sessions-search-wrapper">
            <svg class="sessions-search-icon" width="13" height="13"><use href="#sm-search"/></svg>
            <input type="text" class="sessions-search" placeholder="${t('common.search') || 'Search'}..." />
          </div>
          ${withCloud ? '' : `<span class="sessions-count">${localCount}</span>`}
          ${sessionArchive.archiveToggleHtml(archivedCount)}
          <button class="sessions-new-btn">
            <svg width="14" height="14"><use href="#sm-plus"/></svg>
            ${t('common.new') || 'New'}
          </button>
        </div>
        <div class="sessions-list" data-source-pane="local"${activeSource === 'local' ? '' : ' hidden'}>
          ${localPaneHtml}
        </div>
        ${withCloud ? `<div class="sessions-list sessions-list--cloud" data-source-pane="cloud"${activeSource === 'cloud' ? '' : ' hidden'}></div>` : ''}
      </div>
    `);

    const listEl = document.querySelector('.sessions-modal-modern [data-source-pane="local"]');
    const cloudEl = document.querySelector('.sessions-modal-modern [data-source-pane="cloud"]');

    // Event delegation for clicks
    listEl?.addEventListener('click', async (e) => {
      const pinBtn = e.target.closest('.session-card-pin');
      if (pinBtn) {
        e.stopPropagation();
        const sid = pinBtn.dataset.pinSid;
        if (!sid) return;
        await _toggleModalPin(sid);
        // Invalidate cache in TerminalManager too
        _modalPinsCache = null;
        // Re-render
        showSessionsModal(project);
        return;
      }
      const moveBtn = e.target.closest('.session-card-move');
      if (moveBtn) {
        e.stopPropagation();
        const sid = moveBtn.dataset.moveSid;
        const session = sessionMap.get(sid);
        if (session) _showMoveSessionModal(session, project, () => showSessionsModal(project));
        return;
      }
      const archiveBtn = e.target.closest('.session-card-archive');
      if (archiveBtn) {
        e.stopPropagation();
        const sid = archiveBtn.dataset.archiveSid;
        if (!sid || archiveBtn.disabled) return;
        archiveBtn.disabled = true;
        const done = await sessionArchive.setSessionArchived({
          api,
          projectPath: project.path,
          sessionId: sid,
          archived: archiveBtn.dataset.archived !== '1',
          showToast,
        });
        if (done) showSessionsModal(project);
        else archiveBtn.disabled = false;
        return;
      }
      const card = e.target.closest('.session-card');
      if (!card) return;
      const sessionId = card.dataset.sid;
      if (!sessionId) return;
      const session = sessionMap.get(sessionId);
      // A user-chosen name passes through untouched; generated labels are
      // bounded so a prompt-only session can't flood the tab bar.
      const sessionName = (session?.nameLocked
        ? session.displayTitle
        : _truncateModalText(session?.displayTitle || '', 40)) || null;
      closeModal();
      TerminalManager.resumeSession(project, sessionId, {
        skipPermissions: settingsState.get().skipPermissions,
        name: sessionName,
        nameCustom: !!session?.nameLocked
      });
    });

    // New conversation button
    document.querySelector('.sessions-modal-modern .sessions-new-btn')?.addEventListener('click', () => {
      closeModal();
      createTerminalForProject(project);
    });

    // Show or hide archived sessions
    document.querySelector('.sessions-modal-modern .sessions-archived-toggle')?.addEventListener('click', () => {
      sessionArchive.setShowingArchived(!sessionArchive.isShowingArchived());
      showSessionsModal(project);
    });

    // Search
    const searchInput = document.querySelector('.sessions-modal-modern .sessions-search');
    // A cloud card is a title, a repository and a branch, all of it on screen,
    // so its text is what a search matches.
    const filterCloud = () => {
      if (!cloudEl || !searchInput) return;
      const query = searchInput.value.toLowerCase().trim();
      cloudEl.querySelectorAll('.session-card--cloud').forEach(card => {
        card.style.display = !query || card.textContent.toLowerCase().includes(query) ? '' : 'none';
      });
    };
    if (searchInput) {
      let searchTimer = null;
      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          filterCloud();
          const query = searchInput.value.toLowerCase().trim();
          const cards = listEl.querySelectorAll('.session-card');
          const groupEls = listEl.querySelectorAll('.session-group');
          const visibility = [];
          cards.forEach(card => {
            const sid = card.dataset.sid;
            const session = sessionMap.get(sid);
            visibility.push({ card, match: matchesSessionQuery(session, query) });
          });
          visibility.forEach(({ card, match }) => { card.style.display = match ? '' : 'none'; });
          groupEls.forEach(group => {
            const hasVisible = group.querySelector('.session-card:not([style*="display: none"])');
            group.style.display = hasVisible ? '' : 'none';
          });
        }, 150);
      });
      // Auto-focus search
      requestAnimationFrame(() => searchInput.focus());
    }

    if (withCloud && cloudEl) {
      const tabs = document.querySelectorAll('.sessions-modal-modern .sessions-source-tab');
      const showSource = (source) => {
        activeSource = source;
        tabs.forEach(tab => {
          const on = tab.dataset.source === source;
          tab.classList.toggle('active', on);
          tab.setAttribute('aria-selected', String(on));
        });
        listEl.hidden = source !== 'local';
        cloudEl.hidden = source !== 'cloud';
      };
      tabs.forEach(tab => tab.addEventListener('click', () => showSource(tab.dataset.source)));

      const countEl = document.querySelector('.sessions-modal-modern [data-cloud-count]');
      mountProjectCloudSessions(cloudEl, {
        api,
        project,
        listing: cloudListing,
        reload: () => loadCloudSessions(api, { accountId: getProjectAccount(project.id) || null, projectPaths: [project.path], force: true }),
        onTeleport: (session) => {
          closeModal();
          teleportCloudSession(project, session);
        },
        onShowAll: () => {
          closeModal();
          ConnectivityPanel.openClaudeSessions();
        },
        onDrawn: (res, mine) => {
          if (countEl) countEl.textContent = res.ok ? String(mine.length) : '';
          filterCloud();
        },
      });
    }

  } catch (error) {
    console.error('Error showing sessions modal:', error);
    showModal('Error', `<p>${t('terminals.resumeError') || 'Unable to load sessions'}</p>`);
  }
}

// Make functions available globally for inline handlers
window.closeModal = closeModal;
window.createTerminalForProject = createTerminalForProject;
window.projectsState = projectsState;

// ========== CLOUD STATE PERSISTENCE ==========
const _cloudStateFile = path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'cloud-state.json');

async function _loadCloudState() {
  try {
    if (await fileExists(_cloudStateFile)) {
      const raw = await fsp.readFile(_cloudStateFile, 'utf8');
      return JSON.parse(raw);
    }
  } catch {}
  return {};
}

async function _saveCloudState(partial) {
  try {
    const current = await _loadCloudState();
    const merged = { ...current, ...partial };
    await fsp.writeFile(_cloudStateFile, JSON.stringify(merged, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Cloud] Failed to save cloud state:', err.message);
  }
}

// ========== CLOUD UPLOAD ==========
// cloudUploadStatus: projectId -> { uploading?: boolean, synced?: boolean }
const cloudUploadStatus = new Map();
let cloudConnected = false;
let _activeUploadToast = null;

async function refreshCloudProjects() {
  try {
    const status = await api.cloud.status();
    if (!status.connected) return;
    const { projects: cloudProjects } = await api.cloud.getProjects();
    if (!cloudProjects || !Array.isArray(cloudProjects)) return;
    const cloudIds = new Set(cloudProjects.map(p => p.name)); // cloud name = project UUID
    const localProjects = projectsState.get().projects || [];

    // Persist cloud project IDs for deletion detection
    await _saveCloudState({ lastKnownCloudProjectIds: [...cloudIds] });

    for (const p of localProjects) {
      const cur = cloudUploadStatus.get(p.id) || {};
      if (cloudIds.has(p.id)) {
        cloudUploadStatus.set(p.id, {
          ...cur,
          synced: true,
          lastSync: cur.lastSync || null,
        });
      } else if (cur.synced) {
        cloudUploadStatus.delete(p.id);
      }
    }
    ProjectList.render();
  } catch (err) {
    if (err?.message?.includes('timed out') || err?.message?.includes('ECONNREFUSED') || err?.message?.includes('fetch')) {
      showToast({ type: 'warning', title: t('cloud.networkErrorTitle'), message: t('cloud.networkErrorMessage'), duration: 5000 });
    }
  }
}

async function cloudUploadProject(projectId) {
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (!project) return;

  // A remote project has no local folder to zip: say so, before any sync
  // existsSync on its URI.
  if (refuseForRemote(project, 'cloudUpload')) return;

  // Skip if project directory doesn't exist (e.g. synced from another machine)
  if (project.path && !fs.existsSync(project.path)) return;

  // Check cloud connection
  try {
    const status = await api.cloud.status();
    if (!status.connected) {
      showToast({ type: 'warning', title: t('cloud.uploadTitle'), message: t('cloud.disconnected') });
      return;
    }
  } catch {
    showToast({ type: 'warning', title: t('cloud.uploadTitle'), message: t('cloud.disconnected') });
    return;
  }

  // Prevent double upload on same project
  if (cloudUploadStatus.get(projectId)?.uploading) return;

  cloudUploadStatus.set(projectId, { ...cloudUploadStatus.get(projectId), uploading: true });
  ProjectList.render();

  const projectName = project.name || path.basename(project.path);

  // Check if project has a GitHub remote — use git clone if available (faster)
  let useGitClone = false;
  if (api.cloud.checkGitRemote) {
    try {
      const { hasGitHub } = await api.cloud.checkGitRemote({ projectPath: project.path });
      useGitClone = hasGitHub;
    } catch (_) {}
  }

  _activeUploadToast = showToast({ type: 'info', title: t('cloud.uploadTitle'), message: useGitClone ? t('cloud.uploadPhaseCloning') || 'Cloning from GitHub...' : t('cloud.uploadPhaseScanning'), duration: 0 });

  // Safety net: auto-close toast after 5m30s if upload hangs
  const _uploadSafetyTimer = setTimeout(() => {
    if (_activeUploadToast) { _activeUploadToast.querySelector('.toast-close')?.click(); _activeUploadToast = null; }
  }, 330_000);

  try {
    if (useGitClone) {
      await api.cloud.uploadProjectGit({ projectId: project.id, projectName, projectPath: project.path });
    } else {
      await api.cloud.uploadProject({ projectId: project.id, projectName, projectPath: project.path });
    }
    cloudUploadStatus.set(projectId, { synced: true, lastSync: Date.now() });
    ProjectList.render();
    clearTimeout(_uploadSafetyTimer);
    if (_activeUploadToast) { _activeUploadToast.querySelector('.toast-close')?.click(); _activeUploadToast = null; }
    showToast({ type: 'success', title: t('cloud.uploadSuccess'), message: projectName });
  } catch (err) {
    // Keep synced state if it was previously synced
    const wasSynced = cloudUploadStatus.get(projectId)?.synced;
    cloudUploadStatus.set(projectId, wasSynced ? { synced: true } : {});
    if (!wasSynced) cloudUploadStatus.delete(projectId);
    ProjectList.render();
    clearTimeout(_uploadSafetyTimer);
    if (_activeUploadToast) { _activeUploadToast.querySelector('.toast-close')?.click(); _activeUploadToast = null; }
    showToast({ type: 'error', title: t('cloud.uploadError'), message: err.message || projectName });
  }
}

async function cloudDeleteProject(projectId) {
  const project = projectsState.get().projects.find(p => p.id === projectId);
  if (!project) return;
  const projectName = project.name || path.basename(project.path);

  const confirmed = await ModalComponent.showConfirm({
    title: t('cloud.deleteTitle'),
    message: t('cloud.confirmCloudDelete', { name: projectName }),
    confirmLabel: t('cloud.deleteTitle'),
    danger: true,
  });
  if (!confirmed) return;

  try {
    await api.cloud.deleteProject({ projectId, projectName });
    cloudUploadStatus.delete(projectId);
    ProjectList.render();
    showToast({ type: 'success', title: t('cloud.deleteSuccess'), message: projectName });
  } catch (err) {
    showToast({ type: 'error', title: t('cloud.deleteError'), message: err.message || projectName });
  }
}

let _uploadSpeedStart = null;
let _uploadSpeedLastMB = 0;
if (api.cloud?.onUploadProgress) {
  api.cloud.onUploadProgress((progress) => {
    // Update cloudUploadStatus for project list badge (SVG ring)
    if (progress.projectId) {
      const current = cloudUploadStatus.get(progress.projectId) || {};
      if (progress.phase === 'done') {
        cloudUploadStatus.set(progress.projectId, { ...current, uploadProgress: null });
      } else {
        cloudUploadStatus.set(progress.projectId, { ...current, uploadProgress: progress });
      }
      ProjectList.render();
    }

    // Update toast message
    if (!_activeUploadToast) { _uploadSpeedStart = null; return; }
    const msgEl = _activeUploadToast.querySelector('.toast-message');
    if (!msgEl) return;
    const phases = {
      scanning: t('cloud.uploadPhaseScanning'),
      compressing: t('cloud.uploadPhaseCompressing'),
      uploading: t('cloud.uploadPhaseUploading'),
      done: t('cloud.uploadSuccess'),
    };
    if (phases[progress.phase]) {
      if (progress.phase === 'uploading' && progress.uploadedMB != null && progress.totalMB != null) {
        const now = Date.now();
        if (!_uploadSpeedStart) _uploadSpeedStart = now;
        const elapsed = (now - _uploadSpeedStart) / 1000;
        const speed = elapsed > 1 ? (progress.uploadedMB / elapsed).toFixed(1) : null;
        const speedStr = speed ? ` — ${speed} MB/s` : '';
        msgEl.textContent = `${progress.uploadedMB} / ${progress.totalMB} MB (${progress.percent}%)${speedStr}`;
      } else {
        _uploadSpeedStart = null;
        const pct = typeof progress.percent === 'number' ? ` (${progress.percent}%)` : '';
        msgEl.textContent = phases[progress.phase] + pct;
      }
    }
  });
}

// Cross-machine notification: another desktop uploaded a project
if (api.cloud?.onProjectUpdated) {
  api.cloud.onProjectUpdated((data) => {
    const localProjects = projectsState.get().projects || [];
    const project = localProjects.find(p => p.id === data.projectId);
    const displayName = data.displayName || project?.name || data.projectId;

    showToast({
      type: 'info',
      title: t('cloud.projectUpdatedRemotely'),
      message: t('cloud.projectUpdatedRemotelyMessage', { name: displayName }),
      duration: 8000,
    });

    // Refresh cloud projects list
    if (project) {
      refreshCloudProjects();
    }
  });
}

// Refresh cloud projects on status change and at startup
function _updateCloudConnected(connected) {
  cloudConnected = connected;
  if (!connected) cloudUploadStatus.clear();
  ProjectList.setExternalState({ cloudConnected });
  ProjectList.render();
}

/**
 * Check for new cloud projects not present locally and show a notification.
 * Cloud project names already seen are persisted in cloud-state.json so the
 * toast only fires once per project instead of on every connect/reconnect.
 */
async function _checkNewCloudProjects() {
  try {
    const { projects: cloudProjects } = await api.cloud.getProjects();
    if (!cloudProjects || !Array.isArray(cloudProjects)) return;

    const localProjects = projectsState.get().projects || [];
    const localNames = new Set(localProjects.map(p => p.name));
    const localBasenames = new Set(
      localProjects.map(p => p.path?.replace(/\\/g, '/').split('/').pop()).filter(Boolean)
    );

    const cloudState = await _loadCloudState();
    const alreadySeen = new Set(cloudState.seenCloudProjectIds || []);
    const firstRun = !Array.isArray(cloudState.seenCloudProjectIds);

    const newProjects = cloudProjects.filter(
      p => !localNames.has(p.name) && !localBasenames.has(p.name) && !alreadySeen.has(p.name)
    );

    // Mark every cloud project as seen — including the ones we notify about now
    await _saveCloudState({ seenCloudProjectIds: [...new Set(cloudProjects.map(p => p.name))] });

    // First run: only record the baseline, don't dump the whole cloud in a toast
    if (firstRun || newProjects.length === 0) return;

    const names = newProjects.map(p => p.name);
    const list = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} (+${names.length - 3})`;

    const toast = showToast({
      type: 'info',
      title: t('cloud.newCloudProjectsTitle'),
      message: t('cloud.newCloudProjectsMessage', { list, count: names.length }),
      duration: 12000,
    });
    // Make toast clickable → navigate to cloud panel
    if (toast) {
      toast.style.cursor = 'pointer';
      toast.querySelector('.toast-content')?.addEventListener('click', () => {
        const cloudTab = document.querySelector('[data-tab="connectivity"]');
        if (cloudTab) cloudTab.click();
        toast.querySelector('.toast-close')?.click();
      });
    }
  } catch { /* ignore */ }
}

// The relay emits `connected` again on every WebSocket reconnect. Refreshing the
// list each time is cheap, but the new/deleted-project checks are user-facing —
// run them only once per app session, otherwise a flaky connection spams toasts.
let _cloudProjectChecksDone = false;
function _onCloudConnected() {
  refreshCloudProjects();
  if (_cloudProjectChecksDone) return;
  _cloudProjectChecksDone = true;
  _checkNewCloudProjects();
  _checkCloudDeletedProjects();
}

if (api.cloud?.onStatusChanged) {
  api.cloud.onStatusChanged((status) => {
    _updateCloudConnected(status.connected);
    if (status.connected) _onCloudConnected();
  });
}
setTimeout(async () => {
  try {
    const s = await api.cloud.status();
    if (s.connected) {
      _updateCloudConnected(true);
      _onCloudConnected();
    }
  } catch { /* ignore */ }
}, 3000);

// ── Auto-upload new projects to cloud ──
// Initial snapshot is populated lazily: `null` means "not captured yet".
// This prevents the startup-load from being interpreted as N brand new
// projects, which used to fire N parallel uploads and spam the UI.
let _knownProjectIds = null;
let _skipAutoUploadIds = new Set(); // IDs imported from cloud — skip re-upload
let _pendingAutoUploadIds = new Set();
let _autoUploadPromptTimer = null;
let _autoUploadPromptOpen = false;
/** Mark a project ID to skip auto-upload (called from CloudPanel on import) */
window._cloudSkipAutoUpload = (id) => _skipAutoUploadIds.add(id);
window._cloudReset = resetCloudState;

async function _promptAutoUploadPending() {
  if (_autoUploadPromptOpen) return;
  if (_pendingAutoUploadIds.size === 0) return;

  const ids = [..._pendingAutoUploadIds];
  _pendingAutoUploadIds.clear();

  const projects = projectsState.get().projects;
  const targets = ids
    .map(id => projects.find(p => p.id === id))
    .filter(p => p && !cloudUploadStatus.get(p.id)?.synced);
  if (targets.length === 0) return;

  _autoUploadPromptOpen = true;
  try {
    const name = targets[0].name || (targets[0].path || '').split(/[\\/]/).pop() || '?';
    const message = targets.length === 1
      ? t('cloud.autoUploadConfirmOne', { name })
      : t('cloud.autoUploadConfirmMany', { count: targets.length });

    const confirmed = await ModalComponent.showConfirm({
      title: t('cloud.autoUploadConfirmTitle'),
      message,
      confirmLabel: t('cloud.autoUploadConfirmYes'),
      cancelLabel: t('cloud.autoUploadConfirmNo'),
    });
    if (!confirmed) return;

    for (const project of targets) {
      try { await cloudUploadProject(project.id); } catch { /* ignore individual failures */ }
    }
  } finally {
    _autoUploadPromptOpen = false;
    if (_pendingAutoUploadIds.size > 0) _scheduleAutoUploadPrompt();
  }
}

function _scheduleAutoUploadPrompt() {
  if (_autoUploadPromptTimer) clearTimeout(_autoUploadPromptTimer);
  _autoUploadPromptTimer = setTimeout(() => {
    _autoUploadPromptTimer = null;
    _promptAutoUploadPending();
  }, 400); // coalesce bursts (bulk loads, rapid project additions)
}

projectsState.subscribe((state) => {
  const currentIds = new Set(state.projects.map(p => p.id));

  // First emission after startup: treat everything as already known so we
  // don't prompt for every project that was already on disk.
  if (_knownProjectIds === null) {
    _knownProjectIds = currentIds;
    return;
  }

  const newIds = [...currentIds].filter(id => !_knownProjectIds.has(id));
  _knownProjectIds = currentIds;

  if (newIds.length === 0) return;
  if (!cloudConnected) return;
  if (settingsState.get().cloudAutoUploadProjects !== true) return;

  for (const id of newIds) {
    if (_skipAutoUploadIds.has(id)) { _skipAutoUploadIds.delete(id); continue; }
    if (cloudUploadStatus.get(id)?.synced) continue;
    // Nothing to zip for a remote project; do not offer it.
    if (isRemoteProject(getProject(id))) continue;
    _pendingAutoUploadIds.add(id);
  }
  if (_pendingAutoUploadIds.size > 0) _scheduleAutoUploadPrompt();
});


/**
 * Detect projects deleted from cloud since last session.
 * Shows a single grouped notification instead of one modal per project.
 * Skips detection if cloud appears empty (likely server issue).
 */
async function _checkCloudDeletedProjects() {
  try {
    const cloudState = await _loadCloudState();
    const previousIds = new Set(cloudState.lastKnownCloudProjectIds || []);
    if (previousIds.size === 0) return; // No previous data - first connection

    const { projects: currentCloudProjects } = await api.cloud.getProjects();
    if (!currentCloudProjects || !Array.isArray(currentCloudProjects)) return;
    const currentIds = new Set(currentCloudProjects.map(p => p.name));

    // If cloud is completely empty but we had many projects before, likely a server
    // reset or connectivity issue - silently update state instead of spamming modals
    if (currentIds.size === 0 && previousIds.size > 1) {
      console.warn('[Cloud] Cloud is empty but had', previousIds.size, 'projects - skipping deletion check (likely server reset)');
      await _saveCloudState({ lastKnownCloudProjectIds: [] });
      // Clear synced status for all projects
      for (const id of previousIds) cloudUploadStatus.delete(id);
      ProjectList.render();
      return;
    }

    const localProjects = projectsState.get().projects || [];
    const removedProjects = localProjects.filter(p => previousIds.has(p.id) && !currentIds.has(p.id));

    if (removedProjects.length === 0) {
      await _saveCloudState({ lastKnownCloudProjectIds: [...currentIds] });
      return;
    }

    // Show a single grouped confirmation for all removed projects
    const names = removedProjects.map(p => p.name).join(', ');
    const confirmed = await ModalComponent.showConfirm({
      title: t('cloud.projectRemovedFromCloudTitle'),
      message: t('cloud.projectRemovedFromCloudMessage', { name: names, count: removedProjects.length }),
      confirmLabel: t('cloud.projectRemovedDelete'),
      cancelLabel: t('cloud.projectRemovedKeep'),
      danger: true,
    });

    if (confirmed) {
      const removedIds = new Set(removedProjects.map(p => p.id));
      // Close associated terminals
      const terminals = terminalsState.get().terminals;
      terminals.forEach((term, id) => {
        const proj = localProjects.find(p => getProjectIndex(p.id) === term.projectIndex);
        if (proj && removedIds.has(proj.id)) TerminalManager.closeTerminal(id, { closedBy: 'project-removed' });
      });

      const projects = projectsState.get().projects.filter(p => !removedIds.has(p.id));
      let rootOrder = projectsState.get().rootOrder.filter(id => !removedIds.has(id));
      projectsState.set({ projects, rootOrder });
      saveProjects();
      for (const p of removedProjects) {
        clearProjectSessions(p.id);
        cloudUploadStatus.delete(p.id);
      }
    } else {
      // User chose to keep - clear cloud state so we don't ask again
      for (const p of removedProjects) cloudUploadStatus.delete(p.id);
    }

    // Update stored state with current data
    await _saveCloudState({ lastKnownCloudProjectIds: [...currentIds] });
    ProjectList.render();
  } catch (err) {
    console.warn('[Cloud] Check cloud-deleted projects failed:', err.message);
  }
}

/** Reset cloud state - clears sync metadata, upload status, and cloud-state.json */
async function resetCloudState() {
  const confirmed = await ModalComponent.showConfirm({
    title: t('cloud.resetTitle'),
    message: t('cloud.resetMessage'),
    confirmLabel: t('cloud.resetConfirm'),
    danger: true,
  });
  if (!confirmed) return;

  // Clear cloud-state.json
  try { await fsp.unlink(_cloudStateFile); } catch {}

  // Clear all upload statuses
  cloudUploadStatus.clear();

  // Stop sync engine
  try { await api.cloud.syncStop(); } catch {}

  // Clear sync metadata
  const syncMetaFile = path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'sync-meta.json');
  try { await fsp.unlink(syncMetaFile); } catch {}

  ProjectList.render();
  showToast({ type: 'success', title: t('cloud.resetSuccess') });
}

// ========== SETUP COMPONENTS ==========
// Setup ProjectList
ProjectList.setExternalState({
  fivemServers: localState.fivemServers,
  gitOperations: localState.gitOperations,
  gitRepoStatus: localState.gitRepoStatus,
  cloudUploadStatus,
  cloudConnected
});
QuickActions.setGitRepoStatus(localState.gitRepoStatus);

ProjectList.setCallbacks({
  onCreateTerminal: createTerminalForProject,
  onCreateBasicTerminal: createBasicTerminalForProject,
  onStartFivem: startFivemServer,
  onStopFivem: stopFivemServer,
  onOpenFivemConsole: openFivemConsole,
  onStartWebApp: startWebAppServer,
  onStopWebApp: stopWebAppServer,
  onOpenWebAppConsole: openWebAppConsole,
  onStartApi: startApiServer,
  onStopApi: stopApiServer,
  onOpenApiConsole: openApiConsole,
  onStartDiscordBot: startDiscordBot,
  onStopDiscordBot: stopDiscordBot,
  onOpenDiscordConsole: openDiscordConsole,
  onScanDiscordCommands: scanDiscordCommands,
  onGitPull: gitPull,
  onGitPush: gitPush,
  onNewWorktree: openNewWorktreeModal,
  onOpenProjectFiles: openProjectFiles,
  onCloudUpload: cloudUploadProject,
  onCloudDelete: cloudDeleteProject,
  onCloudReset: resetCloudState,
  onDeleteProject: deleteProjectUI,
  onRenameProject: renameProjectUI,
  onLocateProject: async (projectId) => {
    const project = getProject(projectId);
    if (!project) return;
    const newPath = await api.dialog.selectFolder();
    if (!newPath) return;
    updateProject(projectId, { path: newPath });
    await checkMissingPaths();
    ProjectList.render();
    showToast({ type: 'success', title: t('projects.pathUpdated', { name: project.name }), duration: 3000 });
  },
  onRenderProjects: () => ProjectList.render(),
  onCreateFolder: () => promptCreateFolder(null),
  onFilterTerminals: (idx) => {
    TerminalManager.filterByProject(idx);
    saveTerminalSessions();
    // Picking a project in the popover is a "go there" gesture: get out of the
    // way and let the screens follow the newly active tab.
    closeProjectsPopover();
    applyProjectContext(idx);
  },
  countTerminalsForProject: TerminalManager.countTerminalsForProject,
  getTerminalStatsForProject: TerminalManager.getTerminalStatsForProject
});

// ========== PROJECT BAR ==========

/**
 * The project the bar currently has active.
 * @returns {Object|null}
 */
function getCurrentProjectFromBar() {
  const { projects, selectedProjectFilter } = projectsState.get();
  return projects[selectedProjectFilter] || null;
}

/**
 * Re-render whichever screens follow the active project. The project bar is
 * global, so switching tabs has to refresh the Git and Dashboard views too —
 * they used to have their own project sidebars driving that.
 * @param {number|null} projectIndex
 */
function applyProjectContext(projectIndex) {
  const project = projectsState.get().projects[projectIndex] || null;
  ProjectList.render();
  ProjectBar.render();

  const activeTab = document.querySelector('.nav-tab[data-tab].active')?.dataset.tab;
  if (activeTab === 'git' && project) {
    GitTabService.selectProject(project.id);
  } else if (activeTab === 'dashboard') {
    renderDashboardForScope();
  } else if (activeTab === 'session-replay') {
    lazyPanelIfLoaded('SessionReplayPanel')?.setProject();
  } else if (activeTab === 'tasks') {
    lazyPanelIfLoaded('ParallelTaskPanel')?.onProjectChanged?.();
  } else if (activeTab === 'artifacts') {
    ArtifactsPanel.setProject(project);
  }
}

/**
 * Switch the active project from the bar.
 * @param {number} projectIndex
 */
function selectProjectFromBar(projectIndex) {
  const project = projectsState.get().projects[projectIndex];
  if (!project) return;

  // Authoritative: also usable at boot, where no tab click preceded it.
  openProjectTab(project.id);

  // Leaving the project detail view: the bar is a "work in this project" switch,
  // not a "show project details" one.
  setOpenedProjectId(null);
  const detailView = document.getElementById('project-detail-view');
  if (detailView) detailView.style.display = 'none';
  const container = document.getElementById('terminals-container');
  if (container) container.style.display = '';
  const tabs = document.getElementById('terminals-tabs');
  if (tabs) tabs.style.display = '';

  // Picking a project is the way out of an Overview, on either screen.
  localState.dashboardScope = 'project';
  localState.filesScope = 'project';
  FilesPanel.setScope('project');
  ProjectBar.setOverviewActive(false);
  syncOverviewEntry();

  TerminalManager.filterByProject(projectIndex);
  saveTerminalSessions();
  applyProjectContext(projectIndex);
}

// A project close-confirmation dialog is up; further × clicks are ignored.
let _closeProjectConfirmOpen = false;

/**
 * Terminals belonging to a project, worktree tabs included.
 * @param {Object} project
 * @returns {string[]} Terminal ids
 */
function openTerminalIdsForProject(project) {
  const ids = [];
  terminalsState.get().terminals.forEach((termData, id) => {
    if (termData.project && (sameProject(termData.project, project) ||
      (termData.parentProjectId && termData.parentProjectId === project.id))) {
      ids.push(id);
    }
  });
  return ids;
}

/**
 * Close a project tab. Closing is never silent: sessions belong to the
 * project, so the tab always asks first rather than dropping live Claude
 * sessions on a stray click.
 * @param {Object} project
 * @param {Object} [options]
 * @param {boolean} [options.skipConfirm] - Caller already asked (bulk close)
 */
async function closeProjectFromBar(project, { skipConfirm = false } = {}) {
  const openTerminalIds = openTerminalIdsForProject(project);

  // A pilot here running sessions in another project stays open, so the
  // project would close with a tab still in it: said before asking anything.
  const closing = new Set(openTerminalIds.map(String));
  for (const id of openTerminalIds) {
    const elsewhere = TerminalManager.pilotChildrenOf(id).filter(child => !closing.has(String(child)));
    if (elsewhere.length) {
      TerminalManager.sayPilotStaysOpen(id, elsewhere.length);
      return;
    }
  }

  if (!skipConfirm) {
    // The dialog is modal: a × click on another project tab while it is up
    // would stack a second overlay that Escape/Enter answers at the same time.
    if (_closeProjectConfirmOpen) return;
    const hasSessions = openTerminalIds.length > 0;
    _closeProjectConfirmOpen = true;
    let confirmed = false;
    try {
      confirmed = await ModalComponent.showConfirm({
        title: t('projects.closeProjectTitle', { name: project.name }),
        message: hasSessions
          ? t('projects.closeProjectMessage', { count: openTerminalIds.length })
          : t('projects.closeProjectMessageEmpty'),
        confirmLabel: hasSessions ? t('projects.closeProjectConfirm') : t('projects.closeProject'),
        danger: true,
      });
    } finally {
      _closeProjectConfirmOpen = false;
    }
    if (!confirmed) return;
  }

  // Pilots last: each closes once the sessions it runs here have.
  TerminalManager.closeTabs(openTerminalIds, { closedBy: 'project-closed' });

  const nextIndex = closeProjectTab(project.id);
  TerminalManager.filterByProject(nextIndex);
  saveTerminalSessions();
  applyProjectContext(nextIndex);
}

ProjectBar.initProjectBar({
  onSelectProject: (projectIndex) => selectProjectFromBar(projectIndex),
  onCloseProject: (project) => closeProjectFromBar(project),
  onContextMenu: (project, x, y) => showProjectTabContextMenu(project, x, y),
  onOpenPicker: (anchor) => toggleProjectsPopover(anchor),
  onSelectOverview: () => selectOverview(),
  getTerminalStatsForProject: TerminalManager.getTerminalStatsForProject,
});

// The project tabs and the git tools share that row: keep the tools fitted to
// what the tabs leave instead of letting them overflow over the tabs.
require('./src/renderer/ui/projectBarFit').initProjectBarFit();

/**
 * Show the all-projects view of whichever screen is up. Two navigations reach
 * this: the Overview project tab (tab-bar mode) and the entry at the top of the
 * docked column (column mode), so it must not assume either is on screen.
 */
function selectOverview() {
  if (document.body.dataset.activeTab === 'files') {
    localState.filesScope = 'overview';
    FilesPanel.setScope('overview');
    ProjectBar.setOverviewActive(true);
  } else {
    localState.dashboardScope = 'overview';
    renderDashboardForScope();
  }
  syncOverviewEntry();
}

/**
 * Name the project the sessions below belong to. In tab-bar mode the project
 * bar says it; in column mode nothing did, so the session row sat under a bare
 * tools strip with no idea whose sessions it was showing.
 */
/**
 * The column's Overview entry: offered only on the screens that have such a
 * view, and lit when it is the one showing.
 *
 * Column mode only. It sits in the projects panel, which is the same node the
 * + opens as a popover in tab-bar mode — where the Overview project tab already
 * does this job, so leaving it visible put an all-projects entry inside a
 * project picker.
 */
function syncOverviewEntry() {
  const entry = document.getElementById('projects-overview-item');
  if (!entry) return;
  const tab = document.body.dataset.activeTab;
  const scoped = tab === 'dashboard' || tab === 'files';
  entry.hidden = !scoped || !isSidebarNavigation();
  const active = (tab === 'dashboard' && localState.dashboardScope === 'overview')
    || (tab === 'files' && localState.filesScope === 'overview');
  entry.classList.toggle('active', active);
}

document.getElementById('projects-overview-item')?.addEventListener('click', () => selectOverview());

// ── Projects popover (the + button) ──
// Hosts the full ProjectList: search, folders, drag & drop and every
// per-project action, on demand instead of in permanent screen space.

/**
 * Ask once, on the first launch after the two navigations started shipping
 * together. `navigationMode` stays null until answered, and the answer is what
 * makes it stop asking — no separate "already seen" flag to fall out of sync.
 */
function promptNavigationModeChoice(attempt = 0) {
  if (settingsState.get().navigationMode) return;

  // The overlay is shared with the other first-launch modal (telemetry consent)
  // and the last one to open wins, so wait for it instead of being replaced by
  // it. Bounded, so a modal the user leaves open does not retry forever.
  const overlay = document.getElementById('modal-overlay');
  if (overlay?.classList.contains('active')) {
    if (attempt < 30) setTimeout(() => promptNavigationModeChoice(attempt + 1), 2000);
    return;
  }

  // Miniatures of each layout, drawn in CSS rather than shipped as images so
  // they follow the accent colour and cannot go stale against the real UI.
  const previews = {
    tabs: `<span class="nav-mini nav-mini--tabs">
      <span class="nav-mini-nav"></span>
      <span class="nav-mini-body"><span class="nav-mini-tabs"><i></i><i></i><i></i></span><span class="nav-mini-screen"></span></span>
    </span>`,
    sidebar: `<span class="nav-mini nav-mini--sidebar">
      <span class="nav-mini-nav"></span>
      <span class="nav-mini-col"><i></i><i></i><i></i></span>
      <span class="nav-mini-screen"></span>
    </span>`,
  };
  const card = (mode) => `
    <button class="nav-choice" data-nav-mode="${mode}">
      <span class="nav-choice-preview">${previews[mode]}</span>
      <span class="nav-choice-title">${escapeHtml(t(`navigationMode.${mode}Title`))}</span>
      <span class="nav-choice-desc">${escapeHtml(t(`navigationMode.${mode}Desc`))}</span>
      <span class="nav-choice-cta">${escapeHtml(t('navigationMode.choose'))}</span>
    </button>`;

  showModal(t('navigationMode.title'), `
    <div class="nav-choice-modal">
      <p class="nav-choice-intro">${escapeHtml(t('navigationMode.intro'))}</p>
      <div class="nav-choice-grid">${card('tabs')}${card('sidebar')}</div>
    </div>
  `);

  document.querySelector('.nav-choice-grid')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-choice');
    if (!btn) return;
    setNavigationMode(btn.dataset.navMode);
    closeModal();
  });
}

/**
 * Persist a navigation mode and mount it without a restart.
 * @param {'tabs'|'sidebar'} mode
 */
function setNavigationMode(mode) {
  settingsState.setProp('navigationMode', mode);
  saveSettingsImmediate();
  applyNavigationMode(mode);
  // Both follow the mode and the panel is shared, so they have to be redone on
  // the way in as well as on the way out.
  applyProjectsPanelWidth();
  syncOverviewEntry();
  // The project-scoped screens are laid out differently in each mode, so
  // repaint whichever one is on screen.
  const projectIndex = projectsState.get().selectedProjectFilter;
  TerminalManager.filterByProject(projectIndex);
  applyProjectContext(projectIndex);
}

/**
 * The width the resizer persists belongs to the docked column. The popover is
 * the same node, so applying it in tab-bar mode sized the picker from a column
 * setting — and the inline style beat the stylesheet, so it could not size
 * itself back.
 */
function applyProjectsPanelWidth() {
  const panel = document.getElementById('projects-popover');
  if (!panel) return;
  const saved = settingsState.get().projectsPanelWidth;
  panel.style.width = isSidebarNavigation() && saved ? `${saved}px` : '';
}

// Changing it from Settings goes through the same path as the first-launch card
document.addEventListener('navigation-mode-change', (e) => setNavigationMode(e.detail));
// Settings only writes the flag; mounting the column is the renderer's, since
// it is the Files screen's tree that gets moved.
document.addEventListener('files-dock-change', () => syncFilesDock());

function openProjectsPopover(anchor) {
  const popover = document.getElementById('projects-popover');
  if (!popover) return;
  // flex, matching .projects-popover in the stylesheet, so the panel inside
  // stretches to the popover instead of collapsing to its content height
  popover.style.display = 'flex';
  document.getElementById('btn-open-project')?.setAttribute('aria-expanded', 'true');

  // Anchor under the + button, clamped to the viewport.
  const anchorEl = anchor || document.getElementById('btn-open-project');
  if (anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    const top = rect.bottom + 4;
    // Sized by the room actually left under the +, which the stylesheet cannot
    // know: a fixed cap ran the list past the bottom of a short window, and
    // capped a tall one well short of what it could have shown.
    const room = window.innerHeight - top - 12;
    popover.style.maxHeight = `${Math.max(200, Math.min(520, room))}px`;
    popover.style.top = `${top}px`;
    popover.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - popover.offsetWidth - 8))}px`;
  }

  ProjectList.render();
  const search = document.getElementById('projects-search-input');
  if (search) { search.value = ''; search.focus(); }
}

function closeProjectsPopover() {
  if (isSidebarNavigation()) return;
  const popover = document.getElementById('projects-popover');
  if (!popover || popover.style.display === 'none') return;
  popover.style.display = 'none';
  document.getElementById('btn-open-project')?.setAttribute('aria-expanded', 'false');
}

function toggleProjectsPopover(anchor) {
  if (isSidebarNavigation()) return;
  if (isProjectsPopoverOpen()) closeProjectsPopover();
  else openProjectsPopover(anchor);
}

document.getElementById('btn-close-projects-popover')?.addEventListener('click', closeProjectsPopover);

document.addEventListener('click', (e) => {
  if (!isProjectsPopoverOpen()) return;
  if (e.target.closest('#projects-popover') || e.target.closest('#btn-open-project')) return;
  // The per-project menus and the customize picker are portalled to <body>;
  // clicking them must not dismiss the popover underneath.
  if (e.target.closest('.more-actions-menu, .customize-picker, .context-menu, .modal-overlay, .editor-context-menu')) return;
  closeProjectsPopover();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !isProjectsPopoverOpen()) return;
  // An open per-project menu takes the Escape first — closing the popover under
  // it would skip a level.
  if (document.querySelector('.more-actions-menu.active')) return;
  closeProjectsPopover();
  e.stopPropagation();
}, true);

/**
 * Right-click on a project tab: the projects popover is a picker, so this is
 * the one place per-project actions live. It reuses the exact menu ProjectList
 * builds (including project-type entries) and prepends the tab-only items.
 * @param {Object} project
 * @param {number} x
 * @param {number} y
 */
function showProjectTabContextMenu(project, x, y) {
  const extraHtml = `
    <button class="more-actions-item" data-extra-action="close">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
      ${escapeHtml(t("projects.closeProject"))}
    </button>
    <button class="more-actions-item" data-extra-action="close-others">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
      ${escapeHtml(t("projects.closeOtherProjects"))}
    </button>
    <div class="more-actions-divider"></div>`;

  ProjectList.openActionsMenu(project.id, x, y, {
    extraHtml,
    onExtraAction: async (action) => {
      if (action === "close") {
        await closeProjectFromBar(project);
      } else if (action === "close-others") {
        // One prompt for the batch: asking per project would put N dialogs in
        // front of a single decision.
        const others = getOpenProjects().filter(other => other.id !== project.id);
        if (others.length === 0) return;
        const sessionCount = others.reduce((n, other) => n + openTerminalIdsForProject(other).length, 0);
        const confirmed = await ModalComponent.showConfirm({
          title: t("projects.closeOthersTitle", { count: others.length }),
          message: sessionCount > 0
            ? t("projects.closeOthersMessage", { count: sessionCount })
            : t("projects.closeOthersMessageEmpty"),
          confirmLabel: t("projects.closeOtherProjects"),
          danger: true,
        });
        if (!confirmed) return;
        for (const other of others) {
          await closeProjectFromBar(other, { skipConfirm: true });
        }
      }
    },
  });
}

// Tab/project switch functions (shared between xterm handler and IPC ctrl-arrow)
function switchTerminal(direction) {
  const allTerminals = terminalsState.get().terminals;
  const currentId = terminalsState.get().activeTerminal;
  const currentFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;
  const filterProject = projects[currentFilter];

  // Get only visible terminals (respecting project filter)
  const visibleTerminals = [];
  allTerminals.forEach((termData, id) => {
    const isVisible = currentFilter === null ||
      (filterProject && termData.project && (
        sameProject(termData.project, filterProject) ||
        termData.project.parentRepoProjectId === filterProject.id
      ));
    if (isVisible) {
      visibleTerminals.push(id);
    }
  });

  if (visibleTerminals.length === 0) return;

  const currentIndex = visibleTerminals.indexOf(currentId);
  let targetIndex;

  if (currentIndex === -1) {
    targetIndex = 0;
  } else if (direction === 'left') {
    targetIndex = (currentIndex - 1 + visibleTerminals.length) % visibleTerminals.length;
  } else {
    targetIndex = (currentIndex + 1) % visibleTerminals.length;
  }

  TerminalManager.setActiveTerminal(visibleTerminals[targetIndex]);
}

/**
 * Ctrl+Up / Ctrl+Down walks the project bar, so the shortcut and the tabs agree
 * on both the set of projects and their order.
 * @param {'up'|'down'} direction
 */
function switchProject(direction) {
  const openProjects = getOpenProjects();
  if (openProjects.length <= 1) return;

  const currentProject = getCurrentProjectFromBar();
  const currentIdx = currentProject
    ? openProjects.findIndex(p => p.id === currentProject.id)
    : -1;

  let targetIdx;
  if (currentIdx === -1) {
    targetIdx = 0;
  } else if (direction === 'up') {
    targetIdx = (currentIdx - 1 + openProjects.length) % openProjects.length;
  } else {
    targetIdx = (currentIdx + 1) % openProjects.length;
  }

  selectProjectFromBar(getProjectIndex(openProjects[targetIdx].id));
}

// Setup TerminalManager
TerminalManager.setCallbacks({
  onNotification: showNotification,
  onRenderProjects: () => ProjectList.render(),
  onCreateTerminal: createTerminalForProject,
  onSwitchTerminal: switchTerminal,
  onSwitchProject: switchProject,
  onMoveSession: _showMoveSessionModal,
  onActiveTerminalChange: handleActiveTerminalChange,
  onOpenFile: (filePath, { project } = {}) => openFileInFilesScreen(filePath, project)
});

// Listen for Ctrl+Arrow forwarded from main process (bypasses Windows Snap)
// Ctrl+Left/Right: word-jump in active terminal (VT escape sequences)
// Ctrl+Up/Down: switches projects
api.window.onCtrlArrow((dir) => {
  if (dir === 'up' || dir === 'down') {
    switchProject(dir);
  } else if (dir === 'left' || dir === 'right') {
    // Word-jump when enabled, fall back to tab switching when disabled
    const ts = settingsState.get().terminalShortcuts || {};
    if (ts.ctrlArrow?.enabled === false) {
      switchTerminal(dir);
    } else {
      const activeId = terminalsState.get().activeTerminal;
      if (activeId) {
        const seq = dir === 'left' ? '\x1b[1;5D' : '\x1b[1;5C';
        api.terminal.input({ id: activeId, data: seq });
      }
    }
  }
});

// Listen for Ctrl+Tab/Ctrl+Shift+Tab forwarded from main process (Chromium swallows Tab)
api.window.onCtrlTab((dir) => {
  switchTerminal(dir);
});

// Sync Ctrl+Tab enabled state to main process on startup
{
  const ts = settingsState.get().terminalShortcuts || {};
  const ctrlTabEnabled = ts.ctrlTab?.enabled !== false;
  api.window.setCtrlTabEnabled(ctrlTabEnabled);
}

// The Files screen owns the explorer's callbacks (a click lands in its own
// viewer, not in a session tab); these two still need the host.
FilesPanel.setCallbacks({
  onOpenInTerminal: (folderPath) => {
    const selectedFilter = projectsState.get().selectedProjectFilter;
    const projects = projectsState.get().projects;
    if (selectedFilter !== null && projects[selectedFilter]) {
      const project = { ...projects[selectedFilter], path: folderPath };
      TerminalManager.createTerminal(project, { runClaude: false });
      document.querySelector('[data-tab="claude"]')?.click();
    }
  },
  // "Reference in chat" used to require a chat tab to already be the active
  // one. From the Files screen that is rarely true: the reader got there from
  // the project bar, with a terminal tab or nothing at all in focus, so the
  // menu entry did nothing at all and looked broken. Fall back to any chat tab
  // of the project, and open one when there is none.
  onAddToChat: async (relativePath, fullPath) => {
    const attach = (termData) => {
      if (!termData?.chatView?.addMentionChip) return false;
      termData.chatView.addMentionChip('file', { path: relativePath, fullPath });
      document.querySelector('[data-tab="claude"]')?.click();
      return true;
    };

    const terminals = terminalsState.get().terminals;
    const project = getCurrentProjectFromBar();
    // The file belongs to the project the tree is showing, so a chat tab of a
    // *different* project is never a valid target — including when it happens
    // to be the active one, which is why the fast path shares this predicate
    // rather than taking whatever has focus.
    const belongsToProject = (data) => !project
      || data?.project?.id === project.id
      || data?.parentProjectId === project.id;

    const activeId = terminalsState.get().activeTerminal;
    const activeData = activeId != null ? terminals.get(activeId) : null;
    if (belongsToProject(activeData) && attach(activeData)) return;

    for (const [id, data] of terminals) {
      if (data.mode !== 'chat' || !data.chatView?.addMentionChip) continue;
      if (!belongsToProject(data)) continue;
      TerminalManager.setActiveTerminal(id);
      if (attach(data)) return;
    }

    if (!project) {
      ToastComponent.showWarning(t('files.noProject'));
      return;
    }
    const newId = await TerminalManager.createTerminal(project, { mode: 'chat', runClaude: true });
    if (newId == null) return;
    // createTerminal resolves once the view exists but its constructor wires
    // the input asynchronously; one frame is enough and keeps this off a poll.
    requestAnimationFrame(() => attach(terminalsState.get().terminals.get(newId)));
  },
  // Docked, the column has no viewer of its own, so a file opens as a tab —
  // which is also what it did back when the explorer was only a column.
  onOpenFileTab: (filePath) => {
    const selectedFilter = projectsState.get().selectedProjectFilter;
    const projects = projectsState.get().projects;
    const project = selectedFilter !== null ? projects[selectedFilter] : null;
    TerminalManager.openFileTab(filePath, project);
  },
  // Docking from the screen goes back to Claude: the point of the column is
  // having the tree while you are in the conversation.
  onDock: () => {
    setSetting('filesDockedInChat', true);
    document.querySelector('.nav-tab[data-tab="claude"]')?.click();
  },
  onUndock: () => setFilesDocked(false),
  onOpenScreen: () => document.querySelector('.nav-tab[data-tab="files"]')?.click()
});

// ========== FILE EXPLORER DOCKED BESIDE THE CHAT ==========
// The Files screen is the explorer's home, but it can lend its tree to a column
// in the Claude layout for people who work with the project in view. Only one
// host can hold the markup — FileExplorer binds to fixed ids — so the column is
// mounted while Claude is on screen and handed back when the screen is opened.

/** Take the column down and give the tree back, whoever asked. */
function hideFilesDock() {
  if (FilesPanel.isDocked()) FilesPanel.unmountDock();
  const host = document.getElementById('claude-files-dock');
  if (host) host.hidden = true;
}

/** Mount or unmount the docked column to match the setting and the active tab. */
function syncFilesDock() {
  const host = document.getElementById('claude-files-dock');
  if (!host) return;
  // Claude's own screen only. Settings is reached without a nav tab and tears
  // the outgoing screen down before it marks itself active, so the class on the
  // panel is the reliable answer here, not the body marker.
  const onClaude = document.getElementById('tab-claude')?.classList.contains('active');
  const project = getCurrentProjectFromBar();
  // No project means nothing to point the tree at: an empty column would only
  // eat width.
  if (getSetting('filesDockedInChat') !== true || !onClaude || !project) {
    hideFilesDock();
    return;
  }
  host.hidden = false;
  FilesPanel.mountDock(host, project);
}

/**
 * Turn the docked column on or off and apply it right away.
 * @param {boolean} docked
 */
function setFilesDocked(docked) {
  setSetting('filesDockedInChat', !!docked);
  syncFilesDock();
}

/**
 * Show the Files screen for a project. Entry points are the project menu's
 * "Files" item and Ctrl+E; both land here.
 * @param {Object} project
 */
function openProjectFiles(project) {
  if (!project) return;
  const projectIndex = getProjectIndex(project.id);
  if (projectIndex !== -1 && projectsState.get().selectedProjectFilter !== projectIndex) {
    TerminalManager.filterByProject(projectIndex);
    saveTerminalSessions();
    applyProjectContext(projectIndex);
  }
  closeProjectsPopover();
  // Clicking the nav element keeps scroll save/restore and the lifecycle hooks
  // in one place — the hook is what mounts the panel.
  document.querySelector('.nav-tab[data-tab="files"]')?.click();
}

// Back / forward between a terminal and the file one of its paths opened.
const fileLinkHistory = createFileLinkHistory({
  getActiveTab: () => document.body.dataset.activeTab,
  getActiveTerminalId: () => terminalsState.get().activeTerminal,
  showTerminal: (terminalId) => {
    document.querySelector('.nav-tab[data-tab="claude"]')?.click();
    const termData = terminalId != null ? terminalsState.get().terminals.get(terminalId) : null;
    // The terminal may have been closed meanwhile: landing on Claude is still
    // the step back the reader asked for.
    if (!termData) return;
    if (termData.projectIndex != null && projectsState.get().selectedProjectFilter !== termData.projectIndex) {
      setSelectedProjectFilter(termData.projectIndex);
      ProjectList.render();
      TerminalManager.filterByProject(termData.projectIndex);
    }
    TerminalManager.setActiveTerminal(terminalId);
  },
  showFile: (filePath, project) => openFileInFilesScreen(filePath, project, { fromHistory: true }),
});
fileLinkHistory.attach(document);

/**
 * Show one file in the Files screen. Reached by clicking a path printed in a
 * terminal: switches to the tab's project if needed, opens the screen, then
 * opens the file in its viewer and reveals it in the tree.
 * @param {string} filePath - absolute path
 * @param {Object} [project] - the project of the terminal the path came from
 */
async function openFileInFilesScreen(filePath, project, { fromHistory = false } = {}) {
  if (!filePath) return;
  // Leaving a terminal for a file is a step the reader can undo with Alt+Left
  // or the mouse's back button; replaying it from history must not re-record.
  if (!fromHistory && document.body.dataset.activeTab === 'claude') {
    fileLinkHistory.recordJump(filePath, project || null);
  }
  const target = project || getCurrentProjectFromBar();
  if (target) {
    openProjectFiles(target);
  } else {
    document.querySelector('.nav-tab[data-tab="files"]')?.click();
  }
  // The tab's activate hook mounts the screen; give it a frame to lay out.
  await new Promise(resolve => requestAnimationFrame(resolve));
  if (!document.getElementById('files-viewer')) {
    // No project to mount the screen against: fall back to a file tab.
    TerminalManager.openFileTab(filePath, target);
    return;
  }
  await FilesPanel.revealFile(filePath);
}

// Wire "+" new terminal button
// ========== SESSION ADD MENU ==========
// The single + next to the session tabs: new Claude session, plain terminal, or
// search an existing session — the three ways to get a tab in this project.
const btnNewTerminal = document.getElementById('btn-new-terminal');
const sessionAddMenu = document.getElementById('session-add-menu');

function closeSessionAddMenu() {
  if (!sessionAddMenu || sessionAddMenu.style.display === 'none') return;
  sessionAddMenu.style.display = 'none';
  btnNewTerminal?.setAttribute('aria-expanded', 'false');
}

if (btnNewTerminal && sessionAddMenu) {
  btnNewTerminal.onclick = (e) => {
    e.stopPropagation();
    if (sessionAddMenu.style.display !== 'none') { closeSessionAddMenu(); return; }
    // With a topic open, a new session goes in it, or outside any topic.
    const openTopic = TerminalManager.openTopicInfo();
    const inTopic = sessionAddMenu.querySelector('[data-session-action="claude-topic"]');
    if (inTopic) {
      inTopic.hidden = !openTopic;
      inTopic.dataset.topicId = openTopic?.id || '';
      if (openTopic) inTopic.querySelector('.session-add-topic-label').textContent = t('terminals.newSessionInTopic', { name: openTopic.name });
    }
    const plainLabel = sessionAddMenu.querySelector('[data-session-action="claude"] span');
    if (plainLabel) plainLabel.textContent = t(openTopic ? 'terminals.newSessionOutsideTopics' : 'terminals.newClaudeSession');
    const termInTopic = sessionAddMenu.querySelector('[data-session-action="terminal-topic"]');
    if (termInTopic) {
      termInTopic.hidden = !openTopic;
      termInTopic.dataset.topicId = openTopic?.id || '';
      if (openTopic) termInTopic.querySelector('.session-add-topic-label').textContent = t('terminals.newTerminalInTopic', { name: openTopic.name });
    }
    const termLabel = sessionAddMenu.querySelector('[data-session-action="terminal"] span');
    if (termLabel) termLabel.textContent = t(openTopic ? 'terminals.newTerminalOutsideTopics' : 'projects.basicTerminal');
    const rect = btnNewTerminal.getBoundingClientRect();
    sessionAddMenu.style.display = 'block';
    sessionAddMenu.style.top = `${rect.bottom + 4}px`;
    sessionAddMenu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - sessionAddMenu.offsetWidth - 8))}px`;
    btnNewTerminal.setAttribute('aria-expanded', 'true');
  };

  sessionAddMenu.onclick = (e) => {
    const item = e.target.closest('.session-add-item');
    if (!item) return;
    closeSessionAddMenu();
    const project = getCurrentProjectFromBar();
    if (!project) return;
    switch (item.dataset.sessionAction) {
      case 'claude-topic': if (!TerminalManager.newSessionInTopic(item.dataset.topicId)) createTerminalForProject(project); break;
      case 'claude': createTerminalForProject(project); break;
      case 'terminal-topic': {
        const topic = TerminalManager.listTopics().find(tp => tp.id === item.dataset.topicId);
        const { tabIds: _tabIds, ...stored } = topic || {};
        TerminalManager.createTerminal(project, { runClaude: false, ...(topic ? { topic: stored } : {}) });
        break;
      }
      case 'terminal': createBasicTerminalForProject(project); break;
      case 'search': showSessionsModal(project); break;
    }
  };

  document.addEventListener('click', (e) => {
    if (e.target.closest('#session-add-menu') || e.target.closest('#btn-new-terminal')) return;
    closeSessionAddMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSessionAddMenu();
  });
}

// ========== FILE WATCHER ==========
api.explorer.onChanges((changes) => {
  FileExplorer.applyWatcherChanges(changes).catch(() => {
    // Silently ignore — stale path, race condition, etc.
  });
});

api.explorer.onWatchLimitWarning((totalPaths) => {
  showToast({ type: 'warning', title: t('fileExplorer.title'), message: t('fileExplorer.watchLimitWarning', { count: totalPaths }) });
});
// Follow the active project. The Files screen repoints itself on activate, so
// this only has to keep the watcher and the tree root in step.
projectsState.subscribe(() => {
  const state = projectsState.get();
  const selectedFilter = state.selectedProjectFilter;
  const projects = state.projects;

  if (selectedFilter !== null && projects[selectedFilter]) {
    FileExplorer.setRootPath(projects[selectedFilter].path);
    api.explorer.watchDir(projects[selectedFilter].path);
    if (document.body.dataset.activeTab === 'files') {
      FilesPanel.loadPanel(document.getElementById('tab-files'), projects[selectedFilter]);
    } else {
      // Repoints the docked column at the new project, or mounts it if this is
      // the first project to open.
      syncFilesDock();
    }
  } else {
    FileExplorer.hide();
    hideFilesDock();
    api.explorer.stopWatch();
  }
});

// ========== WINDOW CONTROLS ==========
document.getElementById('btn-minimize').onclick = () => api.window.minimize();
document.getElementById('btn-maximize').onclick = () => api.window.maximize();
document.getElementById('btn-close').onclick = () => handleWindowClose();

/**
 * Handle window close with user choice
 */
function handleWindowClose() {
  const closeAction = settingsState.get().closeAction || 'ask';

  if (closeAction === 'minimize') {
    api.window.close(); // This will minimize to tray
    return;
  }

  if (closeAction === 'quit') {
    api.app.quit(); // Force quit
    return;
  }

  // Show choice dialog
  showCloseDialog();
}

/**
 * Show close action dialog
 */
function showCloseDialog() {
  const content = `
    <div class="close-dialog-content">
      <p>${t('closeDialog.whatToDo')}</p>
      <div class="close-dialog-options">
        <button class="close-option-btn" id="close-minimize">
          <svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24">
            <path d="M19 13H5v-2h14v2z"/>
          </svg>
          <span>${t('closeDialog.minimizeToTray')}</span>
          <small>${t('closeDialog.minimizeDesc')}</small>
        </button>
        <button class="close-option-btn close-option-quit" id="close-quit">
          <svg viewBox="0 0 24 24" fill="currentColor" width="24" height="24">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
          </svg>
          <span>${t('closeDialog.quitCompletely')}</span>
          <small>${t('closeDialog.quitDesc')}</small>
        </button>
      </div>
      <label class="close-dialog-remember">
        <input type="checkbox" id="close-remember">
        <span class="close-dialog-toggle"></span>
        <span class="close-dialog-remember-text">${t('closeDialog.rememberChoice')}</span>
      </label>
    </div>
  `;

  showModal(t('closeDialog.title'), content);

  // "Remember my choice" has to reach disk before the window goes away.
  // saveSettings() is debounced by 500 ms, and quitting kills the renderer
  // inside that window, so a remembered "quit" was never written and the
  // dialog came back on the next close.
  const choose = async (action) => {
    const remember = document.getElementById('close-remember')?.checked;
    closeModal();
    if (remember) {
      settingsState.setProp('closeAction', action);
      try { await saveSettingsImmediate(); } catch { /* close anyway */ }
    }
    if (action === 'quit') api.app.quit();
    else api.window.close();
  };
  document.getElementById('close-minimize').onclick = () => choose('minimize');
  document.getElementById('close-quit').onclick = () => choose('quit');
}

document.getElementById('btn-notifications').onclick = () => {
  toggleNotifications();
  const enabled = isNotificationsEnabled();
  document.getElementById('btn-notifications').classList.toggle('active', enabled);
};

/**
 * Settings is not a nav-tab, but opening it still hides whatever panel was
 * showing. Every route into Settings goes through here so the outgoing panel
 * gets its deactivate() — Ctrl+, used to slip past teardown entirely.
 */
/** The screen Settings was opened from, for its back button and Escape. */
let _settingsReturnTab = 'claude';

function _switchToSettingsTab(...args) {
  if (_currentTabId && _currentTabId !== 'settings') _settingsReturnTab = _currentTabId;
  _leaveCurrentTab('settings');
  // Settings builds a tab per type that contributes settings fields, so it is
  // the second surface (with the new-project wizard) that needs every type's
  // behaviour half. Awaited before the panel renders, not after; and so is the
  // panel itself, which an early click reaches before the boot creates it.
  Promise.all([registry.ensureAllLoaded(), settingsPanelReady])
    .then(() => SettingsPanel.switchToSettingsTab(...args));
}

// Components without access to the navigation (the chat's Git tab) ask for a
// settings sub-tab through this event rather than reaching into renderer.js.
document.addEventListener('ct-open-settings', (e) => _switchToSettingsTab(e.detail?.tab));

// Leaving Settings: its back button, or Escape when nothing else wants it
// (a field being typed in, an open modal or menu keep their own Escape).
function _leaveSettings() {
  const target = document.querySelector(`.nav-tab[data-tab="${_settingsReturnTab}"]`)
    || document.querySelector('.nav-tab[data-tab="claude"]');
  target?.click();
}
document.addEventListener('ct-settings-back', _leaveSettings);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.body.dataset.activeTab !== 'settings') return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (document.querySelector('.modal-overlay.active, .focus-pop, .amb-pop, .context-menu.active, .settings-dropdown.open')) return;
  _leaveSettings();
});

document.getElementById('btn-settings').onclick = () => {
  const currentActive = document.querySelector('.nav-tab[data-tab].active');
  if (currentActive) _saveScrollPositions(currentActive.dataset.tab);
  _switchToSettingsTab();
  setSetting('activeTab', 'settings');
};

// Sidebar collapse toggle
const sidebarEl = document.querySelector('.sidebar');
const btnCollapseSidebar = document.getElementById('btn-collapse-sidebar');

/**
 * Below 768 CSS px there is no room for labels, but there is no second compact
 * mode either: the rail gets the same `.collapsed` class the toggle sets, so
 * the footer, the tooltips and the scrolling behave identically. The user's own
 * preference is kept in localStorage and restored when the window grows back.
 */
const _narrowRail = window.matchMedia('(max-width: 768px)');

function _applyRailMode() {
  const collapsed = _narrowRail.matches || localStorage.getItem('sidebar-collapsed') === 'true';
  sidebarEl.classList.toggle('collapsed', collapsed);
  // Hidden below 768px (see layout.css): there is nothing to unfold into, and
  // a visible control that no-ops on click is worse than an absent one.
  btnCollapseSidebar.disabled = _narrowRail.matches;
  _applySidebarTooltips(collapsed);
}

_narrowRail.addEventListener('change', _applyRailMode);

btnCollapseSidebar.onclick = () => {
  if (_narrowRail.matches) return;
  localStorage.setItem('sidebar-collapsed', String(!sidebarEl.classList.contains('collapsed')));
  _applyRailMode();
};

// Toggle title ↔ data-tooltip for the portal tooltips of the collapsed rail
function _applySidebarTooltips(isCollapsed) {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;
  const els = sidebar.querySelectorAll('.nav-tab[data-tab], .settings-btn, .notification-toggle, #btn-more-tabs');
  els.forEach(el => {
    if (isCollapsed) {
      const label = el.title || el.querySelector('span:not(.more-tabs-badge)')?.textContent?.trim() || '';
      if (label) {
        el.dataset.tooltip = label;
        el.removeAttribute('title');
      }
    } else {
      if (el.dataset.tooltip) {
        el.title = el.dataset.tooltip;
        delete el.dataset.tooltip;
      }
    }
  });
  if (!isCollapsed) _hideRailTooltip();
}

// ── Collapsed rail tooltips ───────────────────────────────────────────────
// A single body-level node, not an `::after` on each item: the rail is a
// scroll container, and it clips any pseudo-element reaching past its 56px.
let _railTooltipEl = null;

function _railTooltip() {
  if (!_railTooltipEl) {
    _railTooltipEl = document.createElement('div');
    _railTooltipEl.className = 'rail-tooltip';
    document.body.appendChild(_railTooltipEl);
  }
  return _railTooltipEl;
}

function _showRailTooltip(el) {
  const label = el.dataset.tooltip;
  if (!label) return;
  const tip = _railTooltip();
  tip.textContent = label;
  const r = el.getBoundingClientRect();
  tip.style.left = `${Math.round(r.right + 8)}px`;
  tip.style.top = `${Math.round(r.top + r.height / 2)}px`;
  tip.classList.add('visible');
}

function _hideRailTooltip() {
  if (_railTooltipEl) _railTooltipEl.classList.remove('visible');
}

sidebarEl.addEventListener('mouseover', e => {
  const el = e.target.closest?.('[data-tooltip]');
  if (el && sidebarEl.contains(el)) _showRailTooltip(el);
  else _hideRailTooltip();
});
sidebarEl.addEventListener('mouseleave', _hideRailTooltip);
// The rail scrolls under a pinned tooltip otherwise, and a click usually means
// the pointer is about to leave the item anyway.
sidebarEl.addEventListener('scroll', _hideRailTooltip, true);
sidebarEl.addEventListener('click', _hideRailTooltip, true);

// Last: _applyRailMode reaches _hideRailTooltip, whose `let` is declared above.
_applyRailMode();

// ========== TAB NAVIGATION ==========
// Scroll position preservation across tab switches.
//
// Entries store a SELECTOR, never an element reference. Holding elements here
// pinned whole detached subtrees alive after any innerHTML re-render — the map
// is never pruned, so every leaked node stayed for the life of the process.
const _tabScrollPositions = new Map();
const _MAX_SCROLL_ENTRIES = 40; // bounded: deep panels have thousands of nodes

/**
 * Element-free, stable key for a scrollable node inside `panel`.
 * @returns {string|null} selector resolvable against `panel`, or null
 */
function _scrollKey(panel, el) {
  if (el === panel) return ':scope';
  if (el.id) return `#${CSS.escape(el.id)}`;
  const parts = [];
  let node = el;
  while (node && node !== panel) {
    const parent = node.parentElement;
    if (!parent) return null; // detached mid-walk
    parts.unshift(`*:nth-child(${Array.prototype.indexOf.call(parent.children, node) + 1})`);
    node = parent;
  }
  if (node !== panel) return null;
  return `:scope > ${parts.join(' > ')}`;
}

function _resolveScrollEl(panel, key) {
  if (key === ':scope') return panel;
  try {
    return panel.querySelector(key);
  } catch {
    return null; // selector no longer valid after a re-render
  }
}

function _saveScrollPositions(tabId) {
  const panel = document.getElementById(`tab-${tabId}`);
  if (!panel) return;
  const entries = [];
  const save = (el) => {
    if (entries.length >= _MAX_SCROLL_ENTRIES) return;
    if (!el.scrollTop && !el.scrollLeft) return;
    const key = _scrollKey(panel, el);
    if (key) entries.push({ key, top: el.scrollTop, left: el.scrollLeft });
  };
  save(panel);
  panel.querySelectorAll('*').forEach(save);
  if (entries.length) _tabScrollPositions.set(tabId, entries);
  else _tabScrollPositions.delete(tabId);
}

function _restoreScrollPositions(tabId) {
  const entries = _tabScrollPositions.get(tabId);
  if (!entries) return;
  const panel = document.getElementById(`tab-${tabId}`);
  if (!panel) return;
  requestAnimationFrame(() => {
    for (const { key, top, left } of entries) {
      const el = _resolveScrollEl(panel, key);
      if (!el) continue;
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  });
}

// ========== PANEL LIFECYCLE REGISTRY ==========
//
// Single source of truth for what a tab does when it is entered and, crucially,
// when it is LEFT. This replaces a hand-written if-ladder that only tore down
// 4 of the 17 tabs: every other panel kept its timers running forever because
// nobody remembered to add an `if (tabId !== 'x') X.cleanup()` branch.
//
// Contract: `deactivate` of the outgoing tab always runs before `activate` of
// the incoming one, and a panel with a timer MUST declare a `deactivate`.
// Panels also self-guard (see ControlTowerPanel / RemotePanel / SessionReplay)
// so a switch path that bypasses this registry still cannot leak.
const _TAB_LIFECYCLE = {
  claude: {
    activate: () => {
      // Before the fit: mounting the column takes width off the terminal.
      syncFilesDock();
      const activeId = terminalsState.get().activeTerminal;
      if (!activeId) return;
      const termData = terminalsState.get().terminals.get(activeId);
      if (termData?.fitAddon) termData.fitAddon.fit();
    },
    // Hand the tree back: the Files screen and the column cannot both hold it.
    deactivate: () => hideFilesDock()
  },
  git: {
    activate: () => {
      GitTabService.initGitTab();
      // The Git tab follows the project bar instead of its own project list.
      const project = getCurrentProjectFromBar();
      if (project) GitTabService.selectProject(project.id);
    }
  },
  database: { activate: () => withLazyPanel('DatabasePanel', 'database', (P) => P.loadPanel()) },
  mcp: { activate: () => McpPanel.loadMcps() },
  plugins: { activate: () => PluginsPanel.loadPlugins() },
  skills: { activate: () => SkillsAgentsPanel.loadSkills() },
  agents: { activate: () => SkillsAgentsPanel.loadAgents() },
  workflows: { activate: () => withLazyPanel('WorkflowPanel', 'workflows', (P) => P.load()) },
  tasks: { activate: () => withLazyPanel('ParallelTaskPanel', 'tasks', (P) => P.load()) },
  'control-tower': {
    activate: () => withLazyPanel('ControlTowerPanel', 'control-tower', (P) => {
      const root = document.getElementById('ct-panel-root');
      if (root) P.loadPanel(root);
    }),
    // A panel whose chunk was never fetched has nothing to tear down.
    deactivate: () => lazyPanelIfLoaded('ControlTowerPanel')?.cleanup()
  },
  dashboard: {
    activate: () => renderDashboardForScope(),
    // 30s GitHub Actions poll started by the dashboard cards; it used to keep
    // hitting the API from a tab nobody was looking at.
    deactivate: () => DashboardService.cancelRender(document.getElementById('dashboard-content'))
  },
  timetracking: {
    activate: () => {
      const container = document.getElementById('timetracking-container');
      if (container) TimeTrackingDashboard.init(container);
    },
    deactivate: () => TimeTrackingDashboard.cleanup()
  },
  'session-replay': {
    activate: () => withLazyPanel('SessionReplayPanel', 'session-replay', (P) => {
      const container = document.getElementById('tab-session-replay');
      if (container && !container.dataset.initialized) {
        P.init(container, { projectsState, openedProjectId: projectsState.get().openedProjectId });
        container.dataset.initialized = 'true';
      }
      // The project bar may have moved to another project while this tab was
      // hidden; setProject() is a no-op when it did not.
      P.setProject();
      P.onActivate();
    }),
    // Pauses the replay clock only — a full cleanup() would destroy the custom
    // <select> widgets that init() builds exactly once.
    deactivate: () => lazyPanelIfLoaded('SessionReplayPanel')?.onDeactivate()
  },
  files: {
    activate: () => {
      const container = document.getElementById('tab-files');
      if (!container) return;
      // Claude's deactivate has already unmounted the column, but a boot
      // straight onto this screen never ran it.
      syncFilesDock();
      FilesPanel.loadPanel(container, getCurrentProjectFromBar());
      FilesPanel.setScope(localState.filesScope);
    },
    // Stops the explorer's 10s git-status poll while the screen is off.
    deactivate: () => FilesPanel.onDeactivate()
  },
  memory: { activate: () => MemoryEditor.loadMemory() },
  workspace: {
    activate: () => {
      const root = document.getElementById('workspace-panel-root');
      if (root) WorkspacePanel.loadPanel(root);
    },
    deactivate: () => WorkspacePanel.cleanup()
  },
  artifacts: {
    activate: () => {
      const root = document.getElementById('artifacts-panel-root');
      // Artifacts belong to a project, so the panel follows the project bar
      // instead of carrying its own project picker — same as the Git tab.
      if (root) ArtifactsPanel.loadPanel(root, getCurrentProjectFromBar());
    },
    // Releases the artifacts-changed IPC listener registered on activate.
    deactivate: () => ArtifactsPanel.cleanup()
  },
  tickets: {
    activate: () => withLazyPanel('IssuesPanel', 'tickets', (P) => {
      const root = document.getElementById('tickets-panel-root');
      if (root) P.loadPanel(root);
    }),
    // Stops the 60 s refresh; what was loaded stays for the next visit.
    deactivate: () => lazyPanelIfLoaded('IssuesPanel')?.cleanup()
  },
  errorlog: {
    activate: () => {
      const root = document.getElementById('errorlog-panel-root');
      if (root) ErrorLogPanel.loadPanel(root);
    },
    deactivate: () => ErrorLogPanel.cleanup()
  },
  cost: {
    activate: () => {
      const root = document.getElementById('cost-panel-root');
      if (root) CostPanel.loadPanel(root);
    },
    deactivate: () => CostPanel.cleanup()
  },
  connectivity: {
    activate: () => {
      const container = document.getElementById('tab-connectivity');
      if (container && !container.dataset.initialized) {
        container.innerHTML = ConnectivityPanel.buildHtml(settingsState.get());
        ConnectivityPanel.setupHandlers({
          settingsState,
          projectsState,
          saveSettings,
          openCloudSession: teleportCloudSession,
          cloneForCloudSession,
        });
        container.dataset.initialized = 'true';
      }
      // setupHandlers() runs once, so this is what resumes the polls.
      RemotePanel.onActivate();
    },
    deactivate: () => {
      ConnectivityPanel.cleanup();   // forwards to CloudPanel only
      RemotePanel.onDeactivate();    // 10s status + 5s PIN polls
    }
  }
};

// The tab we are currently on, so we know whose deactivate() to run.
let _currentTabId = document.querySelector('.nav-tab[data-tab].active')?.dataset.tab || null;

function _runTabHook(tabId, hook) {
  const fn = _TAB_LIFECYCLE[tabId]?.[hook];
  if (!fn) return;
  try {
    const result = fn();
    // Panels behind a split chunk make activate() asynchronous. Without this,
    // one that fails to mount would surface only as an unhandled rejection.
    if (result && typeof result.then === 'function') {
      result.catch((e) => console.error(`[tabs] ${hook} failed for "${tabId}":`, e));
    }
  } catch (e) {
    // One panel throwing must never strand the app mid-switch.
    console.error(`[tabs] ${hook} failed for "${tabId}":`, e);
  }
}

/** Leave the current tab (if any) and mark `tabId` as current. */
function _leaveCurrentTab(tabId) {
  if (_currentTabId && _currentTabId !== tabId) _runTabHook(_currentTabId, 'deactivate');
  _currentTabId = tabId;
}

// Set ARIA roles on all nav-tabs (exclude More button which has its own role)
document.querySelectorAll('.nav-tab[data-tab]').forEach(tab => {
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-selected', tab.classList.contains('active') ? 'true' : 'false');
});

document.querySelectorAll('.nav-tab[data-tab]').forEach(tab => {
  tab.oncontextmenu = (e) => {
    const tabId = tab.dataset.tab;
    if (tabId === 'claude') return; // Claude is always pinned
    e.preventDefault();
    _showTabCtxMenu(e.clientX, e.clientY, tabId);
  };
  tab.onclick = () => {
    const tabId = tab.dataset.tab;
    // Save scroll positions of the currently active tab before switching
    const currentActive = document.querySelector('.nav-tab[data-tab].active');
    if (currentActive) _saveScrollPositions(currentActive.dataset.tab);

    document.querySelectorAll('.nav-tab[data-tab]').forEach(t => {
      t.classList.remove('active');
      t.setAttribute('aria-selected', 'false');
    });
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
    document.getElementById('btn-settings').classList.remove('active');
    document.getElementById('btn-more-tabs')?.classList.remove('active');
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    document.getElementById(`tab-${tabId}`).classList.add('active');
    // Drives which parts of the project bar are relevant (tools are Claude-only,
    // the Overview tab belongs to Dashboard and Files) — see projects.css.
    document.body.dataset.activeTab = tabId;
    // Each screen remembers its own scope, so the tab reflects the one you are
    // looking at rather than the last one you set anywhere.
    ProjectBar.setOverviewActive(
      (tabId === 'dashboard' && localState.dashboardScope === 'overview')
      || (tabId === 'files' && localState.filesScope === 'overview')
    );
    syncOverviewEntry();
    // Tear down the tab we are leaving, then wake up the one we entered.
    _leaveCurrentTab(tabId);
    _runTabHook(tabId, 'activate');
    // Restore scroll positions of the newly active tab
    _restoreScrollPositions(tabId);
    // Persist active tab for restart
    setSetting('activeTab', tabId);
  };
});

// ========== PINNED TABS SYSTEM ==========
// Canonical order — must mirror the grouping in index.html, since the groups
// carry meaning (whether the project tab drives the screen).
// 'artifacts' is deliberately absent: its nav button is commented out in
// index.html because the screen cannot be populated (see the note there). Both
// the customize modal and the More dropdown are built from this list, so
// leaving it in would offer a tab that no longer exists in the DOM.
const _ALL_TABS_ORDER = ['claude', 'dashboard', 'files', 'git', 'tickets', 'session-replay', 'tasks', 'control-tower', 'workspace', 'memory', 'timetracking', 'cost', 'database', 'skills', 'agents', 'plugins', 'mcp', 'workflows', 'errorlog', 'connectivity'];

function applyPinnedTabs() {
  const pinned = settingsState.get().pinnedTabs || _ALL_TABS_ORDER;
  let hiddenCount = 0;

  document.querySelectorAll('.nav-tab[data-tab]').forEach(tab => {
    const tabId = tab.dataset.tab;
    if (pinned.includes(tabId)) {
      tab.classList.remove('nav-tab--hidden');
    } else {
      tab.classList.add('nav-tab--hidden');
      hiddenCount++;
    }
  });

  _updateSeparatorVisibility();

  const moreBtn = document.getElementById('btn-more-tabs');
  const moreSep = document.getElementById('nav-separator-more');
  if (moreBtn) moreBtn.style.display = hiddenCount > 0 ? '' : 'none';
  if (moreSep) moreSep.style.display = hiddenCount > 0 ? '' : 'none';
  const badge = document.getElementById('more-tabs-badge');
  if (badge) badge.textContent = hiddenCount > 0 ? hiddenCount : '';
  // Update More button tooltip with hidden count
  if (moreBtn && hiddenCount > 0) {
    const label = t('ui.hiddenTabsCount', { count: hiddenCount });
    moreBtn.title = label;
    if (moreBtn.dataset.tooltip) moreBtn.dataset.tooltip = label;
  }
}

function _updateSeparatorVisibility() {
  const nav = document.querySelector('.nav-tabs');
  if (!nav) return;
  const children = [...nav.children];
  children.forEach((el, i) => {
    if (!el.classList.contains('nav-separator') || el.id === 'nav-separator-more') return;
    let hasVisible = false;
    for (let j = i + 1; j < children.length; j++) {
      const child = children[j];
      if (child.classList.contains('nav-separator')) break;
      if (child.classList.contains('nav-tab') && child.id !== 'btn-more-tabs' && !child.classList.contains('nav-tab--hidden')) {
        hasVisible = true;
        break;
      }
    }
    el.style.display = hasVisible ? '' : 'none';
  });
}

function _pinTab(tabId) {
  const current = settingsState.get().pinnedTabs || [..._ALL_TABS_ORDER];
  if (current.includes(tabId)) return;
  const newPinned = [...current];
  const insertIdx = _ALL_TABS_ORDER.indexOf(tabId);
  let insertAt = newPinned.length;
  for (let i = 0; i < newPinned.length; i++) {
    if (_ALL_TABS_ORDER.indexOf(newPinned[i]) > insertIdx) { insertAt = i; break; }
  }
  newPinned.splice(insertAt, 0, tabId);
  setSetting('pinnedTabs', newPinned);
  applyPinnedTabs();
  _closeMoreDropdown();
}

function _unpinTab(tabId) {
  if (tabId === 'claude') return;
  const newPinned = (settingsState.get().pinnedTabs || [..._ALL_TABS_ORDER]).filter(t => t !== tabId);
  // If unpinned tab is currently active, switch to claude
  const activeTab = document.querySelector('.nav-tab.active');
  if (activeTab?.dataset.tab === tabId) {
    document.querySelector('[data-tab="claude"]')?.click();
  }
  setSetting('pinnedTabs', newPinned);
  applyPinnedTabs();
}

// ── Sidebar drag & drop ──────────────────────────────────────────────
/**
 * The separator a tab currently sits under, i.e. its group.
 * @param {HTMLElement} tab
 * @returns {HTMLElement|null}
 */
// Tabs whose position is not user-modifiable: Claude heads its group.
const _FIXED_TABS = new Set(['claude']);

function _groupOf(tab) {
  let el = tab.previousElementSibling;
  while (el && !el.classList.contains('nav-separator')) el = el.previousElementSibling;
  return el;
}

/**
 * Restore a saved order *within each group*.
 *
 * The previous version re-inserted every tab before the trailing "more"
 * separator, which flattened all the groups the moment a single tab had been
 * dragged. The groups say whether the project tab drives the screen, so they
 * have to survive reordering.
 */
function _applyTabsOrder() {
  const order = settingsState.get().tabsOrder;
  if (!order || !order.length) return;
  const nav = document.querySelector('.nav-tabs');
  if (!nav) return;

  // Group each saved id by the separator its tab belongs to, then re-insert
  // bottom-up inside that group only.
  const byGroup = new Map();
  for (const tabId of order) {
    const tab = nav.querySelector(`.nav-tab[data-tab="${tabId}"]`);
    if (!tab) continue;
    if (_FIXED_TABS.has(tabId)) continue;
    const group = _groupOf(tab);
    // A tab above the first separator has no group — it stays put.
    if (!group) continue;
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(tab);
  }

  for (const [group, tabs] of byGroup) {
    // Anchor after any fixed tab already pinned to the top of this group.
    let anchor = group;
    let next = anchor.nextElementSibling;
    while (next && next.classList.contains('nav-tab') && _FIXED_TABS.has(next.dataset.tab)) {
      anchor = next;
      next = anchor.nextElementSibling;
    }
    for (const tab of tabs) {
      anchor.after(tab);
      anchor = tab;
    }
  }
}

function _saveTabsOrder() {
  const nav = document.querySelector('.nav-tabs');
  if (!nav) return;
  const order = [...nav.querySelectorAll('.nav-tab[data-tab]:not(#btn-more-tabs)')]
    .map(t => t.dataset.tab);
  setSetting('tabsOrder', order);
}

function _reorderTab(draggedId, targetId, position) {
  const nav = document.querySelector('.nav-tabs');
  const dragged = nav.querySelector(`.nav-tab[data-tab="${draggedId}"]`);
  const target = nav.querySelector(`.nav-tab[data-tab="${targetId}"]`);
  if (!dragged || !target) return;
  if (_FIXED_TABS.has(draggedId)) return;
  // Reordering stays inside a group: a tab under "Project" describes a screen
  // the project tab drives, so moving it elsewhere would make the label lie.
  if (_groupOf(dragged) !== _groupOf(target)) return;
  if (position === 'after') {
    target.after(dragged);
  } else {
    target.before(dragged);
  }
  _updateSeparatorVisibility();
  _saveTabsOrder();
}

function _initSidebarDragDrop() {
  const nav = document.querySelector('.nav-tabs');
  if (!nav) return;
  let draggedId = null;
  let indicator = null;
  // Last drop position written to the DOM, so an unchanged one writes nothing.
  let dropTarget = null;
  let dropAfter = null;

  // Add drag handle on each tab
  nav.querySelectorAll('.nav-tab[data-tab]').forEach(tab => {
    if (tab.id === 'btn-more-tabs') return;
    if (_FIXED_TABS.has(tab.dataset.tab)) {
      // No handle, but keep its footprint so the icon stays aligned with the rest.
      if (!tab.querySelector(".nav-tab-drag-handle")) {
        const spacer = document.createElement("span");
        spacer.className = "nav-tab-drag-handle nav-tab-drag-handle--fixed";
        tab.prepend(spacer);
      }
      return;
    }
    if (tab.querySelector('.nav-tab-drag-handle')) return; // already added
    const handle = document.createElement('span');
    handle.className = 'nav-tab-drag-handle';
    handle.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12">
      <path d="M9 3h2v2H9zm4 0h2v2h-2zm-4 4h2v2H9zm4 0h2v2h-2zm-4 4h2v2H9zm4 0h2v2h-2zm-4 4h2v2H9zm4 0h2v2h-2z"/>
    </svg>`;
    handle.addEventListener('mousedown', () => { tab.draggable = true; });
    document.addEventListener('mouseup', () => { tab.draggable = false; }, { once: true });
    tab.prepend(handle);
  });

  nav.addEventListener('dragstart', e => {
    const tab = e.target.closest('.nav-tab[data-tab]');
    if (!tab || tab.id === 'btn-more-tabs') { e.preventDefault(); return; }
    draggedId = tab.dataset.tab;
    tab.classList.add('nav-tab--dragging');
    e.dataTransfer.effectAllowed = 'move';
  });

  nav.addEventListener('dragend', () => {
    nav.querySelectorAll('.nav-tab[data-tab]').forEach(t => {
      t.classList.remove('nav-tab--dragging');
      t.draggable = false;
    });
    indicator?.remove(); indicator = null; draggedId = null;
    dropTarget = null; dropAfter = null;
  });

  // ── Why this handler is written read-then-write, and bails early ──
  //
  // `dragover` fires on every pointer move for as long as the drag lasts.
  // The version this replaces wrote the indicator's `top` and then, on the
  // very next event, called getBoundingClientRect(), a read that cannot be
  // answered from the cached layout once anything has been written to the
  // document. So every single event forced a full synchronous layout, of the
  // whole page, not just the rail: with the chat transcript or a file tree
  // mounted underneath, one of those costs hundreds of milliseconds and they
  // queue up behind each other. That is the "the UI freezes for fifteen
  // seconds when I move a tab" report.
  //
  // Two changes fix it. Every measurement happens before any mutation, and
  // nothing is written at all while the drop position has not actually
  // changed, which is most events, since a tab is many pixels tall.
  nav.addEventListener('dragover', e => {
    if (!draggedId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const target = e.target.closest('.nav-tab[data-tab]');
    if (!target || target.id === 'btn-more-tabs' || target.dataset.tab === draggedId) {
      if (indicator) { indicator.remove(); indicator = null; }
      dropTarget = null; dropAfter = null;
      return;
    }
    const rect = target.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    if (target === dropTarget && after === dropAfter && indicator) return;
    // The indicator is absolutely positioned inside the rail, so it scrolls
    // with the content: its offset is measured from the top of the scrolled
    // content, not from the visible box. Add scrollTop rather than subtract it:
    // the sign only started to matter now that the rail can scroll.
    const navRect = nav.getBoundingClientRect();
    const top = (after ? rect.bottom : rect.top) - navRect.top + nav.scrollTop;
    dropTarget = target; dropAfter = after;
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.className = 'nav-tab-drop-indicator';
      nav.appendChild(indicator);
    }
    indicator.style.top = top + 'px';
  });

  nav.addEventListener('drop', e => {
    if (!draggedId) return;
    e.preventDefault();
    indicator?.remove(); indicator = null;
    dropTarget = null; dropAfter = null;
    const target = e.target.closest('.nav-tab[data-tab]');
    if (!target || target.id === 'btn-more-tabs') return;
    const rect = target.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    _reorderTab(draggedId, target.dataset.tab, after ? 'after' : 'before');
  });
}

function _openCustomizeModal() {
  _closeMoreDropdown();

  const allTabs = _ALL_TABS_ORDER.map(id => {
    const el = document.querySelector(`.nav-tab[data-tab="${id}"]`);
    return {
      id,
      label: el?.querySelector('span')?.textContent?.trim() || id,
      svg: el?.querySelector('svg')?.outerHTML || '',
      locked: id === 'claude',
    };
  });

  const pinned = new Set(settingsState.get().pinnedTabs || _ALL_TABS_ORDER);
  const order = settingsState.get().tabsOrder || _ALL_TABS_ORDER;
  // Build ordered list: first tabs in saved order, then any missing ones
  const ordered = [
    ...order.map(id => allTabs.find(t => t.id === id)).filter(Boolean),
    ...allTabs.filter(t => !order.includes(t.id)),
  ];

  const content = `
    <div class="sc-list" id="sc-tab-list">
      ${ordered.map(tab => `
        <div class="sc-item" data-sc-id="${tab.id}" draggable="true">
          <span class="sc-drag-handle" title="${t('ui.sidebarDragHandle')}">⠿</span>
          <span class="sc-icon">${tab.svg}</span>
          <span class="sc-label">${tab.label}</span>
          <label class="settings-toggle${tab.locked ? ' sc-locked' : ''}">
            <input type="checkbox" data-sc-toggle="${tab.id}" ${pinned.has(tab.id) ? 'checked' : ''} ${tab.locked ? 'disabled' : ''}>
            <span class="settings-toggle-slider"></span>
          </label>
        </div>
      `).join('')}
    </div>
    <p class="sc-hint">${t('ui.sidebarDragHint')}</p>
  `;

  const footer = `
    <button class="btn btn-ghost" id="sc-reset-btn">${t('ui.sidebarReset')}</button>
    <button class="btn btn-primary" id="sc-close-btn">${t('common.close')}</button>
  `;

  document.getElementById('modal-title').textContent = t('ui.sidebarCustomize');
  showModal(t('ui.sidebarCustomize'), content, footer);

  document.getElementById('sc-close-btn').onclick = () => closeModal();
  document.getElementById('sc-reset-btn').onclick = () => {
    setSetting('pinnedTabs', [..._ALL_TABS_ORDER]);
    setSetting('tabsOrder', null);
    applyPinnedTabs();
    closeModal();
  };

  // Live toggle handlers
  document.querySelectorAll('[data-sc-toggle]').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.scToggle;
      if (cb.checked) _pinTab(id); else _unpinTab(id);
    });
  });

  _initCustomizeModalDragDrop();
}

function _initCustomizeModalDragDrop() {
  const list = document.getElementById('sc-tab-list');
  if (!list) return;
  let draggedId = null;
  // Drop position currently marked in the DOM, so an unchanged one writes nothing.
  let dropAnchor = null;
  let dropClass = null;

  list.addEventListener('dragstart', e => {
    const item = e.target.closest('.sc-item');
    if (!item) return;
    draggedId = item.dataset.scId;
    item.classList.add('sc-item--dragging');
    e.dataTransfer.effectAllowed = 'move';
  });

  list.addEventListener('dragend', () => {
    list.querySelectorAll('.sc-item').forEach(el => {
      el.classList.remove('sc-item--dragging', 'sc-item--drag-over-before', 'sc-item--drag-over-after');
    });
    draggedId = null; dropAnchor = null; dropClass = null;
  });

  // Same shape as the sidebar rail's handler, and for the same reason: a
  // class sweep over every row followed by a getBoundingClientRect() forced a
  // full synchronous layout on every pointer move. See the comment on
  // `_initSidebarDragDrop`'s dragover.
  list.addEventListener('dragover', e => {
    if (!draggedId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const target = e.target.closest('.sc-item');
    let cls = null;
    if (target && target.dataset.scId !== draggedId) {
      const rect = target.getBoundingClientRect();
      cls = e.clientY > rect.top + rect.height / 2 ? 'sc-item--drag-over-after' : 'sc-item--drag-over-before';
    }
    const anchor = cls ? target : null;
    if (anchor === dropAnchor && cls === dropClass) return;

    if (dropAnchor) dropAnchor.classList.remove('sc-item--drag-over-before', 'sc-item--drag-over-after');
    dropAnchor = anchor;
    dropClass = cls;
    if (anchor) anchor.classList.add(cls);
  });

  list.addEventListener('drop', e => {
    if (!draggedId) return;
    e.preventDefault();
    list.querySelectorAll('.sc-item').forEach(el => {
      el.classList.remove('sc-item--drag-over-before', 'sc-item--drag-over-after');
    });
    dropAnchor = null; dropClass = null;
    const target = e.target.closest('.sc-item');
    if (!target || target.dataset.scId === draggedId) return;
    const dragged = list.querySelector(`.sc-item[data-sc-id="${draggedId}"]`);
    if (!dragged) return;
    const rect = target.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    if (after) target.after(dragged); else target.before(dragged);
    // Save new order from modal to tabsOrder + apply to sidebar
    const newOrder = [...list.querySelectorAll('.sc-item')].map(el => el.dataset.scId);
    setSetting('tabsOrder', newOrder);
    _applyTabsOrder();
    _updateSeparatorVisibility();
  });
}

function _buildMoreDropdown() {
  const pinned = settingsState.get().pinnedTabs || _ALL_TABS_ORDER;
  const unpinned = _ALL_TABS_ORDER.filter(id => !pinned.includes(id));
  const dropdown = document.getElementById('more-tabs-dropdown');
  if (!dropdown) return;

  dropdown.innerHTML = unpinned.map(tabId => {
    const tab = document.querySelector(`.nav-tab[data-tab="${tabId}"]`);
    if (!tab) return '';
    // Direct children only: _initSidebarDragDrop() prepends a drag-handle span
    // with its own svg, and querySelector('svg'/'span') was picking that up.
    const svg = tab.querySelector(':scope > svg')?.outerHTML || '';
    const label = tab.querySelector(':scope > span:not(.nav-tab-drag-handle)')?.textContent?.trim() || tabId;
    return `
      <button class="nav-tab" data-more-tab="${tabId}" role="menuitem">
        ${svg}
        <span>${label}</span>
        <span class="more-pin-btn" title="${t('ui.sidebarPinToBar')}">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>
        </span>
      </button>`;
  }).join('');

  dropdown.querySelectorAll('[data-more-tab]').forEach(item => {
    item.onclick = (e) => {
      const tabId = item.dataset.moreTab;
      if (e.target.closest('.more-pin-btn')) {
        _pinTab(tabId);
        return;
      }
      // Navigate to the hidden tab (click works even on hidden elements)
      const hiddenTab = document.querySelector(`.nav-tab[data-tab="${tabId}"]`);
      if (hiddenTab) hiddenTab.click();
      // Mark More button as active (visual feedback that active tab is in overflow)
      document.getElementById('btn-more-tabs')?.classList.add('active');
      _closeMoreDropdown();
    };
  });

  // Customize option at the bottom
  const customizeBtn = document.createElement('button');
  customizeBtn.className = 'nav-tab more-customize-btn';
  customizeBtn.role = 'menuitem';
  customizeBtn.innerHTML = `
    <svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>
    <span>${t('ui.sidebarCustomizeEllipsis')}</span>
  `;
  customizeBtn.onclick = () => _openCustomizeModal();
  dropdown.appendChild(customizeBtn);
}

function _openMoreDropdown() {
  const btn = document.getElementById('btn-more-tabs');
  const dropdown = document.getElementById('more-tabs-dropdown');
  if (!btn || !dropdown) return;
  _buildMoreDropdown();
  const rect = btn.getBoundingClientRect();
  dropdown.style.display = 'flex';
  // Position to the right of the sidebar
  dropdown.style.left = (rect.right + 8) + 'px';
  dropdown.style.top = rect.top + 'px';
  // Clamp vertically if overflow
  requestAnimationFrame(() => {
    const dropH = dropdown.offsetHeight;
    const viewH = window.innerHeight;
    if (rect.top + dropH > viewH - 8) {
      dropdown.style.top = Math.max(8, viewH - dropH - 8) + 'px';
    }
  });
}

function _closeMoreDropdown() {
  const dropdown = document.getElementById('more-tabs-dropdown');
  if (dropdown) dropdown.style.display = 'none';
}

function _showTabCtxMenu(x, y, tabId) {
  _closeMoreDropdown();
  const existing = document.getElementById('_tab-ctx-menu');
  if (existing) existing.remove();
  const menu = document.createElement('div');
  menu.id = '_tab-ctx-menu';
  menu.className = 'tab-ctx-menu';
  menu.style.top = y + 'px';
  menu.style.left = x + 'px';
  menu.innerHTML = `
    <button class="tab-ctx-menu-item" id="_tab-ctx-unpin">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>
      ${t('ui.sidebarHideFromBar')}
    </button>
    <button class="tab-ctx-menu-item" id="_tab-ctx-customize">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>
      ${t('ui.sidebarCustomizeBar')}
    </button>`;
  document.body.appendChild(menu);
  document.getElementById('_tab-ctx-unpin').onclick = () => { _unpinTab(tabId); menu.remove(); };
  document.getElementById('_tab-ctx-customize').onclick = () => { menu.remove(); _openCustomizeModal(); };
  // Clamp to viewport
  requestAnimationFrame(() => {
    const mRect = menu.getBoundingClientRect();
    if (mRect.right > window.innerWidth) menu.style.left = (window.innerWidth - mRect.width - 8) + 'px';
    if (mRect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - mRect.height - 8) + 'px';
  });
  const closeOutside = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('click', closeOutside, true); } };
  setTimeout(() => document.addEventListener('click', closeOutside, true), 0);
}

// More button click handler
document.getElementById('btn-more-tabs')?.addEventListener('click', () => {
  const dropdown = document.getElementById('more-tabs-dropdown');
  if (dropdown?.style.display === 'none' || !dropdown?.style.display) {
    _openMoreDropdown();
  } else {
    _closeMoreDropdown();
  }
});

// Close More dropdown on outside click
document.addEventListener('click', (e) => {
  const dropdown = document.getElementById('more-tabs-dropdown');
  const moreBtn = document.getElementById('btn-more-tabs');
  if (dropdown?.style.display !== 'none' && !dropdown?.contains(e.target) && !moreBtn?.contains(e.target)) {
    _closeMoreDropdown();
  }
}, true);

// ========== CONTEXT MENU ==========
function setupContextMenuHandlers() {
  const list = document.getElementById('projects-list');

  list.addEventListener('contextmenu', (e) => {
    const projectItem = e.target.closest('.project-item');

    // Project right-clicks are handled by ProjectList.js oncontextmenu — skip here
    if (projectItem) return;

    const folderHeader = e.target.closest('.folder-header');
    if (folderHeader) {
      const folderItem = folderHeader.closest('.folder-item');
      if (folderItem) {
        e.preventDefault();
        e.stopPropagation();
        showContextMenuForFolder(e.clientX, e.clientY, folderItem.dataset.folderId);
      }
    } else if (e.target === list || e.target.classList.contains('drop-zone-root')) {
      e.preventDefault();
      showContextMenuEmpty(e.clientX, e.clientY);
    }
  });
}

function showContextMenuForFolder(x, y, folderId) {
  const menu = document.getElementById('context-menu');
  menu.innerHTML = `
    <div class="context-menu-item" data-action="new-subfolder">${t('contextMenu.newSubfolder')}</div>
    <div class="context-menu-item" data-action="new-project">${t('contextMenu.newProject')}</div>
    <div class="context-menu-divider"></div>
    <div class="context-menu-item" data-action="customize">${t('contextMenu.customize')}</div>
    <div class="context-menu-item" data-action="rename">${t('contextMenu.rename')}</div>
    <div class="context-menu-divider"></div>
    <div class="context-menu-item danger" data-action="delete">${t('contextMenu.deleteFolder')}</div>`;
  showContextMenuAt(menu, x, y, { type: 'folder', id: folderId });
}

function showContextMenuForProject(x, y, projectId) {
  const menu = document.getElementById('context-menu');
  menu.innerHTML = `
    <div class="context-menu-item" data-action="move-to-root">${t('contextMenu.moveToRoot')}</div>
    <div class="context-menu-divider"></div>
    <div class="context-menu-item danger" data-action="delete">${t('contextMenu.delete')}</div>`;
  showContextMenuAt(menu, x, y, { type: 'project', id: projectId });
}

function showContextMenuEmpty(x, y) {
  const menu = document.getElementById('context-menu');
  menu.innerHTML = `
    <div class="context-menu-item" data-action="new-folder">${t('contextMenu.newFolder')}</div>
    <div class="context-menu-item" data-action="new-project">${t('contextMenu.newProject')}</div>
    <div class="context-menu-item" data-action="new-remote-project">${t('ssh.openRemoteProject')}</div>`;
  showContextMenuAt(menu, x, y, { type: 'empty', id: null });
}

let contextTarget = null;
function showContextMenuAt(menu, x, y, target) {
  contextTarget = target;
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.classList.add('active');

  menu.querySelectorAll('.context-menu-item').forEach(item => {
    item.onclick = () => {
      handleContextAction(item.dataset.action);
      hideContextMenuUI();
    };
  });
}

function hideContextMenuUI() {
  document.getElementById('context-menu').classList.remove('active');
}

document.addEventListener('click', () => hideContextMenuUI());

async function handleContextAction(action) {
  if (!contextTarget) return;
  switch (action) {
    case 'new-folder': await promptCreateFolder(null); break;
    case 'new-subfolder': if (contextTarget.type === 'folder') await promptCreateFolder(contextTarget.id); break;
    case 'rename': if (contextTarget.type === 'folder') await promptRenameFolder(contextTarget.id); break;
    case 'delete':
      if (contextTarget.type === 'folder') {
        ModalComponent.showConfirm({
          title: t('projects.deleteFolder'),
          message: t('projects.confirmDeleteFolder'),
          confirmLabel: t('common.delete'),
          danger: true
        }).then(confirmed => {
          if (confirmed) {
            deleteFolder(contextTarget.id);
            ProjectList.render();
          }
        });
      } else if (contextTarget.type === 'project') {
        deleteProjectUI(contextTarget.id);
      }
      break;
    case 'customize':
      if (contextTarget.type === 'folder') {
        const folder = getFolder(contextTarget.id);
        if (folder) {
          const btn = document.querySelector(`.folder-item[data-folder-id="${contextTarget.id}"] .btn-folder-color`);
          if (btn) btn.click();
        }
      }
      break;
    case 'move-to-root':
      if (contextTarget.type === 'project') {
        const { moveItemToFolder } = require('./src/renderer');
        moveItemToFolder('project', contextTarget.id, null);
        ProjectList.render();
      }
      break;
    case 'new-project': openNewProject({ folderId: contextTarget.type === 'folder' ? contextTarget.id : null }); break;
    case 'new-remote-project': openRemoteProjectDialog(); break;
  }
}

// ========== INPUT MODAL ==========
function showInputModal(title, defaultValue = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('input-modal');
    const titleEl = document.getElementById('input-modal-title');
    const input = document.getElementById('input-modal-input');
    const confirmBtn = document.getElementById('input-modal-confirm');
    const cancelBtn = document.getElementById('input-modal-cancel');

    titleEl.textContent = title;
    input.value = defaultValue;
    modal.classList.add('active');
    input.focus();
    input.select();

    const cleanup = () => {
      modal.classList.remove('active');
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      input.onkeydown = null;
    };
    confirmBtn.onclick = () => { cleanup(); resolve(input.value); };
    cancelBtn.onclick = () => { cleanup(); resolve(null); };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { cleanup(); resolve(input.value); }
      if (e.key === 'Escape') { cleanup(); resolve(null); }
    };
  });
}

async function promptCreateFolder(parentId) {
  const name = await showInputModal(t('dialog.folderName'));
  if (name && name.trim()) {
    createFolder(name.trim(), parentId);
    ProjectList.render();
  }
}

async function promptRenameFolder(folderId) {
  const folder = getFolder(folderId);
  if (!folder) return;
  const name = await showInputModal(t('dialog.newName'), folder.name);
  if (name && name.trim()) {
    renameFolder(folderId, name.trim());
    ProjectList.render();
  }
}

async function renameProjectUI(projectId) {
  const project = getProject(projectId);
  if (!project) return;
  const oldName = project.name;
  const name = await showInputModal(t('dialog.newProjectName'), project.name);
  if (name && name.trim()) {
    const newName = name.trim();
    renameProject(projectId, newName);

    // Propagate displayName to cloud (fire-and-forget)
    if (cloudConnected && cloudUploadStatus.get(project.id)?.synced) {
      api.cloud.updateDisplayName({ projectId: project.id, displayName: newName }).catch(err => {
        console.warn('[Cloud] Failed to update display name:', err.message);
      });
    }

    // Propagate rename to terminal tabs that still use the old project name
    const projectIndex = getProjectIndex(projectId);
    const terminals = terminalsState.get().terminals;
    terminals.forEach((term, id) => {
      if (term.projectIndex === projectIndex && term.name === oldName) {
        TerminalManager.updateTerminalTabName(id, newName);
      }
    });

    ProjectList.render();
  }
}

// ========== SETTINGS TAB (extracted to SettingsPanel module) ==========

document.getElementById('modal-close').onclick = closeModal;
// A modal holding a form in progress opts out of closing on an outside click
// (data-no-overlay-close): one stray click used to lose the whole new-project
// form, and cancel a clone running behind it. Escape and its own buttons
// still close it.
document.getElementById('modal-overlay').onclick = (e) => {
  if (e.target.id !== 'modal-overlay') return;
  if (document.querySelector('#modal-body [data-no-overlay-close]')) return;
  closeModal();
};


function renderDashboardForScope() {
  const projectIndex = projectsState.get().selectedProjectFilter;
  const project = projectsState.get().projects[projectIndex] || null;
  // With no project open there is nothing to scope to, so overview is the only
  // thing the dashboard can show.
  const showOverview = !project || localState.dashboardScope === "overview";

  ProjectBar.setOverviewActive(showOverview);
  if (showOverview) renderOverviewDashboard();
  else renderDashboardContent(projectIndex);
}

function renderOverviewDashboard() {
  const content = document.getElementById('dashboard-content');
  if (!content) return;

  const projects = projectsState.get().projects;
  const dataMap = {};
  const timesMap = {};
  let hasMissing = false;

  for (const project of projects) {
    const cached = DashboardService.getCachedData(project.id);
    if (cached) dataMap[project.id] = cached;
    // Stale counts as missing, not just absent. A disk cache written at a past
    // launch is displayed immediately but is past its TTL, and since the full
    // sweep no longer runs at startup this render is what revalidates it; asking
    // only for absent entries would leave the overview on yesterday's figures.
    // preloadAllProjects() skips whatever is still fresh, so this costs nothing
    // when the data has just been read.
    if (!cached || !DashboardService.isCacheValid(project.id)) hasMissing = true;
    timesMap[project.id] = getProjectTimes(project.id);
  }

  DashboardService.renderOverview(content, projects, {
    dataMap,
    timesMap,
    onCardClick: (index) => {
      // Clicking an overview card opens that project in the bar and drills in.
      const project = projectsState.get().projects[index];
      if (!project) return;
      openProjectTab(project.id);
      selectProjectFromBar(index);
    }
  });

  // Trigger preload for missing data (debounced)
  if (hasMissing && !renderOverviewDashboard._preloading) {
    renderOverviewDashboard._preloading = true;
    DashboardService.preloadAllProjects().finally(() => {
      renderOverviewDashboard._preloading = false;
    });
  }
}

// Refresh overview when preload data becomes available
window.addEventListener('dashboard-preload-progress', () => {
  const dashboardTab = document.querySelector('[data-tab="dashboard"]');
  const isDashboardActive = dashboardTab?.classList.contains('active');
  if (isDashboardActive && localState.dashboardScope === 'overview') {
    renderOverviewDashboard();
  }
});

async function renderDashboardContent(projectIndex) {
  const content = document.getElementById('dashboard-content');
  const projects = projectsState.get().projects;
  const project = projects[projectIndex];
  if (!project) return;

  const terminalCount = TerminalManager.countTerminalsForProject(projectIndex);
  const fivemStatus = localState.fivemServers.get(projectIndex)?.status || 'stopped';

  await DashboardService.renderDashboard(content, project, {
    terminalCount,
    fivemStatus,
    onOpenFolder: (p) => { if (!refuseForRemote(p, 'openInExplorer')) api.dialog.openInExplorer(p); },
    onOpenClaude: (proj) => {
      createTerminalForProject(proj);
      document.querySelector('[data-tab="claude"]')?.click();
    },
    onGitPull: (projectId) => gitPull(projectId),
    onGitPush: (projectId) => gitPush(projectId),
    onMergeAbort: (projectId) => gitMergeAbort(projectId),
    onCopyPath: () => {},
    onTaskSessionOpen: async (proj, sessionId) => {
      const switchToClaude = () => {
        document.querySelector('[data-tab="claude"]')?.click();
        setSelectedProjectFilter(projectIndex);
        ProjectList.render();
        TerminalManager.filterByProject(projectIndex);
      };
      const terms = terminalsState.get().terminals;
      for (const [id, td] of terms) {
        if (td.claudeSessionId === sessionId) {
          switchToClaude();
          TerminalManager.setActiveTerminal(id);
          return;
        }
      }
      await TerminalManager.resumeSession(proj, sessionId, { skipPermissions: settingsState.get().skipPermissions });
      switchToClaude();
    },
    onTaskRender: () => { renderDashboardContent(projectIndex); }
  });
}

// ========== NEW PROJECT ==========
/**
 * Account field for the new-project wizard.
 *
 * Offered here because creation is when the intent is known — "this one is
 * work" — rather than leaving it to be remembered afterwards. "Default" is
 * pre-selected: choosing an account is an override, not a required step.
 * Omitted when there is only one account, since there is nothing to choose.
 *
 * @returns {string} HTML, or '' when the field has no purpose
 */
function buildWizardAccountField() {
  try {
    const { getAccounts, getDefaultAccount } = require('./src/renderer/state');
    const { escapeHtml } = require('./src/renderer/utils');
    const accounts = getAccounts();
    if (accounts.length < 2) return '';
    const fallback = getDefaultAccount();
    const defaultLabel = fallback
      ? t('accounts.useDefaultNamed', { name: fallback.name })
      : (t('accounts.useDefault') || 'Default account');
    // A native <select> cannot show a colour dot: macOS draws the popup
    // itself and ignores option styling. Hence a button plus a panel, with
    // the value parked in a hidden input so the create step reads it the same
    // way it would read a select.
    const { sanitizeColor } = require('./src/renderer/utils');
    const dot = (c) => {
      const safe = sanitizeColor(c);
      return `<span class="wizard-account-dot"${safe ? ` style="background:${safe}"` : ''}></span>`;
    };
    const options = [{ id: '', label: defaultLabel, color: fallback?.color }]
      .concat(accounts.map(a => ({ id: a.id, label: a.name, color: a.color })));
    return `
      <div class="wizard-field wizard-account-field">
        <label class="wizard-label">${escapeHtml(t('accounts.chooseForProjectTitle') || 'Claude account')}</label>
        <input type="hidden" id="wizard-account" value="">
        <button type="button" class="wizard-input wizard-account-btn" id="wizard-account-btn">
          ${dot(fallback?.color)}
          <span class="wizard-account-label">${escapeHtml(defaultLabel)}</span>
        </button>
        <div class="wizard-account-panel" id="wizard-account-panel" hidden>
          ${options.map(o => `
            <button type="button" class="wizard-account-option" data-id="${escapeHtml(o.id)}">
              ${dot(o.color)}
              <span>${escapeHtml(o.label)}</span>
            </button>`).join('')}
        </div>
      </div>`;
  } catch (_) {
    return '';
  }
}

// Delegated: the wizard is rebuilt on every open, so binding per-instance
// handlers would mean re-binding them each time.
document.addEventListener('click', (e) => {
  const panel = document.getElementById('wizard-account-panel');
  if (!panel) return;

  if (e.target.closest('#wizard-account-btn')) {
    panel.hidden = !panel.hidden;
    return;
  }

  const option = e.target.closest('.wizard-account-option');
  if (option) {
    const btn = document.getElementById('wizard-account-btn');
    document.getElementById('wizard-account').value = option.dataset.id || '';
    btn.innerHTML = option.innerHTML;
    panel.hidden = true;
    return;
  }

  if (!e.target.closest('.wizard-account-field')) panel.hidden = true;
});

/**
 * Open the new-project dialog (src/renderer/ui/components/NewProjectModal.js).
 * `folderId` files the project in a group; `presetPath` starts from a folder
 * already chosen (a folder dropped on the app).
 */
function openNewProject(opts = {}) {
  const { openNewProjectModal } = require('./src/renderer/ui/components/NewProjectModal');
  return openNewProjectModal({
    api, t, registry, showModal, closeModal, showToast, projectsState, settingsState, setSetting,
    saveProjects, generateProjectId,
    moveItemToFolder: (...args) => require('./src/renderer').moveItemToFolder(...args),
    renderProjects: () => ProjectList.render(),
    checkProjectGitStatus,
    buildAccountField: buildWizardAccountField,
    path, fsp,
    homedir: window.electron_nodeModules?.os?.homedir?.() || '',
    // A new project is the one the user wants to work in: show it, and start
    // the conversation the "open after" box asked for.
    openProject: (project, { startSession }) => {
      document.querySelector('.nav-tab[data-tab="claude"]')?.click();
      const index = getProjectIndex(project.id);
      if (index !== -1 && index != null) {
        setSelectedProjectFilter(index);
        selectProjectFromBar(index);
        ProjectList.render();
      }
      if (startSession) createTerminalForProject(project);
    },
  }, opts);
}

document.getElementById('btn-new-project').onclick = () => openNewProject();

// "New session" from places that cannot reach TerminalManager (the command
// palette): the same as Ctrl+T, on the selected project or the first one.
document.addEventListener('ct-new-session', () => {
  const { selectedProjectFilter, projects } = projectsState.get();
  const index = selectedProjectFilter !== null && projects[selectedProjectFilter] ? selectedProjectFilter : (projects.length ? 0 : -1);
  if (index === -1) { openNewProject(); return; }
  if (index !== selectedProjectFilter) { setSelectedProjectFilter(index); ProjectList.render(); }
  document.querySelector('.nav-tab[data-tab="claude"]')?.click();
  createTerminalForProject(projects[index]);
});

// A mention chip asked for from another screen (the Notes screen's "Discuss in
// chat"): into the conversation on screen, or a new one on the selected
// project when the active tab is not a chat.
document.addEventListener('ct-chat-add-mention', async (e) => {
  const { type, data } = e.detail || {};
  if (!type) return;
  const activeChat = () => {
    const { terminals, activeTerminal } = terminalsState.get();
    return terminals.get(activeTerminal)?.chatView || null;
  };
  document.querySelector('.nav-tab[data-tab="claude"]')?.click();
  const current = activeChat();
  if (current?.addMention) { current.addMention(type, data); return; }
  const { selectedProjectFilter, projects } = projectsState.get();
  const index = selectedProjectFilter !== null && projects[selectedProjectFilter] ? selectedProjectFilter : (projects.length ? 0 : -1);
  if (index === -1) { showToast({ type: 'info', title: t('vault.needProjectTitle'), message: t('vault.needProject') }); return; }
  if (index !== selectedProjectFilter) { setSelectedProjectFilter(index); ProjectList.render(); }
  const before = activeChat();
  await TerminalManager.createTerminal(projects[index], { mode: 'chat', skipPermissions: settingsState.get().skipPermissions });
  for (let i = 0; i < 40; i++) {
    const view = activeChat();
    if (view && view !== before && view.addMention) { view.addMention(type, data); return; }
    await new Promise((r) => setTimeout(r, 75));
  }
});

// Drop a folder from the file manager on the projects list or the project bar
// to add it. Only external drags carry 'Files'; the list's own reordering
// drags (DragDrop.js) never do, so the two never meet.
for (const zone of [document.getElementById('projects-popover'), document.getElementById('project-bar')]) {
  if (!zone) continue;
  const isExternal = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  zone.addEventListener('dragover', (e) => {
    if (!isExternal(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    zone.classList.add('np-drop-target');
  });
  zone.addEventListener('dragleave', (e) => {
    if (!zone.contains(e.relatedTarget)) zone.classList.remove('np-drop-target');
  });
  zone.addEventListener('drop', (e) => {
    zone.classList.remove('np-drop-target');
    if (!isExternal(e)) return;
    const file = e.dataTransfer.files?.[0];
    const dropped = file && (file.path || api.getPathForFile?.(file));
    if (!dropped) return;
    e.preventDefault();
    e.stopPropagation();
    openNewProject({ presetPath: dropped });
  });
}

document.getElementById('btn-new-folder').onclick = () => promptCreateFolder(null);

// ========== OPEN REMOTE PROJECT (SSH) ==========
// A project created there is opened straight away: the user just picked it,
// and its host is already connected by the dialog.
RemoteProjectModal.setDefaults({
  onProjectCreated: (project) => {
    ProjectList.render();
    const index = getProjectIndex(project.id);
    if (index !== -1 && index != null) selectProjectFromBar(index);
  },
});

function openRemoteProjectDialog() {
  RemoteProjectModal.openRemoteProjectModal();
}

const btnNewRemoteProject = document.getElementById('btn-new-remote-project');
if (btnNewRemoteProject) btnNewRemoteProject.onclick = () => openRemoteProjectDialog();

// Host badges in the sidebar list follow the connection state. ProjectBar
// subscribes on its own.
remoteHostsState.subscribe(() => ProjectList.render());

// The startup git sweep leaves remote projects out, so a dead host never slows
// startup (design/remote-ssh.md 5.4). Their status, branch included, is filled
// in when their host reaches `connected`, each time it does.
watchRemoteGitStatus();

// A remote project's terminal tabs from the last run come back when the user
// opens it, which is also when its host connects.
onRemoteProjectOpened((project) => {
  TerminalManager.restoreRemoteTabs(project).catch((e) => console.error('[SessionRestore] Remote tabs:', e));
});

// ========== FILTER GIT ACTIONS ==========
const filterGitActions = document.getElementById('filter-git-actions');
const filterBtnPull = document.getElementById('filter-btn-pull');
const filterBtnPush = document.getElementById('filter-btn-push');
const filterBtnBranch = document.getElementById('filter-btn-branch');
const filterBranchName = document.getElementById('filter-branch-name');
const branchDropdown = document.getElementById('branch-dropdown');
const branchDropdownList = document.getElementById('branch-dropdown-list');

let currentFilterProjectId = null;
let currentFilterWorktreePath = null; // non-null when active tab is a worktree
let branchCache = { projectId: null, data: null };

// Returns the git working directory: worktree path if active tab is a worktree,
// the picked sub-folder repository for a folder grouping several, else project path
function getEffectiveGitPath() {
  return currentFilterWorktreePath
    || nestedRepos.getSelectedRepoPath(currentFilterProjectId)
    || getProject(currentFilterProjectId)?.path;
}

function hideFilterGitActions() {
  filterGitActions.style.display = 'none';
  branchDropdown.classList.remove('active');
  filterBtnBranch.classList.remove('open');
  currentFilterProjectId = null;
  currentFilterWorktreePath = null;
  const worktreeBadge = document.getElementById('worktree-badge');
  if (worktreeBadge) worktreeBadge.style.display = 'none';
}

// Returns true if a terminal tab is actually working in a worktree path
// (path comparison is more reliable than parentProjectId which can be stale)
function isWorktreeTerminal(termData) {
  if (!termData || !termData.project) return false;
  const mainPath = getProject(termData.project.id)?.path;
  if (!mainPath) return false;
  // Chat tabs: project.path is overridden to worktree path
  // Terminal tabs: cwd is set to worktree path
  const activePath = termData.cwd || termData.project.path;
  return !!activePath && activePath !== mainPath;
}

// Called by TerminalManager when the active tab changes
function handleActiveTerminalChange(id, termData) {
  const worktreeBadge = document.getElementById('worktree-badge');
  if (!termData) {
    currentFilterWorktreePath = null;
    if (worktreeBadge) worktreeBadge.style.display = 'none';
    return;
  }
  if (isWorktreeTerminal(termData)) {
    currentFilterWorktreePath = termData.cwd || termData.project?.path || null;
    if (worktreeBadge) worktreeBadge.style.display = '';
  } else {
    currentFilterWorktreePath = null;
    if (worktreeBadge) worktreeBadge.style.display = 'none';
  }
  // Refresh branch name if git buttons are visible
  if (currentFilterProjectId && filterGitActions.style.display !== 'none') {
    const gitPath = getEffectiveGitPath();
    if (gitPath) {
      branchCache = { projectId: null, data: null };
      api.git.currentBranch({ projectPath: gitPath })
        .then(branch => { if (filterBranchName) filterBranchName.textContent = branch || 'main'; })
        .catch(() => {});
    }
  }
}

let _showFilterGitActionsVersion = 0;

async function showFilterGitActions(projectId) {
  const callVersion = ++_showFilterGitActionsVersion;

  const project = getProject(projectId);
  if (!project) {
    hideFilterGitActions();
    return;
  }

  // Check if it's a git repo, or a folder whose sub-folders are
  const gitStatus = localState.gitRepoStatus.get(projectId);
  if (!gitStatus) {
    filterGitActions.style.display = 'none';
    return;
  }
  if (!gitStatus.isGitRepo) {
    const repos = await nestedRepos.listNestedRepos(project);
    if (callVersion !== _showFilterGitActionsVersion) return;
    if (!repos.length) {
      filterGitActions.style.display = 'none';
      return;
    }
  }

  currentFilterProjectId = projectId;
  filterGitActions.style.display = 'flex';

  // Sync worktree badge with the currently active terminal
  const activeId = terminalsState.get().activeTerminal;
  const activeTermData = activeId ? terminalsState.get().terminals.get(activeId) : null;
  const worktreeBadge = document.getElementById('worktree-badge');
  if (worktreeBadge) {
    const isWorktree = activeTermData && activeTermData.project?.id === projectId && isWorktreeTerminal(activeTermData);
    worktreeBadge.style.display = isWorktree ? '' : 'none';
    currentFilterWorktreePath = isWorktree ? (activeTermData.cwd || activeTermData.project?.path || null) : null;
  }

  // Reset button states based on this project's git operations
  const gitOps = localState.gitOperations.get(projectId) || {};
  filterBtnPull.classList.toggle('loading', !!gitOps.pulling);
  filterBtnPull.disabled = !!gitOps.pulling;
  filterBtnPush.classList.toggle('loading', !!gitOps.pushing);
  filterBtnPush.disabled = !!gitOps.pushing;

  // Get current branch (use worktree path if active tab is a worktree)
  try {
    const branch = await api.git.currentBranch({ projectPath: getEffectiveGitPath() || project.path });
    // Stale check: if user switched projects while we awaited, discard this result
    if (callVersion !== _showFilterGitActionsVersion) return;
    filterBranchName.textContent = branch || 'main';
  } catch (e) {
    if (callVersion !== _showFilterGitActionsVersion) return;
    filterBranchName.textContent = '...';
  }
}

// Pull button
filterBtnPull.onclick = async () => {
  if (!currentFilterProjectId) return;
  const projectId = currentFilterProjectId;
  const gitPath = getEffectiveGitPath();
  filterBtnPull.classList.add('loading');
  filterBtnPull.disabled = true;
  await gitPull(projectId, gitPath);
  branchCache = { projectId: null, data: null };
  // Only remove loading if we're still on the same project
  if (currentFilterProjectId === projectId) {
    filterBtnPull.classList.remove('loading');
    filterBtnPull.disabled = false;
  }
};

// Push button
filterBtnPush.onclick = async () => {
  if (!currentFilterProjectId) return;
  const projectId = currentFilterProjectId;
  const gitPath = getEffectiveGitPath();
  filterBtnPush.classList.add('loading');
  filterBtnPush.disabled = true;
  await gitPush(projectId, gitPath);
  branchCache = { projectId: null, data: null };
  // Only remove loading if we're still on the same project
  if (currentFilterProjectId === projectId) {
    filterBtnPush.classList.remove('loading');
    filterBtnPush.disabled = false;
  }
};

// Branch button - toggle dropdown
filterBtnBranch.onclick = async (e) => {
  e.stopPropagation();
  const isOpen = branchDropdown.classList.contains('active');

  // Close other dropdowns
  const actionsDropdown = document.getElementById('actions-dropdown');
  const actionsBtn = document.getElementById('filter-btn-actions');
  if (actionsDropdown) actionsDropdown.classList.remove('active');
  if (actionsBtn) actionsBtn.classList.remove('open');
  const gitChangesEl = document.getElementById('git-changes-panel');
  if (gitChangesEl) gitChangesEl.classList.remove('active');
  const promptsDropdown = document.getElementById('prompts-dropdown');
  const promptsBtn = document.getElementById('filter-btn-prompts');
  if (promptsDropdown) promptsDropdown.classList.remove('active');
  if (promptsBtn) promptsBtn.classList.remove('open');

  if (isOpen) {
    branchDropdown.classList.remove('active');
    filterBtnBranch.classList.remove('open');
  } else {
    // Show dropdown and load branches
    branchDropdown.classList.add('active');
    filterBtnBranch.classList.add('open');

    if (!currentFilterProjectId) return;
    const project = getProject(currentFilterProjectId);
    if (!project) return;

    // Use cache if available for this project
    const useCache = branchCache.projectId === currentFilterProjectId && branchCache.data;

    if (!useCache) {
      branchDropdownList.innerHTML = `<div class="branch-dropdown-loading">${t('common.loading')}</div>`;
    }

    try {
      let branchesData, currentBranch;
      if (useCache) {
        branchesData = branchCache.data.branchesData;
        currentBranch = branchCache.data.currentBranch;
      } else {
        const gitPath = getEffectiveGitPath() || project.path;
        [branchesData, currentBranch] = await Promise.all([
          api.git.branches({ projectPath: gitPath }),
          api.git.currentBranch({ projectPath: gitPath })
        ]);
        branchCache = { projectId: currentFilterProjectId, data: { branchesData, currentBranch } };
      }

      const { local = [], remote = [] } = branchesData;

      if (local.length === 0 && remote.length === 0) {
        branchDropdownList.innerHTML = `<div class="branch-dropdown-loading">${t('git.noBranchesFound')}</div>`;
        return;
      }

      let html = '';

      // Header with create branch button
      html += `<div class="branch-dropdown-header-row">
        <span>${t('branches.title')}</span>
        <button class="branch-create-btn" id="branch-create-toggle" title="${t('branches.newBranch')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        </button>
      </div>`;

      // Create branch input (hidden by default)
      html += `<div class="branch-create-input-row" id="branch-create-row" style="display:none">
        <input type="text" class="branch-create-input" id="branch-create-input" placeholder="${t('branches.branchName')}" spellcheck="false" />
        <button class="branch-create-confirm" id="branch-create-confirm" title="${t('branches.create')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        </button>
      </div>`;

      // Local branches section
      if (local.length > 0) {
        html += `<div class="branch-dropdown-section-title">${t('branches.localBranches')}<span class="menu-count">${local.length}</span></div>`;
        html += local.map(branch => {
          const isCurrent = branch === currentBranch;
          return `
          <div class="branch-dropdown-item ${isCurrent ? 'current' : ''}" data-branch="${escapeHtml(branch)}">
            ${isCurrent ? '<svg class="branch-item-glyph current" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' : '<svg class="branch-item-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>'}
            <span class="branch-dropdown-item-name">${escapeHtml(branch)}</span>
            ${!isCurrent ? `<div class="branch-dropdown-actions">
              <button class="branch-action-btn branch-merge-btn" data-action="merge" data-branch="${escapeHtml(branch)}" title="${t('git.mergedInto', { source: escapeHtml(branch), target: escapeHtml(currentBranch) })}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>
              </button>
              <button class="branch-action-btn branch-delete-btn" data-action="delete" data-branch="${escapeHtml(branch)}" title="${t('git.branchDeleted')}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>` : ''}
          </div>`;
        }).join('');
      }

      // Remote branches section
      if (remote.length > 0) {
        html += `<div class="branch-dropdown-section-title remote">${t('branches.remoteBranches')}<span class="menu-count">${remote.length}</span></div>`;
        html += remote.map(branch => `
          <div class="branch-dropdown-item remote" data-branch="${escapeHtml(branch)}" data-remote="true">
            <svg class="branch-remote-icon" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>
            <span class="branch-dropdown-item-name">${escapeHtml(branch)}</span>
          </div>
        `).join('');
      }

      branchDropdownList.innerHTML = html;

      // Create branch toggle
      const createToggle = branchDropdownList.querySelector('#branch-create-toggle');
      const createRow = branchDropdownList.querySelector('#branch-create-row');
      const createInput = branchDropdownList.querySelector('#branch-create-input');
      const createConfirm = branchDropdownList.querySelector('#branch-create-confirm');

      createToggle.onclick = (ev) => {
        ev.stopPropagation();
        const visible = createRow.style.display !== 'none';
        createRow.style.display = visible ? 'none' : 'flex';
        if (!visible) createInput.focus();
      };

      const doCreateBranch = async () => {
        const name = createInput.value.trim();
        if (!name) return;
        createConfirm.disabled = true;
        createInput.disabled = true;
        const result = await api.git.createBranch({ projectPath: project.path, branch: name });
        if (result.success) {
          filterBranchName.textContent = name;
          branchCache = { projectId: null, data: null };
          showGitToast({ success: true, title: t('git.branchCreated'), message: t('git.switchedToBranch', { name }), duration: 3000 });
          branchDropdown.classList.remove('active');
          filterBtnBranch.classList.remove('open');
          refreshDashboardAsync(currentFilterProjectId);
        } else {
          showGitToast({ success: false, title: t('git.branchCreateError'), message: result.error || t('git.unableToCreateBranch'), duration: 5000 });
          createConfirm.disabled = false;
          createInput.disabled = false;
        }
      };

      createConfirm.onclick = (ev) => { ev.stopPropagation(); doCreateBranch(); };
      createInput.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.stopPropagation(); doCreateBranch(); } };
      createInput.onclick = (ev) => ev.stopPropagation();

      // Action buttons (merge / delete)
      branchDropdownList.querySelectorAll('.branch-action-btn').forEach(btn => {
        btn.onclick = async (ev) => {
          ev.stopPropagation();
          const action = btn.dataset.action;
          const targetBranch = btn.dataset.branch;

          if (action === 'merge') {
            btn.disabled = true;
            const result = await api.git.merge({ projectPath: project.path, branch: targetBranch });
            if (result.success) {
              branchCache = { projectId: null, data: null };
              showGitToast({ success: true, title: t('git.mergeSuccessful'), message: t('git.mergedInto', { source: targetBranch, target: currentBranch }), duration: 3000 });
              branchDropdown.classList.remove('active');
              filterBtnBranch.classList.remove('open');
              refreshDashboardAsync(currentFilterProjectId);
            } else {
              showGitToast({ success: false, title: t('git.mergeError'), message: result.error || t('git.mergeFailed'), duration: 5000 });
              btn.disabled = false;
            }
          }

          if (action === 'delete') {
            // Confirmation
            const item = btn.closest('.branch-dropdown-item');
            const nameSpan = item.querySelector('.branch-dropdown-item-name');
            const actionsDiv = item.querySelector('.branch-dropdown-actions');
            actionsDiv.style.display = 'none';
            nameSpan.innerHTML = `${t('git.confirmDeleteBranch', { name: `<strong>${escapeHtml(targetBranch)}</strong>` })}`;
            item.classList.add('confirm-delete');

            const confirmRow = document.createElement('div');
            confirmRow.className = 'branch-delete-confirm-row';
            confirmRow.innerHTML = `
              <button class="branch-confirm-yes">${t('common.delete')}</button>
              <button class="branch-confirm-no">${t('common.cancel')}</button>
            `;
            item.appendChild(confirmRow);

            confirmRow.querySelector('.branch-confirm-yes').onclick = async (e2) => {
              e2.stopPropagation();
              const result = await api.git.deleteBranch({ projectPath: project.path, branch: targetBranch });
              if (result.success) {
                branchCache = { projectId: null, data: null };
                showGitToast({ success: true, title: t('git.branchDeleted'), message: t('git.branchDeletedMsg', { name: targetBranch }), duration: 3000 });
                // Re-render the dropdown
                item.remove();
                refreshDashboardAsync(currentFilterProjectId);
              } else {
                showGitToast({ success: false, title: t('git.branchDeleteError'), message: result.error || t('git.deletionFailed'), duration: 5000 });
                // Restore UI
                confirmRow.remove();
                item.classList.remove('confirm-delete');
                nameSpan.textContent = targetBranch;
                actionsDiv.style.display = '';
              }
            };

            confirmRow.querySelector('.branch-confirm-no').onclick = (e2) => {
              e2.stopPropagation();
              confirmRow.remove();
              item.classList.remove('confirm-delete');
              nameSpan.textContent = targetBranch;
              actionsDiv.style.display = '';
            };
          }
        };
      });

      // Add click handlers for branch checkout
      branchDropdownList.querySelectorAll('.branch-dropdown-item').forEach(item => {
        // Only the item name triggers checkout, not action buttons
        const nameEl = item.querySelector('.branch-dropdown-item-name');
        if (!nameEl) return;
        nameEl.onclick = async (ev) => {
          ev.stopPropagation();
          const branch = item.dataset.branch;
          if (branch === currentBranch) {
            branchDropdown.classList.remove('active');
            filterBtnBranch.classList.remove('open');
            return;
          }

          // Show loading
          nameEl.innerHTML = `<span class="loading-spinner"></span> ${escapeHtml(branch)}`;

          const result = await api.git.checkout({
            projectPath: project.path,
            branch
          });

          if (result.success) {
            filterBranchName.textContent = branch;
            branchCache = { projectId: null, data: null };
            showGitToast({
              success: true,
              title: t('git.branchChanged'),
              message: t('git.switchedToBranch', { name: branch }),
              duration: 3000
            });
            refreshDashboardAsync(currentFilterProjectId);
          } else {
            showGitToast({
              success: false,
              title: t('git.checkoutError'),
              message: result.error || t('git.unableToSwitchBranch'),
              duration: 5000
            });
          }

          branchDropdown.classList.remove('active');
          filterBtnBranch.classList.remove('open');
        };
      });
    } catch (e) {
      branchDropdownList.innerHTML = `<div class="branch-dropdown-loading">${t('git.loadingError')}</div>`;
    }
  }
};

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
  if (!branchDropdown.contains(e.target) && !filterBtnBranch.contains(e.target)) {
    branchDropdown.classList.remove('active');
    filterBtnBranch.classList.remove('open');
  }
});

// A sub-folder repository was picked (Git tab, Changes panel): the toolbar's
// branch name and dropdown follow it.
nestedRepos.onSelectionChange((projectId) => {
  if (projectId !== currentFilterProjectId) return;
  branchCache = { projectId: null, data: null };
  const gitPath = getEffectiveGitPath();
  if (!gitPath || filterGitActions.style.display === 'none') return;
  api.git.currentBranch({ projectPath: gitPath })
    .then(branch => { if (projectId === currentFilterProjectId && filterBranchName) filterBranchName.textContent = branch || 'main'; })
    .catch(() => {});
});

// Subscribe to project filter changes to show/hide git actions
projectsState.subscribe(() => {
  const selectedFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;

  if (selectedFilter !== null && projects[selectedFilter]) {
    const projectId = projects[selectedFilter].id;
    // showFilterGitActions handles the case where git status is not yet loaded
    // (it hides buttons when gitRepoStatus is missing). checkAllProjectsGitStatus
    // will re-call showFilterGitActions when the status becomes available.
    showFilterGitActions(projectId);
  } else {
    hideFilterGitActions();
  }
});

// ========== GIT CHANGES PANEL (extracted to GitChangesPanel module) ==========
GitChangesPanel.init({
  showToast,
  showGitToast,
  getCurrentFilterProjectId: () => currentFilterProjectId,
  getEffectiveGitPath,
  getProject,
  refreshDashboardAsync,
  closeBranchDropdown: () => { branchDropdown.classList.remove('active'); filterBtnBranch.classList.remove('open'); },
  closeActionsDropdown: () => { const d = document.getElementById('actions-dropdown'); const b = document.getElementById('filter-btn-actions'); if (d) d.classList.remove('active'); if (b) b.classList.remove('open'); },
  closePromptsDropdown: () => { const d = document.getElementById('prompts-dropdown'); const b = document.getElementById('filter-btn-prompts'); if (d) d.classList.remove('active'); if (b) b.classList.remove('open'); }
});


// ========== BUNDLED SKILLS INSTALLATION ==========
async function installBundledSkills() {
  const bundledSkillsPath = path.join(__dirname, 'resources', 'bundled-skills');
  const bundledSkills = ['create-skill', 'create-agents'];

  for (const skillName of bundledSkills) {
    const targetPath = path.join(skillsDir, skillName);
    const sourcePath = path.join(bundledSkillsPath, skillName, 'SKILL.md');

    // Only install if not already present
    if (!(await fileExists(targetPath)) && (await fileExists(sourcePath))) {
      try {
        await fsp.mkdir(targetPath, { recursive: true });
        await fsp.copyFile(sourcePath, path.join(targetPath, 'SKILL.md'));
        console.debug(`Installed bundled skill: ${skillName}`);
      } catch (e) {
        console.error(`Failed to install bundled skill ${skillName}:`, e);
      }
    }
  }
}

// Install bundled skills on startup
installBundledSkills();

// ========== HOOKS CONSENT MODAL (for existing users) ==========
function showHooksConsentModal() {
  if (getSetting('hooksConsentShown')) return;
  // If hooks already enabled (user opted in before consent feature), just mark as shown
  if (getSetting('hooksEnabled')) {
    setSetting('hooksConsentShown', true);
    return;
  }

  const content = `
    <div class="hooks-consent-content">
      <p>${t('hooks.consent.description')}</p>
      <div class="hooks-consent-columns">
        <div class="hooks-consent-col hooks-consent-captured">
          <h4>${t('hooks.consent.dataTitle')}</h4>
          <div>&#10003; ${t('hooks.consent.data1')}</div>
          <div>&#10003; ${t('hooks.consent.data2')}</div>
          <div>&#10003; ${t('hooks.consent.data3')}</div>
        </div>
        <div class="hooks-consent-col hooks-consent-not-captured">
          <h4>${t('hooks.consent.noDataTitle')}</h4>
          <div>&#10007; ${t('hooks.consent.noData1')}</div>
          <div>&#10007; ${t('hooks.consent.noData2')}</div>
          <div>&#10007; ${t('hooks.consent.noData3')}</div>
        </div>
      </div>
    </div>
  `;

  const modal = ModalComponent.createModal({
    id: 'hooks-consent-modal',
    title: t('hooks.consent.title'),
    content,
    size: 'medium',
    buttons: [
      {
        label: t('hooks.consent.decline'),
        action: 'decline',
        onClick: (m) => {
          setSetting('hooksConsentShown', true);
          setSetting('hooksEnabled', false);
          ModalComponent.closeModal(m);
        }
      },
      {
        label: t('hooks.consent.accept'),
        action: 'accept',
        primary: true,
        onClick: async (m) => {
          setSetting('hooksConsentShown', true);
          setSetting('hooksEnabled', true);
          // Update settings tab toggle if visible
          const domToggle = document.getElementById('hooks-enabled-toggle');
          if (domToggle) domToggle.checked = true;
          try { await api.hooks.install(); } catch (e) { console.error('Failed to install hooks:', e); }
          const { switchProvider } = require('./src/renderer/events');
          switchProvider('hooks');
          ModalComponent.closeModal(m);
        }
      }
    ],
    onClose: () => {
      setSetting('hooksConsentShown', true);
      setSetting('hooksEnabled', false);
    }
  });
  ModalComponent.showModal(modal);
}

// Show hooks consent after a short delay for existing users
setTimeout(showHooksConsentModal, 2000);

// ========== TELEMETRY NOTICE ==========
// Telemetry is opt-out (see `telemetryEnabled` in settings.state.js), so the
// first launch owes the user a notice rather than a question. It is deliberately
// not a modal: a modal that defaults to Accept is a pre-ticked consent box, and
// a dialog nobody reads is worse disclosure than a card that stays on screen
// with its own Disable button. `telemetryConsentShown` is what unlocks
// collection in TelemetryService, so it is written when the notice is actually
// displayed - never ahead of it.
//
// Turning telemetry off here is final. Nothing in the app re-enables it, and no
// reminder ever asks again: a withdrawal has to be as easy to keep as it was to
// make (GDPR art. 7(3)), which rules out a nag that flips the flag back.

function telemetryDataCardsHtml() {
  const item = (mark, key) =>
    `<div style="font-size: 12px; color: var(--text-secondary); padding: 2px 0;">${mark} ${t(key)}</div>`;
  return `
      <div style="display: flex; gap: 12px; margin-bottom: 12px;">
        <div style="flex:1; padding: 12px 14px; background: var(--bg-tertiary); border: 1px solid var(--border-color); border-radius: 10px;">
          <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; color: var(--accent);">
            ${t('telemetry.whatWeCollect')}
          </div>
          ${item('&#10003;', 'telemetry.collect1')}
          ${item('&#10003;', 'telemetry.collect2')}
          ${item('&#10003;', 'telemetry.collect3')}
          ${item('&#10003;', 'telemetry.collect4')}
        </div>
        <div style="flex:1; padding: 12px 14px; background: rgba(34,197,94,0.05); border: 1px solid rgba(34,197,94,0.2); border-radius: 10px;">
          <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; color: #22c55e;">
            ${t('telemetry.whatWeDoNotCollect')}
          </div>
          ${item('&#10007;', 'telemetry.notCollect1')}
          ${item('&#10007;', 'telemetry.notCollect2')}
          ${item('&#10007;', 'telemetry.notCollect3')}
          ${item('&#10007;', 'telemetry.notCollect4')}
        </div>
      </div>`;
}

function disableTelemetry() {
  setSetting('telemetryEnabled', false);
  const domToggle = document.getElementById('telemetry-enabled-toggle');
  if (domToggle) domToggle.checked = false;
  showToast({ type: 'success', message: t('telemetry.disabledConfirm') });
}

function showTelemetryDetailsModal() {
  const content = `
    <div style="padding: 4px 0;">
      <p style="margin-bottom: 16px; line-height: 1.6; color: var(--text-secondary); font-size: 13px;">
        ${t('telemetry.noticeDescription')}
      </p>
      ${telemetryDataCardsHtml()}
      <p style="font-size: 12px; color: var(--text-muted);">
        ${t('telemetry.consentChangeSettings')}
      </p>
    </div>
  `;

  const buttons = [
    { label: t('common.close'), action: 'close', onClick: (m) => ModalComponent.closeModal(m) }
  ];
  if (getSetting('telemetryEnabled') !== false) {
    buttons.unshift({
      label: t('telemetry.noticeDisable'),
      action: 'disable',
      onClick: (m) => {
        disableTelemetry();
        ModalComponent.closeModal(m);
      }
    });
  }

  const modal = ModalComponent.createModal({
    id: 'telemetry-details-modal',
    title: t('telemetry.noticeTitle'),
    content,
    size: 'medium',
    buttons
  });
  ModalComponent.showModal(modal);
}

function showTelemetryNotice() {
  if (getSetting('telemetryConsentShown')) return;

  // Already off (the setup wizard asked, and the answer was no): latch the flag
  // so nothing asks again, and say nothing - there is nothing to disclose.
  if (getSetting('telemetryEnabled') === false) {
    setSetting('telemetryConsentShown', true);
    return;
  }

  setSetting('telemetryConsentShown', true);

  ToastComponent.showToast({
    type: 'info',
    title: t('telemetry.noticeTitle'),
    message: t('telemetry.noticeToast'),
    duration: 0,
    dedupe: false,
    action: t('telemetry.noticeDisable'),
    onAction: disableTelemetry,
    secondaryAction: t('telemetry.noticeDetails'),
    onSecondaryAction: showTelemetryDetailsModal
  });
}

// Show the telemetry notice after the hooks consent prompt (stagger by 3s)
setTimeout(showTelemetryNotice, 3500);

// ========== SKILLS/AGENTS CREATION MODAL ==========
let createModalType = 'skill'; // 'skill' or 'agent'
let createModalGenerating = false; // tracks if generation is in progress

// Store original modal HTML for reset
const createModalOriginalBody = `
  <div class="create-modal-intro">
    <p data-i18n="ui.describeWhatToCreate">${t('ui.describeWhatToCreate')}</p>
  </div>
  <div class="create-modal-field">
    <label for="create-modal-description" data-i18n="ui.description">${t('ui.description')}</label>
    <textarea id="create-modal-description" rows="4"></textarea>
  </div>
  <div class="create-modal-field">
    <label data-i18n="ui.targetProject">${t('ui.targetProject')}</label>
    <select id="create-modal-project">
      <option value="">${t('ui.selectProject')}</option>
    </select>
    <p class="field-hint" data-i18n="ui.skillAgentHint">${t('ui.skillAgentHint')}</p>
  </div>
`;
const createModalOriginalFooter = `
  <button class="btn-secondary" id="create-modal-cancel">${t('common.cancel')}</button>
  <button class="btn-primary btn-create-with-claude" id="create-modal-submit">
    <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>
    <span>${t('ui.createWithClaude')}</span>
  </button>
`;

function resetCreateModal() {
  const modalBody = document.querySelector('#create-modal .modal-body');
  const modalFooter = document.querySelector('#create-modal .modal-footer');
  if (modalBody) modalBody.innerHTML = createModalOriginalBody;
  if (modalFooter) modalFooter.innerHTML = createModalOriginalFooter;

  // Re-bind form event listeners
  document.getElementById('create-modal-cancel')?.addEventListener('click', closeCreateModal);
  document.getElementById('create-modal-submit')?.addEventListener('click', submitCreateModal);
  document.getElementById('create-modal-description')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.ctrlKey) {
      e.preventDefault();
      submitCreateModal();
    }
  });
  createModalGenerating = false;
}

function openCreateModal(type) {
  createModalType = type;
  const modal = document.getElementById('create-modal');
  const title = document.getElementById('create-modal-title');

  // Reset modal to form mode if it was in progress mode
  resetCreateModal();

  title.textContent = type === 'skill' ? t('ui.newSkill') : t('ui.newAgent');
  const description = document.getElementById('create-modal-description');
  const projectSelect = document.getElementById('create-modal-project');

  description.value = '';
  description.placeholder = type === 'skill'
    ? 'Ex: A skill that generates unit tests for TypeScript code using Vitest...'
    : 'Ex: An agent that reviews code to find security and performance issues...';

  // Populate projects dropdown
  const projects = projectsState.get().projects;
  projectSelect.innerHTML = '<option value="">Select a project...</option>' +
    '<option value="global">Global (~/.claude)</option>' +
    projects.map((p, i) => `<option value="${i}">${escapeHtml(p.name)}</option>`).join('');

  // Pre-select current project if any
  const selectedFilter = projectsState.get().selectedProjectFilter;
  if (selectedFilter !== null) {
    projectSelect.value = selectedFilter;
  }

  modal.classList.add('active');
  description.focus();
}

function closeCreateModal() {
  const modal = document.getElementById('create-modal');
  modal.classList.remove('active');
  // Reset to form mode for next open (unless generation is still running)
  if (!createModalGenerating) {
    resetCreateModal();
  }
}

async function submitCreateModal() {
  const description = document.getElementById('create-modal-description').value.trim();
  const projectIndex = document.getElementById('create-modal-project').value;

  if (!description) {
    showToast({ type: 'warning', title: t('ui.createWithClaude'), message: t('ui.describeWhatToCreate') });
    return;
  }

  if (projectIndex === '') {
    showToast({ type: 'warning', title: t('ui.createWithClaude'), message: t('ui.selectProject') });
    return;
  }

  let cwd;
  if (projectIndex === 'global') {
    const { os } = window.electron_nodeModules;
    cwd = os.homedir();
  } else {
    const projects = projectsState.get().projects;
    const project = projects[parseInt(projectIndex)];
    if (!project) return;
    cwd = project.path;
  }

  const type = createModalType;
  createModalGenerating = true;

  // Switch modal to progress mode
  const modalBody = document.querySelector('#create-modal .modal-body');
  const modalFooter = document.querySelector('#create-modal .modal-footer');

  modalBody.innerHTML = `
    <div class="create-progress">
      <div class="create-progress-header">
        <div class="spinner"></div>
        <div class="create-progress-title">${type === 'skill' ? t('ui.generatingSkill') : t('ui.generatingAgent')}</div>
      </div>
      <div class="create-progress-log" id="create-progress-log"></div>
    </div>
  `;

  modalFooter.innerHTML = `
    <button class="btn-secondary" id="create-modal-cancel-gen">${t('common.cancel')}</button>
  `;

  let currentGenId = null;
  let unsubProgress = null;
  let unsubComplete = null;

  const cleanup = () => {
    if (unsubProgress) unsubProgress();
    if (unsubComplete) unsubComplete();
    unsubProgress = null;
    unsubComplete = null;
    createModalGenerating = false;
  };

  const handleResult = (result) => {
    cleanup();
    closeCreateModal();

    if (result.success) {
      const successMsg = type === 'skill' ? t('ui.skillCreatedSuccess') : t('ui.agentCreatedSuccess');
      showToast({ type: 'success', title: t('ui.createWithClaude'), message: successMsg });

      // Desktop notification only if app is not focused (respects user preference)
      showNotification('done',
        type === 'skill' ? t('ui.newSkill') : t('ui.newAgent'),
        successMsg
      );

      if (type === 'skill') {
        SkillsAgentsPanel.loadSkills();
      } else {
        SkillsAgentsPanel.loadAgents();
      }
    } else {
      const isCancelled = result.error === 'Cancelled';
      showToast({
        type: isCancelled ? 'warning' : 'error',
        title: t('ui.createWithClaude'),
        message: isCancelled ? t('ui.generationCancelled') : `${t('ui.generationFailed')}: ${result.error}`,
        duration: 8000
      });
    }
  };

  // Listen for progress events
  unsubProgress = api.chat.onGenerationProgress(({ genId, message }) => {
    if (!message || (currentGenId && genId !== currentGenId)) return;
    const logEl = document.getElementById('create-progress-log');
    if (!logEl) return;

    const entry = document.createElement('div');
    entry.className = 'create-progress-entry';

    if (message.step === 'tool') {
      entry.innerHTML = `<span class="create-progress-icon tool">&bull;</span> <span>${escapeHtml(message.text)}</span>`;
    } else if (message.step === 'thinking') {
      entry.innerHTML = `<span class="create-progress-icon think">&bull;</span> <span>${escapeHtml(message.text)}</span>`;
    } else {
      entry.innerHTML = `<span class="create-progress-icon">&bull;</span> <span>${escapeHtml(message.text)}</span>`;
    }

    logEl.appendChild(entry);
    logEl.scrollTop = logEl.scrollHeight;
  });

  // Listen for completion event
  unsubComplete = api.chat.onGenerationComplete(({ genId, result }) => {
    if (currentGenId && genId !== currentGenId) return;
    handleResult(result);
  });

  // Cancel button
  document.getElementById('create-modal-cancel-gen').onclick = () => {
    if (currentGenId) {
      api.chat.cancelGeneration({ genId: currentGenId });
    }
    cleanup();
    closeCreateModal();
    showToast({ type: 'warning', title: t('ui.createWithClaude'), message: t('ui.generationCancelled') });
  };

  try {
    // Fire-and-forget: get genId immediately
    const response = await api.chat.generateSkillAgent({
      type,
      description,
      cwd,
      model: settingsState.get().chatModel || 'sonnet'
    });

    if (response.error) {
      // Immediate error (not async)
      handleResult({ success: false, error: response.error });
      return;
    }

    currentGenId = response.genId;
  } catch (err) {
    cleanup();
    closeCreateModal();
    showToast({
      type: 'error',
      title: t('ui.createWithClaude'),
      message: `${t('ui.generationFailed')}: ${err.message}`,
      duration: 8000
    });
  }
}

// Create modal event listeners
document.getElementById('btn-new-skill')?.addEventListener('click', () => openCreateModal('skill'));
document.getElementById('btn-new-agent')?.addEventListener('click', () => openCreateModal('agent'));
document.getElementById('create-modal-close')?.addEventListener('click', closeCreateModal);
document.getElementById('create-modal-cancel')?.addEventListener('click', closeCreateModal);
document.getElementById('create-modal-submit')?.addEventListener('click', submitCreateModal);
document.getElementById('create-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'create-modal') closeCreateModal();
});

// Allow Enter in textarea to not submit, but Ctrl+Enter to submit
document.getElementById('create-modal-description')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.ctrlKey) {
    e.preventDefault();
    submitCreateModal();
  }
});

// ========== IPC LISTENERS ==========
api.quickPicker.onOpenProject((project) => {
  const projects = projectsState.get().projects;
  const existingProject = projects.find(p => p.path === project.path);
  if (existingProject) {
    const projectIndex = getProjectIndex(existingProject.id);
    setSelectedProjectFilter(projectIndex);
    ProjectList.render();
    createTerminalForProject(existingProject);
  }
});

// Quick picker command: navigate to a tab or trigger an action
api.quickPicker.onNavigateTab(({ tabId, action }) => {
  if (action === 'new-project') {
    document.getElementById('btn-new-project')?.click();
  } else if (tabId) {
    document.querySelector(`.nav-tab[data-tab="${tabId}"]`)?.click();
  }
});

// Quick picker workflow: run a workflow straight from the palette.
// Main sends this right after `navigate-to-tab`, so the Workflows panel is
// already loading and its live run listeners will render the progress.
api.workflow.onQuickPickTrigger(async ({ workflowId } = {}) => {
  if (!workflowId) return;
  try {
    // Pass the currently opened project path so the runner has a valid cwd
    const { projects, openedProjectId } = projectsState.get();
    const openedProject = (projects || []).find(p => p.id === openedProjectId);
    const res = await api.workflow.trigger(workflowId, { projectPath: openedProject?.path || '' });
    if (res && res.success === false) {
      showToast({
        type: 'error',
        title: t('workflow.contextMenu.runNow'),
        message: res.error || t('workflow.toast.runFailed')
      });
    }
  } catch (e) {
    console.error('[QuickPicker] Error triggering workflow:', e);
  }
});

// Setup wizard re-run from the settings panel: apply the new settings live
api.setupWizard.onSettingsChanged((settings) => {
  if (!settings || typeof settings !== 'object') return;

  const previousLanguage = getCurrentLanguage();
  settingsState.set(settings);
  saveSettingsImmediate();

  if (settings.accentColor) {
    applyAccentColor(settings.accentColor);
    api.tray.updateAccentColor(settings.accentColor);
  }

  document.getElementById('btn-notifications')?.classList.toggle('active', isNotificationsEnabled());

  // main.js only applies launchAtStartup on the first-run wizard path
  if (typeof settings.launchAtStartup === 'boolean') {
    api.app.setLaunchAtStartup(settings.launchAtStartup)
      .catch(e => console.error('Error setting launch at startup:', e));
  }

  // Re-render the settings panel so it reflects the wizard values
  if (document.querySelector('.nav-tab[data-tab="settings"]')?.classList.contains('active')) {
    SettingsPanel.renderSettingsTab('general');
  }

  // Language is applied at load time everywhere, so a reload is required
  if (settings.language && settings.language !== previousLanguage) {
    setLanguage(settings.language);
    location.reload();
  }
});

// Remote Control: ouvrir un tab chat depuis mobile
api.remote.onOpenChatTab(({ cwd, prompt, images, model, effort, resumeSessionId }) => {
  const projects = projectsState.get().projects;
  const project = projects.find(p => cwd && cwd.replace(/\\/g, '/').startsWith(p.path.replace(/\\/g, '/')));
  if (!project) return;
  const projectIndex = getProjectIndex(project.id);
  setSelectedProjectFilter(projectIndex);
  ProjectList.render();
  TerminalManager.createTerminal(project, {
    mode: 'chat',
    skipPermissions: settingsState.get().skipPermissions,
    cwd,
    initialPrompt: prompt || null,
    initialImages: Array.isArray(images) && images.length ? images : null,
    initialModel: model || null,
    initialEffort: effort || null,
    resumeSessionId: resumeSessionId || null,
    onSessionStart: (sessionId) => {
      api.remote.notifySessionCreated({ sessionId, projectId: project.id, tabName: project.name });
    },
  });
});

// Remote Control: push live time tracking data
(function _startRemoteTimePush() {
  function pushTime() {
    try {
      const { today } = getGlobalTimes();
      api.remote.pushTimeData({ todayMs: today });
    } catch (e) { console.error('[Remote] pushTime error:', e); }
  }
  // Push immédiat quand le serveur le demande (nouveau client connecté)
  api.remote.onRequestTimePush(pushTime);
  // Push périodique toutes les 30s pour les clients déjà connectés
  setInterval(pushTime, 30000);
})();

// Ctrl+Shift+T and the tray's "New Terminal" open a plain shell, not a Claude
// session: Ctrl+T is already the in-app way to start Claude.
api.tray.onOpenTerminal(() => {
  const selectedFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;
  if (selectedFilter !== null && projects[selectedFilter]) {
    createBasicTerminalForProject(projects[selectedFilter]);
  } else if (projects.length > 0) {
    // No project selected, use the first one
    createBasicTerminalForProject(projects[0]);
  }
});

api.tray.onOpenNewWorktree(() => {
  const selectedFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;
  const project = selectedFilter !== null ? projects[selectedFilter] : projects[0];
  if (project) openNewWorktreeModal(project);
});

function openCommandPalette() {
  // Whoever opens the palette knows it exists: this retires the suggestion
  // that points at it (discovery/rules/commandPalette.rule.js).
  Discovery.markUsed('command-palette');
  const { projects, selectedProjectFilter } = projectsState.get();
  const currentProject = selectedProjectFilter !== null ? projects[selectedProjectFilter] : null;
  openQuickPicker(document.body, {
    currentProject,
    onSelectProject: (project) => {
      const projectIndex = getProjectIndex(project.id);
      setSelectedProjectFilter(projectIndex);
      ProjectList.render();
      TerminalManager.filterByProject(projectIndex);
      createTerminalForProject(project);
    },
  });
}

api.tray.onOpenQuickPicker(openCommandPalette);
document.addEventListener('ct-open-palette', openCommandPalette);

// Voice dictation. The push-to-talk key is a global shortcut (unbound until
// the user picks one) that main forwards without raising the window, so it
// works over a fullscreen game; the take goes to the active tab. The pill is
// mounted up front because it is the only feedback a terminal tab gets.
require('./src/renderer/ui/components/voiceHud').mountVoiceHud();
api.voice.onPushToTalk(() => {
  require('./src/renderer/services/voice/VoiceDictation').getVoiceDictation().toggle();
});

// The titlebar pill: the palette's only permanent affordance outside the
// focus layout, which has its own in the focus bar. Mac types the chord with
// Cmd, so the kbd text is written here rather than in index.html.
const titlebarSearch = document.getElementById('titlebar-search');
if (titlebarSearch) {
  titlebarSearch.addEventListener('click', openCommandPalette);
  if (document.body.classList.contains('platform-darwin')) {
    const kbd = document.getElementById('titlebar-search-kbd');
    if (kbd) kbd.textContent = '⌘ K';
  }
}

// In-app command palette: Cmd+K on macOS, Ctrl+K elsewhere. On Windows and
// Linux Ctrl+K belongs to the shell inside a terminal (kill to end of line),
// so it is left to xterm there; Cmd never reaches a terminal program.
window.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'k' || e.shiftKey || e.altKey) return;
  const mac = document.body.classList.contains('platform-darwin');
  if (mac ? !(e.metaKey && !e.ctrlKey) : !(e.ctrlKey && !e.metaKey)) return;
  if (!mac && e.target?.closest?.('.xterm')) return;
  e.preventDefault();
  e.stopPropagation();
  openCommandPalette();
}, true);

api.tray.onShowSessions(() => {
  const selectedFilter = projectsState.get().selectedProjectFilter;
  const projects = projectsState.get().projects;

  // If a project is selected, show sessions modal
  if (selectedFilter !== null && projects[selectedFilter]) {
    showSessionsModal(projects[selectedFilter]);
  } else if (projects.length > 0) {
    // No project selected, select the first one and show its sessions
    setSelectedProjectFilter(0);
    ProjectList.render();
    showSessionsModal(projects[0]);
  }
});

// ========== INIT ==========
setupContextMenuHandlers();

// ========== UPDATE SYSTEM (GitHub Desktop style) ==========
const updateBanner = document.getElementById('update-banner');
const updateMessage = document.getElementById('update-message');
const updateProgressContainer = document.getElementById('update-progress-container');
const updateProgressBar = document.getElementById('update-progress-bar');
const updateProgressText = document.getElementById('update-progress-text');
const updateBtn = document.getElementById('update-btn');
const updateDismiss = document.getElementById('update-dismiss');
const updateChangelogToggle = document.getElementById('update-changelog-toggle');

let updateState = {
  available: false,
  downloaded: false,
  version: null,
  downloadedVersion: null,  // Track actual downloaded version
  dismissed: false,
  dismissedVersion: null,   // Track which version was dismissed
  changelog: null
};

function showUpdateBanner() {
  if (updateState.dismissed) return;
  updateBanner.style.display = 'block';
  // Adjust main container height
  document.querySelector('.main-container').style.height = 'calc(100vh - 36px - 44px)';
}

function hideUpdateBanner() {
  updateBanner.style.display = 'none';
  document.querySelector('.main-container').style.height = 'calc(100vh - 36px)';
}

function updateProgress(percent) {
  const p = Math.round(percent);
  updateProgressBar.style.setProperty('--progress', `${p}%`);
  updateProgressText.textContent = `${p}%`;
}

// Handle update status from main process
api.updates.onStatus((data) => {
  switch (data.status) {
    case 'available':
      // If a new version is detected (different from what we knew about)
      // Reset dismiss state so user sees the new version
      if (updateState.version && data.version !== updateState.version) {
        // New version detected, reset dismiss if it was for the old version
        if (updateState.dismissedVersion !== data.version) {
          updateState.dismissed = false;
        }
        // Reset downloaded state since we're downloading a new version
        updateState.downloaded = false;
        updateState.downloadedVersion = null;
      }

      updateState.available = true;
      updateState.version = data.version;
      updateState.changelog = null;
      updateMessage.textContent = t('updates.newVersionAvailable', { version: data.version });
      updateProgressContainer.style.display = 'flex';
      updateBtn.style.display = 'none';
      updateChangelogToggle.style.display = 'none';
      updateBanner.classList.remove('downloaded');
      showUpdateBanner();
      break;

    case 'downloading':
      updateProgress(data.progress || 0);
      break;

    case 'downloaded':
      updateState.downloaded = true;
      updateState.downloadedVersion = data.version;  // Track actual downloaded version
      updateState.version = data.version;  // Update to actual version
      updateState.changelog = data.changelog || null;
      updateMessage.textContent = t('updates.readyToInstall', { version: data.version });
      updateProgressContainer.style.display = 'none';
      updateBtn.style.display = 'block';
      updateBtn.disabled = false;  // Re-enable button
      updateBtn.textContent = t('updates.restartToUpdate');  // Reset button text
      updateBanner.classList.add('downloaded');
      // Show changelog toggle if we have release notes
      updateChangelogToggle.style.display = updateState.changelog ? 'inline-flex' : 'none';
      showUpdateBanner();
      break;

    case 'not-available':
      // No new version, hide banner if showing
      if (updateState.available && !updateState.downloaded) {
        hideUpdateBanner();
        updateState.available = false;
        updateState.version = null;
      }
      break;

    case 'error':
      console.error('Update error:', data.error);
      // Only hide if we were downloading, not if already downloaded
      if (!updateState.downloaded) {
        hideUpdateBanner();
      }
      break;
  }
});

function installDownloadedUpdate() {
  // Disable button and show installing state
  updateBtn.disabled = true;
  updateBtn.textContent = t('updates.installing');
  api.app.installUpdate();
}

// Restart and install button
updateBtn.addEventListener('click', installDownloadedUpdate);

// The notes open in the What's new modal rather than under the banner: they
// are written for GitHub (badges, a two-column table), and a strip spanning
// the whole window, capped at 200 px, could not hold them.
updateChangelogToggle.addEventListener('click', () => {
  if (!updateState.changelog) return;
  WhatsNew.showReleaseNotes({
    version: updateState.version,
    notes: updateState.changelog,
    showModal,
    closeModal,
    onInstall: installDownloadedUpdate,
  });
});

// Dismiss button
updateDismiss.addEventListener('click', () => {
  updateState.dismissed = true;
  updateState.dismissedVersion = updateState.version;  // Track which version was dismissed
  hideUpdateBanner();
});

// Display current version
api.app.getVersion().then(version => {
  const versionEl = document.getElementById('app-version');
  if (versionEl) {
    versionEl.textContent = `v${version}`;
  }
}).catch(() => {});

// ========== USAGE MONITOR ==========
// Which limit buckets exist is the API's call (see UsageService.readBuckets), so
// the bars are built from whatever it returns rather than declared in the HTML.
// The two plan-wide windows are the only ones assumed to always be there, and
// only as the placeholder shown before the first response lands.
const PLACEHOLDER_USAGE_BUCKETS = [
  { id: 'session', type: 'session', label: null, labelKey: 'ui.session', utilization: null, resetsAt: null },
  { id: 'weekly',  type: 'weekly',  label: null, labelKey: 'ui.weekly',  utilization: null, resetsAt: null }
];

// Building a bar, painting a percentage and spelling a countdown do not need
// the chip's own state, so they live apart and are tested there.
const {
  createUsageBucketEl,
  updateUsageBar,
  updateResetEl,
} = require('./src/renderer/ui/components/usageChip');

/** bucket id -> its rendered nodes */
const usageBucketEls = new Map();
/** bucket id -> reset Date, for the once-a-minute countdown */
const usageResetTargets = new Map();
let usageResetInterval = null;

const usageElements = {
  container: document.getElementById('titlebar-usage'),
  extra: {
    item: document.getElementById('usage-item-extra'),
    bar: document.getElementById('usage-bar-extra'),
    percent: document.getElementById('usage-percent-extra')
  }
};

// ── Which account the titlebar is reporting on ──
//
// Figures belong to an account, and projects pick their own. So the bars follow
// the active project tab: showing the default account's numbers while the tab
// in front runs on another one would be a confident lie. `null` is the
// machine-wide login, which unbound projects run as.
let usageAccountId = null;

/**
 * Screens where a project is the subject, so the usage chip may re-bind it.
 * Everywhere else the chip reports which account the figures belong to and
 * nothing more.
 */
const USAGE_PROJECT_SCREENS = new Set(['claude', 'git', 'tasks', 'session-replay']);

/**
 * The project the screen is actually showing, or null when there is none.
 *
 * Read from the active project tab rather than `selectedProjectFilter`: that
 * index keeps pointing at the last project opened even on the dashboard or in
 * settings, where no project is in context. Trusting it let the account picker
 * silently re-bind that project from a screen that never mentioned it.
 *
 * @returns {Object|null}
 */
function currentUsageProject() {
  try {
    // From state, not from the active tab in the DOM: this runs from a
    // projectsState subscription, which fires before ProjectBar has re-rendered.
    // Reading the tab there returned the *previous* project, so with two
    // projects on two accounts the chip showed each other's account.
    const { projectsState } = require('./src/renderer/state');
    const state = projectsState.get();
    return state.projects[state.selectedProjectFilter] || null;
  } catch (_) {
    return null;
  }
}

/**
 * Whether the screen on show is one whose subject is a project.
 *
 * The project bar is shared by every screen, so `selectedProjectFilter` keeps
 * pointing at the last project opened even on the dashboard or in a workspace.
 * Re-binding from there hit a project the screen never mentioned — hence a
 * separate check, consulted when the chip is clicked rather than when the
 * label is drawn.
 *
 * @returns {boolean}
 */
function canRebindFromUsageChip() {
  const screen = document.querySelector('.nav-tab[data-tab].active')?.dataset.tab;
  return USAGE_PROJECT_SCREENS.has(screen);
}

/**
 * Which account the figures should be fetched for.
 *
 * `null` means the machine-wide store, which is what an unbound project's CLI
 * reads — so the fetch follows the binding, not the label. The label still
 * names the account that owns that store (see the resolver in accounts.state),
 * because "whose numbers are these" always has an answer.
 *
 * @returns {string|null}
 */
function currentUsageAccountId() {
  try {
    const { getProjectAccount } = require('./src/renderer/state');
    const project = currentUsageProject();
    if (!project) return null;
    return getProjectAccount(project.id) || null;
  } catch (_) {
    return null;
  }
}

/**
 * Name the account next to the bars, in its own colour, so the numbers are
 * always attributable — bound or not. A project running on the default is
 * marked as such rather than left blank: the tab is tinted either way, and a
 * silent titlebar next to a coloured tab is the inconsistency, not the
 * information.
 */
function renderUsageAccountLabel() {
  const { container } = usageElements;
  if (!container) return;

  let el = usageElements.account;
  if (!el) {
    el = document.createElement('button');
    el.className = 'usage-account';
    el.type = 'button';
    // The pill lives in an inner span while the button stretches to the strip
    // height. Centring the pill against a stretched box is exact; relying on
    // align-self against a container whose height comes from its own children
    // is what left it looking high.
    el.innerHTML = '<span class="usage-account-pill"></span>';
    // Clicking the bars refreshes; clicking the account opens its picker.
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const project = currentUsageProject();
      // Checked at click time: the screen can change without any state
      // notification, so a value captured at render would go stale.
      if (!project || !canRebindFromUsageChip()) return;
      const rect = el.getBoundingClientRect();
      try {
        const { showProjectAccountMenu } = require('./src/renderer/ui/components/AccountMenu');
        showProjectAccountMenu({ projectId: project.id, x: rect.left, y: rect.bottom + 4 });
      } catch (_) {
        // Menu unavailable; the tab's context menu still offers the same choice.
      }
    });
    container.insertBefore(el, container.firstChild);
    usageElements.account = el;
  }

  try {
    const { getUsageAccountForProject } = require('./src/renderer/state');
    const { sanitizeColor } = require('./src/renderer/utils');
    const project = currentUsageProject();
    const { account, isDefault } = getUsageAccountForProject(project?.id || null);
    if (!account) { el.style.display = 'none'; return; }

    el.style.display = '';
    const pill = el.querySelector('.usage-account-pill') || el;
    pill.textContent = account.name;
    el.classList.toggle('usage-account--default', isDefault);
    el.disabled = !project || !canRebindFromUsageChip();
    el.title = isDefault
      ? t('accounts.usageDefaultTitle', { name: account.name })
      : t('accounts.usageBoundTitle', { name: account.name });
    // A remote (SSH) project runs as its host's own claude login: the chip
    // still names the account, but offers no picker, and says why.
    const bindingCap = project ? remoteCan(project, 'accountBinding') : { ok: true };
    if (!bindingCap.ok) {
      el.disabled = true;
      el.title = t(bindingCap.reasonKey);
    }
    const color = sanitizeColor(account.color);
    el.style.setProperty('--account-color', color || 'var(--text-secondary)');
  } catch (_) {
    el.style.display = 'none';
  }
}

/**
 * Build the nodes for one usage bucket.
 *
 * A scoped bucket's name is whatever the API called the model, so it is set as
 * text and never as markup. Plan-wide buckets keep their data-i18n attribute so
 * a language switch still retranslates them in place.
 *
 * @param {Object} bucket
 * @returns {{item: Element, label: Element, bar: Element, percent: Element, reset: Element}}
 */
/**
 * Reconcile the rendered bars against a bucket list, keyed by bucket id, so a
 * limit the API stops sending takes its bar with it instead of freezing on its
 * last value.
 *
 * @param {Array<Object>} buckets
 */
function renderUsageBuckets(buckets) {
  const { container, extra } = usageElements;
  if (!container) return;

  const seen = new Set();

  for (const bucket of buckets) {
    seen.add(bucket.id);
    let els = usageBucketEls.get(bucket.id);
    if (!els) {
      els = createUsageBucketEl(bucket);
      usageBucketEls.set(bucket.id, els);
    }
    // Re-inserting an existing node moves it, so walking the list in order also
    // reorders the bars when the API sends its limits in a different order.
    // Always before the extra-usage item, which is not a plan limit.
    container.insertBefore(els.item, extra.item || null);

    els.label.textContent = bucket.labelKey ? t(bucket.labelKey) : bucket.label;
    updateUsageBar(els, bucket.utilization);

    const resetsAt = bucket.resetsAt ? new Date(bucket.resetsAt) : null;
    if (resetsAt && !isNaN(resetsAt.getTime())) {
      usageResetTargets.set(bucket.id, resetsAt);
    } else {
      usageResetTargets.delete(bucket.id);
    }
  }

  for (const [id, els] of usageBucketEls) {
    if (seen.has(id)) continue;
    els.item.remove();
    usageBucketEls.delete(id);
    usageResetTargets.delete(id);
  }
}

/**
 * Update a single usage bar
 */
/**
 * Update extra usage display (paid tokens beyond plan)
 * extraUsage from API: { cost_usd: number } or null
 */
function updateExtraUsage(extraUsage) {
  const { item, bar, percent } = usageElements.extra;
  if (!item || !bar || !percent) return;

  // extraUsage can be an object { cost_usd } or a number or null
  let costUsd = null;
  if (extraUsage !== null && extraUsage !== undefined) {
    if (typeof extraUsage === 'object' && extraUsage.cost_usd != null) {
      costUsd = extraUsage.cost_usd;
    } else if (typeof extraUsage === 'number') {
      costUsd = extraUsage;
    }
  }

  if (costUsd === null || costUsd <= 0) {
    item.style.display = 'none';
    return;
  }

  item.style.display = '';
  percent.textContent = costUsd < 0.01 ? '<$0.01' : `$${costUsd.toFixed(2)}`;

  // Bar shows relative cost: full at $5, as a visual indicator
  const MAX_COST = 5;
  const pct = Math.min((costUsd / MAX_COST) * 100, 100);
  bar.style.width = `${pct}%`;
  bar.classList.remove('warning', 'danger');
  if (costUsd >= 2) bar.classList.add('danger');
  else if (costUsd >= 0.5) bar.classList.add('warning');
}

/**
 * Update usage display with new data
 */
function updateUsageDisplay(usageData) {
  if (!usageElements.container) return;

  usageElements.container.classList.remove('loading');

  const buckets = usageData?.data?.buckets;
  if (!Array.isArray(buckets)) {
    // No usable payload: keep the plan-wide bars on screen, blanked, rather
    // than collapsing the titlebar to nothing.
    renderUsageBuckets(PLACEHOLDER_USAGE_BUCKETS);
    if (usageElements.extra.item) usageElements.extra.item.style.display = 'none';
    return;
  }

  renderUsageBuckets(buckets);
  Discovery.report('usage:updated', { buckets });

  // Extra usage (paid tokens beyond plan) — show only when non-zero
  updateExtraUsage(usageData.data.extraUsage);

  startResetCountdown();
}

function startResetCountdown() {
  updateAllResets();
  if (!usageResetInterval) {
    usageResetInterval = setInterval(updateAllResets, 60000);
  }
}

function updateAllResets() {
  for (const [id, els] of usageBucketEls) {
    updateResetEl(els.reset, usageResetTargets.get(id) || null);
  }
}

/**
 * Why the figures are not current, and what the user can do about it.
 *
 * A credential store that gave back no usable token parks the account on an
 * escalating backoff rather than being retried every minute, which is right,
 * but it used to leave the chip silently frozen. Naming the retry time makes
 * the difference between "waiting" and "broken" visible, and the click that
 * skips the wait is the chip itself.
 *
 * @param {{ error?: string, retryAt?: string|null, gaveUp?: boolean }} info
 * @returns {string}
 */
function _usageStaleTitle(info) {
  const error = (info && info.error) || '';
  // Given up is not the same as waiting: there is no next attempt to name, and
  // the chip would otherwise read as "still trying" while nothing is.
  if (info && info.gaveUp) return t('usage.staleGaveUp', { error });
  const retryAt = info && info.retryAt ? new Date(info.retryAt) : null;
  if (retryAt && !Number.isNaN(retryAt.getTime())) {
    return t('usage.staleRetry', {
      error,
      time: retryAt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
    });
  }
  return t('usage.stale', { error });
}

/**
 * Fetch and update usage.
 *
 * `force` re-reads the account's credential store instead of trusting the
 * cached OAuth token, so an explicit refresh can notice an account swapped
 * outside the app — a `claude /login` run straight in a terminal — instead of
 * showing the outgoing account's numbers until the token cache expires on its
 * own, up to 6h later. It costs a Keychain prompt on macOS, so only the chip
 * click sets it; everything automatic stays on the cached token.
 *
 * @param {boolean} [force]
 */
async function refreshUsageDisplay(force = false) {
  if (!usageElements.container) return;

  usageElements.container.classList.add('loading');

  try {
    const requested = usageAccountId;
    const result = await api.usage.refresh(requested, force);
    // Tabs can be switched mid-flight; a late answer for the account we left
    // must not repaint the bars.
    if (requested !== usageAccountId) return;
    // A failed fetch that still has cached data is rendered rather than blanked
    // (stale numbers beat empty bars), but the container is flagged so the UI
    // can say so instead of passing them off as current.
    if (result.success || (result.stale && result.data)) {
      updateUsageDisplay({
        data: result.data,
        lastFetch: result.lastFetch || new Date().toISOString()
      });
      usageElements.container.classList.toggle('stale', !!result.stale);
      usageElements.container.title = result.stale ? _usageStaleTitle(result) : '';
    } else {
      usageElements.container.classList.remove('loading', 'stale');
      renderUsageBuckets(PLACEHOLDER_USAGE_BUCKETS);
    }
  } catch (error) {
    usageElements.container.classList.remove('loading');
    renderUsageBuckets(PLACEHOLDER_USAGE_BUCKETS);
    console.error('Usage refresh error:', error);
  }
}

// Initialize usage monitor
if (usageElements.container) {
  // Bars the API has not described yet, so the titlebar is not empty on boot.
  renderUsageBuckets(PLACEHOLDER_USAGE_BUCKETS);

  // Click to refresh — forced, so it also recovers from an account swapped
  // outside the app instead of replaying the cached token.
  //
  // This is the one place that pays for a store re-read: on macOS that is a
  // Keychain prompt. It is confined to this gesture because a click is the
  // user explicitly asking for current numbers, the window is focused so the
  // prompt appears in front of them rather than behind, and without it there
  // is no way back from a swapped account short of restarting the app.
  usageElements.container.addEventListener('click', () => {
    refreshUsageDisplay(true);
  });

  // Start periodic monitoring (every 60 seconds)
  api.usage.startMonitor(60000).catch(console.error);

  // Listen for push updates from main process (no polling needed)
  if (api.usage.onDataUpdated) {
    api.usage.onDataUpdated((usagePayload) => {
      if (!usagePayload || !usagePayload.data) return;
      // A background refresh for another account must not land in the bars.
      if ((usagePayload.accountId || null) !== usageAccountId) return;
      updateUsageDisplay(usagePayload);
    });
  }

  // Fallback poll every 30s (in case push event is missed)
  setInterval(async () => {
    try {
      const requested = usageAccountId;
      const data = await api.usage.getData(requested);
      if (data && data.data && requested === usageAccountId) {
        updateUsageDisplay(data);
        // Figures the main process can no longer vouch for — a failed fetch, or
        // a refresh that quietly stopped happening — are badged here as well.
        // This poll reads the cache, so without it the bars could sit frozen
        // and confident: the stale class was only ever set on the click path.
        usageElements.container.classList.toggle('stale', !!data.stale);
        usageElements.container.title = data.stale
          ? _usageStaleTitle(data)
          : '';
      }
    } catch (e) {
      // Ignore errors during polling
    }
  }, 30000);

  // Follow the active project tab: its account owns the numbers on screen.
  // Bindings and colours can change under us too, hence both subscriptions.
  const syncUsageAccount = () => {
    const next = currentUsageAccountId();
    // The label tracks more than the fetched account — a project can move
    // between two accounts that both resolve to the machine store — so it is
    // redrawn on every notification, not only when the fetch target changes.
    renderUsageAccountLabel();
    if (next === usageAccountId) return;
    usageAccountId = next;
    // Blank the bars rather than leave the previous account's figures up while
    // the new ones are in flight.
    renderUsageBuckets(PLACEHOLDER_USAGE_BUCKETS);
    api.usage.setFocus(next).catch(() => {});
    // Deliberately NOT forced. This runs on every project tab switch, and on
    // macOS every credential store — the machine-wide one and each account's
    // namespaced entry alike — is a Keychain read, so forcing here would raise
    // a password prompt each time the front tab moved between two accounts.
    // An account fetched for the first time reads its store anyway, so the
    // only case this misses is one whose numbers were already cached before
    // its store was swapped outside the app — which the chip click recovers.
    refreshUsageDisplay();
  };

  try {
    const { projectsState, accountsState } = require('./src/renderer/state');
    projectsState.subscribe(syncUsageAccount);
    accountsState.subscribe(syncUsageAccount);
  } catch (_) {
    // State not ready yet; the initial fetch below still runs.
  }

  // Switching screens changes whether the chip may re-bind, and that emits no
  // state notification — so listen for it directly, after the class has moved.
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.nav-tab[data-tab]')) return;
    requestAnimationFrame(syncUsageAccount);
  }, true);

  // Initial fetch (after 2s to let main process start)
  setTimeout(() => {
    syncUsageAccount();
    refreshUsageDisplay();
  }, 2000);
}

// ========== TIME TRACKING DISPLAY ==========
const { formatDuration: formatTimeDisplay } = require('./src/renderer/utils/format');
const timeElements = {
  container: document.getElementById('titlebar-time'),
  today: document.getElementById('time-today'),
  week: document.getElementById('time-week'),
  month: document.getElementById('time-month')
};

const titlebarFormatOpts = { compact: true, alwaysShowMinutes: false };

/**
 * Update time tracking display in titlebar
 */
function updateTimeDisplay() {
  if (!timeElements.container) return;

  try {
    const { getGlobalTimes } = require('./src/renderer');
    const times = getGlobalTimes();

    timeElements.today.textContent = formatTimeDisplay(times.today, titlebarFormatOpts);
    timeElements.week.textContent = formatTimeDisplay(times.week, titlebarFormatOpts);
    timeElements.month.textContent = formatTimeDisplay(times.month, titlebarFormatOpts);
  } catch (e) {
    console.error('[TimeTracking] Error updating display:', e);
  }
}

// Initialize time tracking display
if (timeElements.container) {
  // Update every 10 seconds for more responsive display
  setInterval(updateTimeDisplay, 10000);

  // Initial update after state is initialized
  setTimeout(updateTimeDisplay, 1000);
}

// ========== CLEANUP ON QUIT ==========
// Listen for app quit to save active time tracking sessions and cleanup services
api.lifecycle.onWillQuit(() => {
  const { saveAndShutdown } = require('./src/renderer');
  saveAndShutdown();
  // Tab state is saved 2 s after it changes, which never happens once the app
  // quits: a tab opened, renamed or pinned just before was lost.
  require('./src/renderer/services/TerminalSessionService').saveTerminalSessionsSync();
  // A session still blocked on the user has waited until now.
  require('./src/renderer/services/dashboard/waitLog').flushAtQuit();
  DashboardService.cleanup();
});

// Backup cleanup on window unload (in case onWillQuit doesn't fire)
window.addEventListener('beforeunload', () => {
  const { saveAndShutdown } = require('./src/renderer');
  saveAndShutdown();
  DashboardService.cleanup();
});


// ========== PROJECTS PANEL RESIZER (sidebar navigation) ==========
// The host is the same node the tab-bar mode uses as a popover; docked, it is
// the column, so width and collapse apply to it rather than to the inner panel.
(function initProjectsPanelResizer() {
  const resizer = document.getElementById('projects-panel-resizer');
  const panel = document.getElementById('projects-popover');
  const btnToggle = document.getElementById('btn-toggle-projects');
  if (!resizer || !panel) return;

  function updateToggleVisibility(width) {
    if (btnToggle) btnToggle.style.display = width < 210 ? 'none' : '';
  }

  let startX, startWidth;

  resizer.addEventListener('mousedown', (e) => {
    if (!document.body.classList.contains('nav-sidebar')) return;
    e.preventDefault();
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    resizer.classList.add('active');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMouseMove = (ev) => {
      const newWidth = Math.min(600, Math.max(170, startWidth + (ev.clientX - startX)));
      panel.style.width = newWidth + 'px';
      updateToggleVisibility(newWidth);
    };

    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      resizer.classList.remove('active');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      updateToggleVisibility(panel.offsetWidth);
      settingsState.setProp('projectsPanelWidth', panel.offsetWidth);
      saveSettingsImmediate();
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  });

  applyProjectsPanelWidth();
})();

// ========== PROJECTS PANEL TOGGLE (column navigation) ==========
// The collapsed state used to be a class on .claude-layout, which is inside
// #tab-claude. Now that the column stands beside every screen, so must the
// strip that brings it back — otherwise collapsing it on Git or Files left no
// way to reopen it.
(function initProjectsPanelToggle() {
  const panel = document.getElementById('projects-popover');
  const btnToggle = document.getElementById('btn-toggle-projects');
  const btnShow = document.getElementById('btn-show-projects');
  if (!panel || !btnToggle || !btnShow) return;

  const setCollapsed = (collapsed) => {
    panel.classList.toggle('collapsed', collapsed);
    document.body.classList.toggle('projects-collapsed', collapsed);
    localStorage.setItem('projects-panel-hidden', String(collapsed));
  };

  setCollapsed(localStorage.getItem('projects-panel-hidden') === 'true');
  btnToggle.onclick = () => setCollapsed(true);
  btnShow.onclick = () => setCollapsed(false);
})();
