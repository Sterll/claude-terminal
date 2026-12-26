/**
 * Claude IPC Handlers
 * Handles Claude Code session-related IPC communication
 */

const { ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { contextTokensFromMessage } = require('../../shared/context-usage');
const { isApiErrorMessage } = require('../../shared/api-error');
const { supersededUuids } = require('../../shared/superseded-messages');
const { parseQuestionImagesText } = require('../../shared/question-images');
const { toolOutcome } = require('../../shared/tool-outcome');
const { cliNoticeText } = require('../../shared/cli-notices');
const {
  encodeProjectPath,
  getProjectSessionsDir,
  listProjectSessionDirs,
  getRemoteSessionsDir,
} = require('../../shared/session-dirs');
const { isRemotePath } = require('../../shared/remote-path');
const { SESSION_LISTING } = require('../utils/remoteFs');

// Only read the first lines of a transcript for its listing entry
const SESSION_INFO_MAX_LINES = 30;

/** What a listing entry learns from the head of a transcript, before any line. */
function newSessionInfo() {
  return { firstPrompt: '', sessionId: '', isSidechain: false, gitBranch: '', messageCount: 0 };
}

/**
 * Fold one head line into a listing entry. Shared by the local reader and the
 * remote listing, so both read the head of a transcript the same way.
 * @param {object} info - from newSessionInfo(), updated in place
 * @param {string} line
 */
function applySessionInfoLine(info, line) {
  try {
    const obj = JSON.parse(line);

    if (obj.type === 'user' || obj.type === 'assistant') {
      info.messageCount++;
    }

    // Extract info from first user message
    if (obj.type === 'user' && !info.firstPrompt) {
      info.sessionId = obj.sessionId || '';
      info.isSidechain = obj.isSidechain || false;
      info.gitBranch = obj.gitBranch || '';

      const content = obj.message?.content;
      if (typeof content === 'string') {
        info.firstPrompt = content;
      } else if (Array.isArray(content)) {
        const textBlock = content.find(b => b.type === 'text');
        if (textBlock) info.firstPrompt = textBlock.text;
      }
    }
  } catch (e) { /* skip malformed lines */ }
}

/**
 * Extract first user prompt from a .jsonl session file (reads only first few lines)
 * @param {string} filePath - Path to the .jsonl file
 * @returns {Promise<{firstPrompt: string, sessionId: string, isSidechain: boolean, gitBranch: string}>}
 */
async function extractSessionInfo(filePath) {
  return new Promise((resolve) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    const info = newSessionInfo();
    let linesRead = 0;
    const maxLines = SESSION_INFO_MAX_LINES; // Only read first 30 lines for speed

    rl.on('line', (line) => {
      linesRead++;
      applySessionInfoLine(info, line);

      if (linesRead >= maxLines) {
        rl.close();
        stream.destroy();
      }
    });

    rl.on('close', () => {
      const { firstPrompt, sessionId, isSidechain, gitBranch, messageCount } = info;
      resolve({ firstPrompt, sessionId, isSidechain, gitBranch, messageCount });
    });

    rl.on('error', () => {
      resolve({ firstPrompt: '', sessionId: '', isSidechain: false, gitBranch: '', messageCount: 0 });
    });
  });
}

// Claude Code appends `custom-title` (renamed by the user) and `ai-title`
// (generated) lines as the session goes, so the current title is near the END of
// the file. Reading forward to find it would mean streaming the whole transcript,
// which reaches 200 MB — so only the tail is read.
const TITLE_TAIL_BYTES = 128 * 1024;

/**
 * Read the session's current title and last activity from the tail of its JSONL file.
 * `lastActivity` is the timestamp of the last message line. File mtime is not
 * reliable for ordering: Claude Code keeps appending housekeeping lines
 * (titles, file-history snapshots…) well after the last real message, so an
 * idle session can look more recent than one the user just worked in.
 * @param {string} filePath
 * @param {number} size - File size in bytes (from a stat the caller already did)
 * @returns {Promise<{customTitle: string, aiTitle: string, lastActivity: string}>}
 */
async function readSessionTitle(filePath, size, options) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const length = Math.min(size, TITLE_TAIL_BYTES);
    const start = Math.max(0, size - length);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);

    const lines = buffer.toString('utf8').split('\n');
    // The first line is cut in half unless the read started at the beginning
    if (start > 0) lines.shift();

    return scanTitleLines(lines, options);
  } catch {
    return options?.wantPrompt
      ? { customTitle: '', aiTitle: '', lastActivity: '', lastPromptAt: '' }
      : { customTitle: '', aiTitle: '', lastActivity: '' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The title and last activity of a transcript, from the whole lines of its
 * tail, walked from the end. Only lines naming a title or carrying a
 * timestamp are ever parsed, which is what lets a remote host send just those
 * (see SESSION_LISTING in remoteFs.js) and get the same answer.
 *
 * With `wantPrompt`, also the time of the last prompt (`lastPromptAt`), which
 * is what decides whether an archived session still is one (see
 * isArchivedNow). Only asked for sessions that carry an archived mark, since
 * finding it can mean walking past every tool result of the last turn.
 *
 * @param {string[]} lines - whole lines, in file order
 * @param {{wantPrompt?: boolean}} [options]
 * @returns {{customTitle: string, aiTitle: string, lastActivity: string, lastPromptAt?: string}}
 */
function scanTitleLines(lines, { wantPrompt = false } = {}) {
  let customTitle = '';
  let aiTitle = '';
  let lastActivity = '';
  let lastPromptAt = wantPrompt ? '' : null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (lastPromptAt === '') lastPromptAt = promptTimeOf(line);
    const isTitleLine = line.indexOf('-title"') !== -1;
    const mayHaveTimestamp = !lastActivity && line.indexOf('"timestamp"') !== -1;
    if (isTitleLine || mayHaveTimestamp) { // cheap pre-filter
      try {
        const obj = JSON.parse(line);
        if (!customTitle && obj.type === 'custom-title' && obj.customTitle) customTitle = obj.customTitle;
        else if (!aiTitle && obj.type === 'ai-title' && obj.aiTitle) aiTitle = obj.aiTitle;
        if (!lastActivity && obj.timestamp) lastActivity = obj.timestamp;
      } catch { /* skip malformed lines */ }
    }
    if (customTitle && aiTitle && lastActivity && lastPromptAt !== '') break;
  }
  if (lastPromptAt === null) return { customTitle, aiTitle, lastActivity };
  return { customTitle, aiTitle, lastActivity, lastPromptAt };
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
// The readers below do the same, local and remote alike.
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

/** The text an archive or unarchive writes, as the SDK writes it. */
function archiveRecordText(archived, at = new Date()) {
  return JSON.stringify({ archived: !!archived, at: at.toISOString(), by: 'sdk' });
}

/**
 * The time of a transcript line that counts as a prompt, '' for any other.
 * A prompt is what the SDK counts as one when it decides that a session was
 * taken up again: a user line that is not a tool result, a meta line, a
 * compaction summary or a subagent's, and a queued command. Decided on the raw
 * text with the very patterns the remote listing filters on (SESSION_LISTING
 * in remoteFs.js), so a local and a remote transcript always agree.
 * @param {string} line
 * @returns {string}
 */
function promptTimeOf(line) {
  if (!SESSION_LISTING.tailPrompt.some(p => line.indexOf(p) !== -1)) return '';
  if (SESSION_LISTING.tailPromptSkip.some(p => line.indexOf(p) !== -1)) return '';
  const match = /"timestamp":"([^"]*)"/.exec(line);
  return match ? match[1] : '';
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

/**
 * The archived mark of a local transcript, or null. `<dir>/<sessionId>/` only
 * exists for some sessions, so the caller says whether it is worth a read.
 * @param {string} filePath - the transcript
 * @param {string} sessionId
 */
async function readLocalArchiveRecord(filePath, sessionId) {
  try {
    const file = path.join(path.dirname(filePath), sessionId, ARCHIVE_FILE);
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > ARCHIVE_MAX_BYTES) return null;
    return parseArchiveRecord(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Get Claude sessions for a project by scanning .jsonl files directly
 * @param {string} projectPath - The project path
 * @returns {Promise<Array>} - Array of session objects
 */
// Opening the session list, the quick picker and an `@session` mention each ask
// for the same listing, and a listing stats every transcript in the project then
// reads the tail of the fifty it returns. Holding the result briefly collapses
// those bursts into one scan.
//
// A cached listing is only reused while none of the sessions directories has
// been touched: an mtime moves when a transcript is created, renamed or deleted,
// so a session appearing from anywhere is picked up on the next call rather than
// up to a timeout later. The mtime alone is not enough on Windows, where file
// times follow a clock that ticks about every 15 ms: a transcript created in the
// same tick as the listing leaves it unchanged, so the entry count goes with it.
// The time bound is what covers appends to an existing transcript, which change
// the file but not the directory, and a rename within one tick.
const SESSIONS_CACHE_MS = 5000;
const _sessionsCache = new Map(); // projectPath -> { at, signature, sessions }

/** Drop a project's cached listing, or every project's when called bare. */
function invalidateSessionsCache(projectPath) {
  if (projectPath) _sessionsCache.delete(projectPath);
  else _sessionsCache.clear();
}

/**
 * A value that changes as soon as any of the project's sessions directories does.
 * A directory that does not exist counts as absent rather than as a failure, so a
 * worktree gaining its first transcript also moves the signature.
 * @param {Array<{dir: string}>} sources
 * @returns {Promise<string>}
 */
async function _sessionsSignature(sources) {
  const stamps = await Promise.all(sources.map(async ({ dir }) => {
    try {
      const [stat, names] = await Promise.all([fs.promises.stat(dir), fs.promises.readdir(dir)]);
      return `${dir}:${stat.mtimeMs}:${names.length}`;
    } catch {
      return `${dir}:-`;
    }
  }));
  return stamps.join('|');
}

/**
 * Enrich listing entries with the summaries of the CLI's sessions-index.json.
 * Throws on unparseable JSON, which the callers treat as "no index".
 * @param {Array<object>} sessions - updated in place
 * @param {string} rawData
 */
function applySessionsIndex(sessions, rawData) {
  const data = JSON.parse(rawData);
  if (data.entries && Array.isArray(data.entries)) {
    const indexMap = new Map(data.entries.map(e => [e.sessionId, e]));
    for (const session of sessions) {
      const indexed = indexMap.get(session.sessionId);
      if (indexed) {
        session.summary = indexed.summary || '';
        if (indexed.messageCount) session.messageCount = indexed.messageCount;
      }
    }
  }
}

/**
 * From every listing entry of a project to the fifty the UI shows: one per
 * session id, titled from the tail of its transcript, ordered by real last
 * activity. `readTitle` is where the local and the remote listings differ.
 *
 * Archived sessions are ranked apart and come after the others, up to fifty
 * of them too: hidden by default, they must not take the places of the
 * sessions the list is for, and the user who asks to see them should not find
 * the list empty because fifty newer ones were archived.
 *
 * @param {Array<object>} entries - listing entries carrying `size` and `filePath`
 * @param {(session: object, options: {wantPrompt: boolean}) => Promise<{customTitle: string, aiTitle: string, lastActivity: string, lastPromptAt?: string}>} readTitle
 * @param {(session: object) => Promise<{archived: boolean, atMs: number}|null>} [readArchive]
 * @returns {Promise<Array<object>>} sessions without `size` and `filePath`, each with `archived`
 */
async function rankSessions(entries, readTitle, readArchive = null) {
  // A session that ran in the project and then in a worktree can have left a
  // transcript in both. They are two halves of one conversation and only the
  // last one is live, so the most recent wins and the id appears once.
  const byId = new Map();
  for (const session of entries) {
    const existing = byId.get(session.sessionId);
    if (!existing || new Date(session.modified) > new Date(existing.modified)) {
      byId.set(session.sessionId, session);
    }
  }
  const allSessions = [...byId.values()];
  const records = new Map();
  if (readArchive) {
    await Promise.all(allSessions.map(async (session) => {
      const record = await readArchive(session);
      if (record) records.set(session, record);
    }));
  }
  const byMtime = (a, b) => new Date(b.modified) - new Date(a.modified);

  // Pre-rank by mtime and read tails only for the head of that ranking: a
  // 128 KB tail read per file is wasted on sessions that can't make the cut.
  // The margin over 50 absorbs mtime drift (appends only push mtime forward,
  // so a session with recent real activity is always near the top by mtime).
  // Sessions marked archived are pre-ranked in a pool of their own; the tail
  // read then says whether a prompt since took one out of the archive.
  const marked = (session) => Boolean(records.get(session)?.archived);
  const candidates = [
    ...allSessions.filter(s => !marked(s)).sort(byMtime).slice(0, 80),
    ...allSessions.filter(marked).sort(byMtime).slice(0, 80),
  ];

  await Promise.all(candidates.map(async (session) => {
    const record = records.get(session) || null;
    const { customTitle, aiTitle, lastActivity, lastPromptAt } = await readTitle(session, { wantPrompt: marked(session) });
    session.title = customTitle || aiTitle || '';
    session.customTitle = customTitle;
    session.aiTitle = aiTitle;
    // Order and time labels follow the conversation, not file housekeeping
    if (lastActivity) session.modified = lastActivity;
    session.archived = isArchivedNow(record, lastPromptAt);
  }));

  // Final order by real last activity (most recent first), limit to 50 each
  const top = [
    ...candidates.filter(s => !s.archived).sort(byMtime).slice(0, 50),
    ...candidates.filter(s => s.archived).sort(byMtime).slice(0, 50),
  ];

  return top.map(({ size, filePath, ...session }) => session);
}

/** A listing without its archived sessions, unless they were asked for. */
function withoutArchived(sessions, options) {
  if (options && options.includeArchived) return sessions;
  return sessions.filter(s => !s.archived);
}

/**
 * @param {string} projectPath
 * @param {{includeArchived?: boolean}} [options] - archived sessions are left
 *   out unless asked for, as the CLI's own `/resume` picker leaves them out
 */
async function getClaudeSessions(projectPath, options) {
  if (isRemotePath(projectPath)) return (await getRemoteSessionsListing(projectPath, options)).sessions;
  // The project's own directory plus one per worktree — a session that moved
  // into a worktree was re-filed there by the CLI, history and all.
  const sources = listProjectSessionDirs(projectPath);
  const cached = _sessionsCache.get(projectPath);
  if (cached && Date.now() - cached.at < SESSIONS_CACHE_MS) {
    if (await _sessionsSignature(sources) === cached.signature) return withoutArchived(cached.sessions, options);
  }

  try {
    // Transcripts that have a `<sessionId>/` directory beside them, the only
    // ones that can carry an archived mark: most do not, and asking the disk
    // for a file in a directory the readdir already said is absent is waste.
    const withSidecar = new Set();
    const perSource = await Promise.all(sources.map(async (source) => {
      let files;
      try {
        files = await fs.promises.readdir(source.dir);
      } catch {
        return []; // a worktree that never ran a session has no directory
      }
      const names = new Set(files);

      const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));
      if (jsonlFiles.length === 0) return [];

      // Get file stats and parse session info in parallel
      const sessionsPromises = jsonlFiles.map(async (file) => {
        const filePath = path.join(source.dir, file);
        try {
          const [stat, info] = await Promise.all([
            fs.promises.stat(filePath),
            extractSessionInfo(filePath)
          ]);

          // Skip sidechain sessions
          if (info.isSidechain) return null;

          // Skip files that are too small (empty/aborted sessions)
          if (stat.size < 200) return null;

          const sessionId = info.sessionId || file.replace('.jsonl', '');
          // The SDK only ever marks a transcript named after its session
          if (file === `${sessionId}.jsonl` && names.has(sessionId)) withSidecar.add(filePath);

          return {
            sessionId,
            summary: '',
            title: '',
            customTitle: '',
            aiTitle: '',
            firstPrompt: info.firstPrompt || '',
            messageCount: info.messageCount || 0,
            modified: stat.mtime.toISOString(),
            size: stat.size,
            filePath,
            gitBranch: info.gitBranch,
            // Where this session has to be resumed. Left at the project path for
            // a worktree that no longer exists: its transcript is still readable,
            // but the checkout it ran in is gone.
            cwd: source.cwd || projectPath,
            worktree: source.worktree,
            worktreeMissing: source.missing,
          };
        } catch {
          return null;
        }
      });

      const sessions = (await Promise.all(sessionsPromises)).filter(Boolean);

      // Try to enrich with summaries from sessions-index.json
      try {
        const indexPath = path.join(source.dir, 'sessions-index.json');
        const rawData = await fs.promises.readFile(indexPath, 'utf8');
        applySessionsIndex(sessions, rawData);
      } catch { /* index may not exist or be stale, that's ok */ }

      return sessions;
    }));

    const sessions = await rankSessions(
      perSource.flat(),
      (session, opts) => readSessionTitle(session.filePath, session.size, opts),
      async (session) => (withSidecar.has(session.filePath) ? readLocalArchiveRecord(session.filePath, session.sessionId) : null),
    );
    _sessionsCache.set(projectPath, {
      at: Date.now(),
      signature: await _sessionsSignature(sources),
      sessions,
    });
    return withoutArchived(sessions, options);
  } catch (error) {
    console.error('Error reading Claude sessions:', error);
    return [];
  }
}

// Replaying every message of a very long session melts both processes: the array
// crosses IPC by structured clone and then becomes one DOM node per entry. Sessions
// in the wild reach 70k lines / 200 MB, so only the tail is loaded by default and
// the UI asks for more on demand.
const DEFAULT_HISTORY_LIMIT = 400;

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
 * typed, and its output as another user line — neither is a prompt on screen.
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

// Tool output crosses IPC as a preview. A single result reaches megabytes — a
// Read of a large file, a chatty test run — and a replayed window holds hundreds
// of them, so shipping every one in full would put the whole transcript back on
// the wire. The complete text stays on disk and is fetched per card, on expand,
// by `loadToolResultOutput`.
const TOOL_OUTPUT_PREVIEW = 2000;

/**
 * The text a tool_result block carries, whichever shape the CLI wrote it in.
 * @param {object} block
 * @returns {string}
 */
function toolResultText(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.map(b => b.text || '').join('\n');
  return '';
}

/** The images among a message's or a tool result's blocks. */
function imagesIn(content) {
  return Array.isArray(content) ? content.filter(b => b?.type === 'image' && b.source?.type === 'base64') : [];
}

/**
 * The block a message ends on, skipping empty text blocks, which say nothing
 * about where a reply stopped.
 * @param {Array<object>} blocks
 * @returns {object|null}
 */
function lastNonEmptyBlock(blocks) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && !block.text) continue;
    return block;
  }
  return null;
}

