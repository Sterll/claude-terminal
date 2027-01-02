/**
 * ControlTowerPanel
 * One screen answering one question: which Claude session needs me right now?
 *
 * Sessions are grouped by what they need from the user — waiting, working,
 * resting — never by project, because "who is blocked" is the only ordering
 * that makes a board of twelve sessions readable at a glance. The project is
 * a label on the row, not a container.
 *
 * Only what cannot be done from the row itself sends the user elsewhere:
 * answering a permission or a question, interrupting a turn and replying to a
 * resting session all happen here. Everything else is one click into the tab.
 *
 * Drawn in the dashboard's vocabulary (`sectionHeadHtml`, `icon`) so the two
 * screens that summarise the user's work cannot drift apart.
 *
 * Data in: eventBus (terminal hooks) + chat IPC events + terminalsState.
 */

const { t } = require('../../i18n');
const { mountEmptyState } = require('../components/EmptyState');
const { createModal, showModal, closeModal, showPrompt } = require('../components/Modal');
const { escapeHtml } = require('../../utils');
const { normalizeTopic, newTopic } = require('../components/terminal/topics');
const { icon, sectionHeadHtml } = require('../../services/dashboard/briefing');

// ── Internal state ──────────────────────────────────────────────────────────

/** @type {Map<string, AgentInfo>} */
const _agents = new Map();

let _refreshTimer = null;
let _incidentCleanup = null;
// Root element of the currently rendered panel. The refresh timer watches it so it
// can stop itself if the panel is torn down through a path that never calls
// cleanup() (e.g. Ctrl+, jumping straight into Settings).
let _panelRootEl = null;
let _unsubscribers = [];
let _chatMessageUnlistener = null;
let _chatDoneUnlistener = null;
let _chatErrorUnlistener = null;
let _chatIdleUnlistener = null;
let _chatPermissionUnlistener = null;
let _chatPermissionResolvedUnlistener = null;
let _isLoaded = false;

// Cumulative cost across all sessions this app run
let _sessionCosts = new Map(); // agentKey -> cost

// Pending permission requests per chat session: sessionId -> permission data
const _pendingPermissions = new Map();

// Last assistant response per session, used as the one-line "what came out of
// it" on a finished row.
const _lastResponses = new Map();

/**
 * @typedef {Object} AgentInfo
 * @property {string} id
 * @property {'terminal'|'chat'} type
 * @property {string} projectName
 * @property {string} projectPath
 * @property {string|null} branch
 * @property {'THINKING'|'RUNNING_TOOL'|'WAITING'|'IDLE'|'DONE'|'ERROR'} status
 * @property {string|null} currentTool
 * @property {string|null} currentFile
 * @property {number} startTime
 * @property {number} cost
 * @property {number} totalTokens
 * @property {number|null} terminalId
 * @property {string|null} chatSessionId
 * @property {string|null} sessionName
 */

// ── Helpers ─────────────────────────────────────────────────────────────────

