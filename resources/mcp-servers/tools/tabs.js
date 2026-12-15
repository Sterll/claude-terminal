'use strict';

/**
 * Tabs Tools Module for Claude Terminal MCP
 *
 * Orchestration layer for driving multiple Claude Terminal tabs (terminals
 * and chats) in parallel with stable IDs.
 *
 * How it works
 * ------------
 * - The renderer writes a rich snapshot of all tabs to `tabs.json` (in
 *   CT_DATA_DIR) every ~500ms. Read tools (`tab_list`, `tab_status`) just
 *   read from that file. Beside `tabs` it lists the tabs closed in the last
 *   10 minutes (`closed`: tabId, closedAt, closedBy), so a tool asked about
 *   one of them can say who closed it instead of `Tab not found`.
 * - Write tools (`tab_send`, `tab_close`) drop a JSON trigger in
 *   `tabs/triggers/`. The Electron main process polls that dir every 2s
 *   and forwards the action to the renderer, which applies it and writes
 *   a response file in `tabs/responses/<requestId>.json`.
 * - Phase 1 ships `list`, `send`, `status`, `close`.
 * - Phase 2 ships `wait`, `wait_any`, `read_output`, `chat_respond_permission`
 *   for full orchestration (subscribe-based waits, buffered output reads,
 *   programmatic permission responses).
 * - `chat_respond_permission` denies, and grants only when the user turned on
 *   `mcpPermissionGrantsEnabled` in the settings. An approval sent from here
 *   is one the user never saw: the calling session's own prompt shows a tab
 *   id and a verb, not the command or plan being approved. The setting is in
 *   READONLY_SETTINGS (settings.js), so an agent cannot turn it on itself, and
 *   the renderer checks it again, since anything can drop a file in
 *   `tabs/triggers/`.
 *
 * Example orchestration
 * ---------------------
 *   // Spin up 3 chats in parallel on the same project, send prompts, poll.
 *   const a = await mcp.call('terminal_create', { project: 'ct', mode: 'chat' });
 *   const b = await mcp.call('terminal_create', { project: 'ct', mode: 'chat' });
 *   const c = await mcp.call('terminal_create', { project: 'ct', mode: 'chat' });
 *   // Each returns { tabId }. Fan out:
 *   await mcp.call('tab_send', { tabId: a.tabId, content: 'Analyze auth/' });
 *   await mcp.call('tab_send', { tabId: b.tabId, content: 'Refactor api/' });
 *   await mcp.call('tab_send', { tabId: c.tabId, content: 'Write tests' });
 *   // Poll status until each is idle again:
 *   const s = await mcp.call('tab_status', { tabId: a.tabId });
 */

const fs = require('fs');
const path = require('path');
const { loadProjects } = require('./_projectsCache');

// -- Constants ----------------------------------------------------------------

const RESPONSE_POLL_INTERVAL_MS = 150;
const RESPONSE_TIMEOUT_MS = 10000;
/**
 * How long a tab missing from tabs.json is looked for again before it is
 * called not found. The app rewrites the file a moment after its state
 * settles, and later still while other sessions stream; past its periodic
 * rewrite (3 s) a tab really is not there.
 */
const SNAPSHOT_WAIT_MS = 4000;

// -- Logging ------------------------------------------------------------------

function log(...args) {
  process.stderr.write(`[ct-mcp:tabs] ${args.join(' ')}\n`);
}

// -- Data access --------------------------------------------------------------

function getDataDir() {
  return process.env.CT_DATA_DIR || '';
}

function readJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log(`Error reading ${path.basename(file)}: ${e.message}`);
  }
  return fallback;
}

// Unreadable or absent settings read as "off": the safe answer for a gate.
function permissionGrantsEnabled() {
  const settings = readJson(path.join(getDataDir(), 'settings.json'), {});
  return settings?.mcpPermissionGrantsEnabled === true;
}

function loadSnapshot() {
  const snap = readJson(path.join(getDataDir(), 'tabs.json'), { tabs: [] });
  const tabs = Array.isArray(snap.tabs) ? snap.tabs : [];
  // Mark the tab the user is looking at, so "the current conversation" means
  // the focused tab and not whichever background task last produced output.
  for (const t of tabs) t.focused = !!snap.activeTabId && t.tabId === snap.activeTabId;
  return { tabs, closed: Array.isArray(snap.closed) ? snap.closed : [] };
}

function loadTabs() {
  return loadSnapshot().tabs;
}