/**
 * The images of a question's answer (shared/question-images.js), from the line
 * that carries them: the attachment the CLI writes when it hands them over
 * with the tool's result, or a plain user line had the turn ended first.
 * @param {object} obj - A parsed transcript line
 * @returns {{role: 'question_images', toolUseId: string, images: Array<object>}|null}
 */
function questionImagesOf(obj) {
  const content = obj.type === 'attachment' && obj.attachment?.type === 'queued_command' ? obj.attachment.prompt
    : obj.type === 'user' ? obj.message?.content
      : null;
  if (!Array.isArray(content)) return null;
  const found = parseQuestionImagesText(content.find(b => b?.type === 'text')?.text);
  if (!found) return null;
  const images = content
    .filter(b => b?.type === 'image' && b.source?.type === 'base64')
    .map(b => ({ base64: b.source.data, mediaType: b.source.media_type || 'image/png' }));
  return { role: 'question_images', toolUseId: found.toolUseId, images };
}

/** The label of each mention resolved into a message (ChatService._buildContent). */
function mentionLabels(texts) {
  return texts
    .filter(text => typeof text === 'string' && text.startsWith(MENTION_BLOCK_PREFIX))
    .map(text => /^\[Context: ([^\n]*)\]/.exec(text)?.[1] || '')
    .filter(Boolean);
}

/**
 * What a message's content holds for the chat: its text, what was typed when
 * mentions were resolved beside it, its images and its number of PDFs.
 * @param {string|Array<object>} content
 */
function readUserContent(content) {
  if (typeof content === 'string') return { text: content, typed: null, mentions: [], images: [], documents: 0 };
  const blocks = Array.isArray(content) ? content : [];
  const texts = blocks.filter(b => b.type === 'text').map(b => b.text);
  // A resolved mention is a text block of its own ahead of the typed one
  // (ChatService._buildContent), carrying the whole file or project it
  // names. Joined, the two cannot be told apart, so what the user typed
  // is kept beside the joined text for whoever needs only that.
  const own = texts.filter(t => typeof t !== 'string' || !t.startsWith(MENTION_BLOCK_PREFIX));
  return {
    text: texts.join('\n'),
    typed: own.length !== texts.length ? own.join('\n') : null,
    mentions: mentionLabels(texts),
    images: imagesIn(blocks).map(b => ({ base64: b.source.data, mediaType: b.source.media_type || 'image/png' })),
    documents: blocks.filter(b => b.type === 'document').length,
  };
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

/**
 * The simplified chat messages one transcript line becomes, in order.
 *
 * Split out of the reader so the sequential and the tail-first paths below
 * produce identical messages: the two disagree about *which* lines they visit,
 * never about what a line means.
 *
 * @param {object} obj - A parsed transcript line
 * @returns {Array<object>} - Zero or more chat messages
 */
function collectLineMessages(obj) {
  const out = [];
  const push = (msg) => out.push(msg);

  const isAssistantLine = obj.type === 'assistant'
    || (!obj.type && obj.message?.role === 'assistant');

  // The images attached to a question's answer: under that question's card,
  // never a prompt of their own.
  const attached = questionImagesOf(obj);
  if (attached) return [attached];

  // User message
  const queued = queuedPromptOf(obj);
  if (queued !== null || (obj.type === 'user' && obj.message && !isTranscriptOnlyLine(obj))) {
    const { text, typed, mentions, images, documents } = readUserContent(queued !== null ? queued : obj.message.content);
    // A slash command reaches the transcript as its parse, and its output as
    // another user line. On screen the first was a prompt and the second a
    // notice, so replaying either verbatim showed markup the user never saw.
    const parsed = interpretUserText(text);
    if (parsed.kind === 'output') {
      push({ role: 'notice', icon: 'command', text: parsed.text });
    } else if (parsed.text || images.length > 0 || documents) {
      const msg = { role: 'user', text: parsed.text || '' };
      if (typed !== null) msg.typedText = interpretUserText(typed).text || '';
      if (mentions.length) msg.mentions = mentions;
      if (images.length > 0) msg.images = images;
      if (documents) msg.documents = documents;
      // Read in the middle of a turn, so it opens none: nothing pages or forks on it
      if (queued !== null) msg.midTurn = true;
      // Carried so a fork can name the turn it discards (resumeDropsTurn)
      else if (obj.uuid) msg.uuid = obj.uuid;
      // The CLI's "[Request interrupted by user…]" line, written when the app
      // quit under the turn rather than when the user stopped it.
      if (obj.interruptedByShutdown === true) msg.interruptedByShutdown = true;
      push(msg);
    }
  }

  // The CLI reports an API failure as an ordinary assistant message wearing
  // a flag. The live renderer turns that into its error box; replayed as
  // text it came back looking like something Claude had chosen to say.
  if (isAssistantLine && isApiErrorMessage(obj) && obj.message?.content) {
    const blocks = Array.isArray(obj.message.content) ? obj.message.content : [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
    push({
      role: 'error',
      errorCode: typeof obj.error === 'string' ? obj.error : '',
      text
    });
  }

  // Compaction: the boundary is a notice of its own on screen, and the
  // summary the CLI writes back is transcript-only (skipped above).
  if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
    const meta = obj.compactMetadata || obj.compact_metadata || {};
    push({
      role: 'notice',
      icon: 'compact',
      preTokens: meta.preTokens || meta.pre_tokens || 0,
      postTokens: meta.postTokens || meta.post_tokens || 0,
    });
  }

  // A word from the CLI itself, as the chat shows it live
  if (obj.type === 'system') {
    const said = cliNoticeText(obj);
    if (said) push({ role: 'notice', icon: 'warning', text: said });
  }

  // Newer CLIs record a command's output here rather than as a user line
  if (obj.type === 'system' && obj.subtype === 'local_command' && typeof obj.content === 'string') {
    const printed = interpretUserText(obj.content);
    if (printed.kind === 'output') push({ role: 'notice', icon: 'command', text: printed.text });
  }

  // Assistant message
  if (isAssistantLine && obj.message?.content && !isApiErrorMessage(obj)) {
    const blocks = obj.message.content;
    // A reply an interrupt or a broken stream cut off (`aborted`, CLI 2.1.339+)
    // is marked on its text, and only when text is where it stopped: a text
    // block followed by a tool call or thinking was itself complete. The
    // renderer draws the mark (chat/abortedReply.js).
    const cutText = obj.aborted === true && Array.isArray(blocks)
      ? lastNonEmptyBlock(blocks)
      : null;
    for (const block of blocks) {
      if (block.type === 'text' && block.text) {
        push({
          role: 'assistant',
          type: 'text',
          text: block.text,
          ...(obj.uuid ? { uuid: obj.uuid } : {}),
          ...(block === cutText ? { aborted: true } : {}),
        });
      } else if (block.type === 'tool_use') {
        push({
          role: 'assistant',
          type: 'tool_use',
          toolName: block.name,
          toolInput: block.input,
          toolUseId: block.id
        });
      } else if (block.type === 'thinking' && block.thinking) {
        push({ role: 'assistant', type: 'thinking', text: block.thinking });
      }
    }
  }

  // Tool result
  // Not every line with a user message is one: the CLI also logs the requests it
  // sends, whose copies of the results only took room in the window.
  if (obj.type === 'tool_result' || ((!obj.type || obj.type === 'user') && obj.message?.role === 'user' && Array.isArray(obj.message?.content))) {
    const content = obj.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'tool_result') {
          const output = toolResultText(block);
          const msg = {
            role: 'tool_result',
            toolUseId: block.tool_use_id,
            output: output.slice(0, TOOL_OUTPUT_PREVIEW)
          };
          // Named as clipped, with the real size, so the card can say so and
          // ask for the rest instead of quietly showing the first 2 KB as if
          // that were the whole result.
          if (output.length > TOOL_OUTPUT_PREVIEW) {
            msg.outputTruncated = true;
            msg.outputLength = output.length;
          }
          if (toolOutcome(block.is_error, output) !== 'done') msg.isError = true;
          // What the user picked in an AskUserQuestion card, question by
          // question — the card replays as the answered summary it became,
          // rather than as a tool call named after nothing the user saw.
          const answers = obj.toolUseResult?.answers;
          if (answers && typeof answers === 'object' && !Array.isArray(answers)) msg.answers = answers;
          // Counted, not carried: whoever shows them asks for each (loadHistoryImage).
          const images = imagesIn(block.content).length;
          if (images) msg.imageCount = images;
          // Refused because the app quit while it waited, not by the user: a
          // question cut off that way is asked again (chat/interruptedQuestion.js).
          if (obj.interruptedByShutdown === true) msg.interruptedByShutdown = true;
          push(msg);
        }
      }
    }
  }

  return out;
}

