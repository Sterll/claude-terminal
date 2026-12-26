/**
 * Terminals State Module
 * Manages terminal instances state
 *
 * Stable tab identifiers:
 * Each terminal entry carries a `tabId` (opaque string `tab_<projectId>_<ts>_<rand>`)
 * that stays stable across mode switches and is the canonical ID used by the
 * MCP orchestration layer. The Map key `id` may be numeric (PTY) or a string
 * (chat) for internal wiring — external consumers should use `tabId`.
 */

const { State } = require('./State');

const ANSI_PATTERN = /\x1B\[[0-9;?]*[A-Za-z]|\x1B\][^\x07]*\x07|\x1B[()][0-9A-Za-z]|\x1B[=>NOPc]/g;

/**
 * Generate a stable tab ID scoped to a project.
 * @param {string} projectId
 * @returns {string}
 */
function generateTabId(projectId) {
  const safeProject = (projectId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'unknown';
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `tab_${safeProject}_${ts}_${rand}`;
}

/**
 * Strip ANSI escape sequences from a string.
 * @param {string} s
 * @returns {string}
 */
function stripAnsi(s) {
  if (!s) return '';
  return String(s).replace(ANSI_PATTERN, '');
}

// Initial state
const initialState = {
  terminals: new Map(),
  activeTerminal: null,
  detailTerminal: null
};

const terminalsState = new State(initialState);

/**
 * Get all terminals
 * @returns {Map}
 */
function getTerminals() {
  return terminalsState.get().terminals;
}

/**
 * Get a specific terminal
 * @param {number} terminalId
 * @returns {Object|undefined}
 */
function getTerminal(terminalId) {
  return terminalsState.get().terminals.get(terminalId);
}

/**
 * Get active terminal ID
 * @returns {number|null}
 */
function getActiveTerminal() {
  return terminalsState.get().activeTerminal;
}

/**
 * Add a terminal
 * @param {number} id
 * @param {Object} terminalData
 * @param {{ activate?: boolean }} [opts] - `activate: false` for a tab opened
 *   in the background (by an agent over MCP): the active tab stays the user's.
 */
function addTerminal(id, terminalData, { activate = true } = {}) {
  const terminals = terminalsState.get().terminals;
  terminals.set(id, terminalData);
  terminalsState.set(activate ? { terminals, activeTerminal: id } : { terminals });
}

/**
 * Update terminal data
 * @param {number} id
 * @param {Object} updates
 */
function updateTerminal(id, updates) {
  const terminal = getTerminal(id);
  if (terminal) {
    Object.assign(terminal, updates);
    terminalsState.set({ terminals: terminalsState.get().terminals });
  }
}

/**
 * How long a closed tab is remembered. Without the trace, an agent that comes
 * back to a tab the user or another agent closed only gets `Tab not found`,
 * which it cannot tell apart from a wrong id. Ten minutes covers a wait in
 * progress and the next few turns of the agent that asked, and keeps the list
 * short.
 */
const CLOSED_TAB_TTL_MS = 10 * 60 * 1000;

/**
 * Recently closed tabs, by tabId: `{ tabId, closedAt, closedBy }`. `closedBy`
 * is a short code for what closed the tab ('user', 'mcp', 'exit',
 * 'project-removed'...). The MCP tabs tool turns it into a phrase
 * (`CLOSED_BY_PHRASES` in resources/mcp-servers/tools/tabs.js) and shows a
 * code it does not know as is, so a new one needs no change here.
 * @type {Map<string, { tabId: string, closedAt: string, closedBy: string }>}
 */
const closedTabs = new Map();

function pruneClosedTabs(now) {
  for (const [tabId, trace] of closedTabs) {
    if (now - Date.parse(trace.closedAt) >= CLOSED_TAB_TTL_MS) closedTabs.delete(tabId);
  }
}

/**
 * The trace of a closed tab, or null once it has expired or was never closed.
 * @param {string} tabId
 * @param {number} [now] Injectable clock, for tests.
 * @returns {{ tabId: string, closedAt: string, closedBy: string }|null}
 */
function getClosedTab(tabId, now = Date.now()) {
  pruneClosedTabs(now);
  const trace = closedTabs.get(tabId);
  return trace ? { ...trace } : null;
}

/**
 * Every closed tab still remembered, oldest first. Written into tabs.json.
 * @param {number} [now] Injectable clock, for tests.
 * @returns {Array<{ tabId: string, closedAt: string, closedBy: string }>}
 */
function getClosedTabs(now = Date.now()) {
  pruneClosedTabs(now);
  return Array.from(closedTabs.values(), trace => ({ ...trace }));
}

/** Forget every closed tab. */
function clearClosedTabs() {
  closedTabs.clear();
}

/**
 * Remember that a tab was closed, and why. A terminal without a tabId is not
 * an MCP tab (file viewers, type consoles), so there is nothing to remember.
 * @param {Object|undefined} td Terminal entry data.
 * @param {string} [closedBy]
 */
function recordClosedTab(td, closedBy) {
  if (!td || !td.tabId) return;
  const now = Date.now();
  pruneClosedTabs(now);
  closedTabs.set(td.tabId, {
    tabId: td.tabId,
    closedAt: new Date(now).toISOString(),
    closedBy: closedBy || 'unknown',
  });
}

/**
 * Remove a terminal
 * @param {number} id
 * @param {{ closedBy?: string }} [opts] - `closedBy`: what closed the tab, kept
 *   in its trace. Left out, the close is recorded as 'unknown', never as the
 *   user's: only the user's own gestures may say 'user'.
 */
function removeTerminal(id, { closedBy = 'unknown' } = {}) {
  const state = terminalsState.get();
  recordClosedTab(state.terminals.get(id), closedBy);
  state.terminals.delete(id);

  let activeTerminal = state.activeTerminal;
  if (activeTerminal === id) {
    // Set to last remaining terminal or null
    const remaining = Array.from(state.terminals.keys());
    activeTerminal = remaining.length > 0 ? remaining[remaining.length - 1] : null;
  }

  terminalsState.set({ terminals: state.terminals, activeTerminal });
}

/**
 * Set active terminal
 * @param {number|null} terminalId
 */
function setActiveTerminal(terminalId) {
  terminalsState.setProp('activeTerminal', terminalId);
}

/**
 * Set detail terminal (for FiveM console in detail view)
 * @param {Object|null} terminal
 */
function setDetailTerminal(terminal) {
  terminalsState.setProp('detailTerminal', terminal);
}

/**
 * Get detail terminal
 * @returns {Object|null}
 */
function getDetailTerminal() {
  return terminalsState.get().detailTerminal;
}

/**
 * Count terminals for a specific project
 * @param {number} projectIndex
 * @returns {number}
 */
function countTerminalsForProject(projectIndex) {
  let count = 0;
  const terminals = terminalsState.get().terminals;
  terminals.forEach(term => {
    if (term.projectIndex === projectIndex) count++;
  });
  return count;
}

/**
 * Get terminal stats for a specific project (total and working count)
 * @param {number} projectIndex
 * @returns {{ total: number, working: number }}
 */
function getTerminalStatsForProject(projectIndex) {
  let total = 0;
  let working = 0;
  const terminals = terminalsState.get().terminals;
  terminals.forEach(term => {
    if (term.projectIndex === projectIndex && term.type !== 'fivem' && term.type !== 'webapp' && !term.isBasic) {
      total++;
      if (term.status === 'working') working++;
    }
  });
  return { total, working };
}

/**
 * Find a terminal entry by its stable tabId.
 * @param {string} tabId
 * @returns {{ id: any, data: Object } | null}
 */
function getTerminalByTabId(tabId) {
  if (!tabId) return null;
  const terminals = terminalsState.get().terminals;
  for (const [id, data] of terminals) {
    if (data && data.tabId === tabId) return { id, data };
  }
  return null;
}

/**
 * Update a terminal entry keyed by tabId.
 * @param {string} tabId
 * @param {Object} updates
 * @returns {boolean} Whether the update was applied.
 */
function updateTerminalByTabId(tabId, updates) {
  const found = getTerminalByTabId(tabId);
  if (!found) return false;
  Object.assign(found.data, updates);
  terminalsState.set({ terminals: terminalsState.get().terminals });
  return true;
}

/**
 * Touch the `lastActivityAt` field of a terminal entry.
 * Safe no-op if the terminal is not found.
 * @param {any} idOrTabId Internal id or tabId.
 */
function touchTerminalActivity(idOrTabId) {
  const now = new Date().toISOString();
  const byId = terminalsState.get().terminals.get(idOrTabId);
  if (byId) {
    byId.lastActivityAt = now;
    terminalsState.set({ terminals: terminalsState.get().terminals });
    return;
  }
  const byTab = getTerminalByTabId(idOrTabId);
  if (byTab) {
    byTab.data.lastActivityAt = now;
    terminalsState.set({ terminals: terminalsState.get().terminals });
  }
}

/**
 * Derive the high-level MCP status for a terminal entry.
 * Returns one of: idle | running | awaiting_permission | awaiting_input | error | done.
 * @param {Object|undefined} td Terminal entry data.
 * @returns {string}
 */
function deriveTabStatus(td) {
  if (!td) return 'done';
  if (td.pendingPermission) return 'awaiting_permission';
  if (td.status === 'error') return 'error';
  if (td.status === 'loading') return 'running';

  if (td.mode === 'chat') {
    if (td.status === 'working') return 'running';
    return 'idle';
  }

  if (td.status === 'working') return 'running';
  return 'idle';
}

/**
 * Grace window after an MCP send during which `idle` is not treated as a
 * completion. `ChatView.handleSend()` is async and may await (prompt
 * enhancement, mention resolution) before it flips the tab to `working`, so
 * for a few hundred milliseconds a tab that was just given work still reads
 * `idle` — indistinguishable from a tab that has finished it.
 */
const SEND_GRACE_MS = 3000;

/**
 * Record that content was just pushed to a tab. Read by `tabWaitMatches`.
 * @param {Object|undefined} td Terminal entry data.
 */
function markTabSend(td) {
  if (td) td.pendingSendAt = Date.now();
}

/**
 * Forget a pending send once the tab has actually started (or failed) its turn.
 * @param {Object|undefined} td Terminal entry data.
 */
function clearTabSend(td) {
  if (td) td.pendingSendAt = null;
}

/**
 * Decide whether a tab satisfies a `tab_wait` on `targetStatuses`.
 *
 * Only `idle` is held back during the grace window: every other status is a
 * real transition and can be reported immediately. The window is capped rather
 * than waiting for a `running` sighting because a terminal tab may never report
 * one at all — a command that finishes between two output batches never leaves
 * `ready`.
 *
 * @param {Object|undefined} td Terminal entry data.
 * @param {string[]} targetStatuses Statuses that resolve the wait.
 * @param {number} [now] Injectable clock, for tests.
 * @returns {{ matched: boolean, status: string, settleAt: number|null }}
 *          `settleAt` is the timestamp at which a held-back `idle` becomes a
 *          match, so the caller can re-evaluate instead of waiting for its
 *          full timeout.
 */
function tabWaitMatches(td, targetStatuses, now = Date.now()) {
  const status = deriveTabStatus(td);
  const wanted = Array.isArray(targetStatuses) && targetStatuses.includes(status);
  if (!wanted) return { matched: false, status, settleAt: null };

  if (status === 'idle' && td && td.pendingSendAt) {
    const settleAt = td.pendingSendAt + SEND_GRACE_MS;
    if (now < settleAt) return { matched: false, status, settleAt };
  }
  return { matched: true, status, settleAt: null };
}

/**
 * What a wait answers for a watched tab that is no longer there. A closed tab
 * ends every wait, whatever `targetStatuses` says: it will never reach any of
 * them, so waiting on would only turn a close into a timeout that reads as a
 * slow tab. Who closed it and when come from the tab's trace, when there is one.
 * @param {string} tabId
 * @returns {{ ok: true, tabId: string, status: 'closed', timedOut: false, closedBy?: string, closedAt?: string }}
 */
function closedWaitResult(tabId) {
  const trace = getClosedTab(tabId);
  return {
    ok: true,
    tabId,
    status: 'closed',
    timedOut: false,
    ...(trace ? { closedBy: trace.closedBy, closedAt: trace.closedAt } : {}),
  };
}

/**
 * Block until a tab reaches one of `targetStatuses` (subscribe-based, no poll).
 *
 * A held-back `idle` schedules its own re-evaluation at the end of the grace
 * window, so a tab whose status never changes again still resolves promptly
 * instead of sitting until the caller's timeout.
 *
 * A tab that disappears during the wait resolves it with status `closed`, and
 * so does one already closed when the wait starts, as long as its trace is
 * remembered. An id that is unknown and untraced is an error: a wrong id, or
 * a tab closed too long ago to say anything about.
 *
 * @param {string} tabId
 * @param {{ targetStatuses?: string[], timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, tabId: string, status?: string, timedOut?: boolean, error?: string, closedBy?: string, closedAt?: string }>}
 */
function waitForTabStatus(tabId, { targetStatuses = ['idle', 'awaiting_permission', 'error'], timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    if (!getTerminalByTabId(tabId)) {
      if (getClosedTab(tabId)) return resolve(closedWaitResult(tabId));
      return resolve({ ok: false, error: `Tab not found: ${tabId}`, tabId });
    }

    let done = false;
    let timer = null;
    let graceTimer = null;
    let unsubscribe = null;

    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (unsubscribe) unsubscribe();
      resolve(payload);
    };

    const evaluate = () => {
      if (done) return true;
      const current = getTerminalByTabId(tabId);
      if (!current) {
        finish(closedWaitResult(tabId));
        return true;
      }
      const m = tabWaitMatches(current.data, targetStatuses);
      // Any status but `idle` means the turn is visibly under way, whichever
      // code path wrote it: the send is no longer pending and the next `idle`
      // is a real end of turn.
      if (m.status !== 'idle') clearTabSend(current.data);
      if (m.matched) {
        finish({ ok: true, tabId, status: m.status, timedOut: false });
        return true;
      }
      if (m.settleAt && !graceTimer) {
        graceTimer = setTimeout(() => { graceTimer = null; evaluate(); }, Math.max(1, m.settleAt - Date.now()));
      }
      return false;
    };

    if (evaluate()) return;

    unsubscribe = terminalsState.subscribe(() => { evaluate(); });

    timer = setTimeout(() => {
      // State notifications are batched, so the tab may have closed or
      // matched since the last one: look once more before calling it a timeout.
      if (evaluate()) return;
      const current = getTerminalByTabId(tabId);
      finish({
        ok: true,
        tabId,
        status: deriveTabStatus(current && current.data),
        timedOut: true,
      });
    }, Math.max(500, Math.min(Number(timeoutMs) || 60000, 10 * 60 * 1000)));
  });
}

