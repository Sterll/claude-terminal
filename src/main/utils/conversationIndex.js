'use strict';

/**
 * The index behind the search across every past conversation.
 *
 * A transcript is nearly all tool output and base64 images: on the machine this
 * was written for, 324 of them weigh 5.6 GB and hold 5 MB of what people
 * actually said. So each transcript is read once into an extract holding only
 * that, what the user typed and what Claude answered in prose, and a search
 * scans every extract whole. At that size an inverted index would save
 * milliseconds and cost a format to maintain, and the one database the app
 * ships is optional (better-sqlite3), so there is neither.
 *
 *   ~/.claude-terminal/search-index/
 *     manifest.json     one entry per transcript: how far it was read, its
 *                       title, the folder it ran in
 *     <key>.jsonl       its messages, one `[uuid, role, time, text]` a line
 *
 * It is a cache. Nothing in it exists only there, so anything unreadable is
 * read again from the transcripts rather than repaired, and it never leaves
 * the machine (no sync source lists it).
 *
 * Runs in a worker thread (conversationIndexWorker.js), never in the main
 * process: a first build reads gigabytes. That is also why the file access here
 * is synchronous. The worker has nothing else to do meanwhile, and async reads
 * would queue on the libuv pool the whole process shares, which git calls and
 * the chat need. `breathe` is what lets a search through during a build.
 *
 * Only what is on this computer: a remote (SSH) project's transcripts are on
 * its host (the `conversationSearch` row of shared/remote-capabilities.js).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { encodeProjectPath, listProjectSessionDirs } = require('../../shared/session-dirs');
const { isRemotePath } = require('../../shared/remote-path');
const { isApiErrorMessage } = require('../../shared/api-error');
const { isCliFailureText } = require('../../shared/cli-failure-text');
const { supersededUuids } = require('../../shared/superseded-messages');
const { parseQuestionImagesText } = require('../../shared/question-images');
const {
  isTranscriptOnlyLine,
  MENTION_BLOCK_PREFIX,
  interpretUserText,
  queuedPromptOf,
  ARCHIVE_FILE,
  ARCHIVE_MAX_BYTES,
  parseArchiveRecord,
  isArchivedNow,
} = require('../../shared/transcript-lines');
const { fold, parseQuery, isSearchable, matchesAll, tightestSpan, excerptOf } = require('../../shared/text-search');

// Bumped when what an extract keeps changes: every transcript is then read again.
const VERSION = 1;
const MANIFEST_FILE = 'manifest.json';
const CHUNK_BYTES = 4 * 1024 * 1024;
// A prompt with images pasted in reaches tens of MB. Past this a line is no
// message anybody will look for, and holding it would only cost memory.
const MAX_LINE_BYTES = 64 * 1024 * 1024;
// A log pasted in a prompt is one message of several MB. Its beginning says
// what it is; the rest would weigh on every search ever made after it.
const MAX_MESSAGE_CHARS = 100000;
const TITLE_LINE_MAX_BYTES = 16 * 1024;
const TAIL_BYTES = 256;
const FIRST_PROMPT_CHARS = 160;
const MANIFEST_EVERY_MS = 2000;
const PROGRESS_EVERY_MS = 150;
const WORKTREES_TTL_MS = 10000;
const DAY_MS = 86400000;
const DEFAULT_LIMIT = 50;
const MAX_EXCERPTS = 3;
// How many of a conversation's matches are compared to pick its excerpts
const EXCERPT_CANDIDATES = 200;
// Terms this close together read as one passage
const CLOSE_TERMS = 200;

// What a line must hold, in bytes, before it is worth decoding and parsing.
// The CLI writes its lines with JSON.stringify, so a key and its value are
// never spaced, and the same words quoted inside a message have their quotes
// escaped and do not match.
const TYPE_USER = Buffer.from('"type":"user"');
const TYPE_ASSISTANT = Buffer.from('"type":"assistant"');
const TEXT_BLOCK = Buffer.from('"type":"text"');
const TOOL_RESULT = Buffer.from('"type":"tool_result"');
const QUEUED = Buffer.from('"queued_command"');
const TITLE = Buffer.from('-title"');
const SUPERSEDES = Buffer.from('"supersedes');
const REFUSAL = Buffer.from('"model_refusal_fallback"');

/**
 * Prompts the app sends to a throwaway Haiku session of its own (tab names,
 * session briefs, commit messages, recaps, CLAUDE.md suggestions). Those
 * sessions are no longer written, or are deleted once answered, but older
 * versions left theirs behind and a crash still can. The tab naming one repeats
 * the opening of every prompt ever typed, so it would answer nearly any search.
 */