// How much of the transcript is pulled in per step when walking it backwards.
// Big enough that a normal 400-message tail comes back in a handful of reads,
// small enough that opening a session on a 200 MB file never allocates more
// than this plus whatever one oversized line needs.
const REVERSE_BLOCK_BYTES = 256 * 1024;

/**
 * Walk a file's lines from the end, newest first.
 *
 * Lines here are not small: a 28 MB transcript in this repository holds 1239 of
 * them and single messages reach 1.2 MB, so a fixed read block lands mid-line
 * constantly. The leftover head of a block is carried into the next read and
 * only joined once its start is found, which is also why the callback receives
 * a Buffer rather than a string — decoding at a block boundary would cut a
 * multi-byte character in half. `\n` cannot appear inside one, so splitting on
 * it and decoding whole lines is safe.
 *
 * @param {string} filePath
 * @param {(line: Buffer) => boolean} onLine - Return true to stop the walk
 * @returns {Promise<void>}
 */
async function forEachLineFromEnd(filePath, onLine) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const { size } = await handle.stat();
    await walkLinesFromEnd(size, async (position, length) => {
      const block = Buffer.alloc(length);
      await handle.read(block, 0, length, position);
      return block;
    }, onLine);
  } catch { /* an unreadable transcript reads as an empty one */ } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The backwards walk itself, over any block reader: a local file handle, or a
 * remote `readRange` that only ever asks the host for the stretch it needs.
 *
 * @param {number} size - Bytes in the file
 * @param {(position: number, length: number) => Promise<Buffer>} readBlock
 * @param {(line: Buffer) => boolean} onLine - Return true to stop the walk
 * @returns {Promise<void>}
 */
async function walkLinesFromEnd(size, readBlock, onLine) {
  let position = size;
  // Head of an already-read block whose line starts further back, in file order
  let pending = [];
  let pendingLen = 0;

  while (position > 0) {
    const length = Math.min(REVERSE_BLOCK_BYTES, position);
    position -= length;
    const block = await readBlock(position, length);

    let end = length; // exclusive end of the stretch not yet handed out
    let idx = block.lastIndexOf(0x0A, end - 1);
    while (idx !== -1) {
      const tail = block.subarray(idx + 1, end);
      let line = tail;
      if (pendingLen > 0) {
        line = Buffer.concat([tail, ...pending], tail.length + pendingLen);
        pending = [];
        pendingLen = 0;
      }
      if (line.length > 0 && onLine(line) === true) return;
      end = idx;
      idx = end > 0 ? block.lastIndexOf(0x0A, end - 1) : -1;
    }
    if (end > 0) {
      pending.unshift(block.subarray(0, end));
      pendingLen += end;
    }
  }

  // Whatever is left once the start of the file is reached is its first line
  if (pendingLen > 0) {
    const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen);
    if (line.length > 0) onLine(line);
  }
}

/**
 * A transcript line, decoded. `readline` with `crlfDelay: Infinity` drops the
 * `\r` of a CRLF break, so this does too — otherwise a transcript written on
 * Windows would parse differently depending on which reader saw it.
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeLine(buf) {
  const end = buf.length > 0 && buf[buf.length - 1] === 0x0D ? buf.length - 1 : buf.length;
  return buf.toString('utf8', 0, end);
}

// Substrings a line must contain before it can possibly measure the context
// window (see contextTokensFromMessage: a usage block, a compact boundary's
// post-tokens, or the CLI's own count). Matched against the raw bytes, so a
// tail with no measurement in it is skipped without decoding or parsing.
const CONTEXT_HINTS = ['"usage"', 'ostTokens', 'ost_tokens', '"context_usage"'].map(s => Buffer.from(s));

/**
 * When a measuring line was written, in ms: the time of the conversation's
 * last API call, which is what its prompt cache counts from (the chat's idle
 * compaction, chat/idleCompact.js). 0 when the line carries no timestamp.
 * @param {object} obj - A parsed transcript line
 * @returns {number}
 */
function lineTime(obj) {
  const at = typeof obj?.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
  return Number.isFinite(at) ? at : 0;
}

/**
 * @param {Buffer} line
 * @returns {boolean} - Whether the line is worth parsing for context occupancy
 */
function mayMeasureContext(line) {
  for (const hint of CONTEXT_HINTS) {
    if (line.indexOf(hint) !== -1) return true;
  }
  return false;
}

/**
 * Load the tail of a transcript by reading it backwards.
 *
 * The window the chat replays is the last `limit` messages, so the cost of
 * opening a conversation should not depend on how long that conversation is.
 * Reading forward it did: the previous implementation streamed and JSON.parsed
 * all 28 MB of this repository's own session to keep the last 400 messages.
 *
 * Two things are read past the window, both bounded in practice:
 *
 * - one message more than `limit`, which is what tells truncation from a file
 *   that simply ends there. A line before the window that yields no message at
 *   all (CLI plumbing, a compaction summary) must not count as hidden history.
 * - the context occupancy, if the window happens not to contain a frame that
 *   measures it — a tail of subagent lines, or a session that ended on prompts.
 *   That keeps walking backwards on the byte pre-filter above, never parsing.
 *
 * @param {string} filePath
 * @param {number} limit - Max messages to return; always > 0 here
 * @returns {Promise<{messages: Array, total: number|null, truncated: boolean, contextTokens: number, contextAt: number}>}
 *   `contextAt`: when the line that measured `contextTokens` was written, 0 if unknown
 */
async function loadHistoryTail(filePath, limit) {
  return loadHistoryTailFrom((onLine) => forEachLineFromEnd(filePath, onLine), limit);
}

/**
 * loadHistoryTail over any backwards line walk, local or remote.
 * @param {(onLine: (line: Buffer) => boolean) => Promise<void>} walkFromEnd
 * @param {number} limit
 */
async function loadHistoryTailFrom(walkFromEnd, limit) {
  const pages = []; // messages per line, newest line first
  let collected = 0;
  let contextTokens = 0;
  let contextAt = 0;
  // What a later message took back. Walking backwards meets the replacement
  // before what it replaces, so one set is enough to skip those lines.
  const superseded = new Set();

  await walkFromEnd((raw) => {
    const wantMessages = collected <= limit;
    if (!wantMessages) {
      if (contextTokens > 0) return true;
      if (!mayMeasureContext(raw)) return false;
    }
    let obj;
    try {
      obj = JSON.parse(decodeLine(raw));
    } catch {
      return false; // skip malformed lines
    }
    // Nearest measurement to the end of the file wins, which walking backwards
    // makes the first one found. Sidechain frames measure someone else's
    // window and are rejected by contextTokensFromMessage.
    if (contextTokens === 0) {
      const turnTokens = contextTokensFromMessage(obj);
      if (turnTokens > 0) {
        contextTokens = turnTokens;
        contextAt = lineTime(obj);
      }
    }
    if (wantMessages) {
      for (const uuid of supersededUuids(obj)) superseded.add(uuid);
      // Not drawn, and not counted towards the window either: the live chat
      // removed it, so a replay showing it would be a different conversation.
      if (obj.uuid && superseded.has(obj.uuid)) return false;
      const msgs = collectLineMessages(obj);
      if (msgs.length > 0) {
        pages.push(msgs);
        collected += msgs.length;
      }
    }
    return false;
  });

  const messages = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    for (const msg of pages[i]) messages.push(msg);
  }

  // Realign the tail onto a user turn so the replay never opens mid tool-run.
  // More messages than `limit` here means the walk stopped early, which it only
  // does once it has seen one message beyond the window — so this is exactly
  // the condition the forward reader expressed as `dropped > 0`.
  let window = messages;
  let truncated = false;
  if (messages.length > limit) {
    let start = messages.length - limit;
    for (let i = start; i < messages.length; i++) {
      if (messages[i].role === 'user' && !messages[i].midTurn) { start = i; break; }
    }
    window = messages.slice(start);
    truncated = true;
  }

  // `total` is the whole file's message count, and reading backwards never
  // learns it: counting would mean parsing every line, which is the cost this
  // path exists to avoid. It is reported as null — not as a guess — whenever
  // the walk stopped early, and the chat labels its "earlier messages" marker
  // without a count in that case. When the session fits in the window the walk
  // reached the start of the file, so the count is exact.
  return { messages: window, total: truncated ? null : messages.length, truncated, contextTokens, contextAt };
}

/**
 * Load a transcript by streaming it forward, keeping a bounded window.
 *
 * Still the path for the two cases the tail-first read cannot serve: `limit 0`
 * (the whole conversation) and `until` (a fork), whose stop condition is an
 * uuid somewhere in the middle — walking backwards would have to find it before
 * knowing which messages precede it, which is the forward read again.
 *
 * @param {string} filePath
 * @param {number} limit - Max messages to return (tail). 0 = no limit.
 * @param {string|null} until - Stop reading after this message uuid
 * @returns {Promise<{messages: Array, total: number, truncated: boolean, contextTokens: number}>}
 */
function loadHistorySequential(filePath, limit, until) {
  return new Promise((resolve) => {
    const history = createSequentialHistory(limit, until);
    let done = false;
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    const finish = () => {
      if (done) return;
      done = true;
      rl.close();
      stream.destroy();
    };

    rl.on('line', (line) => {
      if (done) return;
      if (history.onLine(line)) finish();
    });

    rl.on('close', () => resolve(history.result()));
    rl.on('error', () => resolve({ messages: [], total: 0, truncated: false, contextTokens: 0 }));
  });
}

/**
 * The forward history reader's state, fed one line at a time by whichever
 * reader walks the file (a local stream, or remote chunks).
 *
 * @param {number} limit - Max messages to return (tail). 0 = no limit.
 * @param {string|null} until - Stop after this message uuid
 * @returns {{onLine: (line: string) => boolean, result: () => object}}
 *   `onLine` answers true once the fork point is reached and nothing more is wanted
 */
function createSequentialHistory(limit, until) {
  const messages = [];
  // Keep some slack above `limit` so the tail can be realigned onto a user-turn
  // boundary without re-reading the file.
  const maxKept = limit ? limit * 2 : Infinity;
  let total = 0;
  let dropped = 0;
  // Context occupancy at the last frame that measured it (a reply, or what a
  // compaction left), for the chat's context gauge. A resumed conversation
  // has no live session to ask until the user sends something, but the figure
  // is already on disk. Tracked across every line rather than the returned
  // window, so a trimmed replay still reports the real tail.
  let contextTokens = 0;
  let contextAt = 0;
  let done = false;
  // Messages a later line took back (shared/superseded-messages.js). Reading
  // forward, the replacement comes after what it replaces, so the messages
  // already kept are filtered when it arrives; each one remembers the line it
  // came from for that.
  const superseded = new Set();
  const lineOf = new WeakMap();

  function dropSuperseded(uuids) {
    let fresh = false;
    for (const uuid of uuids) {
      if (!superseded.has(uuid)) { superseded.add(uuid); fresh = true; }
    }
    if (!fresh) return;
    let kept = 0;
    for (const msg of messages) {
      if (!superseded.has(lineOf.get(msg))) messages[kept++] = msg;
    }
    total -= messages.length - kept;
    messages.length = kept;
  }

  function onLine(line) {
    if (done) return true;
    try {
      const obj = JSON.parse(line);

      // Sidechain lines are a subagent's own window, not this conversation's.
      const turnTokens = contextTokensFromMessage(obj);
      if (turnTokens > 0) {
        contextTokens = turnTokens;
        contextAt = lineTime(obj);
      }

      const takenBack = supersededUuids(obj);
      if (takenBack.length) dropSuperseded(takenBack);

      const lineSuperseded = !!obj.uuid && superseded.has(obj.uuid);
      for (const msg of lineSuperseded ? [] : collectLineMessages(obj)) {
        total++;
        if (obj.uuid) lineOf.set(msg, obj.uuid);
        messages.push(msg);
        if (messages.length > maxKept) {
          const excess = messages.length - limit;
          messages.splice(0, excess);
          dropped += excess;
        }
      }

      // Fork point reached: everything after it is discarded by the fork anyway
      if (until && obj.uuid === until) done = true;
    } catch { /* skip malformed lines */ }
    return done;
  }

  function result() {
    // Realign the tail onto a user turn so the replay never opens mid tool-run
    // `dropped > 0` matters on its own: a trim leaves exactly `limit` entries, so a
    // file ending right on a trim boundary would otherwise skip the realignment and
    // open mid tool-run.
    let window = messages;
    let droppedTotal = dropped;
    if (limit && (messages.length > limit || dropped > 0)) {
      let start = Math.max(0, messages.length - limit);
      for (let i = start; i < messages.length; i++) {
        if (messages[i].role === 'user' && !messages[i].midTurn) { start = i; break; }
      }
      droppedTotal += start;
      window = messages.slice(start);
    }
    return { messages: window, total, truncated: droppedTotal > 0, contextTokens, contextAt };
  }

  return { onLine, result };
}

/**
 * Load conversation history from a session JSONL file.
 * Returns the last `limit` simplified messages for the chat UI replay.
 * @param {string} projectPath - The project path
 * @param {string} sessionId - The session ID (UUID)
 * @param {object} [options]
 * @param {number} [options.limit] - Max messages to return (tail). 0 = no limit.
 * @param {string} [options.until] - Stop reading after this message uuid (fork point).
 * @returns {Promise<{messages: Array, total: number|null, truncated: boolean, contextTokens: number}>}
 *   `total` counts the whole file and is null when a truncated tail was read
 *   backwards, which never learns it — see loadHistoryTail.
 */
