/**
 * Claude Terminal Remote — PWA JavaScript
 * Auth flow: enter PIN → POST /auth → get session token → WS connect
 *
 * Message format mirrors ChatView.js handling of Agent SDK messages:
 *  - system        → init/config (ignore)
 *  - stream_event  → streaming (message_start, content_block_start/delta/stop, message_stop)
 *  - assistant     → full message with content blocks (text + tool_use + tool_result)
 *  - result        → turn completion (cost, tokens, final text)
 */

const _debugLog = console.log.bind(console);

// ─── i18n (provided by i18n.js loaded before this file) ──────────────────────
//
// i18n.js and app.js are classic scripts, so they share one global scope.
// i18n.js already declares a global `t()` — redeclaring it here with `const`
// is an early SyntaxError that stops this whole file from ever executing.
// Use the global `t()` and `i18n.*` directly instead.

// ─── Tool Icons (SVG) ─────────────────────────────────────────────────────────

const TOOL_ICONS = {
  bash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  read: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  write: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  edit: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  grep: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  glob: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  task: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>',
  _default: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
};

function getToolIcon(name) {
  return TOOL_ICONS[(name || '').toLowerCase()] || TOOL_ICONS._default;
}

function getToolDisplayInfo(toolName, input) {
  if (!input) return '';
  const name = (toolName || '').toLowerCase();
  if (name === 'bash') return input.command || '';
  if (name === 'read' || name === 'write' || name === 'edit') return input.file_path || '';
  if (name === 'grep' || name === 'glob') return input.pattern || '';
  if (name === 'task') return input.description || input.prompt?.slice(0, 60) || '';
  return input.file_path || input.path || input.command || input.query || '';
}

// ─── State ────────────────────────────────────────────────────────────────────

// Fallback tier, used only until the desktop pushes `models:catalog`. Kept
// short on purpose: a long stale list here would outlive the real one.
const MODEL_OPTIONS = [
  { value: 'claude-opus-5-6', displayName: 'Opus 5.6' },
  { value: 'claude-fable-5-2', displayName: 'Fable 5.2' },
  { value: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6' },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
];

const EFFORT_OPTIONS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

const state = {
  projects: [],
  folders: [],
  rootOrder: [],
  collapsedFolders: JSON.parse(localStorage.getItem('remote_collapsed_folders') || '{}'),
  selectedProjectId: null,
  sessions: {},           // { [sessionId]: Session }
  selectedSessionId: null,
  pendingPermissions: new Map(), // Map<requestId, permData>
  currentView: 'projects',
  todayMs: 0,
  _pendingUserMessage: null,
  _followNextSession: false, // a chat:start this device fired — follow its session:started
  _restoreSessionId: null,   // conversation to reopen once the reconnect replay reaches it
  // Defaults a NEW conversation starts from, mirroring the desktop's stored
  // chatModel / effortLevel. A pick made inside a conversation is recorded on
  // that session, never here — see _selectModel().
  defaultModel: 'claude-sonnet-5-5',
  defaultEffort: 'high',
  // Replaced by `models:catalog` once the desktop answers.
  modelCatalog: { primary: MODEL_OPTIONS, legacy: [] },
  inProjectHub: false,
  slashCommands: [], // Dynamic slash commands from SDK
  fileList: [], // File list for @file picker [{path, fullPath}]
  pastSessions: {}, // { [projectId]: Session[] } — historical sessions from disk
  desktopOffline: false,      // account mode: no computer of the user is online
};

// Session shape:
// {
//   sessionId, projectId, tabName,
//   messages[]: { role, content, toolName?, toolId?, toolInput?, toolOutput?, status? },
//   streaming: '', streamEl: null, hasToolUse: false,
//   toolInputBuffers: Map<blockIdx, string>,
//   toolCards: Map<blockIdx, { toolId, toolName }>,
//   currentBlockIdx: -1, currentBlockType: null,
// }

// ─── Session Persistence ──────────────────────────────────────────────────────
// There is none: the server replays every buffered chat event on connect, so it
// is the single source of truth. _restoreSessions only clears keys written by
// versions that did persist locally.

function _restoreSessions() {
  try {
    sessionStorage.removeItem('remote_sessions');
    sessionStorage.removeItem('remote_selected_session');
    sessionStorage.removeItem('remote_selected_project');
  } catch (_) {}
}

// ─── Connection State Machine ──────────────────────────────────────────────────

const conn = {
  token: localStorage.getItem('remote_session_token'),
  ws: null,
  state: 'auth',
  retryCount: 0,
  retryTimer: null,
  // 'lan' (this computer serves the page) or 'account' (through the user's server)
  mode: localStorage.getItem('remote_conn_mode') === 'account' ? 'account' : 'lan',
  accountToken: localStorage.getItem('remote_account_token') || '',
  accountKey: localStorage.getItem('remote_account_key') || '',
  computer: localStorage.getItem('remote_computer') || null,
  // Keepalive. A phone's socket usually dies half-open rather than closed.
  awaitingPong: false,
  heartbeatTimer: null,
  probeTimer: null,
};

// One unanswered ping per interval is enough to call a socket dead: the server
// answers synchronously, so a 25s round trip means nothing is getting through.
const HEARTBEAT_INTERVAL_MS = 25_000;
// Waking from background is the one moment worth probing faster than that.
const WAKE_PROBE_TIMEOUT_MS = 8_000;
// A replay that never says it finished must not freeze the UI forever.
const REPLAY_GUARD_MS = 15_000;

function connSetState(s) {
  conn.state = s;
  const statusEl = $('connection-dot');
  const labelEl = $('status-label');
  if (statusEl) {
    statusEl.classList.toggle('disconnected', s !== 'connected' && s !== 'connecting');
    statusEl.classList.toggle('reconnecting', s === 'reconnecting');
  }
  if (labelEl) {
    if (s === 'connected') labelEl.textContent = t('status.connected');
    else if (s === 'reconnecting') labelEl.textContent = t('status.reconnecting');
    else if (s === 'connecting') labelEl.textContent = '…';
    else labelEl.textContent = t('status.disconnected');
  }
  const banner = $('reconnecting-banner');
  if (banner) banner.classList.toggle('hidden', s !== 'reconnecting');
}

// ─── DOM refs ─────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

// ─── Init ─────────────────────────────────────────────────────────────────────

function init() {
  // What version 1 left behind. Its key opens nothing any more.
  for (const key of ['remote_cloud_url', 'remote_cloud_api_key', 'remote_relay_token', 'remote_client_id']) localStorage.removeItem(key);
  i18n.applyDOM();
  _restoreSessions();
  setupPinEntry();
  _setupAccountEntry();
  setupNavigation();
  setupChatInput();
  setupPlusMenu();
  _setupImageInputs();
  _setupChatDelegation();
  _setupLifecycleHandlers();
  _setupStaticActions();
  _enableWebfonts();
  _setupMentionChipsDelegation();

  _start();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then((reg) => {
      // Check for updates every 60s
      setInterval(() => reg.update(), 60_000);
      // Auto-apply new SW when available
      reg.addEventListener('updatefound', () => {
        const newSW = reg.installing;
        if (!newSW) return;
        newSW.addEventListener('statechange', () => {
          if (newSW.state === 'activated') {
            console.log('[SW] New version activated, reloading...');
            window.location.reload();
          }
        });
      });
    }).catch(err => {
      console.warn('SW registration failed:', err);
    });
  }

  _setupPwaInstallBanner();
}

/** Where this page comes from decides what it asks for: a PIN, or a device link. */
async function _start() {
  const pairing = AccountLink.parse(window.location.hash);
  // The key must not stay in the address bar or the history, least of all the
  // one of a link meant for a computer.
  const meantForComputer = window.location.hash.startsWith('#pair=');
  if (pairing || meantForComputer) window.history.replaceState({}, '', window.location.pathname);
  if (meantForComputer) { conn.mode = 'account'; _showAuth(t('account.computerLink')); return; }
  if (pairing) {
    conn.mode = 'account';
    _showAuth();
    await _pairWithAccount(pairing);
    return;
  }
  const signedIn = () => (conn.mode === 'account' ? conn.accountToken && conn.accountKey : conn.token);
  if (!signedIn()) {
    const health = await fetch('/health').then(res => res.json()).catch(() => null);
    conn.mode = health?.app === 'claude-terminal' ? 'account' : 'lan';
  }
  if (signedIn()) { _showMain(); _openWS(); } else _showAuth();
}

// ─── Screen Management ────────────────────────────────────────────────────────

/** @param {string} [error] why a phone that was signed in no longer is */
function _showAuth(error) {
  $('screen-auth').classList.remove('hidden');
  $('screen-main').classList.add('hidden');
  const account = conn.mode === 'account';
  $('auth-pin-section').classList.toggle('hidden', account);
  $('auth-account-section').classList.toggle('hidden', !account);
  for (const id of ['pin-input', 'account-link-input']) { $(id).value = ''; $(id).disabled = false; }
  for (const id of ['pin-submit-btn', 'account-link-btn']) $(id).disabled = false;
  $('pin-error').classList.add('hidden');
  $('account-link-error').classList.toggle('hidden', !error);
  if (error) $('account-link-error').textContent = error;
  connSetState('auth');
}

function _showMain() {
  $('screen-auth').classList.add('hidden');
  $('screen-main').classList.remove('hidden');
}

// ─── PIN Entry ────────────────────────────────────────────────────────────────

function setupPinEntry() {
  const pinInput = $('pin-input');
  const submitBtn = $('pin-submit-btn');
  if (!pinInput || !submitBtn) return;

  pinInput.addEventListener('input', () => {
    const val = pinInput.value.replace(/\D/g, '').slice(0, 6);
    pinInput.value = val;
    if (val.length === 6) submitPin(val);
  });
  submitBtn.addEventListener('click', () => submitPin(pinInput.value.trim()));
  pinInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitPin(pinInput.value.trim());
  });
}

async function submitPin(pin) {
  if (!pin || pin.length < 6) return;

  const pinInput = $('pin-input');
  const submitBtn = $('pin-submit-btn');
  const errorEl = $('pin-error');

  if (pinInput) pinInput.disabled = true;
  if (submitBtn) submitBtn.disabled = true;
  if (errorEl) errorEl.classList.add('hidden');

  try {
    const res = await fetch('/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json();

    if (!res.ok || !data.token) {
      if (errorEl) errorEl.classList.remove('hidden');
      if (pinInput) { pinInput.disabled = false; pinInput.value = ''; pinInput.focus(); }
      if (submitBtn) submitBtn.disabled = false;
      return;
    }

    conn.token = data.token;
    localStorage.setItem('remote_session_token', data.token);
    _showMain();
    _openWS();
  } catch (e) {
    if (errorEl) { errorEl.textContent = t('pin.connFail'); errorEl.classList.remove('hidden'); }
    if (pinInput) { pinInput.disabled = false; pinInput.focus(); }
    if (submitBtn) submitBtn.disabled = false;
  }
}

// ─── Account ─────────────────────────────────────────────────────────────────

function _setupAccountEntry() {
  const submit = () => {
    const pairing = AccountLink.parse($('account-link-input').value);
    if (pairing) _pairWithAccount(pairing);
    else _showAuth(t($('account-link-input').value.includes('#pair=') ? 'account.computerLink' : 'account.badLink'));
  };
  $('account-link-btn').addEventListener('click', submit);
  $('account-link-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  $('computer-select').addEventListener('change', (e) => {
    conn.computer = e.target.value;
    localStorage.setItem('remote_computer', conn.computer);
    conn.ws?.choose?.(conn.computer);
  });
}

/** What the user will read in the list of their devices. */
function _phoneName() {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  return /Android [\d.]+; ([^;)]+)/.exec(agent)?.[1]?.trim() || (/Android/.test(agent) ? 'Android' : 'Browser');
}

async function _pairWithAccount({ code, key }) {
  if (!AccountLink.supported()) { _showAuth(t('account.needsHttps')); return; }
  $('account-link-input').disabled = true;
  $('account-link-btn').disabled = true;
  try {
    const name = _phoneName();
    conn.accountToken = await AccountLink.claim({ origin: window.location.origin, code, name, platform: name });
  } catch (err) {
    _showAuth(t(err.code === 'offline' ? 'account.offline' : 'account.badLink'));
    return;
  }
  conn.accountKey = key;
  localStorage.setItem('remote_conn_mode', 'account');
  localStorage.setItem('remote_account_token', conn.accountToken);
  localStorage.setItem('remote_account_key', key);
  _showMain();
  _openWS();
}

function _forgetAccount(message) {
  conn.accountToken = ''; conn.accountKey = '';
  localStorage.removeItem('remote_account_token');
  localStorage.removeItem('remote_account_key');
  _showAuth(message);
}

/** The computers that are on: which one this phone drives, or that none is. */
function _onComputers(computers, current) {
  const away = !current;
  $('computer-bar').classList.toggle('hidden', !away && computers.length < 2);
  $('computer-bar-text').textContent = t(away ? 'account.noComputer' : 'account.computer');
  const select = $('computer-select');
  select.classList.toggle('hidden', computers.length < 2);
  select.replaceChildren(...computers.map(({ id, name }) => new window.Option(name, id, false, id === current)));
  if (away && !state.desktopOffline) _onDesktopOffline();
  state.desktopOffline = away;
}

// ─── WebSocket Connection ──────────────────────────────────────────────────────