function findProjectById(projectId) {
  const data = loadProjects();
  return (data.projects || []).find(p => p.id === projectId) || null;
}

function findTab(tabs, tabId) {
  if (!tabId) return null;
  return tabs.find(t => t.tabId === tabId) || null;
}

// -- Closed tabs --------------------------------------------------------------

// What closed a tab, keyed by the `closedBy` code the renderer records, worded
// to complete "Tab <id> was ... at <time>." The one place these codes are
// spelled out. A new close path adds its code here (a test scans the renderer
// for codes without a phrase); one that slips through is still reported, as
// the code itself.
const CLOSED_BY_PHRASES = {
  user: 'closed by the user',
  mcp: 'closed by an agent (tab_close)',
  'mcp-terminal': 'closed by an agent (terminal_close)',
  exit: 'closed when its session ended on its own (the process exited)',
  'resume-failed': 'closed because its session did not resume, and reopened in a new tab',
  'quick-action-rerun': 'closed to run its quick action again in a new tab',
  'project-closed': 'closed with its project, which the user closed',
  'project-removed': 'closed because its project was removed',
  unknown: 'closed (reason not recorded)',
};

function closedByPhrase(code) {
  const key = code || 'unknown';
  return Object.prototype.hasOwnProperty.call(CLOSED_BY_PHRASES, key)
    ? CLOSED_BY_PHRASES[key]
    : `closed (${key})`;
}

// Local wall-clock time: the trace lives ten minutes, so the date adds nothing.
function formatClockTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function describeClosedTab({ tabId, closedBy, closedAt }) {
  const time = closedAt ? formatClockTime(closedAt) : null;
  return `Tab ${tabId} was ${closedByPhrase(closedBy)}${time ? ` at ${time}` : ''}.`;
}

function findClosedTab(closed, tabId) {
  if (!tabId) return null;
  return closed.find(c => c && c.tabId === tabId) || null;
}

// What a wait answers for a closed tab: the sentence first, for the model, then
// the same JSON the renderer returns.
function closedWaitText(result) {
  return `${describeClosedTab(result)}\n\n${JSON.stringify(result, null, 2)}`;
}

// -- Waiting on the user ------------------------------------------------------

/** What a chat waits on when the user, not an agent, has to answer: 'question', 'plan', 'action' or null. */
function userWaitKind(tab) {
  const tool = tab?.details?.pendingPermission?.tool || '';
  if (tool === 'AskUserQuestion') return 'question';
  if (tool === 'ExitPlanMode') return 'plan';
  if (/(^|__)request_user_action$/.test(tool)) return 'action';
  return null;
}

/**
 * The statuses a wait on a tab that waits on the user should end on. The
 * default ones include awaiting_permission, which that tab already is in, and
 * a wait checks the current status first: a plain tab_wait would answer at
 * once with the same sentence, one turn per round, and a tab_wait_any listing
 * that tab would answer with it every time and never show the others.
 */
const USER_WAIT_TARGET_STATUSES = ['idle', 'error'];

/** How to wait for the outcome of a tab that waits on the user, without matching at once. */
const USER_WAIT_ADVICE = `Carry on with what does not depend on it. To wait for the outcome, call tab_wait with targetStatuses ${JSON.stringify(USER_WAIT_TARGET_STATUSES)}: the default statuses include awaiting_permission, which the tab already is in, so a plain tab_wait answers at once with this same message. In a tab_wait_any, leave this tab out of tabIds or pass the same targetStatuses, or it wins every call and you never see the others.`;

/**
 * The sentence for a chat session that waits on the user: its own question
 * (AskUserQuestion), its plan to approve (ExitPlanMode) or something it asked
 * them to do (request_user_action). The user answers it in that tab, where
 * the app already marks the tab as waiting on them. A session driving others
 * polled them with tab_status, found such questions, put them to the user
 * again in its own tab, then relayed the answers: the user answered each of
 * them twice, once in each tab. It is said here because this is where the
 * agent finds the question and decides what to do with it. Null when the tab
 * waits on nothing of the kind.
 */
