/**
 * What one session sends another, framed so that nobody takes it for the
 * user's own words.
 *
 * A session writes to another tab with `tab_send`, or opens one with a first
 * message (`terminal_create` with `prompt`). Either reaches a chat tab as a
 * user message. Before this, the chat drew it in the same pill as what the
 * user types, and the session reading it took it for the user's instruction,
 * so agents took to signing their messages themselves. The app now wraps the
 * text on its way in (renderer.js, the mcpTab handlers):
 *
 *   <session-message from="Checkout plan" tab="t-3">
 *   The review is in: fix F1 to F3 in one round, then report.
 *   </session-message>
 *
 * `from` is the sending tab's name and `tab` its id, so the session reading
 * it can answer with tab_send. Both come from the tab the app's hook stamped
 * on the call (main/services/SessionCallerStamp.js). A session without that
 * hook (Claude in a terminal tab) is still another session, only unnamed. A
 * slash command and a terminal tab get the text as it was written.
 *
 * When the sender pilots the receiver's topic (the session that plans it,
 * terminal/topics.js), the frame says so, `sender="pilot"` before the rest:
 * the session reading it takes it as its topic's plan speaking, not as one
 * more session's request, and the chat labels it the same way. So does a
 * session of that topic writing to a session it opened there and leads
 * (topics.js leads), while the topic has a pilot: for that session, it is
 * the pilot. That one's frame adds `lead="true"`, and the chat labels it
 * as the session that opened it rather than "Pilot": the user reading the
 * session would otherwise take it for the topic's pilot, which it is not.
 * Every other message carries no `sender` at all.
 *
 * The chat draws it apart from the user's prompts, live and on replay: a
 * tinted frame with a rule on the left, an arrow coming in, who sent it, the
 * text open under it, and a chevron to fold it. In the session that sent it,
 * the same message replaces the "Tab Send" tool card, which named neither
 * the tab nor what went: the same frame with an arrow going out, folded to
 * one line (to whom, how it starts).
 *
 * Pure, apart from the markdown and translation functions it is handed.
 */

'use strict';

const { hasPilot, leads } = require('../terminal/topics');

const TAG = 'session-message';

/*
 * The frame's own tag, wherever it appears in what a session wrote: a `<`
 * or an escaped `&lt;` (any depth of `&amp;`) right before `session-message`
 * or `/session-message`, in any case, with spaces in between. Left as it is,
 * a body holding `</session-message>` would close the frame early and what
 * follows would read as the user's own words, to the session reading it and
 * in the chat; a body holding a whole frame would arrive from whoever it
 * names.
 */
const TAG_START = new RegExp(`(<|&(?:amp;)*lt;)(?=\\s*\\/?\\s*${TAG})`, 'gi');
const ESCAPED_TAG_START = new RegExp(`&((?:amp;)*)lt;(?=\\s*\\/?\\s*${TAG})`, 'gi');

/**
 * What a session wrote, with every `<session-message` and
 * `</session-message` in it turned into `&lt;session-message`, so no tag of
 * its own can open or close a frame. An escape already there gets one more
 * `amp;`, which keeps it apart from the ones added here: `unneutralise` gives
 * back exactly what was written.
 */
const neutralise = (s) => String(s).replace(TAG_START, (m) => (m === '<' ? '&lt;' : `&amp;${m.slice(1)}`));
const unneutralise = (s) => String(s).replace(ESCAPED_TAG_START, (_, amps) => (amps ? `&${amps.slice(4)}lt;` : '<'));