const HOUSEKEEPING_PROMPTS = [
  /^Title for: "/,
  /^(?:Current title: "[^\n]*"\n)?Title for these messages, oldest first:\n/,
  /^The session transcript, condensed: what the user wrote,/,
  /^The brief you wrote earlier for this session:\n/,
  /^You are analyzing a conversation between a user and Claude Code/,
  /^User requests: [\s\S]*\nTools used: [\s\S]*\nDuration: /,
];

/** The app's own prompts inside a real conversation, which nobody typed. */
const APP_PROMPTS = [
  /^<context-handoff-request[\s/>]/, // renderer/ui/components/chat/contextHandoff.js
  /^\/compact Automatic compaction: this conversation sat idle/, // chat/idleCompact.js
  /^\[Request interrupted by user[^\]]*\]$/, // the CLI, when a turn is stopped
  /^<(?:bash-stdout|bash-stderr)>/, // what a `!command` printed
];

// The summary a conversation carried on from, which the previous one already
// holds (chat/contextHandoff.js). Only what was typed beside it is new.
const HANDOFF_SEED_RE = /<context-handoff previous-session=[\s\S]*<\/context-handoff>/;
// Where the CLI says it read an image from, beside a prompt
const IMAGE_SOURCE_RE = /\[Image: source: [^\]\n]*\]/g;
// A message from another session or from an agent of this one: its text is a
// message, its frame is not (chat/sessionMessages.js, chat/relayedReports.js).
const FRAME_TAG_RE = /<\/?(?:session-message|pilot-report|agent-message|cross-session-message)(?:\s(?:[^>"]|"[^"]*")*)?>/g;
const FRAMED_RE = /^<(?:session-message|pilot-report|agent-message|cross-session-message)[\s>]/;
const BASH_INPUT_RE = /^<bash-input>([\s\S]*?)<\/bash-input>$/;
// Answers to a question the app's quit cut off (chat/interruptedQuestion.js)
const ANSWERS_RE = /<question-answers>\n([\s\S]*?)\n<\/question-answers>/;

/** The text of a message's own blocks, without the files its mentions resolved to. */
function typedTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && !b.text.startsWith(MENTION_BLOCK_PREFIX))
    .map((b) => b.text)
    .join('\n');
}

/**
 * What a user-side message said, and who said it.
 * @param {string|Array<object>} content
 * @returns {{ role: 'user'|'session', text: string }|{ housekeeping: true }|null}
 *   null when nobody wrote it
 */
function readPrompt(content) {
  if (Array.isArray(content) && parseQuestionImagesText(content.find((b) => b?.type === 'text')?.text)) return null;
  const read = interpretUserText(typedTextOf(content));
  if (read.kind !== 'prompt') return null;
  let text = read.text.replace(HANDOFF_SEED_RE, '').replace(IMAGE_SOURCE_RE, '').trim();
  if (!text) return null;
  if (HOUSEKEEPING_PROMPTS.some((re) => re.test(text))) return { housekeeping: true };
  if (APP_PROMPTS.some((re) => re.test(text))) return null;
  const answers = ANSWERS_RE.exec(text);
  if (answers) {
    try {
      text = Object.entries(JSON.parse(answers[1])).map(([question, answer]) => `${question}\n${answer}`).join('\n');
    } catch { /* not the app's own frame after all: kept as written */ }
  }
  text = text.replace(BASH_INPUT_RE, '$1');
  const framed = FRAMED_RE.test(text);
  if (framed) text = text.replace(FRAME_TAG_RE, '');
  text = text.trim();
  return text ? { role: framed ? 'session' : 'user', text } : null;
}

