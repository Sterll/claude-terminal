'use strict';

/**
 * What a line of a Claude Code transcript means, for whoever reads one.
 *
 * Two readers need the same answers: the history the chat replays
 * (main/ipc/claude.ipc.js) and the index of the search across conversations
 * (main/utils/conversationIndex.js), which runs in a worker thread and so
 * cannot require a module that requires Electron. A copy of these rules in the
 * second would drift from the first, and the search would then find text the
 * conversation never shows.
 *
 * Pure: no file system, no Electron.
 */

/**
 * Lines the live stream never shows as a prompt: the CLI's own plumbing
 * (caveats, injected skills, hook output) and the summary a compaction writes
 * back into the conversation. Replayed as-is, a resumed tab opened on a wall of
 * text the user never typed.
 *
 * @param {object} obj - A parsed transcript line
 * @returns {boolean}
 */
function isTranscriptOnlyLine(obj) {
  return obj.isMeta === true
    || obj.isVisibleInTranscriptOnly === true
    || obj.isCompactSummary === true;
}

const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const LOCAL_STDOUT_RE = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/g;
// Injected by the CLI around a real prompt, or standing alone as a whole line
const INJECTED_BLOCK_RE = /<(system-reminder|task-notification|local-command-caveat)>[\s\S]*?<\/\1>/g;
// How ChatService._buildContent opens the text block of a resolved mention.
const MENTION_BLOCK_PREFIX = '[Context: ';

/**
 * What a user-side transcript line actually was in the chat: a typed prompt, a
 * slash command, or the output that command printed. The CLI stores the parse
 * (`<command-name>/model</command-name>...`) rather than the line the user
 * typed, and its output as another user line: neither is a prompt on screen.
 *
 * @param {string} raw
 * @returns {{kind: 'prompt'|'output'|'skip', text?: string}}
 */
function interpretUserText(raw) {
  const text = (raw || '').trim();
  if (!text) return { kind: 'skip' };

  const name = text.match(COMMAND_NAME_RE);
  if (name) {
    const command = name[1].trim();
    const args = (text.match(COMMAND_ARGS_RE)?.[1] || '').trim();
    return { kind: 'prompt', text: args ? `${command} ${args}` : command };
  }

  const printed = [...text.matchAll(LOCAL_STDOUT_RE)].map(m => m[1].trim()).filter(Boolean);
  if (printed.length) return { kind: 'output', text: printed.join('\n') };

  const stripped = text.replace(INJECTED_BLOCK_RE, '').trim();
  if (!stripped) return { kind: 'skip' };
  return { kind: 'prompt', text: stripped };
}

/**
 * A message that reached the session while a turn ran. The CLI hands it to the
 * model beside a tool's result and records it only as this attachment, never as
 * a user line. Task notices and reminders come the same way and are not messages.
 * @param {object} obj - A parsed transcript line
 * @returns {string|Array<object>|null} its content
 */
function queuedPromptOf(obj) {
  const queued = obj.type === 'attachment' && obj.attachment?.type === 'queued_command' ? obj.attachment : null;
  if (!queued || (queued.commandMode && queued.commandMode !== 'prompt')) return null;
  const from = queued.origin?.kind || 'human';
  if (from !== 'peer' && (from !== 'human' || queued.isMeta)) return null;
  return typeof queued.prompt === 'string' || Array.isArray(queued.prompt) ? queued.prompt : null;
}

// ─── Archived sessions ──────────────────────────────────────────────────────
//
// Claude Code and the Agent SDK (`archiveSession` / `unarchiveSession`) keep
// the archived mark in a file of its own beside the transcript, never in it:
// `<sessions dir>/<sessionId>/archived.json`, the directory that also holds a
// session's subagent transcripts, holding `{"archived":true|false,"at":"<ISO
// time>","by":"sdk"}`. Unarchiving rewrites it with `false` rather than
// deleting it. And the mark is not the whole answer: a prompt sent in the
// session after `at` unarchives it without touching the file, so the CLI's
// `/resume` picker and `listSessions()` both compare it with the transcript.
// Every reader here does the same, local and remote alike.
const ARCHIVE_FILE = 'archived.json';
const ARCHIVE_MAX_BYTES = 4096;

/**
 * The archived mark of a session, from the text of its archived.json.
 * @param {string|null|undefined} text
 * @returns {{archived: boolean, atMs: number}|null} null when absent or unusable
 */
function parseArchiveRecord(text) {
  if (typeof text !== 'string' || !text || text.length > ARCHIVE_MAX_BYTES) return null;
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj.archived !== 'boolean' || typeof obj.at !== 'string') return null;
    const atMs = Date.parse(obj.at);
    if (!Number.isFinite(atMs)) return null;
    return { archived: obj.archived, atMs };
  } catch {
    return null;
  }
}

/**
 * Whether a session is archived now: marked so, and no prompt since.
 * @param {{archived: boolean, atMs: number}|null} record
 * @param {string} [lastPromptAt]
 * @returns {boolean}
 */
function isArchivedNow(record, lastPromptAt) {
  if (!record || !record.archived) return false;
  const promptMs = Date.parse(lastPromptAt || '');
  return !(Number.isFinite(promptMs) && promptMs > record.atMs);
}

module.exports = {
  isTranscriptOnlyLine,
  MENTION_BLOCK_PREFIX,
  interpretUserText,
  queuedPromptOf,
  ARCHIVE_FILE,
  ARCHIVE_MAX_BYTES,
  parseArchiveRecord,
  isArchivedNow,
};
