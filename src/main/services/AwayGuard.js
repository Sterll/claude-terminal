/**
 * What the user being away (services/AwayService.js) changes for a tab's chat
 * session: it asks last instead of first.
 *
 * A question stops a session until it is answered. Asked at two in the
 * morning, it held everything behind it until breakfast, including the work
 * that did not depend on it. While the user is away, a session's first call to
 * AskUserQuestion, or to `request_user_action`, is turned down with the word
 * that they are away: it keeps the question, goes on with what does not need
 * the answer, and asks everything together once nothing else is left. That
 * second call goes through, and is the ordinary prompt: the tab waits on the
 * user, their phone is told, and a restart brings the card back.
 *
 * Nothing is answered in the user's place, and nothing is kept here but what
 * was put aside, for two reminders: a turn that ends without having asked is
 * sent back once to do it (through UserWaitGuard, which gives a turn one
 * reason at most), and a session still at work when the user comes back is
 * told so after its next tool call, so they are asked while they are there.
 *
 * Questions and actions are counted apart, so that a question put aside does
 * not let an action through. A session that waits on its pilot is the
 * pilot's business (PilotGuard), and a failure here never holds a session up.
 */

'use strict';

const { asideReason } = require('../../shared/away');
const { isUserActionTool } = require('../../shared/user-action');

const ASK_MATCHER = 'AskUserQuestion';
const ACTION_MATCHER = '^mcp__.+__request_user_action$';
const MAX_TITLE = 160;

const oneLine = (s) => {
  const text = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text;
};

/** What a call was going to put to the user, a line for each. */
function titlesOf(toolName, input) {
  const asked = isUserActionTool(toolName) ? [input?.title] : (Array.isArray(input?.questions) ? input.questions : []).map((q) => q?.question);
  const titles = asked.map(oneLine).filter(Boolean);
  return titles.length ? titles : ['?'];
}

const ASIDE_QUESTION = 'The user is away from the computer, so this would hold up everything behind it. Keep the question and carry on with all the work that does not depend on the answer. Do not answer it in their place, and do not build on a guess. Once nothing is left to do without it, call AskUserQuestion again with every question you kept, together: that call goes through and waits for them. If nothing else can be done now, call it again right away.';
const ASIDE_ACTION = 'The user is away from the computer, so this would hold up everything behind it. Keep this for later and carry on with all the work that does not depend on it. Once nothing is left to do without it, call request_user_action again: that call goes through and waits for them. Ask the questions you kept first. If nothing else can be done now, call it again right away.';

const list = (titles) => titles.map((title) => `- ${title}`).join('\n');

function stopReason({ questions, actions }) {
  return [
    'You put this aside because the user was away, and have not asked for it yet:',
    list([...questions, ...actions]),
    'They cannot see it, and nobody knows this session waits. Ask now for what you still need, leaving out what was settled since: every question together in one AskUserQuestion call, then what only they can do with request_user_action. If work still running in the background will wake you, or if you need none of it any more, end your turn again without writing anything.',
  ].join('\n');
}

const backContext = ({ questions, actions }) => `The user is back at the computer. Ask now what you put aside, before going on: ${[...questions, ...actions].join(' / ')}`;

/**
 * @param {object} deps
 * @param {() => boolean} deps.isAway
 * @param {(tabId: string) => boolean} [deps.waitsElsewhere] the session's question goes through its pilot
 * @param {(...args: any[]) => void} [deps.log]
 */
function createAwayGuard({ isAway, waitsElsewhere = () => false, log = (...a) => console.warn(...a) }) {
  /**
   * What each tab's session put aside and has not asked since. By tab: it
   * carries on in a new session past a handoff with the same questions open.
   * `next`: the coming call goes through, the turn was sent back to make it.
   * @type {Map<string, { questions: string[], actions: string[], next: boolean, told: boolean }>}
   */
  const aside = new Map();
  const pending = (tabId) => {
    const kept = tabId ? aside.get(tabId) : null;
    return kept && (kept.questions.length || kept.actions.length) ? kept : null;
  };
  const keptFor = (tabId) => {
    if (!aside.has(tabId)) aside.set(tabId, { questions: [], actions: [], next: false, told: false });
    return aside.get(tabId);
  };

  /** @param {() => string|null} getTabId read when a hook runs */
  function hooksFor(getTabId) {
    async function ask(input) {
      try {
        const tabId = getTabId();
        if (!tabId || waitsElsewhere(tabId)) return {};
        const kind = isUserActionTool(input?.tool_name) ? 'actions' : 'questions';
        const kept = keptFor(tabId);
        if (!isAway() || kept.next || kept[kind].length) {
          kept[kind] = [];
          kept.next = false;
          return {};
        }
        kept[kind] = titlesOf(input?.tool_name, input?.tool_input);
        kept.told = false;
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: asideReason(kept[kind], kind === 'actions' ? ASIDE_ACTION : ASIDE_QUESTION),
          },
        };
      } catch (e) {
        log('[AwayGuard] PreToolUse failed, letting the question through:', e?.message || e);
        return {};
      }
    }

    async function back(input) {
      // A subagent cannot ask the user anything.
      if (input?.agent_id || isAway()) return {};
      const kept = pending(getTabId());
      if (!kept || kept.told) return {};
      kept.told = true;
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: backContext(kept) } };
    }

    return {
      PreToolUse: [
        { matcher: ASK_MATCHER, hooks: [ask] },
        { matcher: ACTION_MATCHER, hooks: [ask] },
      ],
      PostToolUse: [{ hooks: [back] }],
    };
  }

  /** What UserWaitGuard's Stop hook needs to know of one tab. */
  function turnEnd(getTabId) {
    return {
      /** Why the turn is sent back, or null when everything was asked. */
      reason() {
        const kept = pending(getTabId());
        if (!kept) return null;
        kept.next = true;
        return stopReason(kept);
      },
      /** Sent back to ask in the right way a question it wrote in prose: that one goes through. */
      sentBack() {
        const tabId = getTabId();
        if (tabId) keptFor(tabId).next = true;
      },
      /**
       * It ended all the same. The model read what it had put aside and has the
       * last word, unless it waits on work of its own: it is asked again then.
       */
      ended({ working }) {
        const tabId = getTabId();
        if (!tabId) return;
        if (working && pending(tabId)) aside.get(tabId).next = false;
        else aside.delete(tabId);
      },
    };
  }

  return { hooksFor, turnEnd, pending: (tabId) => !!pending(tabId) };
}

module.exports = { createAwayGuard };