function _formatCost(usd) {
  if (!usd || usd < 0.0001) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

// Hook events deliver timestamps as ISO strings, terminal state as epoch ms —
// normalise to a number so duration math never yields NaN.
function _toEpochMs(ts) {
  if (typeof ts === 'number' && !isNaN(ts)) return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    if (!isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function _formatRelative(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 5) return t('controlTower.justNow');
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/**
 * Timestamp (ms) of the last USER interaction with an agent — keystrokes in
 * the terminal, messages sent to a chat session. Deliberately not output
 * activity: several sessions streaming at once would reshuffle the grid
 * every couple of seconds and make it impossible to focus on one.
 */
function _getLastActivityTs(agent) {
  if (agent.lastUserAt) return agent.lastUserAt;
  try {
    if (agent.terminalId != null) {
      const { terminalsState } = require('../../state/terminals.state');
      const td = terminalsState.get().terminals.get(agent.terminalId);
      if (td?.lastInputAt) return td.lastInputAt;
    }
  } catch { /* ignore */ }
  return agent.startTime || 0;
}

function _extractFile(toolInput) {
  if (!toolInput) return null;
  // Common file-related keys across Claude tools
  const keys = ['path', 'file_path', 'filepath', 'filename', 'file', 'output_file'];
  for (const k of keys) {
    if (toolInput[k] && typeof toolInput[k] === 'string') {
      // Return just the last 2 path segments for readability
      const parts = toolInput[k].replace(/\\/g, '/').split('/').filter(Boolean);
      return parts.slice(-2).join('/');
    }
  }
  // Also check command for shell tools
  if (toolInput.command && typeof toolInput.command === 'string') {
    return toolInput.command.slice(0, 40);
  }
  return null;
}

async function _getProjectBranch(projectPath) {
  // A remote (SSH) project has no local .git to read: ask git on its host,
  // and only while that host is connected (a card must never connect one).
  const remotePathLib = require('../../../shared/remote-path');
  const remote = remotePathLib.tryParse(projectPath);
  if (remote) {
    try {
      const { getHostStatus } = require('../../state/remoteHosts.state');
      if (getHostStatus(remote.profileId).state !== 'connected') return null;
      const branch = await window.electron_api.git.currentBranch({ projectPath });
      return typeof branch === 'string' && branch ? branch : null;
    } catch {
      return null;
    }
  }
  try {
    const { fileExists, fsp } = require('../../utils/fs-async');
    const path = window.electron_nodeModules.path;
    const headFile = path.join(projectPath, '.git', 'HEAD');
    if (!await fileExists(headFile)) return null;
    const content = (await fsp.readFile(headFile, 'utf8')).trim();
    if (content.startsWith('ref: refs/heads/')) {
      return content.slice('ref: refs/heads/'.length);
    }
    return content.slice(0, 7); // detached HEAD
  } catch {
    return null;
  }
}

function _resolveProject(projectId) {
  try {
    const { projectsState } = require('../../state/projects.state');
    return (projectsState.get().projects || []).find(p => p.id === projectId) || null;
  } catch { return null; }
}

function _getAllProjects() {
  try {
    const { projectsState } = require('../../state/projects.state');
    return projectsState.get().projects || [];
  } catch { return []; }
}

function _totalActiveCost() {
  let total = 0;
  _agents.forEach(a => { if (!a.hidden) total += (a.cost || 0); });
  // Also count past-session costs accumulated this run
  _sessionCosts.forEach((cost, key) => {
    if (!_agents.has(key)) total += (cost || 0);
  });
  return total;
}

function _activeAgentCount() {
  let count = 0;
  _agents.forEach(a => { if (!a.hidden && a.status !== 'DONE' && a.status !== 'ERROR') count++; });
  return count;
}

// ── Event bus wiring ─────────────────────────────────────────────────────────

function _projectHasChatTerminal(projectId) {
  try {
    const { terminalsState } = require('../../state/terminals.state');
    const terminals = terminalsState.get().terminals;
    for (const [, td] of terminals) {
      if (td.project?.id === projectId && td.mode === 'chat') return true;
    }
  } catch { /* ignore */ }
  return false;
}

function _wireEventBus() {
  let eventBus, EVENT_TYPES;
  try {
    const events = require('../../events/ClaudeEventBus');
    eventBus = events.eventBus;
    EVENT_TYPES = events.EVENT_TYPES;
  } catch { return; }

  _unsubscribers.push(
    eventBus.on(EVENT_TYPES.SESSION_START, async (e) => {
      if (!e.projectId) return;

      // Skip if this project runs in chat mode — covered by chat IPC events
      if (_projectHasChatTerminal(e.projectId)) {
        console.log('[CT] hooks SESSION_START skipped (chat mode):', e.projectId);
        return;
      }

      const project = _resolveProject(e.projectId);
      if (!project) return;

      // Find the terminal for this project to get the terminalId
      const terminalId = _findTerminalForProject(e.projectId);
      const key = `hooks:${e.projectId}`;
      console.log('[CT] hooks SESSION_START → key:', key, '| existing:', _agents.has(key));

      if (!_agents.has(key)) {
        _agents.set(key, {
          id: key,
          type: 'terminal',
          projectName: project.name,
          projectPath: project.path,
          branch: await _getProjectBranch(project.path),
          status: 'THINKING',
          currentTool: null,
          currentFile: null,
          startTime: _toEpochMs(e.timestamp),
          lastEventAt: Date.now(),
          cost: 0,
          totalTokens: 0,
          terminalId,
          chatSessionId: null
        });
      } else {
        const a = _agents.get(key);
        a.status = 'THINKING';
        a.lastEventAt = Date.now();
        a.terminalId = terminalId || a.terminalId;
      }
      _render();
    }),

    eventBus.on(EVENT_TYPES.TOOL_START, async (e) => {
      if (!e.projectId) return;
      if (_projectHasChatTerminal(e.projectId)) return;
      const key = `hooks:${e.projectId}`;
      console.log('[CT] hooks TOOL_START → key:', key, 'tool:', e.data?.toolName);
      if (!_agents.has(key)) {
        // Auto-create if SESSION_START was missed
        const project = _resolveProject(e.projectId);
        if (!project) return;
        _agents.set(key, {
          id: key,
          type: 'terminal',
          projectName: project.name,
          projectPath: project.path,
          branch: await _getProjectBranch(project.path),
          status: 'RUNNING_TOOL',
          currentTool: e.data?.toolName || null,
          currentFile: _extractFile(e.data?.input),
          startTime: _toEpochMs(e.timestamp),
          lastEventAt: Date.now(),
          cost: 0,
          totalTokens: 0,
          terminalId: _findTerminalForProject(e.projectId),
          chatSessionId: null
        });
      } else {
        const a = _agents.get(key);
        a.status = 'RUNNING_TOOL';
        a.lastEventAt = Date.now();
        a.currentTool = e.data?.toolName || a.currentTool;
        a.currentFile = _extractFile(e.data?.input) || a.currentFile;
      }
      _render();
    }),

    eventBus.on(EVENT_TYPES.TOOL_END, (e) => {
      if (!e.projectId) return;
      const key = `hooks:${e.projectId}`;
      const a = _agents.get(key);
      if (a) {
        a.status = 'THINKING';
        a.lastEventAt = Date.now();
        _render();
      }
    }),

    eventBus.on(EVENT_TYPES.TOOL_ERROR, (e) => {
      if (!e.projectId) return;
      const key = `hooks:${e.projectId}`;
      const a = _agents.get(key);
      if (a) {
        a.status = 'ERROR';
        a.lastEventAt = Date.now();
        _render();
      }
    }),

    eventBus.on(EVENT_TYPES.CLAUDE_DONE, (e) => {
      if (!e.projectId) return;
      const key = `hooks:${e.projectId}`;
      const a = _agents.get(key);
      if (a) {
        if (a.status === 'THINKING' || a.status === 'RUNNING_TOOL') a.unseenDone = true;
        a.status = a.unseenDone ? 'DONE' : 'IDLE';
        a.lastEventAt = Date.now();
        _render();
      }
    }),

    eventBus.on(EVENT_TYPES.CLAUDE_WORKING, (e) => {
      if (!e.projectId) return;
      const key = `hooks:${e.projectId}`;
      const a = _agents.get(key);
      if (a && (a.status === 'IDLE' || (a.status === 'DONE' && a.unseenDone))) {
        a.unseenDone = false;
        a.status = 'THINKING';
        a.lastEventAt = Date.now();
        _render();
      }
    }),

    eventBus.on(EVENT_TYPES.SESSION_END, (e) => {
      if (!e.projectId) return;
      const key = `hooks:${e.projectId}`;
      const a = _agents.get(key);
      if (a) {
        // Keep cost for cumulative total, then mark done
        _sessionCosts.set(key, (_sessionCosts.get(key) || 0) + (a.cost || 0));
        a.status = 'DONE';
        _render();
        // Remove after 5s so done sessions don't clog the view
        setTimeout(() => {
          _agents.delete(key);
          _render();
        }, 5000);
      }
    })
  );
}

function _findTerminalForProject(projectId) {
  try {
    const { terminalsState } = require('../../state/terminals.state');
    const terminals = terminalsState.get().terminals;
    let bestId = null;
    for (const [id, td] of terminals) {
      if (td.project?.id === projectId && !td.isBasic) {
        bestId = id;
      }
    }
    return bestId;
  } catch { return null; }
}

// ── Chat IPC wiring ──────────────────────────────────────────────────────────

function _wireChatEvents() {
  const api = window.electron_api;
  if (!api?.chat) return;

  _chatMessageUnlistener = api.chat.onMessage(({ sessionId, message }) => {
    if (!sessionId) return;
    const key = `chat:${sessionId}`;
    console.log('[CT] chat onMessage → key:', key, 'type:', message?.type, '| existing:', _agents.has(key));

    // Ensure agent entry exists
    if (!_agents.has(key)) {
      // Try to find session info from terminalsState chat mode
      const chatInfo = _findChatSession(sessionId);
      // A scan-created placeholder for this tab is superseded by this card
      if (chatInfo?.terminalId != null) {
        for (const [k, v] of _agents) {
          if (k !== key && k.startsWith('chat:') && v.terminalId === chatInfo.terminalId) _agents.delete(k);
        }
      }
      _agents.set(key, {
        id: key,
        type: 'chat',
        projectName: chatInfo?.projectName || 'Chat',
        projectPath: chatInfo?.projectPath || '',
        sessionName: chatInfo?.sessionName || null,
        branch: null,
        status: 'THINKING',
        currentTool: null,
        currentFile: null,
        startTime: Date.now(),
        cost: 0,
        totalTokens: 0,
        terminalId: chatInfo?.terminalId || null,
        chatSessionId: sessionId,
        model: null
      });
    }

    const a = _agents.get(key);
    if (!a) return;

    // Retry project resolution if it failed at creation (timing race)
    if (a.projectName === 'Chat' || !a.projectPath) {
      const chatInfo = _findChatSession(sessionId);
      if (chatInfo && chatInfo.projectName !== 'Chat') {
        a.projectName = chatInfo.projectName;
        a.projectPath = chatInfo.projectPath;
        if (chatInfo.terminalId) a.terminalId = chatInfo.terminalId;
        if (chatInfo.sessionName) a.sessionName = chatInfo.sessionName;
      }
    }

    // Exact model from SDK metadata (init message and per-turn assistant metadata)
    if (message.subtype === 'init' && message.model) {
      a.model = _formatModel(message.model) || a.model;
    }
    if (message.type === 'assistant' && message.message?.model) {
      a.model = _formatModel(message.message.model) || a.model;
    }

    // Reset to THINKING only when the USER sends a new message (not for result/assistant replies)
    if (message.type === 'user') a.lastUserAt = Date.now();
    if ((a.status === 'IDLE' || a.status === 'DONE') && message.type === 'user') {
      a.unseenDone = false;
      a.status = 'THINKING';
      a.currentTool = null;
      a.currentFile = null;
    }

    // Update cost and tokens from result messages — turn complete: stay DONE
    // (green) until the user opens the session from here
    if (message.type === 'result') {
      if (message.total_cost_usd != null) a.cost = message.total_cost_usd;
      if (message.usage) {
        a.totalTokens = (message.usage.input_tokens || 0) + (message.usage.output_tokens || 0);
      }
      if (a.status === 'THINKING' || a.status === 'RUNNING_TOOL') a.unseenDone = true;
      a.status = a.unseenDone ? 'DONE' : 'IDLE';
      a.currentTool = null;
      a.currentFile = null;
    }

    // Track tool usage from assistant messages
    if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) {
        if (block.type === 'tool_use') {
          a.status = 'RUNNING_TOOL';
          a.currentTool = block.name || null;
          a.currentFile = _extractFile(block.input) || a.currentFile;
        }
        // Capture last assistant text response
        if (block.type === 'text' && block.text) {
          _lastResponses.set(sessionId, block.text.slice(0, 800));
        }
      }
    }

    // Track usage from assistant turn metadata
    if (message.type === 'assistant' && message.message?.usage) {
      const u = message.message.usage;
      a.totalTokens = (u.input_tokens || 0) + (u.output_tokens || 0);
    }

    _render();
  });

  _chatIdleUnlistener = api.chat.onIdle(({ sessionId }) => {
    const key = `chat:${sessionId}`;
    const a = _agents.get(key);
    if (a) {
      if (a.status === 'THINKING' || a.status === 'RUNNING_TOOL') a.unseenDone = true;
      a.status = a.unseenDone ? 'DONE' : 'IDLE';
      _render();
    }
  });

  _chatDoneUnlistener = api.chat.onDone(({ sessionId, aborted }) => {
    const key = `chat:${sessionId}`;
    const a = _agents.get(key);
    if (a) {
      _sessionCosts.set(key, (_sessionCosts.get(key) || 0) + (a.cost || 0));
      a.status = aborted ? 'ERROR' : 'DONE';
      if (!aborted) a.unseenDone = true;
      _pendingPermissions.delete(sessionId);
      _render();
      // Keep the card while its tab is open — the session ended, but the tab
      // is still there and the grid must mirror the open tabs. Cards without
      // a live tab (unresolved terminal) still expire after 5s.
      setTimeout(() => {
        const cur = _agents.get(key);
        if (!cur) return;
        let tabAlive = false;
        try {
          const { terminalsState } = require('../../state/terminals.state');
          tabAlive = cur.terminalId != null && terminalsState.get().terminals.has(cur.terminalId);
        } catch { /* ignore */ }
        if (!tabAlive) {
          _agents.delete(key);
          _lastResponses.delete(sessionId);
        }
        _render();
      }, 5000);
    }
  });

  _chatErrorUnlistener = api.chat.onError(({ sessionId }) => {
    const key = `chat:${sessionId}`;
    const a = _agents.get(key);
    if (a) {
      a.status = 'ERROR';
      _pendingPermissions.delete(sessionId);
      _render();
    }
  });

  // Listen for permission requests to set WAITING state
  _chatPermissionUnlistener = api.chat.onPermissionRequest((data) => {
    const { sessionId, requestId, toolName, input } = data;
    if (!sessionId) return;

    const key = `chat:${sessionId}`;
    const a = _agents.get(key);
    if (a) {
      a.status = 'WAITING';
      // Store pending permission data for inline actions
      _pendingPermissions.set(sessionId, { requestId, toolName, input, data });
      _render();
    }
  });

  // The prompt was settled elsewhere — chat card, remote PWA, MCP, or the
  // 5-minute timeout — so the inline approve/deny would answer a request that
  // no longer exists. Drop it and let the card go back to working.
  _chatPermissionResolvedUnlistener = api.chat.onPermissionResolved(({ sessionId, requestId, reason }) => {
    const perm = _pendingPermissions.get(sessionId);
    if (!perm || perm.requestId !== requestId) return;
    _pendingPermissions.delete(sessionId);
    const a = _agents.get(`chat:${sessionId}`);
    // An interrupted turn ends through chat-done, which sets its own status.
    if (a && a.status === 'WAITING' && reason !== 'aborted') a.status = 'THINKING';
    _render();
  });
}

function _findChatSession(sessionId) {
  try {
    const { terminalsState } = require('../../state/terminals.state');
    const terminals = terminalsState.get().terminals;
    for (const [id, td] of terminals) {
      // claudeSessionId is set by ChatView: updateTerminal(id, { claudeSessionId: sessionId })
      // Also match directly on the terminal id (same format: chat-TIMESTAMP-RANDOM)
      if (td.claudeSessionId === sessionId || id === sessionId) {
        return {
          projectName: td.project?.name || 'Chat',
          projectPath: td.project?.path || '',
          terminalId: id,
          sessionName: td.name || null
        };
      }
    }
  } catch { /* ignore */ }
  return null;
}

// ── Terminals state scan ─────────────────────────────────────────────────────

/**
 * Ensure a chat tab has a card from the moment the tab exists. IPC events
 * drive status/cost once the first message is sent; before that the tab is
 * still an open session and must show up in the grid. The card key follows
 * the IPC session id (td.claudeSessionId) once assigned — stale cards still
 * keyed on this tab are migrated out.
 */
function _ensureChatAgent(terminalId, td) {
  let changed = false;
  const key = `chat:${td.claudeSessionId || terminalId}`;

  // The IPC session id replaces the placeholder key once the first message is
  // sent (and again after a session ends and a new one starts in the same
  // tab) — drop any older card still pointing at this tab.
  for (const [k, a] of _agents) {
    if (k !== key && k.startsWith('chat:') && a.terminalId === terminalId) {
      _agents.delete(k);
      changed = true;
    }
  }

  if (!_agents.has(key)) {
    _agents.set(key, {
      id: key,
      type: 'chat',
      projectName: td.projectName || td.project?.name || 'Chat',
      projectPath: td.projectPath || td.project?.path || '',
      sessionName: td.name || null,
      branch: null,
      status: 'IDLE',
      currentTool: null,
      currentFile: null,
      startTime: _toEpochMs(td.createdAt),
      cost: 0,
      totalTokens: 0,
      terminalId,
      chatSessionId: td.claudeSessionId || null,
      model: null
    });
    return true;
  }

  const a = _agents.get(key);
  a.terminalId = terminalId;
  if (td.claudeSessionId && !a.chatSessionId) a.chatSessionId = td.claudeSessionId;
  // Repair metadata the event handler could not resolve at creation time
  const pn = td.projectName || td.project?.name;
  if (pn && a.projectName !== pn) { a.projectName = pn; changed = true; }
  const pp = td.projectPath || td.project?.path || '';
  if (pp && a.projectPath !== pp) { a.projectPath = pp; changed = true; }
  const name = td.name || null;
  if (a.sessionName !== name) { a.sessionName = name; changed = true; }
  return changed;
}

/**
 * True when the visible tail of the terminal looks like an interactive prompt
 * (permission request, y/n question). The CLI title drops to "ready" while a
 * permission prompt is on screen, so status alone would misread it as idle.
 */
function _bufferTailLooksLikePrompt(td) {
  try {
    const buf = td?.terminal?.buffer?.active;
    if (!buf) return false;
    const lines = [];
    for (let i = buf.length - 1; i >= 0 && lines.length < 8; i--) {
      lines.unshift(buf.getLine(i)?.translateToString(true) || '');
    }
    const tail = lines.join('\n');
    // "❯ 1." matches any numbered option list (permission prompts, questions)
    return /\b(Do you want|Allow|Approve|Proceed\?|yes\/no|y\/n)\b|❯\s*1\./i.test(tail);
  } catch { return false; }
}

/**
 * Derive the Control Tower status for a CLI terminal session from the terminal
 * state plus TerminalManager's scraped substatus (thinking / tool / waiting).
 */
function _deriveTerminalAgentStatus(td, id) {
  if (td.status === 'error') return { status: 'ERROR', tool: null };
  if (td.pendingPermission) return { status: 'WAITING', tool: null };

  let sub = null, tool = null;
  try {
    const TerminalManager = require('../components/TerminalManager');
    sub = TerminalManager.getTerminalSubstatus?.(id) || null;
    tool = TerminalManager.getTerminalLastTool?.(id) || null;
  } catch { /* ignore */ }

  if (sub === 'waiting') return { status: 'WAITING', tool };
  if (td.status === 'working' || td.status === 'loading') {
    return sub === 'tool_calling'
      ? { status: 'RUNNING_TOOL', tool }
      : { status: 'THINKING', tool: null };
  }
  if (_bufferTailLooksLikePrompt(td)) return { status: 'WAITING', tool: null };
  return { status: 'IDLE', tool: null };
}

// Recognise a model reference in terminal output, e.g. "claude-sonnet-4-6",
// "Sonnet 4.6", "fable". Keep in sync with Anthropic model family names.
const MODEL_PATTERN = /(?:claude-)?(fable|mythos|opus|sonnet|haiku)(?:[-\s]?([0-9][\d.-]*))?/i;

function _formatModel(raw) {
  if (!raw) return null;
  const m = String(raw).match(MODEL_PATTERN);
  if (!m) return null;
  const family = m[1].toUpperCase();
  const version = (m[2] || '').replace(/-/g, '.').replace(/\.$/, '');
  return version ? `${family} ${version}` : family;
}

/**
 * Best-effort model detection for CLI terminals: take the most recent model
 * mention from the captured output buffer. Chat sessions get the exact model
 * from SDK messages instead.
 */
function _detectTerminalModel(td, sinceCursor = 0) {
  const entries = td?.outputBuffer;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  // Newest mention wins (the model can change mid-session via /model).
  // `sinceCursor` bounds the walk to output that arrived since the last scan:
  // the buffer holds up to 500 KB per terminal, and a session that never names
  // its model would otherwise re-scan all of it on every 2s tick.
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].cursor <= sinceCursor) break;
    const m = (entries[i].text || '').match(MODEL_PATTERN);
    if (m) return _formatModel(m[0]);
  }
  return null;
}