function _openWS() {
  if (conn.ws && conn.ws.readyState === WebSocket.OPEN) return;
  // Close stale connecting/closing socket before creating a new one
  if (conn.ws) { try { conn.ws.close(); } catch (e) {} conn.ws = null; }
  if (conn.retryTimer) { clearTimeout(conn.retryTimer); conn.retryTimer = null; }

  if (conn.mode === 'account') {
    if (!conn.accountToken || !conn.accountKey) { _showAuth(); return; }
    connSetState('connecting');
    conn.ws = AccountLink.connect({
      origin: window.location.origin, token: conn.accountToken, key: conn.accountKey,
      computer: conn.computer, onComputers: _onComputers,
    });
  } else {
    // LAN mode: standard local WS with session token
    if (!conn.token) { _showAuth(); return; }
    connSetState('connecting');
    // Derive the scheme from the page: an https origin (e.g. `tailscale serve`)
    // blocks a plain ws:// socket as mixed content.
    const wsScheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    conn.ws = new WebSocket(`${wsScheme}//${window.location.host}/ws?token=${conn.token}`);
  }

  const ws = conn.ws;

  ws.onopen = () => {
    _endReplay();
    conn.retryCount = 0;
    _debugLog('[WS] Connected');
    connSetState('connected');
    _requestNotificationPermission();
    _startHeartbeat();
    _wsFlushQueue();
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleMessage(msg);
    } catch (e) { console.error('[WS] parse error:', e); }
  };

  ws.onclose = (e) => {
    _debugLog('[WS] Closed:', e.code, e.reason);
    _stopHeartbeat();
    conn.ws = null;
    if (conn.mode === 'account') {
      if (e.code === 4401) { _forgetAccount(t('account.removed')); return; }
      if (e.code === 4402) { _showAuth(t('account.plan')); return; }
      // The same phone in another tab. Coming back to this one takes over again.
      if (e.code === 4409) { connSetState('reconnecting'); return; }
      _scheduleReconnect();
      return;
    }
    // Auth failure
    if (e.code === 4401 || e.code === 4003) {
      conn.token = null;
      localStorage.removeItem('remote_session_token');
      _showAuth();
      return;
    }
    // Kicked by administrator
    if (e.code === 4403) {
      conn.token = null;
      localStorage.removeItem('remote_session_token');
      connSetState('auth');
      _showAuth();
      const errEl = $('pin-error');
      if (errEl) {
        errEl.textContent = t('misc.disconnectedAdmin');
        errEl.classList.remove('hidden');
      }
      return;
    }
    // Too many mobiles
    if (e.code === 4002) {
      const labelEl = $('status-label');
      if (labelEl) labelEl.textContent = t('misc.tooManyMobile');
      return;
    }
    if (conn.state !== 'auth') _scheduleReconnect();
  };

  // Never swallow this: a silent onerror is how a phone spends a whole session
  // looking connected while every action falls on the floor.
  ws.onerror = (e) => {
    console.warn('[WS] socket error', e?.message || e?.type || '');
  };
}

// ─── Keepalive & App Lifecycle ────────────────────────────────────────────────
//
// The way a phone loses its connection is almost never a clean close: the NAT
// entry behind it expires and neither end is told. readyState stays OPEN, every
// wsSend() reports success, and the UI sits there looking connected while
// nothing arrives. Only an unanswered round trip reveals it.

function _startHeartbeat() {
  _stopHeartbeat();
  conn.awaitingPong = false;
  conn.heartbeatTimer = setInterval(() => {
    if (!conn.ws || conn.ws.readyState !== 1) return;
    if (conn.awaitingPong) { _dropSocket('no pong within one heartbeat'); return; }
    conn.awaitingPong = true;
    wsSend('ping', {});
  }, HEARTBEAT_INTERVAL_MS);
}

function _stopHeartbeat() {
  clearInterval(conn.heartbeatTimer);
  clearTimeout(conn.probeTimer);
  conn.heartbeatTimer = null;
  conn.probeTimer = null;
  conn.awaitingPong = false;
}

/**
 * Abandon a socket we no longer believe in and reconnect.
 *
 * Its handlers are detached first: a half-open socket may take minutes to emit
 * 'close', long after a replacement is running, and a late onclose would then
 * schedule a second reconnect on top of it.
 */
function _dropSocket(reason) {
  console.warn('[WS] dropping socket — ' + reason);
  _stopHeartbeat();
  const ws = conn.ws;
  conn.ws = null;
  if (ws) {
    ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.onopen = null;
    try { ws.close(); } catch (e) {}
  }
  conn.retryCount = 0; // this was a working session — come back promptly
  _scheduleReconnect();
}

/**
 * The user is looking at the app again, or the network came back.
 *
 * iOS freezes timers in the background, so the reconnect backoff — up to 30s —
 * does not run while the app is away and only resumes once it returns. Without
 * this the user stares at stale state for half a minute after every switch.
 */
function _wakeUp(reason) {
  if (conn.state === 'auth') return;
  _debugLog('[WS] wake-up: ' + reason);

  if (conn.ws && conn.ws.readyState === 1) {
    // Probably fine, but a socket that slept through a background stretch is
    // exactly the one likely to be half-open. Prove it before trusting it.
    conn.awaitingPong = true;
    wsSend('ping', {});
    clearTimeout(conn.probeTimer);
    conn.probeTimer = setTimeout(() => {
      if (conn.awaitingPong) _dropSocket('no pong after wake-up probe');
    }, WAKE_PROBE_TIMEOUT_MS);
    return;
  }

  if (conn.retryTimer) { clearTimeout(conn.retryTimer); conn.retryTimer = null; }
  conn.retryCount = 0;
  _openWS();
}

/**
 * Wire the static controls that used to carry inline onclick attributes.
 *
 * Those only worked because the PWA shipped without a Content-Security-Policy.
 * Now that it has one, script-src 'self' rejects inline handlers outright —
 * which is the point: this document renders model-authored markdown, so any
 * HTML that slipped through escaping must not be able to execute.
 */
/** Promote the webfont stylesheet off the critical path once we are running. */
function _enableWebfonts() {
  const link = $('webfonts');
  if (link && link.media === 'print') link.media = 'all';
}

function _setupStaticActions() {
  const bind = (id, fn) => $(id)?.addEventListener('click', fn);
  bind('header-back', backToProjects);
  bind('btn-git-pull', gitPull);
  bind('btn-git-push', gitPush);
  bind('scroll-fab', _scrollToBottomSmooth);
  bind('btn-camera', openCamera);
  bind('btn-gallery', openGallery);
  bind('image-preview-remove', removeImage);
  bind('btn-new-session', createNewSession);
}

function _setupLifecycleHandlers() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') _wakeUp('app foregrounded');
  });
  window.addEventListener('online', () => _wakeUp('network back'));
  window.addEventListener('offline', () => {
    if (conn.state === 'connected') connSetState('reconnecting');
  });
}

function _scheduleReconnect() {
  if (conn.retryTimer) return; // already queued — several paths can ask at once
  if (conn.mode === 'account' ? !conn.accountToken : !conn.token) return;
  const delay = Math.min(1000 * Math.pow(2, conn.retryCount), 30000);
  conn.retryCount++;
  connSetState('reconnecting');
  conn.retryTimer = setTimeout(() => { conn.retryTimer = null; _openWS(); }, delay);
}

function _onDesktopOffline() {
  // Clear desktop sessions — they're no longer reachable
  state.sessions = {};
  state.selectedSessionId = null;
  renderSessionBar(); renderChatMessages();
  const labelEl = $('status-label');
  if (labelEl) labelEl.textContent = t('misc.desktopOffline');
  const dot = $('connection-dot');
  if (dot) { dot.classList.add('disconnected'); dot.classList.remove('reconnecting'); }
}

// ─── Outbound Messages ────────────────────────────────────────────────────────

// The ONLY types held across a reconnect. All of them are idempotent reads whose
// single effect is the server answering with fresh state, so replaying one late
// is harmless.
//
// Everything else is dropped on a closed socket and reported to the caller. In
// particular 'chat:permission-response' must NEVER be queued: a reconnect can be
// minutes away on mobile, by which point the prompt it answers may have timed
// out or been resolved on the desktop — replaying a blind "allow" against
// whatever Claude is asking for *now* is the worst possible failure mode.
// 'chat:send' / 'chat:start' / 'chat:interrupt' are dropped for a milder version
// of the same reason (a prompt fired long after the user moved on, an interrupt
// landing on a turn that already ended); they get an explicit retry affordance
// instead, so the replay stays a user decision.
const WS_QUEUEABLE_TYPES = new Set([
  'request:init',
  'git:status',
  'mention:file-list',
  'sessions:list-past',
]);
const WS_QUEUE_MAX = 20;
const _wsQueue = [];

/**
 * Send a message to the desktop.
 * @returns {boolean} true if delivered (or safely queued for the next connect).
 *   false means the action did NOT happen — the caller must roll back whatever
 *   optimistic UI it already applied.
 */
function wsSend(type, data) {
  if (conn.ws && conn.ws.readyState === 1) {
    try {
      conn.ws.send(JSON.stringify({ type, data }));
      return true;
    } catch (err) {
      console.warn('[WS] send failed for "' + type + '":', err?.message || err);
      return false;
    }
  }

  if (WS_QUEUEABLE_TYPES.has(type)) {
    const key = JSON.stringify(data ?? null);
    const dup = _wsQueue.findIndex(q => q.type === type && q.key === key);
    if (dup !== -1) _wsQueue.splice(dup, 1);
    if (_wsQueue.length >= WS_QUEUE_MAX) _wsQueue.shift();
    _wsQueue.push({ type, data, key });
    console.warn('[WS] socket not open — queued "' + type + '" (' + _wsQueue.length + ' pending)');
    return true;
  }

  console.warn('[WS] socket not open — dropped "' + type + '"');
  return false;
}

function _wsFlushQueue() {
  if (!_wsQueue.length) return;
  const pending = _wsQueue.splice(0, _wsQueue.length);
  _debugLog('[WS] Flushing ' + pending.length + ' queued message(s)');
  for (const item of pending) wsSend(item.type, item.data);
}

/** Haptic acknowledgement that an action did not go through. */
function _flashSendFailure() {
  navigator.vibrate?.([30, 40, 30]);
}

// ─── Notifications ───────────────────────────────────────────────────────────

function _requestNotificationPermission() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') {
    Notification.requestPermission();
  }
}

function _showNotification(title, body, tag) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible') return;
  try {
    const notif = new Notification(title, {
      body,
      tag,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [200, 100, 200],
    });
    notif.onclick = () => { window.focus(); notif.close(); };
  } catch (e) {
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready.then(reg => {
        reg.showNotification(title, { body, tag, icon: '/icon-192.png' });
      });
    }
  }
}

// ─── Message Router ───────────────────────────────────────────────────────────

function handleMessage(msg) {
  const { type, data } = msg;
  switch (type) {
    case 'hello':
      connSetState('connected');
      // Server is authoritative — clear all local sessions, they'll be
      // re-created by the session:started + chat-message replay that follows.
      // It is NOT authoritative about where the user was looking, though:
      // remember the open conversation so the replay reopens it instead of
      // leaving them on whichever session happens to be replayed last.
      state._restoreSessionId = state.selectedSessionId || state._restoreSessionId;
      state.sessions = {};
      state.selectedSessionId = null;
      if (data.chatModel) { state.defaultModel = data.chatModel; }
      if (data.effortLevel) { state.defaultEffort = data.effortLevel; }
      if (data.accentColor) _applyAccentColor(data.accentColor);
      if (data.language) i18n.setLang(data.language);
      _updatePlusMenuSelection();
      renderSessionBar(); renderChatMessages();
      break;
    case 'replay:start':         _beginReplay(); break;
    case 'replay:end':           _endReplay(); break;
    case 'models:catalog':       onModelCatalog(data); break;
    case 'projects:updated':     onProjectsUpdated(data); break;
    case 'session:started':      onSessionStarted(data); break;
    case 'session:tab-renamed':  onTabRenamed(data); break;
    case 'session:closed':       onSessionClosed(data); break;
    case 'chat-message':         onChatMessage(data); break;
    case 'chat-user-message':    onChatUserMessage(data); break;
    case 'chat-idle':            onChatIdle(data); break;
    case 'chat-done':            onChatDone(data); break;
    case 'chat-error':           onChatError(data); break;
    case 'chat-permission-request': onPermissionRequest(data); break;
    case 'chat-permission-resolved': onPermissionResolved(data); break;
    case 'time:update':          onTimeUpdate(data); break;
    case 'git:status':           onGitStatus(data); break;
    case 'git:pull':             onGitResult('pull', data); break;
    case 'git:push':             onGitResult('push', data); break;
    case 'mention:file-list':    onFileList(data); break;
    case 'sessions:past':        onPastSessions(data); break;
    case 'settings:updated':     break; // ack, nothing to do
    case 'pong':
      conn.awaitingPong = false;
      clearTimeout(conn.probeTimer);
      conn.probeTimer = null;
      break;
  }
}

// ─── Server Events ────────────────────────────────────────────────────────────

function onProjectsUpdated({ projects, folders, rootOrder }) {
  state.projects = projects || [];
  state.folders = folders || [];
  state.rootOrder = rootOrder || [];
  // Update any sessions that were created before projects arrived (race condition)
  for (const session of Object.values(state.sessions)) {
    if (session.projectId && session.tabName === 'Chat') {
      const project = state.projects.find(p => p.id === session.projectId);
      if (project) session.tabName = project.name;
    }
  }
  // Update project hub header if in project hub
  if (state.inProjectHub && state.selectedProjectId) {
    const project = state.projects.find(p => p.id === state.selectedProjectId);
    if (project) {
      const title = $('header-title');
      if (title && title.textContent === t('misc.project')) {
        title.textContent = project.name;
        title.style.color = project.color || '';
      }
    }
  }
  renderProjectsList();
  renderDashboard();
}

/**
 * A session appeared: either one this device just asked for, one being replayed
 * after a reconnect, or one somebody opened on the desktop.
 *
 * Only the first deserves to take over the screen. Following every session
 * started in the current project meant a tab opened on the desktop yanked the
 * phone out of the conversation it was showing — and on reconnect, where the
 * server replays one of these per session, it left the user on whichever
 * happened to be sent last.
 */
function onSessionStarted({ sessionId, projectId, tabName }) {
  const requested = state._followNextSession;
  state._followNextSession = false;
  const restoring = !!state._restoreSessionId;

  const messages = [];
  if (state._pendingUserMessage) {
    messages.push({ role: 'user', content: state._pendingUserMessage });
    state._pendingUserMessage = null;
  }
  if (!state.sessions[sessionId]) {
    state.sessions[sessionId] = _makeSession(sessionId, projectId, tabName, messages);
  }

  const adopt = () => {
    state.selectedSessionId = sessionId;
    if (projectId) state.selectedProjectId = projectId;
  };

  // The conversation the user was reading before the socket dropped. Reselect
  // it, but do not navigate: they may well have been on another view.
  if (state._restoreSessionId === sessionId) {
    state._restoreSessionId = null;
    adopt();
    _renderCurrentViewInPlace();
    return;
  }

  // A chat:start this device fired, or the first session of a cold start.
  if (requested || (!state.selectedSessionId && !restoring)) {
    adopt();
    if (!state.inProjectHub && projectId) {
      enterProjectHub(projectId);
      switchView('chat'); // go straight to chat for new session
    } else if (state.currentView !== 'chat') {
      switchView('chat');
    } else {
      renderChatView();
    }
    return;
  }

  // Mid-replay with a pending restore: keep a selection so the chat is never
  // empty, but stay put — the restore branch above will correct it.
  if (!state.selectedSessionId) adopt();

  _renderCurrentViewInPlace();
  if (state.currentView !== 'chat') $('chat-badge')?.classList.remove('hidden');
}

/** Refresh whatever the user is looking at, without changing view. */
function _renderCurrentViewInPlace() {
  if (_renderSuspended) return;
  if (state.currentView === 'chat') renderChatView();
  else if (state.currentView === 'sessions') renderSessionsView();
  else if (state.currentView === 'control') renderControlView();
}

