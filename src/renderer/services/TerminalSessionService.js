/**
 * TerminalSessionService
 * Persists and restores terminal sessions across app restarts.
 * Phase 04: Basic terminal tab persistence
 * Phase 06: Claude session ID capture + resume
 */

const { fs, path } = window.electron_nodeModules;
const { isCliFailureText } = require('../../shared/cli-failure-text');
const { isMissingFile } = require('../utils/fsErrors');

// Debounce timer for saves
let saveTimer = null;
const SAVE_DEBOUNCE_MS = 2000;

/**
 * The lead of a tab in its topic (terminal/topics.js leadOf) as it stands
 * now: read off the live lead, so its conversation id is the current one (a
 * context hand-off or an account switch gives it a new one), else as stored,
 * for a lead that closed and may come back resumed. Whether the topic's pilot
 * took the end of its work over (`yielded`) is the tab's, kept either way.
 */
function ledByNow(td, terminals) {
  const topics = require('../ui/components/terminal/topics');
  const stored = topics.normalizeLedBy(td.ledBy);
  for (const other of terminals.values()) {
    if (topics.leads(other, td)) return { ...topics.ledByOf(other), ...(stored?.yielded ? { yielded: true } : {}) };
  }
  return stored;
}

// When true, saveTerminalSessionsImmediate preserves existing explorer state from disk
// instead of overwriting with live getState() — used during terminal restore loop on cold start
let _skipExplorerCapture = false;

function setSkipExplorerCapture(value) {
  _skipExplorerCapture = value;
}

// The tabs of the last run are all in memory only once the startup restore has
// finished. Before that a save writes away the ones not restored yet, and all
// of them when the app quits before the restore even starts. Both savers wait
// for it; renderer.js settles it once the restore is over, failed or not.
let _restoreSettled = false;

function setRestoreSettled() {
  _restoreSettled = true;
}

// Saved tabs of remote (SSH) projects, held from startup until the user opens
// the project: nothing may connect before then, so they are not restored at
// boot. Kept in the saved file meanwhile, or the first save of the session
// would drop them. projectId -> { tabs, activeCwd, split }
const _pendingRemoteTabs = new Map();

// (projectId, indexOf) => saved split layout or null, set by TerminalManager.
// A provider rather than a require: the layout lives in a UI component, which
// itself requires this service.
let _splitLayoutProvider = null;

/** Where the split layouts come from when a session is saved. */
function setSplitLayoutProvider(provider) {
  _splitLayoutProvider = typeof provider === 'function' ? provider : null;
}

/** Hold a remote project's saved tabs until it is opened. */
function stashRemoteTabs(projectId, saved) {
  if (!projectId || !saved || !Array.isArray(saved.tabs) || saved.tabs.length === 0) return;
  _pendingRemoteTabs.set(projectId, { tabs: saved.tabs, activeCwd: saved.activeCwd || null, split: saved.split || null });
}

/** Hand a remote project's saved tabs over for restoring, once. */
function takeRemoteTabs(projectId) {
  const saved = _pendingRemoteTabs.get(projectId) || null;
  _pendingRemoteTabs.delete(projectId);
  return saved;
}

/**
 * Whether an id is ChatService's own handle (`chat-<ts>-<rand>`) rather than
 * the CLI's session id. Only the CLI's id names a transcript, so only it can
 * be resumed: a handle in its place means the tab never learned its
 * conversation's id, and resuming it fails with "no conversation found".
 *
 * @param {*} id
 * @returns {boolean}
 */
function isChatServiceHandle(id) {
  return typeof id === 'string' && id.startsWith('chat-');
}

/**
 * Get the session data file path.
 */
function getSessionFilePath() {
  const { dataDir } = require('../utils/paths');
  return path.join(dataDir, 'terminal-sessions.json');
}

/**
 * Load session data from disk.
 * @returns {Promise<Object|null>} Session data or null if not available/disabled
 */
async function loadSessionData() {
  try {
    const { getSetting } = require('../state/settings.state');
    if (!getSetting('restoreTerminalSessions')) return null;

    const filePath = getSessionFilePath();
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);

    // Validate structure
    if (!data || typeof data !== 'object' || !data.projects) return null;

    // Names written before the naming guard existed: a lapsed login was saved
    // as the tab's own title, so every restart restores a tab called "Not
    // logged in · Please run /login". Clearing it restores the default (the
    // project name); a name the user typed is theirs, whatever it says.
    for (const session of Object.values(data.projects)) {
      for (const tab of (session?.tabs || [])) {
        if (!tab.nameCustom && isCliFailureText(tab.name)) tab.name = null;
        // A tab saved under ChatService's handle: a fresh tab closed before its
        // first answer, or one whose CLI id a woken or restored session wrote
        // over. Resuming it fails on every restart, leaving an empty tab the
        // user has to close; it reopens as a new conversation under its name.
        if (isChatServiceHandle(tab.claudeSessionId)) tab.claudeSessionId = null;
      }
    }

    return data;
  } catch (e) {
    if (!isMissingFile(e)) {
      console.error('[TerminalSessionService] Error loading session data:', e);
    }
    return null;
  }
}

