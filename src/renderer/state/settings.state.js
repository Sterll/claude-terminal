/**
 * Settings State Module
 * Manages application settings
 */

// Use preload API for Node.js modules
const { fs } = window.electron_nodeModules;
const { fileExists, atomicWriteJSON } = require('../utils/fs-async');
const fsp = require('../utils/fs-async').fsp;
const { State } = require('./State');
const { settingsFile } = require('../utils/paths');

// Default settings
const defaultSettings = {
  editor: 'code', // 'code', 'cursor', 'webstorm', 'idea', 'custom'
  customEditorCommand: '', // Custom editor command when editor is 'custom'
  shortcut: typeof navigator !== 'undefined' && navigator.platform?.includes('Mac') ? 'Cmd+Shift+P' : 'Ctrl+Shift+P',
  skipPermissions: false,
  executionMode: 'safe', // 'safe' (default), 'auto' (SDK classifier), 'dangerous' (bypassPermissions)
  accentColor: '#d97706',
  terminalFontSize: 14, // Terminal font size in px (10-24)
  // GPU-accelerated terminal rendering. On by default; off falls back to the
  // DOM renderer, which is slower but immune to the driver-specific glyph
  // atlas faults behind #207 (ghost characters, caret a column off). There is
  // no way to detect those, so this stays a user decision.
  terminalWebglRenderer: true,
  // The shell a plain shell tab runs (issue #255). '' = PowerShell on Windows,
  // $SHELL elsewhere; else an id from main's terminalShells.detectShells(), or
  // 'custom' with the two fields below. Read in main, never sent over IPC.
  terminalShell: '',
  terminalShellCustomPath: '',
  terminalShellCustomArgs: '',
  // The terminal application "Open in external terminal" starts. '' = this
  // platform's usual one; 'custom' runs the command below, {path} = the folder.
  externalTerminal: '',
  externalTerminalProfile: '', // Windows Terminal profile name (-p)
  externalTerminalCustomCommand: '',
  notificationsEnabled: true,
  closeAction: 'ask', // 'ask', 'minimize', 'quit'
  shortcuts: {}, // Custom keyboard shortcuts overrides
  language: null, // null = auto-detect, 'fr' = French, 'en' = English
  compactProjects: true, // Compact project list (only show name when not active)
  customPresets: [], // Custom quick action presets [{name, command, icon}]
  aiCommitMessages: true, // Use Claude Haiku for AI commit messages
  defaultTerminalMode: 'terminal', // 'terminal' or 'chat' - default mode for new Claude terminals
  hooksEnabled: false, // Hooks installed in ~/.claude/settings.json
  hooksConsentShown: false, // User has seen the hooks consent prompt
  chatModel: null, // null = CLI default, or a model id from the catalog (e.g. 'opus[1m]', 'sonnet')
  enable1MContext: false, // Enable 1M token context window via betas flag
  effortLevel: 'high', // Effort level for chat sessions: low, medium, high, xhigh, max
  remoteEnabled: false, // Enable remote control via mobile PWA
  remotePort: 3712, // Port for the remote control WebSocket/HTTP server
  // Claude Code's own Remote Control: mirror chat sessions to claude.ai and the
  // Claude mobile app. Opt-in — it ships local transcripts off the machine.
  claudeRemoteControlEnabled: false,
  // Whether claude.ai may drive a mirrored session (prompts, interrupts,
  // permission answers) or only watch it.
  claudeRemoteControlDrive: true,
  // Launch `claude --rc` in terminal tabs too. Separate opt-in: it changes how
  // the real CLI starts, not just what this app mirrors.
  claudeRemoteControlTerminals: false,
  restoreTerminalSessions: true, // Restore terminal tabs from previous session on startup
  remoteSelectedIp: null, // Selected network interface IP for pairing URL (null = auto)
  remotePersistentPin: false, // Use a fixed PIN that never expires
  remotePersistentPinValue: '', // The custom 6-digit PIN value
  showDotfiles: true, // true = show dotfiles in file explorer (default), false = hide them
  // Keep the project tree docked beside the chat, the way it was before the
  // Files screen. The screen still owns the viewer and the session diffs; this
  // only borrows its tree while Claude is on screen.
  filesDockedInChat: false,
  filesDockWidth: null, // Width of that docked column, kept apart from the screen's pane
  explorerIgnorePatterns: [], // Additional ignore patterns for file explorer (user-configured)
  showTabModeToggle: true, // Show Chat/Terminal mode-switch button on terminal tabs
  tabRenameOnSlashCommand: false, // Rename terminal tab to slash command text when submitted
  confirmCloseTab: true, // Ask before a tab's × closes a running session (the dialog can turn this off)
  aiTabNaming: true, // Use AI (Haiku) to generate short tab names from messages
  sessionBriefEnabled: true, // Session brief at the top of the chat's side column (Haiku, written on request)
  cloudServerUrl: '', // Cloud relay server URL (e.g. 'https://cloud.example.com')
  cloudApiKey: '', // Cloud API key (e.g. 'ctc_abc123...')
  cloudAutoConnect: true, // Auto-connect to cloud relay on startup
  cloudAutoSync: true, // Auto-sync local changes to cloud
  cloudSyncSettings: true, // Sync app settings
  cloudSyncProjects: true, // Sync project list
  cloudSyncTimeTracking: true, // Sync time tracking + archives
  cloudSyncConversations: true, // Sync chat conversations
  cloudSyncSkills: false, // Sync skills & agents directories (opt-in)
  cloudSyncMcpConfigs: true, // Sync MCP server configs
  cloudSyncKeybindings: true, // Sync keybindings
  cloudSyncMemory: true, // Sync MEMORY.md
  cloudSyncHooksConfig: true, // Sync hooks config
  cloudSyncPlugins: true, // Sync installed plugins list
  cloudAutoUploadProjects: false, // When true, prompt before uploading new projects to cloud (never fires silently)
  cloudExcludeSensitiveFiles: true, // Exclude .env, keys, credentials from cloud sync (default: safe)
  globalShortcuts: {}, // Custom global shortcut overrides: { globalQuickPicker: 'Ctrl+Shift+X', ... }
  globalShortcutsEnabled: true, // Master toggle for OS-level global shortcuts
  terminalShortcuts: {}, // Terminal shortcut toggles (empty = all enabled by default)
  // Third-party project types from ~/.claude-terminal/project-types/. Off by
  // default and per-extension opt-in on top: the master switch only says the
  // feature may be used, an extension loads when its id is in the allowlist.
  // Extensions are declarative manifests — no third-party code runs in either
  // process. See design/project-type-extensions.md.
  projectTypeExtensionsEnabled: false,
  enabledProjectTypeExtensions: [], // Ids of extensions the user has opted into
  // Main kills the CPU-hungry processes a Claude session leaves behind (busy
  // loops a finished Bash command backgrounded, tool shells whose CLI died).
  // Read by the main-process OrphanReaper straight from settings.json.
  orphanReaperEnabled: true,
  // Anonymous telemetry is opt-out: on for a fresh install, and the first launch
  // says so in a notice that carries its own Disable button (see
  // showTelemetryNotice in renderer.js). Nothing is ever sent before that notice
  // has been shown, and nothing re-enables telemetry a user turned off - an
  // existing install already carries an explicit `telemetryEnabled` in
  // settings.json, so changing this default cannot flip a past decision.
  telemetryEnabled: true,
  telemetryUuid: null, // Random UUID for anonymous tracking
  // Error reports stay off unless the user asks for them: a stack trace is the
  // one payload that can carry something of theirs even with paths stripped.
  telemetryCategories: { app: true, features: true, errors: false },
  telemetryConsentShown: false, // Whether the telemetry notice has been shown
  agentColors: {}, // Custom colors per tool/agent name: { 'Grep': '#ff0000', 'my-agent': '#00ff00' }
  enableFollowupSuggestions: true, // Show AI-generated follow-up suggestion chips after Claude responds (uses Haiku)
  // Contextual feature suggestions (services/discovery): at most one a day, at the
  // moment a feature would help. Per-suggestion dismissals live in discovery.json.
  discoverySuggestionsEnabled: true,
  enhancePrompts: false, // Opt-in: reformulate prompts via Haiku for better prompt engineering before sending
  chromeBridgeEnabled: false, // Opt-in: let chat sessions drive Chrome via the Claude browser extension
  // Opt-in: let the MCP chat_respond_permission tool grant, not only deny, another
  // chat tab's permission request. Read-only over MCP, so an agent cannot turn it on.
  mcpPermissionGrantsEnabled: false,
  // Opt-in: "Always Allow" on a chat permission card switches the whole session
  // to bypassPermissions instead of allowing that one tool. Read-only over MCP.
  alwaysAllowBypassesSession: false,
  // Every tab is pinned by default: the grouped sidebar fits without overflow,
  // so the More menu is now opt-in rather than the default state.
  pinnedTabs: ['claude', 'dashboard', 'files', 'git', 'tickets', 'session-replay', 'tasks', 'control-tower', 'workspace', 'memory', 'timetracking', 'cost', 'database', 'skills', 'agents', 'plugins', 'mcp', 'workflows', 'errorlog', 'connectivity'],
  pinnedTabsBackfilled: ['workspace', 'errorlog', 'files', 'cost', 'tickets'], // Tabs already offered to pinnedTabs by _migrateSettings, never re-added after an unpin
  // Last filters of the Tickets screen (connection, status, people, grouping...). Never a key.
  ticketsView: null,
  activeTab: 'claude', // Last active sidebar tab (restored on restart)
  // Version this profile last ran. Null on a profile older than the What's new
  // panel, which is why an existing project list is what tells an upgrade from
  // a fresh install — see WhatsNew.shouldShow.
  lastSeenVersion: null,
  accountOnboardingDone: false, // First-launch "connect your Claude account" prompt, asked once (AccountLoginModal.maybeShowAccountOnboarding)
  projectImportDone: false, // First-launch "add the folders Claude Code was already used in" prompt, asked once (ProjectImportModal.maybeShowProjectImport)
  openProjectIds: [], // Projects with a tab in the project bar, in tab order (restored on restart)
  navigationMode: null, // 'tabs' | 'sidebar' | null = never chosen, ask once on next launch
  tabsOrder: null, // null = canonical order, otherwise array of all tabIds in custom order
  parallelMaxAgents: 3, // Default number of parallel agents for Parallel Task Manager (1-10)
  maxTurns: null, // null = no limit (SDK/CLI default), or a cap on API round-trips for the whole tab
  contextHandoffEnabled: false, // Past the threshold below, a chat writes a handoff summary and continues in a new session
  contextHandoffThreshold: 500000, // Context window occupancy (tokens) that triggers the handoff
  idleCompactEnabled: true, // An idle chat past 100k tokens is compacted before its prompt cache expires, or resumed on a summary after (chat/idleCompact.js)
  chatAutoCompactWindow: null, // Where the CLI compacts a chat on its own: null = the CLI's per-model default (near 400k on most 1M models), 1000000 = the full window, or tokens in 100k..1M. The handoff's window wins while it is on; read by ChatService at session start (shared/auto-compact.js)
  accountSwitchCarry: 'summary', // What a chat moved to another account takes along: 'summary' (a handoff summary) or 'full' (the whole history, re-read uncached). The last choice made in the switch dialogs
  chatHibernateMinutes: 15, // A chat tab idle this long (and not the open tab) closes its CLI process; the next message resumes it. 0 = never
  chatSubagentEffort: '', // Effort subagents run at when nothing else names one ('' = the conversation's), also the default of workflow Claude steps; read by ChatService at session start
  chatBlockWritesOutsideCwd: false, // Chat sessions get permissions.blockWritesOutsideWorkingDirectories (CLI 2.1.314+); also removes EnterWorktree/ExitWorktree. Read by ChatService at session start
  // Voice dictation (services/voice/VoiceDictation.js, Settings → Voice).
  voiceEngine: 'local', // 'local' = Whisper on this machine's GPU (model downloaded on request), 'groq' = the user's own Groq key
  voiceLocalModel: 'turbo', // Id from src/shared/voice-models.js
  voiceGroqModel: 'whisper-large-v3-turbo', // Id from VoiceService.MODELS
  voiceLanguage: 'app', // 'app' = the interface language, 'auto' = detected by Whisper, or an ISO code
  voiceInputDevice: '', // Microphone deviceId ('' = the system default); a mic that is gone falls back to the default
  autoClaudeMdUpdate: true, // Suggest CLAUDE.md updates after chat sessions
  dailyGoal: 0, // Daily time goal in minutes (0 = disabled)
  githubApiUrl: 'https://api.github.com', // GitHub API base URL (for GitHub Enterprise)
  githubHostname: 'github.com', // GitHub hostname for remote URL detection
  personaName: '', // User's name for persona (optional, injected into chat system prompt)
  personaInstructions: '', // Custom instructions for Claude persona (optional, appended to system prompt)
  discordRpcEnabled: true, // Discord Rich Presence ("Coding in {project} - Claude Terminal")
  discordRpcShowProject: true, // Include the project name in the Discord presence (off = generic)
  // Terminal colour scheme (src/renderer/ui/themes/terminal-themes.js), 'ambient' = derived from the app theme.
  // Declared here so a settings import keeps it: the import only copies keys present in these defaults.
  terminalTheme: 'claude',
  reduceMotion: false, // Freeze every animation, including the ambient scene (body.reduce-motion)
  // ── App theme and ambience (src/renderer/ambience/ThemeEngine.js) ──
  appTheme: 'classic', // Built-in theme id or a custom theme id; 'classic' = the original look, no scene
  customThemes: [], // User themes, same shape as the built-ins (themes.js): [{ id, name, scene, sceneParams, palette, glass, terminal, sound }]
  ambientMotion: true, // Animate the scene; off paints one still frame
  ambientQuality: 'medium', // Scene render resolution: 'low' (0.5x), 'medium' (0.75x), 'high' (1x device pixels)
  ambientFps: 30, // Frame cap while the window is focused (12 when unfocused)
  ambientPauseUnfocused: false, // Stop the scene entirely while the window is unfocused
  ambientBrightness: 0.7, // Scene brightness under the UI, 0.3..1 (a CSS brightness() on the canvas; the theme's scrim still applies)
  ambientSoundEnabled: false, // Play the ambient soundscape
  ambientSoundVolume: 0.5, // 0..1
  ambientSoundTrack: 'auto', // 'auto' = the theme's soundscape, or a soundscape id (AmbientSound.SOUNDSCAPES)
  layoutStyle: 'classic', // 'classic' | 'floating' (panes as rounded islands over the scene)
  layoutMode: 'standard', // 'standard' | 'focus' (one header, sidebar and tab rows hidden, Cmd/Ctrl+K for everything; src/renderer/ui/focusLayout.js)
  uiFont: 'system', // 'system' | 'rounded' | 'serif' | 'mono'
  chatWidth: 'full', // 'full' (edge to edge) | 'comfortable' (880px, centred, the scene shows on both sides) | 'narrow' (720px)
  chatWidthFullDefault: true, // Latch for the one-time move off the old 'comfortable' default (_migrateSettings); true from the first save on
  uiRadius: 'normal', // 'sharp' | 'normal' | 'round'
  uiBorders: 'subtle', // 'normal' | 'subtle' (faint borders, no structural separators) | 'none' (only form fields keep one)
  zenMode: false, // Hide the sidebar, project bar and titlebar stats: the conversation over the scene
  companionEnabled: true, // The pixel Claude along the bottom of the window (src/renderer/ui/companion/ClaudeCompanion.js)
  companionPromptDone: false, // Asked once whether they want it (setup wizard or src/renderer/ui/companion/prompt.js); hidden until then
};

