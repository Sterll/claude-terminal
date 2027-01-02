'use strict';

/**
 * A chat session that waits on the user must say so through a tool, or the
 * app cannot tell: a turn that ends on a question or on instructions in
 * prose leaves the tab looking at rest, its dot green, and nothing tells the
 * user that the session waits on them.
 *
 * Three things hold a tab's session to that:
 *
 *   - PROMPT, appended to its system prompt: questions and decisions go
 *     through AskUserQuestion, things only the user can do through
 *     `request_user_action` (shared/user-action.js).
 *   - A PreToolUse hook on `request_user_action`: it always reaches the
 *     permission prompt (`ask`), whatever the permission mode or the allow
 *     rules, because that prompt *is* the wait. The input is marked `shown`
 *     so the MCP tool can tell an answer from a call nobody saw (a CLI tab).
 *   - A Stop hook: a turn whose last words wait on the user in prose (a
 *     question, a "tell me when it's done") is sent back once to ask it with
 *     the right tool. The model decides whether it was waiting at all; the
 *     test below only picks the turns worth asking, and the second stop of a
 *     turn always goes through, so a session cannot loop on it. Nor is a
 *     session sent back while it waits on its topic's pilot (PilotGuard):
 *     for the user's answer to a question it sent up, which already reached
 *     the user there, or for the next step of a part it reported ready,
 *     which the pilot asks the user for.
 *
 * The same Stop hook holds a topic's session to one more word: a session its
 * pilot gave work to, ending its turn without reporting, is sent back once
 * to report with `pilot_report` (PilotGuard.owesReport), since the pilot is
 * not told when a session rests. One reason per turn: a wait on the user in
 * prose comes first, and a date in prose is the dated wait's
 * (SessionWaitGuard), so the report waits for the next turn. In a topic
 * without a pilot nothing is owed, and nothing changes.
 *
 * Before either comes what the session put aside while the user was away
 * (services/AwayGuard.js): a turn ending without having asked for it is sent
 * back to ask, since nothing else says that the session waits.
 *
 * A failure here never holds a session up: the hook then lets it through.
 */

const { isUserActionTool } = require('../../shared/user-action');
const { futureDatesIn } = require('../../shared/session-wait');

// The tool is services/SessionWaitGuard.js's; the line sits in this list so the
// section reads as one, ending on its "otherwise".
const SESSION_WAIT_LINE = '- When the work cannot go on before a given date (a measurement window, a deploy, a review planned for that day), call the session_wait_until tool with that date, why, and what to do then, and end your turn. The app shows the session as waiting and brings the conversation back on that date. Do not offer a reminder or an automation in prose instead.';

// CronCreate is the CLI's, answered by services/SessionWaitGuard.js: said here
// so a session tells a job that acts on its own from a wait on the user.
const SESSION_CRON_LINE = '- To act later on your own, without the user (a check tonight, a poll every hour, a report before they are back), schedule it with CronCreate. Claude Terminal keeps the job on disk, across restarts, and sends its prompt into this conversation when it fires; cancel one with the cron_delete tool, not CronDelete. A wait (session_wait_until) is for work the user picks up; a cron job is for work you do.';

const PROMPT_LINES = [
  '# Waiting on the user',
  'This session runs in a Claude Terminal tab. The app shows the user which sessions wait on them, but only when the wait goes through a tool:',
  '- To ask the user anything (a question, a choice, a go-ahead), use the AskUserQuestion tool. Never end a turn on a question written in prose, and do not close with an offer such as "want me to...?": if the next step needs their go-ahead, ask for it with AskUserQuestion.',
  '- When only the user can do something (create an API key or an account, run a command on their own machine, sign in somewhere, change a setting in a web console), call the request_user_action tool with the steps. The session waits until they mark it done or say they cannot. Never ask them to paste a secret: tell them where to store it and read it from there.',
  SESSION_WAIT_LINE,
  SESSION_CRON_LINE,
  '- Otherwise, end your turn without asking anything.',
];

const PROMPT = PROMPT_LINES.join('\n');