async function _scanTerminals() {
  let changed = false;
  try {
    const { terminalsState } = require('../../state/terminals.state');
    const terminals = terminalsState.get().terminals;
    for (const [id, td] of terminals) {
      // Only track Claude sessions (not basic shells, file viewers, fivem/webapp)
      if (td.isBasic || td.type === 'fivem' || td.type === 'webapp' || td.type === 'file') continue;

      // Chat tabs: IPC events drive status once the first message is sent,
      // but the card must exist as soon as the tab does — every open tab in
      // the Claude view is an open session in the grid.
      if (td.mode === 'chat') {
        // Switched back from terminal mode — drop the stale per-terminal card
        if (_agents.delete(`terminal:${id}`)) changed = true;
        if (_ensureChatAgent(id, td)) changed = true;
        continue;
      }

      const key = `terminal:${id}`;
      // A chat tab switched to terminal mode keeps its chat card otherwise, and
      // that card is frozen: its status comes from SDK events that no longer
      // arrive. Drop it so the tab is represented by its terminal card only.
      for (const [k, a] of _agents) {
        if (k.startsWith('chat:') && a.terminalId === id) {
          _agents.delete(k);
          if (a.chatSessionId) _lastResponses.delete(a.chatSessionId);
          changed = true;
        }
      }
      const derived = _deriveTerminalAgentStatus(td, id);
      if (!_agents.has(key)) {
        _agents.set(key, {
          id: key,
          type: 'terminal',
          projectName: td.projectName || td.project?.name || 'Unknown',
          projectPath: td.projectPath || td.project?.path || '',
          branch: td.projectPath ? await _getProjectBranch(td.projectPath) : null,
          status: derived.status,
          currentTool: derived.tool,
          currentFile: null,
          startTime: _toEpochMs(td.createdAt),
          cost: 0,
          totalTokens: 0,
          terminalId: id,
          chatSessionId: null,
          sessionName: td.name || null,
          model: _detectTerminalModel(td),
          _modelCursor: td.outputCursor ?? (td.outputBuffer?.length || 0),
          _firstSeenAt: Date.now(),
          _realWork: (derived.status === 'THINKING' || derived.status === 'RUNNING_TOOL') && !!td.lastInputAt
        });
        changed = true;
      } else {
        const a = _agents.get(key);
        // Track output flow first — it feeds both model detection and the
        // still-working override below
        const cursor = td.outputCursor ?? (td.outputBuffer?.length || 0);
        if (cursor !== a._modelCursor) {
          const prevCursor = a._modelCursor;
          a._modelCursor = cursor;
          a._lastOutputAt = Date.now();
          const model = _detectTerminalModel(td, prevCursor);
          if (model && model !== a.model) {
            a.model = model;
            changed = true;
          }
        }

        // Sessions restored at app start replay their transcript: the replayed
        // spinner titles set td.status 'working' with nothing actually running,
        // and the replay output looks like activity. Two guards keep them
        // honest: (1) interaction gate — only sessions the user typed in this
        // run get the output override and the sticky-DONE treatment; (2) stale
        // demotion — a genuinely working CLI animates its spinner through the
        // PTY, so "working" with no output for 15s is not working.
        const interacted = !!td.lastInputAt;
        let next = derived;
        let stale = false;
        const lastOut = a._lastOutputAt || a._firstSeenAt || 0;
        if ((next.status === 'THINKING' || next.status === 'RUNNING_TOOL') &&
            lastOut && Date.now() - lastOut > 15000) {
          next = { status: 'IDLE', tool: null };
          stale = true;
        }

        // Real work = the CLI itself reported a working state (scraped title)
        // in a session the user typed in this run. Only real work may later
        // turn green: the output-override below is a display aid, and letting
        // it feed sticky-DONE turned every restored session green at startup.
        if (interacted && !stale &&
            (derived.status === 'THINKING' || derived.status === 'RUNNING_TOOL')) {
          a._realWork = true;
        }

        // Title/status can read idle while output is still streaming (e.g. a
        // subagent working inside the session) — recent output means running.
        if (interacted && !stale &&
            next.status === 'IDLE' && a._lastOutputAt && Date.now() - a._lastOutputAt < 8000) {
          next = (a.status === 'RUNNING_TOOL' || a.status === 'THINKING')
            ? { status: a.status, tool: a.currentTool }
            : { status: 'THINKING', tool: null };
        }

        // A session that just finished stays DONE (green) until the user opens
        // it from here — cleared in _focusAgent/_hostAgentWrapper — or until it
        // starts working again. Stale demotions are not completions.
        const wasWorking = a.status === 'THINKING' || a.status === 'RUNNING_TOOL';
        if (next.status === 'IDLE' && wasWorking && a._realWork && !stale) {
          a.unseenDone = true;
          a._realWork = false;
        }
        if (stale) { a.unseenDone = false; a._realWork = false; }
        if (a.unseenDone) {
          if (next.status === 'IDLE') next = { status: 'DONE', tool: null };
          else if (next.status !== 'DONE') a.unseenDone = false;
        }

        // Terminal agents have no other status source — re-derive every scan
        if (a.status !== next.status || a.currentTool !== next.tool) {
          a.status = next.status;
          a.currentTool = next.tool;
          changed = true;
        }
        // Update terminalId if it changed
        a.terminalId = id;
        // Refresh display metadata so tab renames and project changes show up
        a.projectName = td.projectName || td.project?.name || a.projectName;
        a.projectPath = td.projectPath || td.project?.path || a.projectPath;
        a.sessionName = td.name || null;
      }
    }

    // Hook agents are event-driven; a missed Stop event would otherwise leave
    // them "thinking" forever. Demote to idle after a quiet period (tools can
    // legitimately run long, so they get a much larger budget).
    const now = Date.now();
    for (const [key, a] of _agents) {
      if (!key.startsWith('hooks:')) continue;
      const quiet = now - (a.lastEventAt || a.startTime || now);
      if ((a.status === 'THINKING' && quiet > 180000) ||
          (a.status === 'RUNNING_TOOL' && quiet > 600000)) {
        a.status = 'IDLE';
        a.currentTool = null;
        changed = true;
      }
    }

    // Hook events only identify the project, never the tab. Every open tab
    // already has its own per-terminal card, so a hooks card for a project
    // with open tabs would collapse them into one — hide it instead
    // (external CLI sessions, which have no tab here, keep theirs visible).
    // With exactly one matching tab the hooks card donates its event-driven
    // tool detail; with several we can't tell which tab it belongs to.
    for (const [key, ha] of _agents) {
      if (!key.startsWith('hooks:')) continue;
      const tabs = [];
      for (const [k, a] of _agents) {
        if (!k.startsWith('terminal:')) continue;
        if ((ha.projectPath && a.projectPath === ha.projectPath) ||
            (!ha.projectPath && a.projectName === ha.projectName)) tabs.push(a);
      }
      const hidden = tabs.length > 0;
      if (!!ha.hidden !== hidden) { ha.hidden = hidden; changed = true; }
      if (tabs.length === 1 && ha.status === 'RUNNING_TOOL' && ha.currentTool) {
        const tab = tabs[0];
        if ((tab.status === 'THINKING' || tab.status === 'RUNNING_TOOL') &&
            (tab.currentTool !== ha.currentTool || tab.currentFile !== ha.currentFile)) {
          tab.status = 'RUNNING_TOOL';
          tab.currentTool = ha.currentTool;
          tab.currentFile = ha.currentFile;
          changed = true;
        }
      }
    }

    // Remove agents whose tab was closed
    for (const [key, a] of _agents) {
      if (a.type === 'terminal' && key.startsWith('terminal:')) {
        // Tab ids are numeric for terminals opened as terminals, but a chat tab
        // switched to terminal mode keeps its "chat-<ts>-<rand>" id. parseInt on
        // that yields NaN, so the card was deleted on the very scan that created
        // it and such tabs never appeared in the grid at all.
        const raw = key.slice('terminal:'.length);
        const num = Number(raw);
        if (!terminals.has(raw) && !(Number.isFinite(num) && terminals.has(num))) {
          _agents.delete(key);
          changed = true;
        }
      } else if (key.startsWith('chat:') && a.terminalId != null && !terminals.has(a.terminalId)) {
        _agents.delete(key);
        if (a.chatSessionId) _lastResponses.delete(a.chatSessionId);
        changed = true;
      }
    }
  } catch { /* ignore */ }
  return changed;
}