const settingsState = new State({ ...defaultSettings });

/**
 * Get all settings
 * @returns {Object}
 */
function getSettings() {
  return settingsState.get();
}

/**
 * Get a specific setting
 * @param {string} key
 * @returns {*}
 */
function getSetting(key) {
  return settingsState.get()[key];
}

/**
 * Update settings
 * @param {Object} updates
 */
function updateSettings(updates) {
  settingsState.set(updates);
  saveSettings();
}

/**
 * Update a specific setting
 * @param {string} key
 * @param {*} value
 */
function setSetting(key, value) {
  settingsState.setProp(key, value);
  saveSettings();
}

/**
 * Sidebar tabs that arrived after pin lists already existed, each with the
 * tab it slots under (null: the end of the list). A new tab goes here, and
 * into `defaultSettings.pinnedTabsBackfilled` so a fresh profile, which
 * already starts with it pinned, does not count it as pending.
 * Workspace and Error Log were never in the default pinned set, so nobody
 * could have unpinned them; the grouped sidebar has room for them now.
 */
const PINNED_TAB_BACKFILLS = [
  { id: 'workspace', after: null },
  { id: 'errorlog', after: null },
  { id: 'files', after: 'dashboard' },     // the Project group
  { id: 'cost', after: 'timetracking' },   // the All projects group
  { id: 'tickets', after: 'git' },
];