function onTabRenamed({ sessionId, tabName }) {
  const session = state.sessions[sessionId];
  if (session && tabName) {
    session.tabName = tabName;
    if (state.currentView === 'sessions') renderSessionsView();
    _refreshControlIfActive();
    // Update session bar if active
    if (state.selectedSessionId === sessionId) renderSessionBar();
  }
}

function onSessionClosed({ sessionId }) {
  if (!sessionId || !state.sessions[sessionId]) return;
  // Prompts belonging to a closed conversation can never be answered — drop
  // them rather than leave them pending forever in the badge counts.
  for (const m of state.sessions[sessionId].messages) {
    if (m.role === 'permission' && m.permData?.requestId) {
      state.pendingPermissions.delete(m.permData.requestId);
    }
  }
  _initRequestedFor.delete(sessionId);
  if (state._restoreSessionId === sessionId) state._restoreSessionId = null;
  delete state.sessions[sessionId];
  // If the closed session was selected, pick another or clear
  if (state.selectedSessionId === sessionId) {
    const remaining = Object.values(state.sessions).filter(s => s.projectId === state.selectedProjectId);
    state.selectedSessionId = remaining.length ? remaining[0].sessionId : null;
  }
  if (state.currentView === 'sessions') renderSessionsView();
  if (state.currentView === 'chat') renderChatView();
  if (state.currentView === 'control') renderControlView();
}

function onTimeUpdate({ todayMs }) {
  state.todayMs = todayMs || 0;
  renderDashboard();
}

// ─── Chat Message Handler (mirrors ChatView.js SDK format) ────────────────────

/**
 * The server sends session:started before any event for that session, so this
 * only fires on an unexpected ordering. It deliberately does NOT fall back to
 * state.selectedProjectId: attributing a stray session to whatever project the
 * user happens to be viewing grafted other projects' conversations onto the
 * current one. Leave it unattributed and ask the desktop who it belongs to.
 */
const _initRequestedFor = new Set();

function _getOrCreateSession(sessionId, projectId) {
  if (!state.sessions[sessionId]) {
    const project = projectId ? state.projects.find(p => p.id === projectId) : null;
    state.sessions[sessionId] = _makeSession(sessionId, projectId || null, project?.name || 'Chat', []);
    if (!projectId && !_initRequestedFor.has(sessionId)) {
      _initRequestedFor.add(sessionId);
      wsSend('request:init', {});
    }
  }
  return state.sessions[sessionId];
}

function _makeSession(sessionId, projectId, tabName, messages) {
  return {
    sessionId,
    projectId: projectId || null,
    tabName: tabName || 'Chat',
    messages: messages || [],
    streaming: '',
    streamEl: null,
    hasToolUse: false,
    status: 'idle',        // idle | active | permission | error
    model: null,           // set once this device switches it mid-session
    effort: null,
    running: false,        // a turn is in flight → this session wants the interrupt button
    thinking: false,       // waiting on the first token → this session wants the spinner
    lastActivity: '',      // last action description
    // Tool streaming state
    toolInputBuffers: new Map(),  // blockIdx → accumulated JSON string
    toolCards: new Map(),          // blockIdx → { toolId, toolName }
    currentBlockIdx: -1,
    currentBlockType: null,
  };
}

function onChatMessage({ sessionId, message }) {
  if (!message) return;
  const session = _getOrCreateSession(sessionId);
  const type = message.type;

  // Auto-select this session if none selected and it belongs to the current project
  if (!state.selectedSessionId && session.projectId === state.selectedProjectId) {
    state.selectedSessionId = sessionId;
    if (state.currentView === 'chat') renderSessionBar();
  }

  if (type === 'system') return;

  if (type === 'stream_event' && message.event) {
    _handleStreamEvent(session, sessionId, message.event);
    return;
  }

  if (type === 'assistant') {
    _handleAssistantMessage(session, sessionId, message);
    return;
  }

  if (type === 'result') {
    _handleResult(session, sessionId, message);
    return;
  }
}

// ── Stream Event Handler ──

function _handleStreamEvent(session, sessionId, event) {
  switch (event.type) {
    case 'message_start':
      session.streaming = '';
      session.streamEl = null;
      session.hasToolUse = false;
      session.toolInputBuffers.clear();
      session.toolCards.clear();
      session.currentBlockIdx = -1;
      session.currentBlockType = null;
      _setThinking(sessionId, false);
      break;

    case 'content_block_start': {
      const block = event.content_block;
      const idx = event.index ?? -1;
      if (!block) break;

      session.currentBlockIdx = idx;
      session.currentBlockType = block.type;

      if (block.type === 'tool_use') {
        session.hasToolUse = true;
        _finalizeStream(session);
        // Store tool card info for matching later
        session.toolCards.set(idx, { toolId: block.id, toolName: block.name || 'Tool' });
        session.lastActivity = block.name || 'Tool';
        _refreshControlIfActive();
        session.toolInputBuffers.set(idx, '');
        // Add tool message (will be updated with input when block stops)
        session.messages.push({
          role: 'tool',
          toolId: block.id,
          toolName: block.name || 'Tool',
          content: block.name || 'Tool',
          toolInput: null,
          toolOutput: null,
          status: 'running',
        });
        _renderIfActive(sessionId);
      } else if (block.type === 'text') {
        _ensureStreamEl(session, sessionId);
      }
      break;
    }

    case 'content_block_delta': {
      const delta = event.delta;
      if (!delta) break;

      if (delta.type === 'text_delta' && delta.text) {
        session.streaming += delta.text;
        _appendStreamDelta(session, sessionId, delta.text);
      } else if (delta.type === 'input_json_delta' && delta.partial_json) {
        // Buffer tool input JSON
        const idx = session.currentBlockIdx;
        if (idx >= 0 && session.toolInputBuffers.has(idx)) {
          const buf = session.toolInputBuffers.get(idx) + delta.partial_json;
          session.toolInputBuffers.set(idx, buf);
        }
      }
      break;
    }

    case 'content_block_stop': {
      const idx = event.index ?? session.currentBlockIdx;

      if (session.currentBlockType === 'tool_use' && idx >= 0) {
        // Parse accumulated input JSON and update the tool message
        const jsonStr = session.toolInputBuffers.get(idx);
        const cardInfo = session.toolCards.get(idx);
        if (jsonStr && cardInfo) {
          try {
            const toolInput = JSON.parse(jsonStr);
            // Find the matching tool message and update it
            const toolMsg = _findToolMessage(session, cardInfo.toolId);
            if (toolMsg) {
              toolMsg.toolInput = toolInput;
              toolMsg.content = cardInfo.toolName;
            }
          } catch (e) { /* JSON parse error — incomplete input */ }
        }
        // Update the live DOM card if visible
        _updateLiveToolCard(session, sessionId, idx);
      } else {
        // Text block finished
        _finalizeStream(session);
      }
      _renderIfActive(sessionId);
      session.currentBlockType = null;
      break;
    }

    case 'message_stop':
      _finalizeStream(session);
      _setThinking(sessionId, false);
      if (!session.hasToolUse) {
        setInputState(sessionId, 'idle');
      }
      // Update lastActivity with a snippet of the last text
      if (session.streaming || session.messages.length) {
        const last = _getSessionLastMessage(session);
        if (last) session.lastActivity = last;
        _refreshControlIfActive();
      }
      _renderIfActive(sessionId);
      break;
  }
}

// ── Assistant Message Handler ──

function _handleAssistantMessage(session, sessionId, msg) {
  // SDK-level errors
  if (msg.error) {
    const errorMap = {
      rate_limit: t('err.rateLimit'),
      billing_error: t('err.billing'),
      authentication_failed: t('err.auth'),
      max_output_tokens: t('err.maxOutputTokens'),
      server_error: t('err.server'),
    };
    session.messages.push({ role: 'error', content: errorMap[msg.error] || msg.error });
    _setThinking(sessionId, false);
    setInputState(sessionId, 'idle');
    _renderIfActive(sessionId);
    return;
  }

  // Process tool_result blocks from the full assistant message
  // The SDK message has .message.content which is an array of content blocks
  const content = msg.message?.content || msg.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'tool_result') {
        const output = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map(b => b.text || '').join('\n')
            : '';
        // Find matching tool message and attach output
        const toolMsg = _findToolMessage(session, block.tool_use_id);
        if (toolMsg) {
          toolMsg.toolOutput = output;
          toolMsg.status = block.is_error ? 'error' : 'complete';
        }
        _renderIfActive(sessionId);
      }
      // Skip text and tool_use blocks — already captured by stream_event
    }
  }
}

// ── Result Handler ──

function _handleResult(session, sessionId, msg) {
  _finalizeStream(session);
  _setThinking(sessionId, false);
  setInputState(sessionId, 'idle');

  // Mark all running tools as complete
  for (const m of session.messages) {
    if (m.role === 'tool' && m.status === 'running') m.status = 'complete';
  }

  // SDK error in result
  if (msg.is_error && msg.subtype) {
    const errors = {
      error_max_turns: t('err.maxTurns'),
      error_max_budget_usd: t('err.maxBudget'),
      error_during_execution: msg.errors?.join(', ') || t('err.duringExecution'),
    };
    const errorMsg = errors[msg.subtype];
    if (errorMsg) session.messages.push({ role: 'error', content: errorMsg });
  }

  _renderIfActive(sessionId);
}

// ── Helper: find tool message by toolId ──

function _findToolMessage(session, toolId) {
  if (!toolId) return null;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    if (session.messages[i].role === 'tool' && session.messages[i].toolId === toolId) {
      return session.messages[i];
    }
  }
  return null;
}

// ── Helper: update live tool card DOM without full re-render ──

function _updateLiveToolCard(session, sessionId, blockIdx) {
  if (sessionId !== state.selectedSessionId || state.currentView !== 'chat') return;
  const container = $('chat-messages');
  if (!container) return;

  const cardInfo = session.toolCards.get(blockIdx);
  if (!cardInfo) return;
  const toolMsg = _findToolMessage(session, cardInfo.toolId);
  if (!toolMsg) return;

  // Find the card in DOM and update the detail text
  const cards = container.querySelectorAll('.tool-card');
  for (const card of cards) {
    if (card.dataset.toolId === cardInfo.toolId) {
      const detailEl = card.querySelector('.tool-detail');
      if (detailEl && toolMsg.toolInput) {
        const detail = getToolDisplayInfo(toolMsg.toolName, toolMsg.toolInput);
        detailEl.textContent = _truncate(detail, 70);
        if (detail) card.classList.add('expandable');
      }
      break;
    }
  }
}

// ── User message from desktop ──

function onChatUserMessage({ sessionId, text, images }) {
  const session = _getOrCreateSession(sessionId);
  // Avoid duplicate if this client sent the message
  const lastMsg = session.messages[session.messages.length - 1];
  if (lastMsg?.role === 'user' && lastMsg.content === text) return;
  const imageCount = typeof images === 'number' ? images : (Array.isArray(images) ? images.length : 0);
  const imageLabel = imageCount > 0 ? ` (${imageCount} image${imageCount > 1 ? 's' : ''})` : '';
  let content = text || '';
  if (imageLabel) content += imageLabel;
  if (!content) content = t('chat.imageAttached');
  session.messages.push({ role: 'user', content });
  _renderIfActive(sessionId);
}

// ── Chat-idle / done / error / permission ──

function onChatIdle({ sessionId, projectId }) {
  const session = _getOrCreateSession(sessionId, projectId);
  if (!session.projectId && projectId) session.projectId = projectId;
  session.status = 'active';
  session.lastActivity = t('status.claudeWorking');
  _refreshControlIfActive();
  // Adopt an orphan session so the chat is never empty, but never navigate:
  // a conversation going active on the desktop is not a reason to pull the user
  // off the view they chose.
  if (!state.selectedSessionId) {
    state.selectedSessionId = sessionId;
    state.selectedProjectId = projectId || state.selectedProjectId;
    _renderCurrentViewInPlace();
  }
  _setThinking(sessionId, true);
  setInputState(sessionId, 'sending');
}

function onChatDone({ sessionId }) {
  const session = state.sessions[sessionId];
  if (!session) return;
  _finalizeStream(session);
  _setThinking(sessionId, false);
  session.status = 'idle';
  session.lastActivity = t('status.done');
  _refreshControlIfActive();
  setInputState(sessionId, 'idle');
  _renderIfActive(sessionId);
  if (state.currentView !== 'chat') $('chat-badge')?.classList.remove('hidden');
  _showNotification(
    t('status.claudeFinished'),
    session.tabName || 'Chat',
    `done-${sessionId}`
  );
}

function onChatError({ sessionId, error }) {
  const session = state.sessions[sessionId];
  if (session) {
    _finalizeStream(session);
    session.messages.push({ role: 'error', content: error || t('err.unknown') });
    session.status = 'error';
    session.lastActivity = error || 'Error';
    _refreshControlIfActive();
  }
  _setThinking(sessionId, false);
  setInputState(sessionId, 'idle');
  _renderIfActive(sessionId);
  if (state.currentView !== 'chat') $('chat-badge')?.classList.remove('hidden');
  _showNotification(
    t('status.claudeError'),
    (error || '').slice(0, 80),
    `error-${sessionId}`
  );
}

function onPermissionRequest(data) {
  // Insert permission as inline message in the active session
  const session = data.sessionId ? _getOrCreateSession(data.sessionId) : null;
  if (session) {
    session.messages.push({
      role: 'permission',
      content: data.toolName || 'Tool',
      permData: data,
    });
    session.status = 'permission';
    session.lastActivity = `${t('status.permPrefix')} ${data.toolName || 'Tool'}`;
    _refreshControlIfActive();
  }
  state.pendingPermissions.set(data.requestId, data);
  _renderIfActive(data.sessionId);
  if (state.currentView !== 'chat') $('chat-badge')?.classList.remove('hidden');
  const toolName = data.toolName || 'Tool';
  _showNotification(
    t('status.permRequired'),
    toolName,
    `perm-${data.requestId}`
  );
  if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]);
}

// The desktop settled a prompt this phone may still be showing: it timed out,
// the turn was interrupted, or it was answered on another surface. Drop it from
// the pending set so the inline card re-renders as settled and the session
// stops sorting as "needs permission".
function onPermissionResolved(data) {
  const requestId = data?.requestId;
  if (!requestId || !state.pendingPermissions.has(requestId)) return;
  state.pendingPermissions.delete(requestId);
  const session = data.sessionId ? state.sessions[data.sessionId] : null;
  if (session) {
    const msg = session.messages.find(m => m.role === 'permission' && m.permData?.requestId === requestId);
    if (msg) msg.settled = data.reason || 'answered';
    if (session.status === 'permission' && data.reason !== 'aborted') {
      session.status = 'active';
      session.lastActivity = t('status.claudeWorking');
    }
  }
  _refreshControlIfActive();
  _renderIfActive(data.sessionId);
}