async function loadSessionHistory(projectPath, sessionId, options = {}) {
  const limit = options.limit === 0 ? 0 : (options.limit || DEFAULT_HISTORY_LIMIT);
  const until = options.until || null;
  if (isRemotePath(projectPath)) return loadRemoteSessionHistory(projectPath, sessionId, limit, until);

  // Find the JSONL file — uses indexed lookup
  const filePath = await resolveSessionFileInProject(projectPath, sessionId);
  if (!filePath) return { messages: [], total: 0, truncated: false, contextTokens: 0 };

  if (limit && !until) return loadHistoryTail(filePath, limit);
  return loadHistorySequential(filePath, limit, until);
}

// A single result can be far larger than anything worth putting on screen at
// once — a Read of a generated bundle, a test run that printed a megabyte. The
// card asks for the full text, not for an unbounded one.
const MAX_TOOL_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * The complete output of one tool_result, straight from the transcript.
 *
 * Replay ships a 2 KB preview per result (TOOL_OUTPUT_PREVIEW); this is how a
 * card gets the rest when the user expands it. The search runs backwards
 * because the results a user expands are the ones on screen, and those are the
 * tail — a card in the visible window is found in the first block or two,
 * without the file size mattering.
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {string} toolUseId
 * @param {string} [agentCallId] - the Agent call of the subagent that made it
 * @returns {Promise<{success: boolean, output?: string, length?: number, truncated?: boolean, error?: string}>}
 */
async function loadToolResultOutput(projectPath, sessionId, toolUseId, agentCallId) {
  if (!toolUseId || typeof toolUseId !== 'string') return { success: false, error: 'Missing tool use id' };
  if (isRemotePath(projectPath)) return loadRemoteToolResultOutput(projectPath, sessionId, toolUseId, agentCallId);

  const filePath = await localTranscript(projectPath, sessionId, agentCallId);
  if (!filePath) return { success: false, error: 'Session not found' };

  return findToolResultOutput((onLine) => forEachLineFromEnd(filePath, onLine), toolUseId);
}

/**
 * The search behind loadToolResultOutput, over any backwards line walk.
 * @param {(onLine: (line: Buffer) => boolean) => Promise<void>} walkFromEnd
 * @param {string} toolUseId
 */
async function findToolResultOutput(walkFromEnd, toolUseId) {
  const needle = Buffer.from(toolUseId, 'utf8');
  let found = null;

  await walkFromEnd((raw) => {
    // The id is a literal in the line it belongs to, so this rejects almost
    // every line for the cost of a memory scan — no decode, no parse.
    if (raw.indexOf(needle) === -1) return false;
    let obj;
    try {
      obj = JSON.parse(decodeLine(raw));
    } catch {
      return false;
    }
    const content = obj.message?.content;
    if (!Array.isArray(content)) return false;
    for (const block of content) {
      if (block.type === 'tool_result' && block.tool_use_id === toolUseId) {
        found = toolResultText(block);
        return true;
      }
    }
    return false;
  });

  if (found === null) return { success: false, error: 'Tool result not found' };
  const length = found.length;
  const clipped = length > MAX_TOOL_OUTPUT_BYTES;
  return {
    success: true,
    output: clipped ? found.slice(0, MAX_TOOL_OUTPUT_BYTES) : found,
    length,
    truncated: clipped
  };
}

// ─── Subagents ──────────────────────────────────────────────────────────────
// What a subagent did is not in its session's transcript but in one of its own,
// `<session>/subagents/agent-<id>.jsonl`, whose `.meta.json` names the Agent
// call that started it. A nested subagent's is in the same directory.

const SUBAGENT_META_READS = 8; // at once: a session can have started dozens
const subagentFiles = new Map(); // session file + Agent call -> transcript, which never moves

/**
 * @param {string} sessionFile
 * @param {string} agentCallId
 * @param {{ join: Function, list: (dir: string) => Promise<string[]>, read: (file: string) => Promise<string> }} io
 *   the machine the transcripts are on; a rejection is a lost connection
 * @returns {Promise<string|null>}
 */
async function findSubagentFile(sessionFile, agentCallId, { join, list, read }) {
  if (typeof agentCallId !== 'string' || !agentCallId) return null;
  const key = `${sessionFile}\n${agentCallId}`;
  if (subagentFiles.has(key)) return subagentFiles.get(key);
  const dir = join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
  const metas = (await list(dir)).filter(name => name.endsWith('.meta.json'));
  for (let i = 0; i < metas.length; i += SUBAGENT_META_READS) {
    const batch = metas.slice(i, i + SUBAGENT_META_READS);
    const calls = await Promise.all(batch.map(async (name) => {
      const text = await read(join(dir, name));
      try { return JSON.parse(text).toolUseId; } catch { return null; }
    }));
    const at = calls.indexOf(agentCallId);
    if (at === -1) continue;
    const file = join(dir, batch[at].replace(/\.meta\.json$/, '.jsonl'));
    if (subagentFiles.size >= 500) subagentFiles.clear();
    subagentFiles.set(key, file);
    return file;
  }
  return null;
}

/** The transcript a call was written to: its session's, or its subagent's. */
async function localTranscript(projectPath, sessionId, agentCallId) {
  const file = await resolveSessionFileInProject(projectPath, sessionId);
  if (!file || !agentCallId) return file;
  return findSubagentFile(file, agentCallId, {
    join: path.join,
    list: dir => fs.promises.readdir(dir).catch(() => []),
    read: name => fs.promises.readFile(name, 'utf8').catch(() => ''),
  });
}

// Of each text of a call's input. A subagent that wrote whole files would
// otherwise send them all to show its list of calls.
const SUBAGENT_INPUT_TEXT = 20000;

function clipInput(value) {
  if (typeof value === 'string') return value.length > SUBAGENT_INPUT_TEXT ? `${value.slice(0, SUBAGENT_INPUT_TEXT)}…` : value;
  if (Array.isArray(value)) return value.map(clipInput);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, clipInput(inner)]));
  return value;
}

/** What a subagent said and called, fed one line of its transcript at a time. */
function createSubagentCollector() {
  const steps = [];
  const calls = new Map();
  return {
    onLine(line) {
      let obj;
      try { obj = JSON.parse(line); } catch { return; }
      const content = obj?.message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (obj.type === 'assistant' && block?.type === 'text' && block.text?.trim()) {
          steps.push({ type: 'text', text: block.text });
        } else if (obj.type === 'assistant' && block?.type === 'tool_use' && !calls.has(block.id)) {
          const step = { type: 'tool', toolUseId: block.id, toolName: block.name, toolInput: clipInput(block.input || {}), done: false };
          calls.set(block.id, step);
          steps.push(step);
        } else if (obj.type === 'user' && block?.type === 'tool_result' && calls.has(block.tool_use_id)) {
          const step = calls.get(block.tool_use_id);
          step.done = true;
          const outcome = toolOutcome(block.is_error, toolResultText(block));
          if (outcome !== 'done') step.outcome = outcome;
        }
      }
    },
    result: () => ({ success: true, steps }),
  };
}

/**
 * What a subagent did, in order: its words and its calls. A call's output is
 * asked for by itself (loadToolResultOutput).
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {string} agentCallId - the Agent call that started it
 * @returns {Promise<{success: boolean, steps?: Array<object>, error?: string}>}
 */
async function loadSubagentHistory(projectPath, sessionId, agentCallId) {
  const missing = { success: false, error: 'Subagent transcript not found' };
  if (!agentCallId) return missing;
  const collector = createSubagentCollector();
  if (isRemotePath(projectPath)) {
    return withRemoteSessions(projectPath, async (ctx) => {
      const file = await remoteTranscript(ctx, sessionId, agentCallId);
      if (!file) return missing;
      await remoteReadLines(ctx, file, (line) => { collector.onLine(line); });
      return collector.result();
    });
  }
  const file = await localTranscript(projectPath, sessionId, agentCallId);
  if (!file) return missing;
  try {
    const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) collector.onLine(line);
  } catch {
    return missing;
  }
  return collector.result();
}

/**
 * One image of a conversation: the nth a tool returned, or the nth of a message
 * of the user's.
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {{ toolUseId?: string, uuid?: string, index?: number, agentCallId?: string }} which
 * @returns {Promise<{ base64: string, mediaType: string }|null>}
 */
async function loadHistoryImage(projectPath, sessionId, which) {
  if (isRemotePath(projectPath)) {
    return withRemoteSessions(projectPath, async (ctx) => {
      const file = await remoteTranscript(ctx, sessionId, which.agentCallId);
      return file ? findHistoryImage(remoteWalkFromEnd(ctx, file), which) : null;
    });
  }
  const filePath = await localTranscript(projectPath, sessionId, which.agentCallId);
  return filePath ? findHistoryImage((onLine) => forEachLineFromEnd(filePath, onLine), which) : null;
}

/** The search behind loadHistoryImage, over any backwards line walk. */
async function findHistoryImage(walkFromEnd, { toolUseId, uuid, index = 0 }) {
  const id = toolUseId || uuid;
  if (!id || typeof id !== 'string') return null;
  const needle = Buffer.from(id, 'utf8');
  let found = null;
  await walkFromEnd((raw) => {
    if (raw.indexOf(needle) === -1) return false;
    let obj;
    try {
      obj = JSON.parse(decodeLine(raw));
    } catch {
      return false;
    }
    const content = obj.message?.content;
    if (!Array.isArray(content)) return false;
    const holder = toolUseId
      ? content.find(b => b?.type === 'tool_result' && b.tool_use_id === toolUseId)?.content
      : obj.uuid === uuid ? content : null;
    if (!holder) return false;
    const image = imagesIn(holder)[index];
    if (image) found = { base64: image.source.data, mediaType: image.source.media_type || 'image/png' };
    return true;
  });
  return found;
}

/**
 * Read first N lines from a file
 */
async function readFirstLines(filePath, n) {
  return new Promise((resolve) => {
    const lines = [];
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      lines.push(line);
      if (lines.length >= n) { rl.close(); stream.destroy(); }
    });
    rl.on('close', () => resolve(lines));
    rl.on('error', () => resolve([]));
  });
}

/**
 * Extract a human-readable file path from a tool's input object.
 * @param {string} toolName
 * @param {object} input
 * @returns {string|null}
 */
