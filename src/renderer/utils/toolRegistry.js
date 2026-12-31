/**
 * Central tool registry — single source of truth for Claude Agent SDK tools.
 *
 * Every tool is described by its category, icon, display-info extractor
 * (what to show in a compact card header), and friendliness flag.
 *
 * Consumers: ChatView (chat cards, perm cards, subagent mini-tools),
 * SessionReplayPanel (timeline icons, param rows), TerminalManager
 * (autocomplete), SettingsPanel (permission lists).
 */

const { t } = require('../i18n');
const { RESUME_REASON_TIPS, durationOf } = require('../services/BackgroundTaskReconciler');

/**
 * Translate with an English literal fallback.
 *
 * Locale files are updated separately from this module; until a key lands in
 * `en.json` / `fr.json` / `es.json` / `id.json`, `t()` returns the raw dot-path, which
 * would render "chat.tools.stopTask" inside a tool card. `tr()` falls back to
 * the English literal in that case, so a missing key degrades to readable
 * English instead of a key path.
 */
function tr(key, fallback, params) {
  const value = t(key, params || {});
  if (value === key) {
    // Unresolved: interpolate the fallback ourselves so params still apply.
    if (!params) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? params[k] : m));
  }
  return value;
}

// ── Shared SVG icons ──────────────────────────────────────────────────────
const ICONS = {
  file:     '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm4 18H6V4h7v5h5v11z"/></svg>',
  edit:     '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>',
  terminal: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v12zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z"/></svg>',
  search:   '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>',
  web:      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>',
  agent:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/></svg>',
  question: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 17h-2v-2h2v2zm2.07-7.75l-.9.92C13.45 12.9 13 13.5 13 15h-2v-.5c0-1.1.45-2.1 1.17-2.83l1.24-1.26c.37-.36.59-.86.59-1.41 0-1.1-.9-2-2-2s-2 .9-2 2H8c0-2.21 1.79-4 4-4s4 1.79 4 4c0 .88-.36 1.68-.93 2.25z"/></svg>',
  plan:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/></svg>',
  clock:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  hourglass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 2.5h14M5 21.5h14"/><path d="M7 2.5v3.7a2 2 0 0 0 .6 1.4L12 12l4.4-4.4a2 2 0 0 0 .6-1.4V2.5"/><path d="M7 21.5v-3.7a2 2 0 0 1 .6-1.4L12 12l4.4 4.4a2 2 0 0 1 .6 1.4v3.7"/></svg>',
  bell:     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>',
  branch:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 01-9 9"/></svg>',
  activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  skill:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  generic:  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z"/></svg>',
};

// Ids tell two calls apart to a machine only
const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$|^[0-9a-f]{16,}$/i;

/** The first readable text of an input no rule knows, so an MCP call says something. */
function firstWords(input) {
  return Object.values(input).find(v => typeof v === 'string' && v.trim() && !OPAQUE_ID.test(v)) || '';
}