/**
 * Load settings from file, with backup restore on corruption
 */
/**
 * Migrate saved settings from older formats
 * @param {Object} saved - parsed settings object (mutated in place)
 */
function _migrateSettings(saved) {
  // v1.3.0: Rename 'cloud-panel' tab → 'connectivity'
  if (Array.isArray(saved.pinnedTabs)) {
    const idx = saved.pinnedTabs.indexOf('cloud-panel');
    if (idx !== -1) saved.pinnedTabs[idx] = 'connectivity';
  }
  if (Array.isArray(saved.tabsOrder)) {
    const idx = saved.tabsOrder.indexOf('cloud-panel');
    if (idx !== -1) saved.tabsOrder[idx] = 'connectivity';
  }
  if (saved.activeTab === 'cloud-panel') {
    saved.activeTab = 'connectivity';
  }

  // Tabs added to the sidebar after a profile's pin list was saved get pinned
  // once, so they do not arrive hidden. Once only: `pinnedTabsBackfilled`
  // records each id as it is offered, and an id on that list is never put
  // back, so unpinning one afterwards sticks. Without the latch this ran on
  // every load and undid the unpin at each launch.
  // Artifacts is not back-filled: its nav button is hidden, so pinning it
  // would only widen the More dropdown with a tab that cannot be opened.
  if (Array.isArray(saved.pinnedTabs)) {
    const done = Array.isArray(saved.pinnedTabsBackfilled) ? saved.pinnedTabsBackfilled.slice() : [];
    for (const { id, after } of PINNED_TAB_BACKFILLS) {
      if (done.includes(id)) continue;
      done.push(id);
      if (saved.pinnedTabs.includes(id)) continue;
      const at = after ? saved.pinnedTabs.indexOf(after) : -1;
      saved.pinnedTabs.splice(at === -1 ? saved.pinnedTabs.length : at + 1, 0, id);
    }
    saved.pinnedTabsBackfilled = done;
  }

  // Same for a custom nav order. _applyTabsOrder re-inserts the tabs it knows
  // after the group anchor, so an id missing from the array gets pushed to the
  // bottom of its group — Files would sink below Tasks on any account that has
  // ever reordered the sidebar.
  if (Array.isArray(saved.tabsOrder) && saved.tabsOrder.length && !saved.tabsOrder.includes('files')) {
    const after = saved.tabsOrder.indexOf('dashboard');
    saved.tabsOrder.splice(after === -1 ? saved.tabsOrder.length : after + 1, 0, 'files');
  }
  if (Array.isArray(saved.tabsOrder) && saved.tabsOrder.length && !saved.tabsOrder.includes('cost')) {
    const after = saved.tabsOrder.indexOf('timetracking');
    saved.tabsOrder.splice(after === -1 ? saved.tabsOrder.length : after + 1, 0, 'cost');
  }
  if (Array.isArray(saved.tabsOrder) && saved.tabsOrder.length && !saved.tabsOrder.includes('tickets')) {
    const after = saved.tabsOrder.indexOf('git');
    saved.tabsOrder.splice(after === -1 ? saved.tabsOrder.length : after + 1, 0, 'tickets');
  }

  // The centred 880px column was the default until full width replaced it,
  // and the whole settings object is saved, so that old default sits in every
  // settings.json written meanwhile as if it had been chosen. Move it to full
  // width once; the latch keeps a column picked after this from being undone.
  if (saved.chatWidthFullDefault !== true) {
    if (saved.chatWidth === 'comfortable') saved.chatWidth = 'full';
    saved.chatWidthFullDefault = true;
  }
}