/** What Claude answered in prose, '' for a line that holds none. */
function readReply(obj) {
  if (isApiErrorMessage(obj) || obj.message?.model === '<synthetic>') return '';
  const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** A transcript nothing was read from yet. */
function newEntry(rel) {
  return {
    key: crypto.createHash('sha1').update(rel).digest('hex').slice(0, 24),
    size: 0,
    mtimeMs: 0,
    offset: 0,
    tail: '',
    cwd: '',
    customTitle: '',
    aiTitle: '',
    firstPrompt: '',
    lastPromptAt: '',
    lastAt: 0,
    count: 0,
    // The last prompt was one of the app's own: its answer is not kept either
    aside: false,
  };
}

/**
 * Fold one line of a transcript into what is known of it.
 * @param {Buffer} line
 * @param {object} entry updated in place
 * @param {{ messages: Array<[string, string, number, string]>, dir: string, changed: boolean }} out
 */
function readLine(line, entry, out) {
  let wanted;
  if (line.includes(TYPE_USER)) {
    // A result is never typed, and results are most of the bytes there are:
    // parsing them is what would make a build slow.
    wanted = !line.includes(TOOL_RESULT);
  } else if (line.includes(TYPE_ASSISTANT)) {
    wanted = line.includes(TEXT_BLOCK) || line.includes(SUPERSEDES);
  } else if (line.length <= TITLE_LINE_MAX_BYTES && line.includes(TITLE)) {
    wanted = true;
  } else {
    wanted = line.includes(QUEUED) || line.includes(REFUSAL);
  }
  if (!wanted) return;

  let obj;
  try {
    obj = JSON.parse(line.toString('utf8'));
  } catch {
    return; // not JSON: a line cut by a crash, which the next one followed
  }
  if (!obj || typeof obj !== 'object' || obj.isSidechain === true) return;

  if (obj.type === 'custom-title') {
    if (typeof obj.customTitle === 'string') entry.customTitle = obj.customTitle;
    return;
  }
  if (obj.type === 'ai-title') {
    if (typeof obj.aiTitle === 'string') entry.aiTitle = obj.aiTitle;
    return;
  }

  const gone = supersededUuids(obj);
  if (gone.length) {
    const kept = out.messages.filter((m) => !gone.includes(m[0]));
    if (kept.length !== out.messages.length) {
      out.messages.length = 0;
      for (const m of kept) out.messages.push(m);
      out.changed = true;
    }
  }

  // The folder it was filed under, when one of its lines names it: that is
  // where the CLI resumes it. Otherwise the first folder it ran in.
  if (typeof obj.cwd === 'string' && obj.cwd && entry.cwd !== obj.cwd
    && (!entry.cwd || (encodeProjectPath(entry.cwd) !== out.dir && encodeProjectPath(obj.cwd) === out.dir))) {
    entry.cwd = obj.cwd;
  }

  const at = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) || 0 : 0;
  const keep = (role, text) => {
    out.messages.push([typeof obj.uuid === 'string' ? obj.uuid : '', role, at, text.slice(0, MAX_MESSAGE_CHARS)]);
    out.changed = true;
    if (at > entry.lastAt) entry.lastAt = at;
  };

  const queued = queuedPromptOf(obj);
  if (queued !== null || (obj.type === 'user' && obj.message && !isTranscriptOnlyLine(obj))) {
    // Read for the archived mark as the sessions list reads it (isArchivedNow)
    if (typeof obj.timestamp === 'string') entry.lastPromptAt = obj.timestamp;
    const said = readPrompt(queued !== null ? queued : obj.message.content);
    if (!said) return;
    entry.aside = Boolean(said.housekeeping);
    if (said.housekeeping) return;
    if (!entry.firstPrompt) entry.firstPrompt = said.text.replace(/\s+/g, ' ').slice(0, FIRST_PROMPT_CHARS);
    keep(said.role, said.text);
  } else if (obj.type === 'assistant' && !entry.aside) {
    const text = readReply(obj);
    if (text) keep('assistant', text);
  }
}