/**
 * Save terminal sessions to disk (debounced).
 */
function saveTerminalSessions() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTerminalSessionsImmediate();
  }, SAVE_DEBOUNCE_MS);
}

function _restoreEnabled() {
  const { getSetting } = require('../state/settings.state');
  return !!getSetting('restoreTerminalSessions');
}

/**
 * What the session file will hold, read from memory in one synchronous step:
 * both savers take it before anything awaits, so nothing can change it
 * halfway. Only the explorer state of projects not on screen comes from disk,
 * in _sessionData().
 */
function _snapshotSessions() {
  const { terminalsState } = require('../state/terminals.state');
  const { projectsState } = require('../state/projects.state');

  const terminals = terminalsState.get().terminals;
  const activeTerminalId = terminalsState.get().activeTerminal;
  const projects = projectsState.get().projects;
  const selectedFilter = projectsState.get().selectedProjectFilter;

  // Group terminals by project
  const projectSessions = {};
  // The ids behind each project's saved tabs, in saved order: a split layout
  // is saved as indices into `tabs`, computed from these at save time so a
  // tab reordered or closed earlier in the session cannot shift them.
  const savedTabIds = {};

  for (const [id, td] of terminals) {
    if (!td.project?.id) continue;
    // Skip project-type consoles (fivem, webapp, api, etc.) -- they can't be restored properly
    if (td.type && td.type !== 'terminal') continue;

    const projectId = td.project.id;
    if (!projectSessions[projectId]) {
      projectSessions[projectId] = { tabs: [], activeCwd: null, activeTabIndex: null };
    }

    const ledBy = td.topic && td.ledBy ? ledByNow(td, terminals) : null;
    const tab = {
      cwd: td.cwd || td.project.path,
      isBasic: td.isBasic || false,
      mode: td.mode || 'terminal',
      claudeSessionId: td.claudeSessionId || null,
      name: td.name || null,
      nameCustom: td.nameCustom || false,
      pinned: td.pinned || false,
      // The topic lives on its tabs and nowhere else (terminal/topics.js).
      ...(td.topic ? { topic: td.topic } : {}),
      // Its role in the topic: its pilot (terminal/topics.js).
      ...(td.topic && td.topicRole === 'pilot' ? { topicRole: 'pilot' } : {}),
      // Whether its name is locked by piloting rather than by the user, so
      // Stop piloting after a restart still gives it back to the AI naming.
      ...(td.topic && td.topicRole === 'pilot' && td.pilotNameLock ? { pilotNameLock: true } : {}),
      // The ticket a session opened for one works on, and its tracker
      // connection (services/TicketSessions.js).
      ...(td.ticketRef ? { ticketRef: td.ticketRef, ticketConnectionId: td.ticketConnectionId || null } : {}),
      // Reports its topic's sessions sent up and nobody has dealt with yet,
      // held ones included: those have not reached the pilot's conversation
      // (services/PilotReports.js).
      ...(Array.isArray(td.pilotReports) && td.pilotReports.length ? { pilotReports: td.pilotReports } : {}),
      // The session of its topic that opened it and leads it
      // (terminal/topics.js leadOf): named by its conversation too, since
      // every tab gets a new tab id after a restart.
      ...(ledBy ? { ledBy } : {}),
      // Put on hold by another session, or waiting for its pilot's answer:
      // still so after a restart, until a message reaches it
      // (terminal/sessionHold.js).
      ...(td.onHold ? { onHold: td.onHold } : {}),
      // A remote tab's ssh session key: its tmux session reattaches under it.
      ...(td.remoteSessionKey ? { remoteSessionKey: td.remoteSessionKey } : {}),
    };

    projectSessions[projectId].tabs.push(tab);
    (savedTabIds[projectId] || (savedTabIds[projectId] = [])).push(id);

    // Track active terminal's cwd and tab index
    if (id === activeTerminalId) {
      projectSessions[projectId].activeCwd = tab.cwd;
      projectSessions[projectId].activeTabIndex = projectSessions[projectId].tabs.length - 1;
    }
  }

  if (_splitLayoutProvider) {
    for (const [pid, ids] of Object.entries(savedTabIds)) {
      const indexOf = (tabId) => ids.findIndex((id) => tabId != null && String(id) === String(tabId));
      const split = _splitLayoutProvider(pid, indexOf);
      if (split) projectSessions[pid].split = split;
    }
  }

  // Remote projects not opened yet this session keep the tabs they had.
  for (const [pid, pending] of _pendingRemoteTabs) {
    if (!projectSessions[pid]) {
      projectSessions[pid] = { tabs: pending.tabs, activeCwd: pending.activeCwd, ...(pending.split ? { split: pending.split } : {}) };
    }
  }

  // The project on screen: its explorer state is live, the others' are on disk.
  const currentProject = (selectedFilter !== null && selectedFilter !== undefined && projects[selectedFilter])
    ? projects[selectedFilter] : null;
  const explorer = { capture: false, state: undefined };
  if (currentProject && !_skipExplorerCapture) {
    explorer.capture = true;
    try {
      const FileExplorer = require('../ui/components/FileExplorer');
      explorer.state = FileExplorer.getState();
    } catch (e) {
      // FileExplorer not initialized yet -- skip
    }
  }
  return { projectSessions, currentProject, explorer };
}

