'use strict';

/**
 * What a topic's sessions send up to its pilot (renderer/services/PilotReports.js).
 *
 * A session reports to its topic's pilot with the Claude Terminal MCP
 * server's `pilot_report` tool: that its own work landed (`done`, the
 * handoff), that its part is ready and waits on the pilot without having
 * landed (`ready`), a decision for the user it waits on that changes the
 * topic's plan or another session's work (`question`; one about its own work
 * is asked in the session), or work it found outside its own (a bug, a
 * follow-up). The MCP server cannot tell which session called it; an SDK hook
 * on every chat session can. On `pilot_report` the hook asks the renderer,
 * which knows the topics, whether the tab has a pilot to report to (its
 * topic's, or for a session outside any topic, the pilot of the topic it
 * names); if so the report is handed to the renderer and the call goes
 * through marked delivered, so the tool can say where it went.
 *
 * A question sent through the pilot is answered once, there. Until a message
 * reaches the session again (the pilot relaying the answer, or the user
 * typing in the tab: messageReached), its own AskUserQuestion is refused and
 * the session told to wait for the pilot. Without this a session sent the
 * question up and then asked it in its own tab as well: the user answered it
 * in the pilot, and then again in the session, whose prompt the pilot's
 * relayed answer sat queued behind.
 *
 * A part reported `ready` waits on the pilot the same way: the review, the
 * approval or the merge it needs is the pilot's next step, and the pilot asks
 * the user for it. Until a message reaches the session, its AskUserQuestion
 * and its `request_user_action` are refused, and the session is not sent back
 * by the Stop hook for ending on what the user still has to do
 * (UserWaitGuard's `waitsElsewhere`). A session used to report a pull request
 * ready, get sent back by that hook for its last words ("approve this
 * head"), and ask the user to approve it in its own tab while the pilot
 * asked the same thing in its tab: the user marked both done.
 *
 * Which tab writes to which is not this hook's business: SessionCallerStamp
 * stamps `tab_send` and `terminal_create`, on the same sessions.
 *
 * Whether a tab has a pilot is asked of the renderer when it matters, not
 * fixed at start: a topic can get its pilot after its sessions started. A
 * failure here never blocks a session: the hook then lets the call through,
 * and the tool says nothing was delivered.
 */

/** Only these reach the hooks; the CLI matches the pattern against the tool name. */
const MATCHER = '^mcp__.+__pilot_report$';
const ASK_MATCHER = 'AskUserQuestion';
const ACTION_MATCHER = '^mcp__.+__request_user_action$';
const REPORT_TOOL = new RegExp(MATCHER);
const MAX_TEXT = 4000;

const clip = (s, n = MAX_TEXT) => {
  const text = typeof s === 'string' ? s.trim() : '';
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

const isReportTool = (toolName) => typeof toolName === 'string' && REPORT_TOOL.test(toolName);

/**
 * Let the call through with what the tool needs to say where the report went.
 * `allow` rather than a stamp: delivering it is the whole of the call, and
 * the report already reached the pilot by the time a permission prompt would
 * ask whether it may.
 */
const allow = (updatedInput) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } });
const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });

/**
 * @param {object} deps
 * @param {(tabId: string, opts?: { topic?: string }) => Promise<{ pilot: string }|null>} deps.askChild
 *   the renderer's answer: is this tab in a topic with a pilot (or, for a
 *   report naming one, is there an open topic of that name), and which pilot
 * @param {(report: { tabId: string, report: object }) => void} deps.emit hands a report to the renderer
 * @param {(...args: any[]) => void} [deps.log]
 */
