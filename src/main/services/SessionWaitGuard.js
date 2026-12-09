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
 * A failure here never holds a session up: the hook then lets it through.
 */

const { isWaitTool, futureDatesIn } = require('../../shared/session-wait');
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

    async function pre(input) {
      try {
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
        if (waitsOnUser(text)) return {};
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
      PreToolUse: [{ matcher: 'mcp__.*', hooks: [pre] }],
      Stop: [{ hooks: [stop] }],
    };
  }

  return { hooksFor };
}

module.exports = { createSessionWaitGuard, DATE_ERRORS, blockReason };