// ── Spawn agent modal ────────────────────────────────────────────────────────

/**
 * Pick a project, then open a session in it.
 * @param {{ topic?: { id: string, name: string } }} [options] the topic the new session opens in
 */
function _openSpawnModal(options = {}) {
  const projects = _getAllProjects();
  if (projects.length === 0) {
    alert(t('controlTower.noProjectsToSpawn'));
    return;
  }

  // Project picker built on the shared Modal component, which supplies role="dialog",
  // aria-modal, Escape-to-close, a Tab focus trap and a labelled close button.
  // Entries are <button> so they are reachable by keyboard and by the focus trap.
  const listHtml = projects.map((p, i) =>
    `<button type="button" class="ct-spawn-project" data-idx="${i}" style="width:100%;text-align:left;background:none;border:none;padding:8px 12px;cursor:pointer;border-radius:6px;display:flex;align-items:center;gap:10px;transition:background 0.15s">
      <span style="width:8px;height:8px;border-radius:50%;background:${p.color || 'var(--accent)'};flex-shrink:0"></span>
      <span>
        <span style="display:block;font-size:var(--font-sm);color:var(--text-primary);font-weight:500">${escapeHtml(p.name)}</span>
        <span style="display:block;font-size:var(--font-xs);color:var(--text-muted)">${escapeHtml(p.path || '')}</span>
      </span>
    </button>`
  ).join('');

  const modal = createModal({
    id: 'ct-spawn-modal',
    title: t('controlTower.spawnTitle'),
    size: 'small',
    content: `<div style="max-height:420px;overflow-y:auto" id="ct-spawn-list">${listHtml}</div>`
  });

  modal.querySelectorAll('.ct-spawn-project').forEach(el => {
    el.onmouseenter = () => { el.style.background = 'var(--bg-hover)'; };
    el.onmouseleave = () => { el.style.background = ''; };
    el.onfocus = () => { el.style.background = 'var(--bg-hover)'; };
    el.onblur = () => { el.style.background = ''; };
    el.onclick = () => {
      const idx = parseInt(el.dataset.idx, 10);
      const project = projects[idx];
      closeModal(modal);
      _spawnTerminalForProject(project, options);
    };
  });

  showModal(modal);
  // No <input> in this dialog, so showModal's "focus first input" is a no-op —
  // move focus onto the first entry explicitly.
  requestAnimationFrame(() => modal.querySelector('.ct-spawn-project')?.focus());
}

