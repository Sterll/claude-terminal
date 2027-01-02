'use strict';

/**
 * How a chat session puts itself on hold until a date (shared/session-wait.js).
 *
 * The Claude Terminal MCP server's `session_wait_until` tool cannot tell
 * which session called it: every session of the app shares it. An SDK hook on
 * each tab's session can. On that tool the hook records the wait for the
 * calling conversation (services/SessionWaitService.js) and lets the call
 * through marked `recorded`, with the date as stored, so the tool can say
 * when the conversation comes back. A date that is not one, or is already
 * past, is refused with what to send instead, and nothing is recorded.
 *
 * Its Stop hook catches the turn that ends on a date in prose instead ("the
 * next step starts on 16/12, I can set a reminder"): sent back once to set the
 * wait, or to end the turn again if the date was not one it waits for. Only a
 * date still ahead counts, and not while the conversation already waits, nor
 * when UserWaitGuard sends the turn back anyway (a question): one turn, one
 * reason to go back.
 *
 * The CLI's own cron tools (CronCreate, CronList, CronDelete) are answered here
 * too, for the same conversation (shared/session-cron.js): the CLI would keep
 * the job in the memory of a process the app restarts at will, so the call is
 * declined and the job kept by SessionWaitService instead. Declining is the
 * only way a hook can answer for a built-in tool; the reason it gives is the
 * tool's result, worded as the CLI words its own, plus a line saying the
 * declined status is expected so the session does not try again. CronDelete
 * is the exception: the CLI checks its id against its own (empty) list before
 * any hook runs, so cancelling goes through the app's `cron_delete` MCP tool,
 * let through marked `cancelled` like a recorded wait.
 *
 * A failure here never holds a session up: the hook then lets it through.
 */

const { isWaitTool, futureDatesIn } = require('../../shared/session-wait');
const { cronToolOf, isCronDeleteTool, RECURRING_TTL_MS, cronsOf } = require('../../shared/session-cron');
const { HANDLED_BY_APP } = require('../../shared/tool-outcome');
const { waitsOnUser, tailOf } = require('./UserWaitGuard');

// What the session is told about the tool is in UserWaitGuard's PROMPT, with
// the other ways a session says it waits.

const DATE_ERRORS = {
  invalid: 'That is not a date the app can read. Send `until` as "YYYY-MM-DD" (resumes at 09:00 local time) or "YYYY-MM-DDTHH:MM" (local time).',
  past: 'That date is already past. Send the date the work can go on, in the future.',
  tooFar: 'That date is more than a year away. Send a nearer date, or tell the user instead.',
  tooMany: 'Too many conversations already wait on a date. Tell the user in your reply instead.',
  invalidSession: 'This conversation has no id yet, so nothing can be recorded. Tell the user the date in your reply instead.',
};

/** @param {Date} date */
const dayOf = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

function blockReason(date) {
  return [
    `Your reply puts the next step on a date (${dayOf(date)}). Claude Terminal cannot see a date in prose: the session looks finished and nothing brings it back then. Fix it now, without repeating your message:`,
    '- if the work waits until that date: call the session_wait_until tool with the date, why, and what to do then, then end your turn;',
    '- if it does not (the date was a fact, not your next step): end your turn again without writing anything.',
  ].join('\n');
}

const CRON_ERRORS = {
  invalidCron: 'Invalid cron expression. Send a standard 5-field expression in local time: "M H DoM Mon DoW" (for example "30 14 28 2 *").',
  never: 'That cron expression never fires within the next year. Check the day and month fields.',
  tooManyHere: 'This conversation already has too many scheduled jobs. Cancel one with CronDelete first.',
  tooMany: 'Too many jobs are scheduled across Claude Terminal. Cancel one with CronDelete first.',
  invalid: 'The job could not be scheduled: it needs a cron expression and a prompt.',
};

/** Said with every answer: a declined call that did its work is not a failure. */
const HANDLED = `${HANDLED_BY_APP}, so this call shows as declined: that is expected, the operation above is done. Do not call the tool again for it.`;
/** How a job is cancelled: CronDelete cannot see the jobs the app keeps. */
const HOW_TO_CANCEL = 'To cancel a job, call the cron_delete tool with its id: CronDelete cannot see the jobs Claude Terminal keeps.';

const pad = (n) => String(n).padStart(2, '0');
/** "2026-12-16 09:00 (local time)": the form a session repeats to the user. */
function localTime(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (local time)`;
}

function createdReason(job) {
  const kind = job.recurring ? 'recurring job' : 'one-shot task';
  const tail = job.recurring
    ? `It fires while this conversation's tab is open, and auto-expires after ${Math.round(RECURRING_TTL_MS / 86400000)} days.`
    : 'It reopens this conversation if its tab was closed, fires once, then auto-deletes.';
  return [
    `Scheduled ${kind} ${job.id} (cron "${job.cron}"). Next run: ${localTime(job.nextAt)}.`,
    `Kept by Claude Terminal, not by this CLI process: saved to disk, it survives app restarts and this conversation being resumed, and its prompt is sent into this conversation when it fires, once the conversation is idle. The user sees it on the tab and above the message box. ${tail}`,
    HOW_TO_CANCEL,
    HANDLED,
  ].join('\n');
}

function listReason(jobs) {
  if (!jobs.length) return `No scheduled jobs.\n${HANDLED}`;
  const rows = jobs.map((j) => {
    const prompt = j.prompt.length > 120 ? `${j.prompt.slice(0, 119)}…` : j.prompt;
    const when = j.dueAt ? 'due now, sent once the conversation is idle' : `next run ${localTime(j.nextAt)}`;
    return `- ${j.id}, "${j.cron}" (${j.recurring ? 'recurring' : 'one-shot'}), ${when}: ${prompt}`;
  });
  return [`Scheduled jobs of this conversation (${jobs.length}):`, ...rows, HOW_TO_CANCEL, HANDLED].join('\n');
}

