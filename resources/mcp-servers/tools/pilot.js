'use strict';

/**
 * Pilot Tools Module for Claude Terminal MCP
 *
 * `pilot_report`: a session of a topic reports to the topic's pilot session,
 * the one that plans the topic and hands its work to the other sessions. A
 * session another session of the topic opened and briefed tells that one
 * instead when its work lands or waits on it (`done`, `ready`).
 *
 *   - `done`: its own work landed (pull request merged, deployed), or, for
 *     work without one (a review, a check), its result is written and
 *     nothing is left for it to do. The pilot is told at once and takes the
 *     next step. A session its pilot gave work to is sent back once to
 *     report when it ends its turn without a word
 *     (src/main/services/UserWaitGuard.js), so a review that only wrote a
 *     file still tells its pilot it is over.
 *   - `ready`: its part is ready but has not landed, and waits on the pilot
 *     (a pull request open and green that the brief leaves for the pilot to
 *     review or merge). The pilot is told at once too, and the session ends
 *     its turn rather than on a summary nobody reads.
 *   - `question`: a decision for the user that changes the topic's plan or
 *     another session's work. The pilot puts it to the user and relays the
 *     answer, so the user answers it once, in the pilot, and the session does
 *     not ask it as well. A question about the session's own work is not
 *     one: it is asked in the session, where its context is, and costs the
 *     pilot no turn (each report is one).
 *   - otherwise, work it found outside its own (a bug, a follow-up), instead
 *     of doing it there or filing a ticket for it: the user decides, at the
 *     pilot, whether it becomes a ticket and a session of its own. A ticket
 *     the session files itself is refused by the same hook and sent up as
 *     this kind of report, unless the user just approved it in the session.
 *
 * This server cannot tell which session called it: every session of the app
 * shares it. The app's own hook on the calling session can
 * (src/main/services/PilotGuard.js). It hands the report to the pilot, and
 * lets the call through marked `delivered`, with the pilot's name. A call
 * that arrives unmarked came from a session that has no pilot to report to
 * (no topic, or a topic without one, or a terminal tab, which has no hook),
 * so nothing was delivered and the tool says so.
 *
 * A pilot is opt-in: the user makes one, and most topics have none. So the
 * unmarked answer is an ordinary case, not a fault, and it sends the session
 * back to the user in its own tab. Nothing else happens on it: no card, no
 * message to any tab, so no turn starts anywhere.
 */