function extractFilePath(toolName, input) {
  if (!input) return null;
  // Direct file path keys
  if (input.file_path) return input.file_path;
  if (input.notebook_path) return input.notebook_path;
  if (input.path) return input.path;
  // Bash: try to find first path-like token in command
  if (toolName === 'Bash' && typeof input.command === 'string') {
    const match = input.command.match(/(?:^|\s)((?:\/|\.\.?\/|~\/|[A-Za-z]:\\)[^\s"']+)/);
    if (match) return match[1];
  }
  return null;
}

/**
 * Truncate tool input for safe IPC transfer (prevents oversized payloads).
 * @param {object} input
 * @returns {object}
 */
function sanitizeToolInput(input) {
  if (!input) return {};
  const str = JSON.stringify(input);
  if (str.length > 2000) {
    return { _truncated: true, _preview: str.slice(0, 300) + '...' };
  }
  return input;
}

// The replay panel scrubs a whole session, but a session can hold tens of
// thousands of steps. Counters are computed over the entire file; only a window
// of steps is materialized and shipped to the renderer.
const DEFAULT_REPLAY_LIMIT = 2000;
// Tool results follow their call within a line or two, so this cap only matters
// for calls whose result never arrives (session cut mid-run).
const MAX_PENDING_TOOLS = 500;

/**
 * Parse a session JSONL file into a flat, ordered list of replay steps.
 * Each step is one of: prompt | tool | response | thinking
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {object} [options]
 * @param {number} [options.offset] - Index of the first step to return
 * @param {number} [options.limit] - Max steps to return. 0 = no limit.
 * @returns {Promise<{steps: Array, summary: object}>}
 */
async function parseSessionReplay(projectPath, sessionId, options = {}) {
  const offset = Math.max(0, options.offset || 0);
  const limit = options.limit === 0 ? 0 : (options.limit || DEFAULT_REPLAY_LIMIT);

  const emptySummary = () => ({
    totalSteps: 0, totalEstimatedTokens: 0, uniqueFileCount: 0,
    toolBreakdown: {}, offset, returned: 0, truncated: false
  });
  if (isRemotePath(projectPath)) return parseRemoteSessionReplay(projectPath, sessionId, offset, limit, emptySummary);

  // Find the JSONL file — uses indexed lookup
  const filePath = await resolveSessionFileInProject(projectPath, sessionId);
  if (!filePath) return { steps: [], summary: emptySummary() };

  // Single streaming pass: summary counters cover the whole file, but only the
  // requested window of steps is materialized. Buffering the raw lines first
  // retained 546 MB of heap on a 207 MB session before parsing even started.
  return new Promise((resolve) => {
    const replay = createReplayCollector(offset, limit);
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => replay.onLine(line));
    rl.on('close', () => resolve(replay.result()));
    rl.on('error', () => resolve({ steps: [], summary: emptySummary() }));
  });
}

/**
 * The replay parser's state, fed one line at a time by whichever reader walks
 * the transcript (a local stream, or remote chunks).
 * @param {number} offset - Index of the first step to return
 * @param {number} limit - Max steps to return. 0 = no limit.
 * @returns {{onLine: (line: string) => void, result: () => {steps: Array, summary: object}}}
 */
function createReplayCollector(offset, limit) {
  const steps = [];
  // Map toolUseId -> step object, so a later tool_result can be attached to it.
  // Holds out-of-window steps too, so their output still counts toward the summary.
  const pendingTools = new Map();
  const uniqueFiles = new Set();
  const toolBreakdown = {};
  let totalSteps = 0;
  let totalEstimatedTokens = 0;

  /** True when the step at this global index belongs to the requested window. */
  function keeps(index) {
    return limit === 0 || (index >= offset && steps.length < limit);
  }

  /** Count a text-ish step, and materialize it only if it is in the window. */
  function addTextStep(type, text, maxLen) {
    const index = totalSteps++;
    const tokens = Math.ceil(text.length / 4);
    totalEstimatedTokens += tokens;
    if (!keeps(index)) return;
    steps.push({ index, type, text: text.slice(0, maxLen), estimatedTokens: tokens });
  }

  function trackPendingTool(id, step) {
    if (id === undefined || id === null) return;
    pendingTools.set(id, step);
    // Results follow their call almost immediately; this only bounds the map
    // when a session was cut mid-call and a result never arrives.
    if (pendingTools.size > MAX_PENDING_TOOLS) {
      pendingTools.delete(pendingTools.keys().next().value);
    }
  }

  function attachToolResult(block) {
    const pending = pendingTools.get(block.tool_use_id);
    if (!pending) return;
    const out = typeof block.content === 'string' ? block.content
      : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
    pending.toolOutput = out.slice(0, 3000);
    const outcome = toolOutcome(block.is_error, out);
    if (outcome !== 'done') pending.outcome = outcome;
    const images = imagesIn(block.content).length;
    if (images) pending.imageCount = images;
    pending.estimatedOutputTokens = Math.ceil(out.length / 4);
    totalEstimatedTokens += pending.estimatedOutputTokens;
    pendingTools.delete(block.tool_use_id);
  }

  function onLine(line) {
    if (!line.trim()) return;
    try {
      const obj = JSON.parse(line);

      // ── User message ────────────────────────────────────────────────────
      if (obj.type === 'user' && obj.message) {
        const content = obj.message.content;
        if (typeof content === 'string') {
          if (content.trim()) addTextStep('prompt', content, 5000);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result') attachToolResult(block);
          }
          // Any plain text blocks are user prompts (rare but possible)
          const textBlocks = content.filter(b => b.type === 'text');
          if (textBlocks.length > 0) {
            const text = textBlocks.map(b => b.text).join('\n');
            if (text.trim()) addTextStep('prompt', text, 5000);
          }
        }
      }

      // ── Message that arrived during a turn ──────────────────────────────
      const queued = questionImagesOf(obj) ? null : queuedPromptOf(obj);
      if (queued !== null) {
        const { text } = readUserContent(queued);
        if (text.trim()) addTextStep('prompt', text, 5000);
      }

      // ── Assistant message ───────────────────────────────────────────────
      if ((obj.type === 'assistant' || (!obj.type && obj.message?.role === 'assistant')) && obj.message?.content) {
        for (const block of obj.message.content) {
          if (block.type === 'text' && block.text && block.text.trim()) {
            addTextStep('response', block.text, 5000);
          } else if (block.type === 'tool_use') {
            const index = totalSteps++;
            const fp = extractFilePath(block.name, block.input);
            const inputStr = JSON.stringify(block.input || {});
            const estimatedInputTokens = Math.ceil(inputStr.length / 4);
            totalEstimatedTokens += estimatedInputTokens;
            toolBreakdown[block.name] = (toolBreakdown[block.name] || 0) + 1;
            if (fp) uniqueFiles.add(fp);
            // Built even out of window: its result still feeds the token total,
            // and pendingTools is the only thing holding it.
            const step = {
              index, type: 'tool',
              toolUseId: block.id,
              toolName: block.name,
              toolInput: sanitizeToolInput(block.input),
              toolOutput: null,
              filePath: fp,
              estimatedInputTokens,
              estimatedOutputTokens: 0
            };
            if (keeps(index)) steps.push(step);
            trackPendingTool(block.id, step);
          } else if (block.type === 'thinking' && block.thinking) {
            addTextStep('thinking', block.thinking, 3000);
          }
        }
      }

      // ── Standalone tool_result (alternate JSONL format) ─────────────────
      if (obj.type === 'tool_result' && obj.message?.content) {
        for (const block of obj.message.content) {
          if (block.type === 'tool_result') attachToolResult(block);
        }
      }
    } catch { /* skip malformed lines */ }
  }

  function result() {
    return {
      steps,
      summary: {
        totalSteps,
        totalEstimatedTokens,
        uniqueFileCount: uniqueFiles.size,
        toolBreakdown,
        offset,
        returned: steps.length,
        truncated: limit > 0 && steps.length < totalSteps
      }
    };
  }

  return { onLine, result };
}

// ─── Session file changes ───────────────────────────────────────────────────
// Every file-editing tool call is already in the transcript, and Claude Code
// attaches the diff it computed alongside it as `toolUseResult.structuredPatch`
// — real hunks with exact oldStart/newStart line numbers. So "what did this
// session change" is a read, not something the app has to record as it goes,
// and the line numbers are the tool's own rather than a guess made afterwards
// by hunting for an anchor in a file that has since moved on.
//
// Works retroactively on every transcript already on disk, for terminal
// sessions as much as chat ones.

const FILE_EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Measured on real sessions: ~52 KB of patch for 59 edits. This is a runaway
// guard, not a budget anyone should reach.
const CHANGES_MAX_PATCH_BYTES = 8 * 1024 * 1024;

/** Additions and deletions in a structuredPatch. */
function countPatchLines(hunks) {
  let additions = 0, deletions = 0;
  for (const hunk of hunks || []) {
    for (const line of hunk.lines || []) {
      if (line[0] === '+') additions++;
      else if (line[0] === '-') deletions++;
    }
  }
  return { additions, deletions };
}

/** The path a file-editing tool call targeted. */
function editedPath(toolName, input) {
  if (!input) return null;
  if (toolName === 'NotebookEdit') return input.notebook_path || input.file_path || null;
  return input.file_path || null;
}

/**
 * Keep only what the renderer draws. A hunk's `lines` already carry their
 * +/-/space prefix, which is the whole payload.
 */
function normalizeHunks(patch) {
  const out = [];
  for (const h of patch || []) {
    if (!h || !Array.isArray(h.lines)) continue;
    out.push({
      oldStart: h.oldStart, oldLines: h.oldLines,
      newStart: h.newStart, newLines: h.newLines,
      lines: h.lines,
    });
  }
  return out;
}

// A Write that creates a file reports `type: "create"` with an EMPTY
// structuredPatch and the whole file in `content` — there was no previous
// version to diff against. Left alone that reads as "+0 -0, no diff
// available" on exactly the files a session added, which is the opposite of
// useful. Build the patch the tool would have produced.
const CREATED_FILE_MAX_LINES = 3000;

function patchForCreatedFile(content) {
  const text = String(content || '');
  if (!text) return [];
  let lines = text.split('\n');
  // A generated lockfile should not ship 40k rows over IPC.
  const truncated = lines.length > CREATED_FILE_MAX_LINES;
  if (truncated) lines = lines.slice(0, CREATED_FILE_MAX_LINES);
  return [{
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: lines.length,
    lines: lines.map(l => '+' + l),
  }];
}

/**
 * Every file a session edited, with the diff hunks behind each one.
 *
 * Deliberately does NOT go through sanitizeToolInput: that caps inputs at 2000
 * chars for the replay panel, which would empty out most of this.
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {object} [options]
 * @param {boolean} [options.statsOnly] - Skip the hunks, keep the counters.
 * @returns {Promise<{files: Array, totals: object}>}
 */
async function parseSessionFileChanges(projectPath, sessionId, options = {}) {
  const statsOnly = !!options.statsOnly;
  const empty = () => ({ files: [], totals: { files: 0, additions: 0, deletions: 0, edits: 0, truncated: false } });
  if (isRemotePath(projectPath)) return parseRemoteSessionFileChanges(projectPath, sessionId, statsOnly, empty);

  const filePath = await resolveSessionFileInProject(projectPath, sessionId);
  if (!filePath) return empty();

  return new Promise((resolve) => {
    const changes = createChangesCollector(statsOnly);
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    // Closing the readline interface does not release the file handle, and
    // Windows refuses to delete a file that still has one open.
    const release = () => { rl.close(); stream.destroy(); };

    rl.on('line', (line) => changes.onLine(line));

    rl.on('close', () => {
      release();
      resolve(changes.result());
    });
    rl.on('error', () => { release(); resolve(empty()); });
    stream.on('error', () => { release(); resolve(empty()); });
  });
}

/**
 * The file-changes parser's state, fed one line at a time by whichever reader
 * walks the transcript (a local stream, or remote chunks).
 * @param {boolean} statsOnly - Skip the hunks, keep the counters
 * @returns {{onLine: (line: string) => void, result: () => {files: Array, totals: object}}}
 */
function createChangesCollector(statsOnly) {
  const byPath = new Map();       // path -> entry
  const pendingEdits = new Map(); // tool_use_id -> path, until its result lands
  // A subagent tool call can appear both streamed and in the full assistant
  // message; ids keep each edit counted once.
  const seenToolUseIds = new Set();
  let patchBytes = 0;
  let truncated = false;

  function entryFor(path) {
    let entry = byPath.get(path);
    if (!entry) {
      entry = {
        path, additions: 0, deletions: 0, edits: 0,
        hunks: [], viaSubagent: false, lastEditedAt: null,
      };
      byPath.set(path, entry);
    }
    return entry;
  }

  function onLine(line) {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch { return; }

    // ── The call: note which file it targets, keyed by its id ──
    const isAssistant = obj.type === 'assistant' || (!obj.type && obj.message?.role === 'assistant');
    if (isAssistant && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block.type !== 'tool_use' || !FILE_EDIT_TOOLS.has(block.name)) continue;
        if (block.id && seenToolUseIds.has(block.id)) continue;
        const path = editedPath(block.name, block.input);
        if (!path) continue;
        if (block.id) seenToolUseIds.add(block.id);

        const entry = entryFor(path);
        entry.edits++;
        if (obj.isSidechain) entry.viaSubagent = true;
        if (obj.timestamp) entry.lastEditedAt = obj.timestamp;
        if (block.id) pendingEdits.set(block.id, path);
      }
    }

    // ── The result: the patch the tool actually applied ──
    // It rides as a sibling field on the line carrying the tool_result.
    const result = obj.toolUseResult;
    if (!result || typeof result !== 'object' || !Array.isArray(result.structuredPatch)) return;

    // Only patches belonging to a file-editing call we saw. Matching on the
    // result's own filePath instead would count any tool that happens to
    // carry a structuredPatch, which is how a Read ends up in the list.
    let path = null;
    if (Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block.type === 'tool_result' && pendingEdits.has(block.tool_use_id)) {
          path = pendingEdits.get(block.tool_use_id);
          pendingEdits.delete(block.tool_use_id);
          break;
        }
      }
    }
    if (!path) return;

    const entry = entryFor(path);
    const hunks = result.structuredPatch.length === 0 && result.type === 'create'
      ? patchForCreatedFile(result.content)
      : normalizeHunks(result.structuredPatch);
    const counts = countPatchLines(hunks);
    entry.additions += counts.additions;
    entry.deletions += counts.deletions;

    if (statsOnly) return;
    const bytes = JSON.stringify(hunks).length;
    if (patchBytes + bytes > CHANGES_MAX_PATCH_BYTES) { truncated = true; return; }
    patchBytes += bytes;
    entry.hunks.push(...hunks);
  }

  function result() {
    // An edit whose result never landed (session cut mid-call) leaves an
    // entry with zeroed counters; keep it, the file was still touched.
    const files = [...byPath.values()].sort(
      (a, b) => (b.additions + b.deletions) - (a.additions + a.deletions)
    );
    return {
      files,
      totals: {
        files: files.length,
        additions: files.reduce((n, f) => n + f.additions, 0),
        deletions: files.reduce((n, f) => n + f.deletions, 0),
        edits: files.reduce((n, f) => n + f.edits, 0),
        truncated,
      },
    };
  }

  return { onLine, result };
}

// ─── Session index cache ────────────────────────────────────────────────────
// Maps sessionId -> filePath, built per sessions directory on first scan.
// Avoids O(N) sequential file reads on every session lookup.
const _sessionIndex = new Map(); // sessionId -> filePath
const _indexedDirs = new Set();  // directories already indexed

async function buildSessionIndex(sessionsDir) {
  if (_indexedDirs.has(sessionsDir)) return;
  try {
    const files = await fs.promises.readdir(sessionsDir);
    const jsonlFiles = files.filter(f => f.endsWith('.jsonl'));
    await Promise.all(jsonlFiles.map(async f => {
      const filePath = path.join(sessionsDir, f);
      try {
        const head = await readFirstLines(filePath, 5);
        for (const line of head) {
          try {
            const obj = JSON.parse(line);
            if (obj.sessionId) {
              _sessionIndex.set(obj.sessionId, filePath);
              break;
            }
          } catch { /* skip malformed */ }
        }
      } catch { /* skip unreadable */ }
    }));
    _indexedDirs.add(sessionsDir);
  } catch { /* dir not found */ }
}

/**
 * Resolve the .jsonl file path for a given sessionId.
 * Tries sessionId.jsonl first, then uses an in-memory index (built on first scan).
 * If not found in the index, rebuilds it once (handles newly created sessions).
 * @param {string} sessionsDir
 * @param {string} sessionId
 * @returns {Promise<string|null>}
 */
