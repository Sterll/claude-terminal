/**
 * What a topic's session reports to its pilot, written short and drawn short.
 *
 * A report (services/PilotReports.js: work landed, work ready, a question for
 * the user, work found outside the session's own) becomes a user message in
 * the pilot's conversation. The pilot re-reads it on every turn after, for as
 * long as it lives, and the user scrolls past it. So a report carries only
 * what the pilot acts on, in a tag the chat recognises:
 *
 *   <pilot-report kind="done" from="Fix the export" tab="t-12" title="Export is live">
 *   PR: https://github.com/acme/web/pull/41
 *   Proof: merge 1a2b3c4, deploy run 1234 green
 *   Unblocks the import.
 *   Check it against the topic's plan and start what comes next; ...
 *   </pilot-report>
 *
 * and the chat folds it to one line (what kind, from whom, its title) that
 * opens on a click, live and when the transcript is replayed. It is the
 * sibling of what one session writes another (chat/sessionMessages.js): the
 * same frame and the same classes, an accent rule rather than a blue one, and
 * folded rather than open, since a report is read on demand where a message
 * is the instruction.
 *
 * Several reports in one message (the ones held while the pilot waited on
 * the user go together) fold into one line of their own from three on: how
 * many, from whom when they share a sender, and how many of each kind.
 *
 * Pure, apart from the markdown and translation functions it is handed.
 */

'use strict';

const TAG = 'pilot-report';

/** The kind as the pilot reads it, from the kind PilotReports files. */
const KIND_NAMES = { done: 'done', ready: 'ready', question: 'question', report: 'found-work' };
const KIND_OF = Object.fromEntries(Object.entries(KIND_NAMES).map(([k, v]) => [v, k]));

/*
 * A report's own tag, or a session message's, wherever it appears in what a
 * session wrote: a `<` or an escaped `&lt;` (any depth of `&amp;`) right
 * before `pilot-report`, `session-message` or their closing forms, in any
 * case, with spaces in between. Left as it is, a body holding
 * `</pilot-report>` would close the frame early and what follows would read
 * as the user's own words, to the pilot and in the chat; a body holding a
 * whole frame would arrive from whoever it names.
 */
const TAGS = `(?:${TAG}|session-message)`;
const TAG_START = new RegExp(`(<|&(?:amp;)*lt;)(?=\\s*\\/?\\s*${TAGS})`, 'gi');
const ESCAPED_TAG_START = new RegExp(`&((?:amp;)*)lt;(?=\\s*\\/?\\s*${TAGS})`, 'gi');

/**
 * What a session wrote, with every opening or closing frame tag in it turned
 * into `&lt;pilot-report` / `&lt;session-message`, so no tag of its own can
 * open or close a frame. An escape already there gets one more `amp;`, which
 * keeps it apart from the ones added here: `unneutralise` gives back exactly
 * what was written.
 */
const neutralise = (s) => String(s).replace(TAG_START, (m) => (m === '<' ? '&lt;' : `&amp;${m.slice(1)}`));
const unneutralise = (s) => String(s).replace(ESCAPED_TAG_START, (_, amps) => (amps ? `&${amps.slice(4)}lt;` : '<'));