async function _spawnTerminalForProject(project, { topic = null } = {}) {
  try {
    const TerminalManager = require('../components/TerminalManager');
    // Switch to claude tab first
    const claudeTab = document.querySelector('[data-tab="claude"]');
    if (claudeTab) claudeTab.click();
    // Set project active
    const { setSelectedProjectFilter } = require('../../state/projects.state');
    const { getProjectIndex } = require('../../state');
    const idx = getProjectIndex(project.id);
    if (idx >= 0) {
      setSelectedProjectFilter(idx);
      TerminalManager.filterByProject(idx);
    }
    await TerminalManager.createTerminal(project, { runClaude: true, ...(topic ? { topic } : {}) });
  } catch (e) {
    console.error('[ControlTower] Failed to spawn terminal:', e);
  }
}

const STATUS_LABELS = {
  THINKING:     () => t('controlTower.statusThinking'),
  RUNNING_TOOL: () => t('controlTower.statusRunningTool'),
  WAITING:      () => t('controlTower.statusWaiting'),
  IDLE:         () => t('controlTower.statusIdle'),
  DONE:         () => t('controlTower.statusDone'),
  ERROR:        () => t('controlTower.statusError')
};


// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * The three questions the board answers, in the order they matter. A session
 * belongs to exactly one, and a section with nothing in it is not drawn — an
 * empty "Waiting on you" heading is a row of noise asking to be read.
 *
 * `expanded` sections carry their inline actions open: the whole point of that
 * section is that the user settles it without going anywhere.
 */
const SECTIONS = [
  { id: 'waiting', statuses: ['WAITING', 'ERROR'],         glyph: 'attention', expanded: true,
    label: () => t('controlTower.sectionWaiting') },
  { id: 'working', statuses: ['RUNNING_TOOL', 'THINKING'], glyph: 'activity',
    label: () => t('controlTower.sectionWorking') },
  { id: 'resting', statuses: ['DONE', 'IDLE'],             glyph: 'check',
    label: () => t('controlTower.sectionResting') },
];

// ── Topics ───────────────────────────────────────────────────────────────────
//
// A topic lives on its tabs (components/terminal/topics.js). The board shows
// each session's topic beside its name, and "New topic" names one and opens
// its first session; the rest of a topic's actions are on its chip in the tab
// bar.

const TOPIC_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

/** The topic of the tab behind an agent, or null. */
function _agentTopic(agent) {
  if (agent.terminalId == null) return null;
  try {
    const { terminalsState } = require('../../state/terminals.state');
    return normalizeTopic(terminalsState.get().terminals.get(agent.terminalId)?.topic);
  } catch (e) {
    return null;
  }
}

/** Name a topic, then pick the project its first session opens in. */
async function _newTopic() {
  const name = await showPrompt({
    title: t('topics.newTitle'),
    message: t('topics.newMessage'),
    placeholder: t('topics.namePlaceholder'),
  });
  const topic = name ? newTopic(name) : null;
  if (topic) _openSpawnModal({ topic });
}

/**
 * What the session is doing, in words. This replaces the status badge: the dot
 * carries the colour and the section carries the grouping, so the row only has
 * to say the one thing neither of those can — what it is actually on.
 */
function _activityLine(agent) {
  if (agent.currentTool) {
    return `${agent.currentTool}${agent.currentFile ? ` → ${agent.currentFile}` : ''}`;
  }
  switch (agent.status) {
    case 'THINKING':
    case 'RUNNING_TOOL': return t('controlTower.activityThinking');
    case 'WAITING':      return t('controlTower.activityWaiting');
    case 'ERROR':        return t('controlTower.activityError');
    case 'DONE': {
      const last = agent.chatSessionId ? _lastResponses.get(agent.chatSessionId) : null;
      const line = last ? last.replace(/\s+/g, ' ').trim() : '';
      return line || t('controlTower.activityDone');
    }
    default: return t('controlTower.activityIdle');
  }
}