// ─── Streaming Helpers ────────────────────────────────────────────────────────

function _ensureStreamEl(session, sessionId) {
  if (session.streamEl) return;
  if (sessionId !== state.selectedSessionId || state.currentView !== 'chat') return;

  const container = $('chat-messages');
  if (!container) return;

  const el = document.createElement('div');
  el.className = 'chat-msg assistant streaming';
  container.appendChild(el);
  session.streamEl = el;
  _scrollToBottom(container);
}

function _appendStreamDelta(session, sessionId, text) {
  if (sessionId !== state.selectedSessionId || state.currentView !== 'chat') return;

  // If streamEl was detached from DOM (e.g. by renderChatMessages re-render), discard it
  if (session.streamEl && !session.streamEl.isConnected) {
    session.streamEl = null;
  }

  if (!session.streamEl) _ensureStreamEl(session, sessionId);
  if (!session.streamEl) return;

  session.streamEl.textContent = session.streaming;
  const container = $('chat-messages');
  if (container) _scrollToBottom(container);
}

function _finalizeStream(session) {
  if (session.streaming) {
    session.messages.push({ role: 'assistant', content: session.streaming });
    session.streaming = '';
  }
  if (session.streamEl) {
    session.streamEl.classList.remove('streaming');
    session.streamEl = null;
  }
}

function _setThinking(sessionId, show) {
  // Remember it on the session first: the indicator is one shared element, and
  // a switch away from this conversation must be able to restore the right
  // state rather than inherit the previous one.
  const session = sessionId ? state.sessions[sessionId] : null;
  if (session) session.thinking = !!show;
  if (sessionId !== state.selectedSessionId) return;
  const el = $('thinking-indicator');
  if (el) el.classList.toggle('hidden', !show);
}

// ─── Render Scheduling ────────────────────────────────────────────────────────
//
// renderChatMessages() rebuilds the entire transcript. That is cheap enough
// once per user-visible change and ruinous once per SDK event: a message with
// five tool results triggered five full rebuilds, and a reconnect replay — up
// to 500 buffered events per session — froze the phone for seconds.
//
// So coalesce: many events in one frame produce one rebuild, and during a
// replay nothing is drawn at all until the burst is over.

let _renderScheduled = false;
let _renderSuspended = false;
let _replayGuardTimer = null;

function _renderIfActive(sessionId) {
  if (sessionId !== state.selectedSessionId || state.currentView !== 'chat') return;
  if (_renderSuspended || _renderScheduled) return;
  _renderScheduled = true;
  requestAnimationFrame(() => {
    _renderScheduled = false;
    if (!_renderSuspended) renderChatMessages();
  });
}

/**
 * Hold the UI still while the server replays a session's buffered history.
 *
 * The guard timer matters: if the socket dies mid-replay the 'replay:end' never
 * arrives, and a permanently suspended renderer is a blank app.
 */
function _beginReplay() {
  _renderSuspended = true;
  clearTimeout(_replayGuardTimer);
  _replayGuardTimer = setTimeout(() => _endReplay(), REPLAY_GUARD_MS);
}

function _endReplay() {
  clearTimeout(_replayGuardTimer);
  _replayGuardTimer = null;
  if (!_renderSuspended) return;
  _renderSuspended = false;
  renderProjectsList();
  _renderCurrentViewInPlace();
}

const SCROLL_STICK_THRESHOLD = 80;

/** Is the user reading the tail, and therefore expecting to follow the stream? */
function _isNearBottom(container) {
  return (container.scrollHeight - container.scrollTop - container.clientHeight) < SCROLL_STICK_THRESHOLD;
}

function _scrollToBottom(container) {
  if (_isNearBottom(container)) container.scrollTop = container.scrollHeight;
}

// ─── Navigation ───────────────────────────────────────────────────────────────

const GLOBAL_VIEWS = ['projects', 'chat', 'control', 'dashboard'];
const PROJECT_VIEWS = ['sessions', 'git'];

function setupNavigation() {
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => { navigator.vibrate?.(10); switchView(btn.dataset.view); });
  });
  _updateNavPill();
}

function _activeNavViews() {
  return state.inProjectHub ? PROJECT_VIEWS : GLOBAL_VIEWS;
}

function _updateNavPill() {
  const pill = $('nav-pill');
  if (!pill) return;
  const views = _activeNavViews();
  pill.style.width = `calc(100% / ${views.length})`;
  const idx = views.indexOf(state.currentView);
  if (idx >= 0) pill.style.transform = `translateX(${idx * 100}%)`;
}

function switchView(view) {
  state.currentView = view;
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  const activeGroup = state.inProjectHub ? 'nav-project' : 'nav-global';
  document.querySelectorAll(`#${activeGroup} .nav-item`).forEach(b => b.classList.remove('active'));
  const viewEl = $(`view-${view}`);
  if (viewEl) viewEl.classList.remove('hidden');
  const navBtn = document.querySelector(`#${activeGroup} .nav-item[data-view="${view}"]`);
  if (navBtn) navBtn.classList.add('active');
  _updateNavPill();
  if (view === 'sessions') {
    renderSessionsView();
  }
  if (view === 'chat') {
    $('chat-badge')?.classList.add('hidden');
    renderChatView();
  }
  if (view === 'control') {
    renderControlView();
  }
  if (view === 'git') {
    renderGitView();
  }
}

// ── Project Hub (full-screen project mode) ──

function enterProjectHub(projectId) {
  state.selectedProjectId = projectId;
  state.inProjectHub = true;
  state.fileList = []; // Clear stale file list from previous project

  const project = state.projects.find(p => p.id === projectId);

  // Show header in project hub
  document.querySelector('.app-header')?.classList.remove('hidden');
  $('header-back')?.classList.remove('hidden');
  const title = $('header-title');
  if (title) {
    title.textContent = project?.name || t('misc.project');
    title.style.color = project?.color || '';
  }

  // Switch nav groups
  $('nav-global')?.classList.add('hidden');
  $('nav-project')?.classList.remove('hidden');

  // Show git actions in header
  $('header-git-actions')?.classList.remove('hidden');

  // Reset git data for new project
  _gitData = null;

  switchView('sessions');
  requestPastSessions(projectId);
}

function backToProjects() {
  // If in chat inside project hub, go back to sessions first
  if (state.inProjectHub && state.currentView === 'chat') {
    switchView('sessions');
    return;
  }

  state.inProjectHub = false;

  // Hide header on global views
  document.querySelector('.app-header')?.classList.add('hidden');
  $('header-back')?.classList.add('hidden');
  $('header-git-actions')?.classList.add('hidden');

  // Switch nav groups
  $('nav-global')?.classList.remove('hidden');
  $('nav-project')?.classList.add('hidden');

  // Hide git actions
  $('header-git-actions')?.classList.add('hidden');

  switchView('projects');
}

// ─── Sessions View (project tabs) ─────────────────────────────────────────────

function renderSessionsView() {
  const list = $('sessions-list');
  if (!list) return;

  const projectId = state.selectedProjectId;
  const sessions = Object.values(state.sessions).filter(s => s.projectId === projectId);

  if (!sessions.length) {
    list.innerHTML = `
      <div class="sessions-empty">
        <div class="sessions-empty-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
        </div>
        <div class="sessions-empty-title">${t('session.noChats')}</div>
        <div class="sessions-empty-hint">${t('session.noChatsHint')}</div>
      </div>`;
    return;
  }

  // Sort: permission first, then active, then error, then idle
  const statusOrder = { permission: 0, active: 1, error: 2, idle: 3 };
  const sorted = [...sessions].sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));

  list.innerHTML = sorted.map(s => {
    const statusLabel = {
      active: t('status.active'),
      permission: t('status.permission'),
      idle: t('status.idle'),
      error: t('status.error'),
    }[s.status] || t('status.idle');
    const lastMsg = s.lastActivity || _getSessionLastMessage(s);
    const isSelected = s.sessionId === state.selectedSessionId;

    return `
      <div class="session-card ${isSelected ? 'selected' : ''} session-card-${s.status}" data-session-id="${s.sessionId}">
        <div class="session-card-left">
          <div class="control-status-dot ${s.status}"></div>
        </div>
        <div class="session-card-body">
          <div class="session-card-top">
            <span class="session-tab-name">${escHtml(s.tabName || 'Chat')}</span>
            <span class="control-status-badge ${s.status}">${statusLabel}</span>
          </div>
          <div class="session-card-activity">${escHtml(lastMsg)}</div>
        </div>
      </div>`;
  }).join('');

  // Past sessions from disk
  const PAST_INITIAL_LIMIT = 10;
  const pastList = (state.pastSessions[projectId] || [])
    .filter(ps => !state.sessions[ps.sessionId]);
  const pastExpanded = list._pastExpanded || false;
  const visiblePast = pastExpanded ? pastList : pastList.slice(0, PAST_INITIAL_LIMIT);
  const hasMore = pastList.length > PAST_INITIAL_LIMIT && !pastExpanded;

  if (pastList.length > 0) {
    list.innerHTML += `<div class="past-sessions-divider"><span>${t('session.pastDivider')} (${pastList.length})</span></div>`;
    list.innerHTML += visiblePast.map(s => {
      const timeAgo = _formatTimeAgo(s.modified);
      const preview = s.summary || s.firstPrompt || '';
      return `
        <div class="session-card session-card-past" data-resume-id="${escHtml(s.sessionId)}" data-project-id="${escHtml(projectId)}">
          <div class="session-card-left">
            <svg class="past-session-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
            </svg>
          </div>
          <div class="session-card-body">
            <div class="session-card-top">
              <span class="session-tab-name">${escHtml((preview || 'Chat').slice(0, 60))}</span>
              <span class="past-session-time">${escHtml(timeAgo)}</span>
            </div>
            <div class="session-card-activity">${escHtml(t('session.messageCount', { count: s.messageCount || 0 }))}</div>
          </div>
        </div>`;
    }).join('');
    if (hasMore) {
      list.innerHTML += `<button class="past-sessions-show-more">${t('session.showMore', { count: pastList.length - PAST_INITIAL_LIMIT })}</button>`;
    }
  }

  // Event delegation — attach once, not per render
  if (!list._sessionDelegated) {
    list._sessionDelegated = true;
    list.addEventListener('click', (e) => {
      // "Show more" past sessions
      if (e.target.closest('.past-sessions-show-more')) {
        list._pastExpanded = true;
        renderSessionsView();
        return;
      }
      // Past session resume
      const pastCard = e.target.closest('.session-card-past');
      if (pastCard && pastCard.dataset.resumeId) {
        resumePastSession(pastCard.dataset.resumeId, pastCard.dataset.projectId);
        return;
      }
      // Active session
      const card = e.target.closest('.session-card');
      if (card && card.dataset.sessionId) openSession(card.dataset.sessionId);
    });
  }
}

function openSession(sessionId) {
  state.selectedSessionId = sessionId;
  switchView('chat');
}


function createNewSession() {
  state.selectedSessionId = null;
  switchView('chat');
}

// ─── Past Sessions (Resume) ──────────────────────────────────────────────────

function onPastSessions(data) {
  if (data.projectId) {
    state.pastSessions[data.projectId] = data.sessions || [];
    if (state.currentView === 'sessions') renderSessionsView();
  }
}

function requestPastSessions(projectId) {
  wsSend('sessions:list-past', { projectId });
}

function resumePastSession(sessionId, projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;

  // Visual feedback: dim the card to show it's loading
  const card = document.querySelector(`.session-card-past[data-resume-id="${sessionId}"]`);
  if (card) {
    card.style.opacity = '0.4';
    card.style.pointerEvents = 'none';
  }

  // Send first — on failure the card must go
  // back to being tappable instead of staying dimmed and inert.
  if (!wsSend('chat:start', { cwd: project.path, resumeSessionId: sessionId })) {
    if (card) {
      card.style.opacity = '';
      card.style.pointerEvents = '';
    }
    _flashSendFailure();
    return;
  }
  state._followNextSession = true;
  state.selectedSessionId = null;
  switchView('chat');
  renderChatView();
}