function userWaitSentence(tab) {
  const kind = userWaitKind(tab);
  if (!kind) return null;
  const who = tab.title ? `Tab ${JSON.stringify(String(tab.title))}` : `Tab ${tab.tabId}`;
  if (kind === 'question') {
    return `${who} waits on the user's answer to its own question (AskUserQuestion). The user answers it in that tab, where the app already shows it waits on them: do not ask them this question yourself and do not relay it, or they answer it twice. ${USER_WAIT_ADVICE}`;
  }
  if (kind === 'plan') {
    return `${who} waits on the user to approve its plan (ExitPlanMode). They approve or reject it in that tab, where the app already shows it waits on them: do not ask them about this plan yourself and do not relay it, or they answer it twice. ${USER_WAIT_ADVICE}`;
  }
  return `${who} waits on the user to do something it asked of them in that tab (request_user_action). They do it there, where the app already shows it waits on them: do not ask them again yourself and do not relay it. ${USER_WAIT_ADVICE}`;
}

/**
 * The same sentence for a tab a wait just found awaiting permission. The wait
 * answers from the app's live state, and tabs.json follows it within half a
 * second: give the snapshot that long to show what the tab waits on.
 */
async function userWaitSentenceFor(tabId, { waitMs = 1000, intervalMs = RESPONSE_POLL_INTERVAL_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const tab = findTab(loadTabs(), tabId);
    if (tab?.details?.pendingPermission || !tab || Date.now() >= deadline) return tab ? userWaitSentence(tab) : null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** A wait's answer, with the user-wait sentence first when it stopped on one. */
async function waitText(resp) {
  const text = waitResultText(resp);
  if (resp.status !== 'awaiting_permission') return text;
  const sentence = await userWaitSentenceFor(resp.tabId);
  return sentence ? `${sentence}\n\n${text}` : text;
}

function waitResultText(resp) {
  return resp.status === 'closed' ? closedWaitText(resp) : JSON.stringify(resp, null, 2);
}

function closedWaitResult(trace) {
  return { ok: true, tabId: trace.tabId, status: 'closed', timedOut: false, closedBy: trace.closedBy, closedAt: trace.closedAt };
}

/**
 * A tab from tabs.json, waiting a moment for one the file does not list yet.
 * An agent sends a tab its first message right after terminal_create; if the
 * app had not rewritten the file since, tab_send answered "Tab not found", the
 * message was never sent and the tab kept the project's name. A tab the file
 * records as closed is answered at once: it is not coming back.
 * @returns {Promise<{ tab: object|null, trace: object|null }>}
 */
async function findOpenTab(tabId, { waitMs = SNAPSHOT_WAIT_MS, intervalMs = RESPONSE_POLL_INTERVAL_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const snap = loadSnapshot();
    const tab = findTab(snap.tabs, tabId);
    const trace = tab ? null : findClosedTab(snap.closed, tabId);
    if (tab || trace || Date.now() >= deadline) return { tab, trace };
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

function newRequestId() {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function writeTrigger(action, payload) {
  const triggerDir = path.join(getDataDir(), 'tabs', 'triggers');
  ensureDir(triggerDir);
  const requestId = payload.requestId || newRequestId();
  const triggerFile = path.join(triggerDir, `${action}_${requestId}.json`);
  fs.writeFileSync(triggerFile, JSON.stringify({
    action,
    requestId,
    ...payload,
    source: 'mcp',
    timestamp: new Date().toISOString(),
  }), 'utf8');
  return requestId;
}

async function awaitResponse(requestId, { timeoutMs = RESPONSE_TIMEOUT_MS, intervalMs = RESPONSE_POLL_INTERVAL_MS } = {}) {
  const responseDir = path.join(getDataDir(), 'tabs', 'responses');
  ensureDir(responseDir);
  const responseFile = path.join(responseDir, `${requestId}.json`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(responseFile)) {
      let data;
      try { data = JSON.parse(fs.readFileSync(responseFile, 'utf8')); } catch (_) { data = undefined; }
      if (data !== undefined) {
        try { fs.unlinkSync(responseFile); } catch (_) {}
        return data || { ok: true };
      }
      // The app writes the file in one async write, not atomically: one that
      // does not parse yet is still being written. Left for the next poll,
      // never answered as an empty success.
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { ok: false, error: 'Timed out waiting for renderer response' };
}

// -- Tool definitions ---------------------------------------------------------

const tools = [
  {
    name: 'tab_list',
    description: 'List all orchestration tabs (terminals + chats) with stable IDs, mode, status, and activity timestamps. Use this to discover tabs before calling tab_send / tab_status / tab_close.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional filter by project name or ID' },
        mode: { type: 'string', enum: ['terminal', 'chat'], description: 'Optional filter by tab mode' },
      },
    },
  },
  {
    name: 'tab_status',
    description: 'Return the detailed status for a tab identified by its stable tabId. Includes mode-specific details (lastCommand/isPromptReady for terminals, tokensUsed/pendingPermission for chats). A chat whose pendingPermission is its own question (AskUserQuestion), its plan to approve (ExitPlanMode) or something it asked the user to do (request_user_action) waits on the user, who answers it in that tab: do not put it to them again yourself or relay it, or they answer twice. A tab closed in the last 10 minutes answers with status "closed", who closed it and when.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier (see tab_list)' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'tab_send',
    description: 'Send content to a specific tab by its stable tabId. For chat tabs the content is submitted as a user message; for terminal tabs it is typed as a command with a trailing newline, and refused while the tab shows a permission prompt (typing would approve it) unless the user turned on "Let an agent grant another tab\'s permissions". A session\'s first message (its brief) is as long as its work needs; after that, keep what you send short: the answer, the decision or the next step in a few lines, without repeating what it already knows or pasting logs it can read itself, since it re-reads every line on each turn after. A chat tab receives it framed as a message from another session, not from the user (a <session-message> tag naming your tab, and saying whether you pilot it: you pilot its topic, or you opened it in your topic and that topic has a pilot), so do not sign it or say who you are. When the message puts a chat session on hold (stop, change nothing, wait until you write again), say why in `hold`: the app shows the session as held by you until your next message or the user\'s reaches it, so it does not look finished or dead meanwhile. Fire-and-forget with a short response confirmation (~2-5s).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier (see tab_list)' },
        content: { type: 'string', description: 'Text to send (prompt for chat, command for terminal)' },
        hold: { type: 'string', description: 'Only when this message puts the session on hold until you write again: what it waits for, in one short line, as the user will read it on its tab (e.g. "A review reads its worktree"). Chat tabs only. Leave it out to send without holding; your next message lifts the hold.' },
      },
      required: ['tabId', 'content'],
    },
  },
  {
    name: 'tab_close',
    description: 'Close a tab identified by its stable tabId. Kills the underlying PTY or ends the chat session. A topic\'s pilot is not closed while sessions of its topic are still open: close those first.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'tab_wait',
    description: 'Block until a tab reaches any of the target statuses (default: idle, awaiting_permission, error). Subscribe-based on the renderer side, no polling. Returns the final status snapshot. A tab that is closed during the wait, or was closed in the last 10 minutes, ends it with status "closed" and who closed it and when, whether or not that status is listed, so list only "closed" to wait for a tab to go away. Useful for fan-out orchestration: kick work with tab_send, then tab_wait until each tab goes idle or stops on a permission prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier' },
        targetStatuses: {
          type: 'array',
          items: { type: 'string', enum: ['idle', 'running', 'awaiting_permission', 'awaiting_input', 'error', 'done', 'closed'] },
          description: 'Statuses that resolve the wait (default: idle, awaiting_permission, error).',
        },
        timeoutMs: { type: 'number', description: 'Max wait in ms (default 60000, max 600000).' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'tab_wait_any',
    description: 'Block until ANY of the given tabs reaches a target status. Returns the first tab that matched. A watched tab that is closed during the wait, or was closed in the last 10 minutes, ends it with status "closed", that tab\'s id, and who closed it and when, whether or not that status is listed. An id that is neither open nor recently closed fails the call. Ideal for parallel orchestration: start N tabs, then tab_wait_any to grab the first that completes.',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: { type: 'array', items: { type: 'string' }, description: 'Stable tab IDs to watch' },
        targetStatuses: {
          type: 'array',
          items: { type: 'string', enum: ['idle', 'running', 'awaiting_permission', 'awaiting_input', 'error', 'done', 'closed'] },
          description: 'Statuses that resolve the wait (default: idle, awaiting_permission, error).',
        },
        timeoutMs: { type: 'number', description: 'Max wait in ms (default 60000, max 600000).' },
      },
      required: ['tabIds'],
    },
  },
  {
    name: 'tab_read_output',
    description: 'Read buffered output for a tab. For terminal tabs, returns recent chunks (ANSI-stripped) from a ring buffer (up to ~500KB). For chat tabs, returns structured message entries. Use `afterCursor` to stream incrementally.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier' },
        afterCursor: { type: 'number', description: 'Return only entries with cursor > this value (default 0 = from beginning).' },
        maxEntries: { type: 'number', description: 'Maximum number of entries to return (default 200, max 1000).' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'chat_respond_permission',
    description: 'Answer a pending permission request on a chat tab. Only works when the tab status is `awaiting_permission`. `deny` always works; `allow` and `always-allow` only when the user turned on "Let an agent grant another tab\'s permissions" in the Claude Terminal settings, otherwise the user approves in the app.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Stable tab identifier of the chat tab' },
        action: {
          type: 'string',
          enum: ['deny', 'allow', 'always-allow'],
          description: 'Decision to send back to the agent. Defaults to `deny`.',
        },
        message: { type: 'string', description: 'Optional feedback sent back to the agent (used when action=deny).' },
        requestId: { type: 'string', description: 'Optional explicit permission requestId (defaults to the current pending one).' },
      },
      required: ['tabId'],
    },
  },
];

