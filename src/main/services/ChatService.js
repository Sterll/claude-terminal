/**
 * ChatService - Claude Agent SDK Wrapper
 * Manages chat sessions using streaming input mode for multi-turn conversations.
 * Handles permissions via canUseTool callback, forwarding to renderer.
 */

const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { app } = require('electron');
const { execFileSync } = require('child_process');
const ModelCatalogService = require('./ModelCatalogService');
const AccountManager = require('./AccountManager');
const UsageService = require('./UsageService');
const chromeBridgeService = require('./ChromeBridgeService');
const remoteControlService = require('./RemoteControlService');
const { createUserWaitGuard, mergeHooks, PROMPT: USER_WAIT_PROMPT, PROMPT_REMOTE: USER_WAIT_PROMPT_REMOTE } = require('./UserWaitGuard');
const { createSessionWaitGuard } = require('./SessionWaitGuard');
const { createSessionCallerStamp } = require('./SessionCallerStamp');
const { createPilotGuard } = require('./PilotGuard');
const { isUserActionTool } = require('../../shared/user-action');
const { getSdkCliPath, getSdkCliVersion } = require('../utils/sdkCli');
const { isCliFailureText } = require('../../shared/cli-failure-text');
const { isApiErrorMessage } = require('../../shared/api-error');
const { isPermissionMode } = require('../../shared/permission-modes');
const { normalizeSubagentEffort, withSubagentEffort } = require('../../shared/model-options');
const { resolveAutoCompactWindow } = require('../../shared/auto-compact');
const { questionImagesText, usableImages } = require('../../shared/question-images');
const { settingsFile } = require('../utils/paths');

/**
 * This app's settings.json, or {} when it is absent or unreadable. The
 * renderer owns that file, so the chat settings a session needs are read here
 * at each session start rather than copied, as the other main-process
 * consumers of user settings do. Read only, so a bad file costs a default.
 * @returns {Object}
 */
function readAppSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    return settings && typeof settings === 'object' ? settings : {};
  } catch {
    return {};
  }
}

/** The subagent effort the chat settings name, or null. */
function subagentEffortSetting() {
  return normalizeSubagentEffort(readAppSettings().chatSubagentEffort);
}

// Remote (SSH) sessions only, so required on first use: a local session never
// loads the ssh modules.
const isRemotePath = (value) => require('../../shared/remote-path').isRemotePath(value);
const sshClaudeSpawnLib = () => require('../utils/sshClaudeSpawn');

/**
 * The SDK's `settingsDelivery` for a query: how its inline `settings` (the
 * handoff's `autoCompactWindow`, the write boundary) reach the CLI. Set on
 * every query rather than left to the SDK: unset is deprecated, a future SDK
 * switches the default, and meanwhile an app that names its CLI
 * (`pathToClaudeCodeExecutable`, `spawnClaudeCodeProcess`) gets a
 * DeprecationWarning for it.
 *
 * `'initialize'` (over stdin, off the command line) for the bundled CLI,
 * which is new enough by construction. A remote session runs the host's own
 * `claude`, whatever version is installed there, so it is decided from the
 * version the SSH handshake read (`'argv'` when it is too old or unknown).
 *
 * `mcpServersDelivery` is left to the SDK's default on purpose: no query here
 * hands the CLI a stdio, SSE or HTTP server (chat sessions pass no
 * `mcpServers`, the background helpers an empty map), and the SDK only uses
 * that delivery when there is one, so an old remote CLI is never asked for it.
 *
 * @param {{claudeVersion?: string|null}|null} [remote]  prepareRemoteChat's result
 * @returns {'initialize'|'argv'}
 */
function settingsDeliveryFor(remote = null) {
  return remote ? sshClaudeSpawnLib().settingsDeliveryFor(remote.claudeVersion) : 'initialize';
}

/**
 * SDKAssistantMessageError codes that mean *this account* cannot run the turn
 * and another one could. A refusal, an overloaded upstream or a bad request
 * are not on the list: switching accounts would not help.
 */
const ACCOUNT_LIMIT_ERROR_CODES = ['billing_error', 'rate_limit', 'account_on_hold'];

let sdkPromise = null;
let resolvedRuntime = null;

/**
 * Prefix the CLI puts on the result when a `resumeDropsTurn` guard rejects a fork
 * (SDK 0.3.226+). The refusal is deterministic, so callers must fall back to an
 * unguarded resume rather than retry the same request.
 */
const FORK_REJECTED_PREFIX = 'Resume rejected by --resume-drops-turn:';

/**
 * Shape a `background_tasks_changed` payload for the renderer.
 *
 * Ambient entries are the CLI's own housekeeping — skip_transcript tasks and
 * auto-started watchers — which the SDK asks hosts to keep out of activity
 * indicators. Dropping them here rather than in the renderer means no consumer
 * has to remember the rule.
 *
 * @param {Array<{task_id: string, task_type?: string, description?: string, ambient?: boolean}>} tasks
 * @returns {Array<{taskId: string, taskType: string|null, description: string}>}
 */
function normalizeBackgroundTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter(task => task && task.task_id && task.ambient !== true)
    .map(task => ({
      taskId: task.task_id,
      taskType: task.task_type || null,
      description: task.description || '',
    }));
}

/**
 * Tools whose `tool_use` block names a file the session is about to write.
 * Read-only tools are deliberately absent: the point of the record is "what did
 * this conversation change", which is what an automation needs to scope a commit.
 */
const FILE_WRITING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * Upper bound on the recorded paths. A long refactoring session can touch
 * hundreds of files; past this the list stops being usable as a prompt anyway,
 * and an unbounded Set on a long-lived session is a slow leak.
 */
const MAX_TOUCHED_FILES = 200;

/**
 * Turn bound for a session that restricts its own toolset — in practice the
 * hands-free voice profile.
 *
 * An interactive tab needs no cap: the user watches it and can interrupt. A
 * voice session is the opposite, running while the user looks at a game on
 * another screen. It cannot do damage — its toolset is read-and-dispatch only,
 * with no Bash, Edit or Write — but a loop that nobody is watching still burns
 * tokens until something stops it, and there is nobody to stop it.
 *
 * High enough that a real request (find the project, read a bit, open a tab,
 * dispatch, report back) never reaches it. An explicit maxTurns still wins.
 */
const RESTRICTED_SESSION_MAX_TURNS = 40;

/**
 * Note a file this session wrote, for `_sessionContext`.
 * Silent on anything unexpected — this is bookkeeping on the hot stream path and
 * must never be able to break the conversation.
 *
 * @param {Object} session  entry from ChatService#sessions (may be undefined)
 * @param {Object} block    an SDK `tool_use` content block
 */
function recordTouchedFile(session, block) {
  if (!session || !FILE_WRITING_TOOLS.has(block?.name)) return;
  const target = block.input?.file_path || block.input?.notebook_path;
  if (typeof target !== 'string' || !target) return;
  if (!session.touchedFiles) session.touchedFiles = new Set();
  if (session.touchedFiles.size >= MAX_TOUCHED_FILES && !session.touchedFiles.has(target)) return;
  session.touchedFiles.add(target);
}

async function loadSDK() {
  if (!sdkPromise) {
    sdkPromise = import('@anthropic-ai/claude-agent-sdk');
  }
  return sdkPromise;
}

/**
 * Detect the best available JS runtime for the Agent SDK.
 * Returns { executable, env } where:
 * - executable is the SDK enum ('node'|'bun'|'deno')
 * - env is a fresh copy of process.env with the runtime's dir prepended to PATH
 *
 * Detection result is cached, but env is rebuilt each call so callers
 * can safely customize the child environment without changing process.env.
 *
 * Priority: bun > deno > node (bun spawns fastest, deno second).
 * On macOS/Linux, apps launched from Finder don't inherit shell PATH,
 * so we probe common install locations and inject them into env.PATH.
 */
function resolveRuntime() {
  // Cache hit — only rebuild env
  if (resolvedRuntime) {
    return {
      executable: resolvedRuntime.executable,
      env: buildEnv(resolvedRuntime.pathDir),
    };
  }

  const isWin = process.platform === 'win32';
  const home = process.env.HOME || require('os').homedir();

  // Runtime definitions: name (SDK enum), binary name, and search locations
  // Note: deno is excluded — cli.js requires env access that deno blocks without --allow-env
  const runtimes = [
    {
      name: 'bun',
      bin: isWin ? 'bun.exe' : 'bun',
      locations: isWin
        ? [path.join(home, '.bun', 'bin')]
        : [
            path.join(home, '.bun', 'bin'),
            '/usr/local/bin',
            '/opt/homebrew/bin',
          ],
    },
    {
      name: 'node',
      bin: isWin ? 'node.exe' : 'node',
      locations: isWin
        ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs')]
        : [
            '/usr/local/bin',
            '/opt/homebrew/bin',
            '/usr/bin',
            path.join(home, '.nvm/current/bin'),
            path.join(home, '.volta/bin'),
            path.join(home, '.fnm/aliases/default/bin'),
            path.join(home, '.local/share/fnm/aliases/default/bin'),
          ],
    },
  ];

  // 1. Try shell lookup (most reliable, gets user's actual PATH)
  for (const rt of runtimes) {
    const found = shellLookup(rt.name, isWin);
    if (found) {
      const dir = path.dirname(found);
      resolvedRuntime = { executable: rt.name, pathDir: dir };
      console.log(`[ChatService] Runtime: ${rt.name} (shell lookup: ${found})`);
      return { executable: rt.name, env: buildEnv(dir) };
    }
  }

  // 2. Probe known install locations
  for (const rt of runtimes) {
    for (const dir of rt.locations) {
      try {
        if (fs.existsSync(path.join(dir, rt.bin))) {
          resolvedRuntime = { executable: rt.name, pathDir: dir };
          console.log(`[ChatService] Runtime: ${rt.name} (found at ${dir})`);
          return { executable: rt.name, env: buildEnv(dir) };
        }
      } catch { /* skip */ }
    }
  }

  // 3. Fallback — let the SDK try "node" and hope it's in PATH
  console.warn('[ChatService] No runtime found, falling back to node');
  resolvedRuntime = { executable: 'node', pathDir: null };
  return { executable: 'node', env: { ...process.env } };
}

/** Build a fresh env with the given dir prepended to PATH. */
function buildEnv(dir) {
  if (!dir) return { ...process.env };
  const sep = process.platform === 'win32' ? ';' : ':';
  return { ...process.env, PATH: dir + sep + (process.env.PATH || '') };
}

/** Use shell to locate a binary (handles login-shell PATHs on macOS/Linux). */
function shellLookup(name, isWin) {
  if (isWin) {
    try {
      return execFileSync('where.exe', [name], {
        encoding: 'utf8', timeout: 5000,
      }).trim().split(/\r?\n/)[0] || null;
    } catch { return null; }
  }
  for (const shell of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (!fs.existsSync(shell)) continue;
    try {
      const result = execFileSync(shell, ['-lc', `which ${name}`], {
        encoding: 'utf8', timeout: 5000,
        env: { ...process.env, HOME: process.env.HOME || require('os').homedir() },
      }).trim();
      if (result && fs.existsSync(result)) return result;
    } catch { /* continue */ }
  }
  return null;
}

/**
 * Options shared by the background Haiku helpers (tab names, prompt
 * enhancement, commit messages, PR descriptions), none of which ever uses a
 * tool.
 *
 * `allowedTools: []` only means "nothing is pre-approved": it hides nothing, so
 * these sessions used to carry every built-in tool and start every MCP server
 * of `~/.claude.json`. Measured on CLI 2.1.322 with a user config of a few MCP
 * servers: ~41k input tokens for one tab title. `tools: []` alone is worse,
 * not better: with no ToolSearch tool left the CLI stops deferring MCP tools
 * and inlines all of them (213k tokens for the same title). Hence no built-in
 * tool *and* no MCP server. Settings sources are left alone, so the user's
 * auth, `env` and hooks apply exactly as before. Always the bundled CLI, so
 * its settings delivery is the local one (see settingsDeliveryFor).
 *
 * A fresh object each call: the SDK owns what it is handed.
 */
function backgroundHaikuOptions() {
  return { tools: [], mcpServers: {}, strictMcpConfig: true, settingsDelivery: settingsDeliveryFor() };
}

/**
 * A tab title needs nothing from CLAUDE.md or auto memory, which were most of
 * what remained once the tools were gone (6.8k of 7.4k tokens on a machine
 * with a large global CLAUDE.md, 656 without). Only the naming session drops
 * them: the other helpers keep the user's instructions.
 */
const NAMING_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

/**
 * The warm Haiku sessions are one conversation across every request, so each
 * request re-sends all the previous ones. Past these counts the session is
 * retired once idle and the next request opens a fresh one: the history stays
 * bounded and a prompt to enhance is never read next to other tabs' prompts.
 */
const NAMING_SESSION_MAX_REQUESTS = 40;
const ENHANCE_SESSION_MAX_REQUESTS = 8;

/**
 * How long a request that has already given up may keep its session busy.
 * Its late answer is waited for so it can be thrown away rather than handed to
 * the next request; past this the session is assumed stuck and retired.
 */
const ABANDONED_TURN_CAP_MS = 30000;

/**
 * A long-lived Haiku session answering one short request at a time (tab
 * names, prompt enhancement), kept warm so an answer does not wait for a CLI
 * to start.
 *
 * Every answer belongs to the request that asked for it. Answers used to be
 * handed out in arrival order to whoever was waiting, and a request that
 * timed out left its question in the CLI: its late answer then went to the
 * next request in line, which is how a tab got another tab's name (and how a
 * prompt to enhance could come back as another tab's prompt). Three rules
 * close that:
 * - one question in the CLI at a time, so a turn's `result` ends exactly that
 *   question and the CLI never folds two queued messages into one turn;
 * - the text of a turn is everything its assistant messages said up to that
 *   `result`, not whichever message happened to arrive first;
 * - a request that times out answers its caller with null at once, but keeps
 *   the line until its own turn ends, so its late answer is consumed and
 *   dropped here. The session stays warm: a slow cold start costs the first
 *   name, not every name after it. A turn that never ends retires the session
 *   after ABANDONED_TURN_CAP_MS.
 * A session also retires after `maxRequests`, to keep its history short, and
 * a request whose session dies under it is retried once on a fresh one.
 *
 * @param {{ label: string, maxRequests: number, buildOptions: () => object }} spec
 * @returns {{ ask: (content: string, timeoutMs: number) => Promise<string|null>, close: () => void }}
 */
function createWarmHaikuSession({ label, maxRequests, buildOptions }) {
  let current = null;
  let tail = Promise.resolve();

  function retire(session, closed = false) {
    if (current === session) current = null;
    if (session.dead) return;
    session.dead = true;
    try { session.queue.close(); } catch (_) { /* already closed */ }
    const waiting = session.inFlight;
    session.inFlight = null;
    if (waiting) waiting({ dead: true, closed });
  }

  async function open() {
    const sdk = await loadSDK();
    const session = { queue: createMessageQueue(), inFlight: null, text: '', served: 0, dead: false };
    const stream = sdk.query({
      prompt: session.queue.iterable,
      // No maxTurns: the session stays alive across requests. Never resumed,
      // so never written: a transcript would also show up in the session list
      // of whatever folder the app runs from.
      options: { ...buildOptions(), persistSession: false },
    });
    (async () => {
      try {
        for await (const msg of stream) {
          if (session.dead) break;
          if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
            for (const block of msg.message.content) {
              if (block.type === 'text') session.text += block.text;
            }
          } else if (msg.type === 'result') {
            const waiting = session.inFlight;
            const text = session.text;
            session.inFlight = null;
            session.text = '';
            if (waiting) waiting({ text });
          }
        }
      } catch (err) {
        if (!session.dead) console.error(`[ChatService] ${label} session error:`, err.message);
      } finally {
        retire(session);
      }
    })();
    return session;
  }

  /** Put one question in the CLI. `done` settles when its turn ends or the session dies. */
  async function startTurn(content) {
    if (!current) current = await open();
    const session = current;
    const done = new Promise((resolve) => { session.inFlight = resolve; });
    session.text = '';
    try {
      session.queue.push({ type: 'user', message: { role: 'user', content } });
      session.served++;
    } catch (err) {
      console.error(`[ChatService] ${label} transport dead, resetting:`, err.message);
      retire(session);
    }
    return { session, done };
  }

  /** Settles with whichever comes first: the turn's end, or `{ [key]: true }` after `ms`. */
  function within(promise, ms, key) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ [key]: true }), ms); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }

  async function job(content, timeoutMs, answer) {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const turn = await startTurn(content);
        const outcome = await within(turn.done, timeoutMs, 'timeout');
        if (outcome.timeout) {
          answer(null);
          const end = await within(turn.done, ABANDONED_TURN_CAP_MS, 'stuck');
          if (end.stuck) retire(turn.session);
        } else if (outcome.dead && !outcome.closed && attempt === 0) {
          continue;
        } else {
          answer(typeof outcome.text === 'string' ? outcome.text : null);
        }
        if (!turn.session.dead && turn.session.served >= maxRequests) retire(turn.session);
        return;
      }
      answer(null);
    } catch (err) {
      console.error(`[ChatService] ${label} request failed:`, err.message);
      if (current) retire(current);
      answer(null);
    }
  }

  return {
    ask(content, timeoutMs) {
      let answer;
      const result = new Promise((resolve) => { answer = resolve; });
      tail = tail.then(() => job(content, timeoutMs, answer));
      return result;
    },
    close() {
      if (current) retire(current, true);
    },
  };
}

/**
 * Async message queue for streaming input mode.
 * The SDK reads from this iterable; we push user messages into it.
 * @param {Function} onIdle - Called when SDK pulls next message (previous turn done)
 */