const tools = [
  {
    name: 'pilot_report',
    description: 'For a session in a topic that has a pilot session (the session that plans the topic). When another session of the topic opened you and gave you your brief, your done and ready reports go to that session instead, and your questions and found work still go to the topic\'s pilot: the reply names who was told. Four uses. (1) With done: true, tell the pilot that your work landed, once your pull request is merged (and deployed, if it ships), or, for work without a pull request (a review, a check, an investigation), once its result is written and nothing is left for you to do, in a few lines: what landed in title, the pull request links in prs, one line of proof in proof, and in details only what the topic\'s plan needs (what it unblocks, what differs from the plan, a follow-up). Leave out the checks, review rounds and logs: they stay in this session, where the pilot can read them. The pilot is told at once and starts what comes next. (2) With ready: true, tell the pilot your part is ready and waits on it, when it has not landed yet: your pull request is open and its checks are green, and your brief leaves the review, the merge or the next step to the pilot, or you wait on a reviewer. Same few lines as done (what is ready in title, the links in prs, one line of proof such as the green head in proof), then end your turn: the pilot asks the user for what comes next (a review, an approval) and answers with a message, so do not ask the user for it yourself. Do not end your turn on a summary instead: the pilot does not read it and waits on you. (3) With question: true, send the pilot a decision for the user that changes the topic\'s plan or another session\'s work (the topic\'s scope, which part goes first, a choice another session builds on) and that your work waits on: put the question, the options and your recommendation in details, in a few lines. The pilot puts it to the user and sends you the answer as a message, so the user answers it once: do not also ask it with AskUserQuestion, and wait for the pilot\'s message. A question about your own work alone (how to do it, which of two fixes) is not for the pilot: ask the user in this session with AskUserQuestion. (4) Otherwise, report work you found outside your own, such as a bug, a follow-up or a change another part of the code needs, instead of doing it here or filing a ticket for it yourself; the user decides at the pilot whether it becomes a ticket and a session of its own, and you carry on with your work. A ticket you file yourself in a topic with a pilot is refused and sent to the pilot this way, unless the user approved it in this session since the last message reached you. A session outside any topic names the topic it works for with `topic`. A topic has a pilot only when the user made one, and most have none: then this fails, nothing is reported, and you tell the user in this session instead.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One line: what landed, the decision asked, or what needs doing, as a ticket title would say it' },
        details: { type: 'string', description: 'Keep it short: the pilot re-reads it on every turn after. For done: what it unblocks, what differs from the plan and any follow-up, three sentences at most (cut at 600 characters); not the checks, review or logs. For question: the question, its options and your recommendation, and what in the topic\'s plan it changes. Otherwise: what you found and where (files, symptom, how to reproduce), enough for another session to pick it up' },
        prs: { type: 'array', items: { type: 'string' }, description: 'For done: the URLs of the pull requests that landed. For ready: the URLs of the pull requests that are ready' },
        proof: { type: 'string', description: 'For done: one line that shows it shipped, such as the merge commit and the deploy run ("merge 1a2b3c4, deploy run 1234 green"). For ready: one line that shows it is ready ("head 1a2b3c4, 15 checks green")' },
        done: { type: 'boolean', description: 'True when reporting that your own work landed (or, without a pull request, that its result is written and nothing is left for you to do), so the pilot takes the next step' },
        ready: { type: 'boolean', description: 'True when your part is ready but has not landed and waits on the pilot (or on a reviewer): a pull request open with its checks green, that your brief leaves for the pilot to review or merge. The pilot is told at once; end your turn after' },
        question: { type: 'boolean', description: 'True when this is a decision for the user that changes the topic\'s plan or another session\'s work, and that your work waits on: the pilot asks the user and relays the answer to you. Not for a question about your own work alone: ask that in this session' },
        topic: { type: 'string', description: 'Only for a session that is not in a topic: the name of the topic whose pilot this is for (e.g. "Billing revamp"). Ignored when the session is in a topic, which goes to its own pilot' },
      },
      required: ['title', 'details'],
    },
  },
];

async function handle(name, args) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  if (name !== 'pilot_report') return fail(`Unknown pilot tool: ${name}`);
  if (!args || typeof args.title !== 'string' || !args.title.trim()) return fail('Missing required parameter: title');
  if (args.delivered !== true) {
    return fail('Nothing was reported: this session\'s topic has no pilot session (a topic has one only when the user made one), or this session is in no topic and no open topic of the name given in `topic` has one. Tell the user in this session instead, in your reply. If you know the exact name of a topic that has a pilot, you may give it in `topic` and try again.');
  }
  const pilot = typeof args.pilot === 'string' && args.pilot.trim() ? ` "${args.pilot.trim()}"` : '';
  if (args.done === true) return ok(`Sent to the pilot session${pilot}, which takes the next step from here.`);
  if (args.ready === true) return ok(`Sent to the pilot session${pilot}. It reviews what is ready, asks the user for what it needs (a review, an approval), and sends you a message with what comes next: do not ask the user for it yourself, end your turn and wait for it.`);
  if (args.question === true) return ok(`Sent to the pilot session${pilot}. It puts the question to the user and sends you the answer as a message. Do not ask the user this yourself: carry on with what does not depend on the answer, or end your turn and wait for the pilot's message.`);
  return ok(`Sent to the pilot session${pilot}. The user decides where this goes, a ticket and a session of its own included: do not do that work here, nor file a ticket for it. Carry on with your own work.`);
}

async function cleanup() {}

module.exports = { tools, handle, cleanup };
