'use strict';

/**
 * A chat session's scheduled jobs: "send this prompt into the conversation at
 * <cron>", once or on a schedule.
 *
 * The CLI has its own (CronCreate, CronList, CronDelete), but it keeps them in
 * the memory of the process running the conversation: an app restart, a
 * resume, a model or account switch, anything that starts a new process,
 * drops every job it held, silently. Measured over this machine's chat tabs,
 * 18 of 24 one-shot jobs never fired, and nearly all of them were meant to run
 * while the user was away. So a tab's session asks the CLI's tools, and the app
 * answers them instead (services/SessionWaitGuard.js): the job is kept by
 * services/SessionWaitService.js beside the conversation's dated wait, shown on
 * the tab and above the composer, and its prompt is sent into the conversation
 * when it fires (services/SessionWaits.js, renderer side).
 *
 * A wait and a job differ in who acts when the time comes: a wait brings the
 * conversation back to the user, a job sends its prompt by itself.
 *
 * Shared by main (stores and answers them) and the renderer (the tab, the
 * banner, the delivery).
 */

const { isValidCron, nextRunAt } = require('./cron');

const CRON_TOOLS = { CronCreate: 'create', CronList: 'list', CronDelete: 'delete' };

/**
 * The CLI checks a CronDelete id against the jobs it holds itself before any
 * hook runs, and it holds none of these: its CronDelete can only answer "no
 * such job". So the app's MCP server has its own, `cron_delete`, answered by
 * the same hook (resources/mcp-servers/tools/session-wait.js).
 *
 * Matched on the app's own server name only. `cron_delete` is a generic name:
 * a scheduler MCP server the user installed can have one too, and matching any
 * server would deny every call to it with "No scheduled job" before it ever
 * reached that server. `session_wait_until` can afford the wildcard, its name
 * is ours alone.
 */
const CRON_DELETE_TOOL_NAME = /^mcp__claude-terminal__cron_delete$/;

/** Whether a tool name is the app's own `cron_delete` tool. */
function isCronDeleteTool(toolName) {
  return typeof toolName === 'string' && CRON_DELETE_TOOL_NAME.test(toolName);
}

/** Which of the CLI's cron tools a tool name is, or null. */
function cronToolOf(toolName) {
  return Object.prototype.hasOwnProperty.call(CRON_TOOLS, toolName) ? CRON_TOOLS[toolName] : null;
}

/** As the CLI's own jobs: a forgotten loop does not run for ever. */
const RECURRING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Per conversation: a session that creates more is looping, not planning. */
const MAX_PER_SESSION = 20;
const MAX_JOBS = 500;
const MAX_PROMPT = 4000;

const ID_RE = /^[a-f0-9]{8}$/;

/** A fresh job id, the CLI's shape (8 hex digits). */
function newCronId(random = Math.random) {
  let id = '';
  for (let i = 0; i < 8; i++) id += Math.floor(random() * 16).toString(16);
  return id;
}

const clip = (s, n) => {
  const text = typeof s === 'string' ? s.trim() : '';
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};
const isoOrNull = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/**
 * A job as stored, from whatever was given. Never trusts its input.
 * @returns {Object|null} null without an id, a conversation, a valid cron,
 *   a prompt or a next run
 */
function cleanCron(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
  const cliSessionId = typeof raw.cliSessionId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(raw.cliSessionId) ? raw.cliSessionId : null;
  const cron = typeof raw.cron === 'string' ? raw.cron.trim().replace(/\s+/g, ' ') : '';
  const prompt = clip(raw.prompt, MAX_PROMPT);
  const nextAt = isoOrNull(raw.nextAt);
  if (!id || !cliSessionId || !isValidCron(cron) || !prompt || !nextAt) return null;
  const recurring = raw.recurring !== false;
  return {
    id,
    cliSessionId,
    cron,
    prompt,
    recurring,
    nextAt,
    dueAt: isoOrNull(raw.dueAt),
    createdAt: isoOrNull(raw.createdAt),
    expiresAt: recurring ? isoOrNull(raw.expiresAt) : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    title: clip(raw.title, 200),
  };
}

/**
 * When a cron expression fires next, strictly after `from`.
 * @returns {{ ok: true, at: string } | { ok: false, error: 'invalidCron'|'never' }}
 */
function nextFire(cron, from = Date.now()) {
  if (!isValidCron(cron)) return { ok: false, error: 'invalidCron' };
  const next = nextRunAt(cron, new Date(from));
  return next ? { ok: true, at: next.toISOString() } : { ok: false, error: 'never' };
}

/** Whether a job's time has come. */
function isCronDue(job, now = Date.now()) {
  return !!job && (!!job.dueAt || Date.parse(job.nextAt) <= now);
}

/** A conversation's jobs, soonest first. */
function cronsOf(jobs, cliSessionId) {
  return (jobs || []).filter((j) => j?.cliSessionId === cliSessionId)
    .sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt));
}

module.exports = {
  CRON_TOOLS,
  cronToolOf,
  isCronDeleteTool,
  RECURRING_TTL_MS,
  MAX_PER_SESSION,
  MAX_JOBS,
  newCronId,
  cleanCron,
  nextFire,
  isCronDue,
  cronsOf,
};