async function resolveSessionFile(sessionsDir, sessionId) {
  // Try direct path first
  const direct = path.join(sessionsDir, `${sessionId}.jsonl`);
  try {
    await fs.promises.access(direct);
    return direct;
  } catch { /* not found by name */ }

  // The index spans every directory scanned so far, so a hit has to be checked
  // against the one being asked about. Returning another project's transcript
  // would put its history on screen while the CLI — which only ever looks under
  // the cwd it is launched with — resumes nothing at all.
  const inThisDir = () => {
    const cached = _sessionIndex.get(sessionId);
    return cached && path.dirname(cached) === sessionsDir ? cached : null;
  };

  // Try index
  await buildSessionIndex(sessionsDir);
  const cached = inThisDir();
  if (cached) return cached;

  // Not found — invalidate and rebuild once (session may be new)
  _indexedDirs.delete(sessionsDir);
  await buildSessionIndex(sessionsDir);
  return inThisDir();
}

/**
 * Resolve a session's transcript anywhere in the project — its own directory or
 * one of its worktrees'. Every read path uses this, so a session that moved into
 * a worktree still opens, replays, exports and deletes from the project it
 * belongs to, without its callers having to know where it ended up.
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @returns {Promise<string|null>}
 */
async function resolveSessionFileInProject(projectPath, sessionId) {
  const dirs = listProjectSessionDirs(projectPath).map(source => source.dir);

  // A transcript is normally named after its session, so one `access` per
  // directory answers this. Worth doing across all of them before any index is
  // built: `resolveSessionFile` rebuilds a directory's index when it misses,
  // and paying that for every worktree of a large repository is minutes of I/O
  // on the path that reports "session not found".
  for (const dir of dirs) {
    const direct = path.join(dir, `${sessionId}.jsonl`);
    try {
      await fs.promises.access(direct);
      return direct;
    } catch { /* keep looking */ }
  }

  // A renamed or forked transcript only carries the id inside, so fall back to
  // the index. Each directory is scanned at most once and the result is reused.
  for (const dir of dirs) {
    await buildSessionIndex(dir);
    const cached = _sessionIndex.get(sessionId);
    if (cached && path.dirname(cached) === dir) return cached;
  }

  // Still nothing: the session may have been created since the project's own
  // directory was indexed. Only that one is worth re-reading.
  return resolveSessionFile(dirs[0], sessionId);
}

/**
 * Delete a session .jsonl file
 * @param {string} projectPath
 * @param {string} sessionId
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function deleteSession(projectPath, sessionId) {
  if (isRemotePath(projectPath)) return deleteRemoteSession(projectPath, sessionId);
  const filePath = await resolveSessionFileInProject(projectPath, sessionId);
  if (!filePath) {
    return { success: false, error: 'Session file not found' };
  }
  await fs.promises.unlink(filePath);
  invalidateSessionsCache(projectPath);
  return { success: true };
}

// The Agent SDK, for the session mutations it owns (archive, unarchive).
// Loaded on first use, like ChatService loads it; replaced in tests.
let _sessionSdkOverride = null;
let _sessionSdkPromise = null;
function sessionSdk() {
  if (_sessionSdkOverride) return Promise.resolve(_sessionSdkOverride);
  if (!_sessionSdkPromise) _sessionSdkPromise = import('@anthropic-ai/claude-agent-sdk');
  return _sessionSdkPromise;
}

/** Test hook: the SDK module `setSessionArchived` calls, or null for the real one. */
function _setSessionSdk(sdk) {
  _sessionSdkOverride = sdk;
}

/** What a session mutation answers when the session is not there. */
function sessionNotFound() {
  return { success: false, code: 'SESSION_NOT_FOUND', error: 'Session not found' };
}

/**
 * Archive or unarchive a session. Local sessions go through the SDK's
 * `archiveSession` / `unarchiveSession`, which write the mark the CLI's own
 * `/resume` picker reads; a remote one gets the same file written on its host
 * (see setRemoteSessionArchived). Neither touches the transcript, and an
 * archived session stays resumable: a prompt sent in it unarchives it.
 *
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {boolean} archived
 * @returns {Promise<{success: boolean, archived?: boolean, code?: string, error?: string}>}
 */
async function setSessionArchived(projectPath, sessionId, archived) {
  if (typeof sessionId !== 'string' || !sessionId) return sessionNotFound();
  if (isRemotePath(projectPath)) return setRemoteSessionArchived(projectPath, sessionId, !!archived);
  // Checked here first so that an id from another project is never marked:
  // without `dir` the SDK would find it anywhere on the machine.
  const filePath = await resolveSessionFileInProject(projectPath, sessionId);
  if (!filePath) return sessionNotFound();
  const sdk = await sessionSdk();
  const mutate = archived ? sdk.archiveSession : sdk.unarchiveSession;
  if (typeof mutate !== 'function') throw new Error('This version of the Agent SDK cannot archive sessions');
  try {
    await mutate(sessionId, { dir: projectPath });
  } catch (err) {
    if (err?.code !== 'SESSION_NOT_FOUND') throw err;
    // The SDK resolves `dir` to its canonical path before encoding it, which
    // can name another directory than the one this app found the transcript
    // in (a symlinked or differently cased project path). The transcript
    // exists, so let the SDK look for it by id.
    try {
      await mutate(sessionId);
    } catch (retryErr) {
      if (retryErr?.code === 'SESSION_NOT_FOUND') return sessionNotFound();
      throw retryErr;
    }
  }
  invalidateSessionsCache(projectPath);
  return { success: true, archived: !!archived };
}

// ─── Moving a session between projects ──────────────────────────────────────
//
// Claude Code files a session under the directory encoding of the cwd it was
// started in, and finds it again by encoding the cwd it is launched with. The
// runtime cwd comes from the spawn (TerminalService passes `cwd: project.path`
// alongside `--resume <id>`), NOT from the transcript — so re-filing the
// transcript is enough to make a session resumable from another project, and
// the `cwd` recorded on each line is left alone as the historical record it is.
//
// A session is not one file: `<uuid>.jsonl` usually has a sibling `<uuid>/`
// directory holding subagent transcripts, workflow scripts and tool results.
// Both move together.

/** Byte size of a file. */
async function fileSize(filePath) {
  return (await fs.promises.stat(filePath)).size;
}

/** True when the path exists. */
async function exists(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recursively move a directory. Falls back to copy+remove across devices, and
 * also when the target already exists: a session that ran in the target project
 * too has left a sidecar there, and both sets of files belong to that same
 * session, so they are merged rather than refused.
 */
async function moveDirectory(from, to) {
  if (!(await exists(to))) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
    }
  }
  await fs.promises.cp(from, to, { recursive: true, force: true });
  await fs.promises.rm(from, { recursive: true, force: true });
}

/**
 * Put a moved sidecar back where it came from.
 * When the target already held one the two were merged, and merged files cannot
 * be told apart again — the sidecar then stays put and the caller says so.
 * @returns {Promise<boolean>} true when the source sidecar was restored
 */