/** An attribute value: one line, no double quote to close it early, no tag of its own. */
const attr = (v) => neutralise(String(v || '').replace(/"/g, '\'').replace(/\s+/g, ' ').trim());

/**
 * A session's text, as the receiving session reads it.
 * @param {{ text: string, from?: string, tab?: string, pilot?: boolean, lead?: boolean }} message
 *   pilot: the sender pilots the receiver's topic, or leads the receiver
 *   there; lead: the second, the session of the topic that opened it
 * @returns {string}
 */
function formatMessage({ text, from = '', tab = '', pilot = false, lead = false }) {
  const attrs = [];
  // `sender="pilot"` first: main reads a pilot's word by it (PilotGuard PILOT_FRAME).
  if (pilot) attrs.push('sender="pilot"');
  if (pilot && lead) attrs.push('lead="true"');
  if (from) attrs.push(`from="${attr(from)}"`);
  if (tab) attrs.push(`tab="${attr(tab)}"`);
  return [`<${TAG}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`, neutralise(String(text ?? '').trim()), `</${TAG}>`].join('\n');
}

// Attributes are read quote by quote: a tab may be called "Export -> CSV".
const BLOCK = new RegExp(`<${TAG}((?: (?:[^>"\\n]|"[^"\\n]*")*)?)>\\n([\\s\\S]*?)\\n?</${TAG}>`, 'g');

function attrsOf(s) {
  const out = {};
  for (const m of s.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = unneutralise(m[2]);
  return out;
}

/**
 * The messages a user message is made of, or null when it is anything else
 * (or holds something more around them, drawn as written). `pilot` only on
 * a message from the receiver's pilot, and `lead` as well when that is the
 * session of its topic that opened it.
 * @param {string} text
 * @returns {Array<{ from: string, tab: string, body: string, pilot?: true, lead?: true }>|null}
 */
function parseMessages(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const messages = [];
  const rest = text.replace(BLOCK, (_, attrs, body) => {
    const at = attrsOf(attrs);
    const pilot = at.sender === 'pilot';
    messages.push({ from: at.from || '', tab: at.tab || '', body: unneutralise(body.trim()), ...(pilot ? { pilot: true } : {}), ...(pilot && at.lead === 'true' ? { lead: true } : {}) });
    return '';
  });
  return messages.length && !rest.trim() ? messages : null;
}

// What the CLI frames itself: one of the session's own agents writing to it, or
// another Claude Code session on this machine.
const AGENT_BLOCK = /^\s*<(agent-message|cross-session-message)((?:\s(?:[^>"]|"[^"]*")*)?)>\n?([\s\S]*?)\n?<\/\1>\s*$/;

/**
 * A message the CLI delivered from an agent, in the shape messagesHtml draws.
 * Only for a message known to have come in that way: typed, it is just text.
 * @param {string} text
 * @returns {Array<{ from: string, tab: string, body: string, agent?: true }>|null}
 */
function parseAgentMessage(text) {
  const m = AGENT_BLOCK.exec(String(text || ''));
  if (!m) return null;
  // An agent's `from` is an internal id, no name to show
  const name = /\sfrom-name="([^"]*)"/.exec(m[2])?.[1] || '';
  return [{ from: name, tab: '', body: m[3].trim(), ...(m[1] === 'agent-message' ? { agent: true } : {}) }];
}

/*
 * A slash command: a slash, a name (`compact`, `plugin:install`) and nothing
 * else in that first word. A message opening on a path ("/tmp/x.log shows
 * the failure") is a message, and goes framed like any other.
 */
const SLASH_COMMAND = /^\/[a-z][\w:-]*(?:\s|$)/i;

/**
 * A session's text for a chat tab, framed with who sent it. A command stays
 * a command. Anything else is framed from the sender the app stamped, even
 * text that is already a frame: a session could otherwise write a frame
 * naming anyone, the user included, and it would arrive from them. Inside
 * the new frame, the old one is only text (see `neutralise`).
 * @param {string} text
 * @param {{ from?: string, tab?: string, pilot?: boolean, lead?: boolean }} [who]
 * @returns {string}
 */
function framed(text, who = {}) {
  const s = String(text ?? '');
  if (!s.trim() || SLASH_COMMAND.test(s.trimStart())) return s;
  return formatMessage({ text: s, ...who });
}

/**
 * How the tab `from` pilots the tab `to`, writing to a tab of its own topic:
 * 'pilot' when it is that topic's pilot (`topicRole`, terminal/topics.js),
 * 'lead' when it is the session of the topic that opened `to` there and
 * leads it, while the topic has a pilot (topics.js leads, hasPilot), else
 * null. The second needs the open tabs; without them, only the topic's pilot
 * counts.
 * @param {{ data?: Object }|null} from
 * @param {{ data?: Object }|null} to
 * @param {Map<string|number, Object>|null} [terminals] the open tabs
 * @returns {'pilot'|'lead'|null}
 */
function pilotsTopicOf(from, to, terminals = null) {
  const topicId = to?.data?.topic?.id;
  if (!topicId || from?.data?.topic?.id !== topicId) return null;
  if (from.data.topicRole === 'pilot') return 'pilot';
  return hasPilot(terminals, topicId) && leads(from.data, to.data) ? 'lead' : null;
}

/**
 * What a session sends a tab over MCP, as that tab receives it: framed for a
 * chat tab, as typed for a terminal.
 * @param {string} content what the agent wrote
 * @param {{ to?: { data?: { mode?: string, topic?: Object, ledBy?: Object } }|null, from?: { data?: { name?: string, topic?: Object, topicRole?: string } }|null, fromTabId?: string|null, terminals?: Map<string|number, Object>|null }} tabs
 *   the receiving tab, the sending one when the call was stamped and it is
 *   still open, and the open tabs, which say whether the sender leads the
 *   receiver (pilotsTopicOf)
 * @returns {string}
 */
function messageForTab(content, { to = null, from = null, fromTabId = null, terminals = null } = {}) {
  const text = String(content ?? '');
  if (to?.data?.mode !== 'chat') return text;
  const role = pilotsTopicOf(from, to, terminals);
  return framed(text, { from: from?.data?.name || '', tab: from && fromTabId ? fromTabId : '', pilot: !!role, lead: role === 'lead' });
}

/**
 * What a user message holds for naming its tab: what the other session
 * wrote, without the frame around it, or the text itself.
 * @param {string} text
 * @returns {string}
 */
function promptText(text) {
  const messages = parseMessages(text);
  return messages ? messages.map((m) => m.body).filter(Boolean).join('\n') : text;
}

const svg = (paths, cls) => `<svg class="${cls}" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
/** An arrow going in: this came into the session, from another one. */
const INCOMING_ICON = svg('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>', 'chat-relayed-icon');
/** Points left when folded, down when open. */
const CHEVRON = svg('<path d="m15 18-6-6 6-6"/>', 'chat-relayed-chevron');
/** An arrow going out: this session sent it to another. */
const OUTGOING_ICON = svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>', 'chat-relayed-icon');

/**
 * Each message open under a line saying who sent it, and whether that is
 * the session's pilot, or the session of its topic that opened it and leads
 * it (labelled as such, not as "Pilot"). `<details>` keeps its state in an attribute, so the
 * transcript pruner rebuilding the entry from its outerHTML keeps it open or
 * shut.
 */
function messagesHtml(messages, { escapeHtml, renderMarkdown, t }) {
  return messages.map((m) => `<details class="chat-relayed-report" data-kind="message"${m.pilot ? ' data-sender="pilot"' : ''} open><summary>`
    + INCOMING_ICON
    + `<span class="chat-relayed-kind">${escapeHtml(t(m.lead ? 'sessionMessages.fromLead' : m.pilot ? 'sessionMessages.fromPilot' : 'sessionMessages.from'))}</span>`
    + `<span class="chat-relayed-from">${escapeHtml(m.from || t(m.agent ? 'sessionMessages.agent' : 'sessionMessages.otherSession'))}</span>`
    + CHEVRON
    + `</summary><div class="chat-msg-content">${renderMarkdown(m.body)}</div></details>`).join('');
}

/**
 * The receiving tab's name, as tab_send's answer gives it
 * (`Sent to tab <id> (chat): "Split the export".`), so a replay names a tab
 * that has closed since.
 * @param {string} output
 * @returns {string}
 */
function sentToName(output) {
  const m = /^Sent to tab \S+ \([^)]*\): ("(?:[^"\\]|\\.)*")/.exec(String(output || '').trim());
  if (!m) return '';
  try { return JSON.parse(m[1]); } catch (e) { return ''; }
}

/**
 * What this session sent another (its tab_send), in the sending session's
 * chat: the frame the other tab shows, with an arrow going out, folded to
 * one line (to whom, how it starts), the text once opened. `error`: what
 * tab_send answered when the message did not go.
 * @param {{ to?: string, text?: string, error?: string }} sent
 */
function sentHtml({ to = '', text = '', error = '' }, { escapeHtml, renderMarkdown, t }) {
  const body = String(text || '').trim();
  const first = (body.split('\n').find((l) => l.trim()) || '').replace(/[`*_#>]/g, '').trim();
  return `<details class="chat-relayed-report" data-kind="sent"${error ? ' data-failed="true"' : ''}><summary>`
    + OUTGOING_ICON
    + `<span class="chat-relayed-kind">${escapeHtml(t(error ? 'sessionMessages.notSent' : 'sessionMessages.to'))}</span>`
    + `<span class="chat-relayed-from">${escapeHtml(to || t('sessionMessages.otherTab'))}</span>`
    + (first ? `<span class="chat-relayed-title">${escapeHtml(first)}</span>` : '')
    + CHEVRON
    + `</summary><div class="chat-msg-content">${renderMarkdown(body)}</div>`
    + (error ? `<div class="chat-relayed-error">${escapeHtml(error)}</div>` : '')
    + '</details>';
}

module.exports = { formatMessage, parseMessages, parseAgentMessage, framed, messageForTab, promptText, messagesHtml, sentHtml, sentToName };