function createMessageQueue(onIdle) {
  const queue = [];
  let waitResolve = null;
  let done = false;
  let pullCount = 0;

  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          pullCount++;
          // After first pull, each subsequent pull means SDK finished a turn
          if (pullCount > 1 && onIdle) {
            onIdle();
          }
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (done) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise(resolve => { waitResolve = resolve; });
        },
        return() {
          done = true;
          return Promise.resolve({ value: undefined, done: true });
        }
      };
    }
  };

  return {
    push(message) {
      if (waitResolve) {
        const resolve = waitResolve;
        waitResolve = null;
        resolve({ value: message, done: false });
      } else {
        queue.push(message);
      }
    },
    close() {
      done = true;
      if (waitResolve) {
        const resolve = waitResolve;
        waitResolve = null;
        resolve({ value: undefined, done: true });
      }
    },
    iterable
  };
}

// ── Streaming delta coalescing ────────────────────────────────────────────────
//
// `content_block_delta` events carry their payload in a type-specific string
// field, and every consumer (ChatView.handleStreamEvent, remote-ui's
// _handleStreamEvent) applies it with a plain `+=`. That makes two consecutive
// deltas for the same content block interchangeable with a single delta holding
// the concatenation, which is what lets them be merged before crossing IPC.
//
// Deliberately NOT listed: `signature_delta` (a complete signature, not an
// accumulating string), `citations_delta` (array payload), and every event type
// other than `content_block_delta` — `message_start`, `content_block_start`,
// `content_block_stop`, `message_delta`, `message_stop` all carry structural
// state that consumers act on exactly once.
const COALESCABLE_DELTAS = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
};

/**
 * If `message` is a coalescable streaming delta, return the name of the string
 * field that accumulates. Otherwise return null.
 */
function _coalescableDeltaField(message) {
  if (!message || message.type !== 'stream_event') return null;
  const event = message.event;
  if (!event || event.type !== 'content_block_delta') return null;
  const delta = event.delta;
  if (!delta) return null;
  const field = COALESCABLE_DELTAS[delta.type];
  if (!field || typeof delta[field] !== 'string') return null;
  return field;
}

/**
 * Two deltas may only be merged when they describe the same content block of
 * the same message: same block index, same delta kind, same subagent routing
 * (`parent_tool_use_id`) and same SDK session.
 */
function _sameDeltaTarget(a, b, field) {
  return _coalescableDeltaField(a) === field
    && a.event.index === b.event.index
    && a.event.delta.type === b.event.delta.type
    && (a.parent_tool_use_id || null) === (b.parent_tool_use_id || null)
    && (a.session_id || null) === (b.session_id || null);
}

// The summary an account switch carries when the new account has to write it
// (writeHandoffSummary). A light model with a 1M window: it re-reads the whole
// history, and that is priced at its input rate.
const HANDOFF_SUMMARY_MODEL = 'haiku';
// A long history takes a while to read even for a fast model
const HANDOFF_SUMMARY_TIMEOUT_MS = 4 * 60 * 1000;

// Ordinary tool prompts auto-deny after this long so an unattended session does
// not block forever. Interactive tools (plan review, questions) are exempt.
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;
const PERMISSION_TIMEOUT_MESSAGE = 'No answer from the user within 5 minutes. Ask again if the action is still needed.';

/**
 * An AskUserQuestion's answers as the renderer shows them: question text to
 * the answer, a string or a list of strings. Anything else is dropped.
 * @param {unknown} answers
 * @returns {Object<string, string|string[]>|null}
 */
function plainAnswers(answers) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const out = {};
  for (const [question, answer] of Object.entries(answers)) {
    if (typeof answer === 'string') out[question] = answer;
    else if (Array.isArray(answer) && answer.every((a) => typeof a === 'string')) out[question] = answer;
  }
  return Object.keys(out).length ? out : null;
}

class ChatService {
  constructor() {
    /** @type {Map<string, Object>} */
    this.sessions = new Map();
    /** @type {Map<string, { resolve: Function, reject: Function }>} */
    this.pendingPermissions = new Map();
    /** @type {Map<string, { resolve: Function, reject: Function, sessionId: string, timeoutId: any }>} */
    this.pendingElicitations = new Map();
    // A tab's session waits on the user through a tool, never in prose.
    this._userWaitGuard = createUserWaitGuard();
    // A session whose next step is on a date puts itself on hold until then.
    this._sessionWaitGuard = createSessionWaitGuard({ waits: require('./SessionWaitService') });
    // Which tab a tab_send or terminal_create comes from: the MCP server cannot tell.
    this._callerStamp = createSessionCallerStamp();
    /** Questions to the renderer about a tab's topic, keyed by request id (see _askChild). */
    this._childQueries = new Map();
    // What a topic's sessions report to its pilot, and the question a session
    // sent through its pilot, asked once.
    this._pilotGuard = createPilotGuard({
      askChild: (tabId, opts) => this._askChild(tabId, opts),
      emit: (data) => this._send('chat-pilot-report', data),
    });
    /** @type {Map<string, { abortController: AbortController, type: string }>} */
    this.backgroundGenerations = new Map();
    /** @type {BrowserWindow|null} */
    this.mainWindow = null;

    // Catch SDK internal errors that bubble as unhandled rejections when
    // the underlying CLI process has already exited or the session was closed.
    this._unhandledRejectionHandler = (reason) => {
      const msg = reason?.message || '';
      if (msg.includes('ProcessTransport is not ready')
          || msg === 'Session closed'
          || msg === 'Aborted'
          || msg.includes('Request was aborted')) {
        console.warn(`[ChatService] Suppressed post-close rejection: ${msg}`);
        return;
      }
    };
    process.on('unhandledRejection', this._unhandledRejectionHandler);

    // Catch low-level stream errors (write EOF, EPIPE) that occur when the
    // Agent SDK subprocess exits while Node is still writing to its stdin.
    // These surface as uncaughtExceptions and would otherwise crash the app.
    this._uncaughtExceptionHandler = (err) => {
      const msg = err?.message || '';
      if (msg.includes('write EOF')
          || msg.includes('EPIPE')
          || msg.includes('write after end')
          || msg.includes('This socket has been ended')) {
        console.warn(`[ChatService] Suppressed stream exception: ${msg}`);
        return;
      }
      // Re-throw non-stream errors so Electron's default handler shows them
      throw err;
    };
    process.on('uncaughtException', this._uncaughtExceptionHandler);
  }

  setMainWindow(window) {
    this.mainWindow = window;
  }

  /**
   * Whether a CLI session id is one of this service's live chat sessions.
   * Chat sessions load the user's settings, so the app's own Claude hooks
   * fire for them as well; a hook consumer that already follows chat through
   * this service asks here to skip the duplicate.
   */
  ownsCliSession(cliSessionId) {
    if (!cliSessionId) return false;
    for (const session of this.sessions.values()) {
      if (session.sdkSessionId === cliSessionId || session.resumedCliSessionId === cliSessionId) return true;
    }
    return false;
  }

  /**
   * Subscribe to every chat event this service dispatches, as raw
   * `(channel, data)` pairs — the same stream the renderer window receives.
   *
   * Replaces the original single-callback slot, which could only ever have one
   * owner: RemoteServer claimed it for the mobile PWA, so mirroring a session
   * to claude.ai as well would have silently unhooked the phone.
   *
   * @param {Function} fn - (channel, data) => void
   * @returns {Function} unsubscribe
   */
  addEventListener(fn) {
    if (typeof fn !== 'function') return () => {};
    if (!this._eventListeners) this._eventListeners = new Set();
    this._eventListeners.add(fn);
    return () => this._eventListeners?.delete(fn);
  }

  /**
   * Compatibility shim for the original single-slot API: registers `fn` as a
   * listener and drops whichever one this setter installed before, so repeated
   * calls keep behaving as a slot rather than stacking up.
   */
  setRemoteEventCallback(fn) {
    if (this._remoteEventUnsubscribe) {
      this._remoteEventUnsubscribe();
      this._remoteEventUnsubscribe = null;
    }
    if (fn) this._remoteEventUnsubscribe = this.addEventListener(fn);
  }

  /**
   * Fan an event out to every listener.
   *
   * Each is isolated: with more than one consumer, a throwing listener must not
   * cost the others their event — a crash in the claude.ai mirror is not a
   * reason for the phone to stop updating.
   */
  _emitEvent(channel, data) {
    if (!this._eventListeners?.size) return;
    for (const listener of this._eventListeners) {
      try {
        listener(channel, data);
      } catch (err) {
        console.warn('[ChatService] event listener error:', err?.message);
      }
    }
  }

  /**
   * Register a callback for session lifecycle events (start / end).
   * Called with ({ event, sessionId, projectId, cwd, status, error? })
   *  - event:  'start' | 'end'
   *  - status: for 'end' — 'success' | 'error' | 'interrupted'
   */
  setLifecycleCallback(fn) {
    this._lifecycleCallback = fn || null;
  }

  /**
   * Register a callback invoked for each user prompt and assistant text reply.
   * Used by WorkflowService for the chat_message trigger.
   * Called with ({ role, text, sessionId, projectId?, cwd? })
   */
  setMessageCallback(fn) {
    this._messageCallback = fn || null;
  }

  /**
   * The conversation context an automation needs to scope itself to one session.
   *
   * `sdkSessionId` is the id the CLI persists under ~/.claude/projects, which is
   * NOT our own `chat-…` handle — only the former can be resumed. `files` is the
   * set of paths this session actually wrote, which is the part that lets an
   * auto-commit task tell its own changes apart from those of the other Claude
   * sessions running in the same repository.
   *
   * @param {Object} session  entry from this.sessions
   */
  _sessionContext(session) {
    const files = session?.touchedFiles ? [...session.touchedFiles] : [];
    return {
      sdkSessionId: session?.sdkSessionId || null,
      files,
      // Pre-formatted here rather than in the consumer: workflow prompts
      // interpolate `$trigger.filesText` as a plain string, and an array would
      // stringify to a comma soup.
      filesText: files.length ? files.map(f => `- ${f}`).join('\n') : '(none recorded)',
    };
  }

  _emitMessage(role, text, sessionId) {
    if (!this._messageCallback || !text) return;
    if (this._sessionInterceptors && this._sessionInterceptors.has(sessionId)) return;
    const session = this.sessions.get(sessionId) || {};
    try {
      this._messageCallback({
        role,
        text,
        sessionId,
        projectId: session.projectId || null,
        cwd: session.cwd || null,
        ...this._sessionContext(session),
      });
    } catch (err) {
      console.warn(`[ChatService] message callback error:`, err?.message);
    }
  }

  _emitLifecycle(event, sessionId, extra = {}) {
    if (!this._lifecycleCallback) return;
    // Skip internal sessions (workflow agent steps register interceptors)
    if (this._sessionInterceptors && this._sessionInterceptors.has(sessionId)) return;
    const session = this.sessions.get(sessionId) || {};
    try {
      this._lifecycleCallback({
        event,
        sessionId,
        projectId: session.projectId || extra.projectId || null,
        cwd: session.cwd || extra.cwd || null,
        ...this._sessionContext(session),
        ...extra,
      });
    } catch (err) {
      console.warn(`[ChatService] lifecycle callback error:`, err?.message);
    }
  }

  /**
   * Register a per-session message interceptor.
   * When set, messages for that sessionId are routed to the interceptor
   * instead of the main window. Used by WorkflowRunner agent steps.
   * @param {string} sessionId
   * @param {Function} fn - (channel, data) => void
   * @returns {Function} unregister function
   */
  addSessionInterceptor(sessionId, fn) {
    if (!this._sessionInterceptors) this._sessionInterceptors = new Map();
    this._sessionInterceptors.set(sessionId, fn);
    return () => this._sessionInterceptors.delete(sessionId);
  }

  /**
   * Send a chat event, coalescing consecutive streaming deltas.
   *
   * With `includePartialMessages: true` the SDK emits one `stream_event` per
   * token, and each one costs a structured-clone `webContents.send` plus a
   * remote broadcast. Consecutive `content_block_delta` events for the same
   * content block are pure string appends on every consumer, so they are merged
   * on a short timer (see `_bufferStreamDelta`).
   *
   * Every other message type — init, result, permission/elicitation requests,
   * task updates, idle, done, errors — is dispatched immediately, and any
   * pending deltas for that session are flushed first so ordering is preserved.
   */
  _send(channel, data) {
    const sessionId = data?.sessionId;
    if (sessionId) {
      if (this._bufferStreamDelta(channel, sessionId, data)) return;
      this._flushDeltas(sessionId);
    } else {
      // No session context (e.g. chat-generation-progress). Flush everything so
      // no ordering assumption can ever be violated — this path is infrequent.
      this._flushAllDeltas();
    }
    this._dispatch(channel, data);
    // The stream is over — drop the (now empty) buffer entry so the map stays
    // bounded even for sessions that never go through closeSession().
    if (channel === 'chat-done' || channel === 'chat-error') {
      this._deltaBuffers?.delete(sessionId);
    }
  }