async function rollbackSidecar(sourceSidecar, targetSidecar, targetSidecarPreexisted) {
  if (targetSidecarPreexisted) return false;
  try {
    await moveDirectory(targetSidecar, sourceSidecar);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move a session's transcript (and its sidecar directory) to another project.
 *
 * Copies before deleting rather than renaming: the two directories can sit on
 * different volumes, and a half-finished rename would lose the transcript.
 * Nothing is published in the target until the sidecar is across, and anything
 * already published is undone if a later step fails.
 *
 * @param {string} sessionId
 * @param {string} fromProjectPath
 * @param {string} toProjectPath
 * @returns {Promise<{success: boolean, error?: string, code?: string, movedSidecar?: boolean, warnings?: string[]}>}
 */
async function moveSession(sessionId, fromProjectPath, toProjectPath) {
  if (!sessionId || !fromProjectPath || !toProjectPath) {
    return { success: false, code: 'bad-request', error: 'sessionId, fromProjectPath and toProjectPath are required' };
  }
  // Moving re-files a transcript between two local directories. A remote
  // session lives on its host, and a local one cannot be moved onto a host.
  if (isRemotePath(fromProjectPath) || isRemotePath(toProjectPath)) {
    return { success: false, code: 'remote', error: require('../../shared/remote-capabilities').refusal('sessionMove').message };
  }

  const toDir = getProjectSessionsDir(toProjectPath);

  // The source is looked up across the project's worktrees too, and the move
  // starts from wherever the transcript actually is. Moving a session out of a
  // worktree is the one way to re-attach it to a project for good, so refusing
  // exactly those would be refusing the useful case.
  const sourceFile = await resolveSessionFileInProject(fromProjectPath, sessionId);
  if (!sourceFile) {
    return { success: false, code: 'not-found', error: 'Session file not found' };
  }
  const fromDir = path.dirname(sourceFile);
  if (fromDir === toDir) {
    return { success: false, code: 'same-project', error: 'Source and target project are the same' };
  }

  const fileName = path.basename(sourceFile);
  const targetFile = path.join(toDir, fileName);
  try {
    await fs.promises.access(targetFile);
    return { success: false, code: 'collision', error: 'A session with this id already exists in the target project' };
  } catch { /* free, as expected */ }

  await fs.promises.mkdir(toDir, { recursive: true });

  const warnings = [];
  const tempFile = `${targetFile}.moving`;
  const sourceSidecar = path.join(fromDir, sessionId);
  const targetSidecar = path.join(toDir, sessionId);
  let movedSidecar = false;
  // The target may already hold a sidecar from a run that happened there. If it
  // does, a rollback must not touch it — those files predate this move.
  const targetSidecarPreexisted = await exists(targetSidecar);
  let published = false;

  try {
    // Claude Code appends to the transcript of a live session. Comparing the
    // size on both sides of the copy catches that, and a stat costs nothing
    // next to reading a file that can reach 200 MB.
    const sizeBefore = await fileSize(sourceFile);
    await fs.promises.copyFile(sourceFile, tempFile);
    const sizeAfter = await fileSize(sourceFile);
    if (sizeBefore !== sizeAfter) {
      await fs.promises.rm(tempFile, { force: true });
      return { success: false, code: 'session-live', error: 'The session was written to while copying — close it and try again' };
    }

    const copiedSize = await fileSize(tempFile);
    if (copiedSize !== sizeBefore) {
      await fs.promises.rm(tempFile, { force: true });
      return { success: false, code: 'verify-failed', error: `Copy is incomplete (${copiedSize}/${sizeBefore} bytes)` };
    }

    // Sidecar first: subagent transcripts, workflow scripts, tool results. It is
    // the one step that is not atomic, so it runs while nothing is published yet
    // and a failure can still abort cleanly.
    let hasSidecar = false;
    try {
      hasSidecar = (await fs.promises.stat(sourceSidecar)).isDirectory();
    } catch { /* no sidecar, which is normal for short sessions */ }
    if (hasSidecar) {
      await moveDirectory(sourceSidecar, targetSidecar);
      movedSidecar = true;
    }

    // Re-check: the first look happened before the copy, which is not instant
    if (await exists(targetFile)) {
      await fs.promises.rm(tempFile, { force: true });
      if (movedSidecar) await rollbackSidecar(sourceSidecar, targetSidecar, targetSidecarPreexisted);
      return { success: false, code: 'collision', error: 'A session with this id already exists in the target project' };
    }

    await fs.promises.rename(tempFile, targetFile);
    published = true;

    // Only now is the source expendable
    await fs.promises.unlink(sourceFile);
  } catch (err) {
    // Undo what was already published: without this a failing unlink would
    // leave the session sitting in both projects at once.
    await fs.promises.rm(tempFile, { force: true }).catch(() => {});
    if (published) await fs.promises.rm(targetFile, { force: true }).catch(() => {});
    if (movedSidecar) {
      const restored = await rollbackSidecar(sourceSidecar, targetSidecar, targetSidecarPreexisted);
      if (!restored) warnings.push('sidecar-not-restored');
    }
    return { success: false, code: 'io-error', error: err.message, warnings };
  }

  // resolveSessionFile memoizes sessionId -> filePath per directory
  _sessionIndex.delete(sessionId);
  _indexedDirs.delete(fromDir);
  _indexedDirs.delete(toDir);
  // Both listings changed, and the move is exactly when the user looks at them
  invalidateSessionsCache(fromProjectPath);
  invalidateSessionsCache(toProjectPath);

  // A session that ran across several worktrees leaves sidecars in each of
  // those projects. They belong to the runs that happened there, so they stay.
  const strays = await findStraySidecars(sessionId, [fromDir, toDir]);
  if (strays.length > 0) {
    warnings.push(`left-sidecars:${strays.length}`);
  }

  return { success: true, movedSidecar, warnings, targetFile };
}

/**
 * Sidecar directories for this session sitting under other projects.
 * @param {string} sessionId
 * @param {string[]} ignoredDirs
 * @returns {Promise<string[]>}
 */
async function findStraySidecars(sessionId, ignoredDirs = []) {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  const ignored = new Set(ignoredDirs);
  let entries;
  try {
    entries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = await Promise.all(entries.map(async (entry) => {
    if (!entry.isDirectory()) return null;
    const dir = path.join(projectsDir, entry.name);
    if (ignored.has(dir)) return null;
    const sidecar = path.join(dir, sessionId);
    try {
      const stat = await fs.promises.stat(sidecar);
      return stat.isDirectory() ? sidecar : null;
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

/**
 * Export a session as Markdown or JSON
 * @param {string} projectPath
 * @param {string} sessionId
 * @param {'markdown'|'json'} format
 * @returns {Promise<{success: boolean, content?: string, error?: string}>}
 */
async function exportSession(projectPath, sessionId, format) {
  return formatSessionExport(sessionId, await parseSessionReplay(projectPath, sessionId), format);
}

/**
 * The export document for a parsed replay. Shared by local and remote
 * sessions: a remote one is read over the channel, and the renderer writes
 * the result to a local file either way.
 * @param {string} sessionId
 * @param {{steps: Array, summary: object}} replay
 * @param {'markdown'|'json'} format
 * @returns {{success: boolean, content: string}}
 */
function formatSessionExport(sessionId, { steps, summary }, format) {
  if (format === 'json') {
    return { success: true, content: JSON.stringify({ sessionId, summary, steps }, null, 2) };
  }

  // Markdown format
  const lines = [];
  lines.push(`# Session Replay: ${sessionId}`);
  lines.push('');
  lines.push(`- **Steps:** ${summary.totalSteps}`);
  lines.push(`- **Estimated tokens:** ~${summary.totalEstimatedTokens}`);
  lines.push(`- **Files touched:** ${summary.uniqueFileCount}`);
  if (summary.toolBreakdown) {
    const tools = Object.entries(summary.toolBreakdown).sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n} (${c})`).join(', ');
    lines.push(`- **Tools:** ${tools}`);
  }
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const step of steps) {
    if (step.type === 'prompt') {
      lines.push(`## User Prompt`);
      lines.push('');
      lines.push(`> ${step.text.replace(/\n/g, '\n> ')}`);
      lines.push('');
    } else if (step.type === 'response') {
      lines.push(`## Assistant Response`);
      lines.push('');
      lines.push(step.text);
      lines.push('');
    } else if (step.type === 'thinking') {
      lines.push(`<details><summary>Thinking</summary>`);
      lines.push('');
      lines.push(step.text);
      lines.push('');
      lines.push('</details>');
      lines.push('');
    } else if (step.type === 'tool') {
      lines.push(`### Tool: ${step.toolName}${step.filePath ? ` — \`${step.filePath}\`` : ''}${step.outcome ? ` (${step.outcome})` : ''}`);
      lines.push('');
      if (step.toolInput && !step.toolInput._truncated) {
        lines.push('```json');
        lines.push(JSON.stringify(step.toolInput, null, 2));
        lines.push('```');
      }
      if (step.toolOutput) {
        lines.push('');
        lines.push('<details><summary>Output</summary>');
        lines.push('');
        lines.push('```');
        lines.push(step.toolOutput);
        lines.push('```');
        lines.push('');
        lines.push('</details>');
      }
      lines.push('');
    }
  }

  return { success: true, content: lines.join('\n') };
}

// ─── Remote (SSH) projects ──────────────────────────────────────────────────
//
// A remote project's transcripts are on its host, under the remote
// `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<encoded remote path>`
// (design/remote-ssh.md section 5.3). They are read over the command channel
// through `remoteFs`, and fed to the same parsers as a local transcript:
//
// - the listing is one request (`listSessionFiles`): size, mtime, the head
//   and the title/timestamp lines of the tail of every transcript, cached by
//   (profile, project path, directory mtime);
// - history stays tail-first, `readRange` on the end of the file only;
// - replay, changes, export and a sequential history walk the file forward in
//   chunks;
// - delete is a remote `rm`; export reads remotely and the renderer writes the
//   result locally; move is refused.
//
// Worktree discovery is skipped (it walks local directories). Nothing here
// ever names a host: the URI is resolved in main through `projectTarget`,
// which only answers for a configured profile and a registered project.
//
// While the host is not connected, the listing answers `disconnected: true`
// and the other readers fail with `code: 'EREMOTE'`, so the UI can say where
// the history is instead of showing an empty list.

/** A remote listing is reused while its directory mtime holds, for this long. */
const REMOTE_SESSIONS_CACHE_MS = 15000;
const _remoteListingCache = new Map(); // `${profileId}|${remotePath}|${dirMtimeMs}` -> { at, listing }

/** A session id names a file in the remote sessions directory, so it is checked, never quoted into a path. */
const REMOTE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

let _remoteDepsOverride = null;

/** Main-process collaborators of the remote readers; replaced in tests. */
function remoteDeps() {
  if (_remoteDepsOverride) return _remoteDepsOverride;
  return {
    resolveTarget: (p) => require('../utils/projectTarget').resolveTarget(p),
    getStatus: (profileId) => require('../services/SshHostService').getStatus(profileId),
    createFs: (profileId) => require('../utils/remoteFs').createRemoteFs(require('../services/SshHostService').runner(profileId)),
    now: () => Date.now(),
  };
}

/**
 * Test hook: swap the collaborators (and drop the listing cache).
 * @param {{resolveTarget: Function, getStatus: Function, createFs: Function, now?: Function}|null} deps
 */
function _setRemoteDeps(deps) {
  _remoteDepsOverride = deps;
  _remoteListingCache.clear();
}

function isTransportError(err) {
  return Boolean(err && err.code === 'EREMOTE');
}

function disconnectedError(ctx) {
  const err = new Error(`Not connected to ${ctx.host || 'the remote host'}: the history of this project lives there`);
  err.code = 'EREMOTE';
  err.reason = 'disconnected';
  err.host = ctx.host || '';
  return err;
}

/**
 * Resolve a remote project path to everything its readers need, or to a
 * `disconnected` marker when the host is not connected (nothing here connects
 * a host: opening the project does).
 * @param {string} projectUri
 */
async function remoteSessionContext(projectUri) {
  const deps = remoteDeps();
  const target = await deps.resolveTarget(projectUri);
  if (!target || target.kind !== 'remote') throw new Error('Not a remote project path');
  const status = deps.getStatus(target.profileId) || {};
  const base = {
    profileId: target.profileId,
    host: target.host || '',
    remotePath: target.remotePath,
    uri: projectUri,
    state: status.state || 'idle',
  };
  if (status.state !== 'connected') return { ...base, disconnected: true };
  const dir = getRemoteSessionsDir(target.remotePath, status.capabilities);
  if (!dir) return { ...base, disconnected: true };
  return { ...base, disconnected: false, dir, sfs: deps.createFs(target.profileId), now: deps.now || Date.now };
}

/** Drop the cached listings of one remote project. */
function invalidateRemoteListing(profileId, remotePath) {
  const prefix = `${profileId}|${remotePath}|`;
  for (const key of [..._remoteListingCache.keys()]) {
    if (key.startsWith(prefix)) _remoteListingCache.delete(key);
  }
}

/**
 * The listing of a remote sessions directory, from the cache when the
 * directory has not changed since (one stat), from the host otherwise (one
 * request). A directory that does not exist yet is an empty listing.
 */
async function remoteListing(ctx) {
  const empty = { dirMtimeMs: null, index: null, files: [] };
  let stat;
  try {
    stat = await ctx.sfs.stat(ctx.dir);
  } catch (err) {
    if (err.code === 'ENOENT') return empty;
    throw err;
  }
  const key = `${ctx.profileId}|${ctx.remotePath}|${stat.mtimeMs}`;
  const hit = _remoteListingCache.get(key);
  if (hit && ctx.now() - hit.at < REMOTE_SESSIONS_CACHE_MS) return hit.listing;
  let listing;
  try {
    listing = await ctx.sfs.listSessionFiles(ctx.dir);
  } catch (err) {
    if (err.code === 'ENOENT') return empty;
    throw err;
  }
  invalidateRemoteListing(ctx.profileId, ctx.remotePath);
  _remoteListingCache.set(key, { at: ctx.now(), listing });
  return listing;
}

/** The whole lines of a listed head, as `readline` would have handed them over. */
function listedHeadLines(file) {
  const lines = String(file.head || '').split('\n');
  // A head cut by the byte cap ends in the middle of a line
  if (file.headTruncated) lines.pop();
  return lines.map(line => line.replace(/\r$/, ''));
}

/**
 * The sessions of a remote project, or where they are when they cannot be read.
 * @param {string} projectUri
 * @param {{includeArchived?: boolean}} [options]
 * @returns {Promise<{sessions: Array, disconnected: boolean, host: string, state?: string, error?: string}>}
 */
async function getRemoteSessionsListing(projectUri, options) {
  let ctx;
  try {
    ctx = await remoteSessionContext(projectUri);
  } catch (err) {
    console.warn('[claude-sessions] Remote project could not be resolved:', err.message);
    return { sessions: [], disconnected: false, host: '', error: err.message };
  }
  if (ctx.disconnected) return { sessions: [], disconnected: true, host: ctx.host, state: ctx.state };
  try {
    const listing = await remoteListing(ctx);
    const hintsByPath = new Map();
    const archiveByPath = new Map();
    const entries = [];
    for (const file of listing.files) {
      const info = newSessionInfo();
      for (const line of listedHeadLines(file).slice(0, SESSION_INFO_MAX_LINES)) applySessionInfoLine(info, line);
      // Skip sidechain sessions, and files too small to be a conversation
      if (info.isSidechain) continue;
      const size = file.size || 0;
      if (size < 200) continue;
      const filePath = path.posix.join(ctx.dir, file.name);
      hintsByPath.set(filePath, file.hints || []);
      // The listing reads `<name without .jsonl>/archived.json`, which is the
      // session's own directory for every transcript named after its id
      const sid = info.sessionId || file.name.replace('.jsonl', '');
      if (file.archive && file.name === `${sid}.jsonl`) archiveByPath.set(filePath, parseArchiveRecord(file.archive));
      entries.push({
        sessionId: info.sessionId || file.name.replace('.jsonl', ''),
        summary: '',
        title: '',
        customTitle: '',
        aiTitle: '',
        firstPrompt: info.firstPrompt || '',
        messageCount: info.messageCount || 0,
        modified: new Date(file.mtimeMs || 0).toISOString(),
        size,
        filePath,
        gitBranch: info.gitBranch,
        // Resumed where it lives: the project, on its host
        cwd: ctx.uri,
        worktree: null,
        worktreeMissing: false,
      });
    }
    if (listing.index) {
      try { applySessionsIndex(entries, listing.index); } catch { /* index may be stale or cut, that's ok */ }
    }
    const sessions = await rankSessions(
      entries,
      async (session, opts) => scanTitleLines((hintsByPath.get(session.filePath) || []).map(h => h.text), opts),
      async (session) => archiveByPath.get(session.filePath) || null,
    );
    return { sessions: withoutArchived(sessions, options), disconnected: false, host: ctx.host };
  } catch (err) {
    if (isTransportError(err)) return { sessions: [], disconnected: true, host: ctx.host, state: ctx.state };
    console.error('[claude-sessions] Remote listing failed:', err.message);
    return { sessions: [], disconnected: false, host: ctx.host, error: err.message };
  }
}

/**
 * Where a remote session's transcript is: `<id>.jsonl` first, then the
 * listing's heads (a renamed or forked transcript only carries its id inside).
 * @returns {Promise<string|null>}
 */
async function resolveRemoteSessionFile(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !REMOTE_SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return null;
  const direct = path.posix.join(ctx.dir, `${sessionId}.jsonl`);
  try {
    const stat = await ctx.sfs.stat(direct);
    if (stat && stat.isFile) return direct;
  } catch (err) {
    if (isTransportError(err)) throw err;
  }
  const listing = await remoteListing(ctx);
  for (const file of listing.files) {
    for (const line of listedHeadLines(file).slice(0, 5)) {
      try {
        const obj = JSON.parse(line);
        if (obj.sessionId) {
          if (obj.sessionId === sessionId) return path.posix.join(ctx.dir, file.name);
          break;
        }
      } catch { /* skip malformed */ }
    }
  }
  return null;
}

/** localTranscript, on the host. */
async function remoteTranscript(ctx, sessionId, agentCallId) {
  const file = await resolveRemoteSessionFile(ctx, sessionId);
  if (!file || !agentCallId) return file;
  const orLost = empty => (err) => {
    if (isTransportError(err)) throw err;
    return empty;
  };
  return findSubagentFile(file, agentCallId, {
    join: path.posix.join,
    list: dir => ctx.sfs.readdir(dir).then(entries => entries.map(entry => entry.name), orLost([])),
    read: name => ctx.sfs.readFile(name).then(({ data }) => data.toString('utf8'), orLost('')),
  });
}

/** A backwards line walk over a remote transcript that only asks for the blocks it reaches. */
function remoteWalkFromEnd(ctx, file) {
  return async (onLine) => {
    try {
      const stat = await ctx.sfs.stat(file);
      await walkLinesFromEnd(stat.size || 0, async (position, length) => {
        const block = await ctx.sfs.readRange(file, position, length);
        if (!block || block.length !== length) throw new Error('The transcript changed size while it was read');
        return block;
      }, onLine);
    } catch (err) {
      // A lost connection is reported; anything else reads as the local
      // walker reads an unreadable file: as what was read so far.
      if (isTransportError(err)) throw err;
    }
  };
}

/** A forward line walk over a remote transcript, in chunks. */
async function remoteReadLines(ctx, file, onLine) {
  try {
    await ctx.sfs.readLines(file, onLine);
  } catch (err) {
    if (isTransportError(err)) throw err;
  }
}

/** Run `fn` with a connected context, or fail with the `disconnected` error. */
async function withRemoteSessions(projectUri, fn) {
  const ctx = await remoteSessionContext(projectUri);
  if (ctx.disconnected) throw disconnectedError(ctx);
  try {
    return await fn(ctx);
  } catch (err) {
    if (isTransportError(err) && !err.host) err.host = ctx.host;
    throw err;
  }
}

function loadRemoteSessionHistory(projectUri, sessionId, limit, until) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await resolveRemoteSessionFile(ctx, sessionId);
    if (!file) return { messages: [], total: 0, truncated: false, contextTokens: 0 };
    if (limit && !until) return loadHistoryTailFrom(remoteWalkFromEnd(ctx, file), limit);
    const history = createSequentialHistory(limit, until);
    await remoteReadLines(ctx, file, (line) => history.onLine(line));
    return history.result();
  });
}

function loadRemoteToolResultOutput(projectUri, sessionId, toolUseId, agentCallId) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await remoteTranscript(ctx, sessionId, agentCallId);
    if (!file) return { success: false, error: 'Session not found' };
    return findToolResultOutput(remoteWalkFromEnd(ctx, file), toolUseId);
  });
}