function _formatTimeAgo(isoDate) {
  const diff = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t('misc.justNow');
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d`;
  return new Date(isoDate).toLocaleDateString();
}

// ─── Mission Control View ──────────────────────────────────────────────────────

function _refreshControlIfActive() {
  if (state.currentView === 'control') renderControlView();
  if (state.currentView === 'sessions') renderSessionsView();
}

function renderControlView() {
  const list = $('control-list');
  const empty = $('control-empty');
  const countEl = $('control-count');
  if (!list) return;

  const sessions = Object.values(state.sessions);
  if (countEl) countEl.textContent = sessions.length;

  if (!sessions.length) {
    list.innerHTML = '';
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');

  // Sort: permission first, then active, then error, then idle
  const statusOrder = { permission: 0, active: 1, error: 2, idle: 3 };
  const sorted = [...sessions].sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));

  list.innerHTML = sorted.map(s => {
    const project = state.projects.find(p => p.id === s.projectId);
    const projectName = project?.name || s.tabName || 'Chat';
    const projectColor = /^#[0-9a-fA-F]{3,8}$/.test(project?.color) ? project.color : 'var(--accent)';
    const statusLabel = {
      active: t('status.active'),
      permission: t('status.permission'),
      idle: t('status.idle'),
      error: t('status.error'),
    }[s.status] || t('status.idle');
    const lastMsg = _getSessionLastMessage(s);

    return `
      <div class="control-card control-card-${s.status}" data-session-id="${s.sessionId}" data-project-id="${s.projectId || ''}">
        <div class="control-card-left">
          <div class="control-status-dot ${s.status}"></div>
        </div>
        <div class="control-card-body">
          <div class="control-card-top">
            <span class="control-project-name" style="color:${projectColor}">${escHtml(projectName)}</span>
            <span class="control-status-badge ${s.status}">${statusLabel}</span>
          </div>
          <div class="control-card-activity">${escHtml(s.lastActivity || lastMsg)}</div>
        </div>
      </div>`;
  }).join('');

  // Event delegation — attach once, not per render
  if (!list._controlDelegated) {
    list._controlDelegated = true;
    list.addEventListener('click', (e) => {
      const card = e.target.closest('.control-card');
      if (!card) return;
      const sessionId = card.dataset.sessionId;
      const projectId = card.dataset.projectId;
      state.selectedSessionId = sessionId;
      if (projectId && !state.inProjectHub) {
        enterProjectHub(projectId);
      }
      switchView('chat');
    });
  }
}

function _getSessionLastMessage(session) {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role === 'assistant' && m.content) {
      const text = typeof m.content === 'string' ? m.content : '';
      return text.length > 60 ? text.slice(0, 60) + '…' : text;
    }
    if (m.role === 'tool' && m.toolName) return m.toolName;
  }
  return '';
}

// ─── Projects View ────────────────────────────────────────────────────────────

function _countProjectsInFolder(folderId, visited = new Set()) {
  if (visited.has(folderId)) return 0;
  visited.add(folderId);
  const folder = state.folders.find(f => f.id === folderId);
  if (!folder) return 0;
  let count = 0;
  for (const childId of (folder.children || [])) {
    const isFolder = state.folders.some(f => f.id === childId);
    if (isFolder) {
      count += _countProjectsInFolder(childId, visited);
    } else {
      count++;
    }
  }
  return count;
}

function _toggleFolder(folderId) {
  state.collapsedFolders[folderId] = !state.collapsedFolders[folderId];
  try { localStorage.setItem('remote_collapsed_folders', JSON.stringify(state.collapsedFolders)); } catch (e) {}
  renderProjectsList();
}

function _renderItem(itemId, depth, visited = new Set()) {
  if (visited.has(itemId)) return '';
  visited.add(itemId);
  const folder = state.folders.find(f => f.id === itemId);
  if (folder) {
    const collapsed = !!state.collapsedFolders[folder.id];
    const projectCount = _countProjectsInFolder(folder.id);
    const chevron = collapsed
      ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    let html = `<div class="folder-row ${collapsed ? 'collapsed' : ''}" data-folder-id="${escHtml(folder.id)}" style="padding-left:${12 + depth * 20}px">
      <span class="folder-chevron">${chevron}</span>
      <span class="folder-icon">${folder.icon || '📁'}</span>
      <span class="folder-name">${escHtml(folder.name)}</span>
      <span class="folder-count">${projectCount}</span>
    </div>`;
    if (!collapsed) {
      for (const childId of (folder.children || [])) {
        html += _renderItem(childId, depth + 1, visited);
      }
    }
    return html;
  }
  const project = state.projects.find(p => p.id === itemId);
  if (project) {
    // Validated, not merely escaped: this is interpolated into a style
    // attribute, where escaping alone still allows arbitrary CSS through.
    const color = /^#[0-9a-fA-F]{3,8}$/.test(project.color) ? project.color : '#d97706';
    const iconDisplay = project.icon ? escHtml(project.icon) : escHtml((project.name || project.id).charAt(0).toUpperCase());
    return `<div class="project-card" data-project-id="${escHtml(project.id)}" style="padding-left:${12 + depth * 20}px">
      <div class="project-icon-wrap" style="background:${color}18;color:${color}">
        ${iconDisplay}
      </div>
      <div class="project-info">
        <div class="project-name">${escHtml(project.name || project.id)}</div>
        <div class="project-path">${escHtml(shortenPath(project.path || ''))}</div>
      </div>
      <svg class="project-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>
    </div>`;
  }
  return '';
}

function renderProjectsList() {
  const list = $('projects-list');
  const empty = $('projects-empty');
  const countEl = $('projects-count');

  if (countEl) countEl.textContent = state.projects.length;

  if (!list) return;
  if (!state.projects.length) {
    list.innerHTML = '';
    if (empty) empty.classList.remove('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');

  // If we have rootOrder + folders, render hierarchically
  if (state.rootOrder.length > 0 && state.folders.length > 0) {
    list.innerHTML = state.rootOrder.map(id => _renderItem(id, 0)).join('');
  } else {
    // Fallback: flat list (old behavior)
    list.innerHTML = state.projects.map(p => _renderItem(p.id, 0)).join('');
  }

  // Event delegation — attach once, not per render
  if (!list._projectDelegated) {
    list._projectDelegated = true;
    list.addEventListener('click', (e) => {
      const card = e.target.closest('.project-card');
      if (card && card.dataset.projectId) { selectProject(card.dataset.projectId); return; }
      const row = e.target.closest('.folder-row');
      if (row && row.dataset.folderId) { navigator.vibrate?.(10); _toggleFolder(row.dataset.folderId); }
    });
  }
}

function selectProject(projectId) {
  enterProjectHub(projectId);
}

// ─── Chat View ────────────────────────────────────────────────────────────────

// Set up event delegation on chat-messages container once (never re-attached)
function _setupChatDelegation() {
  const container = $('chat-messages');
  if (!container) return;
  container.addEventListener('click', (e) => {
    // Resend a message that never left the device
    const retryBtn = e.target.closest('.btn-retry-send');
    if (retryBtn) { e.stopPropagation(); _retryFailedSend(retryBtn.dataset.retryId); return; }
    // Tool card expand
    const toolCard = e.target.closest('.tool-card.expandable');
    if (toolCard) { _toggleToolExpand(toolCard); return; }
    // Permission allow/deny
    const allowBtn = e.target.closest('.btn-allow');
    if (allowBtn) { e.stopPropagation(); const perm = allowBtn.closest('.perm-inline'); if (perm) _respondInlinePermission(perm, true); return; }
    const denyBtn = e.target.closest('.btn-deny');
    if (denyBtn) { e.stopPropagation(); const perm = denyBtn.closest('.perm-inline'); if (perm) _respondInlinePermission(perm, false); return; }
  });
}

function renderChatView() {
  renderSessionBar();
  _renderChatBody();
}

/**
 * Everything below the session picker. Split out so switching conversations
 * from the picker itself does not rebuild the picker underneath the user's
 * finger, while still refreshing the composer, the spinner and the scroll FAB —
 * all of which describe the conversation, not the screen.
 */
function _renderChatBody() {
  renderChatMessages();
  _syncChatUiToSession();
  updateSendBtn();
  _updateScrollFab();
}

function renderSessionBar() {
  const bar = $('session-bar');
  const select = $('session-select');
  const sessions = Object.values(state.sessions).filter(s =>
    !state.selectedProjectId || s.projectId === state.selectedProjectId
  );
  if (!sessions.length) { bar.classList.add('hidden'); select.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  select.innerHTML = sessions.map(s =>
    `<option value="${escHtml(s.sessionId)}" ${s.sessionId === state.selectedSessionId ? 'selected' : ''}>
      ${escHtml(s.tabName || 'Chat')}
    </option>`
  ).join('');
  select.onchange = () => { state.selectedSessionId = select.value; _renderChatBody(); };
}

function renderChatMessages() {
  const container = $('chat-messages');
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;

  if (session) session.streamEl = null;

  if (!session) {
    const project = state.projects.find(p => p.id === state.selectedProjectId);
    container.innerHTML = `
      <div class="no-session">
        <div class="no-session-icon">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2a7 7 0 0 1 7 7c0 2.38-1.19 4.47-3 5.74V17a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-2.26C6.19 13.47 5 11.38 5 9a7 7 0 0 1 7-7z"/>
            <line x1="9" y1="21" x2="15" y2="21"/>
          </svg>
        </div>
        <div class="no-session-title">${t('session.noChats')}</div>
        <div class="no-session-hint">${t('session.noChatsHint')}${project ? ' — ' + escHtml(project.name) : ''}</div>
      </div>`;
    return;
  }

  // Sample the anchor BEFORE the rebuild. Replacing innerHTML destroys every
  // child, which clamps scrollTop to 0, so a check made afterwards always
  // concludes the user had scrolled up and refuses to follow the stream — the
  // transcript jumped to the top on every event instead.
  const stick = _isNearBottom(container);

  let html = '';
  for (const m of session.messages) {
    html += _renderMessage(m);
  }
  container.innerHTML = html;

  // Re-create streaming element if still active
  if (session.streaming) {
    const el = document.createElement('div');
    el.className = 'chat-msg assistant streaming';
    el.textContent = session.streaming;
    container.appendChild(el);
    session.streamEl = el;
  }

  // Event delegation is set up once in _setupChatDelegation() — no per-render listeners needed

  if (stick) container.scrollTop = container.scrollHeight;
  _updateScrollFab();
}

// ── Render a single message to HTML ──

function _renderMessage(m) {
  if (m.role === 'user') {
    const imgHtml = m.imageUrl ? `<img class="chat-user-image" src="${m.imageUrl}" alt="Attached image">` : '';
    const mentionHtml = m.mentionLabels?.length
      ? `<div class="chat-user-mentions">${m.mentionLabels.map(l => `<span class="chat-user-mention">${escHtml(l)}</span>`).join('')}</div>`
      : '';
    const bubble = `<div class="chat-msg user${m.failed ? ' failed' : ''}"${m.failed ? ' style="opacity:0.55"' : ''}>${escHtml(m.content)}${mentionHtml}${imgHtml}</div>`;
    if (!m.failed) return bubble;
    // Dead spinners are worse than an error: say it was not sent, and offer the resend.
    return bubble + `<div class="chat-msg error-msg">${escHtml(t('chat.notSentOffline'))}
      <button class="btn-allow btn-retry-send" data-retry-id="${escHtml(m.retryId || '')}" style="margin-left:8px;padding:4px 12px;border:none;border-radius:6px;font-size:12px;cursor:pointer">${escHtml(t('misc.retry'))}</button>
    </div>`;
  }

  if (m.role === 'assistant') {
    const hasCode = m.content && m.content.includes('```');
    return `<div class="chat-msg assistant${hasCode ? ' has-code' : ''}">${renderMarkdown(m.content)}</div>`;
  }

  if (m.role === 'tool') {
    return _renderToolCard(m);
  }

  if (m.role === 'permission') {
    return _renderInlinePermission(m);
  }

  if (m.role === 'error') {
    return `<div class="chat-msg error-msg">${escHtml(m.content)}</div>`;
  }

  return '';
}

// ── Tool Card Rendering (compact, expandable) ──

function _renderToolCard(m) {
  const icon = getToolIcon(m.toolName);
  // Expansion is a property of the message, not of the DOM node: renderChatMessages
  // replaces the whole transcript on every event, so a card the user had just
  // opened used to snap shut under their finger.
  const expanded = !!m.expanded;
  const detail = m.toolInput ? getToolDisplayInfo(m.toolName, m.toolInput) : '';
  const truncDetail = _truncate(detail, 70);
  const hasDetail = !!m.toolInput;
  const statusIcon = m.status === 'running'
    ? '<div class="tool-spinner"></div>'
    : m.status === 'error'
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--success)" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';

  return `<div class="tool-card ${hasDetail ? 'expandable' : ''}${expanded ? ' expanded' : ''}" data-tool-id="${escHtml(m.toolId || '')}">
    <div class="tool-card-row">
      <span class="tool-icon">${icon}</span>
      <span class="tool-name">${escHtml(m.toolName || 'Tool')}</span>
      <span class="tool-detail">${escHtml(truncDetail)}</span>
      <span class="tool-status">${statusIcon}</span>
    </div>
    <div class="tool-expand-content">${expanded ? _formatToolExpandContent(m) : ''}</div>
  </div>`;
}

function _toggleToolExpand(card) {
  const contentEl = card.querySelector('.tool-expand-content');
  if (!contentEl) return;

  const session = state.sessions[state.selectedSessionId];
  if (!session) return;
  const toolMsg = _findToolMessage(session, card.dataset.toolId);
  if (!toolMsg) return;

  if (card.classList.contains('expanded')) {
    toolMsg.expanded = false;
    card.classList.remove('expanded');
    contentEl.innerHTML = '';
    return;
  }

  toolMsg.expanded = true;
  card.classList.add('expanded');
  contentEl.innerHTML = _formatToolExpandContent(toolMsg);
}

function _formatToolExpandContent(m) {
  const name = (m.toolName || '').toLowerCase();
  const ext = _extFromPath(m.toolInput?.file_path);
  let html = '';

  // Input display
  if (name === 'bash' && m.toolInput?.command) {
    html += `<div class="tool-expand-section">
      <pre class="tool-code">${syntaxHighlight(m.toolInput.command, 'bash')}</pre>
    </div>`;
  } else if ((name === 'write' || name === 'edit' || name === 'read') && m.toolInput?.file_path) {
    html += `<div class="tool-expand-path">${escHtml(m.toolInput.file_path)}</div>`;
  }

  if (name === 'edit' && m.toolInput?.old_string && m.toolInput?.new_string) {
    html += '<div class="tool-diff">';
    for (const line of m.toolInput.old_string.split('\n')) {
      html += `<div class="diff-line diff-del"><span class="diff-sign">-</span><span class="diff-text">${syntaxHighlight(line, ext)}</span></div>`;
    }
    for (const line of m.toolInput.new_string.split('\n')) {
      html += `<div class="diff-line diff-add"><span class="diff-sign">+</span><span class="diff-text">${syntaxHighlight(line, ext)}</span></div>`;
    }
    html += '</div>';
  }

  // Output display — highlight for read/write (file content), plain for bash output
  if (m.toolOutput) {
    const lines = m.toolOutput.split('\n');
    const maxLines = 20;
    const truncated = lines.length > maxLines;
    const display = truncated ? lines.slice(0, maxLines) : lines;
    const outputText = display.join('\n');
    const useHighlight = name === 'read' || name === 'write';
    html += `<div class="tool-expand-section">
      <pre class="tool-output">${useHighlight ? syntaxHighlight(outputText, ext) : escHtml(outputText)}${truncated ? `\n<span class="syn-cmt">… (${lines.length - maxLines} more)</span>` : ''}</pre>
    </div>`;
  } else if (name === 'bash' && m.status === 'complete') {
    html += `<div class="tool-expand-section"><pre class="tool-output tool-output-empty">${t('status.noOutput')}</pre></div>`;
  }

  return html || `<div class="tool-expand-section" style="color:var(--text-muted);font-size:12px">${t('misc.noDetails')}</div>`;
}

// ── Inline Permission Rendering ──

function _renderInlinePermission(m) {
  const perm = m.permData;
  if (!perm) return '';
  let desc = '';
  try {
    desc = Object.entries(perm.input || {}).map(([k, v]) =>
      `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`
    ).join('\n');
  } catch (e) {}

  const resolved = !state.pendingPermissions.has(perm.requestId);

  return `<div class="perm-inline ${resolved ? 'resolved' : ''}" data-request-id="${escHtml(perm.requestId || '')}">
    <div class="perm-inline-header">
      <span class="perm-inline-icon">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
      </span>
      <span class="perm-inline-tool">${escHtml(perm.toolName || 'Tool')}</span>
    </div>
    ${desc ? `<pre class="perm-inline-desc">${escHtml(_truncate(desc, 200))}</pre>` : ''}
    ${resolved
      ? `<div class="perm-inline-resolved">${escHtml(t(m.settled === 'timeout' ? 'perm.expired' : 'perm.resolved'))}</div>`
      : `<div class="perm-inline-actions">
          <button class="btn-action btn-allow"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> ${t('misc.allow')}</button>
          <button class="btn-action btn-deny"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg> ${t('misc.deny')}</button>
        </div>`
    }
  </div>`;
}

