/**
 * TerminalManager Component
 * Handles terminal creation, rendering and management
 * Migrated to OOP (BaseComponent)
 */

const { BaseComponent } = require('../../core/BaseComponent');
const { matchesSessionQuery } = require('../../utils/sessionSearch');
const { isCliFailureText } = require('../../../shared/cli-failure-text');
const { isChatServiceHandle } = require('../../services/TerminalSessionService');
const { isSidebarNavigation } = require('../navigationMode');

// xterm is loaded on demand — see src/renderer/services/xtermLoader.js. Every
// `new Terminal(...)` below is preceded by an `await loadXterm()`, which is why
// each of those functions is async.
const { loadXterm, attachWebglAddon, clearGlyphAtlas } = require('../../services/xtermLoader');
const {
  terminalsState,
  addTerminal,
  updateTerminal,
  removeTerminal,
  setActiveTerminal: setActiveTerminalState,
  getTerminal,
  getActiveTerminal,
  projectsState,
  getProjectIndex,
  getFivemErrors,
  clearFivemErrors,
  getFivemResources,
  setFivemResourcesLoading,
  setFivemResources,
  getResourceShortcut,
  setResourceShortcut,
  findResourceByShortcut,
  getSetting,
  setSetting,
  heartbeat,
  stopProject,
  getProjectSettings: getProjectSettingsState,
  getProjectAccount,
  generateTabId,
  getTerminalByTabId,
  updateTerminalByTabId,
  touchTerminalActivity,
  appendTerminalOutput,
  appendChatMessage,
} = require('../../state');
const { escapeHtml, getFileIcon, highlight } = require('../../utils');
const { copyText, readText: readClipboardText } = require('../../utils/clipboard');
const { preserveFocus } = require('../../utils/focusGuard');
const { t } = require('../../i18n');
const {
  CLAUDE_TERMINAL_THEME,
  TERMINAL_FONTS,
  getTerminalTheme
} = require('../themes/terminal-themes');
const registry = require('../../../project-types/registry');
const { createChatView } = require('./ChatView');
const projectFs = require('../../utils/projectFs');
const { isMissingFile } = require('../../utils/fsErrors');
const { showContextMenu } = require('./ContextMenu');
const { showConfirm, showPrompt } = require('./Modal');
const tabTopics = require('./terminal/topics');
const { showNewTopicDialog } = require('./terminal/topicDialog');
const { createTabStrip } = require('./terminal/tabStrip');
const sessionWait = require('./terminal/sessionWait');
const sessionHold = require('./terminal/sessionHold');
const { isDue: isWaitDue } = require('../../../shared/session-wait');
const { waitTitle, cronTitle } = sessionWait;
/** The group of the sessions outside any topic, on the topics bar. */
const NO_TOPIC = '__no-topic__';
/** How many conversations keep the topic they were in (session-topics.json). */
const SESSION_TOPICS_MAX = 1000;
/**
 * What closes a pilot even while sessions it runs are open (closeTerminal):
 * not a decision, a fact. Its process exited, it did not resume, or its
 * project was removed. Anything else, the user and agents alike, waits.
 */
const PILOT_CLOSES_ANYWAY = new Set(['exit', 'resume-failed', 'project-removed']);
const ContextPromptService = require('../../services/ContextPromptService');
const { registerOsc52Handler } = require('./terminal/osc52');
const { attachProgramStatus, attentionOf, attentionSource } = require('./terminal/programStatus');
const { registerFileLinks } = require('./terminal/fileLinks');
const {
  detectCompletionSignal,
  parseClaudeTitle,
  extractTitleFromInput,
  detectPermissionDialog,
  TITLE_SPINNER_RE,
} = require('./terminal/claudeSignals');
const { normalizeStoredKey, eventToNormalizedKey, isAppShortcut, NEXT_WAITING_SHORTCUT } = require('./terminal/keyBindings');
const { createSplitLayout } = require('./terminal/splitLayout');
const { createYourTurn } = require('./terminal/yourTurn');
const {
  truncateText,
  cleanSessionText,
  groupSessionsByTime,
  buildSessionCardHtml,
  SESSION_SVG_DEFS,
} = require('./terminal/sessionCards');
const sessionArchive = require('./terminal/sessionArchive');
const { createMdRenderer, buildMdToc } = require('./terminal/markdownViewer');
const { snapshotLocalSessions, watchTeleportedCopy, switchToChatWhenReady } = require('./terminal/teleportLink');
const { getBuiltinSystemPrompt } = require('../../services/BuiltinSystemPrompts');
const { isRemoteProject, sameProject } = require('../../../shared/remote-capabilities');
const { isRemotePath } = require('../../../shared/remote-path');
const { isUserActionTool } = require('../../../shared/user-action');
const { createRemoteTabs } = require('./terminal/remoteTab');

// Lazy require to avoid circular dependency
let QuickActions = null;
function getQuickActions() {
  if (!QuickActions) {
    QuickActions = require('./QuickActions');
  }
  return QuickActions;
}

// ── Constants ──
const PASTE_DEBOUNCE_MS = 500;
const ARROW_DEBOUNCE_MS = 100;
// Grace window during which a just-cleared selection still counts for Ctrl+C copy.
// A live-redrawing TUI (e.g. Claude Code) can wipe the xterm selection between the
// user's mouse-up and their Ctrl+C, which would otherwise leak Ctrl+C to the PTY as SIGINT.
const SELECTION_GRACE_MS = 500;
const READY_DEBOUNCE_MS = 2500;
const POST_ENTER_DEBOUNCE_MS = 5000;
const POST_TOOL_DEBOUNCE_MS = 4000;
const POST_THINKING_DEBOUNCE_MS = 1500;
const SILENCE_THRESHOLD_MS = 1000;
const RECHECK_DELAY_MS = 1000;

// ── Pure helper functions (module-level, no mutable state) ──

function resetOutputSilenceTimer(_id) { /* no-op */ }
function clearOutputSilenceTimer(_id) { /* no-op */ }

/**
 * The PTY this tab talks to.
 *
 * A tab opened as a terminal is keyed by its PTY id, so the two are the same and
 * most of this file can treat them as interchangeable. A tab that reached
 * terminal mode by switching out of chat cannot: it keeps the `chat-…` key it
 * was created with, and its PTY is recorded separately. Addressing the PTY by
 * the tab id there reaches nothing — which is how a switched tab kept a live
 * `claude` running after it was closed.
 *
 * @param {object|null} termData
 * @param {string|number} tabId
 * @returns {string|number}
 */
function ptyIdOf(termData, tabId) {
  return termData?.ptyId ?? tabId;
}

const PERMISSION_DIALOG_REFUSAL = 'This tab is waiting on a permission prompt, and typing into it would approve it. '
  + 'Granting another tab\'s permissions over MCP is turned off in the settings; let the user answer in the app.';

/**
 * Whether text sent by an agent (MCP `tab_send`, `terminal_send_command`) must
 * not be typed into this PTY tab: it shows the CLI's approval dialog and the
 * user has not opted in to agents granting permissions.
 */
function refusesAgentInput(termData) {
  if (getSetting('mcpPermissionGrantsEnabled') === true) return false;
  return detectPermissionDialog(termData?.terminal);
}

/**
 * Record the id a chat view reports when it starts a session.
 *
 * That id is ChatService's own (`chat-<ts>-<rand>`), not the CLI's: the CLI's
 * arrives with the first message, and ChatView writes it over this one only
 * when it differs from the id the view already knew. So it may stand in for a
 * tab with no conversation yet, never replace one the tab already holds. A tab
 * restored, woken from idle sleep or switched from terminal mode resumes under
 * the same CLI id, nothing writes that id back, and the next restart resumed an
 * id with no transcript: an empty "Conversation resumed" and the conversation
 * gone from the tab.
 *
 * @param {string} terminalId
 * @param {string} sid - ChatService session id
 */
function noteChatSessionStart(terminalId, sid) {
  if (getTerminal(terminalId)?.claudeSessionId) return;
  updateTerminal(terminalId, { claudeSessionId: sid });
}

// ════════════════════════════════════════════════════════════════════════════
// ── TerminalManager Class ──
// ════════════════════════════════════════════════════════════════════════════

class TerminalManager extends BaseComponent {
  constructor() {
    super(null);

    this._api = window.electron_api;
    this._path = window.electron_nodeModules.path;
    this._fs = window.electron_nodeModules.fs;

    // Global callback for opening cloud chat from CloudPanel
    window._openCloudChat = (cloudProject) => {
      this._createChatTerminal(cloudProject, { skipPermissions: true, tabTag: { label: 'Cloud', color: '#3b82f6' } });
    };

    // ── Mutable state ──
    this._scrapingEventCallback = null;
    this._fivemConsoleIds = new Map();
    this._webappConsoleIds = new Map();
    this._apiConsoleIds = new Map();
    this._errorOverlays = new Map();
    this._typeConsoleIds = new Map();
    // In-flight createTypeConsole() calls, keyed like _typeConsoleIds. Opening
    // a console now straddles an await (the emulator chunk), so two clicks on
    // the same button would otherwise each build their own console.
    this._typeConsolePending = new Map();
    this._lastPasteTime = 0;
    // Wrapper -> AbortController for its terminal's input listeners (_bindTerminalInput).
    this._terminalInputBindings = new WeakMap();
    this._lastArrowTime = 0;
    this._draggedTab = null;
    this._draggedGroup = null;
    this._dragPlaceholder = null;
    this._terminalDataHandlers = new Map();
    this._terminalExitHandlers = new Map();
    this._ipcDispatcherInitialized = false;
    this._readyDebounceTimers = new Map();
    this._postEnterExtended = new Set();
    this._postSpinnerExtended = new Set();
    this._terminalSubstatus = new Map();
    // Tab id -> the last OSC 7501 status of its main session, while it speaks it.
    this._programStatus = new Map();
    this._lastTerminalData = new Map();
    this._terminalContext = new Map();
    this._tabActivationHistory = new Map();
    this._loadingTimeouts = new Map();
    // Tabs mid mode-switch — the chat->terminal leg awaits a PTY spawn.
    this._modeSwitching = new Set();
    // A close-confirmation dialog is up; further × clicks are ignored.
    this._closeConfirmOpen = false;
    // Tabs of remote (SSH) projects: host badge, disconnect overlay, respawn.
    this._remoteTabs = this._createRemoteTabs();
    // Several tabs of one project side by side (terminal/splitLayout.js).
    this._split = this._createSplitLayout();
    // The sessions bar scrolls: the active tab kept in view (terminal/tabStrip.js).
    this._strip = createTabStrip({ getBar: () => document.getElementById('terminals-tabs') });
    // "Your turn" at the end of the row: every session waiting on the user,
    // the one that has waited longest first, and back (terminal/yourTurn.js).
    this._yourTurn = createYourTurn({
      getRoot: () => document.getElementById('your-turn'),
      getTerminals: () => terminalsState.get().terminals,
      getActiveId: () => terminalsState.get().activeTerminal,
      subscribe: (fn) => terminalsState.subscribe(fn),
      reveal: (id) => this.revealTab(id),
      t,
      shortcut: () => getSetting('shortcuts')?.nextWaiting || NEXT_WAITING_SHORTCUT,
      showMenu: (opts) => showContextMenu(opts),
    });
    // A conversation on hold until a date shows it on its tab: the wait is set,
    // comes due or is lifted through the tabs' state (State notifies once per
    // frame). So does a topic's chip, which says what its sessions are doing;
    // and a session that starts waiting on the user, or has a result to read,
    // moves up its topic's row, past which the sticky pilot is measured again.
    terminalsState.subscribe(() => {
      this._markWaits();
      this._repaintTopicChips();
      this._sortTopicRows();
      this._strip.refresh();
    });
    this._callbacks = {
      onNotification: null,
      onRenderProjects: null,
      onCreateTerminal: null,
      onSwitchTerminal: null,
      onSwitchProject: null,
      // (session, fromProject, onDone) => void — the move-to-project modal lives
      // in the host, which owns the project list and the toasts.
      onMoveSession: null
    };

    // Session pins
    const { fileExists, fsp } = require('../../utils/fs-async');
    this._fsp = fsp;
    this._pinsFile = this._path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-pins.json');
    this._pinsCache = null;

    // Session custom names
    this._namesFile = this._path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-names.json');
    this._namesCache = null;
  }

  setCallbacks(cbs) {
    Object.assign(this._callbacks, cbs);
  }

  /** Wire the remote tab unit to the host status mirror and the app's own UI. */
  _createRemoteTabs() {
    const self = this;
    const hostsState = () => require('../../state/remoteHosts.state');
    const hostBadge = () => require('./RemoteHostBadge');
    return createRemoteTabs({
      api: this._api,
      getTerminal,
      ptyIdOf,
      hosts: {
        getProjectHost: (project) => hostsState().getProjectHost(project),
        holdHost: (profileId) => hostsState().holdHost(profileId),
        connectHost: (profileId) => hostsState().connectHost(profileId),
        subscribe: (fn) => hostsState().remoteHostsState.subscribe(fn),
        // Main pings connected hosts and retries waiting ones on this.
        nudge: () => self._api.ssh?.networkOnline?.(),
      },
      badge: {
        buildHostBadgeHtml: (project, opts) => hostBadge().buildHostBadgeHtml(project, opts),
        onHostBadgeClick: (projectId) => hostBadge().onHostBadgeClick(projectId),
        stateLabel: (state) => hostBadge().stateLabel(state),
      },
      t,
      toast: (opts) => {
        try { require('./Toast').showToast(opts); } catch (_) { /* no toast container yet */ }
      },
      onCloseTab: (tabId) => self.closeTerminal(tabId, { closedBy: 'user' }),
    });
  }

  /** Wire the split view to the tabs, their projects and the session file. */
  _createSplitLayout() {
    const self = this;
    const split = createSplitLayout({
      getContainer: () => document.getElementById('terminals-container'),
      getActiveTerminal,
      // Worktree tabs are shown under the project they were opened from.
      ownerOf: (id) => {
        const td = getTerminal(id);
        return td ? (td.parentProjectId || td.project?.id || null) : null;
      },
      canSplit: (id) => self._canSplitTab(id),
      resolveId: (idText) => self._resolveTabId(idText),
      activate: (id) => self.setActiveTerminal(id),
      onChange: () => require('../../services/TerminalSessionService').saveTerminalSessions(),
      notify: (message) => {
        try { require('./Toast').showToast({ message, type: 'warning' }); } catch (_) { /* no toast container yet */ }
      },
      t,
    });
    // Optional call: a test that stubs the session service has no layout to save.
    require('../../services/TerminalSessionService').setSplitLayoutProvider?.(
      (projectId, indexOf) => split.serializeFor(projectId, indexOf)
    );
    return split;
  }

  /**
   * Terminals, chats and file tabs can share the screen. Project-type consoles
   * (FiveM, WebApp, API...) cannot yet: they drive their own views off the
   * `.active` class, and a WebApp preview would stay hidden in a pane.
   */
  _canSplitTab(id) {
    const td = getTerminal(id);
    if (!td) return { ok: false, reasonKey: 'terminals.splitUnsupported' };
    if (td.type && td.type !== 'terminal' && td.type !== 'file') return { ok: false, reasonKey: 'terminals.splitUnsupported' };
    return { ok: true };
  }

  /** The terminals Map key behind a `data-id`: a number for PTY tabs, a string for chats. */
  _resolveTabId(idText) {
    let found = null;
    terminalsState.get().terminals.forEach((td, key) => {
      if (found === null && String(key) === String(idText)) found = key;
    });
    return found;
  }

  /** Whether the user can see this tab: the active one, or a pane beside it. */
  isTerminalShown(id) {
    if (id == null) return false;
    return getActiveTerminal() === id || this._split.isShown(id);
  }

  /**
   * Split the active tab's pane. Without a tab to put beside it, the new pane
   * is a fresh plain terminal: a Claude session spends usage, so it is never
   * started without being asked for.
   * @param {'right'|'bottom'} side
   */
  async splitActive(side) {
    const activeId = getActiveTerminal();
    if (activeId == null) return;
    const check = this._split.canSplitBeside(activeId, side);
    if (!check.ok) return;
    const candidate = this._splitCandidate(activeId);
    if (candidate != null) {
      this._split.split(activeId, candidate, side);
      return;
    }
    const td = getTerminal(activeId);
    const projects = projectsState.get().projects;
    const ownerId = td?.parentProjectId || td?.project?.id;
    const project = projects.find((p) => p.id === ownerId) || td?.project;
    if (!project) return;
    this._split.expectNewTab(activeId, side);
    try {
      await this.createTerminal(project, { runClaude: false, cwd: td.cwd || null });
    } finally {
      this._split.clearPending();
    }
    this._split.apply();
  }

  /** The tab most recently used in this project that is not on screen. */
  _splitCandidate(activeId) {
    const td = getTerminal(activeId);
    const ownerId = td?.parentProjectId || td?.project?.id;
    const history = this._tabActivationHistory.get(ownerId) || [];
    const owned = (id) => {
      const other = getTerminal(id);
      return !!other && (other.parentProjectId || other.project?.id) === ownerId;
    };
    const usable = (id) => id !== activeId && owned(id) && !this._split.isShown(id) && this._canSplitTab(id).ok;
    for (let i = history.length - 1; i >= 0; i--) {
      if (usable(history[i])) return history[i];
    }
    for (const id of terminalsState.get().terminals.keys()) {
      if (usable(id)) return id;
    }
    return null;
  }

  /**
   * "Open to the right / below" from a tab's menu. On the active tab it splits
   * like the shortcut; on another tab it puts that tab beside the active one.
   */
  splitTab(id, side) {
    const activeId = getActiveTerminal();
    if (activeId == null || id === activeId) return this.splitActive(side);
    return this._split.split(activeId, id, side);
  }

  /**
   * Bring back a saved layout once its tabs exist again.
   * @param {string} projectId
   * @param {Object} saved - the `split` entry of the project's saved session
   * @param {Array} restoredIds - restoredIds[i] is the tab restored from saved tabs[i]
   */
  restoreSplitLayout(projectId, saved, restoredIds) {
    if (!saved || !Array.isArray(restoredIds)) return;
    const focus = this._split.restore(projectId, saved, (i) => restoredIds[i] ?? null);
    if (focus != null && getTerminal(focus)) this.setActiveTerminal(focus);
  }

  /** The tab a PTY id belongs to (they differ once a tab has switched modes). */
  _tabIdForPty(ptyId) {
    let found = null;
    terminalsState.get().terminals.forEach((td, tabId) => {
      if (found === null && ptyIdOf(td, tabId) === ptyId) found = tabId;
    });
    return found;
  }

  /**
   * For a remote project, the key its tab's ssh session is known by (tmux
   * reattaches to it after a drop and after a restart), or null for a local
   * project, which sends nothing new.
   */
  _remoteSessionKey(project, requested = null) {
    if (!isRemoteProject(project)) return null;
    return (typeof requested === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(requested)) ? requested : generateTabId(project.id);
  }

  setScrapingCallback(cb) {
    this._scrapingEventCallback = cb;
  }

  // ── IPC Dispatcher ──

  _initIpcDispatcher() {
    if (this._ipcDispatcherInitialized) return;
    this._ipcDispatcherInitialized = true;
    const self = this;
    this._api.terminal.onData((data) => {
      // The activity stamp is recorded by the handler, under the *tab* id — the
      // readers (`_finalizeReady`) key on that, not on the PTY id we get here.
      const handler = self._terminalDataHandlers.get(data.id);
      if (handler) handler(data);
    });
    this._api.terminal.onExit((data) => {
      const handler = self._terminalExitHandlers.get(data.id);
      if (handler) handler(data);
    });
    // Remote tabs only: their ssh lost the connection, the tab stays.
    if (typeof this._api.terminal.onDisconnected === 'function') {
      this._api.terminal.onDisconnected((data) => {
        const tabId = self._tabIdForPty(data && data.id);
        if (tabId !== null) self._remoteTabs.onDisconnected(tabId, data);
      });
    }
  }

  /**
   * Route one PTY's output to a tab.
   *
   * The two ids differ once a tab has switched modes (see `ptyIdOf`): the
   * handler map is keyed by the PTY, because that is what the main process
   * reports, but every piece of state it touches is keyed by the tab. Passing
   * only the PTY id — as this used to — meant `getTerminal()` missed, so a
   * switched tab recorded no output at all and the ready/working debounce never
   * saw the terminal as busy.
   *
   * @param {string|number} ptyId
   * @param {Function} onData
   * @param {Function} onExit
   * @param {string|number} [tabId] - Defaults to `ptyId` for unswitched tabs
   */
  _registerTerminalHandler(ptyId, onData, onExit, tabId = ptyId) {
    this._initIpcDispatcher();
    const self = this;
    const wrappedOnData = (data) => {
      self._lastTerminalData.set(tabId, Date.now());
      const td = getTerminal(tabId);
      if (td) {
        const chunk = (data && typeof data.data === 'string') ? data.data : '';
        if (chunk) appendTerminalOutput(td, chunk);
        td.lastActivityAt = new Date().toISOString();
      }
      if (onData) onData(data);
    };
    this._terminalDataHandlers.set(ptyId, wrappedOnData);
    this._terminalExitHandlers.set(ptyId, onExit);
  }

  _unregisterTerminalHandler(id) {
    this._terminalDataHandlers.delete(id);
    this._terminalExitHandlers.delete(id);
  }

  // ── Ready state debounce ──

  _shouldSkipOscRename(id) {
    if (!getSetting('tabRenameOnSlashCommand')) return false;
    const td = getTerminal(id);
    return !!(td && td.name && td.name.startsWith('/'));
  }

  _scheduleReady(id) {
    if (this._readyDebounceTimers.has(id)) return;
    let delay = READY_DEBOUNCE_MS;
    if (this._postEnterExtended.has(id)) {
      delay = POST_ENTER_DEBOUNCE_MS;
      this._postEnterExtended.delete(id);
    } else if (this._postSpinnerExtended.has(id)) {
      const sub = this._terminalSubstatus.get(id);
      delay = sub === 'tool_calling' ? POST_TOOL_DEBOUNCE_MS : POST_THINKING_DEBOUNCE_MS;
    }
    const self = this;
    this._readyDebounceTimers.set(id, setTimeout(() => {
      self._readyDebounceTimers.delete(id);
      self._finalizeReady(id);
    }, delay));
  }

  _finalizeReady(id) {
    const termData = getTerminal(id);
    const lastData = this._lastTerminalData.get(id);
    const isSilent = !lastData || Date.now() - lastData >= SILENCE_THRESHOLD_MS;
    const self = this;

    if (termData?.terminal) {
      const completion = detectCompletionSignal(termData.terminal);

      if (completion?.signal === 'done') {
        if (completion.duration) {
          const ctx = this._terminalContext.get(id);
          if (ctx) ctx.duration = completion.duration;
        }
        this._declareReady(id);
        return;
      }

      if (completion?.signal === 'working') {
        this._readyDebounceTimers.set(id, setTimeout(() => {
          self._readyDebounceTimers.delete(id);
          self._finalizeReady(id);
        }, RECHECK_DELAY_MS));
        return;
      }

      if (completion?.signal === 'permission') {
        this._declareReady(id);
        return;
      }

      if (completion?.signal === 'tool_result' && !isSilent) {
        this._readyDebounceTimers.set(id, setTimeout(() => {
          self._readyDebounceTimers.delete(id);
          self._finalizeReady(id);
        }, RECHECK_DELAY_MS));
        return;
      }
    }

    if (!isSilent) {
      this._readyDebounceTimers.set(id, setTimeout(() => {
        self._readyDebounceTimers.delete(id);
        self._finalizeReady(id);
      }, RECHECK_DELAY_MS));
      return;
    }

    this._declareReady(id);
  }

  _declareReady(id) {
    this._postSpinnerExtended.delete(id);
    this._postEnterExtended.delete(id);
    this._terminalSubstatus.delete(id);
    this.updateTerminalStatus(id, 'ready');
    // The turn stopped either on an approval dialog or for good; the strict
    // dialog test rather than the loose 'permission' signal, which also
    // matches the word "allow" anywhere in Claude's last lines.
    if (this._scrapesAttention(id)) {
      this.setTerminalAttention(id, detectPermissionDialog(getTerminal(id).terminal) ? 'input' : null);
    }
    if (this._scrapingEventCallback) this._scrapingEventCallback(id, 'done', {});
    const ctx = this._terminalContext.get(id);
    if (ctx) {
      ctx.toolCount = 0;
      ctx.lastTool = null;
    }
  }