function parseRemoteSessionReplay(projectUri, sessionId, offset, limit, emptySummary) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await resolveRemoteSessionFile(ctx, sessionId);
    if (!file) return { steps: [], summary: emptySummary() };
    const replay = createReplayCollector(offset, limit);
    await remoteReadLines(ctx, file, (line) => { replay.onLine(line); });
    return replay.result();
  });
}

function parseRemoteSessionFileChanges(projectUri, sessionId, statsOnly, empty) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await resolveRemoteSessionFile(ctx, sessionId);
    if (!file) return empty();
    const changes = createChangesCollector(statsOnly);
    await remoteReadLines(ctx, file, (line) => { changes.onLine(line); });
    return changes.result();
  });
}

function deleteRemoteSession(projectUri, sessionId) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await resolveRemoteSessionFile(ctx, sessionId);
    if (!file) return { success: false, error: 'Session file not found' };
    await ctx.sfs.rm(file);
    invalidateRemoteListing(ctx.profileId, ctx.remotePath);
    return { success: true };
  });
}

/**
 * Archive or unarchive a session on its host. The SDK cannot reach a remote
 * transcript, so the app writes the very file it writes locally,
 * `<sessions dir>/<sessionId>/archived.json`, with an atomic write (temp file
 * and rename) through the remote fs. That is safe beside a running CLI: the
 * transcript itself is never opened, let alone appended to. The time is this
 * machine's clock, which only matters if the host's is far off: a prompt sent
 * on the host is compared with it.
 */
function setRemoteSessionArchived(projectUri, sessionId, archived) {
  return withRemoteSessions(projectUri, async (ctx) => {
    const file = await resolveRemoteSessionFile(ctx, sessionId);
    // Only a transcript named after its session carries a mark (the SDK's rule)
    if (!file || path.posix.basename(file) !== `${sessionId}.jsonl`) return sessionNotFound();
    const sidecar = path.posix.join(path.posix.dirname(file), sessionId);
    await ctx.sfs.mkdir(sidecar);
    await ctx.sfs.writeFile(path.posix.join(sidecar, ARCHIVE_FILE), archiveRecordText(archived));
    invalidateRemoteListing(ctx.profileId, ctx.remotePath);
    return { success: true, archived };
  });
}

/** The fields an IPC failure adds when the host, not the transcript, is the problem. */
function remoteFailure(err) {
  return isTransportError(err) ? { disconnected: true, host: err.host || '' } : {};
}

// Built on first use: most sessions never ask for a brief.
let _sessionBriefs = null;
function sessionBriefs() {
  if (!_sessionBriefs) {
    const { SessionBriefService } = require('../services/SessionBriefService');
    const { dataDir } = require('../utils/paths');
    _sessionBriefs = new SessionBriefService({
      loadMessages: async (projectPath, sessionId) => (await loadSessionHistory(projectPath, sessionId, { limit: 0 })).messages,
      loadTail: (projectPath, sessionId, limit) => loadSessionHistory(projectPath, sessionId, { limit }),
      runPrompt: (opts) => require('../services/ChatService').runHaikuPrompt(opts),
      dir: path.join(dataDir, 'session-briefs'),
    });
  }
  return _sessionBriefs;
}

/**
 * Register Claude IPC handlers
 */
function registerClaudeHandlers() {
  // Get Claude sessions for a project
  // A remote project answers `{ sessions, disconnected, host }` when asked
  // `withStatus`, so the UI can say where its history is rather than show an
  // empty list; every other caller keeps receiving the bare array.
  // Archived sessions are left out unless the caller passes `includeArchived`:
  // only the session lists that offer to show them ask for them.
  ipcMain.handle('claude-sessions', async (event, projectPath, options) => {
    const listOptions = { includeArchived: !!(options && options.includeArchived) };
    if (isRemotePath(projectPath)) {
      const listing = await getRemoteSessionsListing(projectPath, listOptions);
      return options && options.withStatus ? listing : listing.sessions;
    }
    return getClaudeSessions(projectPath, listOptions);
  });

  // Load full session history for chat UI replay
  ipcMain.handle('chat-load-history', async (event, { projectPath, sessionId, limit, until }) => {
    try {
      const { messages, total, truncated, contextTokens, contextAt = 0 } = await loadSessionHistory(projectPath, sessionId, { limit, until });
      return { success: true, messages, total, truncated, contextTokens, contextAt };
    } catch (err) {
      console.error('[chat-load-history] Error:', err.message);
      return { success: false, error: err.message, messages: [], total: 0, truncated: false, contextTokens: 0, ...remoteFailure(err) };
    }
  });

  // The full text of one tool result, for a replayed card the user expanded.
  // History only carries a preview of each; without this the rest of a tool's
  // output was simply unreachable in a resumed conversation.
  ipcMain.handle('chat-tool-output', async (event, { projectPath, sessionId, toolUseId, agentCallId }) => {
    try {
      return await loadToolResultOutput(projectPath, sessionId, toolUseId, agentCallId);
    } catch (err) {
      console.error('[chat-tool-output] Error:', err.message);
      return { success: false, error: err.message, ...remoteFailure(err) };
    }
  });

  // One image a tool returned, for a card whose file is gone or on another machine
  ipcMain.handle('chat-tool-image', async (event, { projectPath, sessionId, toolUseId, agentCallId, index }) => {
    try {
      const image = await loadHistoryImage(projectPath, sessionId, { toolUseId, agentCallId, index: Math.max(0, Math.trunc(Number(index)) || 0) });
      return image ? { success: true, image } : { success: false, error: 'Image not found' };
    } catch (err) {
      console.error('[chat-tool-image] Error:', err.message);
      return { success: false, error: err.message, ...remoteFailure(err) };
    }
  });

  // What a subagent did, for its card in a conversation opened again
  ipcMain.handle('chat-subagent-history', async (event, { projectPath, sessionId, agentCallId }) => {
    try {
      return await loadSubagentHistory(projectPath, sessionId, agentCallId);
    } catch (err) {
      console.error('[chat-subagent-history] Error:', err.message);
      return { success: false, error: err.message, ...remoteFailure(err) };
    }
  });

  // Parse a session JSONL into ordered replay steps for the Session Replay panel
  ipcMain.handle('claude-session-replay', async (event, { projectPath, sessionId, offset, limit }) => {
    try {
      return { success: true, ...(await parseSessionReplay(projectPath, sessionId, { offset, limit })) };
    } catch (err) {
      console.error('[claude-session-replay] Error:', err.message);
      return { success: false, error: err.message, steps: [], summary: {}, ...remoteFailure(err) };
    }
  });

  // Every file a session edited, with its diff hunks
  ipcMain.handle('claude-session-changes', async (event, { projectPath, sessionId, statsOnly }) => {
    try {
      return { success: true, ...(await parseSessionFileChanges(projectPath, sessionId, { statsOnly })) };
    } catch (err) {
      console.error('[claude-session-changes] Error:', err.message);
      return { success: false, error: err.message, files: [], totals: {}, ...remoteFailure(err) };
    }
  });

  // Delete a session .jsonl file
  ipcMain.handle('claude-delete-session', async (event, { projectPath, sessionId }) => {
    try {
      return await deleteSession(projectPath, sessionId);
    } catch (err) {
      console.error('[claude-delete-session] Error:', err.message);
      return { success: false, error: err.message, ...remoteFailure(err) };
    }
  });

  // Archive or unarchive a session: hidden from the session lists (and from
  // the CLI's /resume picker), kept on disk, resumable
  ipcMain.handle('claude-set-session-archived', async (event, { projectPath, sessionId, archived } = {}) => {
    try {
      return await setSessionArchived(projectPath, sessionId, !!archived);
    } catch (err) {
      console.error('[claude-set-session-archived] Error:', err.message);
      return { success: false, error: err.message, ...(err?.code === 'SESSION_NOT_FOUND' ? { code: 'SESSION_NOT_FOUND' } : {}), ...remoteFailure(err) };
    }
  });

  // Move a session (transcript + sidecar) to another project
  ipcMain.handle('claude-move-session', async (event, { sessionId, fromProjectPath, toProjectPath }) => {
    try {
      return await moveSession(sessionId, fromProjectPath, toProjectPath);
    } catch (err) {
      console.error('[claude-move-session] Error:', err.message);
      return { success: false, code: 'io-error', error: err.message };
    }
  });

  // The session brief: what a conversation is for, where it stands, what was
  // decided. Reading the cached one costs nothing; writing one is a Haiku call,
  // so it only happens when the user asks.
  ipcMain.handle('claude-session-brief', async (event, { projectPath, sessionId }) => {
    try {
      return await sessionBriefs().status({ projectPath, sessionId });
    } catch (err) {
      console.error('[claude-session-brief] Error:', err.message);
      return { success: false, error: 'failed', ...remoteFailure(err) };
    }
  });

  ipcMain.handle('claude-session-brief-generate', async (event, { projectPath, sessionId, language }) => {
    try {
      return await sessionBriefs().generate({ projectPath, sessionId, language });
    } catch (err) {
      console.error('[claude-session-brief-generate] Error:', err.message);
      return { success: false, error: 'failed', ...remoteFailure(err) };
    }
  });

  // Export a session as Markdown or JSON
  ipcMain.handle('claude-export-session', async (event, { projectPath, sessionId, format }) => {
    try {
      return await exportSession(projectPath, sessionId, format || 'markdown');
    } catch (err) {
      console.error('[claude-export-session] Error:', err.message);
      return { success: false, error: err.message, ...remoteFailure(err) };
    }
  });

  // The folders this machine already ran Claude Code in, for the first-launch
  // import. Local only: the real path comes from each transcript's `cwd`.
  ipcMain.handle('claude-discover-projects', async (event, { exclude } = {}) => {
    try {
      const { discoverClaudeProjectFolders } = require('../utils/claudeProjectDiscovery');
      const folders = await discoverClaudeProjectFolders({ exclude: Array.isArray(exclude) ? exclude : [] });
      return { success: true, folders };
    } catch (err) {
      console.error('[claude-discover-projects] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // The account's sessions on claude.ai/code, and which repository each local
  // project is a checkout of, so the renderer can offer each session where it
  // can be continued. Failures come back as a `reason`, never as a throw: see
  // ClaudeCloudSessionsService.
  ipcMain.handle('claude-cloud-sessions', async (event, { accountId = null, force = false, projectPaths = [] } = {}) => {
    try {
      const cloud = require('../services/ClaudeCloudSessionsService');
      const localPaths = (Array.isArray(projectPaths) ? projectPaths : []).filter(p => typeof p === 'string' && !isRemotePath(p));
      const [listing, repos] = await Promise.all([
        cloud.listSessions({ accountId: typeof accountId === 'string' && accountId ? accountId : null, force: !!force }),
        cloud.repoSlugsByPath(localPaths),
      ]);
      return { ...listing, repos, links: cloud.liveLinks() };
    } catch (err) {
      console.error('[claude-cloud-sessions] Error:', err.message);
      return { ok: false, reason: 'unavailable', repos: {}, links: {} };
    }
  });

  // A project's local transcripts, for the teleport tab watching for the copy
  // `claude --teleport` writes: every id, and the ones not in `exclude`, each
  // saying whether it came from `cloudId`.
  ipcMain.handle('claude-cloud-local-sessions', async (event, { projectPath, exclude = null, cloudId = null } = {}) => {
    try {
      if (typeof projectPath !== 'string' || !projectPath || isRemotePath(projectPath)) return { ok: false, ids: [], fresh: [] };
      const cloud = require('../services/ClaudeCloudSessionsService');
      return { ok: true, ...(await cloud.localSessions(projectPath, { exclude: Array.isArray(exclude) ? exclude : null, cloudId })) };
    } catch (err) {
      console.error('[claude-cloud-local-sessions] Error:', err.message);
      return { ok: false, ids: [], fresh: [] };
    }
  });

  // Remember which local transcript a claude.ai session was brought over as.
  ipcMain.handle('claude-cloud-link', async (event, { cloudId, localSessionId, projectPath } = {}) => {
    if (isRemotePath(projectPath)) return { ok: false, error: 'remote project' };
    return require('../services/ClaudeCloudSessionsService').linkSession({ cloudId, localSessionId, projectPath });
  });
}

module.exports = {
  registerClaudeHandlers,
  getClaudeSessions,
  getRemoteSessionsListing,
  loadSessionHistory,
  loadToolResultOutput,
  loadHistoryImage,
  loadSubagentHistory,
  parseSessionReplay,
  parseSessionFileChanges,
  deleteSession,
  setSessionArchived,
  exportSession,
  moveSession,
  findStraySidecars,
  readSessionTitle,
  scanTitleLines,
  parseArchiveRecord,
  isArchivedNow,
  invalidateSessionsCache,
  _setRemoteDeps,
  _setSessionSdk,
};