// ── Detail extractors ─────────────────────────────────────────────────────
const detailFns = {
  filePath:       (i) => i.file_path || i.path || '',
  bash:           (i) => i.command || '',
  pattern:        (i) => i.pattern || '',
  agent:          (i) => i.description || i.subagent_type || '',
  wakeup:         (i) => {
    const s = i.delaySeconds;
    const pretty = s != null ? (s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`) : '';
    return [pretty, i.reason].filter(Boolean).join(' — ');
  },
  cronCreate:     (i) => i.cron || i.schedule || '',
  cronId:         (i) => i.id || i.name || '',
  worktree:       (i) => i.path || i.name || i.action || i.branch || '',
  notification:   (i) => i.title || i.message || '',
  bgTask:         (i) => i.task_id || i.shell_id || i.taskId || i.command || '',
  query:          (i) => i.query || '',
  skill:          (i) => i.skill || i.name || '',
  url:            (i) => i.url || '',
  generic:        (i) => i.file_path || i.path || i.command || i.query || i.description || i.title || i.name || firstWords(i),
};

// ── Specialized card renderers ───────────────────────────────────────────
// Return a full HTML string to replace the generic tool card, or null to
// fall back to the generic card. Called on content_block_stop once the
// tool input JSON has fully arrived.

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function formatDuration(secs) {
  if (secs == null || !isFinite(secs)) return '';
  const s = Math.max(0, Math.round(secs));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mr = m % 60;
  return mr ? `${h}h ${mr}m` : `${h}h`;
}

// ── Background task store (Monitor / TaskOutput / TaskStop / bg Bash) ───
// Shared across tool calls so cards for the same taskId stay in sync.
//
// Retention caps. A long-running background task streams thousands of chunks;
// without these the store grew without bound and every chunk re-copied the
// whole array (O(n²)) just to render a 10-line tail.
const MAX_OUTPUT_CHUNKS = 500;          // retained chunks per task
const MAX_OUTPUT_CHARS = 64 * 1024;     // retained characters per task
const MAX_TRACKED_TASKS = 100;          // retained tasks in _map
const OUTPUT_TAIL_LINES = 10;           // lines actually shown on the card

const TERMINAL_STATUSES = new Set(['stopped', 'done', 'completed', 'failed', 'killed']);

const bgTaskStore = {
  _map: new Map(),
  _subs: new Set(),
  get(taskId) {
    return this._map.get(taskId) || null;
  },
  all() {
    return Array.from(this._map.values());
  },
  /** Evict old tasks so a long session cannot grow _map forever. */
  _prune() {
    if (this._map.size < MAX_TRACKED_TASKS) return;
    // Finished tasks first, oldest-inserted first (Map preserves insertion order).
    for (const [key, state] of this._map) {
      if (this._map.size < MAX_TRACKED_TASKS) break;
      if (state && TERMINAL_STATUSES.has(state.status)) this._map.delete(key);
    }
    while (this._map.size >= MAX_TRACKED_TASKS) {
      const oldest = this._map.keys().next();
      if (oldest.done) break;
      this._map.delete(oldest.value);
    }
  },
  update(taskId, patch) {
    if (!taskId) return null;
    let current = this._map.get(taskId);
    if (!current) {
      this._prune();
      current = {
        taskId,
        outputs: [],
        outputChars: 0,
        droppedChunks: 0,
        status: 'running',
        startedAt: Date.now(),
      };
    }
    const next = { ...current, ...patch };
    if (patch && typeof patch.output === 'string' && patch.output.length) {
      // Append in place: re-allocating the array per streamed chunk is what
      // made this O(n²). `next` shares the array with `current` on purpose.
      const outputs = current.outputs || [];
      outputs.push(patch.output);
      let chars = (current.outputChars || 0) + patch.output.length;
      let dropped = current.droppedChunks || 0;
      while (outputs.length > MAX_OUTPUT_CHUNKS
        || (chars > MAX_OUTPUT_CHARS && outputs.length > 1)) {
        chars -= outputs.shift().length;
        dropped++;
      }
      next.outputs = outputs;
      next.outputChars = chars;
      next.droppedChunks = dropped;
      delete next.output;
    }
    this._map.set(taskId, next);
    this._subs.forEach((fn) => { try { fn(taskId, next); } catch (_) { /* ignore */ } });
    return next;
  },
  subscribe(fn) {
    this._subs.add(fn);
    return () => this._subs.delete(fn);
  },
};

// Tiny copy button (delegated click handler lives in ChatView).
// Uses data-copy attribute carrying base64-encoded payload to avoid
// HTML escaping issues in multi-line outputs.
function copyBtn(text, label) {
  if (!text) return '';
  let b64 = '';
  try {
    b64 = (typeof window !== 'undefined' && window.btoa)
      ? window.btoa(unescape(encodeURIComponent(String(text))))
      : '';
  } catch (_) { b64 = ''; }
  const title = label || tr('chat.tools.copy', 'Copy');
  return `<button type="button" class="chat-copy-btn" data-copy-b64="${b64}" title="${escHtml(title)}" aria-label="${escHtml(title)}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="12" height="12"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>
  </button>`;
}

function formatTaskIdShort(taskId) {
  if (!taskId) return '';
  const s = String(taskId);
  return s.length > 12 ? s.slice(0, 8) + '…' : s;
}

/**
 * Last `max` lines across a list of output chunks, walking backwards.
 *
 * Equivalent to `chunks.join('\n').split('\n').slice(-max).join('\n')` but it
 * never materialises the full transcript — the old version joined potentially
 * megabytes of buffered output just to display ~10 lines.
 */
function tailLines(chunks, max) {
  if (!chunks || !chunks.length) return '';
  const out = [];
  for (let i = chunks.length - 1; i >= 0 && out.length < max; i--) {
    const lines = String(chunks[i]).split('\n');
    for (let j = lines.length - 1; j >= 0 && out.length < max; j--) {
      out.push(lines[j]);
    }
  }
  return out.reverse().join('\n');
}

const BG_ACTION_LABELS = {
  TaskOutput: () => tr('chat.tools.bgFetchOutput', 'Fetch output'),
  TaskStop: () => tr('chat.tools.bgStopTask', 'Stop task'),
  Monitor: () => tr('chat.tools.bgMonitor', 'Monitor'),
};

function renderBgTaskCard(toolName, input, overrideState) {
  const taskId = (input && (input.task_id || input.shell_id)) || '';
  const state = overrideState || bgTaskStore.get(taskId) || {};
  const command = state.command || '';
  const status = state.status || 'running';
  const actionLabelFn = BG_ACTION_LABELS[toolName];
  const action = actionLabelFn ? actionLabelFn() : (toolName || tr('chat.tools.bgTask', 'Background task'));

  // Only the visible tail is materialised — the full buffer is never joined
  // just to render the card.
  const chunks = state.outputs || [];
  const tail = tailLines(chunks, OUTPUT_TAIL_LINES);
  const outputHtml = tail
    ? `<pre class="chat-bgtask-output">${escHtml(tail)}</pre>`
    : '';

  const isTerminal = TERMINAL_STATUSES.has(state.status);
  // A resumed process closed the task itself: say so, since "stopped" alone
  // reads as if someone pressed Stop.
  const resumeTip = isTerminal && state.resumeReason && RESUME_REASON_TIPS[state.resumeReason];
  const stoppedInfo = resumeTip
    ? `<span class="chat-bgtask-meta chat-bgtask-resume" title="${escHtml(tr(resumeTip, ''))}">${escHtml(tr('tasks.closedAtResume', 'closed on resume'))}</span>`
    : state.stoppedAt
      ? `<span class="chat-bgtask-meta">${escHtml(tr('chat.tools.bgStopped', 'stopped'))}</span>`
      : isTerminal
        ? `<span class="chat-bgtask-meta">${escHtml(state.status)}</span>`
        : '';

  const stopLabel = tr('chat.tools.bgStopTask', 'Stop task');
  const stopShort = tr('chat.tools.bgStopShort', 'Stop');
  const stopBtn = (taskId && !isTerminal)
    ? `<button type="button" class="chat-bgtask-stop-btn" data-stop-task-id="${escHtml(taskId)}" title="${escHtml(stopLabel)}" aria-label="${escHtml(stopLabel)}">
        <svg viewBox="0 0 24 24" fill="currentColor" width="11" height="11"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>
        <span>${escHtml(stopShort)}</span>
      </button>`
    : '';

  // Live meta row: elapsed + last tool name + usage tokens. Once a shell task
  // has ended, the CLI's own measure of its command (duration_ms) replaces
  // the last elapsed tick, which stops wherever the progress feed stopped.
  const ranMs = isTerminal ? durationOf(state) : null;
  const elapsed = ranMs !== null ? ranMs / 1000 : Number(state.elapsedSeconds);
  const metaParts = [];
  if (Number.isFinite(elapsed) && elapsed > 0) metaParts.push(`⏱ ${formatDuration(elapsed)}`);
  if (state.lastToolName) metaParts.push(`· ${state.lastToolName}`);
  if (state.usage && state.usage.total_tokens) {
    metaParts.push(`· ${tr('chat.tools.tokens', '{count} tok', { count: state.usage.total_tokens })}`);
  }
  const metaHtml = metaParts.length
    ? `<div class="chat-bgtask-live-meta">${metaParts.map(escHtml).join(' ')}</div>`
    : '';

  const descHtml = state.description
    ? `<div class="chat-bgtask-desc">${escHtml(state.description)}</div>`
    : '';

  const summaryHtml = state.summary
    ? `<div class="chat-bgtask-summary">${escHtml(state.summary)}</div>`
    : '';

  const errorHtml = state.error
    ? `<div class="chat-bgtask-error">${escHtml(state.error)}</div>`
    : '';

  const cmdHtml = command
    ? `<div class="chat-bgtask-cmd" title="${escHtml(command)}"><code>${escHtml(command.slice(0, 140))}${command.length > 140 ? '…' : ''}</code>${copyBtn(command, tr('chat.tools.copyCommand', 'Copy command'))}</div>`
    : '';

  // Copy payload is the retained buffer only (capped by MAX_OUTPUT_CHARS),
  // so this join can no longer be megabytes wide.
  const truncatedNote = state.droppedChunks
    ? `<span class="chat-bgtask-meta">${escHtml(tr('chat.tools.outputTruncated', 'older output dropped'))}</span>`
    : '';
  const outputHeader = chunks.length
    ? `<div class="chat-bgtask-output-header">
        <span>${escHtml(tr('chat.tools.outputTail', 'output (tail)'))}</span>
        ${truncatedNote}
        ${copyBtn(chunks.join('\n'), tr('chat.tools.copyOutput', 'Copy full output'))}
      </div>`
    : '';

  return `
    <div class="chat-special-card chat-bgtask-card chat-bgtask-card--${escHtml(status)}" data-bg-task-id="${escHtml(taskId)}" data-bg-tool="${escHtml(toolName)}">
      <div class="chat-special-icon">${ICONS.activity}</div>
      <div class="chat-special-body">
        <div class="chat-special-title">
          <span class="chat-bgtask-action">${escHtml(action)}</span>
          ${taskId ? `<code class="chat-bgtask-id" title="${escHtml(taskId)}">${escHtml(formatTaskIdShort(taskId))}</code>` : ''}
          <span class="chat-bgtask-status chat-bgtask-status--${escHtml(status)}">${escHtml(status)}</span>
          ${stoppedInfo}
          ${stopBtn}
        </div>
        ${descHtml}
        ${metaHtml}
        ${summaryHtml}
        ${errorHtml}
        ${cmdHtml}
        ${outputHeader}
        ${outputHtml}
      </div>
    </div>
  `;
}

// ── A message this session sends another (tab_send) ──────────────────────
// Drawn as the message it is, in the frame the receiving chat uses
// (chat/sessionMessages.js), rather than as a "Tab Send" card naming neither
// the tab nor what it was sent.

/** The open tab a tab_send went to, by name, while it is still open. */
function openTabName(tabId) {
  try {
    return require('../state/terminals.state').getTerminalByTabId(tabId)?.data?.name || '';
  } catch (e) { return ''; }
}

function tabSendHtml(input, { to = '', error = '' } = {}) {
  const { sentHtml } = require('../ui/components/chat/sessionMessages');
  return sentHtml({ to: to || openTabName(input.tabId), text: input.content, error }, {
    escapeHtml: escHtml,
    renderMarkdown: (text) => require('../services/MarkdownRenderer').render(text),
    t,
  });
}

/**
 * tab_send's card once its answer is in: named after the answer, which names
 * the tab even once it has closed, and marked when nothing went.
 */
function tabSendResultHtml(output, input) {
  const { sentToName } = require('../ui/components/chat/sessionMessages');
  const text = typeof output === 'string' ? output.trim() : '';
  const went = !text || text.startsWith('Sent to ');
  return tabSendHtml(input || {}, { to: sentToName(text), error: went ? '' : text });
}

const renderers = {
  TabSend(input) { return tabSendHtml(input || {}); },

  // A session putting itself on hold until a date (shared/session-wait.js):
  // the date it asked for, the user's way, and why. The banner above the
  // composer (chat/waitBanner.js) is where it is changed or lifted.
  SessionWaitUntil(input) {
    const { parseWaitDate } = require('../../shared/session-wait');
    const { waitDateLabel } = require('../ui/components/terminal/sessionWait');
    const date = parseWaitDate(input.until || '');
    const label = date ? waitDateLabel(date) : String(input.until || '');
    const reason = input.reason || '';
    return `
      <div class="chat-special-card chat-wait-until-card">
        <div class="chat-special-icon">${ICONS.hourglass}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">${escHtml(tr('sessionWait.until', 'Waits until {date}', { date: label }))}</div>
          ${reason ? `<div class="chat-special-desc">${escHtml(reason)}</div>` : ''}
        </div>
      </div>
    `;
  },

  ScheduleWakeup(input) {
    const delay = Number(input.delaySeconds) || 0;
    const wakeAt = Date.now() + delay * 1000;
    const reason = input.reason || '';
    return `
      <div class="chat-special-card chat-wakeup-card" data-wakeup-at="${wakeAt}">
        <div class="chat-special-icon">${ICONS.clock}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">
            <span class="chat-wakeup-label">${escHtml(tr('chat.tools.wakeupScheduled', 'Wakeup scheduled'))}</span>
            <span class="chat-wakeup-countdown" data-countdown>${escHtml(tr('chat.tools.wakeupIn', 'in {duration}', { duration: formatDuration(delay) }))}</span>
          </div>
          ${reason ? `<div class="chat-special-desc">${escHtml(reason)}</div>` : ''}
        </div>
      </div>
    `;
  },

  CronCreate(input) {
    const cron = input.cron || input.schedule || '';
    const recurring = input.recurring === false
      ? tr('chat.tools.cronOneShot', 'one-shot')
      : tr('chat.tools.cronRecurring', 'recurring');
    const durable = input.durable === true
      ? ` · ${tr('chat.tools.cronDurable', 'durable')}`
      : (input.durable === false ? ` · ${tr('chat.tools.cronSession', 'session')}` : '');
    const fullPrompt = input.prompt || '';
    const promptPreview = fullPrompt.slice(0, 160);
    return `
      <div class="chat-special-card chat-cron-card">
        <div class="chat-special-icon">${ICONS.clock}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">
            <span class="chat-cron-name">${escHtml(tr('chat.tools.cronSchedule', 'Schedule cron'))}</span>
            ${cron ? `<code class="chat-cron-schedule">${escHtml(cron)}</code>` : ''}
            <span class="chat-cronlist-flags">${escHtml(recurring)}${escHtml(durable)}</span>
            ${fullPrompt ? copyBtn(fullPrompt, tr('chat.tools.copyPrompt', 'Copy prompt')) : ''}
          </div>
          ${promptPreview ? `<div class="chat-special-desc">${escHtml(promptPreview)}${fullPrompt.length > 160 ? '…' : ''}</div>` : ''}
        </div>
      </div>
    `;
  },

  EnterWorktree(input) {
    const path = input.path || '';
    const name = input.name || '';
    const label = path
      ? tr('chat.tools.worktreeEnter', 'Enter worktree')
      : tr('chat.tools.worktreeCreate', 'Create worktree');
    return `
      <div class="chat-special-card chat-worktree-card chat-worktree--enter">
        <div class="chat-special-icon">${ICONS.branch}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">
            <span class="chat-worktree-label">${escHtml(label)}</span>
            ${name ? `<span class="chat-worktree-branch">${escHtml(name)}</span>` : ''}
          </div>
          ${path ? `<div class="chat-special-desc" title="${escHtml(path)}">${escHtml(path)}</div>` : ''}
        </div>
      </div>
    `;
  },

  ExitWorktree(input) {
    const action = input.action || '';
    const actionLabel = action === 'remove'
      ? tr('chat.tools.worktreeRemove', 'remove')
      : action === 'keep' ? tr('chat.tools.worktreeKeep', 'keep') : '';
    return `
      <div class="chat-special-card chat-worktree-card chat-worktree--exit">
        <div class="chat-special-icon">${ICONS.branch}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">
            <span class="chat-worktree-label">${escHtml(tr('chat.tools.worktreeExit', 'Exit worktree'))}</span>
            ${actionLabel ? `<span class="chat-worktree-branch">${escHtml(actionLabel)}</span>` : ''}
          </div>
        </div>
      </div>
    `;
  },

  PushNotification(input) {
    const title = input.title || tr('chat.tools.notification', 'Notification');
    const message = input.message || input.body || '';
    const type = input.type && ['info', 'success', 'warning', 'error'].includes(input.type) ? input.type : 'info';
    return `
      <div class="chat-special-card chat-notification-card chat-notification-card--${escHtml(type)}">
        <div class="chat-special-icon">${ICONS.bell}</div>
        <div class="chat-special-body">
          <div class="chat-notification-title">${escHtml(title)}</div>
          ${message ? `<div class="chat-notification-message">${escHtml(message)}</div>` : ''}
        </div>
      </div>
    `;
  },

  Monitor(input)     { return renderBgTaskCard('Monitor', input || {}); },
  TaskOutput(input)  { return renderBgTaskCard('TaskOutput', input || {}); },
  TaskStop(input)    { return renderBgTaskCard('TaskStop', input || {}); },
};

// ── Result-enriched renderers (replace card after tool_result) ──────────
// Called with the parsed tool_result output + original input. Return HTML
// or null to keep the existing card untouched.
const resultRenderers = {
  TabSend: tabSendResultHtml,

  CronList(output, input) {
    let crons = [];
    if (Array.isArray(output)) crons = output;
    else if (output && Array.isArray(output.jobs)) crons = output.jobs;
    else if (output && Array.isArray(output.crons)) crons = output.crons;
    else if (output && Array.isArray(output.items)) crons = output.items;
    if (!crons.length) return null;
    const rows = crons.slice(0, 20).map((c) => {
      const id = c.id || c.name || '';
      const schedule = c.humanSchedule || c.schedule || c.cron || '';
      const cronRaw = c.cron || c.schedule || '';
      const prompt = c.prompt || '';
      const recurring = c.recurring === false
        ? tr('chat.tools.cronOneShot', 'one-shot')
        : tr('chat.tools.cronRecurring', 'recurring');
      const durable = c.durable === false
        ? ` · ${tr('chat.tools.cronSession', 'session')}`
        : (c.durable === true ? ` · ${tr('chat.tools.cronDurable', 'durable')}` : '');
      const promptPreview = prompt ? (prompt.length > 80 ? prompt.slice(0, 80) + '…' : prompt) : '';
      const flagsEnabled = c.enabled === false
        ? tr('chat.tools.cronDisabled', 'disabled')
        : tr('chat.tools.cronEnabled', 'enabled');
      const stateClass = c.enabled === false ? 'chat-cronlist-state--disabled' : 'chat-cronlist-state--enabled';
      return `
        <div class="chat-cronlist-row">
          <div class="chat-cronlist-row-main">
            <code class="chat-cronlist-id" title="${escHtml(id)}">${escHtml(id)}</code>
            ${schedule ? `<span class="chat-cronlist-schedule" title="${escHtml(cronRaw)}">${escHtml(schedule)}</span>` : ''}
            <span class="chat-cronlist-flags">${escHtml(recurring)}${escHtml(durable)}</span>
            <span class="chat-cronlist-state ${stateClass}">${escHtml(flagsEnabled)}</span>
            ${id ? copyBtn(id, tr('chat.tools.copyCronId', 'Copy cron id')) : ''}
          </div>
          ${promptPreview ? `<div class="chat-cronlist-prompt" title="${escHtml(prompt)}">${escHtml(promptPreview)}</div>` : ''}
        </div>
      `;
    }).join('');
    const more = crons.length > 20
      ? `<div class="chat-cronlist-more">${escHtml(tr('chat.tools.cronListMore', '+ {count} more', { count: crons.length - 20 }))}</div>`
      : '';
    const countLabel = crons.length === 1
      ? tr('chat.tools.cronCountOne', '1 cron', { count: 1 })
      : tr('chat.tools.cronCountMany', '{count} crons', { count: crons.length });
    return `
      <div class="chat-special-card chat-cron-card chat-cronlist-card">
        <div class="chat-special-icon">${ICONS.clock}</div>
        <div class="chat-special-body">
          <div class="chat-special-title">
            <span>${escHtml(tr('chat.tools.cronList', 'Cron list'))}</span>
            <span class="chat-bgtask-meta">${escHtml(countLabel)}</span>
          </div>
          <div class="chat-cronlist-rows">${rows}${more}</div>
        </div>
      </div>
    `;
  },
};

// ── Tool definitions ─────────────────────────────────────────────────────
// { category, icon, detail, friendly?, render? }
// friendly = tool has a nicely-structured session-replay card
// render  = custom HTML renderer for the chat card (replaces generic card)
const TOOL_DEFS = {
  // File
  Read:              { category: 'file',     icon: ICONS.file,     detail: detailFns.filePath, friendly: true },
  Write:             { category: 'file',     icon: ICONS.edit,     detail: detailFns.filePath, friendly: true },
  Edit:              { category: 'file',     icon: ICONS.edit,     detail: detailFns.filePath, friendly: true },
  MultiEdit:         { category: 'file',     icon: ICONS.edit,     detail: detailFns.filePath, friendly: true },
  NotebookEdit:      { category: 'file',     icon: ICONS.edit,     detail: detailFns.filePath, friendly: true },

  // Terminal
  Bash:              { category: 'terminal', icon: ICONS.terminal, detail: detailFns.bash,     friendly: true },

  // Search
  Glob:              { category: 'search',   icon: ICONS.search,   detail: detailFns.pattern,  friendly: true },
  Grep:              { category: 'search',   icon: ICONS.search,   detail: detailFns.pattern,  friendly: true },

  // Web
  WebFetch:          { category: 'web',      icon: ICONS.web,      detail: detailFns.url,      friendly: true },
  WebSearch:         { category: 'web',      icon: ICONS.web,      detail: detailFns.query,    friendly: true },

  // Agent / subagent
  Task:              { category: 'agent',    icon: ICONS.agent,    detail: detailFns.agent,    friendly: true },
  Agent:             { category: 'agent',    icon: ICONS.agent,    detail: detailFns.agent,    friendly: true },

  // Plan / interaction
  AskUserQuestion:   { category: 'plan',     icon: ICONS.question, detail: (i) => i.question || '', friendly: true },
  EnterPlanMode:     { category: 'plan',     icon: ICONS.plan,     detail: () => '' },
  ExitPlanMode:      { category: 'plan',     icon: ICONS.plan,     detail: () => '' },
  TodoWrite:         { category: 'plan',     icon: ICONS.plan,     detail: () => '', friendly: true },
  TaskCreate:        { category: 'plan',     icon: ICONS.plan,     detail: (i) => i.subject || i.description || '', friendly: true },
  TaskUpdate:        { category: 'plan',     icon: ICONS.plan,     detail: (i) => i.subject || i.activeForm || i.status || '', friendly: true },
  TaskGet:           { category: 'plan',     icon: ICONS.plan,     detail: (i) => i.taskId || '', friendly: true },
  TaskList:          { category: 'plan',     icon: ICONS.plan,     detail: () => '', friendly: true },

  // Schedule
  ScheduleWakeup:    { category: 'schedule', icon: ICONS.clock,    detail: detailFns.wakeup,     render: renderers.ScheduleWakeup },
  CronCreate:        { category: 'schedule', icon: ICONS.clock,    detail: detailFns.cronCreate, render: renderers.CronCreate },
  CronDelete:        { category: 'schedule', icon: ICONS.clock,    detail: detailFns.cronId },
  CronList:          { category: 'schedule', icon: ICONS.clock,    detail: () => '', renderResult: resultRenderers.CronList },

  // Worktree
  EnterWorktree:     { category: 'worktree', icon: ICONS.branch,   detail: detailFns.worktree,   render: renderers.EnterWorktree },
  ExitWorktree:      { category: 'worktree', icon: ICONS.branch,   detail: detailFns.worktree,   render: renderers.ExitWorktree },

  // Background tasks
  Monitor:           { category: 'bgtask',   icon: ICONS.activity, detail: detailFns.bgTask, render: renderers.Monitor },
  TaskOutput:        { category: 'bgtask',   icon: ICONS.activity, detail: detailFns.bgTask, render: renderers.TaskOutput },
  TaskStop:          { category: 'bgtask',   icon: ICONS.activity, detail: detailFns.bgTask, render: renderers.TaskStop },

  // Notifications
  PushNotification:  { category: 'notify',   icon: ICONS.bell,     detail: detailFns.notification, render: renderers.PushNotification },
  // MCP notification tool shipped by Claude Terminal — reuse the same card.
  'mcp__claude-terminal__notification_send': {
    category: 'notify', icon: ICONS.bell, detail: detailFns.notification, render: renderers.PushNotification,
  },
  'mcp__claude-terminal__session_wait_until': {
    category: 'notify', icon: ICONS.hourglass, render: renderers.SessionWaitUntil,
  },

  // A message to another session: drawn as one (chat/sessionMessages.js sentHtml).
  'mcp__claude-terminal__tab_send': {
    category: 'other', icon: ICONS.generic, detail: (i) => i.content || '',
    render: renderers.TabSend, renderResult: resultRenderers.TabSend,
  },

  // Skills / discovery
  Skill:             { category: 'skill',    icon: ICONS.skill,    detail: detailFns.skill },
  ToolSearch:        { category: 'skill',    icon: ICONS.skill,    detail: detailFns.query },

  // MCP discovery
  ListMcpResourcesTool: { category: 'other', icon: ICONS.generic,  detail: () => '' },
  ReadMcpResourceTool:  { category: 'other', icon: ICONS.generic,  detail: detailFns.url },
  // Re-queries a connected MCP server's tool list without reconnecting (SDK 0.3.226+)
  RefreshMcpTools:      { category: 'other', icon: ICONS.generic,  detail: (i) => i.server || '' },

  // Feedback / skill discovery (SDK 0.3.226+)
  SendFeedback:         { category: 'notify', icon: ICONS.bell,     detail: (i) => i.type || '' },
  ProposeSkills:        { category: 'skill',  icon: ICONS.skill,    detail: detailFns.skill },
};

// ── Category → RGB (for border-left / chips) ─────────────────────────────
const CATEGORY_COLORS = {
  file:     '34,197,94',
  terminal: '245,158,11',
  search:   '167,139,250',
  web:      '6,182,212',
  agent:    '249,115,22',
  plan:     '217,119,6',
  schedule: '236,72,153',
  worktree: '139,92,246',
  bgtask:   '14,165,233',
  notify:   '250,204,21',
  skill:    '251,191,36',
  other:    '100,100,110',
};

// ── Public API ───────────────────────────────────────────────────────────

function getToolDef(toolName) {
  return TOOL_DEFS[toolName] || null;
}

function getToolCategory(toolName) {
  const def = TOOL_DEFS[toolName];
  if (def) return def.category;
  if (typeof toolName === 'string' && toolName.startsWith('mcp__')) return 'mcp';
  return 'other';
}

function getCategoryColor(cat) {
  return CATEGORY_COLORS[cat] || CATEGORY_COLORS.other;
}

function getToolIcon(toolName) {
  const def = TOOL_DEFS[toolName];
  if (def) return def.icon;
  return ICONS.generic;
}

function getToolDisplayInfo(toolName, input) {
  if (!input) return '';
  const def = TOOL_DEFS[toolName];
  if (def && typeof def.detail === 'function') {
    try { return def.detail(input) || ''; } catch (_) { return ''; }
  }
  // MCP or unknown tool → best-effort generic fallback
  return detailFns.generic(input) || '';
}

function isFriendlyTool(toolName) {
  const def = TOOL_DEFS[toolName];
  return !!(def && def.friendly);
}

function hasCustomRenderer(toolName) {
  const def = TOOL_DEFS[toolName];
  return !!(def && typeof def.render === 'function');
}

function renderToolCardHtml(toolName, input) {
  const def = TOOL_DEFS[toolName];
  if (!def || typeof def.render !== 'function') return null;
  try { return def.render(input || {}); } catch (_) { return null; }
}

function hasResultRenderer(toolName) {
  const def = TOOL_DEFS[toolName];
  return !!(def && typeof def.renderResult === 'function');
}

function renderToolResultHtml(toolName, output, input) {
  const def = TOOL_DEFS[toolName];
  if (!def || typeof def.renderResult !== 'function') return null;
  try { return def.renderResult(output, input || {}); } catch (_) { return null; }
}

function escapeHtmlMinimal(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/**
 * Pretty tool-name for display (handles MCP namespace: `mcp__server__tool`).
 * Returns HTML (caller should NOT re-escape).
 */
function formatToolName(toolName) {
  if (!toolName) return '';
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    const server = parts[1] || 'mcp';
    const rawTool = parts.slice(2).join('_');
    const prettyTool = rawTool
      .split('_')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return `<span class="chat-tool-mcp-badge" title="MCP · ${escapeHtmlMinimal(server)}">${escapeHtmlMinimal(server)}</span><span class="chat-tool-name-text">${escapeHtmlMinimal(prettyTool || rawTool)}</span>`;
  }
  return `<span class="chat-tool-name-text">${escapeHtmlMinimal(toolName)}</span>`;
}

// Built-in tools list for settings/autocomplete (stable, ordered)
const BUILTIN_TOOLS = Object.keys(TOOL_DEFS);

module.exports = {
  TOOL_DEFS,
  CATEGORY_COLORS,
  BUILTIN_TOOLS,
  getToolDef,
  getToolCategory,
  getCategoryColor,
  getToolIcon,
  getToolDisplayInfo,
  isFriendlyTool,
  hasCustomRenderer,
  renderToolCardHtml,
  hasResultRenderer,
  renderToolResultHtml,
  renderBgTaskCard,
  bgTaskStore,
  formatToolName,
  formatDuration,
};