function _respondInlinePermission(el, allow) {
  const requestId = el.dataset.requestId;
  if (!requestId || !state.pendingPermissions.has(requestId)) return;
  navigator.vibrate?.(10);
  const sent = wsSend('chat:permission-response', {
    requestId,
    result: { behavior: allow ? 'allow' : 'deny' },
  });
  if (!sent) {
    // Never queued for later: by the time the socket is back the prompt may have
    // timed out or been answered on the desktop, and a replayed "allow" would
    // land on whatever Claude is asking for now. Keep it pending and let the
    // user decide again once reconnected.
    let err = el.querySelector('.perm-send-error');
    if (!err) {
      err = document.createElement('div');
      err.className = 'perm-send-error';
      err.style.cssText = 'color:var(--danger);font-size:12px;margin-top:6px';
      el.appendChild(err);
    }
    err.textContent = t('chat.notSentReconnecting');
    _flashSendFailure();
    return;
  }
  state.pendingPermissions.delete(requestId);
  el.classList.add('resolved');
  const actionsEl = el.querySelector('.perm-inline-actions');
  if (actionsEl) actionsEl.innerHTML = `<div class="perm-inline-resolved">${escHtml(allow ? t('perm.allowed') : t('perm.denied'))}</div>`;
}

// ─── Chat Input ───────────────────────────────────────────────────────────────

function setupChatInput() {
  const input = $('chat-input');
  const sendBtn = $('send-btn');
  const interruptBtn = $('interrupt-btn');
  if (!input) return;

  input.addEventListener('input', () => {
    updateSendBtn();
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
    _updateAutocomplete();
  });
  input.addEventListener('keydown', (e) => {
    // Autocomplete navigation
    if (_handleAutocompleteKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  sendBtn.addEventListener('click', sendMessage);
  interruptBtn.addEventListener('click', interruptSession);

  // Scroll FAB
  const chatMsgs = $('chat-messages');
  if (chatMsgs) {
    // Passive: this never calls preventDefault, and saying so lets the browser
    // scroll without waiting on it.
    chatMsgs.addEventListener('scroll', _updateScrollFab, { passive: true });
  }
}

// ─── Autocomplete System (Slash Commands + Mentions) ─────────────────────────

const _MENTION_ICONS = {
  file: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  git: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>',
  terminal: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  errors: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
  todos: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
};

function _getMentionTypes() {
  return [
    { type: 'file', label: '@file', desc: t('mention.file'), icon: _MENTION_ICONS.file, hasPicker: true },
    { type: 'git', label: '@git', desc: t('mention.git'), icon: _MENTION_ICONS.git },
    { type: 'terminal', label: '@terminal', desc: t('mention.terminal'), icon: _MENTION_ICONS.terminal },
    { type: 'errors', label: '@errors', desc: t('mention.errors'), icon: _MENTION_ICONS.errors },
    { type: 'todos', label: '@todos', desc: t('mention.todos'), icon: _MENTION_ICONS.todos },
  ];
}

function _getSlashDefaults() {
  return [
    { cmd: '/compact', desc: t('slash.compact') },
    { cmd: '/clear', desc: t('slash.clear') },
    { cmd: '/help', desc: t('slash.help') },
  ];
}

let _acMode = null; // 'slash' | 'mention-types' | 'mention-file' | null
let _acIndex = 0;
let _acItems = [];
let _pendingMentions = []; // [{type, label, icon, data?}]

function _updateAutocomplete() {
  const input = $('chat-input');
  if (!input) return;
  const text = input.value;
  const cursor = input.selectionStart;
  const before = text.substring(0, cursor);

  // Slash commands: / at start, no space yet
  if (text.startsWith('/') && !text.includes(' ') && !text.includes('\n')) {
    _showSlashDropdown(text.slice(1).toLowerCase());
    return;
  }

  // File picker mode: @file followed by space + query
  if (_acMode === 'mention-file') {
    const match = before.match(/@file\s+(.*)$/i);
    if (match) {
      _showFilePicker(match[1]);
      return;
    }
    // Lost the @file prefix — exit picker
    _hideAutocomplete();
    return;
  }

  // Mention types: @ at word boundary
  const atMatch = before.match(/@(\w*)$/);
  if (atMatch) {
    _showMentionTypes(atMatch[1].toLowerCase());
    return;
  }

  _hideAutocomplete();
}

function _showSlashDropdown(query) {
  const all = state.slashCommands.length > 0
    ? state.slashCommands.map(c => {
        const cmd = c.startsWith('/') ? c : '/' + c;
        const def = _getSlashDefaults().find(d => d.cmd === cmd);
        return { cmd, desc: def?.desc || '' };
      })
    : _getSlashDefaults();

  const filtered = all.filter(c => c.cmd.slice(1).includes(query));
  if (!filtered.length) { _hideAutocomplete(); return; }

  _acMode = 'slash';
  _acItems = filtered;
  _acIndex = Math.min(_acIndex, filtered.length - 1);

  const dd = $('autocomplete-dropdown');
  dd.innerHTML = filtered.map((c, i) => `
    <div class="ac-item${i === _acIndex ? ' active' : ''}" data-idx="${i}">
      <span class="ac-cmd">${escHtml(c.cmd)}</span>
      ${c.desc ? `<span class="ac-desc">${escHtml(c.desc)}</span>` : ''}
    </div>
  `).join('');
  dd.classList.remove('hidden');
  _bindAcClicks();
}

function _showMentionTypes(query) {
  const filtered = _getMentionTypes().filter(m => m.type.includes(query));
  if (!filtered.length) { _hideAutocomplete(); return; }

  _acMode = 'mention-types';
  _acItems = filtered;
  _acIndex = Math.min(_acIndex, filtered.length - 1);

  const dd = $('autocomplete-dropdown');
  dd.innerHTML = filtered.map((m, i) => `
    <div class="ac-item${i === _acIndex ? ' active' : ''}" data-idx="${i}">
      <span class="ac-icon">${m.icon}</span>
      <span class="ac-cmd">${escHtml(m.label)}</span>
      <span class="ac-desc">${escHtml(m.desc)}</span>
    </div>
  `).join('');
  dd.classList.remove('hidden');
  _bindAcClicks();
}

function _showFilePicker(query) {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? state.fileList.filter(f => f.path.toLowerCase().includes(q))
    : state.fileList;
  const shown = filtered.slice(0, 30);

  _acMode = 'mention-file';
  _acItems = shown;
  _acIndex = Math.min(_acIndex, Math.max(shown.length - 1, 0));

  const dd = $('autocomplete-dropdown');
  if (!shown.length) {
    dd.innerHTML = `<div class="ac-item ac-empty">${t('chat.noFiles')}</div>`;
    dd.classList.remove('hidden');
    return;
  }
  dd.innerHTML = shown.map((f, i) => `
    <div class="ac-item${i === _acIndex ? ' active' : ''}" data-idx="${i}">
      <span class="ac-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>
      <span class="ac-file-path">${escHtml(f.path)}</span>
    </div>
  `).join('');
  dd.classList.remove('hidden');
  _bindAcClicks();
}

let _acDelegationSet = false;
function _bindAcClicks() {
  if (_acDelegationSet) return;
  _acDelegationSet = true;
  const dd = $('autocomplete-dropdown');
  dd.addEventListener('mousedown', (e) => {
    const item = e.target.closest('.ac-item:not(.ac-empty)');
    if (!item) return;
    e.preventDefault();
    _acIndex = parseInt(item.dataset.idx) || 0;
    _selectAcItem();
  });
}

function _selectAcItem() {
  if (_acMode === 'slash') {
    const item = _acItems[_acIndex];
    if (!item) return;
    const input = $('chat-input');
    input.value = item.cmd;
    input.focus();
    _hideAutocomplete();
  } else if (_acMode === 'mention-types') {
    const item = _acItems[_acIndex];
    if (!item) return;
    if (item.hasPicker) {
      // Switch to file picker mode
      const input = $('chat-input');
      const cursor = input.selectionStart;
      const before = input.value.substring(0, cursor);
      const after = input.value.substring(cursor);
      const cleaned = before.replace(/@\w*$/, '@file ');
      input.value = cleaned + after;
      input.selectionStart = input.selectionEnd = cleaned.length;
      _acMode = 'mention-file';
      _acIndex = 0;
      // Request file list from server if not cached
      if (!state.fileList.length) _requestFileList();
      _showFilePicker('');
      input.focus();
    } else {
      // Direct mention — add chip
      _removeAtTrigger();
      _addMentionChip(item.type, item.label, item.icon);
      _hideAutocomplete();
      $('chat-input')?.focus();
    }
  } else if (_acMode === 'mention-file') {
    const item = _acItems[_acIndex];
    if (!item) return;
    _removeAtTrigger();
    _addMentionChip('file', `@${item.path}`, _getMentionTypes()[0].icon, { path: item.path, fullPath: item.fullPath });
    _hideAutocomplete();
    $('chat-input')?.focus();
  }
}

function _hideAutocomplete() {
  const dd = $('autocomplete-dropdown');
  if (dd) { dd.classList.add('hidden'); dd.innerHTML = ''; }
  _acMode = null;
  _acIndex = 0;
  _acItems = [];
}

function _handleAutocompleteKey(e) {
  if (!_acMode) return false;
  const dd = $('autocomplete-dropdown');
  if (dd?.classList.contains('hidden')) return false;

  const items = dd.querySelectorAll('.ac-item:not(.ac-empty)');
  if (!items.length) {
    if (e.key === 'Escape') { e.preventDefault(); _hideAutocomplete(); return true; }
    return false;
  }

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    _acIndex = Math.min(_acIndex + 1, items.length - 1);
    _highlightAcItem(items);
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    _acIndex = Math.max(_acIndex - 1, 0);
    _highlightAcItem(items);
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    _selectAcItem();
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    _hideAutocomplete();
    return true;
  }
  return false;
}

function _highlightAcItem(items) {
  items.forEach((el, i) => el.classList.toggle('active', i === _acIndex));
  items[_acIndex]?.scrollIntoView({ block: 'nearest' });
}

function _removeAtTrigger() {
  const input = $('chat-input');
  if (!input) return;
  const cursor = input.selectionStart;
  const before = input.value.substring(0, cursor);
  const after = input.value.substring(cursor);
  // Remove @word or @file ... from before cursor
  const cleaned = before.replace(/@\w*(\s+\S*)?$/, '');
  input.value = cleaned + after;
  input.selectionStart = input.selectionEnd = cleaned.length;
}

// ─── Mention Chips ─────────────────────────────────────────────────────────────

function _addMentionChip(type, label, icon, data) {
  _pendingMentions.push({ type, label, icon, data: data || null });
  _renderMentionChips();
}

function _removeMentionChip(idx) {
  _pendingMentions.splice(idx, 1);
  _renderMentionChips();
}

function _renderMentionChips() {
  const container = $('mention-chips');
  if (!container) return;
  if (!_pendingMentions.length) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }
  container.classList.remove('hidden');
  container.innerHTML = _pendingMentions.map((chip, i) => `
    <span class="mention-chip">
      <span class="mention-chip-icon">${chip.icon}</span>
      <span class="mention-chip-label">${escHtml(chip.label)}</span>
      <button class="mention-chip-remove" data-idx="${i}">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </span>
  `).join('');
  // Delegation is set up once in _setupMentionChipsDelegation()
}

function _setupMentionChipsDelegation() {
  const container = $('mention-chips');
  if (!container) return;
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.mention-chip-remove');
    if (!btn) return;
    e.stopPropagation();
    _removeMentionChip(parseInt(btn.dataset.idx));
  });
}

function _requestFileList() {
  wsSend('mention:file-list', { projectId: state.selectedProjectId });
}

function onFileList(data) {
  state.fileList = data.files || [];
  // Refresh the picker if we're in file picker mode
  if (_acMode === 'mention-file') {
    const input = $('chat-input');
    const cursor = input?.selectionStart || 0;
    const before = (input?.value || '').substring(0, cursor);
    const match = before.match(/@file\s+(.*)$/i);
    _showFilePicker(match ? match[1] : '');
  }
}

function updateSendBtn() {
  const input = $('chat-input');
  const sendBtn = $('send-btn');
  const hasContent = !!(input?.value.trim() || _pendingImage || _pendingMentions.length);
  const hasTarget = !!(state.selectedSessionId || state.selectedProjectId);
  if (sendBtn) sendBtn.disabled = !hasContent || !hasTarget;
}

// ─── Image Attachment ─────────────────────────────────────────────────────────

let _pendingImage = null; // { base64, mediaType, dataUrl }

function openCamera() {
  $('plus-menu')?.classList.add('hidden');
  $('camera-input')?.click();
}

function openGallery() {
  $('plus-menu')?.classList.add('hidden');
  $('gallery-input')?.click();
}

function _setupImageInputs() {
  $('camera-input')?.addEventListener('change', _handleImagePick);
  $('gallery-input')?.addEventListener('change', _handleImagePick);
}

function _handleImagePick(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  e.target.value = ''; // reset so same file can be picked again

  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = reader.result;
    const match = dataUrl.match(/^data:(image\/\w+);base64,(.+)$/);
    if (!match) return;
    _pendingImage = {
      mediaType: match[1],
      base64: match[2],
      dataUrl,
    };
    _showImagePreview(dataUrl);
    updateSendBtn();
  };
  reader.readAsDataURL(file);
}

function _showImagePreview(dataUrl) {
  const bar = $('image-preview-bar');
  const img = $('image-preview-img');
  if (bar && img) {
    img.src = dataUrl;
    bar.classList.remove('hidden');
  }
}

function removeImage() {
  _pendingImage = null;
  const bar = $('image-preview-bar');
  if (bar) bar.classList.add('hidden');
  updateSendBtn();
}

// ─── Send Message ─────────────────────────────────────────────────────────────