  _cancelScheduledReady(id) {
    const timer = this._readyDebounceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._readyDebounceTimers.delete(id);
    }
  }

  // ── Claude title change handling ──

  _handleClaudeTitleChange(id, title, options = {}) {
    const { onPendingPrompt } = options;

    if (TITLE_SPINNER_RE.test(title)) {
      this._postEnterExtended.delete(id);
      this._postSpinnerExtended.add(id);
      this._cancelScheduledReady(id);

      const parsed = parseClaudeTitle(title);
      this._terminalSubstatus.set(id, parsed.tool ? 'tool_calling' : 'thinking');

      if (!this._terminalContext.has(id)) this._terminalContext.set(id, { taskName: null, lastTool: null, toolCount: 0, duration: null });
      const ctx = this._terminalContext.get(id);
      if (parsed.taskName) ctx.taskName = parsed.taskName;
      if (parsed.tool) {
        ctx.lastTool = parsed.tool;
        ctx.toolCount++;
      }

      if (parsed.taskName) {
        if (!this._shouldSkipOscRename(id) && getSetting('aiTabNaming') !== false) {
          this.updateTerminalTabName(id, parsed.taskName);
        }
      }

      this.updateTerminalStatus(id, 'working');
      if (this._scrapesAttention(id)) this.setTerminalAttention(id, null);
      if (this._scrapingEventCallback) this._scrapingEventCallback(id, 'working', { tool: parsed.tool || null });

    } else if (title.includes('\u2733')) {
      const parsed = parseClaudeTitle(title);
      if (parsed.taskName) {
        if (!this._terminalContext.has(id)) this._terminalContext.set(id, { taskName: null, lastTool: null, toolCount: 0, duration: null });
        this._terminalContext.get(id).taskName = parsed.taskName;
        if (!this._shouldSkipOscRename(id) && getSetting('aiTabNaming') !== false) {
          this.updateTerminalTabName(id, parsed.taskName);
        }
      }

      if (onPendingPrompt && onPendingPrompt()) return;

      this._scheduleReady(id);

      const self = this;
      setTimeout(() => {
        if (!self._readyDebounceTimers.has(id)) return;
        const termData = getTerminal(id);
        if (termData?.terminal) {
          const completion = detectCompletionSignal(termData.terminal);
          if (completion?.signal === 'done' || completion?.signal === 'permission') {
            self._cancelScheduledReady(id);
            self._declareReady(id);
          }
        }
      }, 500);
    }
  }

  // ── Paste helpers ──

  /**
   * The PTY behind a tab, for the raw-input channel.
   *
   * The input helpers below are handed a *tab* id — they look the tab up for its
   * xterm instance and its state — so they have to translate before writing to
   * the PTY. Identity for a tab that never switched mode. The type consoles
   * (fivem/webapp) pass a projectIndex on their own channels and never get here.
   *
   * @param {string|number} tabId
   */
  _ptyTarget(tabId) {
    return ptyIdOf(getTerminal(tabId), tabId);
  }

  _performPaste(terminalId, inputChannel = 'terminal-input') {
    const now = Date.now();
    if (now - this._lastPasteTime < PASTE_DEBOUNCE_MS) return;
    this._lastPasteTime = now;
    // Pasting is user interaction (bypasses onKey)
    if (inputChannel === 'terminal-input') {
      const td = getTerminal(terminalId);
      if (td) td.lastInputAt = now;
    }
    const api = this._api;
    const sendPaste = (text) => {
      if (!text) return;
      // For real PTY terminals, route the paste through xterm's own paste path
      // so bracketed paste mode (\e[200~ ... \e[201~) is honored when the
      // running app (e.g. the `claude` CLI) enabled it via \e[?2004h. xterm
      // tracks that mode from the PTY output it renders, wraps the payload as a
      // single block, and forwards it through onData -> api.terminal.input.
      // This keeps multi-line pastes intact instead of turning each newline
      // into a carriage return (Enter), which submitted only the first line.
      if (inputChannel === 'terminal-input') {
        const xterm = getTerminal(terminalId)?.terminal;
        if (xterm) {
          xterm.paste(text);
          return;
        }
      }
      // Fallback for non-PTY consoles (fivem/webapp), which are not bracketed
      // paste apps, or when the xterm instance can't be resolved: normalize
      // newlines to carriage returns and forward the raw payload.
      text = text.replace(/\r\n/g, '\r').replace(/\n/g, '\r');
      if (inputChannel === 'fivem-input') {
        api.fivem.input({ projectIndex: terminalId, data: text });
      } else if (inputChannel === 'webapp-input') {
        api.webapp.input({ projectIndex: terminalId, data: text });
      } else {
        api.terminal.input({ id: this._ptyTarget(terminalId), data: text });
      }
    };
    const tryImagePaste = () => this._relayImagePaste(terminalId, inputChannel);
    readClipboardText().then((text) => (text ? sendPaste(text) : tryImagePaste()));
  }

  // No text in the clipboard usually means an image. We swallow Ctrl+V to run
  // our text paste, so the running `claude` CLI never sees a paste key and
  // can't grab the image itself. Relay the key the CLI binds to image paste, as
  // raw bytes, so it reads the clipboard itself.
  //
  // That binding is platform-dependent — from the CLI's own keymap:
  //   isWin = platform === 'windows' || platform === 'wsl'
  //   imagePasteKey = isWin ? 'alt+v' : 'ctrl+v'
  //   (wsl additionally binds 'ctrl+v')
  // so it is ESC v on Windows and 0x16 everywhere else. Sending only ESC v is
  // why image paste silently did nothing on macOS and Linux. A Linux build run
  // under WSLg gets 0x16, which WSL also binds, so both stay correct.
  _relayImagePaste(terminalId, inputChannel) {
    if (inputChannel !== 'terminal-input') return;
    const isWindows = window.electron_nodeModules?.process?.platform === 'win32';
    this._api.terminal.input({ id: this._ptyTarget(terminalId), data: isWindows ? '\x1bv' : '\x16' });
  }

  /**
   * Route a tab's paste, clipboard chords and right-click to its terminal.
   *
   * These listeners sit on the tab's wrapper, and the wrapper outlives the
   * terminal: switching the tab to chat empties it and mounts the chat view in
   * the same element. Left in place, they caught every paste, right-click and
   * Ctrl+Shift+V aimed at the chat input, cancelled it and sent it to the PTY
   * the switch had just killed, so pasting into the input did nothing. They are
   * held per wrapper so _unbindTerminalInput() can take them off with the
   * terminal.
   */
  _bindTerminalInput(wrapper, terminal, id) {
    this._unbindTerminalInput(wrapper);
    const controller = new AbortController();
    this._terminalInputBindings.set(wrapper, controller);
    const { signal } = controller;
    this._setupPasteHandler(wrapper, id, 'terminal-input', signal);
    this._setupClipboardShortcuts(wrapper, terminal, id, 'terminal-input', signal);
    this._setupRightClickHandler(wrapper, terminal, id, 'terminal-input', signal);
  }

  _unbindTerminalInput(wrapper) {
    this._terminalInputBindings.get(wrapper)?.abort();
    this._terminalInputBindings.delete(wrapper);
  }

  _setupClipboardShortcuts(wrapper, terminal, terminalId, inputChannel = 'terminal-input', signal) {
    const self = this;
    wrapper.addEventListener('keydown', (e) => {
      if (!e.ctrlKey || !e.shiftKey) return;
      const tag = document.activeElement?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT') return;

      if (e.key === 'V') {
        e.preventDefault();
        e.stopImmediatePropagation();
        self._performPaste(terminalId, inputChannel);
      } else if (e.key === 'C') {
        const selection = terminal.getSelection();
        if (selection) {
          e.preventDefault();
          e.stopImmediatePropagation();
          copyText(selection);
          terminal.clearSelection();
        }
      }
    }, { capture: true, signal });
  }

  _setupPasteHandler(wrapper, terminalId, inputChannel = 'terminal-input', signal) {
    const self = this;
    wrapper.addEventListener('paste', (e) => {
      e.preventDefault();
      e.stopPropagation();
      self._performPaste(terminalId, inputChannel);
    }, { capture: true, signal });
  }

  _setupRightClickHandler(wrapper, terminal, terminalId, inputChannel = 'terminal-input', signal) {
    const self = this;
    wrapper.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const ts = getSetting('terminalShortcuts') || {};

      if (ts.rightClickCopyPaste?.enabled) {
        const selection = terminal.getSelection();
        if (selection) {
          copyText(selection);
          terminal.clearSelection();
        } else {
          self._performPaste(terminalId, inputChannel);
        }
        return;
      }

      if (ts.rightClickPaste?.enabled !== false && !getSetting('terminalContextMenu')) {
        self._performPaste(terminalId, inputChannel);
        return;
      }

      if (getSetting('terminalContextMenu')) {
        const selection = terminal.getSelection();
        showContextMenu({
          x: e.clientX,
          y: e.clientY,
          items: [
            {
              label: t('common.copy'),
              shortcut: 'Ctrl+C',
              icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>',
              disabled: !selection,
              onClick: () => {
                if (selection) {
                  copyText(selection);
                  terminal.clearSelection();
                }
              }
            },
            {
              label: t('common.paste'),
              shortcut: 'Ctrl+V',
              icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 012 2v14a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>',
              onClick: () => self._performPaste(terminalId, inputChannel)
            },
            { separator: true },
            {
              label: t('common.selectAll'),
              shortcut: 'Ctrl+Shift+A',
              icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h18v18H3z"/><path d="M8 8h8v8H8z" fill="currentColor" opacity="0.3"/></svg>',
              onClick: () => terminal.selectAll()
            }
          ]
        });
      }
    }, { signal });
  }

  // ── Key handler ──

  _createTerminalKeyHandler(terminal, terminalId, inputChannel = 'terminal-input') {
    const self = this;
    let shiftHeld = false;
    let shiftBlurBound = false;
    const _onBlur = () => { shiftHeld = false; };
    window.addEventListener('blur', _onBlur);
    terminal._blurListener = _onBlur;

    // Remember the last non-empty selection so Ctrl+C still copies even if a
    // redrawing TUI clears the visual selection just before the keypress.
    if (!terminal._selectionTracker) {
      terminal._selectionTracker = terminal.onSelectionChange(() => {
        const s = terminal.getSelection();
        if (s) { terminal._lastSelection = s; terminal._lastSelectionAt = Date.now(); }
      });
    }
    const getCopySelection = () => {
      const live = terminal.getSelection();
      if (live) return live;
      if (terminal._lastSelection && Date.now() - (terminal._lastSelectionAt || 0) < SELECTION_GRACE_MS) {
        return terminal._lastSelection;
      }
      return '';
    };
    const consumeSelection = () => {
      terminal.clearSelection();
      terminal._lastSelection = '';
      terminal._lastSelectionAt = 0;
    };

    return (e) => {
      // The split shortcuts and the next waiting session's, as the user bound
      // them, belong to the app: on any event type, so xterm never turns one
      // into ^D, ^S, ^J or ESC ^D for the shell.
      if (isAppShortcut(e, getSetting('shortcuts'))) return false;

      if (e.ctrlKey && e.type === 'keydown') {
        const ts = getSetting('terminalShortcuts') || {};
        const eventKey = eventToNormalizedKey(e);

        const ctrlCCustomKey = ts.ctrlC?.key;
        if (ctrlCCustomKey && ctrlCCustomKey !== 'Ctrl+C') {
          if (eventKey === normalizeStoredKey(ctrlCCustomKey) && ts.ctrlC?.enabled !== false) {
            const selection = getCopySelection();
            if (selection) {
              copyText(selection);
              consumeSelection();
              return false;
            }
            return true;
          }
        }

        const ctrlVCustomKey = ts.ctrlV?.key;
        if (ctrlVCustomKey && ctrlVCustomKey !== 'Ctrl+V') {
          if (eventKey === normalizeStoredKey(ctrlVCustomKey) && ts.ctrlV?.enabled !== false) {
            self._performPaste(terminalId, inputChannel);
            return false;
          }
        }
      }

      // A Shift released after focus left this terminal (a split shortcut, or
      // Ctrl+Shift+T, moves it mid-chord) never reaches this handler, and a
      // stuck flag turns every later Enter into a newline. Losing focus ends it.
      if (!shiftBlurBound && terminal.textarea) {
        terminal.textarea.addEventListener('blur', _onBlur);
        shiftBlurBound = true;
      }
      if (e.key === 'Shift' && e.type === 'keydown') shiftHeld = true;
      if (e.key === 'Shift' && e.type === 'keyup') shiftHeld = false;

      if ((shiftHeld || e.shiftKey || e.getModifierState('Shift')) && !e.ctrlKey && !e.altKey && e.key === 'Enter') {
        if (e.type === 'keydown') {
          if (inputChannel === 'fivem-input') {
            self._api.fivem.input({ projectIndex: terminalId, data: '\n' });
          } else if (inputChannel === 'webapp-input') {
            self._api.webapp.input({ projectIndex: terminalId, data: '\n' });
          } else {
            self._api.terminal.input({ id: self._ptyTarget(terminalId), data: '\n' });
          }
        }
        return false;
      }

      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.repeat && e.type === 'keydown') {
        const isArrowKey = ['ArrowUp', 'ArrowDown'].includes(e.key);
        if (isArrowKey) {
          const now = Date.now();
          if (now - self._lastArrowTime < ARROW_DEBOUNCE_MS) {
            return false;
          }
          self._lastArrowTime = now;

          if (e.key === 'ArrowUp' && self._callbacks.onSwitchProject) {
            self._callbacks.onSwitchProject('up');
            return false;
          }
          if (e.key === 'ArrowDown' && self._callbacks.onSwitchProject) {
            self._callbacks.onSwitchProject('down');
            return false;
          }
        }

        if (e.key === 'Backspace') {
          if (inputChannel === 'terminal-input') {
            self._api.terminal.input({ id: self._ptyTarget(terminalId), data: '\x17' });
            return false;
          }
          return true;
        }

        {
          const ts = getSetting('terminalShortcuts') || {};
          const ctrlCRebound = ts.ctrlC?.key && ts.ctrlC.key !== 'Ctrl+C';
          if (ctrlCRebound) {
            if (e.key.toLowerCase() === 'c') {
              return true;
            }
          } else if (e.key.toLowerCase() === 'c') {
            if (ts.ctrlC?.enabled === false) {
              return true;
            }
            const selection = getCopySelection();
            if (selection) {
              copyText(selection);
              consumeSelection();
              return false;
            }
            return true;
          }
        }

        {
          const ts = getSetting('terminalShortcuts') || {};
          const ctrlVRebound = ts.ctrlV?.key && ts.ctrlV.key !== 'Ctrl+V';
          if (!ctrlVRebound && e.key.toLowerCase() === 'v') {
            if (ts.ctrlV?.enabled !== false) {
              self._performPaste(terminalId, inputChannel);
            }
            return false;
          }
        }

        if (e.key === 'ArrowLeft') {
          if (inputChannel === 'terminal-input') {
            const ts = getSetting('terminalShortcuts') || {};
            if (ts.ctrlArrow?.enabled === false) return true;
            self._api.terminal.input({ id: self._ptyTarget(terminalId), data: '\x1b[1;5D' });
            return false;
          }
          return true;
        }
        if (e.key === 'ArrowRight') {
          if (inputChannel === 'terminal-input') {
            const ts = getSetting('terminalShortcuts') || {};
            if (ts.ctrlArrow?.enabled === false) return true;
            self._api.terminal.input({ id: self._ptyTarget(terminalId), data: '\x1b[1;5C' });
            return false;
          }
          return true;
        }
      }
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'w' && e.type === 'keydown') {
        return false;
      }
      // Ctrl+T is deliberately left to the terminal: the Claude CLI toggles its
      // task list on it, and shells bind it too (fzf, transpose-chars). A new
      // terminal from inside one is Ctrl+Shift+T, passed on below.
      if (e.ctrlKey && !e.shiftKey && e.key === ',' && e.type === 'keydown') {
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't' && e.type === 'keydown') {
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'e' && e.type === 'keydown') {
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'p' && e.type === 'keydown') {
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key === 'A' && e.type === 'keydown') {
        terminal.selectAll();
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key === 'C' && e.type === 'keydown') {
        const selection = terminal.getSelection();
        if (selection) {
          copyText(selection);
          terminal.clearSelection();
        }
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key === 'V' && e.type === 'keydown') {
        self._performPaste(terminalId, inputChannel);
        return false;
      }

      if (inputChannel === 'fivem-input' && e.type === 'keydown') {
        const projectIndex = terminalId;
        const fivemId = self._fivemConsoleIds.get(projectIndex);
        const wrapper = fivemId ? document.querySelector(`.terminal-wrapper[data-id="${fivemId}"]`) : null;

        if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
          if (wrapper) {
            const resourcesTab = wrapper.querySelector('.fivem-view-tab[data-view="resources"]');
            const consoleTab = wrapper.querySelector('.fivem-view-tab[data-view="console"]');
            const resourcesView = wrapper.querySelector('.fivem-resources-view');

            if (resourcesView && resourcesView.style.display !== 'none') {
              consoleTab?.click();
            } else {
              resourcesTab?.click();
            }
          }
          return false;
        }

        if (!['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
          let shortcut = '';
          if (e.ctrlKey) shortcut += 'Ctrl+';
          if (e.altKey) shortcut += 'Alt+';
          if (e.shiftKey) shortcut += 'Shift+';

          let keyName = e.key;
          if (keyName === ' ') keyName = 'Space';
          else if (keyName.length === 1) keyName = keyName.toUpperCase();

          shortcut += keyName;

          const resourceName = findResourceByShortcut(projectIndex, shortcut);
          if (resourceName) {
            self._api.fivem.resourceCommand({ projectIndex, command: `ensure ${resourceName}` })
              .catch(err => console.error('Shortcut ensure failed:', err));

            const resourceItem = wrapper?.querySelector(`.fivem-resource-item[data-name="${resourceName}"]`);
            if (resourceItem) {
              resourceItem.classList.add('shortcut-triggered');
              setTimeout(() => resourceItem.classList.remove('shortcut-triggered'), 300);
            }
            return false;
          }
        }
      }

      return true;
    };
  }

  // ── Tab drag & drop ──

  _setupTabDragDrop(tab) {
    const self = this;
    tab.draggable = true;

    tab.addEventListener('dragstart', (e) => {
      self._draggedTab = tab;
      tab.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tab.dataset.id);

      self._dragPlaceholder = document.createElement('div');
      self._dragPlaceholder.className = 'terminal-tab-placeholder';
      // The panes below become drop targets: an edge splits, the middle replaces.
      self._split.beginTabDrag(self._resolveTabId(tab.dataset.id));
    });

    tab.addEventListener('dragend', () => {
      self._split.endTabDrag();
      tab.classList.remove('dragging');
      self._draggedTab = null;
      if (self._dragPlaceholder && self._dragPlaceholder.parentNode) {
        self._dragPlaceholder.remove();
      }
      self._dragPlaceholder = null;
      document.querySelectorAll('.terminal-tab.drag-over-left, .terminal-tab.drag-over-right').forEach(t => {
        t.classList.remove('drag-over-left', 'drag-over-right');
      });
      // The drop redrew the bar mid-drag, when topic rows are not sorted. A
      // tab the user placed is ranked by what it needs now, not by what it
      // needed before they read or answered it.
      self._rowHold?.ranks.delete(tab.dataset.id);
      self._sortTopicRows();
    });

    tab.addEventListener('dragover', (e) => {
      // A whole group being dragged by its chip.
      if (self._groupDragOver(e, tab)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';

      if (!self._draggedTab || self._draggedTab === tab) return;
      // Pinned tabs outside topics live in a zone of their own, like browser
      // tabs. A pinned tab in a topic moves within it, and its row puts it
      // back ahead of the others on dragend.
      if (self._pinnedOutsideTopics(self._draggedTab) !== self._pinnedOutsideTopics(tab)) return;

      const rect = tab.getBoundingClientRect();
      const side = e.clientX < rect.left + rect.width / 2 ? 'drag-over-left' : 'drag-over-right';
      // `dragover` fires on every pointer move. Rewriting the same class each
      // time invalidates layout, and the next event's getBoundingClientRect()
      // then has to force a full synchronous one, over a document that holds
      // the chat transcript and the file tree. Skipping the write when the
      // side has not changed keeps the measurement served from cache.
      if (tab.classList.contains(side)) return;
      tab.classList.remove('drag-over-left', 'drag-over-right');
      tab.classList.add(side);
    });

    tab.addEventListener('dragleave', () => {
      tab.classList.remove('drag-over-left', 'drag-over-right');
    });

    tab.addEventListener('drop', (e) => {
      if (self._groupDrop(e, tab)) return;
      e.preventDefault();
      tab.classList.remove('drag-over-left', 'drag-over-right');

      if (!self._draggedTab || self._draggedTab === tab) return;
      // No dropping across the boundary of the pinned zone
      if (self._pinnedOutsideTopics(self._draggedTab) !== self._pinnedOutsideTopics(tab)) return;

      const tabsContainer = document.getElementById('terminals-tabs');
      const rect = tab.getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      const insertBefore = e.clientX < midX;

      if (insertBefore) {
        tabsContainer.insertBefore(self._draggedTab, tab);
      } else {
        tabsContainer.insertBefore(self._draggedTab, tab.nextSibling);
      }
      // The sessions bar holds one group at a time, so a drop there only
      // reorders it: a tab changes topic on a chip (_tabDropOnChip).
      self._refreshTopicGroups();
    });
  }

  // ── Terminal tab name & status ──

  /**
   * Rename a tab. Auto renames (AI naming, OSC titles, slash-command hook)
   * leave `custom` unset and are ignored once the tab carries a name the user
   * chose; a custom rename locks the tab against further auto renames.
   */
  async updateTerminalTabName(id, name, { custom = false } = {}) {
    const termData = getTerminal(id);
    if (!termData) return;
    if (!custom && termData.nameCustom) return;
    // PTY title scraping re-emits the same name continuously; a no-op rename
    // is not worth a remote broadcast and a session save. A custom rename
    // still passes so an unchanged name can acquire the lock.
    if (!custom && termData.name === name) return;

    updateTerminal(id, custom ? { name, nameCustom: true } : { name });

    if (termData.claudeSessionId && name) {
      await this._setSessionCustomName(termData.claudeSessionId, name, { custom });
      if (this._api.remote?.notifyTabRenamed) {
        this._api.remote.notifyTabRenamed({ sessionId: termData.claudeSessionId, tabName: name });
      }
    }

    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (tab) {
      const nameSpan = tab.querySelector('.tab-name');
      if (nameSpan) {
        nameSpan.textContent = name;
      }
      if (tab.classList.contains('pinned-tab')) tab.title = name;
    }
    // A session this one leads names it in its mark's tooltip.
    this.refreshLedMarks();
    const TerminalSessionService = require('../../services/TerminalSessionService');
    TerminalSessionService.saveTerminalSessions();
  }

  _dismissLoadingOverlay(id) {
    const wrapper = document.querySelector(`.terminal-wrapper[data-id="${id}"]`);
    const overlay = wrapper?.querySelector('.terminal-loading-overlay');
    if (overlay) {
      overlay.classList.add('fade-out');
      setTimeout(() => overlay.remove(), 300);
    }
  }

  updateTerminalStatus(id, status) {
    const termData = getTerminal(id);
    if (termData && termData.status !== status) {
      const previousStatus = termData.status;
      // The turn a pending MCP send was waiting for has visibly begun (or died),
      // so `idle` is meaningful again from here on.
      if (status === 'working' || status === 'loading' || status === 'error') {
        require('../../state/terminals.state').clearTabSend(termData);
      }
      updateTerminal(id, { status });
      const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
      if (tab) {
        tab.classList.remove('status-working', 'status-ready', 'status-loading', 'substatus-thinking', 'substatus-tool', 'substatus-waiting');
        tab.classList.add(`status-${status}`);
        if (status === 'working') {
          const sub = this._terminalSubstatus.get(id);
          if (sub === 'tool_calling') tab.classList.add('substatus-tool');
          else if (sub === 'waiting') tab.classList.add('substatus-waiting');
          else tab.classList.add('substatus-thinking');
        }
      }
      if (previousStatus === 'loading' && (status === 'ready' || status === 'working')) {
        this._dismissLoadingOverlay(id);
        const safetyTimeout = this._loadingTimeouts.get(id);
        if (safetyTimeout) {
          clearTimeout(safetyTimeout);
          this._loadingTimeouts.delete(id);
        }
        this.scheduleScrollAfterRestore(id);
      }
      if (status === 'ready' && previousStatus === 'working') {
        const hooksActive = (() => { try { return require('../../events').getActiveProvider() === 'hooks'; } catch (e) { return false; } })();
        // Remote tabs never reach the local hooks server, so their "done"
        // comes from scraping even when hooks are on.
        if ((!hooksActive || isRemoteProject(termData.project)) && this._callbacks.onNotification) {
          const projectName = termData.project?.name || termData.name;
          const richCtx = this._terminalContext.get(id);
          let notifTitle = projectName || 'Claude Terminal';
          let body;

          if (richCtx?.toolCount > 0) {
            body = t('terminals.notifToolsDone', { count: richCtx.toolCount });
          } else {
            body = t('terminals.notifDone');
          }

          this._callbacks.onNotification('done', notifTitle, body, id);
        }
      }
      if (this._callbacks.onRenderProjects) {
        this._callbacks.onRenderProjects();
      }
    }
  }

  /**
   * A tag on the tab for a premium model, so the costly conversation stands
   * out in the tab strip too, not only in its own footer. Standard models get
   * no tag: a chip on every tab would just be noise.
   */
  _setChatTabModelTag(id, family, tier) {
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (!tab) return;
    let tag = tab.querySelector('.tab-tag-model');
    if (tier !== 'premium') {
      if (tag) tag.remove();
      return;
    }
    if (!tag) {
      tag = document.createElement('span');
      tag.className = 'tab-tag tab-tag-model';
      const name = tab.querySelector('.tab-name');
      if (name) name.after(tag); else tab.appendChild(tag);
    }
    tag.textContent = family || 'premium';
  }

  _updateChatTerminalStatus(id, status, substatus) {
    if (substatus) {
      this._terminalSubstatus.set(id, substatus);
    } else {
      this._terminalSubstatus.delete(id);
    }

    const termData = getTerminal(id);
    if (!termData) return;
    const wasWorking = termData.status === 'working';

    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);

    if (termData.status !== status) {
      this.updateTerminalStatus(id, status);
    } else if (tab && status === 'working') {
      tab.classList.remove('substatus-thinking', 'substatus-tool', 'substatus-waiting');
      if (substatus === 'tool_calling') {
        tab.classList.add('substatus-tool');
      } else if (substatus === 'waiting') {
        tab.classList.add('substatus-waiting');
      } else {
        tab.classList.add('substatus-thinking');
      }
    }

    // Read off the same stream: a permission, question or plan card is
    // `waiting`, a turn that ended on an error banner is `error`, and one that
    // ended cleanly on a tab the user was not looking at left a `result`. Any
    // new turn supersedes all three; going idle only drops a question that is
    // gone.
    if (substatus === 'waiting') this.setTerminalAttention(id, 'input');
    else if (substatus === 'error') this.setTerminalAttention(id, 'error');
    // A prompt still open: whatever else streams meanwhile (a background
    // agent, a task notice) leaves the session waiting on the user, as MCP
    // tab_status says (terminals.state reads the same field).
    // Answering clears pendingPermission before the next turn reports in.
    else if (termData.pendingPermission) this.setTerminalAttention(id, 'input');
    else if (status === 'ready' && wasWorking && !this.isTerminalShown(id)) this.setTerminalAttention(id, 'result');
    else if (status === 'working' || termData.attention === 'input') this.setTerminalAttention(id, null);
  }

  /**
   * Flag a tab as needing the user: `input` while its session waits on an
   * answer (permission, question, plan), `error` after a turn that failed,
   * `result` after a chat turn that finished while the tab was not on screen.
   *
   * Kept apart from `status` on purpose. A failed chat turn is still ready for
   * the next message, and MCP's `tab_wait` reads `status === 'ready'` as
   * exactly that, so the error cannot be a status of its own. The flag is what
   * the tab, the project list and the project bar draw from.
   *
   * @param {number|string} id
   * @param {'input'|'error'|'result'|null} kind
   */
  setTerminalAttention(id, kind) {
    const termData = getTerminal(id);
    if (!termData) return;
    const next = kind || null;
    if ((termData.attention || null) === next) return;
    updateTerminal(id, { attention: next });
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (tab) {
      tab.classList.toggle('attention-input', next === 'input');
      tab.classList.toggle('attention-error', next === 'error');
      tab.classList.toggle('attention-result', next === 'result');
      const dot = tab.querySelector('.status-dot');
      if (dot) this._titleStatusDot(dot, getTerminal(id));
    }
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();
  }

  /**
   * A tab's status dot tooltip, in the order the dot itself is drawn: waiting
   * on the user or failed first, then background work still running (its
   * ring wins over the one of a result left unseen), then that result.
   * @param {HTMLElement} dot
   * @param {Object} termData
   */
  _titleStatusDot(dot, termData) {
    const kind = termData?.attention || null;
    let title = null;
    if (kind === 'input') title = t(isUserActionTool(termData.pendingPermission?.tool) ? 'terminals.attentionAction' : 'terminals.attentionInput');
    else if (kind === 'error') title = t('terminals.attentionError');
    else if (termData?.backgroundTasks > 0) title = t('terminals.backgroundRunning', { count: termData.backgroundTasks });
    else if (kind === 'result') title = t('terminals.attentionResult');
    if (title) dot.title = title;
    else dot.removeAttribute('title');
  }

  /**
   * How many background tasks still run for a chat tab's session (a wait, a
   * watcher, a background agent). Its turn is over but it is not at rest: it
   * wakes when they end. The dot says so instead of the green of a tab at
   * rest, and the project counts the session as working.
   *
   * @param {number|string} id
   * @param {number} count
   */
  setTerminalBackgroundTasks(id, count) {
    const termData = getTerminal(id);
    if (!termData) return;
    const next = Math.max(0, Number(count) || 0);
    if ((termData.backgroundTasks || 0) === next) return;
    updateTerminal(id, { backgroundTasks: next });
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (tab) {
      tab.classList.toggle('background-running', next > 0);
      const dot = tab.querySelector('.status-dot');
      if (dot) this._titleStatusDot(dot, getTerminal(id));
    }
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();
  }

  /**
   * Which one source sets this PTY tab's attention flag, so two never
   * overwrite each other: the hooks when they are on, except on a remote
   * host, whose CLI never reaches the local hook server; otherwise the
   * session's own OSC 7501 status once it speaks it; otherwise its screen.
   * @returns {'hooks'|'osc'|'screen'|null} null for a tab with no PTY
   */
  _attentionSourceOf(id) {
    const termData = getTerminal(id);
    if (!termData?.terminal) return null;
    let hooksActive = false;
    try { hooksActive = require('../../events').getActiveProvider() === 'hooks'; } catch (e) { /* not ready */ }
    return attentionSource({
      hooksActive,
      remote: isRemoteProject(termData.project),
      programStatus: this._programStatus.has(id),
    });
  }

  /** Whether this PTY tab's attention flag is read off its screen. */
  _scrapesAttention(id) {
    return this._attentionSourceOf(id) === 'screen';
  }

  /**
   * Title changes and OSC 7501 of one PTY tab, for its whole life. `onTitle`
   * gets the title the working / ready machine reads (see programStatus.js for
   * why it may be rebuilt), and an OSC 7501 status moves the attention flag
   * when that is the tab's source.
   */
  _attachProgramStatus(id, terminal, onTitle) {
    this._programStatus.delete(id);
    attachProgramStatus(terminal, {
      onTitle,
      onStatus: (status) => {
        if (status) this._programStatus.set(id, status);
        else this._programStatus.delete(id);
        // A clear means the CLI is gone: what it flagged goes with it, and the
        // screen takes over from here.
        if (!status) {
          if (this._attentionSourceOf(id) === 'screen') this.setTerminalAttention(id, null);
          return;
        }
        if (this._attentionSourceOf(id) === 'osc') this.setTerminalAttention(id, attentionOf(status));
      },
    });
  }

  // ── Tab rename ──

  _startRenameTab(id) {
    const self = this;
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    const nameSpan = tab.querySelector('.tab-name');
    const termData = getTerminal(id);
    const currentName = termData.name;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tab-name-input';
    input.value = currentName;
    nameSpan.replaceWith(input);
    input.focus();
    input.select();

    let cancelled = false;
    const finishRename = () => {
      const typed = input.value.trim();
      const newName = (!cancelled && typed) || currentName;
      const newSpan = document.createElement('span');
      newSpan.className = 'tab-name';
      newSpan.textContent = newName;
      newSpan.ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
      input.replaceWith(newSpan);
      if (cancelled) return;
      if (typed) {
        // A name typed by hand is custom: it sticks, auto renames stop
        self.updateTerminalTabName(id, newName, { custom: true });
      } else {
        // Cleared: drop the custom lock so auto naming takes over again
        updateTerminal(id, { nameCustom: false });
        const td = getTerminal(id);
        if (td?.claudeSessionId) self._setSessionCustomName(td.claudeSessionId, '');
      }
    };

    input.onblur = finishRename;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { cancelled = true; input.blur(); }
    };
  }

  // ── Tab pinning ──
  //
  // Chrome-style pinned tabs: compact, no close button, clustered at the
  // start of the bar. Bulk close actions spare them; closing one stays
  // available through its context menu.

  setTabPinned(id, pinned) {
    const termData = getTerminal(id);
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (!termData || !tab) return;

    updateTerminal(id, { pinned: !!pinned });
    tab.classList.toggle('pinned-tab', !!pinned);
    // Compact tabs truncate their label; the tooltip carries the full name
    tab.title = pinned ? (termData.name || '') : '';

    // A visible pin marks the tab beyond its compact width — it stands where
    // the close button was, and clicking it unpins, like an editor's tabs.
    let pinIcon = tab.querySelector('.tab-pin-icon');
    if (pinned && !pinIcon) {
      pinIcon = document.createElement('span');
      pinIcon.className = 'tab-pin-icon';
      pinIcon.title = t('tabs.unpin');
      pinIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M15 9.34V6a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1v3.34a2 2 0 0 1-1.11 1.79l-1.24.62A2 2 0 0 0 5.55 13.55V15a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-1.45a2 2 0 0 0-1.11-1.79l-1.24-.62A2 2 0 0 1 15 9.34Z"/></svg>';
      pinIcon.onclick = (e) => { e.stopPropagation(); this.setTabPinned(id, false); };
      tab.appendChild(pinIcon);
    } else if (!pinned && pinIcon) {
      pinIcon.remove();
    }

    // A tab in a topic stays in it: its row puts the pinned ones first
    // (_sortTopicRows). One outside any re-clusters.
    if (!tabTopics.normalizeTopic(termData.topic)) this._toPinnedZoneEnd(tab);
    this._refreshTopicGroups();

    const TerminalSessionService = require('../../services/TerminalSessionService');
    TerminalSessionService.saveTerminalSessions();
  }

  /**
   * A pinned tab outside any topic. It sits in no group, as in a browser: it
   * shows whatever group is open, in a zone of its own at the start of the
   * bar. A pinned tab in a topic stays in its topic, at the start of its row,
   * and shows with it only: pinning is about the topic's row, not every row.
   */
  _pinnedOutsideTopics(tab) {
    return tab.classList.contains('pinned-tab')
      && !tabTopics.normalizeTopic(getTerminal(this._resolveTabId(tab.dataset.id))?.topic);
  }

  /**
   * Put a tab right after the last other pinned tab outside topics. The same
   * anchor serves both directions: the end of the pinned zone when pinning,
   * the start of the unpinned rest when unpinning.
   */
  _toPinnedZoneEnd(tab) {
    const bar = document.getElementById('terminals-tabs');
    const others = Array.from(bar.querySelectorAll('.terminal-tab.pinned-tab'))
      .filter(el => el !== tab && this._pinnedOutsideTopics(el));
    const last = others[others.length - 1] || null;
    bar.insertBefore(tab, last ? last.nextSibling : bar.firstChild);
  }

  /**
   * Each tab's dated wait, from the tabs' state (State notifies once per
   * frame): a wait set, come due or lifted repaints its tab. So do a pilot's
   * reports (services/PilotReports.js): a pilot holding reports its sessions
   * sent up blinks like a tab waiting on a question until the user deals
   * with each. Only touches a tab whose mark changed.
   */
  _markWaits() {
    const { terminals } = terminalsState.get();
    for (const tab of document.querySelectorAll('#terminals-tabs .terminal-tab')) {
      const td = terminals.get(this._resolveTabId(tab.dataset.id));
      this._markWait(tab, td);
      const reports = tabTopics.openReports(td).length > 0;
      if (tab.classList.contains('has-reports') !== reports) tab.classList.toggle('has-reports', reports);
    }
  }

  /**
   * A conversation on hold until a date (services/SessionWaits.js): a clock
   * instead of the dot while it waits, the "waits on you" ring once the date
   * has come, and the date and reason on the dot's tooltip. One put on hold by
   * another session (terminal/sessionHold.js): a pause mark, and who it waits
   * on and why.
   */
  _markWait(tab, td) {
    const wait = td?.wait || null;
    const due = !!wait && isWaitDue(wait);
    const waiting = !!wait && !due;
    // A date says when it comes back, so a dated wait wins over a hold; jobs it
    // scheduled (shared/session-cron.js) put the same clock on it, and either
    // says more than they do.
    const held = !wait && td?.onHold ? td.onHold : null;
    const crons = !wait && !held && Array.isArray(td?.crons) && td.crons.length > 0;
    if (tab.classList.contains('waits-until') !== waiting) tab.classList.toggle('waits-until', waiting);
    if (tab.classList.contains('wait-due') !== due) tab.classList.toggle('wait-due', due);
    if (tab.classList.contains('on-hold') !== !!held) tab.classList.toggle('on-hold', !!held);
    if (tab.classList.contains('has-crons') !== crons) tab.classList.toggle('has-crons', crons);
    const dot = tab.querySelector('.status-dot');
    if (!dot) return;
    // A question or an error says more than the date: its tooltip stays
    // (setTerminalAttention), and only a tooltip of ours is ever removed.
    const blocked = tab.classList.contains('attention-input') || tab.classList.contains('attention-error');
    if ((wait || held || crons) && !blocked) {
      const title = wait ? waitTitle(wait, due)
        : held ? sessionHold.holdTitle(held, sessionHold.holderName(held, terminalsState.get().terminals))
          : cronTitle(td.crons);
      if (dot.title !== title) dot.title = title;
      dot.dataset.waitTitle = '1';
    } else if (dot.dataset.waitTitle) {
      delete dot.dataset.waitTitle;
      if (!blocked) dot.removeAttribute('title');
    }
  }

  /** The tab menu's rows for a dated wait (terminal/sessionWait.js), behind a separator. */
  _waitMenuItems(id) {
    const termData = getTerminal(id);
    const waits = () => require('../../services/SessionWaits');
    const items = sessionWait.waitMenuItems(termData, {
      onSet: () => {
        const td = getTerminal(id);
        if (!td || !window.electron_api?.sessionWait) return;
        sessionWait.openWaitDialog(td, { api: window.electron_api.sessionWait, modal: require('./Modal') });
      },
      onResume: () => waits().resumeNow(id),
      onClear: () => waits().clearFor(id),
    });
    return items.length ? [{ separator: true }, ...items] : [];
  }

  /**
   * Bring a tab to the front from another screen (the dashboard's board): the
   * Claude view, the tab's project, then the tab. The project filter goes
   * first, since filterByProject re-activates the project's last tab when the
   * active one is filtered out; and the tab is asserted again after a frame,
   * because the view switch can re-activate another one on its way.
   * @returns {boolean} whether the tab exists
   */
  revealTab(id) {
    const td = getTerminal(id);
    if (!td) return false;
    document.querySelector('.nav-tab[data-tab="claude"]')?.click();
    const projectId = td.parentProjectId || td.project?.id;
    const idx = projectId ? getProjectIndex(projectId) : -1;
    if (idx >= 0) {
      require('../../state/projects.state').setSelectedProjectFilter(idx);
      this.filterByProject(idx);
    }
    this.setActiveTerminal(id);
    requestAnimationFrame(() => { if (getTerminal(id)) this.setActiveTerminal(id); });
    return true;
  }

  // ── Tab topics ──
  //
  // A topic lives on its tabs (terminal/topics.js): putting a tab in one is the
  // whole of creating it, and its last tab leaving or closing is the whole of
  // deleting it.
  //
  // Topics have a bar of their own above the sessions bar: a chip per topic
  // and one for the sessions outside any, redrawn from the tabs by
  // _refreshTopicGroups() rather than kept up to date in place. The sessions
  // bar shows the open group. A conversation's topic outlives its tab
  // (session-topics.json): resuming it puts it back in that topic.

  /**
   * Put a tab in a topic, or take it out with `null`. Refused for a tab that
   * cannot hold one (a type console, a file viewer). A topic that is already
   * open keeps its colour; a new one takes a free colour.
   * @param {string|number} id
   * @param {{ id: string, name: string, color?: string }|null} topic
   * @param {{ restore?: boolean }} [options] `restore`: put back from
   *   terminal-sessions.json at startup, which is not a change to save
   * @returns {boolean} whether the tab's topic changed
   */
  setTabTopic(id, topic, { restore = false } = {}) {
    const termData = getTerminal(id);
    if (!termData) return false;
    let next = topic == null ? null : tabTopics.normalizeTopic(topic);
    if (topic != null && (!next || !tabTopics.canHoldTopic(termData))) return false;
    const prev = tabTopics.normalizeTopic(termData.topic);
    if (next && !next.color) {
      // Its own colour if the tab already carries it, else the open topic's,
      // else one no other topic uses.
      const others = this._topicsBesides(id);
      const open = others.find(tp => tp.id === next.id);
      const color = (prev?.id === next.id && prev.color) || open?.color || tabTopics.pickColor(others);
      next = { ...next, color };
    }
    if (prev?.id === next?.id && prev?.name === next?.name && prev?.color === next?.color) return false;

    // A role is in a topic: a tab that changes topic, or leaves it, drops it,
    // and stops piloting the way Stop piloting does (_dropPilot).
    if (prev?.id === next?.id || !termData.topicRole) updateTerminal(id, { topic: next });
    else this._dropPilot(id, prev?.name, { topic: next });
    // Out of the topic whose pilot gave it work: it owes that pilot nothing
    // now, and the next topic's pilot never gave it any (services/PilotReports.js).
    // Not a tab joining its first topic: a brief from that topic's pilot may
    // already have reached it.
    if (prev && prev.id !== next?.id) require('../../services/PilotReports').settle(id);
    // Nor is it led any more by the session that opened it there: that one
    // briefed it for the topic it left, and coming back later does not make
    // that brief its work again (topics.js leadOf).
    if (prev && prev.id !== next?.id && getTerminal(id)?.ledBy) updateTerminal(id, { ledBy: null });
    if (!next && prev) this._rememberSessionTopic(getTerminal(id));
    // A pinned tab out of its topic goes back to the zone of pinned tabs
    // outside any; one joining a topic from that zone goes to its topic's
    // tabs, rather than pull the topic to the start of the bar.
    const tabEl = termData.pinned && document.querySelector(`#terminals-tabs .terminal-tab[data-id="${id}"]`);
    if (tabEl && !next) this._toPinnedZoneEnd(tabEl);
    if (tabEl && next && !prev) {
      const mates = this._groupTabEls(next.id).filter(el => el !== tabEl);
      if (mates.length) tabEl.parentNode.insertBefore(tabEl, mates[mates.length - 1].nextSibling);
    }
    this._refreshTopicGroups();
    if (!restore) require('../../services/TerminalSessionService').saveTerminalSessions();
    return true;
  }

  /**
   * Redraw the topics bar from the tabs.
   *
   * Topics sit on a bar of their own above the sessions bar (#topic-bar): one
   * chip per topic, then a "No topic" chip for the sessions outside any. The
   * sessions bar shows the open group only, the active tab's: a topic's
   * sessions, or the sessions outside any topic; pinned tabs outside any
   * topic show whatever is open. With no topic at all the topics bar is not
   * drawn and the sessions bar shows every session, as it did before topics.
   *
   * Every tab element stays in #terminals-tabs, where the code that orders,
   * saves, filters and splits tabs reads it: a tab of another group is only
   * hidden (`out-of-group`). A topic's tabs are still pulled together behind
   * the first one, then its row sorted (_sortTopicRows), its pilot first, so
   * the bar's order is the topics'. Cheap enough to run after anything that
   * adds, removes, moves or hides a tab, or changes the active one's group.
   */
  _refreshTopicGroups() {
    const bar = document.getElementById('terminals-tabs');
    if (!bar) return;
    const topicOf = (tab) => tabTopics.normalizeTopic(getTerminal(this._resolveTabId(tab.dataset.id))?.topic);
    const pinnedOutside = (tab, topic) => !topic && tab.classList.contains('pinned-tab');

    // Pull together. Moving a tab never reorders the ones not yet visited.
    const last = new Map();
    for (const tab of Array.from(bar.querySelectorAll('.terminal-tab'))) {
      const topic = topicOf(tab);
      if (!topic) continue;
      const prev = last.get(topic.id);
      if (prev && prev.nextElementSibling !== tab) bar.insertBefore(tab, prev.nextElementSibling);
      last.set(topic.id, tab);
    }
    // Then each row: its pinned tabs, then what needs the user.
    this._sortTopicRows();

    // The groups as the user sees them: a tab hidden by the project filter
    // counts in none, a pinned tab outside any topic in none either.
    const tabs = Array.from(bar.querySelectorAll('.terminal-tab'));
    const groups = new Map();
    for (const tab of tabs) {
      if (tab.style.display === 'none') continue;
      const topic = topicOf(tab);
      if (pinnedOutside(tab, topic)) continue;
      const key = topic ? topic.id : NO_TOPIC;
      if (!groups.has(key)) groups.set(key, { topic, tabIds: [] });
      groups.get(key).tabIds.push(this._resolveTabId(tab.dataset.id));
    }
    const hasTopics = [...groups.keys()].some(key => key !== NO_TOPIC);

    // The open group is the active tab's. An active pinned tab outside any
    // topic, or one the filter hides, keeps the group that was open, else the
    // first there is.
    const activeEl = bar.querySelector(`.terminal-tab[data-id="${getActiveTerminal()}"]`);
    const activeTopic = activeEl && topicOf(activeEl);
    let openKey = activeEl && activeEl.style.display !== 'none' && !pinnedOutside(activeEl, activeTopic)
      ? (activeTopic?.id || NO_TOPIC)
      : null;
    if (openKey == null || !groups.has(openKey)) {
      openKey = groups.has(this._openGroupKey) ? this._openGroupKey : (groups.keys().next().value ?? NO_TOPIC);
    }
    this._openGroupKey = openKey;

    for (const tab of tabs) {
      tab.classList.remove('in-topic', 'out-of-group');
      delete tab.dataset.topicColor;
      const topic = topicOf(tab);
      this._markPilot(tab, !!topic && getTerminal(this._resolveTabId(tab.dataset.id))?.topicRole === 'pilot');
      this._markLed(tab, topic ? this._leadOf(this._resolveTabId(tab.dataset.id)) : null);
      if (topic) {
        tab.classList.add('in-topic');
        tab.dataset.topicColor = topic.color || '';
      }
      if (hasTopics && !pinnedOutside(tab, topic) && (topic?.id || NO_TOPIC) !== openKey) tab.classList.add('out-of-group');
    }
    this._renderTopicBar(hasTopics ? groups : null, openKey);
    // The open row's pilot, if any, is the one the strip scrolls under.
    this._strip.refresh();
  }

  /**
   * Order each topic's row by what it needs from the user, as its chip reads
   * it (topics.js topicRowRank): its pilot, then the tabs the user pinned
   * there (a pin never goes ahead of the pilot), then the sessions waiting on
   * the user (a question, a plan, a permission, an action only they can do,
   * an error: the blinking mark), then those with a result nobody has read
   * (the ring), then the rest. So an open topic starts with what needs the
   * user.
   *
   * Each tier keeps the order it was in, and a session that starts waiting,
   * or finishes a turn, goes up to the front of its new tier. In the row on
   * screen nothing goes back down: a session the user has just read or
   * answered keeps its place, so clicking a tab never moves it from under the
   * pointer (_rowHold). The row settles once the user is on another topic,
   * out of sight, and they find it sorted when they come back. Not while a
   * tab is dragged, which the tab's dragend makes up for: a waiting session
   * dropped among the others goes back to the front, and one the user placed
   * after reading it stays where they put it.
   *
   * Runs on every change to the tabs, so it reads first and moves nothing
   * when the order already holds, which is nearly always. When it does move
   * tabs, the bar scrolls by however far that pushed the active tab, so the
   * user keeps their place while the row sorts itself around them. A waiting
   * session that lands out of view is still one click away: the "your turn"
   * button at the end of the row (terminal/yourTurn.js).
   * @returns {boolean} whether a tab moved
   */
  _sortTopicRows() {
    const bar = document.getElementById('terminals-tabs');
    if (!bar || this._draggedTab) return false;
    const { terminals } = terminalsState.get();
    const byTopic = new Map();
    for (const tab of bar.querySelectorAll('.terminal-tab')) {
      const td = terminals.get(this._resolveTabId(tab.dataset.id));
      const topic = tabTopics.normalizeTopic(td?.topic);
      if (!topic) continue;
      if (!byTopic.has(topic.id)) byTopic.set(topic.id, []);
      byTopic.get(topic.id).push({ tab, td, pinned: tab.classList.contains('pinned-tab') });
    }
    // The row on screen ranks each session by the most pressing state it has
    // shown since the user opened that topic: going up is immediate, coming
    // back down waits for the user to leave. A new topic on screen starts
    // from what each session needs now, which sorts it in full.
    const shown = this._shownTopicKey();
    if (!this._rowHold || this._rowHold.topicKey !== shown) this._rowHold = { topicKey: shown, ranks: new Map() };
    const held = this._rowHold.ranks;
    const kept = new Map();
    const reorders = [];
    for (const [topicId, members] of byTopic) {
      const onScreen = topicId === shown;
      const rowRank = (m) => {
        const now = tabTopics.topicRowRank(m.td);
        if (!onScreen) return now;
        const before = held.get(m.tab.dataset.id);
        const rank = before == null ? now : Math.min(before, now);
        kept.set(m.tab.dataset.id, rank);
        return rank;
      };
      // A stable sort: the pilot ahead of every tier, then the pinned tabs,
      // then each tier in bar order.
      const rankOf = (m) => {
        const rank = rowRank(m);
        return m.td?.topicRole === 'pilot' ? -2 : m.pinned ? -1 : rank;
      };
      const want = members.map((m, i) => ({ m, i, rank: rankOf(m) }))
        .sort((a, b) => a.rank - b.rank || a.i - b.i)
        .map(x => x.m);
      if (!want.every((m, i) => m === members[i])) reorders.push({ members, want });
    }
    // Only the row's current sessions: a closed tab, or one moved to another
    // topic, is forgotten.
    this._rowHold.ranks = kept;
    if (!reorders.length) return false;
    return this._strip.keepInPlace(() => {
      let moved = false;
      for (const { members, want } of reorders) {
        // Lay them out from where the group starts: a tab already in its place
        // is stepped over, any other is put there.
        let cursor = members[0].tab;
        for (const { tab } of want) {
          if (tab === cursor) { cursor = tab.nextElementSibling; continue; }
          bar.insertBefore(tab, cursor);
          moved = true;
        }
      }
      return moved;
    });
  }

  /**
   * The topics bar: a chip per topic, then the sessions outside any. Hidden
   * when there is no topic. The sessions bar below takes the open group's
   * surface, which the open chip comes down to: a folder tab over its contents.
   * @param {Map<string, { topic: Object|null, tabIds: Array }>|null} groups
   * @param {string} openKey a topic id, or NO_TOPIC
   */
  _renderTopicBar(groups, openKey) {
    const topicBar = document.getElementById('topic-bar');
    const row = document.querySelector('.terminals-tabs-row');
    if (!groups) {
      if (topicBar) { topicBar.hidden = true; topicBar.replaceChildren(); }
      document.body.classList.remove('has-topic-bar');
      row?.classList.remove('topic-open', 'no-topic-open');
      if (row) delete row.dataset.topicColor;
      return;
    }
    if (topicBar) {
      const topicsById = new Map(this.listTopics().map(tp => [tp.id, tp]));
      const chips = [];
      for (const [key, group] of groups) {
        if (key === NO_TOPIC) continue;
        chips.push(this._topicLabel(group.topic, key === openKey, topicsById.get(key) || { ...group.topic, tabIds: group.tabIds }));
      }
      if (groups.has(NO_TOPIC)) {
        const sep = document.createElement('span');
        sep.className = 'topic-bar-sep';
        sep.setAttribute('aria-hidden', 'true');
        chips.push(sep, this._noTopicLabel(openKey === NO_TOPIC, groups.get(NO_TOPIC).tabIds));
      }
      topicBar.replaceChildren(...chips);
      topicBar.hidden = false;
    }
    document.body.classList.add('has-topic-bar');
    if (row) {
      const open = openKey === NO_TOPIC ? null : groups.get(openKey)?.topic;
      row.classList.toggle('topic-open', !!open);
      row.classList.toggle('no-topic-open', !open);
      if (open) row.dataset.topicColor = open.color || '';
      else delete row.dataset.topicColor;
    }
    this._alignTopicBar();
  }

  /** A topic's chip on the topics bar, with what it does on click, menu and drag. */
  _topicLabel(topic, open, paintTopic) {
    const label = document.createElement('div');
    label.className = `tab-group-label${open ? ' open' : ''}`;
    label.dataset.topicId = topic.id;
    label.dataset.topicColor = topic.color || '';
    label.appendChild(this._chipEl(topic.name));
    this._paintTopicChip(label, paintTopic);
    label.setAttribute('role', 'tab');
    label.setAttribute('aria-selected', String(open));
    label.tabIndex = 0;
    label.onclick = (e) => { e.stopPropagation(); this.openTopic(topic.id); };
    label.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.openTopic(topic.id); }
    };
    label.oncontextmenu = (e) => this._showTopicGroupMenu(e, topic.id);
    // The chip carries its whole group, as in Chrome (_moveGroup); a tab
    // dropped on it joins the topic.
    label.draggable = true;
    label.ondragstart = (ev) => this._startGroupDrag(ev, topic.id, label);
    label.ondragend = () => this._endGroupDrag();
    label.ondragover = (ev) => { if (!this._tabDragOverChip(ev, label)) this._groupDragOver(ev, label); };
    label.ondragleave = () => label.classList.remove('drag-over-left', 'drag-over-right', 'drop-into');
    label.ondrop = (ev) => { if (!this._tabDropOnChip(ev, label)) this._groupDrop(ev, label); };
    return label;
  }

  /** The chip of the sessions outside any topic: a tab dropped on it leaves its topic. */
  _noTopicLabel(open, tabIds) {
    const label = document.createElement('div');
    label.className = `tab-group-label no-topic${open ? ' open' : ''}`;
    label.dataset.group = 'none';
    label.appendChild(this._chipEl(t('topics.noTopic')));
    this._paintTopicChip(label, { id: NO_TOPIC, name: t('topics.noTopic'), tabIds });
    label.setAttribute('role', 'tab');
    label.setAttribute('aria-selected', String(open));
    label.tabIndex = 0;
    label.onclick = (e) => { e.stopPropagation(); this.openNoTopic(); };
    label.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.openNoTopic(); }
    };
    label.ondragover = (ev) => { this._tabDragOverChip(ev, label); };
    label.ondragleave = () => label.classList.remove('drop-into');
    label.ondrop = (ev) => { this._tabDropOnChip(ev, label); };
    return label;
  }

  /** A chip's inside: the name, the session count, then what the sessions are doing. */
  _chipEl(name) {
    const chip = document.createElement('span');
    chip.className = 'topic-chip';
    const nameEl = document.createElement('span');
    nameEl.className = 'topic-chip-name';
    nameEl.textContent = name;
    const count = document.createElement('span');
    count.className = 'topic-chip-count';
    // What its sessions are doing, inside the chip (_paintTopicChip).
    const state = document.createElement('span');
    state.className = 'topic-chip-state';
    chip.append(nameEl, count, state);
    return chip;
  }

  /**
   * Start the topics bar's chips over the first session of the bar below,
   * not over the + button ahead of it. Measured on the next frame, once the
   * bars are laid out anyway, rather than forcing a layout mid-refresh.
   */
  _alignTopicBar() {
    if (this._alignBarFrame) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    this._alignBarFrame = raf(() => {
      this._alignBarFrame = null;
      const topicBar = document.getElementById('topic-bar');
      const bar = document.getElementById('terminals-tabs');
      if (!topicBar || topicBar.hidden || !bar) return;
      const start = bar.getBoundingClientRect().left + (parseFloat(getComputedStyle(bar).paddingLeft) || 0);
      const indent = Math.round(start - topicBar.getBoundingClientRect().left);
      if (indent > 0 && topicBar.style.getPropertyValue('--topic-bar-indent') !== `${indent}px`) {
        topicBar.style.setProperty('--topic-bar-indent', `${indent}px`);
      }
    });
  }

  /** The open topic: the one the active tab belongs to, if any. */
  _openTopicId() {
    return tabTopics.normalizeTopic(getTerminal(getActiveTerminal())?.topic)?.id || null;
  }

  /**
   * Whose row the sessions bar shows, for _sortTopicRows, which runs before
   * _refreshTopicGroups settles it: the active tab's topic, or NO_TOPIC. An
   * active tab pinned outside any topic leaves the group that was open on
   * screen, as _refreshTopicGroups does.
   * @returns {string}
   */
  _shownTopicKey() {
    const topicId = this._openTopicId();
    if (topicId) return topicId;
    const active = getActiveTerminal();
    const el = active == null ? null : document.querySelector(`#terminals-tabs .terminal-tab[data-id="${active}"]`);
    return el?.classList.contains('pinned-tab') && this._openGroupKey ? this._openGroupKey : NO_TOPIC;
  }

  /** The topic the sessions bar shows, for the + menu: `{ id, name, color }` or null. */
  openTopicInfo() {
    if (!document.body.classList.contains('has-topic-bar') || !this._openGroupKey || this._openGroupKey === NO_TOPIC) return null;
    const topic = this.listTopics().find(tp => tp.id === this._openGroupKey);
    if (!topic) return null;
    const { tabIds: _tabIds, ...stored } = topic;
    return stored;
  }

  /** Open the sessions outside any topic, on the one last used among them. */
  openNoTopic() {
    const bar = document.getElementById('terminals-tabs');
    const loose = Array.from(bar?.querySelectorAll('.terminal-tab') || [])
      .filter(tab => tab.style.display !== 'none' && !tab.classList.contains('pinned-tab') && !tab.classList.contains('in-topic'))
      .map(tab => this._resolveTabId(tab.dataset.id));
    if (!loose.length) return false;
    const remembered = this._topicLastTab?.get(NO_TOPIC);
    this.setActiveTerminal(loose.find(id => String(id) === String(remembered)) ?? loose[0]);
    return true;
  }

  /**
   * Open a topic from its chip: its row comes up in the sessions bar, on the
   * session of it the user was last on, else its pilot, else its first one.
   * The open topic is simply the active tab's, so there is no fold to keep:
   * picking a session outside any topic puts the row away.
   * @returns {boolean} whether the topic exists
   */
  openTopic(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return false;
    if (this._openTopicId() === topicId) return true;
    const shown = (tabId) => {
      const el = document.querySelector(`#terminals-tabs .terminal-tab[data-id="${tabId}"]`);
      return !!el && el.style.display !== 'none';
    };
    const candidates = topic.tabIds.filter(shown);
    const pool = candidates.length ? candidates : topic.tabIds;
    const remembered = this._topicLastTab?.get(topicId);
    this.setActiveTerminal(pool.find(tabId => String(tabId) === String(remembered))
      ?? pool.find(tabId => getTerminal(tabId)?.topicRole === 'pilot')
      ?? pool[0]);
    return true;
  }

  /** A tab dragged over a chip: it will join that topic. A pinned one too: it stays pinned there. */
  _tabDragOverChip(e, label) {
    if (!this._draggedTab || this._draggedGroup) return false;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!label.classList.contains('drop-into')) label.classList.add('drop-into');
    return true;
  }

  _tabDropOnChip(e, label) {
    if (!this._draggedTab || this._draggedGroup) return false;
    e.preventDefault();
    label.classList.remove('drop-into');
    const id = this._resolveTabId(this._draggedTab.dataset.id);
    if (label.dataset.group === 'none') { this.setTabTopic(id, null); return true; }
    const topic = this.listTopics().find(tp => tp.id === label.dataset.topicId);
    if (topic) this.setTabTopic(id, { id: topic.id, name: topic.name, color: topic.color });
    return true;
  }

  /**
   * Write in a group's chip what its sessions are doing: how many there are,
   * then one mark for what matters most (the blinking mark of a tab waiting
   * on the user, red when one failed; else a ring for a result nobody has
   * read; else a dot while one works), read the way the tabs read it
   * (topics.js topicActivity). Only touches the label when that changed,
   * since it runs on every change to the tabs.
   * @param {HTMLElement} label a `.tab-group-label`
   * @param {{ id: string, name: string, tabIds: Array }} topic
   */
  _paintTopicChip(label, topic) {
    const a = tabTopics.topicActivity(terminalsState.get().terminals, topic.tabIds);
    const sig = `${topic.name}|${topic.tabIds.length}|${a.sessions}|${a.waiting}|${a.error}|${a.working}|${a.unread}`;
    if (label.dataset.activity === sig) return;
    label.dataset.activity = sig;
    const count = label.querySelector('.topic-chip-count');
    // Every tab of the group, plain terminals too: what the sessions bar shows.
    if (count) count.textContent = String(topic.tabIds.length);
    // One mark, the one that matters most. The tooltip keeps the count of each.
    const state = label.querySelector('.topic-chip-state');
    if (state) {
      state.innerHTML = a.waiting ? `<span class="topic-state-waiting${a.error ? ' error' : ''}"></span>`
        : a.unread ? '<span class="topic-state-unread"></span>'
          : a.working ? '<span class="topic-state-working"></span>'
            : '';
      state.hidden = !state.innerHTML;
    }
    const summary = [
      t('tabs.topicGroupSessions', { count: a.sessions }),
      a.waiting ? t('tabs.topicGroupWaiting', { count: a.waiting }) : null,
      a.working ? t('tabs.topicGroupWorking', { count: a.working }) : null,
      a.unread ? t('tabs.topicGroupUnread', { count: a.unread }) : null,
    ].filter(Boolean).join(' · ');
    label.title = `${topic.id === NO_TOPIC ? t('topics.noTopicTooltip') : t('tabs.topicGroupTooltip', { name: topic.name })}\n${summary}`;
    label.setAttribute('aria-label', `${topic.name}, ${summary}`);
  }

  /** Repaint every chip from the tabs, on any change to them. */
  _repaintTopicChips() {
    const labels = document.querySelectorAll('#topic-bar .tab-group-label');
    if (!labels.length) return;
    const topicsById = new Map(this.listTopics().map(tp => [tp.id, tp]));
    for (const label of labels) {
      if (label.dataset.group === 'none') {
        const loose = Array.from(document.querySelectorAll('#terminals-tabs .terminal-tab'))
          .filter(tab => tab.style.display !== 'none' && !tab.classList.contains('pinned-tab') && !tab.classList.contains('in-topic'))
          .map(tab => this._resolveTabId(tab.dataset.id));
        this._paintTopicChip(label, { id: NO_TOPIC, name: t('topics.noTopic'), tabIds: loose });
        continue;
      }
      const topic = topicsById.get(label.dataset.topicId);
      if (topic) this._paintTopicChip(label, topic);
    }
  }

  // ── A topic's pilot ──
  // One chat session per topic may pilot it (terminal/topics.js canPilot):
  // the session that plans the topic and opens sessions for its parts, which
  // report back to it (services/PilotReports.js). It leads its row, keeps
  // the topic's name, and stays open while the sessions it runs are.
  //
  // Opt-in, never automatic: a topic has a pilot only when the user ticks it
  // in the new topic dialog or picks "Make this the topic's pilot" in a tab's
  // menu, and "Stop piloting" takes it back. Most topics only group tabs, and
  // a pilot made on its own was a first tab that would no longer close. The
  // one path that pilots without asking is a resumed conversation that
  // piloted its topic before (_restoreSessionTopic): the user opted in then.

  /**
   * Mark a tab as its topic's pilot: bold, set apart from the sessions it runs
   * (terminal.css), and said to assistive tech.
   */
  _markPilot(tab, on) {
    if (tab.classList.contains('topic-pilot') === on) return;
    tab.classList.toggle('topic-pilot', on);
    if (on) tab.setAttribute('aria-description', t('topics.pilot'));
    else tab.removeAttribute('aria-description');
  }

  /**
   * The session that leads a tab in its topic (topics.js leadOf): its name,
   * and whether the topic's pilot gave the tab work since (`yielded`,
   * topics.js ledByAfterMessage), which that pilot then hears the end of
   * first. Null when the topic's pilot leads it, as it leads every other
   * session.
   * @returns {{ name: string, yielded: boolean }|null}
   */
  _leadOf(id) {
    const all = terminalsState.get().terminals;
    const leadId = tabTopics.leadOf(all, id);
    if (leadId == null) return null;
    const by = tabTopics.normalizeLedBy(getTerminal(id)?.ledBy);
    return { name: getTerminal(leadId)?.name || by?.name || '', yielded: !!by?.yielded };
  }

  /**
   * Mark a tab another session of its topic leads: a small arrow before its
   * name (terminal.css), and which session in its tooltip and for assistive
   * tech, saying so when the topic's pilot took the end of its work over.
   * Unmarked once its lead closes or leaves the topic, or the topic loses
   * its pilot: the topic's pilot leads it again.
   * @param {HTMLElement} tab
   * @param {{ name: string, yielded?: boolean }|null} lead
   */
  _markLed(tab, lead) {
    let mark = tab.querySelector('.tab-led-mark');
    if (lead == null) {
      if (!mark) return;
      mark.remove();
      tab.classList.remove('topic-led');
      // A pilot is never led: its own description stays.
      if (!tab.classList.contains('topic-pilot')) tab.removeAttribute('aria-description');
      return;
    }
    const label = t(lead.yielded ? 'topics.ledByYielded' : 'topics.ledBy', { name: lead.name });
    if (!mark) {
      mark = document.createElement('span');
      mark.className = 'tab-led-mark';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '\u21b3';
      tab.querySelector('.tab-name')?.before(mark);
    }
    tab.classList.add('topic-led');
    if (mark.title !== label) mark.title = label;
    tab.setAttribute('aria-description', label);
  }

  /**
   * Redraw the lead marks alone (_markLed), after what changes a tab's lead
   * without redrawing the bar: a tab renamed (a mark names its lead), a lead
   * recorded or taken over (a resume, tab_send), a tab closed. The whole bar
   * redraw (_refreshTopicGroups) draws them too.
   */
  refreshLedMarks() {
    const bar = document.getElementById('terminals-tabs');
    if (!bar) return;
    for (const tab of bar.querySelectorAll('.terminal-tab')) {
      const id = this._resolveTabId(tab.dataset.id);
      this._markLed(tab, tabTopics.normalizeTopic(getTerminal(id)?.topic) ? this._leadOf(id) : null);
    }
  }

  /**
   * Make a tab its topic's pilot. One per topic: the previous pilot stops
   * piloting (_dropPilot), under the name it has.
   *
   * The pilot goes by its topic's name. A custom name, so the AI naming of its
   * next turn does not take it back. A name that was not custom already is
   * marked as locked by piloting (`pilotNameLock`), so that stopping gives it
   * back to the AI naming, and a name the user chose stays theirs. Not on
   * restore: the saved tab comes back under the name it was saved with, and
   * restorePilot puts its lock back.
   * @returns {boolean} whether it is the pilot now
   */
  setTopicPilot(id, { restore = false } = {}) {
    const td = getTerminal(id);
    const topic = tabTopics.normalizeTopic(td?.topic);
    // Only a Claude session in the chat pilots (topics.js canPilot): a plain
    // terminal runs nothing, and the sessions' reports only reach a chat.
    if (!topic || !tabTopics.canPilot(td)) return false;
    for (const tabId of this.listTopics().find(tp => tp.id === topic.id)?.tabIds || []) {
      if (String(tabId) !== String(id) && getTerminal(tabId)?.topicRole === 'pilot') this._dropPilot(tabId, topic.name);
    }
    const lock = !restore && td.topicRole !== 'pilot' && !td.nameCustom;
    updateTerminal(id, { topicRole: 'pilot', ...(lock ? { pilotNameLock: true } : {}) });
    if (!restore) this.updateTerminalTabName(id, topic.name, { custom: true });
    this._refreshTopicGroups();
    if (!restore) require('../../services/TerminalSessionService').saveTerminalSessions();
    return true;
  }

  /**
   * The user's "Stop piloting": the tab becomes a session of its topic like
   * the others. Its name goes back to the AI naming if piloting locked it,
   * its mode toggle comes back (terminal.css reads `.topic-pilot`), and it
   * closes like any tab, since only a pilot waits for its topic's sessions.
   * @returns {boolean} whether it was the pilot
   */
  stopPiloting(id) {
    const td = getTerminal(id);
    if (td?.topicRole !== 'pilot') return false;
    this._dropPilot(id, tabTopics.normalizeTopic(td.topic)?.name);
    // Its sessions owe it nothing any more, nor a pilot made after it.
    require('../../services/PilotReports').settleTopic(tabTopics.normalizeTopic(td.topic)?.id);
    this._refreshTopicGroups();
    require('../../services/TerminalSessionService').saveTerminalSessions();
    return true;
  }

  /**
   * A tab stops piloting, whichever way: Stop piloting, another tab made the
   * pilot, or the tab leaving its topic.
   *
   * - The name lock piloting put on it goes, while it still bears the topic's
   *   name: the AI naming may name it again. A name the user chose, before it
   *   piloted or since, keeps its lock.
   * - Its reports stay on its cards, where the user meets them. Moving them
   *   to a new pilot would hand them to a conversation that never heard of
   *   them, and dropping them would lose what the topic's sessions said. A
   *   held one (decided already, waiting for the pilot's prompt to be
   *   answered) becomes a card to act on again: sent on its own, it would
   *   start a turn of a session that no longer pilots anything, after the
   *   user had moved on. So nothing reaches this conversation without a click.
   * @param {string|number} id
   * @param {string|undefined} topicName the name of the topic it piloted
   * @param {Object} [extra] more to write in the same update (setTabTopic's topic)
   */
  _dropPilot(id, topicName, extra = {}) {
    const td = getTerminal(id);
    if (!td) return;
    const unlock = !!td.pilotNameLock && !!td.nameCustom && !!topicName && td.name === topicName;
    const reports = Array.isArray(td.pilotReports) ? td.pilotReports : null;
    const unheld = reports?.some(r => r?.held) ? reports.map(r => (r?.held ? { ...r, held: false } : r)) : null;
    updateTerminal(id, {
      ...extra,
      topicRole: null,
      pilotNameLock: null,
      ...(unlock ? { nameCustom: false } : {}),
      ...(unheld ? { pilotReports: unheld } : {}),
    });
    // The sessions list keeps the name, as an auto one the next turn may replace.
    if (unlock && td.claudeSessionId) this._setSessionAutoName(td.claudeSessionId, td.name);
  }

  /**
   * Put back what a saved tab held as its topic's pilot: the role, and the
   * reports still waiting on its card (services/PilotReports.js). And for a
   * session opened for a ticket, the ticket it works on, which its pilot's
   * Tickets tab and its reports read (services/TicketSessions.js). And for a
   * session another session of its topic opened, that one, which leads it
   * again once restored too: found by its conversation, since both tabs have
   * new tab ids (topics.js leadOf).
   * @param {string|number} id the restored tab
   * @param {{ topic?: Object, topicRole?: string, pilotReports?: Array, ticketRef?: string, ticketConnectionId?: string, ledBy?: Object }} saved its saved entry
   */
  restorePilot(id, saved) {
    if (!saved || !getTerminal(id)) return;
    if (saved.topic && saved.topicRole === 'pilot' && this.setTopicPilot(id, { restore: true }) && saved.pilotNameLock) {
      updateTerminal(id, { pilotNameLock: true });
    }
    if (Array.isArray(saved.pilotReports) && saved.pilotReports.length) updateTerminal(id, { pilotReports: saved.pilotReports });
    if (typeof saved.ticketRef === 'string' && saved.ticketRef) updateTerminal(id, { ticketRef: saved.ticketRef, ticketConnectionId: saved.ticketConnectionId || null });
    const ledBy = saved.topic && saved.topicRole !== 'pilot' ? tabTopics.normalizeLedBy(saved.ledBy) : null;
    if (ledBy) {
      updateTerminal(id, { ledBy });
      // Its row was drawn as it joined its topic, before it had a lead to mark.
      this._refreshTopicGroups();
    }
  }

  /** A topic's pilot tab id, or null. */
  pilotOf(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    return topic?.tabIds.find(tabId => getTerminal(tabId)?.topicRole === 'pilot') ?? null;
  }

  /** The sessions a pilot still runs, which keep it open (topics.js pilotChildren). */
  pilotChildrenOf(id) {
    return tabTopics.pilotChildren(terminalsState.get().terminals, id);
  }

  /**
   * Tell the user why a pilot stays open, with the one way to close it now:
   * its whole topic, which closes the sessions it runs first (closeTopic).
   * @param {string|number} id - the pilot
   * @param {number} count - its sessions still open, or those of them a
   *   project close would leave behind
   */
  sayPilotStaysOpen(id, count) {
    const td = getTerminal(id);
    const topicId = tabTopics.normalizeTopic(td?.topic)?.id;
    const name = document.querySelector(`.terminal-tab[data-id="${id}"] .tab-name`)?.textContent?.trim() || td?.name || '';
    try {
      require('./Toast').showToast({
        type: 'warning',
        title: t('topics.pilotStaysOpenTitle', { name }),
        message: t('topics.pilotStaysOpen', { count }),
        ...(topicId ? { action: t('topics.closeTitle'), onAction: () => this.confirmCloseTopic(topicId) } : {}),
      });
    } catch (_) { /* no toast container yet */ }
  }

  // ── Dragging a whole group by its chip ──
  // A group moves as one: dropped on a tab outside any group it lands beside
  // it, on another group it lands before or after that whole group, never
  // inside it. Pinned tabs keep their own zone. The panes do not take it:
  // splitting is for one tab.

  _startGroupDrag(e, topicId, label) {
    this._draggedGroup = topicId;
    label.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `topic:${topicId}`);
    for (const tab of this._groupTabEls(topicId)) tab.classList.add('dragging');
  }

  _endGroupDrag() {
    const bar = document.getElementById('terminals-tabs');
    for (const host of [bar, document.getElementById('topic-bar')]) {
      host?.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
      host?.querySelectorAll('.drag-over-left, .drag-over-right').forEach(el => el.classList.remove('drag-over-left', 'drag-over-right'));
    }
    this._draggedGroup = null;
  }

  /** A topic's tab elements, in bar order. */
  _groupTabEls(topicId) {
    const bar = document.getElementById('terminals-tabs');
    return Array.from(bar?.querySelectorAll('.terminal-tab') || [])
      .filter(tab => tabTopics.normalizeTopic(getTerminal(this._resolveTabId(tab.dataset.id))?.topic)?.id === topicId);
  }

  /**
   * Where a dragged group goes when dropped on `el` (a tab or a group label),
   * on its `before` side: the node to insert in front of, `undefined` when
   * the drop is not allowed (pinned, its own group). Another group is
   * stepped over whole.
   */
  _groupDropRef(el, before) {
    if (!this._draggedGroup || this._pinnedOutsideTopics(el)) return undefined;
    // The No topic chip is not a place for a topic.
    if (el.classList.contains('tab-group-label') && el.dataset.group === 'none') return undefined;
    const topicId = el.classList.contains('tab-group-label')
      ? el.dataset.topicId
      : tabTopics.normalizeTopic(getTerminal(this._resolveTabId(el.dataset.id))?.topic)?.id || null;
    if (topicId === this._draggedGroup) return undefined;
    if (!topicId) return before ? el : el.nextSibling;
    const tabs = this._groupTabEls(topicId);
    if (!tabs.length) return undefined;
    return before ? tabs[0] : tabs[tabs.length - 1].nextSibling;
  }

  _groupDragOver(e, el) {
    if (!this._draggedGroup) return false;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const before = e.clientX < rect.left + rect.width / 2;
    if (this._groupDropRef(el, before) === undefined) {
      e.dataTransfer.dropEffect = 'none';
      return true;
    }
    e.dataTransfer.dropEffect = 'move';
    // Read before writing, and skip the write when nothing moved: dragover
    // fires on every pointer move (see the tab handlers above).
    const side = before ? 'drag-over-left' : 'drag-over-right';
    if (!el.classList.contains(side)) {
      el.classList.remove('drag-over-left', 'drag-over-right');
      el.classList.add(side);
    }
    return true;
  }

  _groupDrop(e, el) {
    if (!this._draggedGroup) return false;
    e.preventDefault();
    el.classList.remove('drag-over-left', 'drag-over-right');
    const rect = el.getBoundingClientRect();
    const ref = this._groupDropRef(el, e.clientX < rect.left + rect.width / 2);
    if (ref !== undefined) this._moveGroup(this._draggedGroup, ref);
    return true;
  }

  /** Move a topic's tabs, in their order, in front of `ref` (null: the end). */
  _moveGroup(topicId, ref) {
    const bar = document.getElementById('terminals-tabs');
    const tabs = this._groupTabEls(topicId);
    if (!bar || !tabs.length || tabs.includes(ref)) return false;
    // The labels are redrawn from the tabs: one left in place would be the anchor.
    if (ref?.classList?.contains('tab-group-label') && ref.dataset.topicId === topicId) return false;
    for (const tab of tabs) bar.insertBefore(tab, ref || null);
    this._refreshTopicGroups();
    return true;
  }

  /** The chip's menu: what Chrome's tab group menu offers, minus the window. */
  _showTopicGroupMenu(e, topicId) {
    e.preventDefault();
    e.stopPropagation();
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return;
    const icon = (d) => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
    // Chrome's group menu leads with the colours; the topic palette, named.
    const colorName = (c) => t(`customize.colors.${c === 'purple' ? 'violet' : c}`);
    showContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: t('tabs.topicGroupColor'),
          swatches: tabTopics.COLORS.map(c => ({ id: c, color: c, title: colorName(c), selected: c === topic.color })),
          onPick: (c) => this.recolorTopic(topicId, c),
        },
        { separator: true },
        { label: t('tabs.topicGroupNewSession'), icon: icon('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'), onClick: () => this.newSessionInTopic(topicId) },
        { label: t('tabs.topicGroupRename'), icon: icon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'), onClick: () => this.promptRenameTopic(topicId) },
        { label: t('tabs.topicGroupUngroup'), icon: icon('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'), onClick: () => this.ungroupTopic(topicId) },
        { separator: true },
        { label: t('tabs.topicGroupClose'), danger: true, icon: icon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'), onClick: () => this.confirmCloseTopic(topicId) },
      ],
    });
  }

  /** Every open topic, with the tabs in it. */
  listTopics() {
    return tabTopics.listTopics(terminalsState.get().terminals);
  }

  /** Give a topic another colour from the palette, on every tab that carries it. */
  recolorTopic(topicId, color) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic || !tabTopics.COLORS.includes(color) || topic.color === color) return false;
    for (const tabId of topic.tabIds) {
      const next = tabTopics.normalizeTopic({ ...getTerminal(tabId)?.topic, color });
      if (next) this.setTabTopic(tabId, next);
    }
    return true;
  }

  /**
   * Rename a topic on every tab that carries it. Its colour stays. Its pilot,
   * which goes by the topic's name, follows, unless the user has named it
   * otherwise since.
   */
  renameTopic(topicId, name) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    const next = tabTopics.normalizeTopic({ id: topicId, name, color: topic?.color });
    if (!topic || !next) return false;
    const pilot = topic.tabIds.find(tabId => getTerminal(tabId)?.topicRole === 'pilot');
    const pilotFollows = pilot !== undefined && getTerminal(pilot).name === topic.name;
    for (const tabId of topic.tabIds) this.setTabTopic(tabId, next);
    if (pilotFollows) this.updateTerminalTabName(pilot, next.name, { custom: true });
    return true;
  }

  async promptRenameTopic(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return false;
    const name = await showPrompt({ title: t('topics.renameTitle'), defaultValue: topic.name, placeholder: t('topics.namePlaceholder') });
    return name ? this.renameTopic(topicId, name) : false;
  }

  /** Take every tab out of a topic, which ends it. The sessions stay open. */
  ungroupTopic(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return 0;
    for (const tabId of topic.tabIds) this.setTabTopic(tabId, null);
    this._refreshTopicGroups();
    return topic.tabIds.length;
  }

  /**
   * Close every tab of a topic, which ends the topic. No confirmation here:
   * confirmCloseTopic() asks once for the whole topic.
   * @param {{ closedBy?: string }} [opts] - what closed it, kept in each tab's
   *   trace (see closeTerminal).
   */
  closeTopic(topicId, { closedBy = 'unknown' } = {}) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return 0;
    // A topic can span projects. Closed one by one in the foreground, the last
    // tab of another project would switch the view to that project, now empty:
    // the others go in the background, and the active one, if it is in the
    // topic, last and normally, so its neighbour takes over as usual.
    // The pilot goes last of all: it stays open while a session it runs is.
    const activeId = getActiveTerminal();
    const isActive = (tabId) => String(tabId) === String(activeId);
    const pilot = topic.tabIds.find(tabId => getTerminal(tabId)?.topicRole === 'pilot');
    const others = topic.tabIds.filter(tabId => tabId !== pilot);
    for (const tabId of others) if (!isActive(tabId)) this.closeTerminal(tabId, { background: true, closedBy });
    if (others.some(isActive)) this.closeTerminal(activeId, { closedBy });
    if (pilot !== undefined) this.closeTerminal(pilot, { background: !isActive(pilot), closedBy });
    return topic.tabIds.length;
  }

  /** One confirmation for the whole topic, naming how many sessions still work. */
  async confirmCloseTopic(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    if (!topic) return 0;
    const working = topic.tabIds.filter(tabId => {
      const td = getTerminal(tabId);
      return td && (td.status === 'working' || td.pendingPermission || td.backgroundTasks > 0);
    }).length;
    const message = t('topics.closeMessage', { name: topic.name, count: topic.tabIds.length }) +
      (working ? ` ${t('topics.closeWorking', { count: working })}` : '');
    const confirmed = await showConfirm({ title: t('topics.closeTitle'), message, confirmLabel: t('topics.closeConfirm'), danger: true });
    return confirmed ? this.closeTopic(topicId, { closedBy: 'user' }) : 0;
  }

  /**
   * Open another session in a topic, in the project of its first tab. A tab
   * running in a worktree belongs to its parent project.
   */
  newSessionInTopic(topicId) {
    const topic = this.listTopics().find(tp => tp.id === topicId);
    const td = topic ? getTerminal(topic.tabIds[0]) : null;
    if (!td?.project) return null;
    const projectId = td.parentProjectId || td.project.id;
    const project = projectsState.get().projects.find(p => p.id === projectId) || td.project;
    const { tabIds: _tabIds, ...stored } = topic;
    return this.createTerminal(project, { topic: stored, skipPermissions: getSetting('skipPermissions') });
  }

  /**
   * The open topics, minus the one this tab holds alone: that one ends as the
   * tab leaves it, so its colour is free again.
   */
  _topicsBesides(id) {
    return this.listTopics().filter(tp => !(tp.tabIds.length === 1 && String(tp.tabIds[0]) === String(id)));
  }

  /**
   * Ask for a name and a colour (the first one no open topic uses, offered),
   * then start a topic holding this tab. A chat session the topic is made
   * from may pilot it, when the user ticks it in the dialog (unticked by
   * default): it then becomes its pilot and takes its name. Unticked, the
   * topic only groups tabs and the tab keeps its name and closes as before.
   * @returns {Promise<Object|null>} the topic, or null when dismissed
   */
  async _newTopicFromTab(id) {
    const termData = getTerminal(id);
    if (!termData) return null;
    const picked = await showNewTopicDialog({
      name: termData.name || '',
      color: tabTopics.pickColor(this._topicsBesides(id)),
      canPilot: tabTopics.canPilot(termData),
    });
    const topic = picked ? tabTopics.newTopic(picked.name, picked.color) : null;
    if (!topic || !this.setTabTopic(id, topic)) return null;
    if (picked.pilot === true) this.setTopicPilot(id);
    return tabTopics.normalizeTopic(getTerminal(id)?.topic);
  }

  /**
   * Where a tab sits, as the tab it follows — `null` means "first".
   * Deliberately not a DOM index: the caller captures this to put a
   * *replacement* tab back, so every tab after this one shifts by the time the
   * slot is used and an index would land one place off.
   */
  captureTabSlot(id) {
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (!tab) return null;
    return {
      afterId: tab.previousElementSibling?.dataset.id || null,
      pinned: tab.classList.contains('pinned-tab'),
    };
  }

  /** Move a tab back into a slot returned by captureTabSlot(). */
  restoreTabSlot(id, slot) {
    if (!slot) return;
    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = tabsContainer?.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (!tab) return;

    // The pinned zone is a cluster at the head of the bar, so an unpinned tab
    // dropped inside it would break that invariant — and setTabPinned() anchors
    // on the last pinned tab, so it would mis-place the next pin too. Re-pin
    // first, then place: setTabPinned() only moves the tab to the end of the
    // zone, the insert below puts it back in its own slot.
    if (slot.pinned && !tab.classList.contains('pinned-tab')) this.setTabPinned(id, true);

    const anchor = slot.afterId
      ? tabsContainer.querySelector(`.terminal-tab[data-id="${slot.afterId}"]`)
      : null;
    // The tab it followed is gone: leave the new tab where it was appended
    // rather than guessing at a slot that no longer exists.
    if (slot.afterId && !anchor) return;
    tabsContainer.insertBefore(tab, anchor ? anchor.nextSibling : tabsContainer.firstChild);
    this._refreshTopicGroups();
  }

  /**
   * The split entries of a tab's menu. On a tab that cannot share the screen
   * they stay listed but disabled, with the reason as their tooltip, so the
   * action does not just do nothing.
   */
  _splitMenuItems(id) {
    const self = this;
    const check = this._canSplitTab(id);
    const reason = check.ok ? undefined : t(check.reasonKey);
    const { SPLIT_SHORTCUTS } = require('./terminal/keyBindings');
    const bound = getSetting('shortcuts') || {};
    const shortcutOf = (key) => bound[key] || SPLIT_SHORTCUTS[key];
    const items = [
      {
        label: t('tabs.openRight'),
        shortcut: shortcutOf('splitRight'),
        icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>',
        disabled: !check.ok,
        title: reason,
        onClick: () => self.splitTab(id, 'right')
      },
      {
        label: t('tabs.openBelow'),
        shortcut: shortcutOf('splitDown'),
        icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="12" x2="21" y2="12"/></svg>',
        disabled: !check.ok,
        title: reason,
        onClick: () => self.splitTab(id, 'bottom')
      }
    ];
    if (this._split.isInLayout(id)) {
      items.push(
        {
          label: t('tabs.removeFromSplit'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/><path d="m15 10 4 4m0-4-4 4"/></svg>',
          onClick: () => self._split.detach(id)
        },
        {
          label: t('tabs.exitSplit'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/></svg>',
          onClick: () => self._split.exitSplit(id)
        }
      );
    }
    return items;
  }

  _showTabContextMenu(e, id) {
    const self = this;
    e.preventDefault();
    e.stopPropagation();

    const tabsContainer = document.getElementById('terminals-tabs');
    // Only act on tabs belonging to the same project as the target tab and,
    // with topics, to the group the sessions bar shows: its topic, or the
    // sessions outside any. Pinned tabs outside topics show with every group.
    const termData = getTerminal(id);
    const thisProjectId = termData?.project?.id;
    const thisTab = tabsContainer.querySelector(`.terminal-tab[data-id="${id}"]`);
    const groupOf = (tab) => self._pinnedOutsideTopics(tab) ? null
      : (tabTopics.normalizeTopic(getTerminal(self._resolveTabId(tab.dataset.id))?.topic)?.id || NO_TOPIC);
    const grouped = document.body.classList.contains('has-topic-bar');
    const ownGroup = (thisTab && groupOf(thisTab)) || self._openGroupKey || NO_TOPIC;
    const allTabs = Array.from(tabsContainer.querySelectorAll('.terminal-tab'))
      .filter(tab => getTerminal(tab.dataset.id)?.project?.id === thisProjectId)
      .filter(tab => !grouped || self._pinnedOutsideTopics(tab) || groupOf(tab) === ownGroup);
    const thisIndex = allTabs.indexOf(thisTab);
    const tabsToLeft = thisIndex > 0 ? allTabs.slice(0, thisIndex) : [];
    const tabsToRight = allTabs.slice(thisIndex + 1);

    // Bulk close actions spare pinned tabs, like a browser's do
    const isPinnedEl = (el) => el.classList.contains('pinned-tab');
    const closableOthers = allTabs.filter(tab => tab !== thisTab && !isPinnedEl(tab));
    const closableLeft = tabsToLeft.filter(tab => !isPinnedEl(tab));
    const closableRight = tabsToRight.filter(tab => !isPinnedEl(tab));
    const closableAll = allTabs.filter(tab => !isPinnedEl(tab));
    const isPinned = !!termData?.pinned;

    const projectOf = (td) => td?.parentProjectId || td?.project?.id || null;
    const topicItems = tabTopics.topicMenuItems(termData, self.listTopics(), {
      t,
      onMove: (topic) => self.setTabTopic(id, topic),
      onNew: () => self._newTopicFromTab(id),
      onRemove: () => self.setTabTopic(id, null),
      onPilot: () => self.setTopicPilot(id),
      onStopPilot: () => self.stopPiloting(id),
      inProject: (topic) => topic.tabIds.some(tabId => projectOf(getTerminal(tabId)) === projectOf(termData)),
    });

    showContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: isPinned ? t('tabs.unpin') : t('tabs.pin'),
          icon: isPinned
            ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76A2 2 0 0 1 7.89 12.55L6.65 13.17A2 2 0 0 0 5.55 14.96V16a1 1 0 0 0 1 1h11"/></svg>'
            : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M15 9.34V6a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1v3.34a2 2 0 0 1-1.11 1.79l-1.24.62A2 2 0 0 0 5.55 13.55V15a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-1.45a2 2 0 0 0-1.11-1.79l-1.24-.62A2 2 0 0 1 15 9.34Z"/></svg>',
          onClick: () => self.setTabPinned(id, !isPinned)
        },
        {
          label: t('tabs.rename'),
          shortcut: 'Double-click',
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>',
          onClick: () => self._startRenameTab(id)
        },
        ...(topicItems.length ? [{ separator: true }, ...topicItems] : []),
        ...self._waitMenuItems(id),
        { separator: true },
        ...self._splitMenuItems(id),
        { separator: true },
        {
          label: t('tabs.close'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
          onClick: () => self.closeTerminal(id, { closedBy: 'user' })
        },
        {
          label: t('tabs.closeOthers'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
          disabled: closableOthers.length === 0,
          onClick: () => {
            self.closeTabs(closableOthers.map(tab => tab.dataset.id), { closedBy: 'user' });
          }
        },
        {
          label: t('tabs.closeToLeft'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
          disabled: closableLeft.length === 0,
          onClick: () => {
            self.closeTabs(closableLeft.map(tab => tab.dataset.id), { closedBy: 'user' });
          }
        },
        {
          label: t('tabs.closeToRight'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
          disabled: closableRight.length === 0,
          onClick: () => {
            self.closeTabs(closableRight.map(tab => tab.dataset.id), { closedBy: 'user' });
          }
        },
        { separator: true },
        {
          label: t('tabs.closeAll'),
          icon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
          disabled: closableAll.length === 0,
          onClick: () => {
            self.closeTabs(closableAll.map(tab => tab.dataset.id), { closedBy: 'user' });
          }
        }
      ]
    });
  }

  // ── Active terminal ──

  setActiveTerminal(id) {
    const prevActiveId = getActiveTerminal();
    const prevTermData = prevActiveId ? getTerminal(prevActiveId) : null;
    const prevProjectId = prevTermData?.project?.id;

    if (prevTermData && prevTermData.terminal && prevActiveId !== id) {
      try { prevTermData.terminal.blur(); } catch (e) {}
    }

    // In a split view, a tab that is not on screen takes the focused pane.
    this._split.willActivate(id, prevActiveId);
    setActiveTerminalState(id);
    document.querySelectorAll('.terminal-tab').forEach(t => t.classList.toggle('active', t.dataset.id == id));
    // Its topic's row comes up (Ctrl+Tab, a notification, Control Tower, a
    // chip), on this session next time the chip is clicked.
    const reachedEl = document.querySelector(`#terminals-tabs .terminal-tab[data-id="${id}"]`);
    const pinned = !!reachedEl && this._pinnedOutsideTopics(reachedEl);
    const reached = pinned ? null : tabTopics.normalizeTopic(getTerminal(id)?.topic);
    if (!pinned) (this._topicLastTab ||= new Map()).set(reached?.id || NO_TOPIC, id);
    if (!pinned && (reached?.id || NO_TOPIC) !== (this._openGroupKey || NO_TOPIC)) this._refreshTopicGroups();
    // In view: a session added at the end of a long topic, or reached from a
    // notification, used to open off the edge of the bar.
    this._strip.reveal();
    document.querySelectorAll('.terminal-wrapper').forEach(w => {
      const isActive = w.dataset.id == id;
      w.classList.toggle('active', isActive);
      w.style.removeProperty('display');
    });
    this._split.apply();
    const termData = getTerminal(id);
    if (termData) {
      if (termData.mode === 'chat') {
        if (termData.chatView) {
          termData.chatView.focus();
        }
      } else if (termData.type !== 'file' && termData.terminal && termData.fitAddon) {
        // Guarded: a mode switch whose PTY failed to spawn leaves the tab in
        // terminal mode with no xterm attached, and an unguarded fit() there
        // threw on every later click on the tab — taking the rest of the click
        // handler, including the mode toggle, down with it.
        termData.fitAddon.fit();
        termData.terminal.focus();
      }

      const newProjectId = termData.project?.id;
      if (prevProjectId !== newProjectId) {
        if (newProjectId) heartbeat(newProjectId, 'terminal');
      }

      if (newProjectId) {
        if (!this._tabActivationHistory.has(newProjectId)) {
          this._tabActivationHistory.set(newProjectId, []);
        }
        const history = this._tabActivationHistory.get(newProjectId);
        if (history[history.length - 1] !== id) {
          history.push(id);
          if (history.length > 50) history.shift();
        }
      }

      // Opening the tab is reading the error or the result. A pending answer
      // stays flagged: looking at the question does not answer it.
      if (prevActiveId !== id && (termData.attention === 'error' || termData.attention === 'result')) {
        this.setTerminalAttention(id, null);
      }

      if (this._callbacks.onActiveTerminalChange) {
        this._callbacks.onActiveTerminalChange(id, termData);
      }
    }
  }

  // ── Terminal cleanup ──

  _cleanupTerminalResources(termData) {
    if (!termData) return;

    if (termData.handlers) {
      if (termData.handlers.unregister) {
        termData.handlers.unregister();
      }
      if (termData.handlers.unsubscribeData) {
        termData.handlers.unsubscribeData();
      }
      if (termData.handlers.unsubscribeExit) {
        termData.handlers.unsubscribeExit();
      }
    }

    if (termData.resizeObserver) {
      termData.resizeObserver.disconnect();
    }

    if (termData.terminal && termData.terminal._blurListener) {
      window.removeEventListener('blur', termData.terminal._blurListener);
      termData.terminal._blurListener = null;
    }

    if (termData.terminal && termData.terminal._selectionTracker) {
      termData.terminal._selectionTracker.dispose();
      termData.terminal._selectionTracker = null;
    }

    if (termData.terminal) {
      termData.terminal.dispose();
    }
  }

  // ── Close terminal ──

  /**
   * Ask before a tab's × throws away a running session.
   *
   * Only the per-tab close button routes through here. Tabs are also closed by
   * a PTY exiting, by closing their project, and by the bulk context-menu
   * actions — those either are not a user gesture at all or have already asked
   * once for the whole batch, so putting the prompt in closeTerminal() would
   * fire it twice (or N times) for a single decision.
   *
   * The dialog carries a "remember my choice" checkbox, which only takes effect
   * on confirm: remembering a *cancel* would mean a × that never closes
   * anything. Turning it back on lives in Settings → Claude → Terminal.
   *
   * @param {string} id - Terminal id
   * @param {Function} close - Performs the real close once confirmed
   */
  async _confirmCloseTab(id, close) {
    // Said before asking: confirming a close that is then refused asks for nothing.
    const children = this.pilotChildrenOf(id);
    if (children.length) {
      this.sayPilotStaysOpen(id, children.length);
      return;
    }
    if (getSetting('confirmCloseTab') === false) {
      close();
      return;
    }

    // The dialog is modal, so a × click on another tab while it is up would
    // stack a second overlay that Escape/Enter then answers at the same time.
    if (this._closeConfirmOpen) return;

    // Read the label off the tab rather than termData.name: a renamed tab (or
    // one titled from Claude's output) only has its current name in the DOM.
    const tabName = document.querySelector(`.terminal-tab[data-id="${id}"] .tab-name`)?.textContent?.trim()
      || getTerminal(id)?.name
      || '';

    this._closeConfirmOpen = true;
    let confirmed = false;
    let remember = false;
    try {
      const answer = await showConfirm({
        title: t('tabs.closeTabTitle', { name: tabName }),
        message: t('tabs.closeTabMessage'),
        confirmLabel: t('tabs.close'),
        rememberLabel: t('tabs.closeTabRemember'),
        danger: true
      });
      confirmed = answer.confirmed;
      remember = answer.remember;
    } finally {
      this._closeConfirmOpen = false;
    }

    if (confirmed && remember) setSetting('confirmCloseTab', false);

    if (!confirmed) return;
    // The tab can be gone by the time the user answers (PTY exit, project close).
    if (!getTerminal(id)) return;
    close();
  }

  /**
   * @param {{ background?: boolean, closedBy?: string }} [opts] - `background`:
   *   closed by an agent (tab_close). Closing a tab the user is not on then
   *   leaves the active tab and the shown project alone. `closedBy`: what
   *   closed it, kept in the tab's trace so `tab_status` and the waits can say
   *   it instead of `Tab not found`. Only the user's own gestures pass 'user';
   *   left out, the close is recorded as 'unknown'.
   * @returns {boolean} false when the tab stays open: a pilot whose sessions
   *   are still open (pilotChildrenOf), whoever asked. The user is told why.
   */
  closeTerminal(id, { background = false, closedBy = 'unknown' } = {}) {
    const termData = getTerminal(id);
    // A pilot outlives the sessions it runs, which would otherwise report to
    // no one. What ends a tab whatever anyone wants still ends it: its process
    // exited, it did not resume, its project is gone.
    if (!PILOT_CLOSES_ANYWAY.has(closedBy)) {
      const children = this.pilotChildrenOf(id);
      if (children.length) {
        if (closedBy === 'user') this.sayPilotStaysOpen(id, children.length);
        return false;
      }
    }
    // Its topic outlives the tab: resuming the conversation puts it back there.
    this._rememberSessionTopic(termData);
    const wasActive = String(getActiveTerminal()) === String(id);
    const closedProjectIndex = termData?.projectIndex;
    const closedProjectPath = termData?.project?.path;
    const closedProjectId = termData?.project?.id;

    if (termData && termData.type && this._typeConsoleIds.has(`${termData.type}-${closedProjectIndex}`)) {
      this._closeTypeConsole(id, closedProjectIndex, termData.type, { closedBy });
      return true;
    }

    clearOutputSilenceTimer(id);
    this._cancelScheduledReady(id);
    this._postEnterExtended.delete(id);
    this._postSpinnerExtended.delete(id);
    const safetyTimeout = this._loadingTimeouts.get(id);
    if (safetyTimeout) {
      clearTimeout(safetyTimeout);
      this._loadingTimeouts.delete(id);
    }
    this._terminalSubstatus.delete(id);
    this._programStatus.delete(id);
    this._lastTerminalData.delete(id);
    this._terminalContext.delete(id);
    this._errorOverlays.delete(closedProjectIndex);
    this._remoteTabs.detach(id);
    // Read while the tab is still in the bar: closing the tab on screen keeps
    // the user in its group.
    const closingGroup = wasActive ? this._closingGroup(id, termData) : null;
    // Asked before the tab leaves the state: the pane beside it takes the focus
    // only if it was the focused one.
    const splitSuccessor = this._split.removeTab(id);

    if (termData && termData.mode === 'chat') {
      if (termData.chatView) {
        termData.chatView.destroy();
      }
      removeTerminal(id, { closedBy });
    } else if (termData && termData.type === 'file') {
      if (termData.mdCleanup) termData.mdCleanup();
      if (termData.viewerCleanup) termData.viewerCleanup();
      removeTerminal(id, { closedBy });
    } else {
      // Not `id`: a tab that switched out of chat mode owns a PTY under a
      // different key, and killing `id` there would leave `claude` running.
      this._api.terminal.kill({ id: ptyIdOf(termData, id) });
      this._cleanupTerminalResources(termData);
      removeTerminal(id, { closedBy });
    }
    document.querySelector(`.terminal-tab[data-id="${id}"]`)?.remove();
    document.querySelector(`.terminal-wrapper[data-id="${id}"]`)?.remove();
    // The sessions it led are the topic's pilot's again: unmarked.
    this.refreshLedMarks();

    let sameProjectTerminalId = null;
    if (closedProjectId) {
      const history = this._tabActivationHistory.get(closedProjectId);
      if (history) {
        for (let i = history.length - 1; i >= 0; i--) {
          const candidateId = history[i];
          if (candidateId === id) continue;
          if (!getTerminal(candidateId)) continue;
          sameProjectTerminalId = candidateId;
          break;
        }

        const pruned = history.filter(hId => hId !== id);
        if (pruned.length === 0) {
          this._tabActivationHistory.delete(closedProjectId);
        } else {
          this._tabActivationHistory.set(closedProjectId, pruned);
        }
      }
    }

    if (!sameProjectTerminalId && closedProjectPath) {
      const terminals = terminalsState.get().terminals;
      terminals.forEach((td, termId) => {
        if (!sameProjectTerminalId && sameProject(td.project, termData.project)) {
          sameProjectTerminalId = termId;
        }
      });
    }

    // In a split view the next tab is the one on screen, not the last one used:
    // that one may be hidden, and would take the closed pane's place.
    const splitNext = splitSuccessor != null && getTerminal(splitSuccessor) ? splitSuccessor : null;
    if (splitNext != null) sameProjectTerminalId = splitNext;

    // Out of a split view, the tab on screen closing hands over inside its
    // group: its topic's tab last used, else its pilot, else the tab beside it
    // (topics.js successorInGroup). The project's last used tab, which may sit
    // in another topic, only once nothing of the group is left.
    const inGroup = splitNext == null && closingGroup ? tabTopics.successorInGroup(closingGroup) : null;
    const nextId = inGroup ?? sameProjectTerminalId;

    if (!sameProjectTerminalId && closedProjectId) {
      stopProject(closedProjectId);
    }

    if (background && !wasActive) {
      // Only the bar changes: the closed tab was never on screen.
      this.filterByProject(projectsState.get().selectedProjectFilter);
    } else if (nextId != null) {
      this.setActiveTerminal(nextId);
      const selectedFilter = projectsState.get().selectedProjectFilter;
      this.filterByProject(selectedFilter);
    } else if (closedProjectIndex !== null && closedProjectIndex !== undefined) {
      projectsState.setProp('selectedProjectFilter', closedProjectIndex);
      this.filterByProject(closedProjectIndex);
    } else {
      const selectedFilter = projectsState.get().selectedProjectFilter;
      this.filterByProject(selectedFilter);
    }

    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();
    return true;
  }

  /**
   * Close several tabs at once, the pilots last: a pilot whose sessions close
   * in the same batch closes too, one whose sessions stay open stays open.
   * @param {Array<string|number>} ids
   * @param {{ background?: boolean, closedBy?: string }} [opts] - as closeTerminal
   */
  closeTabs(ids, opts) {
    const isPilot = (tabId) => getTerminal(this._resolveTabId(tabId) ?? tabId)?.topicRole === 'pilot';
    for (const tabId of [...ids.filter(x => !isPilot(x)), ...ids.filter(isPilot)]) this.closeTerminal(tabId, opts);
  }

  /**
   * The group of a tab about to close, read while it is still in the bar, for
   * successorInGroup: the group's other tabs shown, the ones beside it, its
   * pilot, the project's activation history. Null without a topics bar (no
   * topic anywhere: the project's last used tab is the group's) and for a
   * pinned tab outside any topic, which sits in no group.
   * @returns {{ candidates: Array, history: Array, pilot: *, after: *, before: * }|null}
   */
  _closingGroup(id, termData) {
    if (!document.body.classList.contains('has-topic-bar')) return null;
    const bar = document.getElementById('terminals-tabs');
    const el = bar?.querySelector(`.terminal-tab[data-id="${id}"]`);
    if (!el || this._pinnedOutsideTopics(el)) return null;
    const keyOf = (td) => tabTopics.normalizeTopic(td?.topic)?.id || NO_TOPIC;
    const key = keyOf(termData);
    const tabs = Array.from(bar.querySelectorAll('.terminal-tab'));
    const at = tabs.indexOf(el);
    const inGroup = (tab) => tab !== el && tab.style.display !== 'none' && !this._pinnedOutsideTopics(tab)
      && keyOf(getTerminal(this._resolveTabId(tab.dataset.id))) === key;
    const idOf = (tab) => (tab ? this._resolveTabId(tab.dataset.id) : null);
    const candidates = tabs.filter(inGroup).map(idOf);
    return {
      candidates,
      history: this._tabActivationHistory.get(termData?.project?.id) || [],
      pilot: key === NO_TOPIC ? null : (candidates.find(c => getTerminal(c)?.topicRole === 'pilot') ?? null),
      after: idOf(tabs.slice(at + 1).find(inGroup)),
      before: idOf(tabs.slice(0, at).reverse().find(inGroup)),
    };
  }

  /**
   * Make file paths printed in a terminal clickable. A click opens the file in
   * the Files screen; relative paths resolve against the tab's cwd.
   * @param {import('@xterm/xterm').Terminal} terminal
   * @param {number|string} id - key of the tab in terminalsState
   * @param {Object} project
   */
  _registerFileLinks(terminal, id, project) {
    try {
      registerFileLinks(terminal, {
        getCwd: () => getTerminal(id)?.cwd || project?.path || null,
        onOpen: (filePath, info) => this._callbacks.onOpenFile?.(filePath, { project, ...info }),
        onOpenUrl: (url) => this._api.dialog.openExternal(url),
      });
    } catch (err) {
      console.warn('File links unavailable for this terminal:', err);
    }
  }

  /**
   * Resolve the lazily-loaded emulator, or degrade.
   *
   * A load that fails leaves nothing able to draw a terminal, so the caller has
   * to bail out — and if it already spawned a PTY, that PTY has to go with it
   * rather than linger with no window attached to it. The user is told once,
   * through a toast rather than a desktop notification: this happens while they
   * are looking at the app, and showNotification() suppresses itself when the
   * window has focus.
   *
   * @param {Promise<{Terminal: Function, FitAddon: Function}>} promise
   * @param {number|string|null} [ptyId] - PTY to kill if the load failed
   * @returns {Promise<{Terminal: Function, FitAddon: Function}|null>}
   */
  async _awaitXterm(promise, ptyId = null) {
    try {
      return await promise;
    } catch (err) {
      console.error('Failed to load the terminal emulator:', err);
      if (ptyId !== null && ptyId !== undefined) {
        try {
          this._api.terminal.kill({ id: ptyId });
        } catch (e) {
          // Already gone, or main refused it — nothing left to clean up here.
        }
      }
      try {
        require('./Toast').showError(t('terminals.createError'));
      } catch (e) {
        // A toast that cannot be raised must not take the caller down with it.
      }
      return null;
    }
  }

  // ── Create terminal ──

  /**
   * Open a Claude terminal running one terminal-only slash command, for a chat
   * tab that could not run it (see src/shared/terminal-commands.js).
   *
   * @param {Object} project - the chat tab's project, its cwd included
   * @param {{ command: string, accountId: string|null }} handoff - the command
   *   as typed, and the account the conversation runs on
   * @returns {Promise<number|null>} the new terminal's id
   */
  _runCommandInTerminal(project, { command, accountId }) {
    return this.createTerminal(project, {
      runClaude: true,
      claudeCommand: command,
      accountId,
      name: command.split(/\s+/)[0]
    });
  }

  async createTerminal(project, options = {}) {
    // A session opened inside a topic: create it, then file it. Every creation
    // path below returns the tab id, so the topic is set in one place.
    if (options.topic) {
      const { topic, ledBy, ...rest } = options;
      const id = await this.createTerminal(project, rest);
      // Led by the session of the topic that opened it (topics.js leadOf):
      // recorded before it joins, so its row is drawn with it marked.
      const by = tabTopics.normalizeLedBy(ledBy);
      if (id != null && by) updateTerminal(id, { ledBy: by });
      if (id != null) this.setTabTopic(id, topic);
      return id;
    }
    const { skipPermissions = false, runClaude = true, name: customName = null, nameCustom = false, mode: explicitMode = null, cwd: overrideCwd = null, initialPrompt = null, initialImages = null, initialModel = null, initialEffort = null, onSessionStart = null, resumeSessionId = null, systemPrompt = null, tabTag = null, claudeCommand = null, accountId: accountOverride, draftPrompt = null, initialTickets = null, background = false, teleportSessionId = null } = options;

    // A command handed over from the chat needs the CLI's own terminal UI,
    // which is the whole reason it could not run in the chat. So does a
    // claude.ai session coming over: the Agent SDK has no teleport option,
    // and the CLI's refusals (uncommitted changes, another repository) read
    // as it words them. The tab moves to the chat view once the local copy
    // exists (_followTeleport).
    const mode = (claudeCommand || teleportSessionId) ? 'terminal' : (explicitMode || (runClaude ? (getSetting('defaultTerminalMode') || 'terminal') : 'terminal'));

    // A remote (SSH) project's terminals and chats both run on its host:
    // main resolves the project URI, so nothing here is refused.
    const remoteSessionKey = this._remoteSessionKey(project, options.remoteSessionKey);

    if (mode === 'chat' && runClaude) {
      const chatProject = overrideCwd ? { ...project, path: overrideCwd } : project;
      return this._createChatTerminal(chatProject, { skipPermissions, name: customName, nameCustom, parentProjectId: overrideCwd ? project.id : null, resumeSessionId, initialPrompt, initialImages, initialModel, initialEffort, onSessionStart, systemPrompt, tabTag, draftPrompt, initialTickets, background });
    }

    // Started before the PTY spawn rather than after it: on the first terminal
    // of a session both take a few hundred ms and neither needs the other.
    const xtermPromise = loadXterm();

    // The transcripts already there, before the CLI can write the teleported
    // copy: whatever appears after this is a candidate (terminal/teleportLink).
    const teleportKnown = teleportSessionId ? await snapshotLocalSessions(this._api, overrideCwd || project.path) : null;

    const result = await this._api.terminal.create({
      cwd: overrideCwd || project.path,
      runClaude,
      skipPermissions,
      // Only an explicit binding is sent: unbound projects run against the
      // machine-wide login, which is what keeps `claude /login` capturable.
      // A chat tab handing a command over passes the account its conversation
      // runs on, which an account switch can have moved off the binding.
      accountId: accountOverride !== undefined ? accountOverride : getProjectAccount(project.id),
      // Attribution for the output capture and the terminal_exit_code triggers.
      // A worktree tab keeps the parent's id — that is the project the capture
      // log is keyed by and the one a trigger is scoped to.
      projectId: project.id,
      projectPath: project.path,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(remoteSessionKey ? { sessionKey: remoteSessionKey } : {}),
      ...(claudeCommand ? { claudeCommand } : {}),
      ...(teleportSessionId ? { teleportSessionId } : {})
    });

    let id;
    if (result && typeof result === 'object' && 'success' in result) {
      if (!result.success) {
        console.error('Failed to create terminal:', result.error);
        if (this._callbacks.onNotification) {
          this._callbacks.onNotification('info', result.error || t('terminals.createError'), null);
        }
        return null;
      }
      id = result.id;
    } else {
      id = result;
    }

    const xterm = await this._awaitXterm(xtermPromise, id);
    if (!xterm) return null;
    const { Terminal, FitAddon } = xterm;

    const terminalThemeId = getSetting('terminalTheme') || 'claude';
    const terminal = new Terminal({
      theme: getTerminalTheme(terminalThemeId),
      fontFamily: TERMINAL_FONTS.claude.fontFamily,
      fontSize: getSetting('terminalFontSize') || TERMINAL_FONTS.claude.fontSize,
      cursorBlink: true,
      scrollback: 5000
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    const projectIndex = getProjectIndex(project.id);
    const isBasicTerminal = !runClaude;
    const tabName = customName || project.name;
    const initialStatus = isBasicTerminal ? 'ready' : 'loading';
    const nowIso = new Date().toISOString();
    const tabId = generateTabId(project.id);
    const termData = {
      terminal,
      fitAddon,
      project,
      projectIndex,
      name: tabName,
      nameCustom: !!(customName && nameCustom),
      status: initialStatus,
      inputBuffer: '',
      isBasic: isBasicTerminal,
      mode: 'terminal',
      cwd: overrideCwd || project.path,
      tabId,
      createdAt: nowIso,
      lastActivityAt: nowIso,
      ...(resumeSessionId ? { claudeSessionId: resumeSessionId } : {}),
      ...(initialPrompt ? { pendingPrompt: initialPrompt } : {}),
      ...(overrideCwd ? { parentProjectId: project.id } : {}),
      ...(remoteSessionKey ? { remoteSessionKey } : {}),
      ...(teleportSessionId ? { teleport: { cloudId: teleportSessionId, linked: false } } : {})
    };

    addTerminal(id, termData, { activate: !background });

    heartbeat(project.id, 'terminal');

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    const isWorktreeTab = !!(overrideCwd && overrideCwd !== project.path);
    tab.className = `terminal-tab status-${initialStatus}${isBasicTerminal ? ' basic-terminal' : ''}${isWorktreeTab ? ' worktree-tab' : ''}`;
    tab.dataset.id = id;
    tab.tabIndex = 0;
    tab.setAttribute('role', 'tab');
    // A teleport tab's toggle waits for the local copy: before it exists the
    // replayed conversation lives only in the CLI a switch would kill.
    const modeToggleHtml = !isBasicTerminal ? `
    <button class="tab-mode-toggle${teleportSessionId ? ' is-waiting' : ''}"${teleportSessionId ? ' aria-disabled="true"' : ''} title="${escapeHtml(teleportSessionId ? t('cloudSessions.toggleWaiting') : t('chat.switchToChat'))}">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>
    </button>` : '';
    const worktreeIconHtml = isWorktreeTab ? `<span class="tab-worktree-icon" title="Worktree"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4" cy="4" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><path d="M4 5.5v5M5.5 4h5M12 5.5v2.5a2 2 0 01-2 2H7"/></svg></span>` : '';

    tab.innerHTML = `
    <span class="status-dot"></span>
    ${worktreeIconHtml}
    <span class="tab-name">${escapeHtml(tabName)}</span>
    ${modeToggleHtml}
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper';
    wrapper.dataset.id = id;
    container.appendChild(wrapper);

    // Not over a teleport: before Claude's prompt is up, `--teleport` prints
    // its own progress, and its refusal of a dirty working tree or of a
    // checkout of another repository, which the overlay would hide for up to
    // its 30 s.
    if (!isBasicTerminal && !teleportSessionId) {
      const overlay = document.createElement('div');
      overlay.className = 'terminal-loading-overlay';
      overlay.innerHTML = `
      <div class="terminal-loading-spinner"></div>
      <div class="terminal-loading-text">${escapeHtml(t('terminals.loading'))}</div>
      <div class="terminal-loading-hint">${escapeHtml(t('terminals.loadingHint'))}</div>`;
      wrapper.appendChild(overlay);
      const self = this;
      this._loadingTimeouts.set(id, setTimeout(() => {
        self._loadingTimeouts.delete(id);
        self._dismissLoadingOverlay(id);
        const td = getTerminal(id);
        if (td && td.status === 'loading') {
          self.updateTerminalStatus(id, 'ready');
        }
      }, 30000));
    }

    document.getElementById('empty-terminals').style.display = 'none';
    if (remoteSessionKey) this._remoteTabs.attach(id, { project, tabEl: tab, wrapperEl: wrapper, isClaude: !isBasicTerminal });

    terminal.open(wrapper);
    attachWebglAddon(terminal, { enabled: getSetting('terminalWebglRenderer') !== false });
    registerOsc52Handler(terminal);
    this._registerFileLinks(terminal, id, project);
    setTimeout(() => {
      const fitContainer = wrapper.closest('.terminal-wrapper') || wrapper;
      if (fitContainer.offsetWidth > 0 && fitContainer.offsetHeight > 0) {
        fitAddon.fit();
      } else {
        requestAnimationFrame(() => fitAddon.fit());
      }
    }, 100);
    // An agent opening a tab over MCP leaves the user on theirs: the new tab
    // shows up in the bar, its status dot and attention flag do the talking.
    if (!background) this.setActiveTerminal(id);

    this._bindTerminalInput(wrapper, terminal, id);

    terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, id, 'terminal-input'));

    let promptSent = false;
    const self = this;
    this._attachProgramStatus(id, terminal, title => {
      self._handleClaudeTitleChange(id, title, initialPrompt ? {
        onPendingPrompt: () => {
          const td = getTerminal(id);
          if (td && td.pendingPrompt && !promptSent) {
            promptSent = true;
            setTimeout(() => {
              self._api.terminal.input({ id, data: td.pendingPrompt + '\r' });
              updateTerminal(id, { pendingPrompt: null });
              self._postEnterExtended.add(id);
              self._cancelScheduledReady(id);
              self.updateTerminalStatus(id, 'working');
            }, 500);
            return true;
          }
          return false;
        }
      } : undefined);
    });

    this._registerTerminalHandler(id,
      (data) => {
        terminal.write(data.data);
        resetOutputSilenceTimer(id);
        const td = getTerminal(id);
        if (td?.project?.id) heartbeat(td.project.id, 'terminal');
      },
      remoteSessionKey
        ? (data) => { self._remoteTabs.onExit(id, data); self.closeTerminal(id, { closedBy: 'exit' }); }
        : () => self.closeTerminal(id, { closedBy: 'exit' })
    );

    const storedTermData = getTerminal(id);
    if (storedTermData) {
      storedTermData.handlers = { unregister: () => self._unregisterTerminalHandler(id) };
    }

    if (resumeSessionId && remoteSessionKey) {
      // A remote tab counts from its host being connected, not from the
      // spawn: a ProxyJump handshake alone can take most of 20 s.
      this._remoteTabs.armResumeWatchdog(id, {
        delayMs: 20000,
        hasOutput: () => (getTerminal(id)?.terminal?.buffer?.active?.length || 0) > 1,
        onStale: () => {
          console.warn(`[TerminalManager] Resume watchdog fired for remote terminal ${id} (session ${resumeSessionId}), starting fresh`);
          self.closeTerminal(id, { closedBy: 'resume-failed' });
          self.createTerminal(project, {
            runClaude,
            cwd: overrideCwd || project.path,
            skipPermissions,
            name: customName,
            mode: explicitMode,
            initialPrompt,
            remoteSessionKey,
          });
        },
      });
    } else if (resumeSessionId) {
      const RESUME_WATCHDOG_MS = 20000;
      let resumeDataReceived = false;
      const checkDataInterval = setInterval(() => {
        const td = getTerminal(id);
        if (!td) { clearInterval(checkDataInterval); return; }
        if (td.terminal.buffer.active.length > 1) {
          resumeDataReceived = true;
          clearInterval(checkDataInterval);
        }
      }, 500);
      setTimeout(() => {
        clearInterval(checkDataInterval);
        const td = getTerminal(id);
        if (!td) return;
        if (resumeDataReceived) return;
        console.warn(`[TerminalManager] Resume watchdog fired for terminal ${id} (session ${resumeSessionId}) — starting fresh`);
        self.closeTerminal(id, { closedBy: 'resume-failed' });
        self.createTerminal(project, {
          runClaude,
          cwd: overrideCwd || project.path,
          skipPermissions,
          name: customName,
          mode: explicitMode,
          initialPrompt,
          initialImages,
          initialModel,
          initialEffort,
          onSessionStart
        });
      }, RESUME_WATCHDOG_MS);
    }

    // Real keyboard input only — onData also fires for xterm's automatic
    // replies to terminal queries (device attributes, cursor reports) and for
    // wheel-scroll sequences, which would stamp restored sessions as
    // "interacted with" during their resume replay. Direct mutation: read by
    // polling consumers (Control Tower sort/status), not worth a state
    // notification per keystroke.
    terminal.onKey(() => {
      const td = getTerminal(id);
      if (td) td.lastInputAt = Date.now();
    });

    terminal.onData(data => {
      self._api.terminal.input({ id, data });
      const td = getTerminal(id);
      if (td?.project?.id) heartbeat(td.project.id, 'terminal');
      if (data === '\r' || data === '\n') {
        self._cancelScheduledReady(id);
        self.updateTerminalStatus(id, 'working');
        if (self._scrapingEventCallback) self._scrapingEventCallback(id, 'input', {});
        if (td && td.inputBuffer.trim().length > 0) {
          self._postEnterExtended.add(id);
          const title = extractTitleFromInput(td.inputBuffer);
          if (title) {
            self.updateTerminalTabName(id, title);
          }
          updateTerminal(id, { inputBuffer: '' });
        }
      } else if (data === '\x7f' || data === '\b') {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer.slice(0, -1) });
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer + data });
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      self._api.terminal.resize({ id, cols: terminal.cols, rows: terminal.rows });
    });
    resizeObserver.observe(wrapper);

    if (storedTermData) {
      storedTermData.resizeObserver = resizeObserver;
    }

    const selectedFilter = projectsState.get().selectedProjectFilter;
    // In the background the filter may still activate this tab, when the shown
    // project had none, but it does not get to move the user's caret.
    if (background) preserveFocus(() => this.filterByProject(selectedFilter));
    else this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input') && !e.target.closest('.tab-mode-toggle')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self.closeTerminal(id, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);

    const modeToggleBtn = tab.querySelector('.tab-mode-toggle');
    if (modeToggleBtn) {
      modeToggleBtn.onclick = (e) => { e.stopPropagation(); self.switchTerminalMode(id); };
    }

    this._setupTabDragDrop(tab);

    if (teleportSessionId) this._followTeleport(id, { cloudId: teleportSessionId, projectPath: overrideCwd || project.path, known: teleportKnown });

    return id;
  }

  /**
   * Tie a teleport tab to the local copy of its session once the CLI writes
   * it: the tab resumes that transcript from then on (chat toggle, restart),
   * the cloud card opens it instead of making a second copy, and with chat as
   * the default mode the tab moves to the chat view once the turn is over.
   */
  _followTeleport(id, { cloudId, projectPath, known }) {
    watchTeleportedCopy({
      api: this._api,
      terminalId: id,
      projectPath,
      cloudId,
      known,
      getTerminal,
      getClaimedIds: (self) => {
        const ids = [];
        terminalsState.get().terminals.forEach((td, key) => {
          if (key !== self && td.claudeSessionId) ids.push(td.claudeSessionId);
        });
        return ids;
      },
      onLinked: (localSessionId) => {
        const td = getTerminal(id);
        if (!td) return;
        updateTerminal(id, { claudeSessionId: localSessionId, teleport: { ...td.teleport, linked: true } });
        require('../../services/TerminalSessionService').saveTerminalSessions();
        Promise.resolve(this._api.claude?.linkCloudSession?.({ cloudId, localSessionId, projectPath }))
          .catch((err) => console.warn('[TerminalManager] could not record the claude.ai link:', err?.message));
        const toggle = document.querySelector(`.terminal-tab[data-id="${id}"] .tab-mode-toggle`);
        if (toggle) {
          toggle.classList.remove('is-waiting');
          toggle.removeAttribute('aria-disabled');
          toggle.title = t('chat.switchToChat');
        }
        if (getSetting('defaultTerminalMode') === 'chat') {
          switchToChatWhenReady({ terminalId: id, getTerminal, switchToChat: (tid) => this.switchTerminalMode(tid) });
        }
      },
    });
  }

  // ── Type panel deps ──

  _getTypePanelDeps(consoleId, projectIndex) {
    const self = this;
    return {
      getTerminal,
      getFivemErrors,
      clearFivemErrors,
      getFivemResources,
      setFivemResourcesLoading,
      setFivemResources,
      getResourceShortcut,
      setResourceShortcut,
      api: this._api,
      t,
      consoleId,
      createTerminal: (project, opts) => self.createTerminal(project, opts),
      setActiveTerminal: (id) => self.setActiveTerminal(id),
      createTerminalWithPrompt: (project, prompt) => self._createTerminalWithPrompt(project, prompt),
      findChatTab: (projectPath, namePrefix) => {
        const terminals = terminalsState.get().terminals;
        for (const [id, td] of terminals) {
          if (td.mode === 'chat' && td.chatView && td.project?.path === projectPath && td.name?.startsWith(namePrefix)) {
            return { id, termData: td };
          }
        }
        return null;
      },
      buildDebugPrompt: (error) => {
        try {
          return require('../../../project-types/fivem/renderer/FivemConsoleManager').buildDebugPrompt(error, t);
        } catch (e) { return ''; }
      }
    };
  }

  // ── Generic Type Console API ──

  getTypeConsoleId(projectIndex, typeId) {
    return this._typeConsoleIds.get(`${typeId}-${projectIndex}`);
  }

  _getTmApi() {
    const self = this;
    return {
      getTypeConsoleId: (pi, ti) => self.getTypeConsoleId(pi, ti),
      getTerminal,
      getTypePanelDeps: (cid, pi) => self._getTypePanelDeps(cid, pi),
      createTerminalWithPrompt: (project, prompt) => self._createTerminalWithPrompt(project, prompt),
      t,
      escapeHtml,
      projectsState,
      api: this._api
    };
  }

  /**
   * Open (or focus) the console tab of a type-specific project — the FiveM
   * server, the webapp dev server, the API, the Discord bot.
   *
   * Async since the emulator became lazy. Every call site ignores the return
   * value, but it still resolves to the console id so the contract is unchanged
   * for anything that starts reading it.
   *
   * @returns {Promise<string|null>}
   */
  createTypeConsole(project, projectIndex) {
    const typeHandler = registry.forProject(project);
    const config = typeHandler.getConsoleConfig(project, projectIndex);
    if (!config) return Promise.resolve(null);

    const mapKey = `${config.typeId}-${projectIndex}`;
    const existingId = this._typeConsoleIds.get(mapKey);
    if (existingId && getTerminal(existingId)) {
      this.setActiveTerminal(existingId);
      return Promise.resolve(existingId);
    }

    const inFlight = this._typeConsolePending.get(mapKey);
    if (inFlight) return inFlight;

    const self = this;
    const build = (async () => {
      try {
        return await self._buildTypeConsole(project, projectIndex, typeHandler, config);
      } catch (err) {
        // The console is one tab; a throw in here must not escape into the
        // click handler that opened it.
        console.error('[TerminalManager] Failed to open the type console:', err);
        return null;
      } finally {
        self._typeConsolePending.delete(mapKey);
      }
    })();

    this._typeConsolePending.set(mapKey, build);
    return build;
  }

  /**
   * The body of createTypeConsole(), past the dedup checks.
   * @returns {Promise<string|null>}
   */
  async _buildTypeConsole(project, projectIndex, typeHandler, config) {
    const { typeId, tabIcon, tabClass, dotClass, wrapperClass, consoleViewSelector, ipcNamespace, scrollback, disableStdin } = config;

    const mapKey = `${typeId}-${projectIndex}`;

    // No PTY of ours to unwind here — the server process this console mirrors
    // is owned by the project type and keeps running either way.
    const xterm = await this._awaitXterm(loadXterm());
    if (!xterm) return null;
    const { Terminal, FitAddon } = xterm;

    const id = `${typeId}-${projectIndex}-${Date.now()}`;

    const themeId = getSetting('terminalTheme') || 'claude';
    const terminal = new Terminal({
      theme: getTerminalTheme(themeId),
      fontFamily: TERMINAL_FONTS[typeId]?.fontFamily || TERMINAL_FONTS.fivem.fontFamily,
      fontSize: getSetting('terminalFontSize') || TERMINAL_FONTS[typeId]?.fontSize || TERMINAL_FONTS.fivem.fontSize,
      cursorBlink: false,
      disableStdin: disableStdin === true,
      scrollback: scrollback || 10000
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    const termData = {
      terminal,
      fitAddon,
      project,
      projectIndex,
      // Type consoles resize their PTY through their own IPC namespace, not `terminal`.
      ipcNamespace,
      name: `${tabIcon} ${project.name}`,
      status: 'ready',
      type: typeId,
      inputBuffer: '',
      activeView: 'console'
    };

    addTerminal(id, termData);
    this._typeConsoleIds.set(mapKey, id);

    if (typeId === 'fivem') this._fivemConsoleIds.set(projectIndex, id);
    if (typeId === 'webapp') this._webappConsoleIds.set(projectIndex, id);
    if (typeId === 'api') this._apiConsoleIds.set(projectIndex, id);

    heartbeat(project.id, 'terminal');

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    tab.className = `terminal-tab ${tabClass} status-ready`;
    tab.dataset.id = id;
    tab.tabIndex = 0;
    tab.setAttribute('role', 'tab');
    tab.innerHTML = `
    <span class="status-dot ${dotClass}"></span>
    <span class="tab-name">${escapeHtml(`${tabIcon} ${project.name}`)}</span>
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = `terminal-wrapper ${wrapperClass}`;
    wrapper.dataset.id = id;

    const panels = typeHandler.getTerminalPanels({ project, projectIndex });
    const panel = panels && panels.length > 0 ? panels[0] : null;
    if (panel) {
      wrapper.innerHTML = panel.getWrapperHtml();
    }

    container.appendChild(wrapper);

    document.getElementById('empty-terminals').style.display = 'none';

    const consoleView = wrapper.querySelector(consoleViewSelector);
    terminal.open(consoleView);
    attachWebglAddon(terminal, { enabled: getSetting('terminalWebglRenderer') !== false });
    // No OSC 52 here on purpose — see registerOsc52Handler: this console pipes
    // a project server's output, which must not reach the system clipboard.
    setTimeout(() => {
      const fitContainer = wrapper.closest('.terminal-wrapper') || wrapper;
      if (fitContainer.offsetWidth > 0 && fitContainer.offsetHeight > 0) {
        fitAddon.fit();
      } else {
        requestAnimationFrame(() => fitAddon.fit());
      }
    }, 100);
    this.setActiveTerminal(id);

    this._setupPasteHandler(consoleView, projectIndex, `${typeId}-input`);
    this._setupClipboardShortcuts(consoleView, terminal, projectIndex, `${typeId}-input`);
    this._setupRightClickHandler(consoleView, terminal, projectIndex, `${typeId}-input`);
    terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, projectIndex, `${typeId}-input`));

    if (disableStdin) {
      const self = this;
      wrapper.addEventListener('keydown', (e) => {
        if (!e.ctrlKey || e.shiftKey || e.altKey) return;
        if (e.key === 'c' || e.key === 'C') {
          const selection = terminal.getSelection();
          if (selection) {
            e.preventDefault();
            e.stopImmediatePropagation();
            copyText(selection);
            terminal.clearSelection();
          }
        } else if (e.key === 'v' || e.key === 'V') {
          e.preventDefault();
          e.stopImmediatePropagation();
          self._performPaste(projectIndex, `${typeId}-input`);
        }
      }, true);
    }

    const existingLogs = config.getExistingLogs(projectIndex);
    if (existingLogs && existingLogs.length > 0) {
      terminal.write(existingLogs.join(''));
    }

    if (panel && panel.setupPanel) {
      const panelDeps = this._getTypePanelDeps(id, projectIndex);
      panel.setupPanel(wrapper, id, projectIndex, project, panelDeps);
    }

    if (!disableStdin) {
      terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, projectIndex, `${typeId}-input`));
      terminal.onData(data => {
        this._api[ipcNamespace].input({ projectIndex, data });
      });
    }

    const self = this;
    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      self._api[ipcNamespace].resize({
        projectIndex,
        cols: terminal.cols,
        rows: terminal.rows
      });
    });
    resizeObserver.observe(consoleView);

    const storedTermData = getTerminal(id);
    if (storedTermData) {
      storedTermData.resizeObserver = resizeObserver;
    }

    this._api[ipcNamespace].resize({
      projectIndex,
      cols: terminal.cols,
      rows: terminal.rows
    });

    const selectedFilter = projectsState.get().selectedProjectFilter;
    this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self._closeTypeConsole(id, projectIndex, typeId, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);

    this._setupTabDragDrop(tab);

    return id;
  }

  _closeTypeConsole(id, projectIndex, typeId, { closedBy = 'unknown' } = {}) {
    const termData = getTerminal(id);
    const closedProjectPath = termData?.project?.path;

    const typeHandler = registry.get(typeId);
    const config = typeHandler.getConsoleConfig(null, projectIndex);
    if (config && config.onCleanup) {
      const wrapper = document.querySelector(`.terminal-wrapper[data-id="${id}"]`);
      if (wrapper) config.onCleanup(wrapper);
    }

    this._cleanupTerminalResources(termData);
    removeTerminal(id, { closedBy });
    this._typeConsoleIds.delete(`${typeId}-${projectIndex}`);

    if (typeId === 'fivem') this._fivemConsoleIds.delete(projectIndex);
    if (typeId === 'webapp') this._webappConsoleIds.delete(projectIndex);
    if (typeId === 'api') this._apiConsoleIds.delete(projectIndex);

    document.querySelector(`.terminal-tab[data-id="${id}"]`)?.remove();
    document.querySelector(`.terminal-wrapper[data-id="${id}"]`)?.remove();

    let sameProjectTerminalId = null;
    if (closedProjectPath) {
      const terminals = terminalsState.get().terminals;
      terminals.forEach((td, termId) => {
        if (!sameProjectTerminalId && sameProject(td.project, termData.project)) {
          sameProjectTerminalId = termId;
        }
      });
    }

    if (sameProjectTerminalId) {
      this.setActiveTerminal(sameProjectTerminalId);
      const selectedFilter = projectsState.get().selectedProjectFilter;
      this.filterByProject(selectedFilter);
    } else if (projectIndex !== null && projectIndex !== undefined) {
      projectsState.setProp('selectedProjectFilter', projectIndex);
      this.filterByProject(projectIndex);
    } else {
      const selectedFilter = projectsState.get().selectedProjectFilter;
      this.filterByProject(selectedFilter);
    }

    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();
  }

  getTypeConsoleTerminal(projectIndex, typeId) {
    const id = this._typeConsoleIds.get(`${typeId}-${projectIndex}`);
    if (id) {
      const termData = getTerminal(id);
      if (termData) return termData.terminal;
    }
    return null;
  }

  writeTypeConsole(projectIndex, typeId, data) {
    const terminal = this.getTypeConsoleTerminal(projectIndex, typeId);
    if (terminal) terminal.write(data);
  }

  handleTypeConsoleError(projectIndex, error) {
    const projects = projectsState.get().projects;
    const project = projects[projectIndex];
    if (!project) return;

    const typeHandler = registry.forProject(project);
    typeHandler.onConsoleError(projectIndex, error, this._getTmApi());
  }

  showTypeErrorOverlay(projectIndex, error) {
    const projects = projectsState.get().projects;
    const project = projects[projectIndex];
    if (!project) return;

    const typeHandler = registry.forProject(project);
    typeHandler.showErrorOverlay(projectIndex, error, this._getTmApi());
  }

  // ── Legacy wrappers ──
  createFivemConsole(project, projectIndex) { return this.createTypeConsole(project, projectIndex); }
  createWebAppConsole(project, projectIndex) { return this.createTypeConsole(project, projectIndex); }
  createApiConsole(project, projectIndex) { return this.createTypeConsole(project, projectIndex); }

  closeFivemConsole(id, projectIndex) { return this._closeTypeConsole(id, projectIndex, 'fivem'); }
  closeWebAppConsole(id, projectIndex) { return this._closeTypeConsole(id, projectIndex, 'webapp'); }
  closeApiConsole(id, projectIndex) { return this._closeTypeConsole(id, projectIndex, 'api'); }

  getFivemConsoleTerminal(projectIndex) { return this.getTypeConsoleTerminal(projectIndex, 'fivem'); }
  getWebAppConsoleTerminal(projectIndex) { return this.getTypeConsoleTerminal(projectIndex, 'webapp'); }
  getApiConsoleTerminal(projectIndex) { return this.getTypeConsoleTerminal(projectIndex, 'api'); }

  writeFivemConsole(projectIndex, data) { return this.writeTypeConsole(projectIndex, 'fivem', data); }
  writeWebAppConsole(projectIndex, data) { return this.writeTypeConsole(projectIndex, 'webapp', data); }
  writeApiConsole(projectIndex, data) { return this.writeTypeConsole(projectIndex, 'api', data); }

  addFivemErrorToConsole(projectIndex, error) { return this.handleTypeConsoleError(projectIndex, error); }
  showFivemErrorOverlay(projectIndex, error) { return this.showTypeErrorOverlay(projectIndex, error); }
  hideErrorOverlay(projectIndex) {
    const projects = projectsState.get().projects;
    const project = projects[projectIndex];
    if (project) {
      const typeHandler = registry.forProject(project);
      typeHandler.hideErrorOverlay(projectIndex);
    }
  }

  // ── Prompts bar ──

  _renderPromptsBar(project) {
    const wrapper = document.getElementById('prompts-dropdown-wrapper');
    const dropdown = document.getElementById('prompts-dropdown');
    const promptsBtn = document.getElementById('filter-btn-prompts');

    if (!wrapper || !dropdown) return;

    if (!project) {
      wrapper.style.display = 'none';
      return;
    }

    const templates = ContextPromptService.getPromptTemplates(project.id);

    if (templates.length === 0) {
      wrapper.style.display = 'none';
      return;
    }

    wrapper.style.display = 'flex';

    const itemsHtml = templates.map(tmpl => `
    <button class="prompts-dropdown-item" data-prompt-id="${tmpl.id}" title="${escapeHtml(tmpl.description || '')}">
      <span class="actions-item-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/></svg></span>
      <span class="menu-item-text">
        <span class="menu-item-name prompts-item-name">${escapeHtml(tmpl.name)}</span>
        ${tmpl.description ? `<span class="menu-item-meta">${escapeHtml(tmpl.description)}</span>` : ''}
      </span>
      ${tmpl.scope === 'project' ? '<span class="prompts-item-badge">project</span>' : ''}
    </button>
  `).join('');

    dropdown.innerHTML = itemsHtml + `
    <div class="prompts-dropdown-footer" id="prompts-dropdown-manage">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      <span>${t('prompts.manageTemplates')}</span>
    </div>
  `;

    const self = this;
    dropdown.querySelectorAll('.prompts-dropdown-item').forEach(btn => {
      btn.onclick = async () => {
        console.log('[PromptsBar] Click - promptId:', btn.dataset.promptId);
        dropdown.classList.remove('active');
        promptsBtn.classList.remove('open');

        const promptId = btn.dataset.promptId;
        const activeTerminalId = getActiveTerminal();
        console.log('[PromptsBar] activeTerminalId:', activeTerminalId);
        if (!activeTerminalId) {
          console.warn('[PromptsBar] No active terminal!');
          return;
        }

        try {
          const resolvedText = await ContextPromptService.resolvePromptTemplate(promptId, project);
          if (!resolvedText) return;

          const termData = getTerminal(activeTerminalId);
          if (termData && termData.mode === 'chat') {
            const wrapper = document.querySelector(`.terminal-wrapper[data-id="${activeTerminalId}"]`);
            const chatInput = wrapper?.querySelector('.chat-input');
            if (chatInput) {
              chatInput.value += resolvedText;
              chatInput.style.height = 'auto';
              chatInput.style.height = chatInput.scrollHeight + 'px';
              chatInput.focus();
            }
          } else {
            const ptyTarget = termData?.ptyId || activeTerminalId;
            self._api.terminal.input({ id: ptyTarget, data: resolvedText });
          }
        } catch (err) {
          console.error('[PromptsBar] Error resolving template:', err);
        }
      };
    });

    const manageFooter = dropdown.querySelector('#prompts-dropdown-manage');
    if (manageFooter) {
      manageFooter.onclick = () => {
        dropdown.classList.remove('active');
        promptsBtn.classList.remove('open');
        const settingsBtn = document.getElementById('btn-settings');
        if (settingsBtn) settingsBtn.click();
        setTimeout(() => {
          const libraryTab = document.querySelector('.settings-tab[data-tab="library"]');
          if (libraryTab) libraryTab.click();
        }, 100);
      };
    }

    promptsBtn.onclick = (e) => {
      e.stopPropagation();
      const isOpen = dropdown.classList.contains('active');

      const branchDropdown = document.getElementById('branch-dropdown');
      const filterBtnBranch = document.getElementById('filter-btn-branch');
      const actionsDropdown = document.getElementById('actions-dropdown');
      const filterBtnActions = document.getElementById('filter-btn-actions');
      const gitChangesPanel = document.getElementById('git-changes-panel');
      if (branchDropdown) branchDropdown.classList.remove('active');
      if (filterBtnBranch) filterBtnBranch.classList.remove('open');
      if (actionsDropdown) actionsDropdown.classList.remove('active');
      if (filterBtnActions) filterBtnActions.classList.remove('open');
      if (gitChangesPanel) gitChangesPanel.classList.remove('active');

      dropdown.classList.toggle('active', !isOpen);
      promptsBtn.classList.toggle('open', !isOpen);
    };

    const closeHandler = (e) => {
      if (!wrapper.contains(e.target)) {
        dropdown.classList.remove('active');
        promptsBtn.classList.remove('open');
      }
    };
    document.removeEventListener('click', wrapper._closeHandler);
    wrapper._closeHandler = closeHandler;
    document.addEventListener('click', closeHandler);
  }

  _hidePromptsBar() {
    const wrapper = document.getElementById('prompts-dropdown-wrapper');
    if (wrapper) wrapper.style.display = 'none';
  }

  // ── Filter by project ──

  filterByProject(projectIndex) {
    const emptyState = document.getElementById('empty-terminals');
    const filterIndicator = document.getElementById('terminals-filter');
    const projects = projectsState.get().projects;

    if (projectIndex !== null && projects[projectIndex]) {
      filterIndicator.style.display = 'flex';

      // Naming the project belongs to whichever navigation is mounted: the tab
      // bar carries it in tab mode, so this slot fills only in column mode —
      // which is also what lets the project bar be dropped there entirely,
      // instead of standing on its own row to say one word.
      const nameEl = document.getElementById('filter-project-name');
      if (nameEl) {
        const named = isSidebarNavigation();
        nameEl.textContent = named ? (projects[projectIndex].name || '') : '';
        nameEl.style.display = named ? '' : 'none';
      }

      const qa = getQuickActions();
      if (qa) {
        qa.setTerminalCallback((project, opts) => this.createTerminal(project, opts));
        qa.renderQuickActionsBar(projects[projectIndex]);
      }

      this._renderPromptsBar(projects[projectIndex]);
    } else {
      filterIndicator.style.display = 'none';

      const qa = getQuickActions();
      if (qa) {
        qa.hideQuickActionsBar();
      }

      this._hidePromptsBar();
    }

    const tabsById = new Map();
    const wrappersById = new Map();
    document.querySelectorAll('.terminal-tab').forEach(tab => {
      tabsById.set(tab.dataset.id, tab);
    });
    document.querySelectorAll('.terminal-wrapper').forEach(wrapper => {
      wrappersById.set(wrapper.dataset.id, wrapper);
    });

    let visibleCount = 0;
    let firstVisibleId = null;
    const project = projects[projectIndex];

    const terminals = terminalsState.get().terminals;
    terminals.forEach((termData, id) => {
      const tab = tabsById.get(String(id));
      const wrapper = wrappersById.get(String(id));
      const shouldShow = projectIndex === null || (project && termData.project && (
        sameProject(termData.project, project) ||
        (termData.parentProjectId && termData.parentProjectId === project.id)
      ));

      if (tab) tab.style.display = shouldShow ? '' : 'none';
      if (wrapper) {
        if (shouldShow) {
          wrapper.style.removeProperty('display');
        } else {
          wrapper.style.display = 'none';
        }
      }
      if (shouldShow) {
        visibleCount++;
        if (!firstVisibleId) firstVisibleId = id;
      }
    });
    // The topics bar follows what is shown: a topic whose tabs the filter
    // hides has no chip.
    this._refreshTopicGroups();

    if (visibleCount === 0) {
      emptyState.style.display = 'flex';
      if (projectIndex !== null) {
        const project = projects[projectIndex];
        if (project) {
          this._renderSessionsPanel(project, emptyState);
        } else {
          emptyState.innerHTML = `
          <div class="sessions-empty-state">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.89 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10z"/></svg>
            <p>${t('terminals.noTerminals')}</p>
            <p class="hint">${t('terminals.createHint')}</p>
          </div>`;
        }
      } else {
        emptyState.innerHTML = `
        <div class="sessions-empty-state">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v10z"/></svg>
          <p>${t('terminals.selectProject')}</p>
          <p class="hint">${t('terminals.terminalOpensHere')}</p>
        </div>`;
      }
      setActiveTerminalState(null);
    } else {
      emptyState.style.display = 'none';
      const activeTab = document.querySelector(`.terminal-tab[data-id="${getActiveTerminal()}"]`);
      if (!activeTab || activeTab.style.display === 'none') {
        // Restaure le dernier onglet actif de CE projet plutôt que le premier visible
        let targetId = null;
        if (project) {
          const history = this._tabActivationHistory.get(project.id);
          if (history) {
            for (let i = history.length - 1; i >= 0; i--) {
              const candidate = history[i];
              const candidateTab = tabsById.get(String(candidate));
              if (candidateTab && candidateTab.style.display !== 'none') {
                targetId = candidate;
                break;
              }
            }
          }
        }
        if (targetId == null) targetId = firstVisibleId;
        if (targetId != null) this.setActiveTerminal(targetId);
      }
    }
    // Each project keeps its own layout: the one shown now follows the filter.
    this._split.apply();
  }

  countTerminalsForProject(projectIndex) {
    if (projectIndex === null || projectIndex === undefined) return 0;
    const projects = projectsState.get().projects;
    const project = projects[projectIndex];
    if (!project) return 0;
    let count = 0;
    const terminals = terminalsState.get().terminals;
    terminals.forEach(termData => {
      if (termData.project && (sameProject(termData.project, project) || (termData.parentProjectId && termData.parentProjectId === project.id))) count++;
    });
    return count;
  }

  getTerminalStatsForProject(projectIndex) {
    const empty = { total: 0, working: 0, input: 0, error: 0 };
    if (projectIndex === null || projectIndex === undefined) return empty;
    const projects = projectsState.get().projects;
    const project = projects[projectIndex];
    if (!project) return empty;
    let total = 0;
    let working = 0;
    let input = 0;
    let error = 0;
    const terminals = terminalsState.get().terminals;
    terminals.forEach(termData => {
      if (termData.project && (sameProject(termData.project, project) || (termData.parentProjectId && termData.parentProjectId === project.id)) && termData.type !== 'fivem' && termData.type !== 'webapp' && termData.type !== 'file' && !termData.isBasic) {
        total++;
        if (termData.status === 'working' || termData.backgroundTasks > 0) working++;
        if (termData.attention === 'input') input++;
        else if (termData.attention === 'error') error++;
      }
    });
    return { total, working, input, error };
  }

  showAll() {
    this.filterByProject(null);
  }

  // ── Session Pins ──

  async _loadPins() {
    if (this._pinsCache) return this._pinsCache;
    try {
      const raw = await this._fsp.readFile(this._pinsFile, 'utf8');
      this._pinsCache = JSON.parse(raw);
    } catch {
      this._pinsCache = {};
    }
    return this._pinsCache;
  }

  async _savePins() {
    try {
      await this._fsp.writeFile(this._pinsFile, JSON.stringify(this._pinsCache || {}, null, 2), 'utf8');
    } catch { /* ignore write errors */ }
  }

  async _isSessionPinned(sessionId) {
    return !!(await this._loadPins())[sessionId];
  }

  async _toggleSessionPin(sessionId) {
    const pins = await this._loadPins();
    if (pins[sessionId]) {
      delete pins[sessionId];
    } else {
      pins[sessionId] = true;
    }
    this._pinsCache = pins;
    await this._savePins();
    return !!pins[sessionId];
  }

  // ── Session Custom Names ──
  //
  // session-names.json holds the name a session is displayed under. Two
  // provenances share the file: names the user chose (custom) and names the
  // AI tab naming produced (kept only so the list matches what the tab
  // showed). Entries are `{ name, custom }`; bare strings predate the flag
  // and are read as non-custom, since the auto namer wrote the vast majority
  // of them. Only custom names survive auto renames.

  // session-topics.json: the topic a conversation was in when its tab closed,
  // by CLI session id, so "Resume a session" puts it back there. Written when
  // a tab closes or leaves its topic; an entry goes when the session leaves
  // its topic. Unreadable, it is never written over (CLAUDE.md, "A parse
  // failure must abort"): resuming then simply opens outside any topic.

  /**
   * The store, read once. The read itself is what is cached, not only its
   * result: closing a topic, Close All and Close Others close their tabs in
   * one synchronous loop, and each close notes its conversation's topic, so
   * caching only the result started one read per tab, each answered with an
   * object of its own, and the last write dropped what the others noted.
   * @returns {Promise<object|null>} null when the file is unreadable
   */
  _loadSessionTopics() {
    if (this._topicsCache) return Promise.resolve(this._topicsCache);
    if (this._topicsUnreadable) return Promise.resolve(null);
    if (!this._topicsLoad) {
      this._topicsLoad = this._readSessionTopics().finally(() => { this._topicsLoad = null; });
    }
    return this._topicsLoad;
  }

  async _readSessionTopics() {
    const file = this._path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-topics.json');
    let raw;
    try {
      raw = await this._fsp.readFile(file, 'utf8');
    } catch (e) {
      // isMissingFile, never e.code: the preload bridge drops the code, and
      // reading it would take the first launch's absent file for an
      // unreadable one, so the store would never be created.
      if (!isMissingFile(e)) { this._topicsUnreadable = true; return null; }
      this._topicsCache = {};
      return this._topicsCache;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      this._topicsCache = parsed;
    } catch {
      this._topicsUnreadable = true;
      return null;
    }
    return this._topicsCache;
  }

  /** Note (or drop) the topic of a tab's conversation, as it stands now. */
  async _rememberSessionTopic(termData) {
    const sessionId = termData?.claudeSessionId;
    if (!sessionId || termData.isBasic) return;
    const topics = await this._loadSessionTopics();
    if (!topics) return;
    const topic = tabTopics.normalizeTopic(termData.topic);
    if (topic) {
      // A pilot's role, and whether its name lock is piloting's, so a resume
      // can give both back (_restoreSessionTopic).
      const pilot = termData.topicRole === 'pilot' ? { role: 'pilot', ...(termData.pilotNameLock ? { nameLock: true } : {}) } : {};
      // And the session of the topic that leads it (topics.js leadOf).
      const ledBy = tabTopics.normalizeLedBy(termData.ledBy);
      topics[sessionId] = { topic, ...pilot, ...(ledBy ? { ledBy } : {}), at: Date.now() };
      // Bounded: the oldest go first.
      const ids = Object.keys(topics);
      if (ids.length > SESSION_TOPICS_MAX) {
        ids.sort((a, b) => (topics[a]?.at || 0) - (topics[b]?.at || 0));
        for (const old of ids.slice(0, ids.length - SESSION_TOPICS_MAX)) delete topics[old];
      }
    } else if (topics[sessionId]) {
      delete topics[sessionId];
    } else {
      return;
    }
    await this._writeSessionTopics(topics);
  }

  /**
   * Write the store, one write at a time. Every note changes the one cached
   * object, so a write that has not started yet already carries the notes
   * made after it was asked for: those join it rather than queue another.
   */
  _writeSessionTopics(topics) {
    if (this._topicsWriteQueued) return this._topicsWriteQueued;
    const file = this._path.join(window.electron_nodeModules.os.homedir(), '.claude-terminal', 'session-topics.json');
    const write = async () => {
      this._topicsWriteQueued = null;
      try {
        await require('../../utils/fs-async').atomicWrite(file, JSON.stringify(topics, null, 2), { backup: false });
      } catch { /* the next close writes it again */ }
    };
    this._topicsWriteQueued = (this._topicsWriting || Promise.resolve()).then(write);
    this._topicsWriting = this._topicsWriteQueued;
    return this._topicsWriteQueued;
  }

  /**
   * A resumed conversation goes back to its topic: the topic as it stands now
   * if still open (renamed or recoloured since), else as it was, its pilot
   * again when the topic has none, and under the session that led it there.
   */
  async _restoreSessionTopic(id, sessionId) {
    const entry = (await this._loadSessionTopics())?.[sessionId];
    const topic = tabTopics.normalizeTopic(entry?.topic);
    if (!topic || !getTerminal(id) || getTerminal(id).topic) return false;
    const live = this.listTopics().find(tp => tp.id === topic.id);
    const { tabIds: _tabIds, ...current } = live || {};
    if (!this.setTabTopic(id, live ? current : topic)) return false;
    // Opted in before: the user made this conversation the pilot then.
    if (entry.role === 'pilot' && this.pilotOf(topic.id) == null && this.setTopicPilot(id) && entry.nameLock) {
      updateTerminal(id, { pilotNameLock: true });
    }
    // Led again by its lead, once that one is open in the topic (topics.js leadOf).
    const ledBy = getTerminal(id).topicRole === 'pilot' ? null : tabTopics.normalizeLedBy(entry.ledBy);
    if (ledBy) {
      updateTerminal(id, { ledBy });
      // Its row was drawn as it joined its topic, before it had a lead to mark.
      this.refreshLedMarks();
    }
    return true;
  }

  async _loadSessionNames() {
    if (this._namesCache) return this._namesCache;
    try {
      const raw = await this._fsp.readFile(this._namesFile, 'utf8');
      this._namesCache = JSON.parse(raw);
    } catch {
      this._namesCache = {};
    }
    // Names written before the naming guard existed: a lapsed login was saved
    // as the session's own title. Dropping the entry falls the list back to the
    // session's first prompt. Custom names are the user's and are left alone.
    let healed = false;
    for (const [sessionId, entry] of Object.entries(this._namesCache)) {
      const custom = typeof entry === 'object' && !!entry?.custom;
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (!custom && isCliFailureText(name)) {
        delete this._namesCache[sessionId];
        healed = true;
      }
    }
    if (healed) await this._saveSessionNames();
    return this._namesCache;
  }

  async _saveSessionNames() {
    try {
      await this._fsp.writeFile(this._namesFile, JSON.stringify(this._namesCache || {}, null, 2), 'utf8');
    } catch { /* ignore write errors */ }
  }

  async _getSessionNameEntry(sessionId) {
    const raw = (await this._loadSessionNames())[sessionId];
    if (!raw) return { name: '', custom: false };
    if (typeof raw === 'string') return { name: raw, custom: false };
    return { name: raw.name || '', custom: !!raw.custom };
  }

  /**
   * File a conversation's name as an auto one, even over a custom one: the
   * lock a pilot's name had came from piloting, not from the user
   * (_dropPilot), and the sessions list must not keep it locked either.
   */
  async _setSessionAutoName(sessionId, name) {
    const names = await this._loadSessionNames();
    if (name) names[sessionId] = { name, custom: false };
    else delete names[sessionId];
    this._namesCache = names;
    await this._saveSessionNames();
  }

  async _setSessionCustomName(sessionId, name, { custom = true } = {}) {
    const names = await this._loadSessionNames();
    const existing = names[sessionId];
    // An auto rename never clobbers a name the user chose
    if (!custom && existing && typeof existing === 'object' && existing.custom) return;
    if (name) {
      names[sessionId] = { name, custom };
    } else {
      delete names[sessionId];
    }
    this._namesCache = names;
    await this._saveSessionNames();
  }

  /**
   * Move the name a tab filed under ChatService's handle to the CLI's id.
   *
   * A fresh tab is named from its first prompt before the CLI has answered
   * with the conversation's id, so that name is filed under the handle the
   * tab held meanwhile. The sessions list only knows the CLI's id: without
   * this, the conversation shows up there under its first prompt instead of
   * the name the tab carried, custom or not.
   *
   * Only a handle's entry moves. A CLI id replaced by another one (/clear)
   * names a conversation of its own, which keeps its name.
   *
   * @param {string|null} fromId - id the tab held before
   * @param {string} toId - CLI session id
   */
  async _carrySessionName(fromId, toId) {
    if (!toId || !isChatServiceHandle(fromId)) return;
    const names = await this._loadSessionNames();
    const entry = names[fromId];
    if (!entry) return;
    delete names[fromId];
    const target = names[toId];
    const targetCustom = !!(target && typeof target === 'object' && target.custom);
    const entryCustom = !!(typeof entry === 'object' && entry.custom);
    // A name already filed under the CLI id wins, unless the user chose the
    // moving one and the other is only an auto name.
    if (!target || (entryCustom && !targetCustom)) names[toId] = entry;
    this._namesCache = names;
    await this._saveSessionNames();
  }

  // Mirror a rename made in the sessions list onto any open tab running that
  // session, so the tab does not overwrite it on the next auto rename.
  _applyNameToOpenTabs(sessionId, name, custom) {
    terminalsState.get().terminals.forEach((td, id) => {
      if (td?.claudeSessionId !== sessionId) return;
      updateTerminal(id, name ? { name, nameCustom: !!custom } : { nameCustom: false });
      const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);
      if (tab && name) {
        const nameSpan = tab.querySelector('.tab-name');
        if (nameSpan) nameSpan.textContent = name;
        if (tab.classList.contains('pinned-tab')) tab.title = name;
      }
    });
  }

  async _preprocessSessions(sessions) {
    const now = Date.now();
    const results = [];
    for (const session of sessions) {
      const promptResult = cleanSessionText(session.firstPrompt);
      const summaryResult = cleanSessionText(session.summary);
      const skillName = promptResult.skillName || summaryResult.skillName;
      const nameEntry = await this._getSessionNameEntry(session.sessionId);
      // A deliberately chosen name — renamed here or in Claude Code — outranks
      // every generated one and is never auto-renamed again.
      const lockedName = nameEntry.custom ? nameEntry.name : session.customTitle;
      const customName = lockedName || nameEntry.name;

      let displayTitle = '';
      let displaySubtitle = '';
      let isSkill = false;
      let isRenamed = false;

      if (customName) {
        displayTitle = customName;
        displaySubtitle = (session.title !== customName ? session.title : '') || summaryResult.text || promptResult.text;
        isRenamed = Boolean(lockedName);
      } else if (session.title) {
        // Title Claude Code itself carries in the transcript: `custom-title` when
        // renamed there, `ai-title` otherwise. Far more useful than the raw
        // opening prompt, which can be thousands of characters long.
        displayTitle = session.title;
        displaySubtitle = summaryResult.text || promptResult.text;
        isRenamed = Boolean(session.customTitle);
      } else if (summaryResult.text) {
        displayTitle = summaryResult.text;
        displaySubtitle = promptResult.text;
      } else if (promptResult.text) {
        displayTitle = promptResult.text;
      } else if (skillName) {
        displayTitle = '/' + skillName;
        isSkill = true;
      } else {
        displayTitle = t('sessions.untitled');
      }

      const hoursAgo = (now - new Date(session.modified).getTime()) / 3600000;
      const freshness = hoursAgo < 1 ? 'hot' : hoursAgo < 24 ? 'warm' : '';

      const searchText = (displayTitle + ' ' + displaySubtitle + ' ' + (session.gitBranch || '')
        + ' ' + (session.worktree || '') + ' ' + customName).toLowerCase();

      const pinned = await this._isSessionPinned(session.sessionId);
      results.push({ ...session, displayTitle, displaySubtitle, isSkill, isRenamed, nameLocked: Boolean(lockedName), freshness, searchText, pinned });
    }
    return results;
  }

  _startInlineRename(titleEl, sessionId, sessionData, onDone) {
    if (titleEl.querySelector('.session-rename-input')) return;
    const self = this;

    const currentName = sessionData?.displayTitle || '';
    const originalHtml = titleEl.innerHTML;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = currentName;
    input.placeholder = t('sessions.renamePlaceholder') || 'Session name...';

    titleEl.textContent = '';
    titleEl.appendChild(input);
    input.focus();
    input.select();

    async function commit() {
      const newName = input.value.trim();
      cleanup();
      if (newName && newName !== currentName) {
        await self._setSessionCustomName(sessionId, newName);
        self._applyNameToOpenTabs(sessionId, newName, true);
        if (sessionData) {
          sessionData.displayTitle = newName;
          sessionData.isRenamed = true;
          sessionData.nameLocked = true;
        }
      } else if (!newName) {
        await self._setSessionCustomName(sessionId, '');
        self._applyNameToOpenTabs(sessionId, null, false);
        if (sessionData) {
          sessionData.isRenamed = false;
          sessionData.nameLocked = false;
        }
      }
      if (onDone) onDone();
    }

    function cancel() {
      cleanup();
      titleEl.innerHTML = originalHtml;
    }

    function cleanup() {
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('blur', onBlur);
    }

    function onKey(e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    }

    function onBlur() {
      commit();
    }

    input.addEventListener('keydown', onKey);
    input.addEventListener('blur', onBlur);
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  // ── Sessions panel ──

  async _renderSessionsPanel(project, emptyState) {
    const self = this;
    try {
      let sessions;
      // Archived sessions come too, and are hidden here: showing them is a
      // toggle, not a second request
      const listOptions = { includeArchived: true };
      if (isRemoteProject(project)) {
        // Read on the host over the channel. While it is not connected the
        // listing says so, and the panel says where the history is.
        const listing = await this._api.claude.sessionListing(project.path, listOptions);
        if (!listing || listing.disconnected) return this._renderRemoteSessionsPanel(project, emptyState);
        sessions = listing.sessions || [];
      } else {
        sessions = await this._api.claude.sessions(project.path, listOptions);
      }

      if (!sessions || sessions.length === 0) {
        emptyState.innerHTML = `
        <div class="sessions-empty-state">
          <div class="sessions-empty-icon">
            ${SESSION_SVG_DEFS}
            <svg width="28" height="28"><use href="#s-chat"/></svg>
          </div>
          <p class="sessions-empty-title">${t('terminals.noTerminals')}</p>
          <p class="sessions-empty-hint">${t('terminals.createHint')}</p>
          <button class="sessions-empty-btn" id="sessions-empty-create">
            <svg width="15" height="15"><use href="#s-plus"/></svg>
            ${t('terminals.newConversation')}
          </button>
        </div>`;
        const emptyBtn = emptyState.querySelector('#sessions-empty-create');
        if (emptyBtn) {
          emptyBtn.onclick = () => {
            if (self._callbacks.onCreateTerminal) self._callbacks.onCreateTerminal(project);
          };
        }
        return;
      }

      const archivedCount = sessionArchive.countArchived(sessions);
      const visible = sessionArchive.visibleSessions(sessions);
      const processed = await this._preprocessSessions(visible);
      const groups = groupSessionsByTime(processed);

      const INITIAL_BATCH = 12;
      let cardIndex = 0;

      const groupsHtml = groups.map(group => {
        const cardsHtml = group.sessions.map(session => {
          const html = cardIndex < INITIAL_BATCH
            ? buildSessionCardHtml(session, cardIndex)
            : `<div class="session-card-placeholder" data-lazy-index="${cardIndex}" data-group-key="${group.key}"></div>`;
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

      emptyState.innerHTML = `
      ${SESSION_SVG_DEFS}
      <div class="sessions-panel">
        <div class="sessions-header">
          <div class="sessions-header-left">
            <span class="sessions-title">${t('terminals.resumeConversation')}</span>
            <span class="sessions-count">${visible.length}</span>
          </div>
          <div class="sessions-header-right">
            <div class="sessions-search-wrapper">
              <svg class="sessions-search-icon" width="13" height="13"><use href="#s-search"/></svg>
              <input type="text" class="sessions-search" placeholder="${t('common.search')}..." />
            </div>
            ${sessionArchive.archiveToggleHtml(archivedCount)}
            <button class="sessions-new-btn" title="${t('terminals.newConversation')}">
              <svg width="14" height="14"><use href="#s-plus"/></svg>
              ${t('common.new')}
            </button>
          </div>
        </div>
        <div class="sessions-list">
          ${groupsHtml || `<p class="sessions-archived-empty">${escapeHtml(t('sessions.archive.allArchived'))}</p>`}
        </div>
      </div>`;

      const flatSessions = [];
      groups.forEach(g => g.sessions.forEach(s => flatSessions.push(s)));
      const sessionMap = new Map(flatSessions.map(s => [s.sessionId, s]));

      const listEl = emptyState.querySelector('.sessions-list');

      function materializePlaceholder(el) {
        const idx = parseInt(el.dataset.lazyIndex);
        const session = flatSessions[idx];
        if (!session) return;
        const html = buildSessionCardHtml(session, idx);
        el.insertAdjacentHTML('afterend', html);
        el.remove();
      }

      let allMaterialized = false;
      function materializeAll() {
        if (allMaterialized) return;
        if (observer) observer.disconnect();
        const remaining = listEl.querySelectorAll('.session-card-placeholder');
        remaining.forEach(materializePlaceholder);
        allMaterialized = true;
      }

      let observer = null;
      const placeholders = emptyState.querySelectorAll('.session-card-placeholder');
      if (placeholders.length > 0) {
        observer = new IntersectionObserver((entries) => {
          entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            const el = entry.target;
            observer.unobserve(el);
            materializePlaceholder(el);
          });
        }, { root: listEl, rootMargin: '200px' });

        placeholders.forEach(p => observer.observe(p));
      } else {
        allMaterialized = true;
      }

      listEl.addEventListener('click', async (e) => {
        const pinBtn = e.target.closest('.session-card-pin');
        if (pinBtn) {
          e.stopPropagation();
          const sid = pinBtn.dataset.pinSid;
          if (!sid) return;
          const nowPinned = await self._toggleSessionPin(sid);
          const session = sessionMap.get(sid);
          if (session) session.pinned = nowPinned;
          self._renderSessionsPanel(project, emptyState);
          return;
        }

        const renameBtn = e.target.closest('.session-card-rename');
        if (renameBtn) {
          e.stopPropagation();
          const sid = renameBtn.dataset.renameSid;
          if (!sid) return;
          const card = renameBtn.closest('.session-card');
          const titleEl = card?.querySelector('.session-card-title');
          if (!titleEl) return;
          self._startInlineRename(titleEl, sid, sessionMap.get(sid), () => self._renderSessionsPanel(project, emptyState));
          return;
        }

        const archiveBtn = e.target.closest('.session-card-archive');
        if (archiveBtn) {
          e.stopPropagation();
          const sid = archiveBtn.dataset.archiveSid;
          if (!sid || archiveBtn.disabled) return;
          archiveBtn.disabled = true;
          const done = await sessionArchive.setSessionArchived({
            api: self._api,
            projectPath: project.path,
            sessionId: sid,
            archived: archiveBtn.dataset.archived !== '1',
            showToast: (opts) => { try { require('./Toast').showToast(opts); } catch (_) { /* no toast container yet */ } },
          });
          if (done) self._renderSessionsPanel(project, emptyState);
          else archiveBtn.disabled = false;
          return;
        }

        const moveBtn = e.target.closest('.session-card-move');
        if (moveBtn) {
          e.stopPropagation();
          // A remote transcript lives on its host: say so rather than fail
          if (require('./RemoteHostBadge').refuseForRemote(project, 'sessionMove')) return;
          const session = sessionMap.get(moveBtn.dataset.moveSid);
          if (session && self._callbacks.onMoveSession) {
            self._callbacks.onMoveSession(session, project, () => self._renderSessionsPanel(project, emptyState));
          }
          return;
        }

        const card = e.target.closest('.session-card');
        if (!card) return;
        const sessionId = card.dataset.sid;
        if (!sessionId) return;
        const skipPermissions = getSetting('skipPermissions') || false;
        const session = sessionMap.get(sessionId);
        // A user-chosen name passes through untouched; generated labels are
        // bounded so a prompt-only session can't flood the tab bar.
        const tabLabel = session?.nameLocked
          ? session.displayTitle
          : truncateText(session?.displayTitle || '', 40);
        self.resumeSession(project, sessionId, {
          skipPermissions,
          name: tabLabel || null,
          nameCustom: !!session?.nameLocked,
          // The CLI resolves --resume against the cwd it is launched with, so a
          // session that ran in a worktree only reopens from that worktree.
          cwd: session?.cwd || null
        });
      });

      emptyState.querySelector('.sessions-new-btn').onclick = () => {
        if (self._callbacks.onCreateTerminal) {
          self._callbacks.onCreateTerminal(project);
        }
      };

      const archivedToggle = emptyState.querySelector('.sessions-archived-toggle');
      if (archivedToggle) {
        archivedToggle.onclick = () => {
          sessionArchive.setShowingArchived(!sessionArchive.isShowingArchived());
          self._renderSessionsPanel(project, emptyState);
        };
      }

      const searchInput = emptyState.querySelector('.sessions-search');
      if (searchInput) {
        let searchTimer = null;
        searchInput.addEventListener('input', () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => {
            const query = searchInput.value.toLowerCase().trim();

            if (query) materializeAll();

            const cards = listEl.querySelectorAll('.session-card');
            const groupEls = listEl.querySelectorAll('.session-group');

            const visibility = [];
            cards.forEach(card => {
              const sid = card.dataset.sid;
              const session = sessionMap.get(sid);
              const match = matchesSessionQuery(session, query);
              visibility.push({ card, match });
            });

            visibility.forEach(({ card, match }) => {
              card.style.display = match ? '' : 'none';
            });

            groupEls.forEach(group => {
              const hasVisible = group.querySelector('.session-card:not([style*="display: none"])');
              group.style.display = hasVisible ? '' : 'none';
            });
          }, 150);
        });
      }

    } catch (error) {
      console.error('Error rendering sessions:', error);
      emptyState.innerHTML = `
      <div class="sessions-empty-state">
        <div class="sessions-empty-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
          </svg>
        </div>
        <p class="sessions-empty-title">${t('terminals.noTerminals')}</p>
        <p class="sessions-empty-hint">${t('terminals.createHint')}</p>
      </div>`;
    }
  }

  /**
   * The sessions panel of a remote project whose host is not connected. Its
   * transcripts live in the remote ~/.claude/projects and are read over the
   * channel, so while the host is away the panel says where they are rather
   * than showing an empty list as if there were none.
   */
  _renderRemoteSessionsPanel(project, emptyState) {
    const host = require('../../state/remoteHosts.state').getProjectHost(project);
    const hostLabel = (host && host.hostLabel) || t('ssh.unknownHost');
    emptyState.innerHTML = `
    <div class="sessions-empty-state">
      <div class="sessions-empty-icon">
        ${SESSION_SVG_DEFS}
        <svg width="28" height="28"><use href="#s-chat"/></svg>
      </div>
      <p class="sessions-empty-title">${escapeHtml(t('terminals.noTerminals'))}</p>
      <p class="sessions-empty-hint">${escapeHtml(t('ssh.terminal.historyOnHost', { host: hostLabel }))}</p>
      <button class="sessions-empty-btn" id="sessions-empty-create">
        <svg width="15" height="15"><use href="#s-plus"/></svg>
        ${escapeHtml(t('terminals.newConversation'))}
      </button>
    </div>`;
    const emptyBtn = emptyState.querySelector('#sessions-empty-create');
    if (emptyBtn) {
      emptyBtn.onclick = () => {
        if (this._callbacks.onCreateTerminal) this._callbacks.onCreateTerminal(project);
      };
    }
  }

  /**
   * Bring back the tabs a remote project had when the app last closed. Called
   * when the user opens the project, never at startup: nothing may connect
   * before then (design/remote-ssh.md section 6). A shell tab comes back in the
   * directory it had, reattached to its tmux session when the host profile
   * opted into tmux; a Claude tab resumes its conversation when the id is
   * known, and a chat tab reopens its conversation the same way.
   *
   * @param {Object} project
   * @returns {Promise<number>} how many tabs were restored
   */
  async restoreRemoteTabs(project) {
    if (!isRemoteProject(project)) return 0;
    const TerminalSessionService = require('../../services/TerminalSessionService');
    const saved = TerminalSessionService.takeRemoteTabs(project.id);
    if (!saved || !Array.isArray(saved.tabs) || saved.tabs.length === 0) return 0;
    let restored = 0;
    // restoredIds[i] is the tab saved at tabs[i], null when it did not come back,
    // which is what the saved split layout's indices point into.
    const restoredIds = [];
    for (const tab of saved.tabs) {
      const mode = tab.mode || null;
      const cwd = isRemotePath(tab.cwd) ? tab.cwd : project.path;
      const id = await this.createTerminal(project, {
        runClaude: !tab.isBasic,
        cwd,
        mode,
        skipPermissions: getSetting('skipPermissions'),
        resumeSessionId: (!tab.isBasic && tab.claudeSessionId) ? tab.claudeSessionId : null,
        name: tab.name || null,
        nameCustom: tab.nameCustom || false,
        remoteSessionKey: tab.remoteSessionKey || null,
      });
      restoredIds.push(id ?? null);
      if (id == null) continue;
      restored++;
      if (tab.topic) this.setTabTopic(id, tab.topic, { restore: true });
      // Its role in the topic, and the reports waiting on its card.
      this.restorePilot(id, tab);
      // After the topic: a pinned tab in one stays in its place there.
      if (tab.pinned) {
        try { this.setTabPinned(id, true); } catch (e) { /* ignore */ }
      }
      if (tab.onHold) this.restoreHold(id, tab.onHold);
    }
    this.restoreSplitLayout(project.id, saved.split, restoredIds);
    return restored;
  }

  /**
   * A saved hold back on its restored tab (terminal/sessionHold.js): a
   * session put on hold is still waiting after a restart, until a message
   * reaches it.
   */
  restoreHold(id, saved) {
    const onHold = sessionHold.makeHold(saved);
    if (onHold && getTerminal(id)) updateTerminal(id, { onHold });
  }

  // ── Resume session ──

  async resumeSession(project, sessionId, options = {}) {
    const id = await this._resumeSessionTab(project, sessionId, options);
    if (id != null) await this._restoreSessionTopic(id, sessionId);
    return id;
  }

  async _resumeSessionTab(project, sessionId, options = {}) {
    const { skipPermissions = false, name: sessionName = null, nameCustom = false, cwd: overrideCwd = null, mode: forcedMode = null, background = false } = options;
    // A worktree session keeps running where it ran; anything else is the project.
    const resumeCwd = overrideCwd && overrideCwd !== project.path ? overrideCwd : null;

    // `mode` overrides the setting: a dated wait brings its conversation back
    // as a chat, the only kind a prompt can be sent into.
    const mode = forcedMode || getSetting('defaultTerminalMode') || 'terminal';
    if (mode === 'chat') {
      console.log(`[TerminalManager] Resuming in chat mode — sessionId: ${sessionId}`);
      const chatProject = resumeCwd ? { ...project, path: resumeCwd } : project;
      return this._createChatTerminal(chatProject, {
        skipPermissions, resumeSessionId: sessionId, name: sessionName, nameCustom,
        parentProjectId: resumeCwd ? project.id : null, background
      });
    }

    const xtermPromise = loadXterm();
    const remoteSessionKey = this._remoteSessionKey(project);

    const result = await this._api.terminal.create({
      cwd: resumeCwd || project.path,
      runClaude: true,
      resumeSessionId: sessionId,
      skipPermissions,
      accountId: getProjectAccount(project.id),
      // Attribution for the output capture and the terminal_exit_code triggers.
      projectId: project.id,
      projectPath: project.path,
      ...(remoteSessionKey ? { sessionKey: remoteSessionKey } : {})
    });

    let id;
    if (result && typeof result === 'object' && 'success' in result) {
      if (!result.success) {
        console.error('Failed to resume session:', result.error);
        if (this._callbacks.onNotification) {
          this._callbacks.onNotification('info', result.error || t('terminals.resumeError'), null);
        }
        return null;
      }
      id = result.id;
    } else {
      id = result;
    }

    const xterm = await this._awaitXterm(xtermPromise, id);
    if (!xterm) return null;
    const { Terminal, FitAddon } = xterm;

    const terminalThemeId = getSetting('terminalTheme') || 'claude';
    const terminal = new Terminal({
      theme: getTerminalTheme(terminalThemeId),
      fontFamily: TERMINAL_FONTS.claude.fontFamily,
      fontSize: getSetting('terminalFontSize') || TERMINAL_FONTS.claude.fontSize,
      cursorBlink: true,
      scrollback: 5000
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    const projectIndex = getProjectIndex(project.id);
    const nowIsoResume = new Date().toISOString();
    const termData = {
      terminal,
      fitAddon,
      project,
      projectIndex,
      name: sessionName || t('terminals.resuming'),
      nameCustom: !!(sessionName && nameCustom),
      status: 'working',
      inputBuffer: '',
      isBasic: false,
      mode: 'terminal',
      claudeSessionId: sessionId,
      cwd: resumeCwd || project.path,
      tabId: generateTabId(project.id),
      createdAt: nowIsoResume,
      lastActivityAt: nowIsoResume,
      ...(resumeCwd ? { parentProjectId: project.id } : {}),
      ...(remoteSessionKey ? { remoteSessionKey } : {})
    };

    addTerminal(id, termData);

    // Only a name the user actually chose is worth locking in; the display
    // title a resume happens to carry would otherwise masquerade as a rename.
    if (sessionName && nameCustom) {
      await this._setSessionCustomName(sessionId, sessionName);
    }

    heartbeat(project.id, 'terminal');

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    tab.className = `terminal-tab status-working${resumeCwd ? ' worktree-tab' : ''}`;
    tab.dataset.id = id;
    tab.innerHTML = `
    <span class="status-dot"></span>
    ${resumeCwd ? `<span class="tab-worktree-icon" title="Worktree"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4" cy="4" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><path d="M4 5.5v5M5.5 4h5M12 5.5v2.5a2 2 0 01-2 2H7"/></svg></span>` : ''}
    <span class="tab-name">${escapeHtml(sessionName || t('terminals.resuming'))}</span>
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper';
    wrapper.dataset.id = id;
    container.appendChild(wrapper);

    document.getElementById('empty-terminals').style.display = 'none';
    if (remoteSessionKey) this._remoteTabs.attach(id, { project, tabEl: tab, wrapperEl: wrapper, isClaude: true });

    terminal.open(wrapper);
    attachWebglAddon(terminal, { enabled: getSetting('terminalWebglRenderer') !== false });
    registerOsc52Handler(terminal);
    this._registerFileLinks(terminal, id, project);
    setTimeout(() => {
      const fitContainer = wrapper.closest('.terminal-wrapper') || wrapper;
      if (fitContainer.offsetWidth > 0 && fitContainer.offsetHeight > 0) {
        fitAddon.fit();
      } else {
        requestAnimationFrame(() => fitAddon.fit());
      }
    }, 100);
    this.setActiveTerminal(id);

    this._bindTerminalInput(wrapper, terminal, id);

    terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, id, 'terminal-input'));

    const self = this;
    this._attachProgramStatus(id, terminal, title => self._handleClaudeTitleChange(id, title));

    this._registerTerminalHandler(id,
      (data) => {
        terminal.write(data.data);
        resetOutputSilenceTimer(id);
        const td = getTerminal(id);
        if (td?.project?.id) heartbeat(td.project.id, 'terminal');
      },
      remoteSessionKey
        ? (data) => { self._remoteTabs.onExit(id, data); self.closeTerminal(id, { closedBy: 'exit' }); }
        : () => self.closeTerminal(id, { closedBy: 'exit' })
    );

    const storedResumeTermData = getTerminal(id);
    if (storedResumeTermData) {
      storedResumeTermData.handlers = { unregister: () => self._unregisterTerminalHandler(id) };
    }

    terminal.onData(data => {
      self._api.terminal.input({ id, data });
      const td = getTerminal(id);
      if (td?.project?.id) heartbeat(td.project.id, 'terminal');
      if (data === '\r' || data === '\n') {
        self._cancelScheduledReady(id);
        self.updateTerminalStatus(id, 'working');
        if (td && td.inputBuffer.trim().length > 0) {
          self._postEnterExtended.add(id);
          const title = extractTitleFromInput(td.inputBuffer);
          if (title) self.updateTerminalTabName(id, title);
          updateTerminal(id, { inputBuffer: '' });
        }
      } else if (data === '\x7f' || data === '\b') {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer.slice(0, -1) });
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer + data });
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      self._api.terminal.resize({ id, cols: terminal.cols, rows: terminal.rows });
    });
    resizeObserver.observe(wrapper);

    if (storedResumeTermData) {
      storedResumeTermData.resizeObserver = resizeObserver;
    }

    const selectedFilter = projectsState.get().selectedProjectFilter;
    this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self.closeTerminal(id, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);

    this._setupTabDragDrop(tab);

    return id;
  }

  // ── Create terminal with prompt ──

  async _createTerminalWithPrompt(project, prompt) {
    const xtermPromise = loadXterm();
    const remoteSessionKey = this._remoteSessionKey(project);

    const result = await this._api.terminal.create({
      cwd: project.path,
      runClaude: true,
      skipPermissions: false,
      accountId: getProjectAccount(project.id),
      // Attribution for the output capture and the terminal_exit_code triggers.
      projectId: project.id,
      projectPath: project.path,
      ...(remoteSessionKey ? { sessionKey: remoteSessionKey } : {})
    });

    let id;
    if (result && typeof result === 'object' && 'success' in result) {
      if (!result.success) {
        console.error('Failed to create terminal:', result.error);
        return null;
      }
      id = result.id;
    } else {
      id = result;
    }

    const xterm = await this._awaitXterm(xtermPromise, id);
    if (!xterm) return null;
    const { Terminal, FitAddon } = xterm;

    const terminalThemeId = getSetting('terminalTheme') || 'claude';
    const terminal = new Terminal({
      theme: getTerminalTheme(terminalThemeId),
      fontFamily: TERMINAL_FONTS.claude.fontFamily,
      fontSize: getSetting('terminalFontSize') || TERMINAL_FONTS.claude.fontSize,
      cursorBlink: true,
      scrollback: 5000
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    const projectIndex = getProjectIndex(project.id);
    const nowIsoDebug = new Date().toISOString();
    const termData = {
      terminal,
      fitAddon,
      project,
      projectIndex,
      name: `🐛 ${t('terminals.debug')}`,
      status: 'working',
      inputBuffer: '',
      isBasic: false,
      mode: 'terminal',
      pendingPrompt: prompt,
      tabId: generateTabId(project.id),
      createdAt: nowIsoDebug,
      lastActivityAt: nowIsoDebug,
      ...(remoteSessionKey ? { remoteSessionKey } : {}),
    };

    addTerminal(id, termData);

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    tab.className = 'terminal-tab status-working';
    tab.dataset.id = id;
    tab.innerHTML = `
    <span class="status-dot"></span>
    <span class="tab-name">${escapeHtml(`🐛 ${t('terminals.debug')}`)}</span>
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper';
    wrapper.dataset.id = id;
    container.appendChild(wrapper);

    document.getElementById('empty-terminals').style.display = 'none';
    if (remoteSessionKey) this._remoteTabs.attach(id, { project, tabEl: tab, wrapperEl: wrapper, isClaude: true });

    terminal.open(wrapper);
    attachWebglAddon(terminal, { enabled: getSetting('terminalWebglRenderer') !== false });
    registerOsc52Handler(terminal);
    this._registerFileLinks(terminal, id, project);
    setTimeout(() => {
      const fitContainer = wrapper.closest('.terminal-wrapper') || wrapper;
      if (fitContainer.offsetWidth > 0 && fitContainer.offsetHeight > 0) {
        fitAddon.fit();
      } else {
        requestAnimationFrame(() => fitAddon.fit());
      }
    }, 100);
    this.setActiveTerminal(id);

    this._bindTerminalInput(wrapper, terminal, id);

    terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, id, 'terminal-input'));

    let promptSent = false;
    const self = this;
    this._attachProgramStatus(id, terminal, title => {
      self._handleClaudeTitleChange(id, title, {
        onPendingPrompt: () => {
          const td = getTerminal(id);
          if (td && td.pendingPrompt && !promptSent) {
            promptSent = true;
            setTimeout(() => {
              self._api.terminal.input({ id, data: td.pendingPrompt + '\r' });
              updateTerminal(id, { pendingPrompt: null });
              self._postEnterExtended.add(id);
              self._cancelScheduledReady(id);
              self.updateTerminalStatus(id, 'working');
            }, 500);
            return true;
          }
          return false;
        }
      });
    });

    this._registerTerminalHandler(id,
      (data) => {
        terminal.write(data.data);
        resetOutputSilenceTimer(id);
      },
      remoteSessionKey
        ? (data) => { self._remoteTabs.onExit(id, data); self.closeTerminal(id, { closedBy: 'exit' }); }
        : () => self.closeTerminal(id, { closedBy: 'exit' })
    );

    const storedTermData = getTerminal(id);
    if (storedTermData) {
      storedTermData.handlers = { unregister: () => self._unregisterTerminalHandler(id) };
    }

    terminal.onData(data => {
      self._api.terminal.input({ id, data });
      const td = getTerminal(id);
      if (data === '\r' || data === '\n') {
        self._cancelScheduledReady(id);
        self.updateTerminalStatus(id, 'working');
        if (td && td.inputBuffer.trim().length > 0) {
          self._postEnterExtended.add(id);
          const title = extractTitleFromInput(td.inputBuffer);
          if (title) self.updateTerminalTabName(id, title);
          updateTerminal(id, { inputBuffer: '' });
        }
      } else if (data === '\x7f' || data === '\b') {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer.slice(0, -1) });
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        if (td) updateTerminal(id, { inputBuffer: td.inputBuffer + data });
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      self._api.terminal.resize({ id, cols: terminal.cols, rows: terminal.rows });
    });
    resizeObserver.observe(wrapper);

    if (storedTermData) {
      storedTermData.resizeObserver = resizeObserver;
    }

    const selectedFilter = projectsState.get().selectedProjectFilter;
    this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self.closeTerminal(id, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);

    this._setupTabDragDrop(tab);

    return id;
  }

  // ── Open file tab ──

  async openFileTab(filePath, project) {
    const terminals = terminalsState.get().terminals;
    let existingId = null;
    terminals.forEach((td, id) => {
      if (td.type === 'file' && td.filePath === filePath) {
        existingId = id;
      }
    });
    if (existingId) {
      this.setActiveTerminal(existingId);
      return existingId;
    }

    const id = `file-${Date.now()}`;
    // A remote (SSH) file is a URI: POSIX path rules, the async ssh.fs facade,
    // and media through the local remote-cache copy. Never the sync bridge.
    const isRemoteFile = projectFs.isRemote(filePath);
    const pathApi = isRemoteFile ? projectFs.remotePathApi : this._path;
    const fileName = pathApi.basename(filePath);
    const ext = fileName.lastIndexOf('.') !== -1 ? fileName.substring(fileName.lastIndexOf('.') + 1).toLowerCase() : '';
    const projectIndex = project ? getProjectIndex(project.id) : null;

    const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico', 'avif']);
    const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogg', 'mov']);
    const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'flac', 'aac', 'wma']);
    const PDF_EXTENSIONS = new Set(['pdf']);
    const MODEL_3D_EXTENSIONS = new Set(['obj', 'stl', 'gltf', 'glb']);
    const isImage = IMAGE_EXTENSIONS.has(ext);
    const isVideo = VIDEO_EXTENSIONS.has(ext);
    const isAudio = AUDIO_EXTENSIONS.has(ext);
    const isPdf = PDF_EXTENSIONS.has(ext);
    const is3D = MODEL_3D_EXTENSIONS.has(ext);
    const isMedia = isImage || isVideo || isAudio || isPdf || is3D;
    const isMarkdown = ext === 'md';

    let content = '';
    let fileSize = 0;
    let mediaLocalPath = null;
    if (isRemoteFile) {
      try {
        const stat = await projectFs.remoteFsPromises.stat(filePath);
        fileSize = stat.size;
        if (isMedia) {
          mediaLocalPath = await projectFs.mediaPath(filePath);
        } else {
          content = await projectFs.remoteFsPromises.readFile(filePath, 'utf-8');
        }
      } catch (e) {
        content = `Error reading file: ${e.message}`;
      }
    } else {
      try {
        const stat = await this._fsp.stat(filePath);
        fileSize = stat.size;
        if (!isMedia) {
          content = await this._fsp.readFile(filePath, 'utf-8');
        }
      } catch (e) {
        content = `Error reading file: ${e.message}`;
      }
    }

    let sizeStr;
    if (fileSize < 1024) sizeStr = `${fileSize} B`;
    else if (fileSize < 1024 * 1024) sizeStr = `${(fileSize / 1024).toFixed(1)} KB`;
    else sizeStr = `${(fileSize / (1024 * 1024)).toFixed(1)} MB`;

    const termData = {
      type: 'file',
      filePath,
      project,
      projectIndex,
      name: fileName,
      status: 'ready'
    };
    addTerminal(id, termData);

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    tab.className = 'terminal-tab file-tab status-ready';
    tab.dataset.id = id;
    const fileIcon = getFileIcon(fileName, false, false);
    tab.innerHTML = `
    <span class="file-tab-icon">${fileIcon}</span>
    <span class="tab-name">${escapeHtml(fileName)}</span>
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper file-wrapper';
    wrapper.dataset.id = id;

    let viewerBody;
    const fileUrl = projectFs.fileUrl(mediaLocalPath || filePath);
    // Fresh for the <img>/<video>/<audio> tags: Blink caches them by URL, so a
    // file reopened after a rewrite would show the old bytes. The PDF and 3D
    // loaders resolve sibling resources from the plain URL and keep it.
    const mediaUrl = projectFs.fileUrl(mediaLocalPath || filePath, { fresh: true });

    if (isRemoteFile && isMedia && !mediaLocalPath) {
      // The preview download failed (too large, host away): say why.
      viewerBody = `
    <div class="file-viewer-content">
      <pre class="file-viewer-code"><code>${escapeHtml(content)}</code></pre>
    </div>`;
    } else if (isImage) {
      viewerBody = `
    <div class="file-viewer-media">
      <img src="${escapeHtml(mediaUrl)}" alt="${escapeHtml(fileName)}" draggable="false" />
    </div>`;
    } else if (isVideo) {
      viewerBody = `
    <div class="file-viewer-media">
      <video controls src="${escapeHtml(mediaUrl)}"></video>
    </div>`;
    } else if (isAudio) {
      viewerBody = `
    <div class="file-viewer-media file-viewer-media-audio">
      <svg viewBox="0 0 24 24" fill="currentColor" width="64" height="64" style="opacity:0.3"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
      <audio controls src="${escapeHtml(mediaUrl)}"></audio>
    </div>`;
    } else if (isPdf) {
      viewerBody = `
    <div class="file-viewer-pdf" id="pdf-viewer-${id}">
      <div class="file-viewer-pdf-toolbar"></div>
      <div class="file-viewer-pdf-pages"></div>
    </div>`;
      termData.isPdf = true;
    } else if (is3D) {
      viewerBody = `
    <div class="file-viewer-3d" id="three-viewer-${id}"></div>`;
      termData.is3D = true;
      termData.modelExt = ext;
    } else if (isMarkdown) {
      const basePath = pathApi.dirname(filePath);
      const mdRenderer = createMdRenderer(basePath);
      const renderedHtml = mdRenderer.parse(content);
      const tocHtml = buildMdToc(content);
      const tocExpanded = getSetting('mdViewerTocExpanded') !== false;
      const lineCount = content.split('\n').length;

      const sourceHighlighted = highlight(content, 'md');
      const sourceLines = content.split('\n');
      const sourceLineNums = sourceLines.map((_, i) => `<span class="line-num">${i + 1}</span>`).join('\n');

      viewerBody = `
      <div class="md-viewer-wrapper">
        <div class="md-viewer-toc${tocExpanded ? '' : ' collapsed'}" id="md-toc-${id}">
          <button class="md-toc-toggle" title="${t('mdViewer.toggleToc')}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12h18M3 6h18M3 18h18"/></svg>
          </button>
          ${tocHtml}
        </div>
        <div class="md-viewer-content">
          <div class="md-viewer-body" id="md-body-${id}">${renderedHtml}</div>
          <div class="md-viewer-source" id="md-source-${id}" style="display:none">
            <div class="file-viewer-content">
              <div class="file-viewer-lines">${sourceLineNums}</div>
              <pre class="file-viewer-code"><code>${sourceHighlighted}</code></pre>
            </div>
          </div>
        </div>
      </div>`;

      sizeStr += ` \u00B7 ${lineCount} lines`;

      termData.isMarkdown = true;
      termData.mdViewMode = 'rendered';
      termData.mdRenderer = mdRenderer;
      termData.mdCleanup = null;
    } else {
      const highlightedContent = highlight(content, ext);
      const lineCount = content.split('\n').length;
      const lines = content.split('\n');
      const lineNums = lines.map((_, i) => `<span class="line-num">${i + 1}</span>`).join('\n');

      viewerBody = `
    <div class="file-viewer-content">
      <div class="file-viewer-lines">${lineNums}</div>
      <pre class="file-viewer-code"><code>${highlightedContent}</code></pre>
    </div>`;

      sizeStr += ` &middot; ${lineCount} lines`;
    }

    wrapper.innerHTML = `
    <div class="file-viewer-header">
      <span class="file-viewer-icon">${fileIcon}</span>
      <span class="file-viewer-name">${escapeHtml(fileName)}</span>
      <span class="file-viewer-meta">${sizeStr}</span>
      <span class="file-viewer-path" title="${escapeHtml(filePath)}">${escapeHtml(isRemoteFile ? require('../../../shared/remote-path').toPosix(filePath) : filePath)}</span>
    </div>
    ${viewerBody}
  `;

    container.appendChild(wrapper);
    document.getElementById('empty-terminals').style.display = 'none';

    if (termData.isPdf) {
      const pdfContainer = wrapper.querySelector('.file-viewer-pdf');
      // Sibling of renderer.bundle.js, not './dist/...': a dynamic import() in a
      // classic external script resolves against the SCRIPT url, so the old path
      // asked for dist/dist/... and 404'd, silently breaking the viewer.
      import('./pdf-viewer.bundle.js').then(m => {
        const viewer = m.renderPdf(pdfContainer, fileUrl);
        termData.viewerCleanup = () => viewer.destroy();
      }).catch(err => {
        pdfContainer.querySelector('.file-viewer-pdf-pages').innerHTML =
          `<div class="pdf-loading pdf-error">Failed to load PDF viewer: ${err.message}</div>`;
      });
    }

    if (termData.is3D) {
      const threeContainer = wrapper.querySelector('.file-viewer-3d');
      // Same script-relative resolution as the PDF viewer above.
      import('./three-viewer.bundle.js').then(m => {
        const viewer = m.render3D(threeContainer, fileUrl, termData.modelExt);
        termData.viewerCleanup = () => viewer.destroy();
      }).catch(err => {
        threeContainer.innerHTML =
          `<div class="file-viewer-3d-error">Failed to load 3D viewer: ${err.message}</div>`;
      });
    }

    if (isMarkdown) {
      const header = wrapper.querySelector('.file-viewer-header');
      const toggleBtn = document.createElement('button');
      toggleBtn.className = 'md-viewer-toggle-btn';
      toggleBtn.title = t('mdViewer.toggleSource');
      toggleBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 18l6-6-6-6"/><path d="M8 6l-6 6 6 6"/></svg>`;
      header.appendChild(toggleBtn);

      toggleBtn.addEventListener('click', () => {
        const bodyEl = wrapper.querySelector('.md-viewer-body');
        const sourceEl = wrapper.querySelector('.md-viewer-source');
        if (termData.mdViewMode === 'rendered') {
          bodyEl.style.display = 'none';
          sourceEl.style.display = '';
          termData.mdViewMode = 'source';
          toggleBtn.classList.add('active');
          toggleBtn.title = t('mdViewer.toggleRendered');
        } else {
          bodyEl.style.display = '';
          sourceEl.style.display = 'none';
          termData.mdViewMode = 'rendered';
          toggleBtn.classList.remove('active');
          toggleBtn.title = t('mdViewer.toggleSource');
        }
      });

      wrapper.addEventListener('click', (e) => {
        const copyBtn = e.target.closest('.chat-code-copy');
        if (copyBtn) {
          const code = copyBtn.closest('.chat-code-block')?.querySelector('code')?.textContent;
          if (code) {
            copyText(code);
            copyBtn.classList.add('copied');
            setTimeout(() => copyBtn.classList.remove('copied'), 1500);
          }
          return;
        }

        const link = e.target.closest('[data-md-link]');
        if (link) {
          e.preventDefault();
          if (e.ctrlKey) {
            this._api.dialog.openExternal(link.dataset.mdLink);
          }
          return;
        }

        const tocLink = e.target.closest('[data-toc-link]');
        if (tocLink) {
          e.preventDefault();
          const targetId = tocLink.dataset.tocLink;
          const targetEl = wrapper.querySelector(`#${targetId}`);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
          return;
        }
      });

      const tocToggle = wrapper.querySelector('.md-toc-toggle');
      if (tocToggle) {
        tocToggle.addEventListener('click', () => {
          const tocEl = wrapper.querySelector('.md-viewer-toc');
          tocEl.classList.toggle('collapsed');
          setSetting('mdViewerTocExpanded', !tocEl.classList.contains('collapsed'));
        });
      }

      let reloadTimer = null;
      const self = this;
      const unsubscribeWatch = this._api.dialog.onFileChanged((changedPath) => {
        if (changedPath !== filePath) return;
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(async () => {
          try {
            // A remote file's change comes from main's stat poll; read it back over ssh.
            const newContent = isRemoteFile
              ? await projectFs.remoteFsPromises.readFile(filePath, 'utf-8')
              : await self._fsp.readFile(filePath, 'utf-8');
            const bodyEl = document.getElementById(`md-body-${id}`);
            if (!bodyEl) return;
            const scroll = bodyEl.scrollTop;
            bodyEl.innerHTML = termData.mdRenderer.parse(newContent);
            bodyEl.scrollTop = scroll;
            const tocEl = document.getElementById(`md-toc-${id}`);
            if (tocEl) {
              const tocNav = tocEl.querySelector('.md-toc-nav');
              if (tocNav) {
                const newTocHtml = buildMdToc(newContent);
                if (newTocHtml) {
                  tocNav.outerHTML = newTocHtml;
                }
              }
            }
            const sourceEl = document.getElementById(`md-source-${id}`);
            if (sourceEl) {
              const sourceHighlighted = highlight(newContent, 'md');
              const sourceLines = newContent.split('\n');
              const lineNums = sourceLines.map((_, i) => `<span class="line-num">${i + 1}</span>`).join('\n');
              const linesEl = sourceEl.querySelector('.file-viewer-lines');
              const codeEl = sourceEl.querySelector('.file-viewer-code code');
              if (linesEl) linesEl.innerHTML = lineNums;
              if (codeEl) codeEl.innerHTML = sourceHighlighted;
            }
          } catch (e) { /* file temporarily unavailable during save */ }
        }, 300);
      });
      this._api.dialog.watchFile(filePath);

      termData.mdCleanup = () => {
        unsubscribeWatch();
        self._api.dialog.unwatchFile(filePath);
        clearTimeout(reloadTimer);
      };

      const contentEl = wrapper.querySelector('.md-viewer-content');
      const searchBarHtml = `
      <div class="md-viewer-search" id="md-search-${id}">
        <input type="text" placeholder="${t('mdViewer.searchPlaceholder')}" />
        <span class="md-search-count"></span>
        <button class="md-search-close" title="Escape">
          <svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>
        </button>
      </div>`;
      contentEl.insertAdjacentHTML('afterbegin', searchBarHtml);

      const searchBar = document.getElementById(`md-search-${id}`);
      const searchInput = searchBar.querySelector('input');
      const searchCount = searchBar.querySelector('.md-search-count');
      const searchClose = searchBar.querySelector('.md-search-close');
      let searchTimer = null;
      let currentMatchIdx = -1;

      wrapper.setAttribute('tabindex', '-1');

      function clearHighlights(bodyEl) {
        bodyEl.querySelectorAll('mark.md-search-hit').forEach(m => {
          const parent = m.parentNode;
          parent.replaceChild(document.createTextNode(m.textContent), m);
          parent.normalize();
        });
        currentMatchIdx = -1;
        searchCount.textContent = '';
      }

      function highlightMatches(bodyEl, query) {
        clearHighlights(bodyEl);
        if (!query) return;
        const lower = query.toLowerCase();
        const walker = document.createTreeWalker(bodyEl, NodeFilter.SHOW_TEXT);
        const hits = [];
        let node;
        while ((node = walker.nextNode())) {
          const idx = node.textContent.toLowerCase().indexOf(lower);
          if (idx !== -1) hits.push({ node, idx });
        }
        hits.forEach(({ node, idx }) => {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + query.length);
          const mark = document.createElement('mark');
          mark.className = 'md-search-hit';
          range.surroundContents(mark);
        });
        const allMarks = bodyEl.querySelectorAll('mark.md-search-hit');
        searchCount.textContent = allMarks.length > 0 ? `${allMarks.length}` : t('mdViewer.noResults');
        if (allMarks.length > 0) {
          currentMatchIdx = 0;
          allMarks[0].classList.add('md-search-current');
          allMarks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }

      function navigateMatch(forward) {
        const bodyEl = document.getElementById(`md-body-${id}`);
        if (!bodyEl) return;
        const marks = bodyEl.querySelectorAll('mark.md-search-hit');
        if (marks.length === 0) return;
        marks[currentMatchIdx]?.classList.remove('md-search-current');
        currentMatchIdx = forward
          ? (currentMatchIdx + 1) % marks.length
          : (currentMatchIdx - 1 + marks.length) % marks.length;
        marks[currentMatchIdx].classList.add('md-search-current');
        marks[currentMatchIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
        searchCount.textContent = `${currentMatchIdx + 1}/${marks.length}`;
      }

      wrapper.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'f') {
          e.preventDefault();
          e.stopPropagation();
          searchBar.classList.add('visible');
          searchInput.focus();
          searchInput.select();
        }
      });

      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          const bodyEl = document.getElementById(`md-body-${id}`);
          if (bodyEl && termData.mdViewMode === 'rendered') {
            highlightMatches(bodyEl, searchInput.value);
          }
        }, 400);
      });

      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          navigateMatch(!e.shiftKey);
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          const bodyEl = document.getElementById(`md-body-${id}`);
          if (bodyEl) clearHighlights(bodyEl);
          searchBar.classList.remove('visible');
          searchInput.value = '';
          wrapper.focus();
        }
      });

      searchClose.addEventListener('click', () => {
        const bodyEl = document.getElementById(`md-body-${id}`);
        if (bodyEl) clearHighlights(bodyEl);
        searchBar.classList.remove('visible');
        searchInput.value = '';
        wrapper.focus();
      });
    }

    this.setActiveTerminal(id);

    const self = this;
    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self.closeTerminal(id, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);

    this._setupTabDragDrop(tab);

    const selectedFilter = projectsState.get().selectedProjectFilter;
    this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    return id;
  }

  // ── Theme ──

  updateAllTerminalsTheme(themeId) {
    const theme = getTerminalTheme(themeId);
    const terminals = terminalsState.get().terminals;

    terminals.forEach((termData, id) => {
      if (termData.terminal && termData.terminal.options) {
        termData.terminal.options.theme = theme;
      }
    });
  }

  updateAllTerminalsFontSize(fontSize) {
    const terminals = terminalsState.get().terminals;
    const self = this;

    terminals.forEach((termData, id) => {
      if (!termData.terminal || !termData.terminal.options) return;
      termData.terminal.options.fontSize = fontSize;
      // Defer fit+resize to next frame so xterm.js can recalculate glyph dimensions first
      requestAnimationFrame(() => {
        // The atlas caches glyphs rasterised at the previous size; redrawing
        // from it lays the new size out on the old advance widths.
        clearGlyphAtlas(termData.terminal);
        if (termData.fitAddon) {
          try { termData.fitAddon.fit(); } catch (_) { /* container not measurable yet */ }
        }
        try { termData.terminal.refresh(0, termData.terminal.rows - 1); } catch (_) {}
        const { cols, rows } = termData.terminal;
        if (!cols || !rows) return;
        // The container did not change size, so the ResizeObserver stays quiet:
        // push the new grid to the PTY ourselves, through the same route the
        // observer would use (project-type namespace, or the PTY behind the tab).
        if (termData.ipcNamespace) {
          self._api[termData.ipcNamespace]?.resize({ projectIndex: termData.projectIndex, cols, rows });
        } else {
          self._api.terminal.resize({ id: self._ptyTarget(id), cols, rows });
        }
      });
    });
  }

  // ── Navigation ──

  _getVisibleTerminalIds() {
    const allTerminals = terminalsState.get().terminals;
    const currentFilter = projectsState.get().selectedProjectFilter;
    const projects = projectsState.get().projects;
    const filterProject = projects[currentFilter];

    const visibleTerminals = [];
    allTerminals.forEach((termData, id) => {
      const isVisible = currentFilter === null ||
        (filterProject && termData.project && sameProject(termData.project, filterProject));
      if (isVisible) {
        visibleTerminals.push(id);
      }
    });

    return visibleTerminals;
  }

  /** The next session waiting on the user, or back where the tour started (terminal/yourTurn.js). */
  nextWaiting() {
    return this._yourTurn.next();
  }

  focusNextTerminal() {
    const visibleTerminals = this._getVisibleTerminalIds();
    if (visibleTerminals.length === 0) return;

    const currentId = terminalsState.get().activeTerminal;
    const currentIndex = visibleTerminals.indexOf(currentId);

    let targetIndex;
    if (currentIndex === -1) {
      targetIndex = 0;
    } else {
      targetIndex = (currentIndex + 1) % visibleTerminals.length;
    }

    this.setActiveTerminal(visibleTerminals[targetIndex]);
  }

  focusPrevTerminal() {
    const visibleTerminals = this._getVisibleTerminalIds();
    if (visibleTerminals.length === 0) return;

    const currentId = terminalsState.get().activeTerminal;
    const currentIndex = visibleTerminals.indexOf(currentId);

    let targetIndex;
    if (currentIndex === -1) {
      targetIndex = 0;
    } else {
      targetIndex = (currentIndex - 1 + visibleTerminals.length) % visibleTerminals.length;
    }

    this.setActiveTerminal(visibleTerminals[targetIndex]);
  }

  // ── Chat terminal ──

  async _createChatTerminal(project, options = {}) {
    const { skipPermissions = false, name: customName = null, nameCustom = false, resumeSessionId = null, forkSession = false, resumeSessionAt = null, resumeDropsTurn = null, parentProjectId = null, initialPrompt = null, initialImages = null, initialModel = null, initialEffort = null, onSessionStart = null, systemPrompt = null, tabTag = null, draftPrompt = null, initialTickets = null, background = false } = options;

    const id = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let _chatSessionId = null;
    const isCloud = !!project.isCloud;
    const projectIndex = isCloud ? -1 : getProjectIndex(parentProjectId || project.id);
    const tabName = customName || project.name;
    const nowIsoChat = new Date().toISOString();

    const termData = {
      terminal: null,
      fitAddon: null,
      project,
      projectIndex,
      name: tabName,
      nameCustom: !!(customName && nameCustom),
      status: 'ready',
      inputBuffer: '',
      isBasic: false,
      mode: 'chat',
      chatView: null,
      tabId: generateTabId(parentProjectId || project.id || 'cloud'),
      createdAt: nowIsoChat,
      lastActivityAt: nowIsoChat,
      ...(parentProjectId ? { parentProjectId } : {}),
      ...(resumeSessionId ? { claudeSessionId: resumeSessionId } : {})
    };

    addTerminal(id, termData, { activate: !background });
    if (!isCloud) heartbeat(parentProjectId || project.id, 'terminal');

    const tabsContainer = document.getElementById('terminals-tabs');
    const tab = document.createElement('div');
    const mainProjectPath = parentProjectId ? projectsState.get().projects.find(p => p.id === parentProjectId)?.path : null;
    const isWorktreeChatTab = !!(mainProjectPath && project.path !== mainProjectPath);
    tab.className = `terminal-tab status-ready chat-mode${isWorktreeChatTab ? ' worktree-tab' : ''}`;
    tab.dataset.id = id;
    tab.tabIndex = 0;
    tab.setAttribute('role', 'tab');
    const worktreeIconHtmlChat = isWorktreeChatTab ? `<span class="tab-worktree-icon" title="Worktree"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4" cy="4" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><path d="M4 5.5v5M5.5 4h5M12 5.5v2.5a2 2 0 01-2 2H7"/></svg></span>` : '';
    const tabTagHtml = tabTag ? `<span class="tab-tag" style="background:${tabTag.color || 'var(--accent)'}20;color:${tabTag.color || 'var(--accent)'};border:1px solid ${tabTag.color || 'var(--accent)'}40">${escapeHtml(tabTag.label)}</span>` : '';
    tab.innerHTML = `
    <span class="status-dot"></span>
    ${worktreeIconHtmlChat}
    <span class="tab-name">${escapeHtml(tabName)}</span>
    ${tabTagHtml}
    ${isCloud ? '' : `<button class="tab-mode-toggle" title="${escapeHtml(t('chat.switchToTerminal'))}">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v12zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z"/></svg>
    </button>`}
    <button class="tab-close" aria-label="${escapeHtml(t('common.close'))}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>`;
    tabsContainer.appendChild(tab);

    const container = document.getElementById('terminals-container');
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper chat-wrapper';
    wrapper.dataset.id = id;
    container.appendChild(wrapper);

    // A chat of a remote project runs on its host like a terminal tab does, so
    // its tab carries the same host badge and holds the host. There is no PTY
    // here: the record only ever paints the badge (a chat reports a lost
    // connection in its own transcript). Answers false for a local project.
    if (!isCloud) this._remoteTabs.attach(id, { project, tabEl: tab, wrapperEl: wrapper, isClaude: true });

    document.getElementById('empty-terminals').style.display = 'none';

    const projSettings = isCloud ? {} : getProjectSettingsState(parentProjectId || project.id);
    const effectiveSkipPermissions = isCloud || skipPermissions || (projSettings.skipPermissions === true);
    const effectiveModel = initialModel || projSettings.chatModel || null;
    const effectiveEffort = initialEffort || projSettings.effortLevel || null;

    const self = this;
    const chatView = createChatView(wrapper, project, {
      terminalId: id,
      skipPermissions: effectiveSkipPermissions,
      resumeSessionId,
      forkSession,
      resumeSessionAt,
      resumeDropsTurn,
      initialPrompt,
      initialImages,
      // A session started from a ticket: its prompt is prefilled, not sent,
      // and the ticket is linked from the first moment.
      draftPrompt,
      initialTickets,
      background,
      initialModel: effectiveModel,
      initialEffort: effectiveEffort,
      builtinSystemPrompt: getBuiltinSystemPrompt(project.type),
      ...(systemPrompt ? { systemPrompt } : {}),
      onSessionStart: (sid) => {
        _chatSessionId = sid;
        noteChatSessionStart(id, sid);
        // A tab renamed before its session existed persists the name now,
        // under the id the tab keeps: a restored tab keeps its CLI id, and a
        // name filed under this start's handle would never be read again.
        const td = getTerminal(id);
        if (td?.nameCustom && td.name) self._setSessionCustomName(td.claudeSessionId || sid, td.name);
        if (onSessionStart) onSessionStart(sid);
      },
      onCliSessionId: (cliId, previousId) => self._carrySessionName(previousId, cliId),
      onTabRename: (name) => self.updateTerminalTabName(id, name),
      onStatusChange: (status, substatus) => self._updateChatTerminalStatus(id, status, substatus),
      onBackgroundChange: (count) => self.setTerminalBackgroundTasks(id, count),
      onModelChange: ({ family, tier }) => self._setChatTabModelTag(id, family, tier),
      onSwitchTerminal: (dir) => self._callbacks.onSwitchTerminal?.(dir),
      onSwitchProject: (dir) => self._callbacks.onSwitchProject?.(dir),
      onRunInTerminal: (handoff) => self._runCommandInTerminal(project, handoff),
      onForkSession: ({ resumeSessionId: forkSid, resumeSessionAt: forkAt, resumeDropsTurn: forkDrops, model: forkModel, effort: forkEffort, skipPermissions: forkSkipPerms }) => {
        const src = getTerminal(id);
        // A fork works on the same thing as its source: it joins its topic.
        const srcTopic = src?.topic || null;
        self._createChatTerminal(project, {
          resumeSessionId: forkSid,
          forkSession: true,
          resumeSessionAt: forkAt,
          resumeDropsTurn: forkDrops || null,
          skipPermissions: forkSkipPerms || false,
          initialModel: forkModel || null,
          initialEffort: forkEffort || null,
          name: `Fork: ${src?.name || tabName}`,
          nameCustom: !!src?.nameCustom
        }).then((forkId) => { if (forkId != null && srcTopic) self.setTabTopic(forkId, srcTopic); });
      },
    });
    const storedData = getTerminal(id);
    if (storedData) {
      storedData.chatView = chatView;
    }

    if (!background) this.setActiveTerminal(id);

    const selectedFilter = projectsState.get().selectedProjectFilter;
    if (background) preserveFocus(() => this.filterByProject(selectedFilter));
    else this.filterByProject(selectedFilter);
    if (this._callbacks.onRenderProjects) this._callbacks.onRenderProjects();

    tab.onclick = (e) => { if (!e.target.closest('.tab-close') && !e.target.closest('.tab-name-input') && !e.target.closest('.tab-mode-toggle')) self.setActiveTerminal(id); };
    tab.querySelector('.tab-name').ondblclick = (e) => { e.stopPropagation(); self._startRenameTab(id); };
    tab.querySelector('.tab-close').onclick = (e) => { e.stopPropagation(); self._confirmCloseTab(id, () => self.closeTerminal(id, { closedBy: 'user' })); };
    tab.oncontextmenu = (e) => self._showTabContextMenu(e, id);
    const modeToggleBtn = tab.querySelector('.tab-mode-toggle');
    if (modeToggleBtn) {
      modeToggleBtn.onclick = (e) => { e.stopPropagation(); self.switchTerminalMode(id); };
    }
    this._setupTabDragDrop(tab);

    return id;
  }

  // ── Switch terminal mode ──

  /**
   * Flip a tab between the Claude CLI in a PTY and the Agent SDK chat view.
   *
   * The conversation travels with it: both runtimes address the same session by
   * id, so the switch resumes rather than starting over. Without that the toggle
   * looked broken — you left a conversation and landed on a blank "Initializing
   * Claude Code…", with the session you came from still open in a PTY that
   * nothing could reach any more.
   *
   * @param {string|number} id - Tab id
   */
  async switchTerminalMode(id) {
    const termData = getTerminal(id);
    if (!termData || termData.isBasic) return;
    // A pilot stays a chat: the reports of the sessions it runs and its guards
    // only reach it there. Its toggle is hidden (terminal.css); this covers
    // every other way in.
    if (termData.topicRole === 'pilot' && termData.mode === 'chat') {
      try { require('./Toast').showToast({ type: 'warning', message: t('topics.pilotStaysChat') }); } catch (_) { /* no toast container yet */ }
      return;
    }
    // Re-entrancy guard: the chat->terminal leg awaits a PTY spawn, and a second
    // click during that window would tear down the half-built tab.
    if (this._modeSwitching.has(id)) return;

    // A teleport tab before its local copy exists: the replayed conversation
    // is only in the CLI, which the switch would kill (see _followTeleport).
    if (termData.teleport && !termData.teleport.linked && (termData.mode || 'terminal') === 'terminal') {
      try { require('./Toast').showToast({ type: 'info', message: t('cloudSessions.toggleWaiting') }); } catch (_) { /* no toast container yet */ }
      return;
    }

    const project = termData.project;
    const currentMode = termData.mode || 'terminal';
    const newMode = currentMode === 'terminal' ? 'chat' : 'terminal';
    const wrapper = document.querySelector(`.terminal-wrapper[data-id="${id}"]`);
    const tab = document.querySelector(`.terminal-tab[data-id="${id}"]`);

    if (!wrapper || !tab) return;

    this._modeSwitching.add(id);
    try {
      await this._switchTerminalMode(id, termData, project, currentMode, newMode, wrapper, tab);
    } finally {
      this._modeSwitching.delete(id);
    }
  }

  async _switchTerminalMode(id, termData, project, currentMode, newMode, wrapper, tab) {
    // Carried across the switch so the same conversation continues on the other
    // side: the chat view reports its SDK session id back into termData, and the
    // CLI takes it as --resume.
    const sessionId = termData.claudeSessionId || null;
    // A worktree tab runs somewhere other than the project root; project.path
    // would silently move it back to the main checkout.
    const cwd = termData.cwd || project.path;
    // The session that was waiting or had failed is the one being closed.
    this.setTerminalAttention(id, null);

    if (currentMode === 'terminal') {
      this._api.terminal.kill({ id: ptyIdOf(termData, id) });
      this._cleanupTerminalResources(termData);
      // The wrapper stays for the chat view: its paste must reach the input.
      this._unbindTerminalInput(wrapper);
      clearOutputSilenceTimer(id);
      this._cancelScheduledReady(id);
      // The outgoing terminal may still hold a 30s overlay-dismissal timer; it
      // would fire into a tab that is a chat by then.
      const pendingLoad = this._loadingTimeouts.get(id);
      if (pendingLoad) {
        clearTimeout(pendingLoad);
        this._loadingTimeouts.delete(id);
      }
    } else if (currentMode === 'chat') {
      if (termData.chatView) {
        termData.chatView.destroy();
      }
      // Drop the destroyed view now: the PTY spawn below is awaited, and
      // anything that activates the tab meanwhile would focus() a dead view.
      updateTerminal(id, { chatView: null });
    }

    wrapper.innerHTML = '';

    const self = this;

    if (newMode === 'chat') {
      wrapper.classList.add('chat-wrapper');
      tab.classList.add('chat-mode');

      const projSettings = getProjectSettingsState(termData.parentProjectId || project.id) || {};
      const chatView = createChatView(wrapper, project, {
        terminalId: id,
        // The CLI just wrote this session; pick it up instead of opening a blank one.
        resumeSessionId: sessionId,
        skipPermissions: getSetting('skipPermissions') || projSettings.skipPermissions === true,
        initialModel: projSettings.chatModel || null,
        initialEffort: projSettings.effortLevel || null,
        builtinSystemPrompt: getBuiltinSystemPrompt(project.type),
        onSessionStart: (sid) => noteChatSessionStart(id, sid),
        onCliSessionId: (cliId, previousId) => self._carrySessionName(previousId, cliId),
        onTabRename: (name) => self.updateTerminalTabName(id, name),
        onStatusChange: (status, substatus) => self._updateChatTerminalStatus(id, status, substatus),
        onBackgroundChange: (count) => self.setTerminalBackgroundTasks(id, count),
        onModelChange: ({ family, tier }) => self._setChatTabModelTag(id, family, tier),
        onSwitchTerminal: (dir) => self._callbacks.onSwitchTerminal?.(dir),
        onSwitchProject: (dir) => self._callbacks.onSwitchProject?.(dir),
        onRunInTerminal: (handoff) => self._runCommandInTerminal(project, handoff),
      });

      // ptyId cleared along with the PTY it named, so a later close does not try
      // to kill an id the main process may since have recycled.
      updateTerminal(id, { mode: 'chat', chatView, terminal: null, fitAddon: null, ptyId: null, status: 'ready' });

      const toggleBtn = tab.querySelector('.tab-mode-toggle');
      if (toggleBtn) {
        toggleBtn.title = t('chat.switchToTerminal');
        toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v12zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z"/></svg>';
      }

      chatView.focus();
    } else {
      wrapper.classList.remove('chat-wrapper');
      tab.classList.remove('chat-mode');

      // Raised before the awaits below, not after them. The chat view is
      // already destroyed and the wrapper emptied, so anything awaited from
      // here on is time the user spends looking at a blank rectangle — and
      // fetching the emulator chunk is now one of those things.
      const overlay = document.createElement('div');
      overlay.className = 'terminal-loading-overlay';
      overlay.innerHTML = `
      <div class="terminal-loading-spinner"></div>
      <div class="terminal-loading-text">${escapeHtml(t('terminals.loading'))}</div>
      <div class="terminal-loading-hint">${escapeHtml(t('terminals.loadingHint'))}</div>`;
      wrapper.appendChild(overlay);

      const xterm = await this._awaitXterm(loadXterm());
      if (!xterm) {
        // No PTY was spawned yet, so there is nothing to kill; the tab just
        // stays where the switch left it, as an error rather than a blank.
        wrapper.innerHTML = `<div class="terminal-error-state"><p>${escapeHtml(t('terminals.createError'))}</p></div>`;
        updateTerminal(id, { mode: 'terminal', chatView: null, terminal: null, fitAddon: null, ptyId: null, status: 'error' });
        return;
      }
      const { Terminal, FitAddon } = xterm;

      const terminalThemeId = getSetting('terminalTheme') || 'claude';
      const terminal = new Terminal({
        theme: getTerminalTheme(terminalThemeId),
        fontFamily: TERMINAL_FONTS.claude.fontFamily,
        fontSize: getSetting('terminalFontSize') || TERMINAL_FONTS.claude.fontSize,
        cursorBlink: true,
        scrollback: 5000
      });

      const fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);

      const remoteSessionKey = this._remoteSessionKey(project, termData.remoteSessionKey);
      const result = await this._api.terminal.create({
        ...(remoteSessionKey ? { sessionKey: remoteSessionKey } : {}),
        cwd,
        runClaude: true,
        skipPermissions: getSetting('skipPermissions') || false,
        // The chat ran as the project's account; the CLI that takes over the
        // same transcript has to authenticate as it too, or the resume lands
        // on whichever login the machine-wide store holds.
        accountId: getProjectAccount(project.id),
        // Continue the chat's conversation rather than opening a fresh one.
        ...(sessionId ? { resumeSessionId: sessionId } : {}),
        // Attribution for the output capture and the terminal_exit_code triggers.
        projectId: project.id,
        projectPath: project.path
      });

      if (result && typeof result === 'object' && result.success === false) {
        console.error('Failed to create terminal on mode switch:', result.error);
        terminal.dispose();
        wrapper.innerHTML = `<div class="terminal-error-state"><p>${escapeHtml(result.error || t('terminals.createError'))}</p></div>`;
        updateTerminal(id, { mode: 'terminal', chatView: null, terminal: null, fitAddon: null, ptyId: null, status: 'error' });
        if (this._callbacks.onNotification) {
          this._callbacks.onNotification('info', result.error || t('terminals.createError'), null);
        }
        return;
      }

      const ptyId = (result && typeof result === 'object') ? result.id : result;

      terminal.open(wrapper);
      attachWebglAddon(terminal, { enabled: getSetting('terminalWebglRenderer') !== false });
      registerOsc52Handler(terminal);
      this._registerFileLinks(terminal, id, project);

      updateTerminal(id, {
        mode: 'terminal',
        chatView: null,
        terminal,
        fitAddon,
        ptyId,
        status: 'loading',
        ...(remoteSessionKey ? { remoteSessionKey } : {})
      });
      if (remoteSessionKey) this._remoteTabs.attach(id, { project, tabEl: tab, wrapperEl: wrapper, isClaude: true });

      // Re-append rather than create: terminal.open() has just added the
      // emulator's own DOM to the wrapper, and the overlay has to stay the last
      // child, which is where it sat when it only ever covered the PTY spawn.
      wrapper.appendChild(overlay);
      this._loadingTimeouts.set(id, setTimeout(() => {
        self._loadingTimeouts.delete(id);
        self._dismissLoadingOverlay(id);
        const td = getTerminal(id);
        if (td && td.status === 'loading') self.updateTerminalStatus(id, 'ready');
      }, 30000));

      setTimeout(() => {
        const fitContainer = wrapper.closest('.terminal-wrapper') || wrapper;
        if (fitContainer.offsetWidth > 0 && fitContainer.offsetHeight > 0) {
          fitAddon.fit();
        } else {
          requestAnimationFrame(() => fitAddon.fit());
        }
      }, 100);

      // Tab id, not ptyId — these look the tab up for its xterm instance (that
      // is what preserves bracketed paste) and translate to the PTY themselves.
      // Handing them the raw ptyId made every lookup miss, so a switched tab
      // pasted multi-line text as a run of Enters.
      this._bindTerminalInput(wrapper, terminal, id);
      terminal.attachCustomKeyEventHandler(this._createTerminalKeyHandler(terminal, id, 'terminal-input'));

      this._attachProgramStatus(id, terminal, title => self._handleClaudeTitleChange(id, title));

      this._registerTerminalHandler(ptyId,
        (data) => {
          terminal.write(data.data);
          resetOutputSilenceTimer(id);
          const td = getTerminal(id);
          if (td?.project?.id) heartbeat(td.project.id, 'terminal');
        },
        () => self.closeTerminal(id, { closedBy: 'exit' }),
        id
      );

      const storedTermData = getTerminal(id);
      if (storedTermData) {
        storedTermData.handlers = { unregister: () => self._unregisterTerminalHandler(ptyId) };
      }

      terminal.onKey(() => {
        const td = getTerminal(id);
        if (td) td.lastInputAt = Date.now();
      });

      terminal.onData(data => {
        self._api.terminal.input({ id: ptyId, data });
        const td = getTerminal(id);
        if (td?.project?.id) heartbeat(td.project.id, 'terminal');
        if (data === '\r' || data === '\n') {
          self._cancelScheduledReady(id);
          self.updateTerminalStatus(id, 'working');
        }
      });

      const resizeObserver = new ResizeObserver(() => {
        fitAddon.fit();
        self._api.terminal.resize({ id: ptyId, cols: terminal.cols, rows: terminal.rows });
      });
      resizeObserver.observe(wrapper);

      if (storedTermData) {
        storedTermData.resizeObserver = resizeObserver;
      }

      const toggleBtn = tab.querySelector('.tab-mode-toggle');
      if (toggleBtn) {
        toggleBtn.title = t('chat.switchToChat');
        toggleBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>';
      }

      terminal.focus();
    }

    // classList rather than a regex over className: `/status-\w+/` matched
    // inside `substatus-thinking` first and rewrote that instead.
    tab.classList.remove('status-working', 'status-ready', 'status-loading', 'status-error',
      'substatus-thinking', 'substatus-tool', 'substatus-waiting');
    tab.classList.add(`status-${getTerminal(id)?.status || 'ready'}`);
    // The wrapper was emptied above, its pane's close button with it.
    this._split.apply();
  }

  // ── Cleanup ──

  cleanupProjectMaps(projectIndex) {
    this._fivemConsoleIds.delete(projectIndex);
    this._webappConsoleIds.delete(projectIndex);
    this._apiConsoleIds.delete(projectIndex);
    this._errorOverlays.delete(projectIndex);
    for (const key of this._typeConsoleIds.keys()) {
      if (key.endsWith(`-${projectIndex}`)) {
        this._typeConsoleIds.delete(key);
      }
    }
  }

  scheduleScrollAfterRestore(id) {
    const SILENCE_MS = 300;
    const MAX_WAIT_MS = 8000;
    const POLL_MS = 50;
    const self = this;

    const startTime = Date.now();

    const poll = setInterval(() => {
      const td = getTerminal(id);
      if (!td || !td.terminal || typeof td.terminal.scrollToBottom !== 'function') {
        clearInterval(poll);
        return;
      }

      const lastData = self._lastTerminalData.get(id);
      const silentFor = lastData ? Date.now() - lastData : Date.now() - startTime;
      const timedOut  = Date.now() - startTime >= MAX_WAIT_MS;

      if (silentFor >= SILENCE_MS || timedOut) {
        clearInterval(poll);
        td.terminal.scrollToBottom();
      }
    }, POLL_MS);
  }

  // ── MCP orchestration helpers ──
  // Consumed by the `tabs.js` MCP tool module via IPC triggers.

  getTabByTabId(tabId) {
    return getTerminalByTabId(tabId);
  }

  /**
   * @param {{ background?: boolean, hold?: { reason: string, by?: string|null }|null }} [opts]
   *   `hold`: the message puts the chat session on hold until the next one
   *   reaches it (terminal/sessionHold.js), `by` the tab that sent it. A
   *   terminal tab is never held: it cannot tell the user's typing apart, so
   *   nothing would ever lift it.
   */
  sendToTab(tabId, content, { background = false, hold = null } = {}) {
    const { markTabSend } = require('../../state/terminals.state');
    const found = getTerminalByTabId(tabId);
    if (!found) return { ok: false, error: `Tab not found: ${tabId}` };
    const { id, data } = found;
    const text = String(content ?? '');

    if (data.mode === 'chat') {
      if (!data.chatView) return { ok: false, error: 'Chat view not ready yet' };
      let held = false;
      try {
        if (typeof data.chatView.sendMessage === 'function') {
          const onHold = hold ? sessionHold.holdFrom(hold, terminalsState.get().terminals) : null;
          data.chatView.sendMessage(text, [], [], { background, ...(onHold ? { hold: onHold } : {}) });
          held = !!onHold;
        } else if (typeof data.chatView.submit === 'function') {
          data.chatView.submit(text);
        } else if (typeof data.chatView.send === 'function') {
          data.chatView.send(text);
        } else if (typeof data.chatView.setInputValue === 'function' && typeof data.chatView.submitCurrent === 'function') {
          data.chatView.setInputValue(text);
          data.chatView.submitCurrent();
        } else {
          return { ok: false, error: 'Chat view exposes no send API' };
        }
      } catch (e) {
        return { ok: false, error: e.message };
      }
      data.lastActivityAt = new Date().toISOString();
      // The turn starts asynchronously — see markTabSend / tabWaitMatches.
      markTabSend(data);
      return { ok: true, tabId, mode: 'chat', ...(held ? { held: true } : {}) };
    }

    if (data.isBasic || data.mode === 'terminal') {
      // Enter answers the CLI's approval dialog with its first entry, "Yes",
      // so typing into a tab that shows one is a grant by another route than
      // chat_respond_permission, and needs the same opt-in.
      if (refusesAgentInput(data)) {
        return { ok: false, error: PERMISSION_DIALOG_REFUSAL };
      }
      try {
        this._api.terminal.input({ id: ptyIdOf(data, id), data: text + (text.endsWith('\r') || text.endsWith('\n') ? '' : '\r') });
      } catch (e) {
        return { ok: false, error: e.message };
      }
      data.lastCommand = text;
      data.lastActivityAt = new Date().toISOString();
      markTabSend(data);
      return { ok: true, tabId, mode: 'terminal' };
    }

    return { ok: false, error: `Unsupported tab mode: ${data.mode}` };
  }

  getStatusForTab(tabId) {
    const { deriveTabStatus } = require('../../state/terminals.state');
    const found = getTerminalByTabId(tabId);
    if (!found) return null;
    const { id, data } = found;
    const status = deriveTabStatus(data);
    const base = {
      tabId,
      // A tab that switched out of chat mode keeps its `chat-…` key, so the PTY
      // has to come from termData rather than from the map key.
      ptyId: (() => { const p = ptyIdOf(data, id); return typeof p === 'number' ? p : null; })(),
      projectId: data.project?.id || null,
      projectName: data.project?.name || data.name || null,
      mode: data.mode || 'terminal',
      title: data.name || null,
      status,
      createdAt: data.createdAt || null,
      lastActivityAt: data.lastActivityAt || null,
    };

    if (data.mode === 'chat') {
      base.details = {
        claudeSessionId: data.claudeSessionId || null,
        lastMessageRole: data.lastMessageRole || null,
        tokensUsed: typeof data.tokensUsed === 'number' ? data.tokensUsed : null,
        contextWindow: typeof data.contextWindow === 'number' ? data.contextWindow : null,
        pendingPermission: data.pendingPermission
          ? { requestId: data.pendingPermission.requestId || null, tool: data.pendingPermission.tool || null, summary: data.pendingPermission.summary || null }
          : null,
      };
    } else {
      base.details = {
        lastCommand: data.lastCommand || null,
        isPromptReady: data.status === 'ready',
        exitCode: typeof data.exitCode === 'number' ? data.exitCode : null,
        claudeSessionId: data.claudeSessionId || null,
      };
    }
    return base;
  }

  closeTabByTabId(tabId, { background = false, closedBy = 'unknown' } = {}) {
    const found = getTerminalByTabId(tabId);
    if (!found) return { ok: false, error: `Tab not found: ${tabId}` };
    try {
      if (this.closeTerminal(found.id, { background, closedBy }) === false) {
        const count = this.pilotChildrenOf(found.id).length;
        return { ok: false, error: `Not closed: this tab is its topic's pilot and ${count} session(s) it runs are still open. A pilot closes after the sessions of its topic; close those first, or leave it open.` };
      }
      return { ok: true, tabId };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  listTabsSummary() {
    const { deriveTabStatus } = require('../../state/terminals.state');
    const terminals = terminalsState.get().terminals;
    const out = [];
    terminals.forEach((data, id) => {
      if (data.type === 'file' || data.type === 'fivem' || data.type === 'webapp' || data.type === 'api') return;
      if (!data.tabId) return;
      out.push({
        tabId: data.tabId,
        ptyId: typeof id === 'number' ? id : null,
        projectId: data.project?.id || null,
        projectName: data.project?.name || data.name || null,
        mode: data.mode || 'terminal',
        title: data.name || null,
        status: deriveTabStatus(data),
        createdAt: data.createdAt || null,
        lastActivityAt: data.lastActivityAt || null,
      });
    });
    return out;
  }

  // Wait for a tab to reach any of the target statuses (subscribe-based, no polling).
  // The loop itself lives in terminals.state.js, next to the status derivation it
  // depends on, so it can be tested without standing up a whole TerminalManager.
  waitForTab(tabId, opts) {
    return require('../../state/terminals.state').waitForTabStatus(tabId, opts);
  }

  // Wait for any of the given tabs to reach a target status.
  waitForAny(tabIds, opts) {
    return require('../../state/terminals.state').waitForAnyTabStatus(tabIds, opts);
  }

  // Read the buffered output (or chat message log) for a tab.
  // `afterCursor` returns only entries strictly greater; `maxEntries` caps size.
  readOutputForTab(tabId, { afterCursor = 0, maxEntries = 200 } = {}) {
    const found = getTerminalByTabId(tabId);
    if (!found) return { ok: false, error: `Tab not found: ${tabId}` };
    const { data } = found;
    const cap = Math.max(1, Math.min(Number(maxEntries) || 200, 1000));
    const after = Number(afterCursor) || 0;

    if (data.mode === 'chat') {
      const all = Array.isArray(data.chatMessages) ? data.chatMessages : [];
      const filtered = all.filter(m => (m.cursor || 0) > after);
      const tail = filtered.slice(-cap);
      const lastCursor = tail.length ? tail[tail.length - 1].cursor : (all.length ? all[all.length - 1].cursor : after);
      return {
        ok: true, tabId, mode: 'chat',
        messages: tail,
        lastCursor,
        truncated: filtered.length > tail.length,
      };
    }

    const all = Array.isArray(data.outputBuffer) ? data.outputBuffer : [];
    const filtered = all.filter(e => (e.cursor || 0) > after);
    const tail = filtered.slice(-cap);
    const lastCursor = tail.length ? tail[tail.length - 1].cursor : (all.length ? all[all.length - 1].cursor : after);
    return {
      ok: true, tabId, mode: 'terminal',
      entries: tail,
      lastCursor,
      truncated: filtered.length > tail.length,
    };
  }

  // Answer a pending permission on a chat tab programmatically (the MCP
  // `chat_respond_permission` tool). action: 'deny' | 'allow' | 'always-allow';
  // message optional, sent as feedback with a denial.
  // Granting needs `mcpPermissionGrantsEnabled`, checked here as well as in the
  // tool: anything can drop a trigger file, and an approval from outside the
  // app is one the user never saw. See the header of
  // resources/mcp-servers/tools/tabs.js.
  respondPermissionForTab(tabId, { action = 'deny', message = '', requestId = null } = {}) {
    const btnSelector = {
      'deny': '.chat-perm-btn[data-action="deny"], .chat-plan-btn[data-action="deny"]',
      'allow': '.chat-perm-btn[data-action="allow"], .chat-plan-btn[data-action="allow"]',
      'always-allow': '.chat-perm-btn[data-action="always-allow"]',
    }[action];
    if (!btnSelector) return { ok: false, error: `Unsupported action: ${action}` };
    if (action !== 'deny' && getSetting('mcpPermissionGrantsEnabled') !== true) {
      return { ok: false, error: `Action "${action}" refused: granting another tab's permissions over MCP is turned off in the settings` };
    }
    const found = getTerminalByTabId(tabId);
    if (!found) return { ok: false, error: `Tab not found: ${tabId}` };
    const { data } = found;
    if (data.mode !== 'chat') return { ok: false, error: 'Permission response only applies to chat tabs' };

    const pending = data.pendingPermission;
    if (!pending) return { ok: false, error: 'No pending permission on this tab' };
    const targetRequestId = requestId || pending.requestId;
    if (!targetRequestId) return { ok: false, error: 'Pending permission has no requestId' };

    // Find the matching DOM card and click the right button so the existing
    // ChatView flow runs (collapses the card, clears timers, updates status).
    const containerEl = data.chatView?.containerEl || data.element || document;
    const selector = `.chat-perm-card[data-request-id="${(window.CSS && CSS.escape) ? CSS.escape(targetRequestId) : targetRequestId}"]:not(.resolved), `
                   + `.chat-plan-card[data-request-id="${(window.CSS && CSS.escape) ? CSS.escape(targetRequestId) : targetRequestId}"]:not(.resolved)`;
    let card = null;
    try { card = containerEl.querySelector(selector); } catch (_) {}
    if (!card) {
      try { card = document.querySelector(selector); } catch (_) {}
    }
    if (!card) return { ok: false, error: 'Permission card not found in DOM' };

    const btn = card.querySelector(btnSelector);
    if (!btn) return { ok: false, error: `Button for action "${action}" not found` };

    // These clicks are an agent's, not the user's: the first deny click focuses
    // the feedback field, which must not take the caret from wherever they type.
    const clickError = preserveFocus(() => {
      // For deny: prefill the feedback input then click twice (first shows input, second sends).
      if (action === 'deny' && message) {
        try { btn.click(); } catch (_) {}
        const feedbackInput = card.querySelector('.chat-perm-feedback-input, .chat-plan-feedback-input');
        if (feedbackInput) feedbackInput.value = String(message);
        try { btn.click(); } catch (_) {}
        return null;
      }
      try { btn.click(); } catch (e) { return e; }
      return null;
    });
    if (clickError) return { ok: false, error: clickError.message };

    return { ok: true, tabId, requestId: targetRequestId, action };
  }

  // ── Destroy ──

  destroy() {
    for (const [id, timer] of this._readyDebounceTimers) {
      clearTimeout(timer);
    }
    this._readyDebounceTimers.clear();

    for (const [id, timer] of this._loadingTimeouts) {
      clearTimeout(timer);
    }
    this._loadingTimeouts.clear();

    this._terminalDataHandlers.clear();
    this._terminalExitHandlers.clear();
    this._postEnterExtended.clear();
    this._postSpinnerExtended.clear();
    this._terminalSubstatus.clear();
    this._lastTerminalData.clear();
    this._terminalContext.clear();
    this._tabActivationHistory.clear();
    this._remoteTabs.destroy();
    this._split.destroy();

    super.destroy();
  }
}

// ========== SINGLETON LEGACY BRIDGE ==========
let _instance = null;
function _getInstance() { if (!_instance) _instance = new TerminalManager(); return _instance; }

module.exports = {
  noteChatSessionStart,
  TerminalManager,
  createTerminal: (project, options) => _getInstance().createTerminal(project, options),
  closeTerminal: (id, opts) => _getInstance().closeTerminal(id, opts),
  captureTabSlot: (id) => _getInstance().captureTabSlot(id),
  restoreTabSlot: (id, slot) => _getInstance().restoreTabSlot(id, slot),
  setActiveTerminal: (id) => _getInstance().setActiveTerminal(id),
  filterByProject: (projectIndex) => _getInstance().filterByProject(projectIndex),
  countTerminalsForProject: (projectIndex) => _getInstance().countTerminalsForProject(projectIndex),
  getTerminalStatsForProject: (projectIndex) => _getInstance().getTerminalStatsForProject(projectIndex),
  showAll: () => _getInstance().showAll(),
  setCallbacks: (cbs) => _getInstance().setCallbacks(cbs),
  updateTerminalStatus: (id, status) => _getInstance().updateTerminalStatus(id, status),
  setTerminalAttention: (id, kind) => _getInstance().setTerminalAttention(id, kind),
  getTerminalSubstatus: (id) => _getInstance()._terminalSubstatus.get(id) || null,
  getTerminalLastTool: (id) => _getInstance()._terminalContext.get(id)?.lastTool || null,
  resumeSession: (project, sessionId, options) => _getInstance().resumeSession(project, sessionId, options),
  updateAllTerminalsTheme: (themeId) => _getInstance().updateAllTerminalsTheme(themeId),
  updateAllTerminalsFontSize: (fontSize) => _getInstance().updateAllTerminalsFontSize(fontSize),
  focusNextTerminal: () => _getInstance().focusNextTerminal(),
  nextWaiting: () => _getInstance().nextWaiting(),
  focusPrevTerminal: () => _getInstance().focusPrevTerminal(),
  openFileTab: (filePath, project) => _getInstance().openFileTab(filePath, project),
  createTypeConsole: (project, projectIndex) => _getInstance().createTypeConsole(project, projectIndex),
  closeTypeConsole: (id, projectIndex, typeId) => _getInstance()._closeTypeConsole(id, projectIndex, typeId),
  getTypeConsoleTerminal: (projectIndex, typeId) => _getInstance().getTypeConsoleTerminal(projectIndex, typeId),
  writeTypeConsole: (projectIndex, typeId, data) => _getInstance().writeTypeConsole(projectIndex, typeId, data),
  handleTypeConsoleError: (projectIndex, error) => _getInstance().handleTypeConsoleError(projectIndex, error),
  showTypeErrorOverlay: (projectIndex, error) => _getInstance().showTypeErrorOverlay(projectIndex, error),
  createFivemConsole: (project, projectIndex) => _getInstance().createFivemConsole(project, projectIndex),
  closeFivemConsole: (id, projectIndex) => _getInstance().closeFivemConsole(id, projectIndex),
  getFivemConsoleTerminal: (projectIndex) => _getInstance().getFivemConsoleTerminal(projectIndex),
  writeFivemConsole: (projectIndex, data) => _getInstance().writeFivemConsole(projectIndex, data),
  addFivemErrorToConsole: (projectIndex, error) => _getInstance().addFivemErrorToConsole(projectIndex, error),
  showFivemErrorOverlay: (projectIndex, error) => _getInstance().showFivemErrorOverlay(projectIndex, error),
  hideErrorOverlay: (projectIndex) => _getInstance().hideErrorOverlay(projectIndex),
  createWebAppConsole: (project, projectIndex) => _getInstance().createWebAppConsole(project, projectIndex),
  closeWebAppConsole: (id, projectIndex) => _getInstance().closeWebAppConsole(id, projectIndex),
  getWebAppConsoleTerminal: (projectIndex) => _getInstance().getWebAppConsoleTerminal(projectIndex),
  writeWebAppConsole: (projectIndex, data) => _getInstance().writeWebAppConsole(projectIndex, data),
  createApiConsole: (project, projectIndex) => _getInstance().createApiConsole(project, projectIndex),
  closeApiConsole: (id, projectIndex) => _getInstance().closeApiConsole(id, projectIndex),
  getApiConsoleTerminal: (projectIndex) => _getInstance().getApiConsoleTerminal(projectIndex),
  writeApiConsole: (projectIndex, data) => _getInstance().writeApiConsole(projectIndex, data),
  switchTerminalMode: (id) => _getInstance().switchTerminalMode(id),
  restoreRemoteTabs: (project) => _getInstance().restoreRemoteTabs(project),
  restoreSplitLayout: (projectId, saved, restoredIds) => _getInstance().restoreSplitLayout(projectId, saved, restoredIds),
  splitActive: (side) => _getInstance().splitActive(side),
  isTerminalShown: (id) => _getInstance().isTerminalShown(id),
  setScrapingCallback: (cb) => _getInstance().setScrapingCallback(cb),
  updateTerminalTabName: (id, name, opts) => _getInstance().updateTerminalTabName(id, name, opts),
  setTabPinned: (id, pinned) => _getInstance().setTabPinned(id, pinned),
  setTabTopic: (id, topic, opts) => _getInstance().setTabTopic(id, topic, opts),
  refreshLedMarks: () => _getInstance().refreshLedMarks(),
  revealTab: (id) => _getInstance().revealTab(id),
  listTopics: () => _getInstance().listTopics(),
  openTopic: (topicId) => _getInstance().openTopic(topicId),
  openTopicInfo: () => _getInstance().openTopicInfo(),
  newSessionInTopic: (topicId) => _getInstance().newSessionInTopic(topicId),
  renameTopic: (topicId, name) => _getInstance().renameTopic(topicId, name),
  recolorTopic: (topicId, color) => _getInstance().recolorTopic(topicId, color),
  newTopicFromTab: (id) => _getInstance()._newTopicFromTab(id),
  closeTopic: (topicId, opts) => _getInstance().closeTopic(topicId, opts),
  closeTabs: (ids, opts) => _getInstance().closeTabs(ids, opts),
  setTopicPilot: (id, opts) => _getInstance().setTopicPilot(id, opts),
  stopPiloting: (id) => _getInstance().stopPiloting(id),
  restorePilot: (id, saved) => _getInstance().restorePilot(id, saved),
  pilotOf: (topicId) => _getInstance().pilotOf(topicId),
  pilotChildrenOf: (id) => _getInstance().pilotChildrenOf(id),
  sayPilotStaysOpen: (id, count) => _getInstance().sayPilotStaysOpen(id, count),
  confirmCloseTopic: (topicId) => _getInstance().confirmCloseTopic(topicId),
  promptRenameTopic: (topicId) => _getInstance().promptRenameTopic(topicId),
  ungroupTopic: (topicId) => _getInstance().ungroupTopic(topicId),
  cleanupProjectMaps: (projectIndex) => _getInstance().cleanupProjectMaps(projectIndex),
  scheduleScrollAfterRestore: (id) => _getInstance().scheduleScrollAfterRestore(id),
  // MCP orchestration
  getTabByTabId: (tabId) => _getInstance().getTabByTabId(tabId),
  sendToTab: (tabId, content, opts) => _getInstance().sendToTab(tabId, content, opts),
  restoreHold: (id, saved) => _getInstance().restoreHold(id, saved),
  refusesAgentInput,
  getStatusForTab: (tabId) => _getInstance().getStatusForTab(tabId),
  closeTabByTabId: (tabId, opts) => _getInstance().closeTabByTabId(tabId, opts),
  listTabsSummary: () => _getInstance().listTabsSummary(),
  waitForTab: (tabId, opts) => _getInstance().waitForTab(tabId, opts),
  waitForAny: (tabIds, opts) => _getInstance().waitForAny(tabIds, opts),
  readOutputForTab: (tabId, opts) => _getInstance().readOutputForTab(tabId, opts),
  respondPermissionForTab: (tabId, opts) => _getInstance().respondPermissionForTab(tabId, opts),
};
