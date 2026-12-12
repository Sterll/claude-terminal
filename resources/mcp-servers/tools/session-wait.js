'use strict';

/**
 * Session Wait Tools Module for Claude Terminal MCP
 *
 * `session_wait_until`: a session whose next step cannot happen before a
 * given date (a measurement window, a deploy, a review planned for that day)
 * puts its conversation on hold until then. Its tab and its chat show it
 * waiting, and on the date Claude Terminal brings the conversation back:
 * with a card the user resumes it from, or, if the user chose so for this
 * wait, by sending the prompt left here into it.
 *
 * The wait is not recorded here: this server cannot tell which session called
 * it, every session of the app shares it. The app's own hook on the calling
 * session can (src/main/services/SessionWaitGuard.js). It records the wait
 * and lets the call through marked `recorded`, with the date as stored. A
 * call that arrives unmarked came from outside a Claude Terminal chat tab (a
 * terminal tab, an automation), where nothing can bring it back.
 *
 * `cron_delete`: cancels a job a chat session scheduled with CronCreate
 * (src/shared/session-cron.js). Claude Terminal keeps those jobs, not the CLI,
 * and the CLI checks a CronDelete id against its own list before any hook can
 * answer, so its CronDelete only ever says "no such job". The same hook
 * cancels the job and lets this call through marked `cancelled`.
 */

const tools = [
  {
    name: 'session_wait_until',
    description: 'Put this conversation on hold until a date, when its next step cannot happen before then: a measurement window to close, a deploy, a review planned for that day. Claude Terminal shows the session as waiting on its tab and above its composer, and on that date brings the conversation back (the user resumes it from a card, or the app sends your prompt into it if the user chose so). Use it instead of offering a reminder or an automation in prose, then end your turn. Calling it again moves the date.',
    inputSchema: {
      type: 'object',
      properties: {
        until: { type: 'string', description: 'When the work can go on: "YYYY-MM-DD" (resumes at 09:00 local time) or "YYYY-MM-DDTHH:MM" (local time). Must be in the future' },
        reason: { type: 'string', description: 'One line: what the conversation waits for, as the user will read it on the tab, e.g. "Measurement window closes (09/12 to 16/12)"' },
        prompt: { type: 'string', description: 'What to do when the date comes, written as the message that will be sent to you then: what to check, where, and what comes next' },
      },
      required: ['until', 'reason', 'prompt'],
    },
  },
  {
    name: 'cron_delete',
    description: 'Cancel a job this conversation scheduled with CronCreate. In a Claude Terminal chat tab the app keeps those jobs, not the CLI, so CronDelete cannot see them: use this tool instead, with the id CronCreate or CronList gave.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The job id, 8 hex digits, as CronCreate or CronList gave it' },
      },
      required: ['id'],
    },
  },
];

/** "2026-12-16 09:00" in local time, the way `until` was given; the raw value when it is not a date. */
function localTime(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function handle(name, args) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  if (name === 'cron_delete') {
    if (args?.cancelled !== true) {
      return fail('Nothing was cancelled: this tool only reaches jobs scheduled with CronCreate in a Claude Terminal chat tab. Elsewhere, use CronDelete.');
    }
    return ok(`Cancelled job ${args.id}.`);
  }
  if (name !== 'session_wait_until') return fail(`Unknown session wait tool: ${name}`);
  if (!args || typeof args.until !== 'string' || !args.until.trim()) return fail('Missing required parameter: until');
  if (args.recorded !== true) {
    return fail('Nothing was recorded: this session is not running in a Claude Terminal chat tab, so nothing can bring it back on that date. Tell the user the date and what happens then in your reply.');
  }
  const at = typeof args.at === 'string' ? `${localTime(args.at)} (local time)` : args.until;
  const how = args.auto === true
    ? 'On that date the app sends your prompt into this conversation.'
    : 'On that date the user is shown a card and resumes this conversation from it, with your prompt.';
  return ok(`Recorded: this conversation waits until ${at}. ${how}\nEnd your turn now, without offering a reminder.`);
}

async function cleanup() {}

module.exports = { tools, handle, cleanup };