/**
 * The same section for a remote (SSH) session, without session_wait_until nor
 * the app's hold on cron jobs: neither reaches a CLI running on another host.
 */
const PROMPT_REMOTE = PROMPT_LINES.filter((line) => line !== SESSION_WAIT_LINE && line !== SESSION_CRON_LINE).join('\n');

const BLOCK_REASON = [
  'Your reply ends by waiting on the user in prose (a question, a decision, or something for them to do). Claude Terminal cannot see that, so the session looks at rest and nobody knows it waits. Fix it now, without repeating your message:',
  '- a question or a decision: ask it with the AskUserQuestion tool;',
  '- something only the user can do (create a key, run a command on their machine, sign in, change a setting): call the request_user_action tool;',
  // A session that pointed at a question another session asks in its own
  // tab was sent here, and asked the question again itself: the user then
  // answered it twice, once in each tab.
  '- a question or an action another tab already puts to the user (it waits on them there): leave it to that tab, do not ask it again, and end your turn again without writing anything;',
  '- if you are not waiting on the user after all, end your turn again without writing anything.',
].join('\n');

/**
 * A topic's session whose pilot gave it work, ending its turn without a word
 * to it (PilotGuard.owesReport). The pilot is not told when a session rests.
 * That may be the topic's pilot or the session of the topic that opened it
 * and leads it (renderer terminal/topics.js leadOf), so the reason names
 * neither: "your topic's pilot" sent a led session looking for the wrong one.
 *
 * Any message from the pilot marks the session, including one that gives it
 * nothing to do: a "thanks, stand by" answering its report. Telling such a
 * message apart from a brief would be a guess on the pilot's wording, so the
 * last line leaves it to the model, which read it: reporting again there
 * would only start the pilot on the same step twice.
 */
const REPORT_REASON = [
  'The session that gave you this work (your pilot) is not told when you stop: it waits on your report. Before you end your turn, report with the pilot_report tool:',
  '- done: your work landed, or nothing is left for you to do (a review or a check written up, an answer found);',
  '- ready: your part is ready and waits on the pilot (a pull request to review or merge);',
  '- question: a decision for the user that changes the topic\'s plan, and that your work waits on.',
  'If you already told your pilot, if its last message gave you no new work (an acknowledgement of your report, a "stand by"), or if your work goes on and something will wake you, end your turn again without writing anything: do not report the same thing twice.',
].join('\n');

/** How much of the end of a reply is read: its last two paragraphs, outside code. */
const TAIL_PARAGRAPHS = 2;

// A question mark ends a question in every locale the app ships, the
// full-width one in Chinese. Code and URLs are removed first: a `?` there
// asks nothing.
const QUESTION = /[?？](?=$|[\s*_)\]"'»”’.:!])/m;

