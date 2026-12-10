/**
 * Frames from a subagent the chat view no longer has a card for.
 *
 * A subagent's frames carry the id of the Agent call that started it
 * (`parent_tool_use_id`), and ChatView routes them to the card it opened for
 * that call. A background agent outlives that entry: entries are keyed by the
 * call's block index, so an Agent call of a later turn at the same index
 * replaces it, and a restored tab never had one. Its frames
 * then matched nothing and fell through to the main thread's handling: tool
 * cards and text appended to the transcript as if the session wrote them, and
 * the tab set back to "working". With a question open, that pushed the
 * question card out of view and took the tab's "waits on you" mark away while
 * the session was in fact blocked on the user.
 *
 * Such an agent now gets a card of its own, opened on its first frame that
 * draws something and titled from the background-task records, which outlive
 * the turn and a restart. A frame of a card kind that would only open an empty
 * card is dropped, never drawn in the main transcript.
 */

/** The frame kinds a subagent card draws (ChatView handleSubagentMessage). */
const CARD_TYPES = new Set(['stream_event', 'assistant', 'user', 'result']);

/**
 * Whether a frame belongs in a subagent card rather than in the main thread.
 * Other kinds (system task events, tool progress) keep their own handling.
 * @param {Object} message an SDK frame
 */
function isCardFrame(message) {
  return !!message && CARD_TYPES.has(message.type);
}

/**
 * Whether a frame shows something, so it is worth opening a card for. A
 * liveness ping, a tool result or an end frame for an agent nobody drew would
 * only leave an empty card behind.
 * @param {Object} message an SDK frame
 */
function opensCard(message) {
  if (!message) return false;
  if (message.type === 'assistant') return true;
  if (message.type === 'stream_event') return !!message.event && message.event.type !== 'ping';
  return false;
}

/**
 * What the background-task records say about the agent behind an Agent call.
 * @param {string} toolUseId the Agent call's id
 * @param {Array<Array<Object>>} taskLists records to search, most durable first
 * @returns {{ agentType: string|null, description: string }}
 */
function describeOrphan(toolUseId, taskLists) {
  let agentType = null;
  let description = '';
  for (const list of taskLists || []) {
    for (const task of Array.isArray(list) ? list : []) {
      if (!task || task.toolUseId !== toolUseId) continue;
      agentType = agentType || task.agentType || null;
      description = description || task.description || '';
    }
  }
  return { agentType, description };
}

module.exports = { isCardFrame, opensCard, describeOrphan };