/** Inline actions for a session waiting on a permission, a question or a plan. */
function _buildInlineActions(agent) {
  // Only chat sessions surface their prompt over IPC. A CLI terminal's prompt is
  // on its own screen, so its row leads there instead of faking the choice here.
  if (agent.type !== 'chat' || agent.status !== 'WAITING' || !agent.chatSessionId) return '';

  const perm = _pendingPermissions.get(agent.chatSessionId);
  if (!perm) return '';

  const { toolName, input } = perm;
  const id = escapeHtml(agent.id);

  // AskUserQuestion: the question, its options, and a free-text answer
  if (toolName === 'AskUserQuestion') {
    const firstQ = Array.isArray(input?.questions) ? input.questions[0] : null;
    const options = Array.isArray(firstQ?.options) ? firstQ.options : [];
    const optionsHtml = options.length
      ? `<div class="ct-ask-options">${options.map(opt => {
          const label = typeof opt === 'object' ? (opt.label || '') : String(opt);
          const desc = typeof opt === 'object' ? (opt.description || '') : '';
          return `<button type="button" class="ct-ask-option" data-agent-id="${id}" data-value="${escapeHtml(label)}">
            <span class="ct-ask-option-label">${escapeHtml(label)}</span>
            ${desc ? `<span class="ct-ask-option-desc">${escapeHtml(desc)}</span>` : ''}
          </button>`;
        }).join('')}</div>`
      : '';
    return `
      <div class="ct-ask" data-agent-id="${id}">
        ${firstQ?.question ? `<p class="ct-ask-question">${escapeHtml(firstQ.question)}</p>` : ''}
        ${optionsHtml}
        <div class="ct-ask-reply">
          <input type="text" class="ct-reply-input" data-agent-id="${id}"
                 placeholder="${escapeHtml(t('controlTower.replyPlaceholder'))}" />
          <button type="button" class="ct-ask-send ct-btn-reply" data-agent-id="${id}">${escapeHtml(t('controlTower.sendReply'))}</button>
        </div>
      </div>`;
  }

  // ExitPlanMode: accept or refuse the plan
  if (toolName === 'ExitPlanMode') {
    return `
      <div class="ct-ask" data-agent-id="${id}">
        <p class="ct-ask-question">${escapeHtml(t('controlTower.askPlan'))}</p>
        <div class="ct-ask-choice">
          <button type="button" class="ct-ask-allow ct-btn-accept-plan" data-agent-id="${id}">${escapeHtml(t('controlTower.acceptPlan'))}</button>
          <button type="button" class="ct-ask-reject ct-btn-deny-plan" data-agent-id="${id}">${escapeHtml(t('controlTower.deny'))}</button>
        </div>
      </div>`;
  }

  // Everything else is a tool asking for permission: name it, show what it
  // would run, and let the user settle it.
  const detail = _getPermDetail(toolName, input);
  return `
    <div class="ct-ask" data-agent-id="${id}">
      <p class="ct-ask-question">${escapeHtml(t('controlTower.askPermission', { tool: toolName }))}</p>
      ${detail ? `<code class="ct-ask-detail">${escapeHtml(detail)}</code>` : ''}
      <div class="ct-ask-choice">
        <button type="button" class="ct-ask-allow ct-btn-perm-approve" data-agent-id="${id}">${escapeHtml(t('controlTower.approve'))}</button>
        <button type="button" class="ct-ask-reject ct-btn-perm-deny" data-agent-id="${id}">${escapeHtml(t('controlTower.deny'))}</button>
      </div>
    </div>`;
}

/** A one-line composer on a resting chat session, so it restarts from here. */
function _buildReplyRow(agent) {
  if (agent.type !== 'chat' || !agent.chatSessionId) return '';
  if (agent.status !== 'IDLE' && agent.status !== 'DONE') return '';
  const id = escapeHtml(agent.id);
  return `
    <div class="ct-reply" data-agent-id="${id}">
      <input type="text" class="ct-reply-input ct-reply-idle" data-agent-id="${id}"
             placeholder="${escapeHtml(t('controlTower.replyPlaceholder'))}" />
      <button type="button" class="ct-reply-send ct-btn-send-idle" data-agent-id="${id}"
              title="${escapeHtml(t('controlTower.sendReply'))}" aria-label="${escapeHtml(t('controlTower.sendReply'))}">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
        </svg>
      </button>
    </div>`;
}

/**
 * One session, one row. The row itself is the click target that opens the tab;
 * anything that acts in place (buttons, inputs) sits in its own block below it,
 * outside that target, so a mistyped answer never navigates away.
 */
function _buildSessionHtml(agent, section) {
  const id = escapeHtml(agent.id);
  const statusLabel = (STATUS_LABELS[agent.status] || (() => agent.status))();
  // Only a turn that is actually in flight can be stopped. An idle session has
  // nothing to interrupt, and offering the button there is a dead control.
  // A waiting one counts: aborting the turn is a legitimate answer to a prompt.
  const isRunning = agent.status === 'THINKING' || agent.status === 'RUNNING_TOOL' || agent.status === 'WAITING';
  const lastTs = _getLastActivityTs(agent);
  // The session's own name leads; the project is context beside it. With no
  // name of its own the project is the name, and is not repeated.
  const title = agent.sessionName || agent.projectName;
  const context = agent.sessionName ? agent.projectName : '';
  const topic = _agentTopic(agent);

  return `
    <div class="ct-session" data-agent-id="${id}" data-status="${escapeHtml(agent.status)}">
      <div class="ct-row" role="button" tabindex="0" data-agent-id="${id}"
           title="${escapeHtml(t('controlTower.open'))}">
        <span class="ct-row-dot" role="img" aria-label="${escapeHtml(statusLabel)}" title="${escapeHtml(statusLabel)}"></span>
        <div class="ct-row-body">
          <div class="ct-row-head">
            <span class="ct-row-title">${escapeHtml(title)}</span>
            ${topic ? `<span class="topic-chip" data-topic-color="${escapeHtml(topic.color || '')}" title="${escapeHtml(t('tabs.topicTooltip', { name: topic.name }))}">${escapeHtml(topic.name)}</span>` : ''}
            ${context ? `<span class="ct-row-context">${escapeHtml(context)}</span>` : ''}
            ${agent.branch ? `<span class="ct-row-branch">${icon('branch')}${escapeHtml(agent.branch)}</span>` : ''}
            ${agent.model ? `<span class="ct-row-model">${escapeHtml(agent.model)}</span>` : ''}
          </div>
          <div class="ct-row-activity">${escapeHtml(_activityLine(agent))}</div>
        </div>
        <div class="ct-row-meta">
          <span class="ct-row-time" data-agent-last="${lastTs}"
                title="${escapeHtml(t('controlTower.lastActivity'))}: ${escapeHtml(new Date(lastTs).toLocaleString())}">${escapeHtml(_formatRelative(Date.now() - lastTs))}</span>
          ${agent.cost > 0 ? `<span class="ct-row-cost" data-agent-id="${id}">${escapeHtml(_formatCost(agent.cost))}</span>` : ''}
        </div>
        ${isRunning ? `
        <button type="button" class="ct-row-stop ct-btn-interrupt" data-agent-id="${id}"
                title="${escapeHtml(t('controlTower.interrupt'))}" aria-label="${escapeHtml(t('controlTower.interrupt'))}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>
        </button>` : ''}
      </div>
      ${section.expanded ? _buildInlineActions(agent) : ''}
      ${section.id === 'resting' ? _buildReplyRow(agent) : ''}
    </div>`;
}

const CT_EMPTY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';

/**
 * No session is running. Says what the tower is for and starts one; with no
 * project yet, the first step is adding one. Redrawn only when that variant
 * changes, since the board re-renders on every status tick.
 */