/**
 * Read and parse a settings JSON file.
 * Empty or whitespace-only content counts as unreadable: a truncated file is
 * as much a data loss as a corrupt one and must trigger the backup path.
 * @param {string} file
 * @returns {Promise<Object|null>}
 */
async function _readSettingsFile(file) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    if (!raw || !raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loadSettings() {
  const backupFile = `${settingsFile}.bak`;

  let saved = await _readSettingsFile(settingsFile);
  if (!saved) {
    const fromBackup = await _readSettingsFile(backupFile);
    if (fromBackup) {
      console.warn('Settings file missing, empty or corrupt - restored from backup');
      saved = fromBackup;
    } else if (await fileExists(settingsFile)) {
      console.error('Settings file unreadable and no usable backup - falling back to defaults');
    }
  }

  if (saved) {
    _migrateSettings(saved);
    settingsState.set({ ...defaultSettings, ...saved });
  }
}

/**
 * Listeners notified after a flush (success or error)
 * @type {Array<Function>}
 */
const _saveListeners = [];

/**
 * Register a listener called after each disk flush.
 * Callback receives `{ success: boolean, error?: Error }`.
 * @param {Function} fn
 * @returns {Function} unsubscribe
 */
function onSaveFlush(fn) {
  _saveListeners.push(fn);
  return () => {
    const idx = _saveListeners.indexOf(fn);
    if (idx !== -1) _saveListeners.splice(idx, 1);
  };
}

function _notifySaveListeners(result) {
  for (const fn of _saveListeners) {
    try { fn(result); } catch (_) {}
  }
}

/**
 * Save settings to file (debounced)
 */
let saveSettingsTimer = null;
function saveSettings() {
  clearTimeout(saveSettingsTimer);
  saveSettingsTimer = setTimeout(() => {
    saveSettingsImmediate();
  }, 500);
}

/**
 * Save settings to file immediately (no debounce)
 * Uses atomic write: tmp file -> backup old -> rename
 * Flushes are chained so two overlapping saves never interleave their
 * backup/rename steps on the same file.
 */
let _pendingSave = null;
async function saveSettingsImmediate() {
  clearTimeout(saveSettingsTimer);
  const prev = _pendingSave;
  const flush = (async () => {
    if (prev) {
      try { await prev; } catch (_) {}
    }
    return atomicWriteJSON(settingsFile, settingsState.get());
  })();
  _pendingSave = flush;
  try {
    await flush;
    _notifySaveListeners({ success: true });
  } catch (e) {
    console.error('Error saving settings:', e);
    _notifySaveListeners({ success: false, error: e });
  } finally {
    if (_pendingSave === flush) _pendingSave = null;
  }
}

/**
 * Reset settings to defaults
 */
function resetSettings() {
  settingsState.set({ ...defaultSettings });
  saveSettings();
}

/**
 * Get editor command for a given editor type
 * @param {string} editor
 * @returns {string}
 */
function getEditorCommand(editor) {
  if (editor === 'custom') {
    return settingsState.get().customEditorCommand || 'code';
  }
  const commands = {
    code: 'code',
    cursor: 'cursor',
    webstorm: 'webstorm',
    idea: 'idea'
  };
  return commands[editor] || 'code';
}

/**
 * Available editor options
 */
const EDITOR_OPTIONS = [
  { value: 'code', label: 'VS Code' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'webstorm', label: 'WebStorm' },
  { value: 'idea', label: 'IntelliJ IDEA' }
];

/**
 * Get notifications enabled state
 * @returns {boolean}
 */
function isNotificationsEnabled() {
  return settingsState.get().notificationsEnabled;
}

/**
 * Toggle notifications
 */
function toggleNotifications() {
  const current = settingsState.get().notificationsEnabled;
  setSetting('notificationsEnabled', !current);
}

module.exports = {
  settingsState,
  defaultSettings,
  getSettings,
  getSetting,
  updateSettings,
  setSetting,
  loadSettings,
  saveSettings,
  saveSettingsImmediate,
  resetSettings,
  getEditorCommand,
  EDITOR_OPTIONS,
  isNotificationsEnabled,
  toggleNotifications,
  onSaveFlush
};