  /** Actually deliver a message. Unchanged routing: interceptor > window > remote. */
  _dispatch(channel, data) {
    // Route to session interceptor if one is registered
    if (this._sessionInterceptors && data?.sessionId) {
      const interceptor = this._sessionInterceptors.get(data.sessionId);
      if (interceptor) {
        interceptor(channel, data);
        return;
      }
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data);
    }
    this._emitEvent(channel, data);
  }

  /**
   * Try to queue `data` as a coalescable streaming delta.
   * Returns true when the message was buffered (caller must not send it).
   *
   * Only `content_block_delta` events whose consumers treat the payload as a
   * plain string append are eligible, and two deltas are merged only when they
   * target the same content block of the same message (same index, same delta
   * type, same parent_tool_use_id, same SDK session_id).
   */
  _bufferStreamDelta(channel, sessionId, data) {
    if (channel !== 'chat-message') return false;
    // Workflow agent steps consume raw SDK messages through an interceptor —
    // leave those completely untouched.
    if (this._sessionInterceptors?.has(sessionId)) return false;

    const field = _coalescableDeltaField(data.message);
    if (!field) return false;

    if (!this._deltaBuffers) this._deltaBuffers = new Map();
    let entry = this._deltaBuffers.get(sessionId);
    if (!entry) {
      entry = { queue: [], timer: null, bytes: 0, lastFlush: Date.now() };
      this._deltaBuffers.set(sessionId, entry);
    }

    const incoming = data.message;
    const last = entry.queue.length ? entry.queue[entry.queue.length - 1] : null;
    if (last && _sameDeltaTarget(last, incoming, field)) {
      // Merge without mutating the SDK's object graph.
      entry.queue[entry.queue.length - 1] = {
        ...last,
        event: {
          ...last.event,
          delta: {
            ...last.event.delta,
            [field]: (last.event.delta[field] || '') + (incoming.event.delta[field] || ''),
          },
        },
      };
    } else {
      entry.queue.push(incoming);
    }
    entry.bytes += (incoming.event.delta[field] || '').length;

    if (!entry.timer) {
      // Same adaptive shape as TerminalService's PTY batching: react fast after
      // an idle gap, relax while a burst is in flight.
      const sinceLastFlush = Date.now() - entry.lastFlush;
      const delay = entry.bytes > 10000 ? 32 : sinceLastFlush > 100 ? 4 : 16;
      entry.timer = setTimeout(() => this._flushDeltas(sessionId), delay);
      if (entry.timer.unref) entry.timer.unref();
    }
    return true;
  }

  /** Emit every buffered delta for a session, in arrival order. */
  _flushDeltas(sessionId) {
    const entry = this._deltaBuffers?.get(sessionId);
    if (!entry) return;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    const queue = entry.queue;
    entry.queue = [];
    entry.bytes = 0;
    entry.lastFlush = Date.now();
    for (const message of queue) {
      this._dispatch('chat-message', { sessionId, message });
    }
  }

  _flushAllDeltas() {
    if (!this._deltaBuffers) return;
    for (const sessionId of Array.from(this._deltaBuffers.keys())) {
      this._flushDeltas(sessionId);
    }
  }

  /**
   * Start a new chat session using streaming input mode
   * @param {Object} params
   * @param {string} params.cwd - Working directory
   * @param {string} params.prompt - Initial prompt
   * @param {string} [params.permissionMode] - Permission mode
   * @param {string} [params.resumeSessionId] - Session ID to resume
   * @param {string} [params.resumeSessionAt] - Chain UUID to fork from (truncating resume)
   * @param {string} [params.resumeDropsTurn] - Prompt UUID of the turn the fork discards.
   *   Arms the CLI-side guard so a fork that would silently drop a queued user message
   *   or task notification is refused instead. See _processStream for the refusal path.
   * @param {string[]} [params.allowedTools] - Restrict the session to these tools. Used by
   *   hands-free (voice) sessions to stay clear of anything that would raise a permission
   *   prompt the user cannot click.
   * @param {string[]} [params.disallowedTools] - Tools to withhold from the session.
   * @returns {Promise<string>} Session ID
   */
  async startSession({ cwd, projectId = null, accountId = null, prompt, permissionMode = 'default', resumeSessionId = null, sessionId = null, images = [], documents = [], mentions = [], model = null, enable1MContext = false, forkSession = false, resumeSessionAt = null, resumeDropsTurn = null, effort = null, outputFormat = null, skills = null, systemPrompt = null, settingSources = null, maxTurns = null, cloud = false, cloudProjectName = null, userMessageUuid = null, persistSession = true, allowedTools = null, disallowedTools = null, remote = null, autoCompactWindow = null, hibernated = false, tabId = null }) {
    if (!sessionId) sessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Cloud session: delegate to cloud server instead of local SDK
    if (cloud && cloudProjectName) {
      return this._startCloudSession({ sessionId, prompt, cloudProjectName, model, effort });
    }

    // Register before any await so closing the tab also cancels its startup.
    // A retry under the same handle must release the previous query first.
    this.closeSession(sessionId);
    const abortController = new AbortController();
    // A plain resume keeps the CLI's id; until `init` confirms it, this is the only record of it.
    const session = { abortController, cwd, projectId, resumedCliSessionId: (resumeSessionId && !forkSession) ? resumeSessionId : null, tabId: typeof tabId === 'string' && tabId ? tabId : null };
    this.sessions.set(sessionId, session);
    this._send('chat-initializing', { sessionId });

    const messageQueue = createMessageQueue(() => {
      if (this.sessions.get(sessionId) === session) this._send('chat-idle', { sessionId });
    });
    session.messageQueue = messageQueue;
    // Which turn reads which message, for the word a session owes its pilot
    // (PilotGuard.turnsFor).
    session.pilotTurns = this._pilotGuard.turnsFor(() => session.tabId);

    // Always push initial prompt (even for resume — SDK needs a message to process)
    const hasImages = images && images.length > 0;
    const hasMentions = mentions && mentions.length > 0;
    const hasDocuments = documents && documents.length > 0;
    if (prompt || hasImages || hasMentions || hasDocuments) {
      messageQueue.push({
        type: 'user',
        message: { role: 'user', content: this._buildContent(prompt, images, mentions, documents) },
        parent_tool_use_id: null,
        session_id: sessionId,
        ...(userMessageUuid ? { uuid: userMessageUuid } : {})
      });
      // A message reached the tab's session: it no longer waits on its pilot.
      this._pilotGuard.messageReached(session.tabId);
      session.pilotTurns.pushed(prompt);
      // Relay initial user message to remote clients. The uuid travels with it:
      // it is the transcript identity of this prompt, and the claude.ai mirror
      // needs it to recognise its own write when the relay echoes it back.
      this._emitEvent('chat-user-message', { sessionId, text: prompt, images: images.length, uuid: userMessageUuid || null });
    }

    try {
      const sdk = await loadSDK();
      abortController.signal.throwIfAborted();
      const runtime = resolveRuntime();
      // A project pinned to an account authenticates as that account: the
      // overlay points the CLI's credential store at the account's own
      // directory, leaving everything else in ~/.claude shared. Unbound
      // projects keep reading the machine-wide login.
      //
      // A remote (SSH) session has none of that: its CLI runs on the host
      // under the host's own `claude /login`.
      const accountOverlay = remote ? null : await AccountManager.accountEnv(accountId);
      abortController.signal.throwIfAborted();
      if (accountOverlay) runtime.env = { ...runtime.env, ...accountOverlay };
      // The chat settings' subagent effort. An environment variable, so a
      // remote session gets it too: it is in the remote env allowlist.
      runtime.env = withSubagentEffort(runtime.env, subagentEffortSetting());
      // Only the child environment changes; other startups may be awaiting SDK/account data.
      delete runtime.env.CLAUDECODE;
      // A remote session's directory exists only on its host. The SDK gets
      // the local home directory, so any check it makes locally passes, and
      // the spawn hook below enters the remote one.
      const effectiveCwd = remote ? require('os').homedir() : (cwd || require('os').homedir());
      // An allowlist is what makes a session hands-free, so it is also what
      // marks it unattended. An empty array is not a restriction.
      const effectiveMaxTurns = maxTurns
        || (allowedTools?.length ? RESTRICTED_SESSION_MAX_TURNS : null);

      const options = {
        cwd: effectiveCwd,
        abortController,
        // No cap by default. This is a single long-lived query per tab fed by an
        // async iterable, so maxTurns counts every API round-trip of the whole
        // conversation, not per prompt — a hard-coded value kills a busy tab
        // mid-work with no way back. Omitted, the CLI applies no limit.
        // The exception is a self-restricting session (see the constant): it runs
        // unattended, so it gets a bound the watched tab does not need.
        ...(effectiveMaxTurns ? { maxTurns: effectiveMaxTurns } : {}),
        includePartialMessages: true,
        permissionMode,
        executable: runtime.executable,
        env: runtime.env,
        pathToClaudeCodeExecutable: getSdkCliPath(),
        settingsDelivery: settingsDeliveryFor(remote),
        systemPrompt: systemPrompt || { type: 'preset', preset: 'claude_code' },
        settingSources: settingSources !== null ? settingSources : ['user', 'project', 'local'],
        // Hands-free sessions restrict the toolset instead of loosening
        // permissions: with only non-mutating tools reachable, canUseTool is
        // never triggered, so nothing stalls behind a prompt the user cannot
        // click. Loosening permissionMode instead would hand an unattended
        // agent to a possibly-misheard transcription.
        ...(allowedTools?.length ? { allowedTools } : {}),
        ...(disallowedTools?.length ? { disallowedTools } : {}),
        canUseTool: async (toolName, input, opts) => {
          abortController.signal.throwIfAborted();
          return this._handlePermission(sessionId, toolName, input, opts);
        },
        // Hooks rather than canUseTool: a tool the user allowed, or any tool
        // under bypassPermissions, never reaches canUseTool. Only a tab's own
        // session has them: only a tab has someone to wait on.
        ...(session.tabId ? {
          // A dated wait is recorded through session_wait_until, one of this
          // app's MCP tools, which a remote CLI never has: asking a remote
          // session for it would only cost it a turn. Its tab menu still sets one.
          // Nor can it reach tab_send, so it has no caller to stamp either.
          // Nor pilot_report: a remote session has no pilot to report to,
          // so it is not sent back to report to one either.
          hooks: remote ? this._userWaitGuard.hooks() : mergeHooks(
            this._userWaitGuard.hooks({
              waitsElsewhere: () => this._pilotGuard.waitsOnPilot(session.tabId),
              // Never a turn the app runs on its own (a handoff summary, a
              // compaction): sent back, it ends without the summary it owed.
              owesReport: () => this._pilotGuard.owesReport(session.tabId, { internal: session.pilotTurns.internal() }),
            }),
            this._sessionWaitGuard.hooksFor(() => ({
              tabId: session.tabId,
              cwd: session.cwd || cwd,
              projectId: session.projectId || null,
              cliSessionId: session.sdkSessionId || session.resumedCliSessionId || null,
            })),
            this._callerStamp.hooksFor(() => ({ tabId: session.tabId })),
            this._pilotGuard.hooksFor(() => ({ tabId: session.tabId })),
          ),
          systemPrompt: this._appendSystemPrompt(systemPrompt || { type: 'preset', preset: 'claude_code' }, remote ? USER_WAIT_PROMPT_REMOTE : USER_WAIT_PROMPT),
        } : {}),
        // MCP elicitation: a server requests structured input (form) or browser auth (url).
        // Forwarded to the renderer, which renders a form from the JSON schema.
        onElicitation: async (request, opts) => {
          abortController.signal.throwIfAborted();
          return this._handleElicitation(sessionId, request, opts);
        },
        stderr: (data) => {
          console.error(`[ChatService][stderr] ${data}`);
          // Accumulate stderr per session for better error diagnostics
          const s = this.sessions.get(sessionId);
          if (s === session) {
            s._stderr = (s._stderr || '') + data;
            // Cap at 4 KB to avoid memory leaks
            if (s._stderr.length > 4096) s._stderr = s._stderr.slice(-4096);
          }
        }
      };

      // Remote (SSH) project: same query, but the CLI is spawned on the host
      // through ssh. The SDK only wires `stderr` for its own local spawn, so
      // the hook pipes the child's stderr into the same sink.
      if (remote) {
        options.spawnClaudeCodeProcess = sshClaudeSpawnLib().createRemoteSpawn({
          launch: remote.launch,
          remotePath: remote.remotePath,
          claude: remote.claude,
          loginPath: remote.loginPath,
          onStderr: options.stderr,
          // How ssh ended, which the SDK's own error does not always say
          // (see classifyRemoteChatFailure)
          onExit: (exit) => {
            if (this.sessions.get(sessionId) === session) session._remoteExit = exit;
          },
        });
      }

      // Set model if specified
      if (model) {
        options.model = model;
      }

      // Set effort level if specified
      if (effort) {
        options.effort = effort;
      }

      // Where the CLI compacts on its own (its `autoCompactWindow` setting).
      // Two sources, the context handoff first: the renderer hands each
      // conversation over at the end of a turn, and the window it passes here
      // bounds what that cannot reach (a subagent's window, which the CLI
      // compacts with the same logic, and a single turn that runs far past the
      // threshold before it ends). Without the handoff, the chat setting
      // `chatAutoCompactWindow`, read at each start like the other chat
      // settings: since CLI 2.1.334 the per-model default compacts most 1M
      // models near 400K, and the setting is how a user moves that back to
      // the full window or anywhere in between. Passed in the flag settings
      // layer, so it covers this session and nothing else, and a remote CLI
      // gets it the same way through `--settings`. With neither, or a value
      // outside the range the CLI accepts, nothing is set and the CLI's own
      // default stands. (shared/auto-compact.js)
      const compactWindow = resolveAutoCompactWindow({
        handoffWindow: autoCompactWindow,
        setting: readAppSettings().chatAutoCompactWindow,
      });
      if (compactWindow !== null) {
        options.settings = { autoCompactWindow: compactWindow };
      }

      // The chat settings' "refuse writes outside the project folder" (CLI
      // 2.1.314+): Write, Edit and NotebookEdit refuse any path outside the
      // session's working directories in every permission mode, bypass
      // included, and EnterWorktree / ExitWorktree leave the toolset. Also in
      // the flag layer, where `true` in any source wins and no allow rule lifts
      // it; the user's own permission rules in their files are untouched. A
      // remote CLI gets it the same way, through `--settings`.
      if (readAppSettings().chatBlockWritesOutsideCwd === true) {
        options.settings = { ...options.settings, permissions: { blockWritesOutsideWorkingDirectories: true } };
      }

      // Enable 1M token context window (beta)
      if (enable1MContext) {
        options.betas = ['context-1m-2025-08-07'];
      }

      // Structured output format (JSON schema)
      if (outputFormat) {
        options.outputFormat = outputFormat;
      }

      // Skills to load into the session
      if (skills && skills.length) {
        options.skills = skills;
      }

      // Enable native SDK follow-up prompt suggestions
      options.promptSuggestions = true;

      // Enable file checkpointing for rewind support
      options.enableFileCheckpointing = true;

      // Stream subagent text deltas to consumers (SDK 0.2.119+)
      // Lets us render reasoning text inside subagent cards, not just tool calls.
      options.forwardSubagentText = true;

      // Periodic AI-generated progress summaries for running subagents (SDK 0.2.72+)
      // Arrives via task_progress system messages with a `summary` field.
      options.agentProgressSummaries = true;

      // Claude in Chrome: turn on the CLI's own browser integration (`--chrome`).
      // A flag rather than an entry in mcpServers, because the CLI drops a
      // caller's `claude-in-chrome` server as a reserved name (see
      // ChromeBridgeService).
      //
      // Skipped for a self-restricting session (see RESTRICTED_SESSION_MAX_TURNS):
      // it runs unattended off a possibly-misheard transcription, and its
      // allowlist would withhold the browser tools anyway, so starting the
      // server would only cost a connection.
      //
      // Never for a remote session: the browser is this machine's, which the
      // remote CLI cannot reach.
      if (!allowedTools?.length && !remote) {
        const chrome = chromeBridgeService.getSessionConfig();
        if (chrome) {
          options.extraArgs = { ...(options.extraArgs || {}), ...chrome.extraArgs };
          options.systemPrompt = this._appendSystemPrompt(options.systemPrompt, chrome.systemPrompt);
        }
      }

      // Ephemeral session: skip writing transcript to ~/.claude/projects/
      // The session cannot be resumed later but leaves no trace on disk.
      if (persistSession === false) {
        options.persistSession = false;
      }

      // Resume existing session if requested
      if (resumeSessionId) {
        options.resume = resumeSessionId;
        if (forkSession) {
          options.forkSession = true;
        }
        if (resumeSessionAt) {
          options.resumeSessionAt = resumeSessionAt;
          // Guard the truncation: the CLI refuses the fork if the discarded range
          // holds anything beyond that turn (a queued prompt, a task notification).
          // Only armed when the caller knows which turn it means to drop.
          if (resumeDropsTurn) {
            options.resumeDropsTurn = resumeDropsTurn;
          }
        }
      }

      const queryStream = sdk.query({
        prompt: messageQueue.iterable,
        options,
      });

      Object.assign(session, {
        abortController,
        messageQueue,
        queryStream,
        alwaysAllow: permissionMode === 'bypassPermissions',
        cwd,
        projectId,
        // Which account this session authenticated as, so a usage limit names
        // the right one instead of whatever the default happens to be now.
        accountId,
        _stderr: '',
        // Retained so a refused fork can be replayed without the guard
        _forkGuard: (resumeSessionId && resumeSessionAt && resumeDropsTurn)
          ? { resumeSessionId, resumeSessionAt }
          : null,
      });
      // Which host a remote session runs on, for its error messages
      if (remote) session.remote = { profileId: remote.profileId, host: remote.host };

      // A tab waking from idle sleep resumes a conversation that never ended:
      // `hibernate` lets lifecycle consumers tell it from a new session.
      this._emitLifecycle('start', sessionId, { projectId, cwd, ...(hibernated ? { hibernate: true } : {}) });

      // The background-task level is per CLI process and nothing is emitted at
      // startup, so the host owns the reset. Without it, a resumed tab would
      // keep showing tasks that belonged to the process that just went away.
      this._send('chat-background-tasks', { sessionId, tasks: [] });
      // Free catalog refresh: the SDK caches the init handshake, so reading it
      // here costs no extra round trip. Detached on purpose — a model list is
      // never worth delaying or failing a session start over.
      //
      // Not for a remote session: the host's CLI may be another version, and
      // its model list must not overwrite the catalog keyed to the bundled one.
      if (!remote) {
        queryStream.initializationResult?.()
          .then(init => ModelCatalogService.ingestInitResult(init))
          .catch(() => {});
      }
      this._processStream(sessionId, queryStream);
      return sessionId;
    } catch (err) {
      if (this.sessions.get(sessionId) === session) {
        this.closeSession(sessionId);
        console.error(`[ChatService] startSession error (cwd: ${cwd}, perm: ${permissionMode}):`, err.message, err.stack);
      }
      const humanized = this._humanizeError(err.message, remote ? { host: remote.host, stderr: session._stderr || '', exit: session._remoteExit || null } : null);
      throw humanized === err.message ? err : new Error(humanized);
    }
  }

  /**
   * Send a follow-up message (push to async iterable queue)
   */
  sendMessage(sessionId, text, images = [], mentions = [], userMessageUuid = null, documents = []) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (session.isCloud) {
      this._sendCloudMessage(session, text);
      return;
    }

    try {
      // Held until the CLI says it has written this message down. The
      // account-switch offer leaves the composer usable, so a message can
      // still be waiting in the queue — or be mid-flight — when the switch
      // aborts the process, and nothing of it has reached the transcript at
      // that point; prepareSwitchAccount hands those back to be sent again.
      //
      // A list, not a slot: two messages can be typed while the offer is on
      // screen, and the second overwriting the first is how the first
      // disappeared.
      (session.pendingUserMessages ||= []).push({
        text, images, mentions, userMessageUuid: userMessageUuid || null,
      });
      session.messageQueue.push({
        type: 'user',
        message: { role: 'user', content: this._buildContent(text, images, mentions, documents) },
        parent_tool_use_id: null,
        session_id: sessionId,
        ...(userMessageUuid ? { uuid: userMessageUuid } : {})
      });
      // The pilot relaying the user's answer, or the user writing here: the
      // session no longer waits on its pilot (PilotGuard).
      this._pilotGuard.messageReached(session.tabId);
      // Whether it brings work from the pilot is read with the turn that
      // reads it, not now: it may wait behind the turn running.
      session.pilotTurns?.pushed(text);
      // Relay user message to remote clients so mobile sees it. See startSession
      // for why the uuid rides along.
      this._emitEvent('chat-user-message', { sessionId, text, images: images.length, uuid: userMessageUuid || null });
      // Fire chat_message trigger for user prompts
      if (typeof text === 'string' && text.trim()) {
        this._emitMessage('user', text, sessionId);
      }
    } catch (err) {
      console.error(`[ChatService] sendMessage error (transport not ready):`, err.message);
      // Session transport died — clean up
      this.closeSession(sessionId);
      throw new Error('Session has ended. Please start a new chat.');
    }
  }

  /**
   * Build message content: plain string if text-only, content blocks array if
   * images, documents or mentions are attached.
   *
   * Three block types, each one the CLI already understands: `text` for
   * mentions and attached text files, `image` for base64 images, and
   * `document` for base64 PDFs — the last being the exact shape the Claude
   * Code binary builds itself when its Read tool opens a PDF.
   *
   * @param {string} text
   * @param {Array} images - Array of { base64, mediaType } objects
   * @param {Array} mentions - Array of { label, content } resolved context blocks
   * @param {Array} documents - Array of { base64, mediaType } PDF attachments
   * @returns {string|Array}
   */
  /**
   * Add a section to a session's system prompt, whatever shape it currently has.
   *
   * The SDK accepts three: a preset object (the default), a preset object the
   * renderer already appended a custom prompt to, and a bare string (a fully
   * custom prompt). Appending must preserve the preset, so a string is the only
   * case we concatenate directly.
   *
   * @param {object|string|undefined} current
   * @param {string} extra
   * @returns {object|string}
   */
  _appendSystemPrompt(current, extra) {
    if (typeof current === 'string') {
      return current ? `${current}\n\n${extra}` : extra;
    }
    const base = current || { type: 'preset', preset: 'claude_code' };
    return { ...base, append: base.append ? `${base.append}\n\n${extra}` : extra };
  }

  _buildContent(text, images, mentions = [], documents = []) {
    const hasImages = images && images.length > 0;
    const hasMentions = mentions && mentions.length > 0;
    const hasDocuments = documents && documents.length > 0;

    if (!hasImages && !hasMentions && !hasDocuments) return text;

    const content = [];

    // Documents first, alongside the other context: a PDF is something to read
    // before the question, not an afterthought appended to it.
    for (const doc of (documents || [])) {
      content.push({
        type: 'document',
        source: {
          type: 'base64',
          media_type: doc.mediaType || 'application/pdf',
          data: doc.base64
        }
      });
    }

    // Context blocks first — so Claude sees the context before the question
    for (const mention of (mentions || [])) {
      content.push({ type: 'text', text: `[Context: ${mention.label}]\n${mention.content}` });
    }

    // User's actual message
    if (text) {
      content.push({ type: 'text', text });
    }

    // Images last
    for (const img of (images || [])) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mediaType,
          data: img.base64
        }
      });
    }

    return content;
  }

  /**
   * Handle permission request from SDK's canUseTool callback.
   * Forwards to renderer and waits for user response.
   */
  async _handlePermission(sessionId, toolName, input, options) {
    // These tools always require user interaction, never auto-approve.
    // `request_user_action` is a wait on the user, as a question is.
    const INTERACTIVE_TOOLS = ['ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion'];
    const interactive = INTERACTIVE_TOOLS.includes(toolName) || isUserActionTool(toolName);

    // A user-configured `permissions.ask` rule forced this prompt (SDK 0.3.226+).
    // The rule IS the user's stated intent, so host-side auto-approval must not
    // swallow it — otherwise enabling "skip permissions" silently voids every ask
    // rule the user wrote in settings.json.
    const ruleForced = !!options?.matchedAskRule;

    // Auto-approve if session has alwaysAllow enabled (except interactive tools)
    const session = this.sessions.get(sessionId);
    if (session?.alwaysAllow && !interactive && !ruleForced) {
      return { behavior: 'allow', updatedInput: input };
    }

    const requestId = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Plan reviews and questions exist to wait for the human — the CLI itself
    // waits on them indefinitely — so they never time out. Only ordinary tool
    // prompts auto-deny, so an unattended session does not block forever.
    const timesOut = !interactive;

    return new Promise((resolve, reject) => {
      const timeoutId = timesOut ? setTimeout(() => {
        if (!this.pendingPermissions.has(requestId)) return;
        this.pendingPermissions.delete(requestId);
        console.warn(`[ChatService] Permission ${requestId} (${toolName}) timed out after ${PERMISSION_TIMEOUT_MS / 60000} minutes, denying`);
        // The CLI validates this shape: a deny without `message` is rejected as
        // "The canUseTool callback returned an invalid permission result" and
        // reaches the model as a harness error instead of a denial.
        resolve({ behavior: 'deny', message: PERMISSION_TIMEOUT_MESSAGE });
        this._notifyPermissionResolved(sessionId, requestId, toolName, 'timeout');
      }, PERMISSION_TIMEOUT_MS) : null;

      this.pendingPermissions.set(requestId, { resolve, reject, sessionId, toolName, toolUseId: options?.toolUseID || null, timeoutId });

      this._send('chat-permission-request', {
        sessionId,
        requestId,
        toolName,
        input: this._safeSerialize(input),
        suggestions: options.suggestions,
        decisionReason: options.decisionReason,
        toolUseID: options.toolUseID,
        // Bridge-authored copy: prefer these over reconstructing from toolName+input
        title: options.title || null,
        displayName: options.displayName || null,
        description: options.description || null,
        // Present when a permissions.ask rule forced the prompt — the UI hides the
        // "Always Allow" affordance so one click cannot undo the user's own rule.
        matchedAskRule: options.matchedAskRule
          ? {
            source: String(options.matchedAskRule.source || ''),
            toolName: String(options.matchedAskRule.toolName || ''),
            ruleContent: options.matchedAskRule.ruleContent ? String(options.matchedAskRule.ruleContent) : null,
          }
          : null,
        // Set when the request comes from a subagent rather than the main loop
        agentID: options.agentID || null,
      });

      if (options.signal) {
        options.signal.addEventListener('abort', () => {
          if (!this.pendingPermissions.has(requestId)) return;
          clearTimeout(timeoutId);
          this.pendingPermissions.delete(requestId);
          reject(new Error('Aborted'));
          this._notifyPermissionResolved(sessionId, requestId, toolName, 'aborted');
        }, { once: true });
      }
    });
  }

  /**
   * Tell every surface that may be showing a prompt (chat card, Control Tower,
   * remote PWA) that it is settled, so none of them keeps offering an answer
   * that has nothing left to resolve. `reason` is 'answered' | 'timeout' | 'aborted'.
   */
  _notifyPermissionResolved(sessionId, requestId, toolName, reason, result = null) {
    // A question answered somewhere else (claude.ai, the remote, an agent)
    // carries its answers, so the tab's card closes onto them as it does when
    // the user answers it there, instead of only saying "Answered elsewhere".
    const answers = reason === 'answered' && toolName === 'AskUserQuestion' && result?.behavior === 'allow'
      ? plainAnswers(result.updatedInput?.answers)
      : null;
    this._send('chat-permission-resolved', { sessionId, requestId, toolName, reason, ...(answers ? { answers } : {}) });
  }

  /**
   * Ask the renderer whether a tab has a pilot to report to, and which hears
   * its report of `kind`: its lead or the pilot of its topic, or for a tab
   * outside any topic, the pilot of the open topic named `topic`. Answered by `resolveChildQuery`; a renderer that
   * does not answer in time is a "no", so a hook never holds a session up.
   * A session of the topic also says whether it owes its pilot a word and
   * whether something will wake it (PilotGuard.owesReport). `pilotTab`: the
   * tab id of that pilot, so a hold on it is lifted once it is gone.
   * @returns {Promise<{ pilot: string, pilotTab?: string, owes?: true, woken?: true }|null>}
   */
  _askChild(tabId, { timeoutMs = 3000, topic = null, kind = null } = {}) {
    if (!this.mainWindow || this.mainWindow.isDestroyed?.()) return Promise.resolve(null);
    const requestId = `child-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._childQueries.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this._childQueries.set(requestId, (child) => {
        clearTimeout(timer);
        this._childQueries.delete(requestId);
        resolve(child && typeof child === 'object'
          ? {
            pilot: String(child.pilot || ''),
            ...(typeof child.pilotTab === 'string' && child.pilotTab ? { pilotTab: child.pilotTab } : {}),
            ...(child.owes === true ? { owes: true } : {}),
            ...(child.woken === true ? { woken: true } : {}),
          }
          : null);
      });
      this._send('chat-pilot-child-query', { requestId, tabId, ...(topic ? { topic } : {}), ...(kind ? { kind } : {}) });
    });
  }

  /** The renderer's answer to `_askChild`. */
  resolveChildQuery(requestId, child) {
    const done = this._childQueries.get(requestId);
    if (!done) return false;
    done(child);
    return true;
  }

  /**
   * The renderer's word on whether a tab owes its topic's pilot a word, for
   * what main does not see in the messages themselves (PilotGuard.setOwes).
   * @param {string} tabId
   * @param {boolean} owes
   */
  notePilotOwes(tabId, owes) {
    this._pilotGuard.setOwes(typeof tabId === 'string' ? tabId : null, owes === true);
  }

  /**
   * Resolve a pending permission request (called from IPC, the remote server
   * and the Control Tower).
   * @param {string} requestId
   * @param {Object} result
   * @param {{ images?: Array<{ base64: string, mediaType: string }> }} [extra]
   *   images attached to a question's answer (shared/question-images.js)
   * @returns {boolean} false when nothing was pending under that id — it timed
   *   out, was aborted, or another surface already answered it.
   */
  resolvePermission(requestId, result, { images } = {}) {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    clearTimeout(pending.timeoutId);
    // Check that session is still alive before resolving — the SDK will try to
    // write the response to ProcessTransport which may already be closed.
    const session = this.sessions.get(pending.sessionId);
    if (!session) {
      console.warn(`[ChatService] Permission ${requestId} resolved but session ${pending.sessionId} already closed, ignoring`);
      return false;
    }
    // The user answered the session's question (on its card, the Control
    // Tower or the remote): a ticket it files on that answer is the user's
    // decision, not one for its pilot (PilotGuard). Every caller here answers
    // for the user, since nothing in the app answers a question on its own
    // (chat_respond_permission only reaches permission and plan cards). One
    // that did would have to stay out of this: a ticket is the user's call.
    if (pending.toolName === 'AskUserQuestion' && result?.behavior === 'allow') {
      this._pilotGuard.userAnswered(session.tabId);
      // Before the answer: the CLI hands the model what is queued when the
      // tool ends along with its result. Part of the answer, so nothing here
      // that sendMessage does for a prompt of the user's.
      const attached = usableImages(images);
      if (attached.length) {
        session.messageQueue?.push({
          type: 'user',
          message: { role: 'user', content: this._buildContent(questionImagesText(pending.toolUseId, attached.length), attached) },
          parent_tool_use_id: null,
          session_id: pending.sessionId,
          uuid: randomUUID(),
        });
      }
    }
    pending.resolve(result);
    this._notifyPermissionResolved(pending.sessionId, requestId, pending.toolName, 'answered', result);
    return true;
  }

  /**
   * Handle an MCP elicitation request from the SDK's onElicitation callback.
   * Forwards the request to the renderer (form schema or auth URL) and waits
   * for the user's response. Returns an ElicitResult: { action, content? }.
   */
  async _handleElicitation(sessionId, request, options) {
    const requestId = `elicit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ELICIT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (this.pendingElicitations.has(requestId)) {
          this.pendingElicitations.delete(requestId);
          console.warn(`[ChatService] Elicitation ${requestId} timed out after 5 minutes, cancelling`);
          resolve({ action: 'cancel' });
        }
      }, ELICIT_TIMEOUT_MS);

      this.pendingElicitations.set(requestId, { resolve, reject, sessionId, timeoutId });

      this._send('chat-elicitation-request', {
        sessionId,
        requestId,
        serverName: request.serverName,
        message: request.message,
        mode: request.mode || 'form',
        url: request.url,
        requestedSchema: this._safeSerialize(request.requestedSchema),
        title: request.title,
        displayName: request.displayName,
        description: request.description,
      });

      if (options?.signal) {
        options.signal.addEventListener('abort', () => {
          clearTimeout(timeoutId);
          this.pendingElicitations.delete(requestId);
          reject(new Error('Aborted'));
        }, { once: true });
      }
    });
  }

  /**
   * Resolve a pending elicitation request (called from IPC).
   * @param {string} requestId
   * @param {Object} result - ElicitResult: { action: 'accept'|'decline'|'cancel', content? }
   */
  resolveElicitation(requestId, result) {
    const pending = this.pendingElicitations.get(requestId);
    if (pending) {
      this.pendingElicitations.delete(requestId);
      clearTimeout(pending.timeoutId);
      const session = this.sessions.get(pending.sessionId);
      if (!session) {
        console.warn(`[ChatService] Elicitation ${requestId} resolved but session ${pending.sessionId} already closed, ignoring`);
        return;
      }
      pending.resolve(result || { action: 'cancel' });
    }
  }

  /**
   * Enable always-allow mode for a session (auto-approve all permissions)
   */
  setAlwaysAllow(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.alwaysAllow = true;
    }
  }

  /**
   * Interrupt (not abort) the current turn. Preserves session.
   */
  interrupt(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    if (session.isCloud) {
      this._interruptCloudSession(session);
      return;
    }

    session.interrupting = true;
    if (session.queryStream?.interrupt) {
      session.queryStream.interrupt().catch(() => {});
    }
  }

  /**
   * Spawn a throwaway CLI purely to read its init handshake, which carries the
   * model list.
   *
   * Only reached when no session has started yet and the disk cache is empty or
   * stale — `ingestInitResult` covers every other case for free. The prompt is
   * an async generator gated on a promise we hold open: the CLI needs a live
   * input stream to finish initializing, and closing the gate in `finally` lets
   * it exit instead of lingering as an orphan.
   *
   * @returns {Promise<{models: Array}>}
   */
  async fetchModelCatalog() {
    const sdk = await loadSDK();
    const runtime = resolveRuntime();

    let openGate;
    const gate = new Promise(resolve => { openGate = resolve; });
    // Never yields on purpose: the SDK wants an async iterable prompt, and this
    // one just parks on `gate` so the query opens, reports its catalog, and is
    // aborted before a turn is ever taken.
    // eslint-disable-next-line require-yield
    async function* idlePrompt() { await gate; }

    const abortController = new AbortController();
    const queryStream = sdk.query({
      prompt: idlePrompt(),
      options: {
        abortController,
        executable: runtime.executable,
        env: runtime.env,
        pathToClaudeCodeExecutable: getSdkCliPath(),
        settingsDelivery: settingsDeliveryFor(),
        // Nothing runs, so the toolset and prompt only need to be cheap to set
        // up — we abort before a single turn is ever taken. No MCP server
        // either: the catalog does not depend on one, and starting them all
        // was most of this query's startup time.
        allowedTools: [],
        strictMcpConfig: true,
        mcpServers: {},
        maxTurns: 1,
      },
    });

    try {
      const init = await queryStream.initializationResult();
      return {
        models: Array.isArray(init?.models) ? init.models : [],
      };
    } finally {
      openGate();
      try { abortController.abort(); } catch (_) {}
      try { queryStream.close?.(); } catch (_) {}
    }
  }

  /**
   * Push in-flight foreground work to the background — the control-request
   * equivalent of Ctrl+B in the terminal.
   *
   * Each blocking tool call returns immediately with a "running in the
   * background" result and the turn continues; the task keeps running and
   * announces itself through the same feeds the tasks panel already reads.
   *
   * @param {string} sessionId
   * @param {string} [toolUseId] Targets one tool_use block; omitted backgrounds
   *   every foreground task.
   * @returns {Promise<boolean>} false only when `toolUseId` matched nothing.
   */
  async backgroundTasks(sessionId, toolUseId) {
    const session = this.sessions.get(sessionId);
    if (session?.isCloud) throw new Error('Backgrounding not supported for cloud sessions');
    if (!session?.queryStream?.backgroundTasks) {
      throw new Error('Session not found or backgrounding not available');
    }
    return session.queryStream.backgroundTasks(toolUseId || undefined);
  }

  /**
   * Change model mid-session via SDK queryStream.setModel()
   */
  async setModel(sessionId, model) {
    const session = this.sessions.get(sessionId);
    if (session?.isCloud) throw new Error('Model changes not supported for cloud sessions');
    if (!session?.queryStream?.setModel) {
      throw new Error('Session not found or setModel not available');
    }
    await session.queryStream.setModel(model || undefined);
  }

  /**
   * Change effort level mid-session.
   *
   * `applyFlagSettings` is the current control path — the SDK has no
   * `setEffort()`, and this is the only route that carries 'max' (session-scoped,
   * deliberately never persisted to a settings file).
   *
   * The `setMaxThinkingTokens` fallback is for older SDKs only. It cannot
   * express effort: it maps high, xhigh and max all to `null`, so those three
   * become indistinguishable, and its low/medium token budgets are the
   * deprecated `budget_tokens` mechanism that current models reject outright.
   */
  async setEffort(sessionId, effort) {
    const session = this.sessions.get(sessionId);
    if (session?.isCloud) throw new Error('Effort changes not supported for cloud sessions');

    if (session?.queryStream?.applyFlagSettings) {
      await session.queryStream.applyFlagSettings({ effortLevel: effort || null });
      return;
    }

    if (!session?.queryStream?.setMaxThinkingTokens) {
      throw new Error('Session not found or effort control not available');
    }
    const effortMap = { low: 1024, medium: 8192, high: null, xhigh: null, max: null };
    const tokens = effort in effortMap ? effortMap[effort] : null;
    await session.queryStream.setMaxThinkingTokens(tokens);
  }

  /**
   * Switch the permission mode of a running session (SDK setPermissionMode).
   *
   * The app-side auto-approval follows the mode: bypass turns it on, anything
   * stricter turns it off — including an "always allow" granted earlier in the
   * session, since being asked again is the whole point of leaving bypass.
   */
  async setPermissionMode(sessionId, mode) {
    if (!isPermissionMode(mode)) throw new Error(`Unknown permission mode: ${mode}`);
    const session = this.sessions.get(sessionId);
    if (session?.isCloud) throw new Error('Permission mode changes not supported for cloud sessions');
    if (!session?.queryStream?.setPermissionMode) {
      throw new Error('Session not found or permission mode control not available');
    }
    await session.queryStream.setPermissionMode(mode);
    session.alwaysAllow = mode === 'bypassPermissions';
  }


  /**
   * Stop a running background task by id (SDK 0.2.45+).
   * A task_notification with status 'stopped' will be emitted.
   */
  async stopTask(sessionId, taskId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.isCloud) {
      throw new Error('Session not found or cloud session');
    }
    if (!session.queryStream?.stopTask) {
      throw new Error('stopTask not available');
    }
    await session.queryStream.stopTask(taskId);
  }

  /**
   * Get a detailed breakdown of context window usage (SDK 0.2.86+).
   * Passed through as the SDK returns it:
   * { categories: [{ name, tokens, color, isDeferred }], totalTokens, maxTokens,
   *   rawMaxTokens, percentage, model, memoryFiles, mcpTools, ... }
   * or null if unavailable for this session.
   *
   * `detail: 'summary'` asks the CLI to answer from the last response's usage
   * without its per-category token-count calls, for a caller that only wants
   * the totals and the compaction threshold (the chat's gauge after a turn).
   * Anything else is the full breakdown, the SDK's default.
   */
  async getContextUsage(sessionId, { detail = null } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || session.isCloud) return null;
    if (!session.queryStream?.getContextUsage) return null;
    try {
      return detail === 'summary'
        ? await session.queryStream.getContextUsage({ detail: 'summary' })
        : await session.queryStream.getContextUsage();
    } catch (err) {
      console.error('[ChatService] getContextUsage failed:', err.message);
      return null;
    }
  }

  /**
   * Rewind files to the state they were in at a specific user message.
   * @param {string} sessionId
   * @param {string} userMessageId - UUID of the user message to rewind to
   * @param {{dryRun?: boolean}} [options] - dryRun previews without touching a file
   * @returns {Promise<Object>} The SDK's RewindFilesResult, untouched:
   *   { canRewind, error?, filesChanged?, insertions?, deletions?,
   *     skippedLinks?, skippedForFailedBackup? }. The skipped counts are the
   *   files the rewind leaves as they are, which the chat has to say.
   */
  async rewindFiles(sessionId, userMessageId, { dryRun = false } = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.isCloud) throw new Error('File rewind not supported for cloud sessions');
    if (!session.queryStream?.rewindFiles) {
      throw new Error('File rewind not available');
    }
    return dryRun
      ? session.queryStream.rewindFiles(userMessageId, { dryRun: true })
      : session.queryStream.rewindFiles(userMessageId);
  }

  /**
   * Return the active, local (non-cloud) sessions whose queryStream is alive.
   * @returns {Array<[string, Object]>}
   */
  _activeLocalSessions() {
    return [...this.sessions.entries()].filter(([, s]) => s.queryStream && !s.isCloud);
  }

  /**
   * Hot-reload skills from disk for live chat sessions (SDK 0.3+).
   * Picks up edits made in the Skills panel without restarting the session.
   * @param {string|null} sessionId - specific session, or null for all active sessions
   * @returns {Promise<{ reloaded: number, skills: string[] }>}
   */
  async reloadSkills(sessionId = null) {
    const targets = sessionId
      ? [[sessionId, this.sessions.get(sessionId)]].filter(([, s]) => s)
      : this._activeLocalSessions();

    let reloaded = 0;
    let skills = [];
    for (const [, session] of targets) {
      if (!session.queryStream?.reloadSkills || session.isCloud) continue;
      try {
        const res = await session.queryStream.reloadSkills();
        reloaded++;
        if (Array.isArray(res?.skills)) {
          skills = res.skills.map(s => s?.name || s).filter(Boolean);
        }
      } catch (err) {
        console.error('[ChatService] reloadSkills failed:', err.message);
      }
    }
    return { reloaded, skills };
  }

  /**
   * Hot-reload plugins from disk for live chat sessions (SDK 0.3+).
   * Refreshes commands, agents, plugins and MCP server status.
   * @param {string|null} sessionId - specific session, or null for all active sessions
   * @returns {Promise<{ reloaded: number, plugins: number }>}
   */
  async reloadPlugins(sessionId = null) {
    const targets = sessionId
      ? [[sessionId, this.sessions.get(sessionId)]].filter(([, s]) => s)
      : this._activeLocalSessions();

    let reloaded = 0;
    let plugins = 0;
    for (const [, session] of targets) {
      if (!session.queryStream?.reloadPlugins || session.isCloud) continue;
      try {
        const res = await session.queryStream.reloadPlugins();
        reloaded++;
        if (Array.isArray(res?.plugins)) plugins = res.plugins.length;
      } catch (err) {
        console.error('[ChatService] reloadPlugins failed:', err.message);
      }
    }
    return { reloaded, plugins };
  }

  /**
   * Remember which MCP servers this conversation has had connected.
   *
   * The CLI never retries a server that drops mid-session: a claude.ai
   * connector whose token is invalidated goes to needs-auth and stays there
   * after the user re-authorizes it, for as long as the process lives. Knowing
   * which servers were up once is what lets a bare `/mcp` retry just those
   * rather than every connector the account has never authorized: the CLI
   * runs reconnects one at a time, about a second each, and a Team account
   * can list dozens.
   */
  _noteConnectedMcpServers(session) {
    if (!session?.queryStream?.mcpServerStatus || session.isCloud) return;
    session.queryStream.mcpServerStatus().then((servers) => {
      if (!Array.isArray(servers)) return;
      if (!session.mcpSeenConnected) session.mcpSeenConnected = new Set();
      for (const s of servers) {
        if (s?.status === 'connected') session.mcpSeenConnected.add(s.name);
      }
    }).catch(() => { /* the session is closing */ });
  }

  /**
   * Retry MCP servers in a live session (the chat's local `/mcp` command).
   * @param {string} sessionId
   * @param {string} [filter] - case-insensitive part of a server name, or `all`
   *   for every server that is down. Without one, retries the servers this
   *   conversation has had connected and lost.
   * @returns {Promise<{ results: Array<{ name: string, ok: boolean, error?: string }>, notConnected: string[] }>}
   */
  async reconnectMcpServers(sessionId, filter = '') {
    const session = this.sessions.get(sessionId);
    const qs = session?.queryStream;
    if (!qs?.reconnectMcpServer || session.isCloud) throw new Error('No live session to reconnect');

    const needle = String(filter || '').trim().toLowerCase();
    const seen = session.mcpSeenConnected || new Set();
    const isDown = s => s.status === 'needs-auth' || s.status === 'failed';
    const targets = (await qs.mcpServerStatus()).filter(s => {
      if (needle === 'all') return isDown(s);
      if (needle) return s.status !== 'disabled' && s.name.toLowerCase().includes(needle);
      return isDown(s) && seen.has(s.name);
    });

    // Sequential on purpose: the CLI serialises them anyway, and the outcome
    // of each stays attributable.
    const results = [];
    for (const { name } of targets) {
      try {
        await qs.reconnectMcpServer(name);
        seen.add(name);
        results.push({ name, ok: true });
      } catch (err) {
        results.push({ name, ok: false, error: err.message });
      }
    }
    session.mcpSeenConnected = seen;
    const notConnected = (await qs.mcpServerStatus()).filter(isDown).map(s => s.name);
    return { results, notConnected };
  }

  /**
   * Reject all pending permission requests for a session.
   * Called when the stream ends or errors to unblock the UI.
   */
  _rejectPendingPermissions(sessionId, reason) {
    for (const [id, pending] of this.pendingPermissions) {
      if (pending.sessionId === sessionId) {
        this.pendingPermissions.delete(id);
        clearTimeout(pending.timeoutId);
        // Swallow unhandled rejection before rejecting — the promise may not
        // have a .catch() handler attached yet, which would crash on Node 18+.
        pending.promise?.catch?.(() => {});
        try {
          pending.reject(new Error(reason));
        } catch (e) {
          // Already settled, ignore
        }
      }
    }
    // Resolve any pending elicitations as cancelled so the SDK doesn't hang.
    for (const [id, pending] of this.pendingElicitations) {
      if (pending.sessionId === sessionId) {
        this.pendingElicitations.delete(id);
        clearTimeout(pending.timeoutId);
        try {
          pending.resolve({ action: 'cancel' });
        } catch (e) {
          // Already settled, ignore
        }
      }
    }
  }

  /**
   * Process the SDK query stream and forward all messages to renderer
   */
  async _processStream(sessionId, queryStream) {
    let msgCount = 0;
    // Last in-band failure seen on the stream. API errors such as 529
    // Overloaded don't throw: the SDK yields an assistant message tagged
    // `error`, then a result flagged `is_error`, and the stream stays open
    // (streaming input). Tracked so the final lifecycle event reports the
    // session's real outcome; a later successful turn clears it.
    let inbandError = null;
    // An in-band limit waiting for the turn to settle before it is raised.
    // Acting on it closes the session, and closing one mid-turn paints an
    // interrupted marker over the restart the switch is making room for.
    let pendingAccountLimit = null;
    const session = this.sessions.get(sessionId);
    // Assistant text for the turn in progress. Claude emits one assistant
    // message per text block — several per turn as soon as tools run in
    // between — so firing the chat_message trigger on each one spams the
    // automation while Claude is still talking. Buffer here and flush once,
    // when the turn actually ends (`result`).
    let replyBuffer = '';
    const flushReply = () => {
      const text = replyBuffer.trim();
      replyBuffer = '';
      if (text) this._emitMessage('assistant', text, sessionId);
    };
    /** The text blocks of an assistant message, joined. Content may be a bare string. */
    const assistantText = (message) => {
      const content = message.message?.content;
      if (typeof content === 'string') return content.trim();
      if (!Array.isArray(content)) return '';
      return content
        .filter(block => block?.type === 'text' && block.text)
        .map(block => block.text)
        .join('\n')
        .trim();
    };
    const raisePendingAccountLimit = async () => {
      if (!pendingAccountLimit) return;
      const limit = pendingAccountLimit;
      pendingAccountLimit = null;
      await this._emitAccountLimit(sessionId, session, limit);
    };
    try {
      for await (const message of queryStream) {
        if (this.sessions.get(sessionId) !== session) break;
        msgCount++;
        // Where the session's turns begin and end, for the word it owes its
        // pilot (PilotGuard.turnsFor). A result comes after the turn's Stop hook.
        if (message.type === 'result') session?.pilotTurns?.ended();
        else if (message.type === 'assistant' || message.type === 'stream_event') session?.pilotTurns?.active();
        // Forward native SDK prompt suggestions as a dedicated event
        if (message.type === 'prompt_suggestion') {
          this._send('chat-prompt-suggestion', { sessionId, suggestion: message.suggestion });
          continue;
        }
        // The plan's usage as the API stated it on this session's own
        // responses, which keeps the titlebar current while the usage endpoint
        // answers 429. Never allowed to end the session.
        // Not for a remote session: it runs on the host's own login, and its
        // accountId is null, so its figures would land on the machine-wide
        // entry and overwrite this machine's with another login's.
        if (message.type === 'rate_limit_event' && !session?.remote) {
          try {
            UsageService.applyRateLimitInfo(session?.accountId || null, message.rate_limit_info);
          } catch (err) {
            console.warn('[ChatService] Could not apply rate limit figures:', err.message);
          }
        }
        // Background task lifecycle (Task tool / subagents / local workflows).
        // Surfaced as a dedicated event so the UI can maintain a live task list
        // with a stop button (queryStream.stopTask). Still forwarded below for
        // the transcript unless flagged skip_transcript.
        // A guarded fork (resumeDropsTurn) whose discarded range held more than the
        // dropped turn comes back as a result message, not a thrown error. The
        // refusal is deterministic — replaying the same request always fails — so
        // hand the renderer the fork target and let it resume without the guard.
        if (message.type === 'result' && message.subtype === 'error_during_execution') {
          // SDKResultError carries the text in `errors[]`; `result` only exists on
          // the success variant. Check both so the match survives either shape.
          const texts = [
            ...(Array.isArray(message.errors) ? message.errors : []),
            ...(typeof message.result === 'string' ? [message.result] : []),
          ];
          const refusal = texts.find(txt => typeof txt === 'string' && txt.includes(FORK_REJECTED_PREFIX));
          if (refusal) {
            // The turn was refused, not answered — drop whatever it had said.
            replyBuffer = '';
            const guard = session?._forkGuard || null;
            if (session) session._forkGuard = null;
            console.warn(`[ChatService] Fork guard refused for ${sessionId}: ${refusal}`);
            this._send('chat-fork-rejected', {
              sessionId,
              reason: refusal,
              resumeSessionId: guard?.resumeSessionId || null,
              resumeSessionAt: guard?.resumeSessionAt || null,
            });
            continue;
          }
        }
        if (message.type === 'system'
          && (message.subtype === 'task_started' || message.subtype === 'task_notification')) {
          this._send('chat-task-update', {
            sessionId,
            phase: message.subtype === 'task_started' ? 'started' : 'ended',
            taskId: message.task_id,
            toolUseId: message.tool_use_id || null,
            description: message.description || message.summary || '',
            status: message.status || null,
            subagentType: message.subagent_type || null,
            taskType: message.task_type || null,
            workflowName: message.workflow_name || null,
            usage: message.usage || null,
            skipTranscript: message.skip_transcript === true,
            // Set only when a resumed process closed the task itself
            // ('worker_restart' / 'unfinished_at_resume', SDK 0.3.355+), which
            // lets the renderer settle the card for certain instead of
            // guessing from the live set. task_type rides along above: with
            // 'unfinished_at_resume' this process sent no task_started.
            reason: typeof message.reason === 'string' ? message.reason : null,
            // A shell command's own run time (SDK 0.3.334+), launch to exit.
            durationMs: typeof message.duration_ms === 'number' ? message.duration_ms : null,
          });
        }

        // The level counterpart of the task_started/task_notification bookends:
        // the full set of live background tasks, re-sent on every membership
        // change. REPLACE semantics — the renderer swaps its set for this
        // payload rather than pairing edges, so a bookend that never arrives
        // (dropped frame, CLI restart) cannot wedge a task as permanently
        // running. Ambient entries are the CLI's own housekeeping and are
        // dropped here rather than in the renderer, since no consumer wants them.
        if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
          this._send('chat-background-tasks', {
            sessionId,
            tasks: normalizeBackgroundTasks(message.tasks),
          });
        }
        this._send('chat-message', { sessionId, message });

        // The CLI's own session id, which is what ~/.claude/projects is keyed by
        // and the only thing `resume` accepts. Our `sessionId` is an app-local
        // handle the CLI has never heard of.
        if (message.type === 'system' && message.subtype === 'init' && message.session_id && session) {
          session.sdkSessionId = message.session_id;
          // What actually runs the turns, which for a remote session is the
          // host's own claude. Remote Control hands it to claude.ai.
          if (typeof message.claude_code_version === 'string' && message.claude_code_version) {
            session.claudeCodeVersion = message.claude_code_version;
          }
          // The transcript does not record the account; the cost screen needs
          // to know which one this session ran on from here on. A remote
          // session's transcript is written on its host, out of the cost
          // report's reach, and it runs on the host's own login anyway.
          if (!session.remote) {
            try {
              require('./CostService').noteSessionAccount(message.session_id, session.accountId || null);
            } catch (err) {
              console.warn('[ChatService] could not record session account:', err.message);
            }
          }
        }

        // In-band failures: assistant messages tagged `error`, and results
        // flagged `is_error` or carrying an error subtype. Fork-guard refusals
        // never reach this point (`continue` above) — the renderer auto-resumes
        // those, so they are not a session outcome.
        if (message.type === 'assistant') this._ackUserMessages(session, message);
        // A turn that never calls the model (/compact, /context, any local
        // command) has no reply frame to carry the stamp: its result is the
        // only frame naming the prompt it consumed. Without this the app's own
        // idle /compact stayed pending for good, and the next account switch
        // replayed it as the new session's opening prompt. The list only: a
        // delivery-failure result echoes the single uuid of a send that never
        // arrived, and leaves the list out.
        else if (message.type === 'result' && Array.isArray(message.user_message_uuids)) this._ackUserMessages(session, message);

        if (message.type === 'assistant' && (message.error || isApiErrorMessage(message))) {
          // An in-band failure: the CLI answers the turn with an ordinary
          // assistant message reporting the error, and leaves the stream open —
          // so the tab keeps the process it was spawned with, and that process
          // keeps the credentials of the account that just ran out. Every retry
          // then hits the same wall, which is why quitting the app used to be
          // the only way through a spend cap.
          //
          // It arrives two ways and the two must be handled together, not one
          // in the other's `else`: a typed `error` code on the frame
          // (SDKAssistantMessageError, what the current SDK sends), or the flag
          // with the failure as text (what the transcript carries, and what an
          // older producer sends). Testing the code first and the flag second
          // in one branch is what keeps the coded case from shadowing the
          // limit check entirely.
          const text = assistantText(message);
          const code = typeof message.error === 'string' ? message.error : '';
          inbandError = code ? `API error: ${code}` : (text || 'API error');
          if (ACCOUNT_LIMIT_ERROR_CODES.includes(code) || this._isUsageLimitError(text)) {
            pendingAccountLimit = text || inbandError;
          }
        } else if (message.type === 'assistant') {
          // The same failure with nothing on it — no code, no flag. The CLI's
          // own phrasing gets a second look, anchored (isCliFailureText),
          // because Claude *discussing* a spend limit has to stay an ordinary
          // reply.
          const text = assistantText(message);
          if (this._isCliFailureText(text) && this._isUsageLimitError(text)) {
            pendingAccountLimit = text;
          }
        } else if (message.type === 'result') {
          // Older producers do not stamp the prompt uuid on their replies, so a
          // closed turn is the only acknowledgement they give. Sessions that do
          // stamp are left alone here: a message queued *behind* the turn that
          // just closed has not been written down yet, and clearing it would
          // lose it.
          if (session && !session.stampsUserMessageUuids) session.pendingUserMessages = [];
          if (message.is_error || message.subtype !== 'success') {
            const errors = Array.isArray(message.errors) ? message.errors.filter(Boolean) : [];
            inbandError = errors.join('\n')
              || inbandError
              || (message.subtype !== 'success' ? message.subtype
                : `API error${message.api_error_status ? ` (HTTP ${message.api_error_status})` : ''}`);
          } else {
            inbandError = null;
          }
        }

        // Accumulate assistant text for the chat_message trigger; dispatched
        // as one reply when the turn ends, not per streamed message.
        if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
          for (const block of message.message.content) {
            if (block.type === 'text' && block.text) {
              replyBuffer += (replyBuffer ? '\n\n' : '') + block.text;
            } else if (block.type === 'tool_use') {
              recordTouchedFile(session, block);
            }
          }
        } else if (message.type === 'result') {
          flushReply();
          this._noteConnectedMcpServers(session);
          await raisePendingAccountLimit();
        }
      }
      if (this.sessions.get(sessionId) !== session) return;
      flushReply();
      this._send('chat-done', { sessionId });
      // No result closed the turn — the stream itself did. Still the account's
      // budget, so the offer still stands.
      await raisePendingAccountLimit();
      if (this.sessions.get(sessionId) !== session) return;
      if (inbandError) {
        // The stream closed cleanly, but the last turn had failed in-band —
        // the renderer already displayed that error, so lifecycle consumers
        // (claude_session_end triggers filter on `status`) must see the same
        // outcome, not 'success'.
        this._emitLifecycle('end', sessionId, { status: 'error', error: inbandError });
      } else {
        this._emitLifecycle('end', sessionId, { status: 'success' });
      }
    } catch (err) {
      if (this.sessions.get(sessionId) !== session) return;
      const wasInterrupted = session?.interrupting
        || err.name === 'AbortError'
        || err.message === 'Aborted'
        || err.message?.includes('Request was aborted');
      if (wasInterrupted) {
        this._send('chat-done', { sessionId, interrupted: true });
        this._emitLifecycle('end', sessionId, { status: 'interrupted' });
      } else {
        const stderrLog = session?._stderr || '';
        console.error(`[ChatService] Stream error after ${msgCount} msgs:`, err.message, stderrLog ? `\nstderr: ${stderrLog}` : '');
        // A remote session ends for ssh reasons too: a lost connection is
        // reported as `connection_lost` so the tab can resume once the host
        // is back, the rest as a sentence about the host.
        const remoteLib = session?.remote ? sshClaudeSpawnLib() : null;
        const remoteExit = session?._remoteExit || null;
        const remoteKind = remoteLib ? remoteLib.classifyRemoteChatFailure(err.message, stderrLog, remoteExit) : null;
        if (remoteKind) {
          const remoteMsg = this._humanizeError(err.message, { host: session.remote.host, stderr: stderrLog, exit: remoteExit });
          const remoteType = remoteLib.TRANSIENT_KINDS.has(remoteKind) ? 'connection_lost' : 'generic';
          this._send('chat-error', { sessionId, error: remoteMsg, errorType: remoteType, remote: { kind: remoteKind, profileId: session.remote.profileId } });
          this._emitLifecycle('end', sessionId, { status: 'error', error: remoteMsg });
          return;
        }
        let errorMsg = this._humanizeError(err.message);
        // Append stderr details for crash diagnostics (exit code errors)
        if (stderrLog && err.message?.includes('exited with code')) {
          errorMsg += `\n\nDetails: ${stderrLog.trim().slice(0, 500)}`;
        }
        // A limit seen in-band counts even if the stream went on to die of
        // something else: the account is out of budget either way.
        // A remote session runs on the host's own login: there is no local
        // account to switch to, so its limit is shown as the error it is.
        // A lost login is the other failure the user can fix from the tab:
        // `auth` lets the renderer offer to reconnect the account instead of
        // sending them to a terminal. Remote sessions run on the host's own
        // login, which no local account can fix.
        const errorType = session?.remote
          ? 'generic'
          : (pendingAccountLimit || this._isUsageLimitError(err.message, stderrLog))
            ? 'usage_limit'
            : this._isAuthError(err.message, stderrLog) ? 'auth' : 'generic';
        if (errorType === 'usage_limit') {
          await this._emitAccountLimit(sessionId, session, pendingAccountLimit || errorMsg);
          pendingAccountLimit = null;
        }
        if (this.sessions.get(sessionId) !== session) return;
        this._send('chat-error', { sessionId, error: errorMsg, errorType });
        this._emitLifecycle('end', sessionId, { status: 'error', error: errorMsg });
      }
    } finally {
      // A closed/replaced query must not clear the new query's prompts or activity.
      if (this.sessions.get(sessionId) === session) {
        if (session) session.interrupting = false;
        this._rejectPendingPermissions(sessionId, 'Stream ended');
        if (session) session._streamEnded = true;
        this._endBackgroundTasks(sessionId);
        this._emitEvent('session:closed', { sessionId });
      }
    }
  }

  /**
   * The CLI process of this session is gone, and with it every background
   * task it ran: nothing will ever announce their end. An empty live set
   * settles them (backgroundTasks.state syncLive), as the registry already
   * does at boot for tasks the file still shows as running. Without it a tab
   * that moved on to a new session (an account switch, a handoff) kept a task
   * "running" for good, and its dot said "still working" over a dated wait.
   */
  _endBackgroundTasks(sessionId) {
    this._send('chat-background-tasks', { sessionId, tasks: [] });
  }

  /**
   * Detect Claude usage / rate-limit errors so the UI can offer an account switch.
   * Combines SDK error message and accumulated stderr (the SDK often surfaces
   * the API error there before exiting with a non-zero code).
   */
  /**
   * Whether a session died because its account is not signed in: a refused
   * or missing OAuth token, as the CLI words it on its way out.
   * @param {string} rawError
   * @param {string} [stderrLog]
   * @returns {boolean}
   */
  _isAuthError(rawError, stderrLog = '') {
    const haystack = `${rawError || ''}
${stderrLog || ''}`.toLowerCase();
    return /401/.test(haystack)
      || haystack.includes('unauthorized')
      || haystack.includes('authentication_error')
      || haystack.includes('authentication error')
      || haystack.includes('authentication failed')
      || haystack.includes('not logged in')
      || haystack.includes('please run /login')
      || haystack.includes('oauth token has expired')
      || haystack.includes('invalid api key');
  }

  _isUsageLimitError(rawError, stderrLog = '') {
    const haystack = `${rawError || ''}\n${stderrLog || ''}`.toLowerCase();
    return haystack.includes('429')
      || haystack.includes('rate limit')
      || haystack.includes('rate_limit')
      || haystack.includes('too many requests')
      || haystack.includes('usage limit')
      || haystack.includes('weekly limit')
      || haystack.includes('quota')
      // A spend cap reads nothing like a rate limit — "You've hit your
      // individual spend limit · run /usage-credits … · your session limit
      // resets 5:20pm" shares not one word with the patterns above — but it
      // ends the same way: this account cannot run the turn and another one can.
      || haystack.includes('spend limit')
      || haystack.includes('session limit')
      || haystack.includes('usage-credits')
      || haystack.includes('credit balance');
  }

  /**
   * Tell the renderer this session's account is out of budget, so it can offer
   * the switch.
   *
   * The limit belongs to whichever account ran this session: its project's
   * binding, or the default when it has none. The renderer offers to re-bind
   * the project rather than swap a global account.
   */
  async _emitAccountLimit(sessionId, session, error) {
    // No account switch to offer for a remote session (see the account
    // binding row of remote-capabilities): the CLI's own text is on screen.
    if (session?.remote) return;
    let activeAccountId = session?.accountId || null;
    try {
      if (!activeAccountId) activeAccountId = (await AccountManager.listAccounts()).defaultId;
    } catch (_) { /* AccountManager not initialized yet */ }
    if (this.sessions.get(sessionId) !== session) return;
    this._send('chat-account-limit', {
      sessionId,
      error,
      activeAccountId,
      projectId: session?.projectId || null
    });
  }

  /**
   * Close the active SDK session for `sessionId` so the renderer can re-open
   * it (with `resumeSessionId`) under freshly swapped credentials. Returns the
   * cwd / projectId / model context the caller should reuse.
   */
  /**
   * Drop the pending messages the CLI has just acknowledged.
   *
   * `user_message_uuid` is stamped on the first reply frame of the turn that
   * consumed a prompt (and `user_message_uuids` on a batch the host merged into
   * one turn). That stamp is the one reliable "this is written down": once it
   * lands the message is in the transcript, a resume brings it back, and
   * sending it again would post it twice.
   *
   * Which is what used to happen. The clear was on the result message, and a
   * usage limit refused mid-turn throws instead of producing one — so the very
   * message that caused the limit survived as pending and was replayed on top
   * of a resume that already held it.
   */
  _ackUserMessages(session, message) {
    if (!session) return;
    const ids = Array.isArray(message.user_message_uuids) && message.user_message_uuids.length
      ? message.user_message_uuids
      : (message.user_message_uuid ? [message.user_message_uuid] : []);
    if (!ids.length) return;
    session.stampsUserMessageUuids = true;
    if (!session.pendingUserMessages?.length) return;
    session.pendingUserMessages = session.pendingUserMessages
      .filter(m => !ids.includes(m.userMessageUuid));
  }

  prepareSwitchAccount(sessionId) {
    const session = this.sessions.get(sessionId);
    const ctx = session ? {
      cwd: session.cwd || null,
      projectId: session.projectId || null,
      accountId: session.accountId || null,
      // Messages still waiting on a turn: closeSession is about to abort the
      // process out from under them, and the resume that follows only brings
      // back what the CLI wrote down. Handed to the caller so the restart can
      // send them rather than let them disappear with the account.
      pendingUserMessages: session.pendingUserMessages || [],
    } : null;
    this.closeSession(sessionId);
    return ctx;
  }

  /**
   * Convert raw SDK/process errors into user-friendly messages.
   */
  _humanizeError(raw, remote = null) {
    if (!raw) return 'An unknown error occurred.';

    // Remote (SSH) session: ssh's own failures (exit 255) and a missing
    // remote `claude` (127) are about the host, and say so.
    if (remote) {
      const lib = sshClaudeSpawnLib();
      const kind = lib.classifyRemoteChatFailure(raw, remote.stderr || '', remote.exit || null);
      if (kind) return lib.describeSshFailure(kind, remote.host);
    }

    // ENOENT — distinguish between spawn failures and file-not-found
    if (raw.includes('ENOENT')) {
      // Spawn failure (executable not found)
      if (raw.includes('spawn') || /ENOENT.*node|node.*ENOENT/i.test(raw) || /ENOENT.*bun|bun.*ENOENT/i.test(raw)) {
        return 'Node.js not found. Please install Node.js (https://nodejs.org) and restart the app.';
      }
      // File/directory not found — extract path if possible
      const pathMatch = raw.match(/ENOENT[^']*'([^']+)'/);
      const detail = pathMatch ? `: ${pathMatch[1]}` : '';
      return `File or directory not found${detail}. ${raw}`;
    }

    // SDK process crashed at startup (exit code 1, 0 messages)
    if (raw.includes('exited with code')) {
      const code = raw.match(/exited with code (\d+)/)?.[1] || '?';
      return `Claude Code process crashed (exit code ${code}). Try restarting the app.\n\nIf the problem persists, try running "claude" in a terminal to check for errors.`;
    }

    // Process killed by signal
    if (raw.includes('terminated by signal')) {
      return 'Claude Code process was terminated unexpectedly. This may be caused by an antivirus or insufficient memory.';
    }

    // Executable not found — either no JS runtime (node/bun) or cli.js missing from install
    if (raw.includes('executable not found') || raw.includes('not found at')) {
      const cliPath = getSdkCliPath();
      // null means the explicit native binary is absent and the SDK is
      // self-resolving — if that also failed, the SDK files are missing.
      if (!cliPath || !fs.existsSync(cliPath)) {
        return 'Claude Code SDK files are missing or corrupted. Please reinstall Claude Terminal.';
      }
      return 'The Claude Code SDK binary is present but failed to launch. This may be caused by an antivirus or insufficient permissions. Try restarting Claude Terminal.';
    }

    // Non-JSON output (usually startup crash with error printed to stdout)
    if (raw.includes('not valid JSON')) {
      return 'Claude Code failed to start properly. Please ensure you are logged in by running "claude" in a terminal.';
    }

    // Auth / API errors
    if (raw.includes('401') || raw.includes('Unauthorized') || raw.includes('authentication')) {
      return 'Authentication error. Please log in again by running "claude" in a terminal.';
    }

    // Rate limit
    if (raw.includes('429') || raw.includes('rate limit') || raw.includes('Too Many Requests')) {
      return 'Rate limit reached. Please wait a moment before trying again.';
    }

    // Network errors
    if (raw.includes('ECONNREFUSED') || raw.includes('ENOTFOUND') || raw.includes('ETIMEDOUT') || raw.includes('fetch failed')) {
      return 'Network error. Please check your internet connection and try again.';
    }

    // Stream/pipe errors (subprocess died mid-write)
    if (raw.includes('write EOF') || raw.includes('EPIPE') || raw.includes('write after end')) {
      return 'Claude Code process disconnected unexpectedly. Please try again.';
    }

    return raw;
  }

  _safeSerialize(obj) {
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch {
      return { _raw: String(obj) };
    }
  }

  // ── Persistent haiku naming session ──

  /**
   * Does this haiku answer look like the CLI reporting a failure rather than
   * doing the job it was asked?
   *
   * The patterns live in `src/shared/cli-failure-text.js` because the renderer
   * asks the same question of the names this guard was added too late to stop.
   *
   * @param {string} text  the assistant text block, unnormalized
   * @returns {boolean}
   */
  _isCliFailureText(text) {
    return isCliFailureText(text);
  }

  /**
   * The warm Haiku session behind tab names, opened on first use.
   * @returns {ReturnType<typeof createWarmHaikuSession>}
   */
  _namingSession() {
    if (!this._naming) {
      this._naming = createWarmHaikuSession({
        label: 'Naming',
        maxRequests: NAMING_SESSION_MAX_REQUESTS,
        buildOptions: () => {
          const runtime = resolveRuntime();
          return {
            allowedTools: [],
            ...backgroundHaikuOptions(),
            model: 'haiku',
            executable: runtime.executable,
            env: { ...runtime.env, ...NAMING_ENV },
            pathToClaudeCodeExecutable: getSdkCliPath(),
            systemPrompt: 'You generate very short tab titles (2-4 words, no quotes, no punctuation). Reply in the SAME language as the user message. Only output the title, nothing else.'
          };
        },
      });
    }
    return this._naming;
  }

  /**
   * Generate a short tab name via the warm haiku session. Each answer belongs
   * to the request that asked for it (see createWarmHaikuSession), so a late
   * answer can never name another tab.
   * @returns {Promise<string|null>} null: leave the tab on the truncated prompt
   */
  async generateTabName(userMessage) {
    const rawText = await this._namingSession().ask(`Title for: "${userMessage.slice(0, 200)}"`, 4000);
    // A CLI failure ("API Error ...") is not a title: leave the tab on the
    // truncated-prompt name the renderer already applied.
    if (!rawText || this._isCliFailureText(rawText)) return null;
    const name = rawText.trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .split('\n')[0]
      .slice(0, 40);
    return name || null;
  }

  // ── Prompt enhancement via Haiku ──

  /**
   * The warm Haiku session behind prompt enhancement, opened on first use.
   * @returns {ReturnType<typeof createWarmHaikuSession>}
   */
  _enhanceSession() {
    if (!this._enhance) {
      this._enhance = createWarmHaikuSession({
        label: 'Enhance',
        maxRequests: ENHANCE_SESSION_MAX_REQUESTS,
        buildOptions: () => {
          const runtime = resolveRuntime();
          return {
            allowedTools: [],
            ...backgroundHaikuOptions(),
            model: 'haiku',
            executable: runtime.executable,
            env: runtime.env,
            pathToClaudeCodeExecutable: getSdkCliPath(),
            systemPrompt: [
              'You are a prompt engineering expert. Your job is to reformulate user prompts to be clearer, more specific, and better structured for an AI coding assistant (Claude Code).',
              '',
              'Rules:',
              '- Keep the EXACT same intent and requirements',
              '- Add structure (steps, constraints, expected output) when helpful',
              '- Clarify ambiguous parts',
              '- Reply in the SAME language as the input',
              '- Output ONLY the enhanced prompt, nothing else (no preamble, no explanation)',
              '- If the prompt is already well-structured, return it as-is with minimal changes',
              '- Do NOT add requirements the user did not ask for',
              '- Keep it concise - do not bloat simple requests',
            ].join('\n')
          };
        },
      });
    }
    return this._enhance;
  }

  /**
   * Enhance a user prompt via the warm haiku session.
   * Returns the enhanced text, or the original on failure/timeout. A misrouted
   * answer here would replace the user's prompt with another tab's, which is
   * why answers are tied to their request rather than taken in arrival order.
   */
  async enhancePrompt(text) {
    if (!text || text.trim().length < 5) return text; // Too short to enhance
    const enhanced = ((await this._enhanceSession().ask(text, 5000)) || '').trim();
    // A CLI failure would otherwise replace the user's own prompt.
    return enhanced && !this._isCliFailureText(enhanced) ? enhanced : text;
  }

  // ── Background skill/agent generation ──

  /**
   * Run a background SDK session to generate a skill or agent.
   * Forwards progress messages to renderer via IPC events.
   * @param {Object} params
   * @param {'skill'|'agent'} params.type
   * @param {string} params.description
   * @param {string} params.cwd - Working directory for SDK context
   * @param {string} [params.model]
   * @param {string} params.genId - Unique generation ID (provided by IPC handler)
   * @returns {Promise<{success: boolean, type: string, error?: string, genId: string}>}
   */
  async generateSkillOrAgent({ type, description, cwd, model, genId }) {
    // The generator runs the local CLI with every permission granted; a remote
    // project's URI is no local directory to run it in.
    if (isRemotePath(cwd)) {
      return { success: false, type, genId, error: 'Skills and agents cannot be generated in a remote project yet. Pick the global scope or a local project.' };
    }
    const sdk = await loadSDK();
    const abortController = new AbortController();

    const skillName = type === 'skill' ? 'create-skill' : 'create-agents';
    const prompt = `${description}\n\nCreate the files immediately without asking for clarification.`;

    const messageQueue = createMessageQueue();
    messageQueue.push({
      type: 'user',
      message: { role: 'user', content: prompt }
    });

    const prevClaudeCode = process.env.CLAUDECODE;
    delete process.env.CLAUDECODE;

    this.backgroundGenerations.set(genId, { abortController, type, description });

    try {
      const runtime = resolveRuntime();

      const queryStream = sdk.query({
        prompt: messageQueue.iterable,
        options: {
          cwd,
          abortController,
          maxTurns: 20,
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
          executable: runtime.executable,
          env: runtime.env,
          pathToClaudeCodeExecutable: getSdkCliPath(),
          settingsDelivery: settingsDeliveryFor(),
          systemPrompt: { type: 'preset', preset: 'claude_code' },
          model: model || 'sonnet',
          skills: [skillName],
          disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'],
        }
      });

      // Forward progress messages to renderer
      for await (const msg of queryStream) {
        const summary = this._summarizeGenMessage(msg);
        if (summary) {
          this._send('chat-generation-progress', { genId, message: summary });
        }
      }

      messageQueue.close();
      return { success: true, type, genId };
    } catch (err) {
      const wasCancelled = err.name === 'AbortError'
        || err.message === 'Aborted'
        || err.message?.includes('Request was aborted');
      if (wasCancelled) {
        return { success: false, type, error: 'Cancelled', genId };
      }
      console.error(`[ChatService] Background generation error:`, err.message);
      return { success: false, type, error: err.message, genId };
    } finally {
      messageQueue.close();
      this.backgroundGenerations.delete(genId);
      if (prevClaudeCode) process.env.CLAUDECODE = prevClaudeCode;
    }
  }

  /**
   * Extract a lightweight progress summary from an SDK stream message.
   */
  _summarizeGenMessage(msg) {
    if (!msg) return null;

    if (msg.type === 'system' && msg.subtype === 'init') {
      return { step: 'init', text: 'Initializing...' };
    }
    if (msg.type === 'assistant') {
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use') {
            return { step: 'tool', tool: block.name, text: `Using ${block.name}...` };
          }
          if (block.type === 'text' && block.text) {
            return { step: 'thinking', text: block.text.substring(0, 120) };
          }
        }
      }
    }
    if (msg.type === 'result') {
      return { step: 'done', text: 'Generation complete' };
    }
    return null;
  }

  /**
   * Run a single prompt through the SDK (no streaming input, no session to manage).
   * Used by WorkflowRunner for Claude/agent steps — the stream terminates on its own.
   * @param {Object} opts - { cwd, prompt, model, effort, maxTurns, accountId, automation, permissionMode, outputFormat, skills, onMessage, signal }
   *   `automation` ({ workflowId, workflowName, runId, noteAccount }) is set when
   *   the step belongs to a workflow run: the account it ran on is reported
   *   through `noteAccount`, and its tokens are priced under that workflow
   *   before the transcript is deleted.
   * @returns {Promise<{ output: string, success: boolean, ... }>}
   */
  async runSinglePrompt({ cwd, prompt, model, effort, subagentEffort = null, maxTurns, accountId = null, automation = null, permissionMode, outputFormat, skills, systemPrompt, disallowedTools, resume, extraEnv = null, onMessage, onOutput, signal }) {
    // A workflow step runs the local CLI. A remote project's path does not
    // exist here, and falling back to the home directory would run the step
    // somewhere the user never asked for.
    if (isRemotePath(cwd)) throw new Error('Remote projects are not supported by workflow Claude steps yet');
    const sdk = await loadSDK();
    const runtime = resolveRuntime();

    // Same overlay a chat session gets, so the step authenticates as the
    // account its automation names. No account means the machine-wide login.
    //
    // Stricter than the chat about a dead id: a chat falls back to the
    // machine-wide login, but an unattended run that does so spends someone
    // else's quota with nobody watching. Failing says which account to fix.
    if (accountId) {
      const { accounts } = await AccountManager.listAccounts({ includeCredentials: false });
      const account = accounts.find(a => a.id === accountId);
      if (!account) throw new Error(`Claude account "${accountId}" no longer exists. Pick another account for this step.`);
      const overlay = await AccountManager.accountEnv(accountId);
      if (!overlay && !(await AccountManager.ownsLiveStore(accountId))) {
        throw new Error(`No usable credentials for Claude account "${account.name}". Capture it again from the accounts menu.`);
      }
      if (overlay) runtime.env = { ...runtime.env, ...overlay };
    }

    // The step's own subagent effort, else the chat settings' one.
    runtime.env = withSubagentEffort(runtime.env, normalizeSubagentEffort(subagentEffort) || subagentEffortSetting());
    if (extraEnv) runtime.env = { ...runtime.env, ...extraEnv };

    // The account this step is really spending: the named one, or whichever
    // account holds the machine-wide login right now. Resolved once, here,
    // so the run history and the cost record cannot disagree.
    let effectiveAccountId = accountId;
    if (automation && !effectiveAccountId) {
      try {
        effectiveAccountId = (await AccountManager.listAccounts({ includeCredentials: false })).liveId || null;
      } catch {
        effectiveAccountId = null;
      }
    }
    automation?.noteAccount?.(effectiveAccountId);
    const startedAt = Date.now();

    const abortController = new AbortController();
    if (signal) {
      signal.addEventListener('abort', () => abortController.abort(), { once: true });
    }

    // Remove CLAUDECODE env to avoid nested session detection
    const prevClaudeCode = process.env.CLAUDECODE;
    delete process.env.CLAUDECODE;

    const resolvedCwd = cwd || require('os').homedir();
    let workflowSessionId = null;

    try {
      const options = {
        cwd: resolvedCwd,
        abortController,
        maxTurns: maxTurns || 30,
        permissionMode: permissionMode || 'bypassPermissions',
        executable: runtime.executable,
        env: runtime.env,
        pathToClaudeCodeExecutable: getSdkCliPath(),
        settingsDelivery: settingsDeliveryFor(),
        systemPrompt: systemPrompt || { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
      };

      if (model) options.model = model;
      if (effort) options.effort = effort;
      if (outputFormat) options.outputFormat = outputFormat;
      if (skills?.length) options.skills = skills;
      if (disallowedTools?.length) options.disallowedTools = disallowedTools;

      // Continue an existing conversation (automations with `useContext`).
      //
      // Always a FORK, never a plain resume. A plain resume appends this run's
      // turns to the user's own session file — two writers on one .jsonl, and
      // the automation's turns show up in the user's transcript. The fork gets
      // the full history under a fresh session id that is ours to delete.
      if (resume) {
        options.resume = resume;
        options.forkSession = true;
      }

      const queryStream = sdk.query({ prompt, options });

      // The step's output is Claude's final reply: the `result` the SDK closes
      // the run with. It used to be every text block of the run glued end to
      // end, subagents' included, so an automation's notification showed the
      // progress chatter and a subagent's English report instead of the answer
      // the prompt asked for. The main thread's text, one message per
      // paragraph, is kept only as a fallback for a run that ends without one.
      const replies = [];
      let finalReply = '';
      let structuredOutput = null;

      for await (const message of queryStream) {
        if (onMessage) onMessage(message);
        // Capture the SDK session_id from the init message to delete it after
        if (message.type === 'system' && message.subtype === 'init' && message.session_id) {
          workflowSessionId = message.session_id;
        }
        if (message.type === 'assistant') {
          const content = message.message?.content;
          if (Array.isArray(content)) {
            const text = content.filter(b => b.type === 'text').map(b => b.text).join('');
            if (text) {
              if (onOutput) onOutput(text);
              if (!message.parent_tool_use_id) replies.push(text.trim());
            }
          }
        }
        if (message.type === 'result') {
          if (message.structured_output) structuredOutput = message.structured_output;
          if (typeof message.result === 'string' && message.result.trim()) finalReply = message.result.trim();
        }
      }

      const result = { output: finalReply || replies.filter(Boolean).join('\n\n'), success: true };
      if (structuredOutput && typeof structuredOutput === 'object') {
        Object.assign(result, structuredOutput);
      }
      return result;
    } finally {
      if (prevClaudeCode) process.env.CLAUDECODE = prevClaudeCode;
      // Delete the session file created by this workflow step to avoid polluting
      // the "Resume conversation" list — workflow runs are fire-and-forget.
      //
      // Guarded against the fork case: `forkSession` is expected to hand back a
      // NEW id, but if a future SDK ever ignored it we would be deleting the
      // user's own conversation. Cheap check, unrecoverable loss if wrong.
      if (workflowSessionId && workflowSessionId !== resume) {
        // Price the step first: once the transcript is gone, nothing records
        // what it spent. Also on failure or cancel, which spent tokens too.
        if (automation?.workflowId) {
          try {
            const { file, dir } = _workflowSessionPaths(resolvedCwd, workflowSessionId);
            await require('./CostService').recordAutomationRun({
              files: [file, ..._listJsonl(path.join(dir, 'subagents'))],
              since: startedAt,
              workflowId: automation.workflowId,
              workflowName: automation.workflowName,
              runId: automation.runId,
              accountId: effectiveAccountId,
            });
          } catch (e) {
            console.warn(`[ChatService] Could not record automation cost: ${e.message}`);
          }
        }
        _deleteWorkflowSession(resolvedCwd, workflowSessionId);
      }
    }
  }

  /**
   * The summary an account switch carries, written on the account the
   * conversation moves to, because the old one has no budget left to write it.
   *
   * Every saved account is usually its own organization, and the prompt cache
   * is never shared between organizations: resuming there re-reads the whole
   * history uncached, written to the cache at twice the input price. This
   * re-reads it once more, but cheaply: a light model, and no prompt cache,
   * since nothing will ever read this prefix again. Then the conversation goes
   * on from the summary instead of the history.
   *
   * A forked resume answering the request in one turn. runSinglePrompt never
   * resumes in place (it forks) and deletes its fork afterwards, so the
   * conversation's own transcript is left as it was.
   *
   * Never throws: null when there is no summary to use, and the caller moves
   * the conversation with its full history instead.
   *
   * @param {Object} opts
   * @param {string} opts.cwd - the conversation's directory, where its transcript lives
   * @param {string|null} [opts.accountId] - the account to write it on, null for the default
   * @param {string} opts.resumeSessionId - the CLI session to summarize
   * @param {string} opts.prompt - the handoff request
   * @returns {Promise<string|null>}
   */
  async writeHandoffSummary({ cwd, accountId = null, resumeSessionId, prompt, timeoutMs = HANDOFF_SUMMARY_TIMEOUT_MS }) {
    if (!cwd || !resumeSessionId || !prompt) return null;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    let refused = false;
    try {
      const { output } = await this.runSinglePrompt({
        cwd,
        prompt,
        accountId,
        model: HANDOFF_SUMMARY_MODEL,
        maxTurns: 1,
        // Not runSinglePrompt's bypass: the request asks for text, nothing is
        // there to approve a tool, and a tool call would only spend the one
        // turn without a summary. Not plan mode either, whose prompt invites
        // an answer through ExitPlanMode rather than as text.
        permissionMode: 'default',
        resume: resumeSessionId,
        extraEnv: { DISABLE_PROMPT_CACHING: '1' },
        signal: abort.signal,
        onMessage: (message) => {
          if (message.type === 'result' && (message.is_error || (message.subtype && message.subtype !== 'success'))) refused = true;
          // A limit or an auth failure on that account comes back as an
          // assistant message whose text is the error, not a summary.
          if (message.type === 'assistant' && (message.error || isApiErrorMessage(message))) refused = true;
        },
      });
      const text = typeof output === 'string' ? output.trim() : '';
      return !refused && text && !this._isCliFailureText(text) ? text : null;
    } catch (err) {
      console.warn('[ChatService] writeHandoffSummary failed:', err.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run a one-shot Haiku prompt with no tools and no project context.
   * Used by the lightweight AI helpers (commit messages, PR descriptions,
   * session recaps) — same auth path as the tab-naming session, so it works
   * with the user's Claude Code subscription.
   * Never throws: returns null on timeout or failure so callers can fall back.
   *
   * @param {Object} opts
   * @param {string} opts.systemPrompt
   * @param {string} opts.prompt
   * @param {number} [opts.timeoutMs=20000]
   * @returns {Promise<string|null>} - Trimmed assistant text, or null
   */
  async runHaikuPrompt({ systemPrompt, prompt, timeoutMs = 20000, signal }) {
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), timeoutMs);
    const cancel = () => abortController.abort();
    signal?.addEventListener('abort', cancel, { once: true });

    // Remove CLAUDECODE env to avoid nested session detection
    const prevClaudeCode = process.env.CLAUDECODE;
    delete process.env.CLAUDECODE;

    const cwd = require('os').homedir();
    let sessionId = null;

    try {
      signal?.throwIfAborted();
      const sdk = await loadSDK();
      signal?.throwIfAborted();
      const runtime = resolveRuntime();

      const stream = sdk.query({
        prompt,
        options: {
          cwd,
          abortController,
          maxTurns: 1,
          allowedTools: [],
          ...backgroundHaikuOptions(),
          model: 'haiku',
          executable: runtime.executable,
          env: runtime.env,
          pathToClaudeCodeExecutable: getSdkCliPath(),
          systemPrompt,
        }
      });

      let text = '';
      for await (const message of stream) {
        if (message.type === 'system' && message.subtype === 'init' && message.session_id) {
          sessionId = message.session_id;
        }
        if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
          for (const block of message.message.content) {
            if (block.type === 'text') text += block.text;
          }
        }
      }

      // Null on a CLI failure so callers (commit message, PR description) drop
      // to their heuristic fallback instead of committing the error text.
      signal?.throwIfAborted();
      const out = text.trim();
      return out && !this._isCliFailureText(out) ? out : null;
    } catch (err) {
      signal?.throwIfAborted();
      console.warn('[ChatService] runHaikuPrompt failed:', err.message);
      return null;
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', cancel);
      if (prevClaudeCode) process.env.CLAUDECODE = prevClaudeCode;
      // One-shot helper: drop the session file so it never shows up in "Resume"
      if (sessionId) _deleteWorkflowSession(cwd, sessionId);
    }
  }

  /**
   * Cancel an in-progress background generation
   */
  cancelGeneration(genId) {
    const gen = this.backgroundGenerations.get(genId);
    if (gen) gen.abortController.abort();
  }

  /**
   * @param {string} sessionId
   * @param {{ hibernate?: boolean }} [opts] - `hibernate`: an idle tab going to
   *   sleep, which resumes the same conversation later. Reported as such, so
   *   lifecycle consumers can tell it from a conversation that ended.
   */
  closeSession(sessionId, { hibernate = false } = {}) {
    // Emit anything still sitting in the coalescing buffer before tearing the
    // session down — a buffered delta must never be dropped.
    this._flushDeltas(sessionId);
    this._deltaBuffers?.delete(sessionId);

    const session = this.sessions.get(sessionId);
    if (!session) return;

    if (session.isCloud) {
      this._closeCloudSession(sessionId, session);
      return;
    }

    if (session.queryStream && !session._streamEnded) {
      this._emitLifecycle('end', sessionId, { status: 'interrupted', ...(hibernate ? { hibernate: true } : {}) });
    }
    this.sessions.delete(sessionId);
    if (session.abortController) session.abortController.abort();
    if (session.queryStream?.close) session.queryStream.close();
    if (session.messageQueue) session.messageQueue.close();
    this._endBackgroundTasks(sessionId);
    // Reject pending permissions for this session (wrap in try/catch
    // to prevent unhandled rejections if the SDK transport is gone)
    this._rejectPendingPermissions(sessionId, 'Session closed');
    const alreadyNotified = session._streamEnded;
    remoteControlService.onSessionClosed(sessionId);
    // Notify remote clients (skip if _processStream already sent session:closed)
    if (!alreadyNotified) {
      this._emitEvent('session:closed', { sessionId });
    }
  }

  // ── Cloud session methods ──

  async _startCloudSession({ sessionId, prompt, cloudProjectName, model, effort }) {
    const { _getCloudConfig, _fetchCloud } = require('../ipc/cloud-shared');
    const WebSocket = require('ws');

    this._send('chat-initializing', { sessionId });

    const { url, key } = _getCloudConfig();

    // Create cloud session via REST
    const resp = await _fetchCloud(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectName: cloudProjectName,
        prompt,
        model: model || undefined,
        effort: effort || undefined,
      }),
    }, 30000);

    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Cloud session failed: ${resp.status} ${body.slice(0, 200)}`);
    }

    const { sessionId: cloudSessionId } = await resp.json();

    // Connect WebSocket for streaming
    const wsUrl = url.replace(/^http/, 'ws');
    const ws = new WebSocket(`${wsUrl}/api/sessions/${cloudSessionId}/stream?token=${key}`);

    const session = {
      isCloud: true,
      cloudSessionId,
      cloudProjectName,
      ws,
      alwaysAllow: true,
      cwd: null,
      _streamEnded: false,
    };
    this.sessions.set(sessionId, session);

    ws.on('open', () => {
      console.log(`[ChatService] Cloud WS connected for session ${sessionId}`);
    });

    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        this._handleCloudMessage(sessionId, data);
      } catch (e) {
        console.error('[ChatService] Cloud WS parse error:', e.message);
      }
    });

    ws.on('close', (code) => {
      if (!session._streamEnded) {
        session._streamEnded = true;
        if (code === 1000) {
          this._send('chat-done', { sessionId });
        } else {
          this._send('chat-error', { sessionId, error: `Cloud connection closed (code ${code})` });
        }
      }
    });

    ws.on('error', (err) => {
      console.error('[ChatService] Cloud WS error:', err.message);
      if (!session._streamEnded) {
        session._streamEnded = true;
        this._send('chat-error', { sessionId, error: `Cloud connection error: ${err.message}` });
      }
    });

    return sessionId;
  }

  _handleCloudMessage(sessionId, data) {
    const session = this.sessions.get(sessionId);
    switch (data.type) {
      case 'event':
        this._send('chat-message', { sessionId, message: data.event });
        break;
      case 'idle':
        this._send('chat-idle', { sessionId });
        break;
      case 'done':
        if (session) session._streamEnded = true;
        this._send('chat-done', { sessionId });
        break;
      case 'error':
        if (session) session._streamEnded = true;
        this._send('chat-error', { sessionId, error: data.error || 'Cloud session error' });
        break;
    }
  }

  async _sendCloudMessage(session, text) {
    const { _getCloudConfig, _fetchCloud } = require('../ipc/cloud-shared');
    const { url, key } = _getCloudConfig();
    const resp = await _fetchCloud(`${url}/api/sessions/${session.cloudSessionId}/send`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Failed to send cloud message: ${body.slice(0, 200)}`);
    }
  }

  async _interruptCloudSession(session) {
    try {
      const { _getCloudConfig, _fetchCloud } = require('../ipc/cloud-shared');
      const { url, key } = _getCloudConfig();
      await _fetchCloud(`${url}/api/sessions/${session.cloudSessionId}/interrupt`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      });
    } catch (err) {
      console.error('[ChatService] Cloud interrupt error:', err.message);
    }
  }

  _closeCloudSession(sessionId, session) {
    // Close WebSocket
    if (session.ws) {
      session.ws.removeAllListeners();
      session.ws.close(1000);
    }
    this.sessions.delete(sessionId);
    // Delete cloud session in background
    const { _getCloudConfig, _fetchCloud } = require('../ipc/cloud-shared');
    try {
      const { url, key } = _getCloudConfig();
      _fetchCloud(`${url}/api/sessions/${session.cloudSessionId}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${key}` },
      }).catch(err => console.warn('[ChatService] Cloud session cleanup error:', err.message));
    } catch (_) {}
  }

  getActiveSessions() {
    const result = [];
    for (const [sessionId, session] of this.sessions) {
      if (!session._streamEnded) {
        result.push({ sessionId, cwd: session.cwd || null });
      }
    }
    return result;
  }

  getSessionInfo(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return { sessionId, cwd: session.cwd || null };
  }

  closeAll() {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      this.closeSession(id);
    }
    // Close the warm Haiku sessions; a request still waiting gets null.
    this._naming?.close();
    this._enhance?.close();
    // Cancel all background generations
    for (const [, gen] of this.backgroundGenerations) {
      gen.abortController.abort();
    }
    this.backgroundGenerations.clear();
    // Remove global listeners to prevent memory leak
    if (this._unhandledRejectionHandler) {
      process.removeListener('unhandledRejection', this._unhandledRejectionHandler);
    }
    if (this._uncaughtExceptionHandler) {
      process.removeListener('uncaughtException', this._uncaughtExceptionHandler);
    }
  }

  /**
   * Analyze a chat session conversation and suggest CLAUDE.md updates.
   * @param {Array<{role: string, content: string}>} messages - Conversation messages
   * @param {string} projectPath - Absolute path to the project
   * @returns {Promise<{suggestions: Array, claudeMdExists: boolean}>}
   */
  async analyzeSessionForClaudeMd(messages, projectPath) {
    if (isRemotePath(projectPath)) return { suggestions: [], claudeMdExists: false };
    // Read existing CLAUDE.md (or empty string if not found)
    const claudeMdPath = require('path').join(projectPath, 'CLAUDE.md');
    let existingContent = '';
    try {
      existingContent = require('fs').readFileSync(claudeMdPath, 'utf8');
    } catch { /* file doesn't exist */ }

    const claudeMdExists = existingContent.trim().length > 0;

    // Truncate to last 50 messages to stay within token limits
    const truncated = messages.slice(-50);

    // Build conversation text (skip very long tool outputs)
    const conversationText = truncated.map(m => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const truncContent = content.length > 2000 ? content.slice(0, 2000) + '...' : content;
      return `${m.role.toUpperCase()}: ${truncContent}`;
    }).join('\n\n');

    if (!conversationText.trim()) return { suggestions: [], claudeMdExists };

    const prompt = `You are analyzing a conversation between a user and Claude Code (an AI coding assistant).
Your goal: identify useful discoveries about the PROJECT that would help future Claude sessions.

Existing CLAUDE.md content (may be empty):
<existing_claude_md>
${existingContent || '(empty — file does not exist yet)'}
</existing_claude_md>

Conversation:
<conversation>
${conversationText}
</conversation>

Instructions:
- Identify 0-5 useful discoveries about the project (architecture, conventions, commands, dependencies, patterns, important files, gotchas).
- ONLY include information NOT already covered in the existing CLAUDE.md.
- Focus on facts that would help Claude work faster in future sessions on this project.
- Be concise. Each content block should be 1-5 lines of markdown.
- Return ONLY a valid JSON array, no other text:

[
  {
    "title": "Short title (5-8 words)",
    "section": "## Section Heading",
    "content": "Markdown content to add"
  }
]

If there are no new useful discoveries, return exactly: []`;

    try {
      // Use the Anthropic API key from Claude CLI credentials
      const claudeDir = process.env.CLAUDE_CONFIG_DIR || require('path').join(require('os').homedir(), '.claude');
      const credPath = require('path').join(claudeDir, '.credentials.json');
      let apiKey = null;
      try {
        const creds = JSON.parse(require('fs').readFileSync(credPath, 'utf8'));
        const oauthCreds = creds.claudeAiOauth;
        if (oauthCreds?.accessToken) {
          // Check token expiry (with 60s buffer)
          if (!oauthCreds.expiresAt || oauthCreds.expiresAt > Date.now() + 60000) {
            apiKey = oauthCreds.accessToken;
          }
        } else {
          apiKey = creds.accessToken || null;
        }
      } catch { /* no credentials */ }

      if (!apiKey) {
        console.warn('[ChatService] No Anthropic credentials found for CLAUDE.md analysis');
        return { suggestions: [], claudeMdExists };
      }

      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(), 15000);
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 1024,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        console.warn(`[ChatService] CLAUDE.md analysis API error: ${response.status}`);
        return { suggestions: [], claudeMdExists };
      }

      const data = await response.json();
      const text = data.content?.[0]?.text || '[]';

      // Parse JSON safely
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (!jsonMatch) return { suggestions: [], claudeMdExists };

      const suggestions = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(suggestions)) return { suggestions: [], claudeMdExists };

      // Validate structure
      const valid = suggestions.filter(s =>
        s && typeof s.title === 'string' && typeof s.section === 'string' && typeof s.content === 'string'
      );

      return { suggestions: valid, claudeMdExists };
    } catch (err) {
      console.warn('[ChatService] CLAUDE.md analysis failed:', err.message);
      return { suggestions: [], claudeMdExists };
    }
  }

  /**
   * Apply selected CLAUDE.md sections to the project.
   * Creates CLAUDE.md if it doesn't exist, appends sections otherwise.
   * @param {string} projectPath
   * @param {Array<{section: string, content: string}>} sections
   */
  applyClaudeMdSections(projectPath, sections) {
    if (!sections || sections.length === 0) return { success: true };
    // A remote project's CLAUDE.md is on its host; joining its URI onto a
    // local path would write somewhere on this machine instead.
    if (isRemotePath(projectPath)) return { success: false, error: 'The CLAUDE.md of a remote project cannot be edited from here yet' };

    const fs = require('fs');
    const path = require('path');
    const claudeMdPath = path.join(projectPath, 'CLAUDE.md');

    try {
      let existing = '';
      try { existing = fs.readFileSync(claudeMdPath, 'utf8'); } catch { /* new file */ }

      const toAppend = sections.map(s => `\n${s.section}\n\n${s.content}`).join('\n');
      const newContent = existing
        ? existing.trimEnd() + '\n' + toAppend + '\n'
        : toAppend.trimStart() + '\n';

      const tempPath = claudeMdPath + '.tmp';
      fs.writeFileSync(tempPath, newContent, 'utf8');
      fs.renameSync(tempPath, claudeMdPath);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Analyze a chat session for workspace knowledge base enrichment.
   * Reads existing docs, asks Haiku to suggest new docs or updates.
   * @param {Array} messages - conversation history
   * @param {Object} workspace - { id, name, description }
   * @param {Array} existingDocs - [{ title, summary }]
   * @returns {{ suggestions: Array<{ title, content, isUpdate }> }}
   */
  async analyzeProjectForWorkspace({ projectPath, projectName, projectType, workspace, workspaceProjects = [], existingDocs = [] }) {
    if (!projectPath) return { error: 'No project path provided' };

    const fs = require('fs');
    const path = require('path');

    const readSnippet = (p, max) => {
      try {
        const raw = fs.readFileSync(p, 'utf8');
        return raw.length > max ? raw.slice(0, max) + '\n...[truncated]' : raw;
      } catch { return null; }
    };

    const pkgJson = readSnippet(path.join(projectPath, 'package.json'), 2000);
    const readme = readSnippet(path.join(projectPath, 'README.md'), 2500)
      || readSnippet(path.join(projectPath, 'readme.md'), 2500);
    const claudeMd = readSnippet(path.join(projectPath, 'CLAUDE.md'), 1500);

    let topLevel = [];
    try {
      topLevel = fs.readdirSync(projectPath, { withFileTypes: true })
        .filter(d => !d.name.startsWith('.') && d.name !== 'node_modules')
        .slice(0, 40)
        .map(d => `${d.isDirectory() ? 'D' : 'F'} ${d.name}`);
    } catch {}

    const projectsContext = workspaceProjects.length > 0
      ? workspaceProjects.map(p => `- id="${p.id}" name="${p.name}"${p.type ? ` type=${p.type}` : ''}`).join('\n')
      : '(none)';

    const docsContext = existingDocs.length > 0
      ? existingDocs.map(d => `- id="${d.id}" title="${d.title}" summary="${(d.summary || '').slice(0, 120)}"`).join('\n')
      : '(none)';

    const prompt = `You are analyzing a project that was just added to the workspace "${workspace.name}"${workspace.description ? ` (${workspace.description})` : ''}.

PROJECT METADATA
- name: ${projectName || 'unknown'}
- type: ${projectType || 'unknown'}
- path: ${projectPath}

TOP-LEVEL STRUCTURE
${topLevel.length > 0 ? topLevel.join('\n') : '(unavailable)'}

${pkgJson ? `package.json:\n<file>\n${pkgJson}\n</file>\n\n` : ''}${readme ? `README.md:\n<file>\n${readme}\n</file>\n\n` : ''}${claudeMd ? `CLAUDE.md:\n<file>\n${claudeMd}\n</file>\n\n` : ''}OTHER PROJECTS IN WORKSPACE
${projectsContext}

EXISTING WORKSPACE DOCS
${docsContext}

INSTRUCTIONS
- Produce a concise documentation entry for this project (markdown, 8-25 lines).
- Cover: stack, role/purpose, key integrations, notable conventions.
- Suggest 0-3 concept links to OTHER projects in this workspace if you detect a clear relationship (shared deps, API consumption, type reuse). Use only IDs from the OTHER PROJECTS list above. Skip if no clear link.
- Reasonable labels: "depends-on", "consumes-api", "shares-types", "extends", "deploys-with".

Return ONLY valid JSON in this exact shape:
{
  "title": "Project Name - Overview",
  "content": "## Stack\\n...\\n## Role\\n...",
  "tags": ["tag1", "tag2"],
  "links": [
    { "targetProjectId": "proj-xxx", "label": "depends-on", "description": "short reason" }
  ]
}

If the project is too unclear to document, return: { "title": "", "content": "", "tags": [], "links": [] }`;

    try {
      const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude');
      const credPath = path.join(claudeDir, '.credentials.json');
      let apiKey = null;
      try {
        const creds = JSON.parse(fs.readFileSync(credPath, 'utf8'));
        const oauthCreds = creds.claudeAiOauth;
        if (oauthCreds?.accessToken) {
          if (!oauthCreds.expiresAt || oauthCreds.expiresAt > Date.now() + 60000) {
            apiKey = oauthCreds.accessToken;
          }
        } else {
          apiKey = creds.accessToken || null;
        }
      } catch {}

      if (!apiKey) {
        return { error: 'No Claude credentials available' };
      }

      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(), 30000);
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 1500,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        return { error: `API error: ${response.status}` };
      }

      const data = await response.json();
      const text = data.content?.[0]?.text || '';

      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return { error: 'No JSON in response' };

      let result;
      try {
        result = JSON.parse(jsonMatch[0]);
      } catch {
        return { error: 'Invalid JSON in response' };
      }

      if (!result || typeof result.content !== 'string' || !result.content.trim()) {
        return { error: 'Empty content' };
      }

      const validProjectIds = new Set(workspaceProjects.map(p => p.id));
      const links = Array.isArray(result.links)
        ? result.links
            .filter(l => l && validProjectIds.has(l.targetProjectId) && typeof l.label === 'string')
            .slice(0, 3)
        : [];

      return {
        suggestion: {
          title: (result.title || `${projectName} - Overview`).slice(0, 100),
          content: result.content.trim(),
          tags: Array.isArray(result.tags) ? result.tags.filter(t => typeof t === 'string').slice(0, 6) : [],
          links: links.map(l => ({
            targetProjectId: l.targetProjectId,
            label: l.label.slice(0, 32),
            description: typeof l.description === 'string' ? l.description.slice(0, 200) : ''
          }))
        }
      };
    } catch (err) {
      console.warn('[ChatService] Project analysis failed:', err.message);
      return { error: err.message };
    }
  }

  async analyzeSessionForWorkspace(messages, workspace, existingDocs) {
    const truncated = messages.slice(-50);
    const conversationText = truncated.map(m => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const truncContent = content.length > 2000 ? content.slice(0, 2000) + '...' : content;
      return `${m.role.toUpperCase()}: ${truncContent}`;
    }).join('\n\n');

    if (!conversationText.trim()) return { suggestions: [] };

    const docsContext = existingDocs.length > 0
      ? existingDocs.map(d => `- "${d.title}": ${d.summary || '(no summary)'}`).join('\n')
      : '(no docs yet)';

    const prompt = `You are analyzing a conversation between a user and Claude Code (an AI coding assistant).
This conversation happened in the context of workspace "${workspace.name}" (${workspace.description || 'no description'}).

Existing knowledge base docs:
${docsContext}

Conversation:
<conversation>
${conversationText}
</conversation>

Instructions:
- Identify 0-3 pieces of knowledge that should be saved to the workspace knowledge base.
- Focus on: architecture decisions, API contracts, deployment procedures, conventions, important discoveries.
- If a doc already exists on the topic, suggest an UPDATE with the new information appended.
- If it's a new topic, suggest a NEW doc.
- Be concise. Each content should be useful markdown (3-15 lines).
- Return ONLY a valid JSON array:

[
  {
    "title": "Doc title",
    "content": "Markdown content",
    "isUpdate": false
  }
]

If there are no useful discoveries, return exactly: []`;

    try {
      const claudeDir = process.env.CLAUDE_CONFIG_DIR || require('path').join(require('os').homedir(), '.claude');
      const credPath = require('path').join(claudeDir, '.credentials.json');
      let apiKey = null;
      try {
        const creds = JSON.parse(require('fs').readFileSync(credPath, 'utf8'));
        const oauthCreds = creds.claudeAiOauth;
        if (oauthCreds?.accessToken) {
          if (!oauthCreds.expiresAt || oauthCreds.expiresAt > Date.now() + 60000) {
            apiKey = oauthCreds.accessToken;
          }
        } else {
          apiKey = creds.accessToken || null;
        }
      } catch { /* no credentials */ }

      if (!apiKey) {
        console.warn('[ChatService] No credentials for workspace enrichment');
        return { suggestions: [] };
      }

      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(), 15000);
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 1024,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        console.warn(`[ChatService] Workspace enrichment API error: ${response.status}`);
        return { suggestions: [] };
      }

      const data = await response.json();
      const text = data.content?.[0]?.text || '[]';

      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (!jsonMatch) return { suggestions: [] };

      const suggestions = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(suggestions)) return { suggestions: [] };

      const valid = suggestions.filter(s =>
        s && typeof s.title === 'string' && typeof s.content === 'string'
      );

      return { suggestions: valid };
    } catch (err) {
      console.warn('[ChatService] Workspace enrichment failed:', err.message);
      return { suggestions: [] };
    }
  }

  destroy() {
    if (this._unhandledRejectionHandler) {
      process.removeListener('unhandledRejection', this._unhandledRejectionHandler);
      this._unhandledRejectionHandler = null;
    }
    if (this._uncaughtExceptionHandler) {
      process.removeListener('uncaughtException', this._uncaughtExceptionHandler);
      this._uncaughtExceptionHandler = null;
    }
  }
}