function _mountEmptyState(container) {
  const hasProjects = _getAllProjects().length > 0;
  const id = hasProjects ? 'control-tower' : 'control-tower-no-project';
  if (container.firstElementChild?.dataset?.emptyState === id && container.children.length === 1) return;
  mountEmptyState(container, {
    id,
    className: 'ct-empty-state',
    icon: CT_EMPTY_ICON,
    title: t('controlTower.emptyTitle'),
    purpose: t('emptyStates.controlTower.purpose'),
    action: hasProjects
      ? { id: 'ct-empty-spawn', label: t('emptyStates.controlTower.action'), onClick: () => _openSpawnModal() }
      : { id: 'ct-empty-add-project', label: t('emptyStates.common.addProject'), onClick: () => document.getElementById('btn-new-project')?.click() },
  });
}

/**
 * Draw the board from the agent set as it stands. Deliberately synchronous and
 * deliberately not scanning: event handlers call this right after mutating one
 * agent and must not pay for a full terminal sweep, and the sweep is async, so
 * a render that kicked one off painted the state from *before* it either way.
 * Anything that needs fresh terminal state calls `refresh()`.
 */
function _render() {
  const container = document.getElementById('ct-agents-container');
  if (!container) return;

  const agents = Array.from(_agents.values()).filter(a => !a.hidden);

  const countEl = document.getElementById('ct-active-count');
  const costEl = document.getElementById('ct-total-cost');
  if (countEl) countEl.textContent = _activeAgentCount();
  if (costEl) costEl.textContent = _formatCost(_totalActiveCost());

  if (agents.length === 0) {
    _mountEmptyState(container);
    return;
  }

  container.innerHTML = SECTIONS.map(section => {
    // Statuses are listed in the order they should read inside the section, so
    // a finished session sits above a resting one without a second sort key.
    const rows = section.statuses.flatMap(status =>
      agents.filter(a => a.status === status)
        .sort((a, b) => _getLastActivityTs(b) - _getLastActivityTs(a)));
    if (rows.length === 0) return '';
    return `
      <section class="ct-section" data-section="${section.id}">
        ${sectionHeadHtml({ icon: section.glyph, title: section.label(), count: rows.length })}
        <div class="ct-section-rows">${rows.map(a => _buildSessionHtml(a, section)).join('')}</div>
      </section>`;
  }).join('');
}

/**
 * Wire the board once, from loadPanel. Delegated from the container rather than
 * bound per row: the board re-renders every two seconds, so per-element
 * handlers meant thousands of bindings a minute for no gain. The container
 * element itself survives every render and is replaced only by loadPanel, so
 * one call per mount is both necessary and enough.
 */