// Handing the next step to the user without a question mark, in English and
// French, the languages these sessions are written in. Only phrasings that
// hand something over: "confirme" or "de ton côté" also state facts
// ("rien à faire de ton côté"), and each false hit costs the user a turn. A
// miss costs nothing more than before this existed.
const HANDOFF = [
  /\blet me know\b/i,
  /\btell me (?:when|once|if|which|what|whether)\b/i,
  /\byour call\b/i,
  /\b(?:once|when) you(?:'ve| have)? (?:done|run|created|added|set|pasted|finished|logged|signed)\b/i,
  /\bplease (?:run|create|add|set|paste|click|open|log ?in|sign ?in|enable|install|confirm|approve)\b/i,
  /\bwaiting (?:for|on) (?:you|your)\b/i,
  /(?:^|[\s(])dis[- ]moi\b/i,
  /(?:^|[\s(])dites[- ]moi\b/i,
  /(?:^|[\s(])tiens[- ]moi au courant\b/i,
  /(?:^|[\s(])à (?:toi|vous) de\b/i,
  /(?:^|[\s(])(?:une fois|quand) (?:que )?(?:c'est|ce sera|tu as|vous avez) /i,
  /(?:^|[\s(])(?:ton|votre) (?:feu vert|go)\b/i,
  /(?:^|[\s(])si tu (?:dis|me dis|valides?|confirmes?)\b/i,
  /(?:^|[\s(])j'attends (?:ton|votre|que)\b/i,
];

/**
 * The end of a reply as the user reads it: prose only, last paragraphs.
 * @param {string} text
 */
function tailOf(text) {
  const prose = String(text || '')
    .replace(/```[\s\S]*?(?:```|$)/g, '\n\n')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\bhttps?:\/\/\S+/g, ' ');
  const paragraphs = prose.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return paragraphs.slice(-TAIL_PARAGRAPHS).join('\n\n');
}

/**
 * Whether the end of a reply may wait on the user: a question, or the next
 * step handed to them. Deliberately broad; the model has the last word.
 * @param {string} text the turn's last assistant message
 * @returns {'question'|'handoff'|null}
 */
function waitsOnUser(text) {
  const tail = tailOf(text);
  if (!tail) return null;
  if (QUESTION.test(tail)) return 'question';
  if (HANDOFF.some((re) => re.test(tail))) return 'handoff';
  return null;
}

/**
 * @param {Object} [deps]
 * @param {(...args: any[]) => void} [deps.log]
 */
function createUserWaitGuard({ log = (...a) => console.warn(...a) } = {}) {
  async function pre(input) {
    try {
      if (!isUserActionTool(input?.tool_name)) return {};
      const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          updatedInput: { ...toolInput, shown: true },
        },
      };
    } catch (e) {
      log('[UserWaitGuard] PreToolUse failed, letting the call through:', e?.message || e);
      return {};
    }
  }

  /**
   * One reason at most to send a turn back: what was put aside first, then a
   * wait on the user in prose, then a word owed to the pilot. A date in prose
   * is SessionWaitGuard's reason, so the report waits for the next turn.
   */
  async function stop(input, { waitsElsewhere, owesReport, aside, internal }) {
    try {
      if (input?.stop_hook_active) {
        aside?.ended({ working: !!input.background_tasks?.length });
        return {};
      }
      const putAside = internal?.() ? null : aside?.reason();
      if (putAside) return { decision: 'block', reason: putAside };
      const text = input?.last_assistant_message;
      if (waitsOnUser(text)) {
        if (waitsElsewhere?.()) return {};
        aside?.sentBack();
        return { decision: 'block', reason: BLOCK_REASON };
      }
      if (typeof owesReport !== 'function') return {};
      if (futureDatesIn(tailOf(text), Date.now()).length) return {};
      if (!(await owesReport())) return {};
      return { decision: 'block', reason: REPORT_REASON };
    } catch (e) {
      log('[UserWaitGuard] Stop failed, letting the turn end:', e?.message || e);
      return {};
    }
  }

  /**
   * The SDK hooks of one tab's session.
   * @param {{ waitsElsewhere?: () => boolean, owesReport?: () => Promise<boolean>, aside?: object, internal?: () => boolean }} [opts]
   *   whether the session's wait on the user already goes through someone
   *   else (its pilot), whether it ends its turn owing its pilot a word, what
   *   it put aside while the user was away (AwayGuard.turnEnd), and whether
   *   the turn is one the app runs on its own
   */
  function hooks(opts = {}) {
    return {
      PreToolUse: [{ matcher: 'mcp__.*', hooks: [pre] }],
      Stop: [{ hooks: [(input) => stop(input, opts)] }],
    };
  }

  return { hooks };
}

/**
 * Two SDK hook maps as one: each event keeps every matcher of both.
 * @param {...Object} maps
 */
function mergeHooks(...maps) {
  const out = {};
  for (const map of maps) {
    for (const [event, matchers] of Object.entries(map || {})) {
      out[event] = [...(out[event] || []), ...(matchers || [])];
    }
  }
  return out;
}

module.exports = { createUserWaitGuard, mergeHooks, waitsOnUser, tailOf, PROMPT, PROMPT_REMOTE, BLOCK_REASON, REPORT_REASON };