/** An attribute value: one line, no double quote to close it early, no tag of its own. */
const attr = (v) => neutralise(String(v || '').replace(/"/g, '\'').replace(/\s+/g, ' ').trim());

/**
 * A report, as the pilot reads it.
 * @param {{ kind: string, from: string, tab?: string, title?: string, lines: string[] }} report
 * @returns {string}
 */
function formatReport({ kind, from, tab = '', title = '', lines = [] }) {
  const attrs = [`kind="${KIND_NAMES[kind] || KIND_NAMES.report}"`, `from="${attr(from)}"`];
  if (tab) attrs.push(`tab="${attr(tab)}"`);
  if (title) attrs.push(`title="${attr(title)}"`);
  return [`<${TAG} ${attrs.join(' ')}>`, ...lines.filter(Boolean).map(neutralise), `</${TAG}>`].join('\n');
}

// Attributes are read quote by quote: a tab may be called "Export -> CSV".
const BLOCK = new RegExp(`<${TAG} ((?:[^>"\\n]|"[^"\\n]*")*)>\\n([\\s\\S]*?)\\n?</${TAG}>`, 'g');

function attrsOf(s) {
  const out = {};
  for (const m of s.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = unneutralise(m[2]);
  return out;
}

/**
 * The reports a user message is made of, or null when it is anything else
 * (or holds something more around them, drawn as written).
 * @param {string} text
 * @returns {Array<{ kind: 'done'|'ready'|'question'|'report', from: string, tab: string, title: string, body: string }>|null}
 */
function parseReports(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const reports = [];
  const rest = text.replace(BLOCK, (_, attrs, body) => {
    const at = attrsOf(attrs);
    reports.push({ kind: KIND_OF[at.kind] || 'report', from: at.from || '', tab: at.tab || '', title: at.title || '', body: unneutralise(body.trim()) });
    return '';
  });
  return reports.length && !rest.trim() ? reports : null;
}

/**
 * What a user message holds for naming its tab: the reports' titles, or the
 * text itself.
 * @param {string} text
 * @returns {string}
 */
function promptText(text) {
  const reports = parseReports(text);
  return reports ? reports.map((r) => r.title || r.body).filter(Boolean).join('\n') : text;
}

const svg = (paths, cls) => `<svg class="${cls}" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
/** An arrow going in, as on a session's message: this came from another session. */
const INCOMING_ICON = svg('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>', 'chat-relayed-icon');
/** Points left when folded, down when open. */
const CHEVRON = svg('<path d="m15 18-6-6 6-6"/>', 'chat-relayed-chevron');

/** Reports in one message from this many on fold into a single line. */
const GROUP_MIN = 3;
/** The order a group's tally reads in: what asks something first, then what came of the work. */
const TALLY_ORDER = ['question', 'report', 'ready', 'done'];

function reportHtml(r, { escapeHtml, renderMarkdown, t }, { showFrom = true } = {}) {
  return `<details class="chat-relayed-report" data-kind="${escapeHtml(r.kind)}"><summary>`
    + INCOMING_ICON
    + `<span class="chat-relayed-kind">${escapeHtml(t(`pilotReports.relayed.${r.kind}`))}</span>`
    + (r.from && showFrom ? `<span class="chat-relayed-from">${escapeHtml(r.from)}</span>` : '')
    + (r.title ? `<span class="chat-relayed-title">${escapeHtml(r.title)}</span>` : '')
    + CHEVRON
    + `</summary><div class="chat-msg-content">${renderMarkdown(r.body)}</div></details>`;
}

/**
 * One folded line per report, its body rendered once opened. `<details>`
 * keeps its state in an attribute, so the transcript pruner rebuilding the
 * entry from its outerHTML keeps it open or shut.
 *
 * From three reports in one message, one line for all of them: how many,
 * from whom when they share a sender, and how many of each kind, questions
 * first. Opened, the reports under it, without repeating a sender the line
 * already names. A dozen lines that each repeat the session's name were a
 * wall in the transcript.
 */
function reportsHtml(reports, deps) {
  const { escapeHtml, t } = deps;
  if (reports.length < GROUP_MIN) return reports.map((r) => reportHtml(r, deps)).join('');
  const senders = new Set(reports.map((r) => r.from));
  const from = senders.size === 1 ? reports[0].from : '';
  const counts = {};
  for (const r of reports) counts[r.kind] = (counts[r.kind] || 0) + 1;
  const tally = TALLY_ORDER.filter((k) => counts[k])
    .map((k) => `<span class="chat-relayed-tally" data-kind="${k}">${escapeHtml(t(`pilotReports.relayed.${k}`))} <b>${counts[k]}</b></span>`)
    .join('');
  return `<details class="chat-relayed-report chat-relayed-group" data-kind="group"${counts.question ? ' data-question="true"' : ''}><summary>`
    + INCOMING_ICON
    + `<span class="chat-relayed-kind">${escapeHtml(t('pilotReports.relayed.group', { count: reports.length }))}</span>`
    + (from ? `<span class="chat-relayed-from">${escapeHtml(from)}</span>` : '')
    + `<span class="chat-relayed-tallies">${tally}</span>`
    + CHEVRON
    + `</summary><div class="chat-relayed-list">${reports.map((r) => reportHtml(r, deps, { showFrom: !from })).join('')}</div></details>`;
}

module.exports = { formatReport, parseReports, promptText, reportsHtml, KIND_NAMES };