const allow = (updatedInput) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } });
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/**
 * @param {object} deps
 * @param {{ set: Function, get: Function }} deps.waits SessionWaitService
 * @param {() => number} [deps.now]
 * @param {(...args: any[]) => void} [deps.log]
 */
function createSessionWaitGuard({ waits, now = () => Date.now(), log = (...a) => console.warn(...a) }) {
  /**
   * The SDK hooks of one tab's session.
   * @param {() => { tabId: string, cwd?: string, projectId?: string|null, cliSessionId?: string|null }} getCtx
   *   read at each call: the CLI session id is only known after the first message
   */
  function hooksFor(getCtx) {
    // The dates this conversation was already sent back for. A deadline the
    // work keeps mentioning ("due 20/12") is offered once, not at every turn
    // that names it, each of which would cost the session a round trip.
    const offered = new Set();

    /** CronCreate, CronList, CronDelete: answered for this conversation, kept by the app. */
    async function cron(input) {
      try {
        const op = cronToolOf(input?.tool_name);
        if (!op) return {};
        const ctx = getCtx() || {};
        // No conversation yet to attach the job to: the CLI keeps it, as before.
        if (!ctx.cliSessionId) return {};
        const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
        if (op === 'create') {
          const res = await waits.addCron({
            cliSessionId: ctx.cliSessionId,
            cron: typeof toolInput.cron === 'string' ? toolInput.cron : '',
            prompt: typeof toolInput.prompt === 'string' ? toolInput.prompt : '',
            recurring: toolInput.recurring !== false,
            projectId: ctx.projectId || null,
            cwd: ctx.cwd || null,
          });
          return deny(res?.success ? createdReason(res.job) : (CRON_ERRORS[res?.error] || CRON_ERRORS.invalid));
        }
        if (op === 'list') {
          return deny(listReason(cronsOf(await waits.listCrons(), ctx.cliSessionId)));
        }
        const id = typeof toolInput.id === 'string' ? toolInput.id.trim() : '';
        const res = await waits.deleteCron(id, { cliSessionId: ctx.cliSessionId });
        return deny(res?.success ? `Cancelled job ${id}.\n${HANDLED}` : `No scheduled job with id '${id}' in this conversation.`);
      } catch (e) {
        log('[SessionWaitGuard] Cron tool failed, letting the CLI handle it:', e?.message || e);
        return {};
      }
    }

    /** The app's `cron_delete` MCP tool: cancels one of this conversation's jobs. */
    async function cronDelete(input) {
      const ctx = getCtx() || {};
      const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
      const id = typeof toolInput.id === 'string' ? toolInput.id.trim() : '';
      if (!ctx.cliSessionId) return deny('This conversation has no id yet, so it has no scheduled jobs to cancel.');
      const res = await waits.deleteCron(id, { cliSessionId: ctx.cliSessionId });
      if (!res?.success) return deny(`No scheduled job with id '${id}' in this conversation. CronList shows its jobs.`);
      return allow({ ...toolInput, id, cancelled: true });
    }

    async function pre(input) {
      try {
        if (isCronDeleteTool(input?.tool_name)) return await cronDelete(input);
        if (!isWaitTool(input?.tool_name)) return {};
        const ctx = getCtx() || {};
        const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
        if (!ctx.cliSessionId) return deny(DATE_ERRORS.invalidSession);
        const res = await waits.set({
          cliSessionId: ctx.cliSessionId,
          until: typeof toolInput.until === 'string' ? toolInput.until : '',
          reason: toolInput.reason,
          prompt: toolInput.prompt,
          projectId: ctx.projectId || null,
          cwd: ctx.cwd || null,
          setBy: 'session',
        });
        if (!res?.success) return deny(DATE_ERRORS[res?.error] || DATE_ERRORS.invalid);
        return allow({ ...toolInput, recorded: true, at: res.wait.at, auto: res.wait.auto === true });
      } catch (e) {
        log('[SessionWaitGuard] PreToolUse failed, letting the call through:', e?.message || e);
        return {};
      }
    }

    async function stop(input) {
      try {
        if (input?.stop_hook_active) return {};
        const text = input?.last_assistant_message;
        // UserWaitGuard sends this turn back already, for its own reason.
        if (waitsOnUser(text) || getCtx()?.sentBack) return {};
        const dates = futureDatesIn(tailOf(text), now()).filter((d) => !offered.has(d.getTime()));
        if (!dates.length) return {};
        const ctx = getCtx() || {};
        if (ctx.cliSessionId) {
          const current = await waits.get(ctx.cliSessionId);
          if (current && !current.dueAt) return {};
        }
        for (const d of dates) offered.add(d.getTime());
        return { decision: 'block', reason: blockReason(dates[0]) };
      } catch (e) {
        log('[SessionWaitGuard] Stop failed, letting the turn end:', e?.message || e);
        return {};
      }
    }

    return {
      PreToolUse: [
        { matcher: 'mcp__.*', hooks: [pre] },
        { matcher: 'CronCreate|CronList|CronDelete', hooks: [cron] },
      ],
      Stop: [{ hooks: [stop] }],
    };
  }

  return { hooksFor };
}

module.exports = { createSessionWaitGuard, DATE_ERRORS, CRON_ERRORS, blockReason };