/**
 * Block until ANY of `tabIds` reaches one of `targetStatuses`. First match wins.
 *
 * A watched tab that disappears during the wait is a match too, with status
 * `closed`: skipping it used to leave a wait on tabs that were all closed
 * sitting until its timeout, which read as slowness. A tab already closed when
 * the wait starts counts the same way while its trace is remembered. An id
 * that is unknown and untraced fails the call at once, as it does for
 * `waitForTabStatus`: it is a wrong id or a tab closed long ago, and either way
 * the caller is better told now than left waiting on the others.
 *
 * @param {string[]} tabIds
 * @param {{ targetStatuses?: string[], timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, tabId: string|null, status: string|null, timedOut?: boolean, error?: string, closedBy?: string, closedAt?: string }>}
 */
function waitForAnyTabStatus(tabIds, { targetStatuses = ['idle', 'awaiting_permission', 'error'], timeoutMs = 60000 } = {}) {
  const ids = Array.isArray(tabIds) ? tabIds.filter(Boolean) : [];
  return new Promise((resolve) => {
    if (!ids.length) return resolve({ ok: false, error: 'No tabIds provided' });
    const unknown = ids.filter(tid => !getTerminalByTabId(tid) && !getClosedTab(tid));
    if (unknown.length) {
      return resolve({ ok: false, error: `Tab not found: ${unknown.join(', ')}`, tabId: unknown[0], status: null });
    }

    let done = false;
    let timer = null;
    let graceTimer = null;
    let unsubscribe = null;

    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (unsubscribe) unsubscribe();
      resolve(payload);
    };

    const evaluate = () => {
      if (done) return true;
      let nextSettleAt = null;
      for (const tid of ids) {
        const f = getTerminalByTabId(tid);
        if (!f) {
          finish(closedWaitResult(tid));
          return true;
        }
        const m = tabWaitMatches(f.data, targetStatuses);
        if (m.status !== 'idle') clearTabSend(f.data);
        if (m.matched) {
          finish({ ok: true, tabId: tid, status: m.status, timedOut: false });
          return true;
        }
        if (m.settleAt && (nextSettleAt === null || m.settleAt < nextSettleAt)) nextSettleAt = m.settleAt;
      }
      if (nextSettleAt && !graceTimer) {
        graceTimer = setTimeout(() => { graceTimer = null; evaluate(); }, Math.max(1, nextSettleAt - Date.now()));
      }
      return false;
    };

    if (evaluate()) return;

    unsubscribe = terminalsState.subscribe(() => { evaluate(); });

    timer = setTimeout(() => {
      if (evaluate()) return;
      finish({ ok: true, timedOut: true, status: null, tabId: null });
    }, Math.max(500, Math.min(Number(timeoutMs) || 60000, 10 * 60 * 1000)));
  });
}