/**
 * Delete the .jsonl session file created by a workflow agent step.
 * Claude stores sessions at ~/.claude/projects/{encoded_cwd}/{session_id}.jsonl
 * We capture the session_id from the SDK's system:init message and clean up
 * after the step completes so workflow runs don't pollute "Resume conversation".
 */
/**
 * Where the CLI keeps a session: its transcript, and the directory beside it
 * holding the subagent transcripts and spilled tool results.
 *
 * Encoded with the CLI's own rule (every non-alphanumeric character becomes a
 * dash). The hand-rolled version this replaced only mapped `:`, `\` and `/`,
 * so a project path with a dot or a space never matched and the session was
 * never deleted.
 *
 * @param {string} cwd
 * @param {string} sessionId
 * @returns {{ file: string, dir: string }}
 */
function _workflowSessionPaths(cwd, sessionId) {
  const { encodeProjectPath } = require('../../shared/session-dirs');
  const base = path.join(require('os').homedir(), '.claude', 'projects', encodeProjectPath(cwd));
  return { file: path.join(base, `${sessionId}.jsonl`), dir: path.join(base, sessionId) };
}

/** The `.jsonl` files directly inside `dir`, or none when it does not exist. */
function _listJsonl(dir) {
  try {
    return fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => path.join(dir, name));
  } catch {
    return [];
  }
}

function _deleteWorkflowSession(cwd, sessionId) {
  try {
    const { file, dir } = _workflowSessionPaths(cwd, sessionId);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      console.log(`[ChatService] Deleted workflow session file: ${sessionId}.jsonl`);
    }
    // Subagent transcripts and tool results of a session nobody can resume:
    // left behind, the cost scan would count the subagents a second time.
    // A recursive delete: only ever on a plain session id, never on something
    // that could name a parent directory.
    if (/^[A-Za-z0-9-]+$/.test(String(sessionId)) && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn(`[ChatService] Could not delete workflow session file: ${e.message}`);
  }
}

const chatService = new ChatService();

// ChatService owns SDK loading, CLI path resolution and runtime detection, so
// it supplies the spawn rather than the catalog service duplicating any of it.
ModelCatalogService.setFetcher(() => chatService.fetchModelCatalog());
// The same binary also decides which catalog is current: its model list is
// compiled in, so a cache written by another version describes another CLI.
ModelCatalogService.setCliVersion(getSdkCliVersion());

module.exports = chatService;
module.exports.normalizeBackgroundTasks = normalizeBackgroundTasks;