/** The snapshot plus the explorer state the file already holds. */
function _sessionData({ projectSessions, currentProject, explorer }, existingData) {
  // Merge existing explorer state from disk (preserve state for projects not currently active)
  for (const [pid, existing] of Object.entries((existingData && existingData.projects) || {})) {
    if (existing.explorer) {
      if (!projectSessions[pid]) {
        projectSessions[pid] = { tabs: [], activeCwd: null };
      }
      projectSessions[pid].explorer = existing.explorer;
    }
  }

  // Override current project's explorer state with live data
  if (explorer.capture) {
    if (!projectSessions[currentProject.id]) {
      projectSessions[currentProject.id] = { tabs: [], activeCwd: null };
    }
    if (explorer.state !== undefined) projectSessions[currentProject.id].explorer = explorer.state;
  }

  return {
    version: 1,
    savedAt: new Date().toISOString(),
    // Determine last opened project
    lastOpenedProjectId: currentProject ? currentProject.id : null,
    projects: projectSessions,
  };
}

/**
 * Save terminal sessions to disk immediately.
 */
async function saveTerminalSessionsImmediate() {
  clearTimeout(saveTimer);
  try {
    if (!_restoreEnabled() || !_restoreSettled) return;
    const snapshot = _snapshotSessions();
    const sessionData = _sessionData(snapshot, await loadSessionData());

    const filePath = getSessionFilePath();
    const tmpPath = filePath + '.tmp';
    await fs.promises.writeFile(tmpPath, JSON.stringify(sessionData, null, 2), 'utf8');
    await fs.promises.rename(tmpPath, filePath);
  } catch (e) {
    console.error('[TerminalSessionService] Error saving session data:', e);
  }
}

/**
 * Save now, synchronously, for an app that is quitting. Changes are saved 2 s
 * after they happen, and that timer never fires once the app quits; nor does
 * an awaited write, the window unloads between two awaits. So a new tab, a
 * rename or a pin made just before quitting was lost.
 *
 * Called on `app-will-quit`, which main sends before it kills the PTYs. Their
 * exits, which close their tabs, reach the renderer after it, so every tab is
 * still there when the snapshot is taken. Not on `beforeunload`: by then those
 * exits may have closed the tabs, and the save would write them away.
 */
function saveTerminalSessionsSync() {
  clearTimeout(saveTimer);
  try {
    if (!_restoreEnabled() || !_restoreSettled) return;
    const snapshot = _snapshotSessions();
    const filePath = getSessionFilePath();
    let existingData = null;
    try {
      existingData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      // Absent or unreadable: only other projects' explorer state is at stake,
      // as in the async save.
    }
    const sessionData = _sessionData(snapshot, existingData);
    // Not the async saver's `.tmp`: one still in flight would interleave with
    // this write, and the rename would publish a torn file.
    const tmpPath = filePath + '.quit.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(sessionData, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    console.error('[TerminalSessionService] Error saving session data:', e);
  }
}

/**
 * Clear saved sessions for a specific project.
 * @param {string} projectId
 */
async function clearProjectSessions(projectId) {
  try {
    const filePath = getSessionFilePath();
    const raw = await fs.promises.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (data && data.projects && data.projects[projectId]) {
      delete data.projects[projectId];
      await fs.promises.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
    }
  } catch (e) {
    if (!isMissingFile(e)) {
      console.error('[TerminalSessionService] Error clearing project sessions:', e);
    }
  }
}

/**
 * Clear all session data (e.g., when feature is disabled).
 */
async function clearAllSessions() {
  try {
    const filePath = getSessionFilePath();
    await fs.promises.unlink(filePath);
  } catch (e) {
    if (!isMissingFile(e)) {
      console.error('[TerminalSessionService] Error clearing all sessions:', e);
    }
  }
}

module.exports = {
  isChatServiceHandle,
  loadSessionData,
  saveTerminalSessions,
  saveTerminalSessionsImmediate,
  saveTerminalSessionsSync,
  clearProjectSessions,
  clearAllSessions,
  setSkipExplorerCapture,
  setRestoreSettled,
  setSplitLayoutProvider,
  stashRemoteTabs,
  takeRemoteTabs,
};