function createPilotGuard({ askChild, emit, log = (...a) => console.warn(...a) }) {
  /**
   * Tabs whose session put a question to the user through its pilot, or
   * reported its part ready, and has not heard back since:
   * tab id -> { kind, title, at, topic }.
   * @type {Map<string, { kind: 'question'|'ready', title: string, at: number, topic: string }>}
   */
  const waiting = new Map();

  /**
   * The hooks for one session.
   * @param {() => { tabId: string|null }} getContext read when a hook runs
   */
  function hooksFor(getContext) {
    async function report(input) {
      try {
        const ctx = getContext() || {};
        if (!ctx.tabId || !isReportTool(input?.tool_name)) return {};
        const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};

        // A session outside any topic may name the one it works for.
        const topic = typeof toolInput.topic === 'string' ? clip(toolInput.topic, 80) : '';
        const child = await askChild(ctx.tabId, topic ? { topic } : undefined);
        // No pilot to report to: the tool itself says so.
        if (!child) return {};
        const kind = toolInput.done === true ? 'done' : toolInput.ready === true ? 'ready' : toolInput.question === true ? 'question' : 'report';
        const title = clip(String(toolInput.title || ''), 200);
        // A done or ready report's links and proof line come apart from its
        // details, so the pilot gets them even when the details are cut short.
        const prs = Array.isArray(toolInput.prs) ? toolInput.prs.filter((p) => typeof p === 'string' && p.trim()).slice(0, 5).map((p) => clip(p, 300)) : [];
        const proof = clip(String(toolInput.proof || ''), 200);
        emit({ tabId: ctx.tabId, report: { kind, title, details: clip(String(toolInput.details || '')), ...(prs.length ? { prs } : {}), ...(proof ? { proof } : {}), ...(topic ? { topic } : {}) } });
        if (kind === 'question' || kind === 'ready') waiting.set(ctx.tabId, { kind, title, at: Date.now(), topic });
        return allow({ ...toolInput, delivered: true, pilot: child.pilot || '' });
      } catch (e) {
        log('[PilotGuard] PreToolUse failed, letting the call through:', e?.message || e);
        return {};
      }
    }

    // The session asks the user (AskUserQuestion, request_user_action) while
    // it waits on its pilot: for the answer to a question it sent up, most
    // often the same one asked twice, or for the next step of a part it
    // reported ready, which the pilot asks the user for.
    async function ask() {
      try {
        const ctx = getContext() || {};
        const open = ctx.tabId ? waiting.get(ctx.tabId) : null;
        if (!open) return {};
        // A pilot that left will relay nothing: the session asks for itself.
        const child = await askChild(ctx.tabId, open.topic ? { topic: open.topic } : undefined);
        if (!child) {
          waiting.delete(ctx.tabId);
          return {};
        }
        const minutes = Math.max(0, Math.round((Date.now() - open.at) / 60000));
        const when = minutes < 1 ? 'just now' : `${minutes} min ago`;
        const pilot = child.pilot ? ` (${child.pilot})` : '';
        const title = open.title ? `: "${open.title}"` : '';
        if (open.kind === 'ready') {
          return deny(`Not asked: you told your pilot${pilot} ${when} that your part is ready${title}. What it needs next (a review, an approval, the merge) is the pilot's step: the pilot asks the user for it and sends you a message. Do not ask the user here as well, or they answer twice: end your turn and wait for the pilot's message.`);
        }
        return deny(`Not asked: you sent the user a question through your pilot${pilot} ${when}${title}. The pilot puts it to the user, who answers it once, there, and the pilot sends you the answer as a message. Do not ask it here as well: carry on with what does not depend on the answer, or end your turn. Ask any other question once the pilot's message has reached you: here if it is about your own work, with pilot_report and question: true if it changes the topic's plan.`);
      } catch (e) {
        log('[PilotGuard] PreToolUse on a question or action for the user failed, letting the call through:', e?.message || e);
        return {};
      }
    }

    return {
      PreToolUse: [{ matcher: MATCHER, hooks: [report] }, { matcher: ASK_MATCHER, hooks: [ask] }, { matcher: ACTION_MATCHER, hooks: [ask] }],
    };
  }

  /**
   * A message reached the tab's session: the pilot relaying the answer, or
   * the user writing in the tab. Either way it no longer waits on the pilot.
   * @param {string|null} tabId
   */
  function messageReached(tabId) {
    if (tabId) waiting.delete(tabId);
  }

  /**
   * Whether the tab's session waits on its pilot: for the user's answer to a
   * question it sent up, or for the next step of a part it reported ready.
   * @param {string|null} tabId
   */
  function waitsOnPilot(tabId) {
    return !!tabId && waiting.has(tabId);
  }

  return { hooksFor, messageReached, waitsOnPilot };
}

module.exports = { createPilotGuard, isReportTool, MATCHER, ASK_MATCHER, ACTION_MATCHER };