function _wireBoard(container) {
  container.addEventListener('click', (e) => {
    const at = (selector) => e.target.closest?.(selector);

    const stop = at('.ct-btn-interrupt');
    if (stop) { e.stopPropagation(); _interruptAgent(stop.dataset.agentId); return; }

    const option = at('.ct-ask-option');
    if (option) { _sendReply(option.dataset.agentId, option.dataset.value); return; }

    const allow = at('.ct-btn-perm-approve') || at('.ct-btn-accept-plan');
    if (allow) { _respondPermission(allow.dataset.agentId, true); return; }

    const reject = at('.ct-btn-perm-deny') || at('.ct-btn-deny-plan');
    if (reject) { _respondPermission(reject.dataset.agentId, false); return; }

    const reply = at('.ct-btn-reply');
    if (reply) { _sendReply(reply.dataset.agentId, _replyValue(container, reply.dataset.agentId, false)); return; }

    const send = at('.ct-btn-send-idle');
    if (send) { _sendChatMessage(send.dataset.agentId, _replyValue(container, send.dataset.agentId, true)); return; }

    // Anything else inside an action block stays put; only the row navigates.
    if (at('.ct-ask') || at('.ct-reply')) return;
    const row = at('.ct-row');
    if (row) _focusAgent(row.dataset.agentId);
  });

  container.addEventListener('keydown', (e) => {
    const input = e.target.closest?.('.ct-reply-input');
    if (input) {
      if (e.key !== 'Enter' || e.shiftKey) return;
      e.preventDefault();
      if (input.classList.contains('ct-reply-idle')) _sendChatMessage(input.dataset.agentId, input.value);
      else _sendReply(input.dataset.agentId, input.value);
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest?.('.ct-row');
    if (!row) return;
    e.preventDefault();
    _focusAgent(row.dataset.agentId);
  });
}

/** Read the text sitting in a row's reply field. */
function _replyValue(container, agentId, idle) {
  const selector = idle ? '.ct-reply-idle' : '.ct-reply-input:not(.ct-reply-idle)';
  // CSS.escape is missing under jsdom; agent keys are simple, quote-escaping suffices
  const escaped = (typeof CSS !== 'undefined' && CSS.escape)
    ? CSS.escape(agentId)
    : String(agentId).replace(/["\\]/g, '\\$&');
  return container.querySelector(`${selector}[data-agent-id="${escaped}"]`)?.value || '';
}

/**
 * Between renders only the figures move. Rewriting the board every two seconds
 * would steal focus from a reply field mid-sentence.
 */
function _updateTimers() {
  const now = Date.now();
  document.querySelectorAll('.ct-row-time[data-agent-last]').forEach(el => {
    const last = parseInt(el.dataset.agentLast, 10);
    if (!isNaN(last)) el.textContent = _formatRelative(now - last);
  });
  document.querySelectorAll('.ct-row-cost[data-agent-id]').forEach(el => {
    const agent = _agents.get(el.dataset.agentId);
    if (agent) el.textContent = _formatCost(agent.cost);
  });
  const costEl = document.getElementById('ct-total-cost');
  if (costEl) costEl.textContent = _formatCost(_totalActiveCost());
}

// ── Agent actions ────────────────────────────────────────────────────────────
/** Opening a session from the Control Tower marks its completion as seen. */
function _markSeen(agent) {
  if (agent && agent.unseenDone) {
    agent.unseenDone = false;
    if (agent.status === 'DONE') agent.status = 'IDLE';
  }
}

function _focusAgent(agentId) {
  const agent = _agents.get(agentId);
  if (!agent) return;
  _markSeen(agent);

  // Switch to Claude tab
  const claudeTab = document.querySelector('[data-tab="claude"]');
  if (claudeTab) claudeTab.click();

  if (agent.terminalId != null) {
    try {
      const TerminalManager = require('../components/TerminalManager');
      // Align the Claude view's project filter with the target session first:
      // filterByProject re-activates the project's last-used tab whenever the
      // current active tab is filtered out, so activating the target BEFORE
      // the filter (or leaving another project's filter on) landed the user
      // on the wrong tab when several terminals were open for the project.
      const project = _getAllProjects().find(p =>
        (agent.projectPath && p.path === agent.projectPath) || p.name === agent.projectName);
      if (project) {
        const { setSelectedProjectFilter } = require('../../state/projects.state');
        const { getProjectIndex } = require('../../state');
        const idx = getProjectIndex(project.id);
        if (idx >= 0) {
          setSelectedProjectFilter(idx);
          TerminalManager.filterByProject(idx);
        }
      }
      TerminalManager.setActiveTerminal(agent.terminalId);
      // The tab click above can trigger deferred view work that re-activates
      // another tab — re-assert the target after it settles.
      requestAnimationFrame(() => {
        try { TerminalManager.setActiveTerminal(agent.terminalId); } catch { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }
}

function _interruptAgent(agentId) {
  const agent = _agents.get(agentId);
  if (!agent) return;

  if (agent.type === 'chat' && agent.chatSessionId) {
    try {
      // FIX: pass { sessionId } object instead of raw string
      window.electron_api.chat.interrupt({ sessionId: agent.chatSessionId });
    } catch { /* ignore */ }
  } else if (agent.terminalId != null) {
    // Send Ctrl+C to the terminal
    try {
      window.electron_api.terminal.input({ id: agent.terminalId, data: '\x03' });
    } catch { /* ignore */ }
  }
}

/**
 * Extract a short human-readable detail from a permission request input.
 * Mirrors ChatView's getToolDisplayInfo but with truncation for compact display.
 */
function _getPermDetail(toolName, input) {
  if (!input) return '';
  const name = (toolName || '').toLowerCase();
  let detail = '';
  if (name === 'bash') detail = input.command || '';
  else if (name === 'read' || name === 'write' || name === 'edit' || name === 'notebookedit') detail = input.file_path || '';
  else if (name === 'grep') detail = input.pattern ? `${input.pattern}${input.path ? ` in ${input.path}` : ''}` : '';
  else if (name === 'glob') detail = input.pattern || '';
  else detail = input.file_path || input.path || input.command || input.query || '';
  // Truncate long values (especially bash commands)
  if (detail.length > 120) detail = detail.slice(0, 117) + '…';
  return detail;
}

/**
 * Respond to a pending permission request (approve or deny).
 */
function _respondPermission(agentId, allow) {
  const agent = _agents.get(agentId);
  if (!agent || !agent.chatSessionId) return;

  const perm = _pendingPermissions.get(agent.chatSessionId);
  if (!perm) return;

  const { requestId } = perm;

  try {
    window.electron_api.chat.respondPermission({
      requestId,
      result: allow
        ? { behavior: 'allow', updatedInput: perm.input }
        : { behavior: 'deny', message: 'Denied from Control Tower' }
    });
  } catch (e) {
    console.error('[ControlTower] Failed to respond to permission:', e);
  }

  // Clear pending permission and revert to THINKING
  _pendingPermissions.delete(agent.chatSessionId);
  agent.status = 'THINKING';
  _render();
}

/**
 * Send a follow-up message to an IDLE chat session.
 */
function _sendChatMessage(agentId, text) {
  if (!text || !text.trim()) return;

  const agent = _agents.get(agentId);
  if (!agent || !agent.chatSessionId) return;

  try {
    window.electron_api.chat.send({ sessionId: agent.chatSessionId, text: text.trim() });
  } catch (e) {
    console.error('[ControlTower] Failed to send chat message:', e);
    return;
  }

  agent.unseenDone = false;
  agent.lastUserAt = Date.now();
  agent.status = 'THINKING';
  agent.currentTool = null;
  _render();
}

/**
 * Send a text reply to an AskUserQuestion permission request.
 */
function _sendReply(agentId, text) {
  if (!text || !text.trim()) return;

  const agent = _agents.get(agentId);
  if (!agent || !agent.chatSessionId) return;

  const perm = _pendingPermissions.get(agent.chatSessionId);
  if (!perm) return;

  try {
    // Match ChatView format: { questions: [...], answers: { "question text": "answer" } }
    const questionsData = perm.input?.questions || [];
    const firstQuestion = questionsData[0]?.question || '';
    const answers = firstQuestion
      ? { [firstQuestion]: text.trim() }
      : { answer: text.trim() };
    window.electron_api.chat.respondPermission({
      requestId: perm.requestId,
      result: {
        behavior: 'allow',
        updatedInput: { questions: questionsData, answers }
      }
    });
    // Notify ChatView so it can collapse the question card with the real answer
    document.dispatchEvent(new CustomEvent('ct-question-answered', {
      detail: { requestId: perm.requestId, questions: questionsData, answers }
    }));
  } catch (e) {
    console.error('[ControlTower] Failed to send reply:', e);
  }

  _pendingPermissions.delete(agent.chatSessionId);
  agent.status = 'THINKING';
  agent.lastUserAt = Date.now();
  _render();
}


/**
 * Sweep the terminals, then draw. The one entry point for "the world may have
 * moved": the board's own poll, the initial mount, and anything that wants the
 * board current without knowing how it is fed.
 */
async function refresh() {
  await _scanTerminals();
  _render();
}

// ── Panel lifecycle ──────────────────────────────────────────────────────────

function init(ctx) {
  // ctx not used here but follows panel convention
}

function loadPanel(container) {
  if (!container) return;

  container.innerHTML = `
    <div class="ct-panel">
      <div class="list-header">
        <div class="ct-header-left">
          <h2>${escapeHtml(t('ui.tabControlTower'))}</h2>
          <p class="panel-description">${escapeHtml(t('controlTower.panelDescription'))}</p>
        </div>
        <div class="ct-header-right">
          <span class="ct-head-stat">
            <strong id="ct-active-count">0</strong>
            <span>${escapeHtml(t('controlTower.activeAgents'))}</span>
          </span>
          <span class="ct-head-stat">
            <strong id="ct-total-cost">$0.00</strong>
            <span>${escapeHtml(t('controlTower.costToday'))}</span>
          </span>
          <button class="btn-sm btn-secondary" id="ct-new-topic-btn" title="${escapeHtml(t('topics.newMessage'))}">
            ${TOPIC_ICON}
            ${escapeHtml(t('controlTower.newTopic'))}
          </button>
          <button class="btn-sm btn-accent" id="ct-spawn-btn" title="${escapeHtml(t('controlTower.spawnTitle'))}">
            ${escapeHtml(t('controlTower.spawnAgent'))}
          </button>
        </div>
      </div>

      <div class="ct-body">
        <section id="ct-incidents" class="ct-incidents" aria-live="polite" hidden></section>
        <div class="ct-sections" id="ct-agents-container"></div>
      </div>
    </div>
  `;

  _panelRootEl = container.querySelector('.ct-panel');
  _incidentCleanup?.();
  _incidentCleanup = require('../components/ControlTowerIncidents').mount(container.querySelector('#ct-incidents'));

  document.getElementById('ct-spawn-btn').onclick = () => _openSpawnModal();
  document.getElementById('ct-new-topic-btn').onclick = () => _newTopic();
  _wireBoard(document.getElementById('ct-agents-container'));

  // Paint what is already known, then again once the sweep has run: terminal
  // statuses come from a poll, so the first frame would otherwise be a scan
  // behind and show every restored tab as idle for two seconds.
  _render();
  refresh();

  // If not already wired, wire events
  if (!_isLoaded) {
    _wireEventBus();
    _wireChatEvents();

    // MCP-triggered interrupt (from control_tower_interrupt MCP tool)
    const api = window.electron_api;
    if (api?.controlTower?.onInterrupt) {
      api.controlTower.onInterrupt(({ projectId }) => {
        for (const [key, agent] of _agents) {
          if (agent.hidden) continue; // per-tab cards handle covered projects
          const agentProjectId = key.startsWith('hooks:') ? key.slice(6) : null;
          const matchesProject = agentProjectId === projectId || agent.projectPath === projectId;
          if (matchesProject && agent.status !== 'DONE' && agent.status !== 'ERROR') {
            _interruptAgent(key);
          }
        }
      });
    }

    _isLoaded = true;
  }

  // Start refresh timer (2s for live timers)
  if (_refreshTimer) clearInterval(_refreshTimer);
  _refreshTimer = setInterval(() => {
    // Defensive self-stop: some tab switches (e.g. SettingsPanel.switchToSettingsTab
    // reached via Ctrl+,) bypass cleanup(). Rather than tick forever against a
    // detached or hidden DOM, the timer cancels itself. loadPanel() runs again on
    // every re-entry into the tab, so it restarts naturally.
    if (!_isPanelLive()) {
      cleanup();
      return;
    }
    // Terminal statuses are polled (no event source) — redraw on change,
    // otherwise move the figures in place and leave the board (and the caret
    // in any reply field) alone.
    _scanTerminals().then(changed => { if (changed) _render(); });
    _updateTimers();
  }, 2000);
}

/**
 * True while the panel's own DOM is still attached AND rendered.
 * A `display:none` ancestor (how tabs are hidden) yields no client rects and a
 * null offsetParent, so a hidden panel reads as not live.
 */
function _isPanelLive() {
  const el = _panelRootEl;
  if (!el || !el.isConnected) return false;
  return el.offsetParent !== null || el.getClientRects().length > 0;
}

function cleanup() {
  _incidentCleanup?.(); _incidentCleanup = null;
  if (_refreshTimer) {
    clearInterval(_refreshTimer);
    _refreshTimer = null;
  }
  _panelRootEl = null;
}

module.exports = { init, loadPanel, cleanup, refresh, _getProjectBranch };