// -- Tool handler -------------------------------------------------------------

function formatTabLine(t) {
  const parts = [`${t.tabId}  [${t.mode}]  ${t.status}${t.focused ? '  << FOCUSED (what the user is looking at)' : ''}`];
  if (t.projectName) parts.push(`  project: ${t.projectName}`);
  if (t.title && t.title !== t.projectName) parts.push(`  title:   ${t.title}`);
  if (t.lastActivityAt) parts.push(`  active:  ${t.lastActivityAt}`);
  if (t.details?.held) parts.push(`  on hold: ${t.details.held.reason || 'until its next message'}`);
  const userWait = userWaitKind(t);
  const userWaitWhat = { question: 'to answer its question', plan: 'to approve its plan', action: 'to do what it asked' };
  if (userWait) parts.push(`  waits on: the user ${userWaitWhat[userWait]}, in that tab (theirs to answer there: do not ask them again)`);
  return parts.join('\n');
}

async function handle(name, args) {
  const ok = (text, extra) => ({ content: [{ type: 'text', text }], ...(extra || {}) });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  try {
    if (name === 'tab_list') {
      let tabs = loadTabs();
      if (args.mode) tabs = tabs.filter(t => t.mode === args.mode);
      if (args.project) {
        const lower = String(args.project).toLowerCase();
        tabs = tabs.filter(t =>
          (t.projectId || '').toLowerCase() === lower ||
          (t.projectName || '').toLowerCase() === lower
        );
      }
      if (!tabs.length) return ok(args.project || args.mode ? 'No matching tabs.' : 'No active tabs.');
      const body = tabs.map(formatTabLine).join('\n\n');
      return ok(`Active tabs (${tabs.length}):\n\n${body}`);
    }

    if (name === 'tab_status') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      const { tab, trace } = await findOpenTab(args.tabId);
      if (!tab) {
        if (!trace) return fail(`Tab not found: ${args.tabId}`);
        const status = { tabId: trace.tabId, status: 'closed', closedBy: trace.closedBy, closedAt: trace.closedAt };
        return ok(`${describeClosedTab(trace)}

${JSON.stringify(status, null, 2)}`);
      }
      const json = JSON.stringify(tab, null, 2);
      const sentence = userWaitSentence(tab);
      return ok(sentence ? `${sentence}\n\n${json}` : json);
    }

    if (name === 'tab_send') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      if (typeof args.content !== 'string') return fail('Missing required parameter: content');

      // Validate existence locally first to fail fast before spending 10s
      // waiting, giving a tab just opened the moment tabs.json needs.
      const { tab, trace } = await findOpenTab(args.tabId);
      if (!tab) {
        if (trace) return fail(`${describeClosedTab(trace)} Nothing was sent. Use tab_list to see the open tabs.`);
        return fail(`Tab not found: ${args.tabId}. Use tab_list to see available tabs.`);
      }

      // The calling tab, stamped on a chat session's call by the app's hook
      // (main/services/SessionCallerStamp.js), since this server cannot tell
      // its callers apart: the message can then say who it is from, and a
      // hold who asked for it.
      // Only a chat session's stamp is trustworthy. A session in a terminal
      // tab has no stamp hook, so it can pass any callerTabId and its message
      // will read as coming from that tab. That impersonates another session,
      // never the user: the text still arrives framed as a session's message.
      const hold = typeof args.hold === 'string' ? args.hold.trim() : '';
      const requestId = writeTrigger('send', {
        tabId: args.tabId,
        content: args.content,
        ...(hold ? { hold } : {}),
        ...(typeof args.callerTabId === 'string' && args.callerTabId ? { callerTabId: args.callerTabId } : {}),
      });
      const resp = await awaitResponse(requestId);
      // Named, so the sender's chat can say to whom even once the tab has
      // closed (chat/sessionMessages.js sentToName).
      const named = `Sent to tab ${args.tabId} (${resp.mode || 'tab'})${tab.title ? `: ${JSON.stringify(String(tab.title))}` : ''}.`;
      if (resp.ok && resp.held) return ok(`${named} It shows as on hold until your next message, or the user's, reaches it.`);
      if (resp.ok) return ok(named);
      return fail(`Failed to send: ${resp.error || 'unknown error'}`);
    }

    if (name === 'tab_close') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      const requestId = writeTrigger('close', { tabId: args.tabId });
      const resp = await awaitResponse(requestId);
      if (resp.ok) return ok(`Tab ${args.tabId} closed.`);
      return fail(`Failed to close: ${resp.error || 'unknown error'}`);
    }

    if (name === 'tab_wait') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      const { tab, trace } = await findOpenTab(args.tabId);
      if (!tab) {
        // Already closed: the wait is over, as it would be for a tab closed
        // during it.
        if (trace) return ok(closedWaitText(closedWaitResult(trace)));
        return fail(`Tab not found: ${args.tabId}. Use tab_list to see available tabs.`);
      }
      const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 60000, 10 * 60 * 1000));
      const requestId = writeTrigger('wait', {
        tabId: args.tabId,
        targetStatuses: args.targetStatuses,
        timeoutMs,
      });
      // Give the renderer a few seconds of headroom beyond the wait window.
      const resp = await awaitResponse(requestId, { timeoutMs: timeoutMs + 5000 });
      if (!resp.ok) return fail(`tab_wait failed: ${resp.error || 'unknown error'}`);
      return ok(await waitText(resp));
    }

    if (name === 'tab_wait_any') {
      if (!Array.isArray(args.tabIds) || !args.tabIds.length) {
        return fail('Missing required parameter: tabIds (non-empty array)');
      }
      // Every watched tab already closed: answer with the first, as the
      // renderer would, without the trigger round trip. With any of them open
      // or unknown to the snapshot, which trails the app by up to half a
      // second, the renderer decides.
      const snap = loadSnapshot();
      const traces = args.tabIds.map(id => (findTab(snap.tabs, id) ? null : findClosedTab(snap.closed, id)));
      if (traces.every(Boolean)) return ok(closedWaitText(closedWaitResult(traces[0])));
      const timeoutMs = Math.max(500, Math.min(Number(args.timeoutMs) || 60000, 10 * 60 * 1000));
      const requestId = writeTrigger('wait_any', {
        tabIds: args.tabIds,
        targetStatuses: args.targetStatuses,
        timeoutMs,
      });
      const resp = await awaitResponse(requestId, { timeoutMs: timeoutMs + 5000 });
      if (!resp.ok) return fail(`tab_wait_any failed: ${resp.error || 'unknown error'}`);
      return ok(await waitText(resp));
    }

    if (name === 'tab_read_output') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      const requestId = writeTrigger('read', {
        tabId: args.tabId,
        afterCursor: args.afterCursor,
        maxEntries: args.maxEntries,
      });
      const resp = await awaitResponse(requestId);
      if (!resp.ok) return fail(`tab_read_output failed: ${resp.error || 'unknown error'}`);
      return ok(JSON.stringify(resp, null, 2));
    }

    if (name === 'chat_respond_permission') {
      if (!args.tabId) return fail('Missing required parameter: tabId');
      const action = args.action || 'deny';
      if (!['deny', 'allow', 'always-allow'].includes(action)) {
        return fail(`Invalid action "${action}". Must be deny | allow | always-allow.`);
      }
      if (action !== 'deny' && !permissionGrantsEnabled()) {
        return fail(`Action "${action}" is turned off: an agent may only deny another tab's permission requests unless the user enables "Let an agent grant another tab's permissions" in the Claude Terminal settings. Use action "deny", or let the user answer in the app.`);
      }
      const requestId = writeTrigger('permission', {
        tabId: args.tabId,
        action,
        message: args.message || '',
        permissionRequestId: args.requestId || null,
      });
      const resp = await awaitResponse(requestId);
      if (!resp.ok) return fail(`chat_respond_permission failed: ${resp.error || 'unknown error'}`);
      return ok(`Permission ${action} sent to tab ${args.tabId}.`);
    }

    return fail(`Unknown tabs tool: ${name}`);
  } catch (error) {
    log(`Error in ${name}:`, error.message);
    return fail(`Tabs error: ${error.message}`);
  }
}

// -- Cleanup ------------------------------------------------------------------

async function cleanup() {}

// -- Exports ------------------------------------------------------------------

module.exports = { tools, handle, cleanup };