/**
 * Append a line to the in-memory output ring buffer for a terminal.
 * Stores stripped (no ANSI) content with a timestamp cursor.
 * Caps at `maxBytes` (default 500KB) by dropping oldest chunks.
 * @param {Object} td Terminal entry data.
 * @param {string} chunk
 * @param {number} maxBytes
 */
function appendTerminalOutput(td, chunk, maxBytes = 500 * 1024) {
  if (!td || !chunk) return;
  const clean = stripAnsi(chunk);
  if (!clean) return;

  if (!Array.isArray(td.outputBuffer)) td.outputBuffer = [];
  if (typeof td.outputBufferSize !== 'number') td.outputBufferSize = 0;
  if (typeof td.outputCursor !== 'number') td.outputCursor = 0;

  const cursor = td.outputCursor + 1;
  td.outputCursor = cursor;
  const entry = { cursor, ts: Date.now(), text: clean };
  td.outputBuffer.push(entry);
  td.outputBufferSize += clean.length;

  while (td.outputBufferSize > maxBytes && td.outputBuffer.length > 1) {
    const dropped = td.outputBuffer.shift();
    td.outputBufferSize -= (dropped.text || '').length;
  }
}

/** How many chat messages a tab keeps for `tab_read_output`, the newest. */
const CHAT_LOG_MAX = 500;