function sendMessage() {
  const input = $('chat-input');
  const text = input.value.trim();
  const image = _pendingImage;
  const mentions = _pendingMentions.length ? [..._pendingMentions] : [];
  if (!text && !image && !mentions.length) return;

  navigator.vibrate?.(10);
  _hideAutocomplete();
  // Build images array for WS
  const images = image ? [{ base64: image.base64, mediaType: image.mediaType }] : [];
  // Build mentions array for WS (type + data)
  const mentionsPayload = mentions.map(m => ({ type: m.type, data: m.data || null }));

  if (!state.selectedSessionId) {
    const project = state.projects.find(p => p.id === state.selectedProjectId);
    if (!project) return;
    state._pendingUserMessage = text || (image ? t('chat.imageAttached') : mentions.map(m => m.label).join(' '));
    // Send BEFORE touching the composer: there is no transcript yet to hang a
    // failed bubble on, so the cheapest correct rollback is having cleared nothing.
    const started = wsSend('chat:start', {
      cwd: project.path,
      prompt: text || '',
      images,
      mentions: mentionsPayload,
      model: state.defaultModel,
      effort: state.defaultEffort,
    });
    if (!started) {
      state._pendingUserMessage = null;
      _flashSendFailure();
      return;
    }
    state._followNextSession = true;
    input.value = '';
    input.style.height = 'auto';
    _clearImageAfterSend();
    _clearMentionsAfterSend();
    setInputState(null, 'sending');
    updateSendBtn();
    return;
  }

  const sessionId = state.selectedSessionId;
  const sendData = { sessionId, text: text || '', images, mentions: mentionsPayload };
  const sent = wsSend('chat:send', sendData);
  const session = state.sessions[sessionId];

  // No transcript to report into — leave the composer untouched so nothing is lost.
  if (!sent && !session) { _flashSendFailure(); return; }

  if (session) {
    session.messages.push({
      role: 'user',
      content: text || t('chat.imageAttached'),
      imageUrl: image?.dataUrl || null,
      mentionLabels: mentions.map(m => m.label),
      failed: !sent,
      retryId: sent ? null : _registerFailedSend('chat:send', sendData),
    });
    renderChatMessages();
  }
  input.value = '';
  input.style.height = 'auto';
  _clearImageAfterSend();
  _clearMentionsAfterSend();
  // Only claim a turn is running when one actually is — the spinner-that-never-
  // resolves is exactly the bug this guards.
  setInputState(sessionId, sent ? 'sending' : 'idle');
  if (!sent) _flashSendFailure();
  updateSendBtn();
}

// ── Failed sends (retry affordance) ──
// Payloads for messages the user asked to send while the socket was down. Held
// here rather than auto-replayed on reconnect so the resend stays a deliberate act.

const _failedSends = new Map(); // Map<retryId, { type, data }>
let _failedSendSeq = 0;

function _registerFailedSend(type, data) {
  const retryId = 'r' + (++_failedSendSeq);
  _failedSends.set(retryId, { type, data });
  return retryId;
}

function _retryFailedSend(retryId) {
  const pending = _failedSends.get(retryId);
  if (!pending) return;
  if (!wsSend(pending.type, pending.data)) { _flashSendFailure(); return; }
  _failedSends.delete(retryId);
  const session = state.sessions[pending.data.sessionId];
  const msg = session?.messages.find(m => m.retryId === retryId);
  if (msg) { msg.failed = false; msg.retryId = null; }
  renderChatMessages();
  setInputState(pending.data.sessionId || null, 'sending');
}

function _clearMentionsAfterSend() {
  _pendingMentions = [];
  _renderMentionChips();
}

function _clearImageAfterSend() {
  _pendingImage = null;
  const bar = $('image-preview-bar');
  if (bar) bar.classList.add('hidden');
}

function interruptSession() {
  if (!state.selectedSessionId) return;
  // Only flip back to idle if the interrupt actually reached the desktop —
  // otherwise the turn is still running and the UI would be lying.
  if (wsSend('chat:interrupt', { sessionId: state.selectedSessionId })) {
    setInputState(state.selectedSessionId, 'idle');
  } else {
    _flashSendFailure();
  }
}

/**
 * Record whether `sessionId`'s turn is running, and reflect it in the composer
 * when that conversation is the one on screen.
 *
 * The composer is a single pair of buttons shared by every conversation, so an
 * unscoped call let any background session drive it: a finished session flipped
 * the visible one back to "send" mid-turn, and a starting one showed an
 * interrupt button that would have interrupted somebody else — interruptSession()
 * always targets state.selectedSessionId.
 *
 * @param {string|null} sessionId - null for a chat:start with no session yet.
 */
function setInputState(sessionId, s) {
  const session = sessionId ? state.sessions[sessionId] : null;
  if (session) session.running = (s === 'sending');
  if (sessionId && sessionId !== state.selectedSessionId) return;
  _applyInputState(s);
}

function _applyInputState(s) {
  const sendBtn = $('send-btn');
  const interruptBtn = $('interrupt-btn');
  if (!sendBtn || !interruptBtn) return;
  if (s === 'sending') {
    sendBtn.classList.add('hidden');
    interruptBtn.classList.remove('hidden');
  } else {
    interruptBtn.classList.add('hidden');
    sendBtn.classList.remove('hidden');
    updateSendBtn();
  }
}

/**
 * Rebuild the chat's shared chrome from the selected conversation.
 *
 * The thinking indicator and the composer are single DOM elements, but their
 * meaning is per conversation. Nothing recomputed them on a switch, so they
 * simply kept whatever the previously-selected session had left behind — and
 * since _setThinking() ignores events for unselected sessions, a spinner
 * inherited that way could never be turned off again.
 */
function _syncChatUiToSession() {
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;
  _updatePlusMenuSelection();
  const el = $('thinking-indicator');
  if (el) el.classList.toggle('hidden', !session?.thinking);
  _applyInputState(session?.running ? 'sending' : 'idle');
}

// ─── Plus Menu (Model & Thinking Switcher) ────────────────────────────────────

function setupPlusMenu() {
  const btn = $('plus-menu-btn');
  const menu = $('plus-menu');
  if (!btn || !menu) return;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = !menu.classList.contains('hidden');
    if (isOpen) {
      _closePlusMenu();
    } else {
      _openPlusMenu();
    }
  });

  // Close on outside click
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target) && e.target !== btn) {
      _closePlusMenu();
    }
  });

  // Model options — delegated, because the rows are rebuilt whenever the
  // desktop pushes a new catalog; per-button listeners would not survive it.
  $('model-options')?.addEventListener('click', (e) => {
    const opt = e.target.closest('.plus-option');
    if (!opt) return;
    e.stopPropagation();
    const modelId = opt.dataset.model;
    if (modelId) _selectModel(modelId);
  });
  _renderModelOptions();

  // Effort options
  $('effort-options')?.querySelectorAll('.plus-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const effort = opt.dataset.effort;
      if (effort) _selectEffort(effort);
    });
  });

  // Initialize selection state
  _updatePlusMenuSelection();
}

function _openPlusMenu() {
  $('plus-menu-btn')?.setAttribute('aria-expanded', 'true');
  const menu = $('plus-menu');
  const btn = $('plus-menu-btn');
  if (!menu) return;
  menu.classList.remove('hidden');
  btn?.classList.add('open');
  _updatePlusMenuSelection();
}

function _closePlusMenu() {
  $('plus-menu-btn')?.setAttribute('aria-expanded', 'false');
  const menu = $('plus-menu');
  const btn = $('plus-menu-btn');
  if (!menu) return;
  menu.classList.add('hidden');
  btn?.classList.remove('open');
}

function onModelCatalog(data) {
  if (!data || !Array.isArray(data.primary) || data.primary.length === 0) return;
  state.modelCatalog = {
    primary: data.primary,
    legacy: Array.isArray(data.legacy) ? data.legacy : [],
  };
  _renderModelOptions();
}

/**
 * Rebuild the model list from the catalog.
 *
 * Both tiers go in one flat list separated by a label rather than a nested
 * submenu: this menu is driven by touch, where a hover-opened side panel is
 * awkward and easy to dismiss by accident.
 */
function _renderModelOptions() {
  const container = $('model-options');
  if (!container) return;

  const check = '<span class="plus-option-check hidden">'
    + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2.5">'
    + '<polyline points="20 6 9 17 4 12"/></svg></span>';
  const row = (m) => `<button class="plus-option" data-model="${escHtml(m.value)}">`
    + `<span class="plus-option-name">${escHtml(m.displayName)}</span>${check}</button>`;

  const { primary, legacy } = state.modelCatalog;
  container.innerHTML = primary.map(row).join('')
    + (legacy.length
      ? `<div class="plus-menu-sublabel">${escHtml(t('misc.moreModels'))}</div>${legacy.map(row).join('')}`
      : '');

  _updatePlusMenuSelection();
}

/**
 * Model and effort belong to the conversation, not to the app — that is the
 * desktop's rule and the PWA drives the same sessions. Holding one global pair
 * meant the menu could claim Opus for a conversation still running Sonnet,
 * simply because Opus was the last thing picked in a different tab.
 *
 * The session's own value wins where this device has set one; otherwise the
 * default a new conversation would start from.
 */
function _currentModel() {
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;
  return session?.model || state.defaultModel;
}

function _currentEffort() {
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;
  return session?.effort || state.defaultEffort;
}

function _updatePlusMenuSelection() {
  const model = _currentModel();
  const effort = _currentEffort();
  $('model-options')?.querySelectorAll('.plus-option').forEach(opt => {
    opt.classList.toggle('selected', opt.dataset.model === model);
  });
  $('effort-options')?.querySelectorAll('.plus-option').forEach(opt => {
    opt.classList.toggle('selected', opt.dataset.effort === effort);
  });
}

function _selectModel(modelId) {
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;
  if (!session) {
    // No conversation open: this is the model the next one will start with.
    state.defaultModel = modelId;
    _updatePlusMenuSelection();
    _closePlusMenu();
    return;
  }
  // The running session still uses the old model until the desktop takes the
  // change — don't show it as switched on a send that never left the device.
  if (!wsSend('settings:update', { sessionId: session.sessionId, model: modelId })) {
    _flashSendFailure();
    return; // leave the menu open on the unchanged selection
  }
  session.model = modelId;
  _updatePlusMenuSelection();
  _closePlusMenu();
}

function _selectEffort(effort) {
  const session = state.selectedSessionId ? state.sessions[state.selectedSessionId] : null;
  if (!session) {
    state.defaultEffort = effort;
    _updatePlusMenuSelection();
    _closePlusMenu();
    return;
  }
  if (!wsSend('settings:update', { sessionId: session.sessionId, effort })) {
    _flashSendFailure();
    return;
  }
  session.effort = effort;
  _updatePlusMenuSelection();
  _closePlusMenu();
}

// Use escHtml() below for all HTML escaping (includes &quot;)

// ─── Scroll FAB ───────────────────────────────────────────────────────────────

function _updateScrollFab() {
  const container = $('chat-messages');
  const fab = $('scroll-fab');
  if (!container || !fab) return;
  const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  fab.classList.toggle('hidden', distFromBottom < 120);
}

function _scrollToBottomSmooth() {
  const container = $('chat-messages');
  if (container) container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
}

// ─── Git View ─────────────────────────────────────────────────────────────────

let _gitData = null;
let _gitBusy = null; // 'pull' | 'push' | null
let _gitTimeout = null;
// The desktop answers every git:pull / git:push, but only if it is still there
// to answer. Without a deadline a reply lost to a dropped socket left both
// buttons disabled for the rest of the session.
const GIT_REPLY_TIMEOUT_MS = 30_000;

function _armGitTimeout(action) {
  clearTimeout(_gitTimeout);
  _gitTimeout = setTimeout(() => onGitResult(action, { success: false }), GIT_REPLY_TIMEOUT_MS);
}

// _gitBusy is only ever cleared by onGitResult, so a dropped send used to leave
// both buttons disabled for the rest of the session. Clear it ourselves instead.
function gitPull() {
  if (_gitBusy) return;
  const project = state.projects.find(p => p.id === state.selectedProjectId);
  if (!project?.path) return;
  _gitBusy = 'pull';
  _updateGitBtns();
  if (!wsSend('git:pull', { cwd: project.path })) {
    onGitResult('pull', { success: false });
    _flashSendFailure();
    return;
  }
  _armGitTimeout('pull');
}

function gitPush() {
  if (_gitBusy) return;
  const project = state.projects.find(p => p.id === state.selectedProjectId);
  if (!project?.path) return;
  _gitBusy = 'push';
  _updateGitBtns();
  if (!wsSend('git:push', { cwd: project.path })) {
    onGitResult('push', { success: false });
    _flashSendFailure();
    return;
  }
  _armGitTimeout('push');
}

function onGitResult(action, data) {
  clearTimeout(_gitTimeout);
  _gitTimeout = null;
  _gitBusy = null;
  _updateGitBtns();
  const btn = $(action === 'pull' ? 'btn-git-pull' : 'btn-git-push');
  if (btn) {
    btn.classList.add(data.success ? 'flash-ok' : 'flash-err');
    setTimeout(() => btn.classList.remove('flash-ok', 'flash-err'), 800);
  }
}

function _updateGitBtns() {
  const pullBtn = $('btn-git-pull');
  const pushBtn = $('btn-git-push');
  if (pullBtn) pullBtn.classList.toggle('busy', _gitBusy === 'pull');
  if (pushBtn) pushBtn.classList.toggle('busy', _gitBusy === 'push');
}

function renderGitView() {
  const container = $('git-content');
  if (!container) return;

  // Request fresh git status
  const project = state.projects.find(p => p.id === state.selectedProjectId);
  if (project?.path) {
    wsSend('git:status', { cwd: project.path });
  }

  if (!_gitData || !_gitData.isGitRepo) {
    container.innerHTML = `
      <div class="git-loading">
        <div class="tool-spinner"></div>
        <span style="margin-left:10px;color:var(--text-muted)">${t('git.loading')}</span>
      </div>`;
    return;
  }

  _renderGitData(container, _gitData);
}

function onGitStatus(data) {
  _gitData = data;
  _updateGitBadges(data);
  if (state.currentView === 'git') {
    const container = $('git-content');
    if (container) _renderGitData(container, data);
  }
}

function _updateGitBadges(git) {
  const ahead = git?.aheadBehind?.ahead || 0;
  const behind = git?.aheadBehind?.behind || 0;
  const badgeAhead = $('badge-ahead');
  const badgeBehind = $('badge-behind');
  if (badgeAhead) {
    badgeAhead.textContent = `↑${ahead}`;
    badgeAhead.classList.toggle('hidden', ahead === 0);
  }
  if (badgeBehind) {
    badgeBehind.textContent = `↓${behind}`;
    badgeBehind.classList.toggle('hidden', behind === 0);
  }
}

