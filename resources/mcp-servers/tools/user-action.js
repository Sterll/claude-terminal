'use strict';

/**
 * User Action Tools Module for Claude Terminal MCP
 *
 * `request_user_action`: a session waits for the user to do something only
 * they can do (create an API key, run a command on their own machine, sign
 * in somewhere), the way AskUserQuestion waits for an answer.
 *
 * The wait is not here. In a Claude Terminal chat tab the app's own hook
 * (src/main/services/UserWaitGuard.js) sends every call through the
 * permission prompt, which the chat draws as an action card: the session
 * waits there until the user marks it done (the call goes through, with
 * their note) or says they cannot (the call is refused with their reason,
 * and never reaches this file). That hook marks the input `shown`. A call
 * that arrives unmarked was never shown to anyone, in a terminal tab or
 * outside the app, and the tool says so.
 */

const MAX_NOTE = 2000;

const tools = [
  {
    name: 'request_user_action',
    description: 'Wait for the user to do something only they can do: create an API key or an account, run a command on their own machine, sign in somewhere, change a setting in a web console. Claude Terminal shows the session as waiting on the user, with your steps on a card, until they mark it done (with an optional note) or say they cannot. Use it instead of ending your turn with instructions in prose. For a question or a decision, use AskUserQuestion instead. Never ask the user to paste a secret: tell them where to store it (an .env file, a config file) and read it from there.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One line: what the user has to do, e.g. "Create a Stripe test API key"' },
        instructions: { type: 'string', description: 'The steps, in Markdown: where to go, what to click, the exact commands in code blocks, where to put the result, and what you will do once it is done' },
      },
      required: ['title', 'instructions'],
    },
  },
];

async function handle(name, args) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  if (name !== 'request_user_action') return fail(`Unknown user action tool: ${name}`);
  if (!args || typeof args.title !== 'string' || !args.title.trim()) return fail('Missing required parameter: title');
  if (args.shown !== true) {
    return fail('Nobody was shown this: the session is not running in a Claude Terminal chat tab, so it cannot wait on the user here. Write what the user has to do in your reply, step by step, and end your turn.');
  }
  const note = typeof args.note === 'string' ? args.note.trim().slice(0, MAX_NOTE) : '';
  return ok(`The user marked it done.${note ? `\nTheir note: ${note}` : ''}\nCheck the result where you can before relying on it, then carry on.`);
}

async function cleanup() {}

module.exports = { tools, handle, cleanup };