/**
 * How much of one message's text the log keeps. The 500 above counts
 * entries, not bytes, so without this one pasted log or one long answer
 * would sit in memory for the life of the tab, and come back whole in
 * every `tab_read_output` that reaches it.
 */
const CHAT_ENTRY_MAX = 16 * 1024;

/** A message's text as the log keeps it: whole up to CHAT_ENTRY_MAX, then cut with a marker saying so. */
function capChatText(text) {
  if (text.length <= CHAT_ENTRY_MAX) return text;
  let end = CHAT_ENTRY_MAX;
  // Never split a surrogate pair: half an emoji is not a character.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}
[truncated: ${text.length - end} more characters not kept]`;
}

/**
 * Append a structured chat message to the in-memory log of a terminal.
 * @param {Object} td Terminal entry data.
 * @param {{ role: string, content: string, tokensUsed?: number }} msg
 */
function appendChatMessage(td, msg) {
  if (!td || !msg) return;
  if (!Array.isArray(td.chatMessages)) td.chatMessages = [];
  const cursor = (td.outputCursor || 0) + 1;
  td.outputCursor = cursor;
  td.chatMessages.push({
    cursor,
    ts: msg.ts || Date.now(),
    role: msg.role || 'assistant',
    content: capChatText(typeof msg.content === 'string' ? msg.content : String(msg.content ?? '')),
    ...(typeof msg.tokensUsed === 'number' ? { tokensUsed: msg.tokensUsed } : {}),
  });
  if (td.chatMessages.length > CHAT_LOG_MAX) td.chatMessages.splice(0, td.chatMessages.length - CHAT_LOG_MAX);
}

/** The text an SDK message frame holds: its text blocks, joined; '' when it has none. */
function chatTextOf(message) {
  const content = message?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

/**
 * What a chat tab said or was told, logged for `tab_read_output` and for
 * `tab_status`'s `lastMessageRole`. Both read the tab and nothing filled
 * them: an agent reading another chat tab got `messages: []` whatever had
 * been said in it, and had to look for the work elsewhere (git, the pull
 * request). ChatView calls this with what is sent, what the main thread
 * answers, and a restored tab's history. Empty text is not a message.
 * @param {any} id the tab's terminal id
 * @param {{ role: 'user'|'assistant', content: string, tokensUsed?: number }} msg
 */
function logChatMessage(id, msg) {
  const td = id != null ? getTerminal(id) : null;
  const content = typeof msg?.content === 'string' ? msg.content.trim() : '';
  if (!td || !content) return;
  appendChatMessage(td, { ...msg, content });
  td.lastMessageRole = msg.role || 'assistant';
}

/**
 * A restored tab's conversation so far, put in its log ahead of anything
 * the tab was told or answered since it opened. The history fetch answers
 * after the tab is up, so a `tab_send` can land first; appending the
 * history then would put the past after the present.
 *
 * The cursors are dealt again in the log's new order, so they keep
 * increasing down the list (a reader streams by cursor). A reader that
 * already read those newer entries, inside that short window, gets them
 * once more after the history: a repeat, never a gap.
 *
 * The transcript may already hold the first of those newer messages, if the
 * CLI wrote it before the history was read; that copy is dropped.
 * @param {any} id the tab's terminal id
 * @param {Array<{ role: 'user'|'assistant', content: string }>} msgs oldest first
 * @param {number} [at] when the conversation last moved: it is no news of today
 */
function seedChatMessages(id, msgs, at) {
  const td = id != null ? getTerminal(id) : null;
  if (!td || !Array.isArray(msgs)) return;
  const history = msgs
    .map(m => ({ role: m?.role, content: typeof m?.content === 'string' ? m.content.trim() : '' }))
    .filter(m => m.content);
  // Nothing to put ahead: the cursors a reader already holds stay valid.
  if (!history.length) return;
  const newer = Array.isArray(td.chatMessages) ? td.chatMessages : [];
  td.chatMessages = [];
  for (const m of history) appendChatMessage(td, at ? { ...m, ts: at } : m);
  const last = td.chatMessages[td.chatMessages.length - 1];
  const first = newer[0];
  if (last && first && last.role === first.role && last.content === first.content) td.chatMessages.pop();
  for (const entry of newer) {
    const cursor = (td.outputCursor || 0) + 1;
    td.outputCursor = cursor;
    td.chatMessages.push({ ...entry, cursor });
  }
  if (td.chatMessages.length > CHAT_LOG_MAX) td.chatMessages.splice(0, td.chatMessages.length - CHAT_LOG_MAX);
  const tail = td.chatMessages[td.chatMessages.length - 1];
  if (tail) td.lastMessageRole = tail.role;
}

/**
 * Get terminals for a specific project
 * @param {number} projectIndex
 * @returns {Array}
 */
function getTerminalsForProject(projectIndex) {
  const results = [];
  const terminals = terminalsState.get().terminals;
  terminals.forEach((term, id) => {
    if (term.projectIndex === projectIndex) {
      results.push({ id, ...term });
    }
  });
  return results;
}

/**
 * Kill all terminals for a project
 * @param {number} projectIndex
 * @param {Function} killCallback - Function to call for each terminal to kill
 * @param {{ closedBy?: string }} [opts] - Why, for each tab's trace (see removeTerminal).
 */
function killTerminalsForProject(projectIndex, killCallback, { closedBy = 'unknown' } = {}) {
  const terminals = terminalsState.get().terminals;
  terminals.forEach((term, id) => {
    if (term.projectIndex === projectIndex) {
      if (killCallback) killCallback(id);
      removeTerminal(id, { closedBy });
    }
  });
}

/**
 * Clear all terminals
 * @param {Function} killCallback - Function to call for each terminal to kill
 * @param {{ closedBy?: string }} [opts] - Why, for each tab's trace (see removeTerminal).
 */
function clearAllTerminals(killCallback, { closedBy = 'unknown' } = {}) {
  const terminals = terminalsState.get().terminals;
  terminals.forEach((term, id) => {
    if (killCallback) killCallback(id);
    recordClosedTab(term, closedBy);
  });
  terminalsState.set({
    terminals: new Map(),
    activeTerminal: null
  });
}

module.exports = {
  terminalsState,
  getTerminals,
  getTerminal,
  getActiveTerminal,
  addTerminal,
  updateTerminal,
  removeTerminal,
  setActiveTerminal,
  setDetailTerminal,
  getDetailTerminal,
  countTerminalsForProject,
  getTerminalStatsForProject,
  getTerminalsForProject,
  killTerminalsForProject,
  clearAllTerminals,
  // MCP tab orchestration helpers
  generateTabId,
  stripAnsi,
  getTerminalByTabId,
  updateTerminalByTabId,
  touchTerminalActivity,
  deriveTabStatus,
  SEND_GRACE_MS,
  markTabSend,
  clearTabSend,
  tabWaitMatches,
  CLOSED_TAB_TTL_MS,
  getClosedTab,
  getClosedTabs,
  clearClosedTabs,
  waitForTabStatus,
  waitForAnyTabStatus,
  appendTerminalOutput,
  appendChatMessage,
  chatTextOf,
  logChatMessage,
  seedChatMessages,
  CHAT_ENTRY_MAX,
};