function _renderGitData(container, git) {
  if (!git.isGitRepo) {
    container.innerHTML = `<div class="git-empty">${t('git.notRepo')}</div>`;
    return;
  }

  const branch = escHtml(git.branch || 'unknown');
  const ahead = git.aheadBehind?.ahead || 0;
  const behind = git.aheadBehind?.behind || 0;
  const files = git.files || { staged: [], unstaged: [], untracked: [] };
  const totalChanges = files.staged.length + files.unstaged.length + files.untracked.length;
  const lastCommit = git.commit;

  let html = '';

  // Branch card
  html += `
    <div class="git-card git-branch-card">
      <div class="git-card-icon">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>
      </div>
      <div class="git-card-body">
        <div class="git-branch-name">${branch}</div>
        <div class="git-branch-meta">
          ${ahead > 0 ? `<span class="git-ahead">↑${ahead}</span>` : ''}
          ${behind > 0 ? `<span class="git-behind">↓${behind}</span>` : ''}
          ${ahead === 0 && behind === 0 ? `<span class="git-synced">${t('git.upToDate')}</span>` : ''}
        </div>
      </div>
    </div>`;

  // Last commit
  if (lastCommit) {
    html += `
      <div class="git-card">
        <div class="git-card-icon">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2"><circle cx="12" cy="12" r="4"/><line x1="1.05" y1="12" x2="7" y2="12"/><line x1="17.01" y1="12" x2="22.96" y2="12"/></svg>
        </div>
        <div class="git-card-body">
          <div class="git-commit-msg">${escHtml(lastCommit.message || '')}</div>
          <div class="git-commit-meta"><span class="git-commit-hash">${escHtml(lastCommit.hash || '')}</span> · ${escHtml(lastCommit.date || '')}</div>
        </div>
      </div>`;
  }

  // Changes section
  if (totalChanges > 0) {
    html += `<div class="git-section-title">${t('git.changes')} <span class="git-changes-count">${totalChanges}</span></div>`;

    const renderFile = (f, type) => {
      const statusClass = type === 'staged' ? 'staged' : type === 'untracked' ? 'untracked' : 'modified';
      const statusLabel = type === 'staged' ? 'S' : type === 'untracked' ? '?' : 'M';
      return `<div class="git-file ${statusClass}"><span class="git-file-status">${statusLabel}</span><span class="git-file-name">${escHtml(f.file || f)}</span></div>`;
    };

    if (files.staged.length) {
      files.staged.forEach(f => { html += renderFile(f, 'staged'); });
    }
    if (files.unstaged.length) {
      files.unstaged.forEach(f => { html += renderFile(f, 'modified'); });
    }
    if (files.untracked.length) {
      files.untracked.forEach(f => { html += renderFile(f, 'untracked'); });
    }
  } else {
    html += `<div class="git-clean">${t('git.clean')} ✓</div>`;
  }

  // Recent commits
  if (git.recentCommits?.length) {
    html += `<div class="git-section-title">${t('git.recentCommits')}</div>`;
    for (const c of git.recentCommits.slice(0, 5)) {
      html += `
        <div class="git-commit-row">
          <span class="git-commit-hash">${escHtml((c.hash || '').slice(0, 7))}</span>
          <span class="git-commit-text">${escHtml(c.message || '')}</span>
        </div>`;
    }
  }

  container.innerHTML = html;
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

function formatDuration(ms) {
  if (!ms) return '0m';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function renderDashboard() {
  const timeEl = $('dash-time');
  if (timeEl) timeEl.textContent = formatDuration(state.todayMs);

  const projectEl = $('dash-project');
  if (projectEl) {
    const activeProject = state.projects.find(p => p.id === state.selectedProjectId);
    projectEl.textContent = activeProject?.name || '—';
  }

  const sessionsEl = $('dash-sessions');
  if (sessionsEl) sessionsEl.textContent = Object.keys(state.sessions).length;

  const list = $('projects-status-list');
  if (!list) return;
  const projects = state.projects.slice(0, 8);
  if (!projects.length) {
    list.innerHTML = `<div class="dash-empty-hint">${t('project.noProjectsDash')}</div>`;
    return;
  }
  list.innerHTML = projects.map((p, i) => {
    const color = escHtml(p.color || '#d97706');
    const icon = p.icon ? escHtml(p.icon) : escHtml((p.name || p.id).charAt(0).toUpperCase());
    return `
    <div class="project-status-item" style="animation-delay:${i * 0.03}s">
      <div class="project-status-icon" style="background:${color}18;color:${color}">${icon}</div>
      <span class="project-status-name">${escHtml(p.name || p.id)}</span>
    </div>`;
  }).join('');
}

// ─── Accent Color ─────────────────────────────────────────────────────────────

function _applyAccentColor(hex) {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  const r = document.documentElement;
  r.style.setProperty('--accent', hex);
  // Compute hover (lighten ~15%)
  const [rr, gg, bb] = [1, 3, 5].map(i => Math.min(255, parseInt(hex.slice(i, i + 2), 16) + 30));
  r.style.setProperty('--accent-hover', `#${[rr, gg, bb].map(c => c.toString(16).padStart(2, '0')).join('')}`);
  // Compute dim (12% opacity)
  const [dr, dg, db] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  r.style.setProperty('--accent-dim', `rgba(${dr},${dg},${db},0.12)`);
}

// ─── UI Helpers ───────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

// ─── Syntax Highlighting ──────────────────────────────────────────────────────

const SYN_LANG_MAP = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  json: 'json',
  html: 'html', htm: 'html', xml: 'html',
  css: 'css', scss: 'css', less: 'css',
  lua: 'lua',
  py: 'python', python: 'python',
  md: 'markdown',
  yaml: 'yaml', yml: 'yaml',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash',
  sql: 'sql',
  rs: 'rust', rust: 'rust',
  go: 'go',
  java: 'java', cs: 'java', cpp: 'java', c: 'java', php: 'java',
  rb: 'ruby', ruby: 'ruby',
  javascript: 'javascript', typescript: 'typescript',
};

const SYN_COMMENT = {
  lua: /(--[^\n]*)/g, sql: /(--[^\n]*)/g,
  python: /(#[^\n]*)/g, ruby: /(#[^\n]*)/g, bash: /(#[^\n]*)/g, yaml: /(#[^\n]*)/g,
  html: /(&lt;!--[\s\S]*?--&gt;)/g,
};

const SYN_KEYWORDS = {
  javascript: /\b(const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|this|class|extends|import|export|default|from|async|await|try|catch|finally|throw|typeof|instanceof|in|of|null|undefined|true|false|yield|delete|void|super|static|get|set)\b/g,
  typescript: /\b(const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|this|class|extends|import|export|default|from|async|await|try|catch|finally|throw|typeof|instanceof|in|of|null|undefined|true|false|yield|delete|void|super|static|get|set|type|interface|enum|namespace|declare|abstract|implements|readonly|as|is|keyof|infer|never|unknown|any)\b/g,
  python: /\b(def|class|return|if|elif|else|for|while|break|continue|import|from|as|try|except|finally|raise|with|yield|lambda|pass|del|global|nonlocal|assert|True|False|None|and|or|not|in|is|async|await|self)\b/g,
  lua: /\b(local|function|return|if|then|else|elseif|end|for|while|do|repeat|until|break|in|and|or|not|nil|true|false|goto|self)\b/g,
  html: /\b(DOCTYPE|html|head|body|div|span|script|style|link|meta|title|class|id|src|href|rel|type)\b/g,
  css: /\b(display|flex|grid|position|width|height|margin|padding|border|background|color|font|text|align|justify|content|items|overflow|z-index|opacity|transition|transform|animation|none|auto|inherit|initial|important)\b/g,
  yaml: /\b(true|false|null|yes|no)\b/g,
  bash: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|function|return|exit|echo|export|source|cd|ls|grep|sed|awk|cat|mkdir|rm|cp|mv|chmod|sudo|npm|node|git|docker)\b/g,
  sql: /\b(SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TABLE|INTO|VALUES|SET|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AND|OR|NOT|NULL|IS|IN|LIKE|ORDER|BY|GROUP|HAVING|LIMIT|OFFSET|AS|DISTINCT|COUNT|SUM|AVG|MAX|MIN|INDEX|PRIMARY|KEY|FOREIGN|REFERENCES|CASCADE|UNIQUE|DEFAULT|EXISTS|BETWEEN|UNION|CASE|WHEN|THEN|ELSE|END|BEGIN|COMMIT|ROLLBACK)\b/gi,
  rust: /\b(fn|let|mut|const|if|else|for|while|loop|break|continue|return|match|struct|enum|impl|trait|pub|use|mod|crate|self|super|as|in|ref|move|async|await|unsafe|where|type|true|false|Some|None|Ok|Err)\b/g,
  go: /\b(func|var|const|if|else|for|range|switch|case|default|break|continue|return|go|defer|select|chan|map|struct|interface|type|package|import|true|false|nil|make|new|len|cap|append|delete|copy|panic|recover)\b/g,
  java: /\b(public|private|protected|static|final|abstract|class|interface|extends|implements|return|if|else|for|while|do|switch|case|break|continue|new|this|super|try|catch|finally|throw|throws|import|package|void|int|long|float|double|boolean|char|null|true|false|instanceof|enum|override|using|namespace|string|var|const|virtual|struct)\b/g,
  ruby: /\b(def|class|module|return|if|elsif|else|unless|for|while|do|end|begin|rescue|ensure|raise|yield|include|require|attr_reader|attr_writer|attr_accessor|self|super|nil|true|false|and|or|not|in|puts|print|lambda|proc)\b/g,
};

function syntaxHighlight(code, langHint) {
  const lang = SYN_LANG_MAP[langHint] || null;
  if (!lang || !code) return escHtml(code || '');
  if (code.length > 50000) return escHtml(code);

  if (lang === 'json') return _synJSON(code);
  if (lang === 'markdown') return _synMarkdown(code);

  let escaped = escHtml(code);
  const tokens = [];
  const protect = (html) => { const id = tokens.length; tokens.push(html); return `\x00T${id}\x00`; };

  // Comments
  const cmtPat = SYN_COMMENT[lang] || /(\/\/[^\n]*)/g;
  escaped = escaped.replace(cmtPat, (_, m) => protect(`<span class="syn-cmt">${m}</span>`));

  // Strings (double, single, backtick)
  escaped = escaped.replace(/(&quot;(?:[^&]|&(?!quot;))*?&quot;)/g, (_, m) => protect(`<span class="syn-str">${m}</span>`));
  escaped = escaped.replace(/(&#x27;(?:[^&]|&(?!#x27;))*?&#x27;)/g, (_, m) => protect(`<span class="syn-str">${m}</span>`));
  if (lang === 'javascript' || lang === 'typescript') {
    escaped = escaped.replace(/(`[^`]*`)/g, (_, m) => protect(`<span class="syn-str">${m}</span>`));
  }

  // Numbers
  escaped = escaped.replace(/\b(\d+\.?\d*)\b/g, (_, m) => protect(`<span class="syn-num">${m}</span>`));

  // Keywords
  const kwRegex = SYN_KEYWORDS[lang];
  if (kwRegex) escaped = escaped.replace(kwRegex, (_, m) => protect(`<span class="syn-kw">${m}</span>`));

  // Function calls
  escaped = escaped.replace(/\b([a-zA-Z_]\w*)\s*\(/g, (_, m) => protect(`<span class="syn-fn">${m}</span>`) + '(');

  // Restore tokens
  escaped = escaped.replace(/\x00T(\d+)\x00/g, (_, i) => tokens[i]);
  return escaped;
}

function _synJSON(code) {
  let e = escHtml(code);
  e = e.replace(/(&quot;[^&]*?&quot;)\s*:/g, '<span class="syn-fn">$1</span>:');
  e = e.replace(/:\s*(&quot;[^&]*?&quot;)/g, ': <span class="syn-str">$1</span>');
  e = e.replace(/:\s*(\d+\.?\d*)/g, ': <span class="syn-num">$1</span>');
  e = e.replace(/:\s*(true|false|null)\b/g, ': <span class="syn-kw">$1</span>');
  return e;
}

function _synMarkdown(code) {
  let e = escHtml(code);
  e = e.replace(/^(#{1,6}\s.*)$/gm, '<span class="syn-kw">$1</span>');
  e = e.replace(/(\*\*[^*]+\*\*)/g, '<span class="syn-fn">$1</span>');
  e = e.replace(/(`[^`]+?`)/g, '<span class="syn-str">$1</span>');
  e = e.replace(/(\[[^\]]+\]\([^)]+\))/g, '<span class="syn-str">$1</span>');
  return e;
}

function _extFromPath(filePath) {
  if (!filePath) return '';
  const dot = filePath.lastIndexOf('.');
  return dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : '';
}

function shortenPath(p) {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return p;
  return '…/' + parts.slice(-2).join('/');
}

function _truncate(str, max) {
  if (!str) return '';
  if (str.length <= max) return str;
  return '…' + str.slice(-(max - 1));
}

function renderMarkdown(text) {
  // Extract code blocks first (before escaping), replace with placeholders
  const codeBlocks = [];
  let processed = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const highlighted = syntaxHighlight(code.replace(/\n$/, ''), lang || '');
    const langLabel = lang ? `<span class="code-block-lang">${escHtml(lang)}</span>` : '';
    codeBlocks.push(`<pre class="msg-code-block">${langLabel}${highlighted}</pre>`);
    return `\x00CB${idx}\x00`;
  });

  // Now escape and apply inline markdown
  processed = escHtml(processed)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');

  // Restore code blocks
  processed = processed.replace(/\x00CB(\d+)\x00/g, (_, i) => codeBlocks[i]);
  return processed;
}

// ─── PWA Install Banner ──────────────────────────────────────────────────────

let _deferredInstallPrompt = null;

function _setupPwaInstallBanner() {
  // Already in standalone mode (installed) → skip
  if (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone) return;

  // Already dismissed
  if (localStorage.getItem('pwa_install_dismissed')) return;

  const banner = $('pwa-install-banner');
  const btn = $('pwa-install-btn');
  const closeBtn = $('pwa-install-close');
  const hint = $('pwa-install-hint');
  if (!banner || !btn || !hint) return;

  const isIos = /iP(hone|ad|od)/.test(navigator.userAgent);
  const isAndroid = /Android/.test(navigator.userAgent);

  if (isIos) {
    // iOS: no native install prompt, guide user
    hint.innerHTML = 'Tap <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style="vertical-align:-2px"><path d="M12 3v12m0-12l-4 4m4-4l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 15v4a2 2 0 002 2h12a2 2 0 002-2v-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg> then <b>"Add to Home Screen"</b>';
    btn.textContent = 'OK';
    btn.addEventListener('click', () => _dismissInstallBanner());
    banner.classList.remove('hidden');
  } else if (isAndroid) {
    // Android: use beforeinstallprompt API
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      _deferredInstallPrompt = e;
      hint.textContent = t('pwa.addHome');
      btn.textContent = t('pwa.install');
      banner.classList.remove('hidden');
    });

    btn.addEventListener('click', async () => {
      if (_deferredInstallPrompt) {
        _deferredInstallPrompt.prompt();
        const result = await _deferredInstallPrompt.userChoice;
        if (result.outcome === 'accepted') _dismissInstallBanner();
        _deferredInstallPrompt = null;
      } else {
        _dismissInstallBanner();
      }
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', () => _dismissInstallBanner());
  }
}

function _dismissInstallBanner() {
  const banner = $('pwa-install-banner');
  if (banner) banner.classList.add('hidden');
  localStorage.setItem('pwa_install_dismissed', '1');
}

// ─── Start ────────────────────────────────────────────────────────────────────

init();