/** Temp file, then rename: a reader never meets half a file. */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      // An antivirus holding the file it just saw written lets go in a moment
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch { /* nothing more to do for it */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

/** A JSON file, null when it is absent or unreadable: nothing here writes it back. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** When a file was last written, 0 when there is none. */
function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Directory names compare as the file system compares them. */
const dirKey = (name) => (process.platform === 'linux' ? name : name.toLowerCase());

class ConversationIndex {
  /**
   * @param {object} opts
   * @param {string} opts.projectsRoot Claude Code's `~/.claude/projects`
   * @param {string} opts.dataDir the app's data directory, read for the
   *   projects and the names given to sessions; the index goes in its
   *   `search-index/`, the only thing written
   * @param {string} [opts.indexDir]
   * @param {(message: string) => void} [opts.warn]
   */
  constructor({ projectsRoot, dataDir, indexDir = path.join(dataDir, 'search-index'), warn = () => {} }) {
    this.projectsRoot = projectsRoot;
    this.dataDir = dataDir;
    this.indexDir = indexDir;
    this.warn = warn;
    this.files = new Map(); // "<dir>/<session>.jsonl" -> entry
    this.docs = new Map(); // same key -> { messages, folded }, once a search needed it
    this.keepDocs = false;
    this.dirty = false;
    this.places = null; // which project each directory belongs to (_placeOf)
    this.searchedAt = 0; // counts the searches, for what is checked once in each
    this.names = null; // { mtimeMs, names }: session-names.json
    this.buffer = null;
    this._load();
  }

  _load() {
    const manifest = readJson(path.join(this.indexDir, MANIFEST_FILE));
    if (!manifest || manifest.version !== VERSION || !manifest.files || typeof manifest.files !== 'object') return;
    for (const [rel, entry] of Object.entries(manifest.files)) {
      if (entry && typeof entry.key === 'string' && /^[0-9a-f]+$/.test(entry.key)) this.files.set(rel, { ...newEntry(rel), ...entry });
    }
  }

  /** Whether anything was ever indexed: the first build is the long one. */
  get isNew() {
    return this.files.size === 0;
  }

  _saveManifest() {
    this.dirty = false;
    try {
      fs.mkdirSync(this.indexDir, { recursive: true });
      writeAtomic(path.join(this.indexDir, MANIFEST_FILE), JSON.stringify({ version: VERSION, files: Object.fromEntries(this.files) }));
    } catch (err) {
      // Searches go on from memory; the next start reads what this one lost.
      this.warn(`could not write the manifest: ${err.message}`);
    }
  }

  _extractFile(entry) {
    return path.join(this.indexDir, `${entry.key}.jsonl`);
  }

  /** The messages of a transcript as its extract holds them, null when it does not. */
  _readExtract(entry) {
    if (!entry.count) return [];
    try {
      const messages = fs.readFileSync(this._extractFile(entry), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      // More than the manifest knows of: the app stopped between the two
      // writes. Fewer: not what was written. The first is cut back to where
      // the manifest says reading goes on, the second read again.
      return messages.length >= entry.count ? messages.slice(0, entry.count) : null;
    } catch {
      return null;
    }
  }

  _writeExtract(entry, messages) {
    const file = this._extractFile(entry);
    try {
      if (!messages.length) {
        fs.rmSync(file, { force: true });
        return;
      }
      fs.mkdirSync(this.indexDir, { recursive: true });
      writeAtomic(file, messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
    } catch (err) {
      this.warn(`could not write an extract: ${err.message}`);
    }
  }

  /** Every transcript there is, with its size and time. */
  _listTranscripts() {
    const found = new Map();
    let dirs;
    try {
      dirs = fs.readdirSync(this.projectsRoot, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return found; // Claude Code was never used here
      throw err; // unreadable is not empty: emptying the index on it would be a mistake
    }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      let names;
      try {
        names = fs.readdirSync(path.join(this.projectsRoot, dir.name));
      } catch (err) {
        if (err.code !== 'ENOENT') {
          for (const [rel, entry] of this.files) if (rel.startsWith(`${dir.name}/`)) found.set(rel, entry);
        }
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        try {
          const stat = fs.statSync(path.join(this.projectsRoot, dir.name, name));
          if (stat.isFile()) found.set(`${dir.name}/${name}`, { size: stat.size, mtimeMs: stat.mtimeMs });
        } catch { /* deleted since the listing */ }
      }
    }
    return found;
  }

  /**
   * Bring the index up to date with the transcripts: what was added to them is
   * read from where the last read stopped, newest conversation first, so the
   * ones most likely looked for are found first.
   *
   * @param {object} [opts]
   * @param {() => Promise<void>} [opts.breathe] called between chunks
   * @param {(progress: { done: number, total: number, bytesDone: number, bytesTotal: number }) => void} [opts.onProgress]
   * @returns {Promise<{ changed: number }>} how many conversations changed
   */
  async sync({ breathe = async () => {}, onProgress = () => {} } = {}) {
    const found = this._listTranscripts();
    let changed = 0;
    for (const [rel, entry] of [...this.files]) {
      if (found.has(rel)) continue;
      this.files.delete(rel);
      this.docs.delete(rel);
      fs.rmSync(this._extractFile(entry), { force: true });
      this.dirty = true;
      changed++;
    }

    const todo = [...found]
      .filter(([rel, stat]) => {
        const entry = this.files.get(rel);
        return !entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs;
      })
      .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
    const bytesTotal = todo.reduce((sum, [rel, stat]) => sum + Math.max(0, stat.size - (this.files.get(rel)?.offset || 0)), 0);
    let done = 0;
    let bytesDone = 0;
    let saidAt = 0;
    let savedAt = Date.now();
    const say = (force) => {
      if (!force && Date.now() - saidAt < PROGRESS_EVERY_MS) return;
      saidAt = Date.now();
      onProgress({ done, total: todo.length, bytesDone: Math.min(bytesDone, bytesTotal), bytesTotal });
    };
    if (todo.length) say(true);

    for (const [rel, stat] of todo) {
      if (await this._update(rel, stat, { breathe, onBytes: (n) => { bytesDone += n; say(false); } })) changed++;
      done++;
      say(done === todo.length);
      if (this.dirty && Date.now() - savedAt > MANIFEST_EVERY_MS) {
        this._saveManifest();
        savedAt = Date.now();
      }
    }
    if (this.dirty) this._saveManifest();
    this._sweep();
    return { changed };
  }

  /**
   * Read what a transcript gained. Nothing of it changes for a search until the
   * whole of it is read.
   * @returns {Promise<boolean>} whether its messages changed
   */
  async _update(rel, stat, { breathe, onBytes }) {
    const file = path.join(this.projectsRoot, ...rel.split('/'));
    let fd;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return false; // deleted or locked: the next sync will say which
    }
    try {
      let entry = this.files.get(rel) || newEntry(rel);
      // Shorter than what was read, or not the same just before that point:
      // another file under the same name.
      if (entry.offset > stat.size || (entry.offset && this._tailAt(fd, entry.offset) !== entry.tail)) entry = newEntry(rel);
      let messages = this.docs.get(rel)?.messages.slice(0, entry.count) || this._readExtract(entry);
      if (!messages) {
        entry = newEntry(rel);
        messages = [];
      }
      // On a copy, so a read that fails halfway leaves the entry as it was
      entry = { ...entry };
      const before = this.files.get(rel)?.count || 0;
      const out = { messages, dir: rel.slice(0, rel.indexOf('/')), changed: entry.offset === 0 && before > 0 };

      await this._readLines(fd, entry, stat.size, (line) => readLine(line, entry, out), { breathe, onBytes });

      entry.tail = entry.offset ? this._tailAt(fd, entry.offset) : '';
      entry.size = stat.size;
      entry.mtimeMs = stat.mtimeMs;
      entry.count = out.messages.length;
      if (out.changed) {
        this._writeExtract(entry, out.messages);
        if (this.keepDocs || this.docs.has(rel)) this.docs.set(rel, { messages: out.messages, folded: null });
      }
      this.files.set(rel, entry);
      this.dirty = true;
      return out.changed;
    } catch (err) {
      this.warn(`could not read a transcript: ${err.message}`);
      return false;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** A mark of the bytes before `offset`: every line ends on ids and times of its own. */
  _tailAt(fd, offset) {
    const bytes = Buffer.alloc(Math.min(TAIL_BYTES, offset));
    const read = fs.readSync(fd, bytes, 0, bytes.length, offset - bytes.length);
    return crypto.createHash('sha1').update(bytes.subarray(0, read)).digest('hex').slice(0, 16);
  }

  /**
   * Hand out the whole lines between `entry.offset` and `size`, moving the
   * offset past each. A last line without its line break is being written: it
   * is left for the next read.
   */
  async _readLines(fd, entry, size, onLine, { breathe, onBytes }) {
    if (!this.buffer) this.buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = entry.offset;
    let held = []; // the start of a line whose end is in a later chunk
    let heldBytes = 0;
    let tooLong = false;
    while (position < size) {
      const read = fs.readSync(fd, this.buffer, 0, Math.min(CHUNK_BYTES, size - position), position);
      if (!read) break; // shortened under us
      const chunk = this.buffer.subarray(0, read);
      let from = 0;
      for (let end = chunk.indexOf(0x0a, from); end !== -1; end = chunk.indexOf(0x0a, from)) {
        const rest = chunk.subarray(from, end);
        if (!tooLong && rest.length + heldBytes > 0) onLine(heldBytes ? Buffer.concat([...held, rest], heldBytes + rest.length) : rest);
        held = [];
        heldBytes = 0;
        tooLong = false;
        from = end + 1;
        entry.offset = position + from;
      }
      if (from < read && !tooLong) {
        // Copied: the next read overwrites the buffer
        held.push(Buffer.from(chunk.subarray(from)));
        heldBytes += read - from;
        if (heldBytes > MAX_LINE_BYTES) {
          held = [];
          heldBytes = 0;
          tooLong = true;
        }
      }
      position += read;
      onBytes(read);
      await breathe();
    }
  }

  /** Remove the extracts no entry names: a build cut short, an older version. */
  _sweep() {
    const known = new Set([MANIFEST_FILE]);
    for (const entry of this.files.values()) known.add(`${entry.key}.jsonl`);
    let names;
    try {
      names = fs.readdirSync(this.indexDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (known.has(name)) continue;
      try { fs.rmSync(path.join(this.indexDir, name), { force: true }); } catch { /* next time */ }
    }
  }

  /** The messages of a transcript with their folded text, read from its extract once. */
  _doc(rel, entry) {
    let doc = this.docs.get(rel);
    if (!doc) {
      const messages = this._readExtract(entry);
      if (!messages) {
        // Its extract is gone or damaged: the next sync reads the transcript
        // again from its start.
        this.files.set(rel, newEntry(rel));
        return null;
      }
      doc = { messages, folded: null };
      this.docs.set(rel, doc);
    }
    if (!doc.folded) doc.folded = doc.messages.map((m) => fold(m[3]));
    return doc;
  }

  /**
   * Which project each transcript directory belongs to, and where its sessions
   * resume. A project's own directory wins over the worktree of another: both
   * can name the same folder when a worktree was added as a project.
   */
  _placeOf(dir) {
    // Read again when the projects change, and now and then for the worktrees,
    // which come and go without touching that file
    if (!this.places || this.places.checkedAt !== this.searchedAt) {
      const file = path.join(this.dataDir, 'projects.json');
      const mtimeMs = mtimeOf(file);
      if (this.places) this.places.checkedAt = this.searchedAt;
      if (this.places && this.places.mtimeMs === mtimeMs && Date.now() - this.places.at < WORKTREES_TTL_MS) return this.places.map.get(dirKey(dir)) || null;
      const data = readJson(file);
      const list = Array.isArray(data) ? data : data?.projects;
      // A file caught mid-write keeps the projects known from the last read
      if (Array.isArray(list) || !this.places) {
        const map = new Map();
        const local = (Array.isArray(list) ? list : []).filter((p) => p && p.id && typeof p.path === 'string' && p.path && !p.remote && !isRemotePath(p.path));
        const sources = local.map((project) => ({ project, dirs: listProjectSessionDirs(project.path) }));
        for (const own of [true, false]) {
          for (const { project, dirs } of sources) {
            for (const source of own ? dirs.slice(0, 1) : dirs.slice(1)) {
              const key = dirKey(path.basename(source.dir));
              if (map.has(key)) continue;
              map.set(key, { projectId: project.id, projectName: project.name || path.basename(project.path), cwd: source.cwd || project.path, worktree: source.worktree || null });
            }
          }
        }
        this.places = { at: Date.now(), mtimeMs, checkedAt: this.searchedAt, map };
      }
    }
    return this.places.map.get(dirKey(dir)) || null;
  }

  /** The names the app's tabs gave to sessions. */
  _sessionNames() {
    const file = path.join(this.dataDir, 'session-names.json');
    const mtimeMs = mtimeOf(file); // 0: no session was ever named
    if (!this.names || this.names.mtimeMs !== mtimeMs) {
      const names = mtimeMs ? readJson(file) : {};
      if (names && typeof names === 'object') this.names = { mtimeMs, names };
      else if (!this.names) this.names = { mtimeMs: 0, names: {} };
    }
    return this.names.names;
  }

  /**
   * The title a conversation has in the sessions list, and whether a person
   * chose it (TerminalManager._preprocessSessions).
   */
  _titleOf(sessionId, entry) {
    const raw = this._sessionNames()[sessionId];
    const name = typeof raw === 'string' ? raw : raw?.name || '';
    const custom = Boolean(raw && typeof raw === 'object' && raw.custom);
    const locked = custom ? name : entry.customTitle;
    const given = locked || (isCliFailureText(name) ? '' : name);
    return { title: given || entry.aiTitle || entry.firstPrompt || '', titleLocked: Boolean(locked) };
  }

  _isArchived(rel, sessionId, entry) {
    try {
      const file = path.join(this.projectsRoot, rel.slice(0, rel.indexOf('/')), sessionId, ARCHIVE_FILE);
      if (fs.statSync(file).size > ARCHIVE_MAX_BYTES) return false;
      return isArchivedNow(parseArchiveRecord(fs.readFileSync(file, 'utf8')), entry.lastPromptAt);
    } catch {
      return false;
    }
  }

  /** The matches worth showing first: terms close together, then the latest. */
  _bestHits(doc, hits, terms) {
    const ranked = hits.slice(-EXCERPT_CANDIDATES).map((i) => {
      const span = terms.length > 1 ? tightestSpan(doc.folded[i], terms) : null;
      return { i, apart: span && span.end - span.start > CLOSE_TERMS ? 1 : 0 };
    });
    ranked.sort((a, b) => a.apart - b.apart || b.i - a.i);
    return ranked.slice(0, MAX_EXCERPTS).map((r) => r.i);
  }

  /**
   * @param {object} request
   * @param {string} request.query
   * @param {string|null} [request.projectId] only this project's conversations
   * @param {number} [request.days] only what was said in the last N days
   * @param {number} [request.limit] conversations returned
   * @param {number} [request.now]
   * @returns {{ conversations: Array<object>, total: number, messages: number, terms: string[] }}
   *   `total` conversations matched, `messages` of theirs matched
   */
  search({ query, projectId = null, days = 0, limit = DEFAULT_LIMIT, now = Date.now() }) {
    const terms = parseQuery(query);
    if (!isSearchable(terms)) return { conversations: [], total: 0, messages: 0, terms };
    this.keepDocs = true;
    this.searchedAt++;
    const since = days > 0 ? now - days * DAY_MS : 0;

    // By session id: one that ran in the project and then in a worktree can
    // have left a transcript in both, and only the latest is the conversation.
    const bySession = new Map();
    for (const [rel, entry] of this.files) {
      if (!entry.count || (since && entry.lastAt && entry.lastAt < since)) continue;
      const slash = rel.indexOf('/');
      const place = this._placeOf(rel.slice(0, slash));
      if (projectId && place?.projectId !== projectId) continue;
      const sessionId = rel.slice(slash + 1, -'.jsonl'.length);
      const other = bySession.get(sessionId);
      if (other && other.entry.mtimeMs >= entry.mtimeMs) continue;
      bySession.set(sessionId, { rel, entry, place, sessionId });
    }

    const found = [];
    let messages = 0;
    for (const conversation of bySession.values()) {
      const doc = this._doc(conversation.rel, conversation.entry);
      if (!doc) continue;
      const hits = [];
      for (let i = 0; i < doc.folded.length; i++) {
        if (since && doc.messages[i][2] && doc.messages[i][2] < since) continue;
        if (matchesAll(doc.folded[i], terms)) hits.push(i);
      }
      if (!hits.length) continue;
      // Deleted since the last sync
      if (!fs.existsSync(path.join(this.projectsRoot, ...conversation.rel.split('/')))) continue;
      messages += hits.length;
      found.push({ ...conversation, doc, hits });
    }
    found.sort((a, b) => b.hits.length - a.hits.length || b.entry.lastAt - a.entry.lastAt);

    const conversations = found.slice(0, limit).map(({ rel, entry, place, sessionId, doc, hits }) => {
      const cwd = place?.cwd || entry.cwd || '';
      return {
        sessionId,
        ...this._titleOf(sessionId, entry),
        projectId: place?.projectId || null,
        projectName: place?.projectName || (cwd ? path.basename(cwd) : ''),
        cwd,
        worktree: place?.worktree || null,
        // A conversation of no known project can be opened only where it ran
        folderExists: Boolean(place) || Boolean(cwd && fs.existsSync(cwd)),
        archived: this._isArchived(rel, sessionId, entry),
        at: entry.lastAt || entry.mtimeMs,
        matches: hits.length,
        excerpts: this._bestHits(doc, hits, terms).map((i) => {
          const [uuid, role, at, text] = doc.messages[i];
          return { uuid, role, at, parts: excerptOf(text, terms) };
        }),
      };
    });
    return { conversations, total: found.length, messages, terms };
  }
}

module.exports = {
  ConversationIndex,
  VERSION,
  MAX_MESSAGE_CHARS,
  _internals: { readLine, readPrompt, readReply, newEntry },
};
