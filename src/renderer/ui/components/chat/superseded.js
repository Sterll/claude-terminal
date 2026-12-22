/**
 * Taking back what the CLI replaced (SDK `supersedes`).
 *
 * After a refusal retried on a fallback model, or a response the CLI dropped
 * (one whose tool call could not be parsed, say), the replacement assistant
 * message names the uuids of what it replaces, assistant turns and the user
 * messages holding their tool results alike. Before this, the attempt stayed
 * on screen beside its replacement: a refused paragraph, a tool card spinning
 * forever. The end-of-turn `model_refusal_fallback` notice names the same
 * messages again (`retracted_message_uuids`), which is harmless: removing an
 * uuid that is already gone, or one never drawn, does nothing.
 *
 * The transcript is drawn from stream events, which carry no message uuid, so
 * an entry only learns its uuid when its frame arrives. The CLI sends one
 * frame per content block, right after that block's stream ends, so each
 * frame claims the entries its blocks drew: the newest unclaimed text or
 * thinking entry, the tool card of its tool_use id. The uuid goes on the
 * element as `data-sdk-uuids` (space-separated: a tool card belongs to its
 * call and to the user message holding its result), an attribute rather than
 * a map of nodes because the pruner may flatten an entry to markup and
 * rebuild it later, and an attribute survives that.
 *
 * Whatever the stream drew that no frame claimed by the time a replacement
 * arrives belongs to the response being replaced, whose unsent part has no
 * uuid to be named by: a tool card whose input the CLI could not parse is
 * exactly that. It is taken back with the rest. The unclaimed list is cleared
 * at every turn end, so nothing a finished turn drew can be reached that way.
 *
 * Entries can sit outside the mounted transcript, in the pruner's stores, so
 * removal goes through `TranscriptPruner.editStored` as well.
 */

const { supersededUuids } = require('../../../../shared/superseded-messages');

const ATTR = 'data-sdk-uuids';

/** Add `uuid` to the element's stamp. */
function stamp(el, uuid) {
  if (!el || !uuid || typeof el.getAttribute !== 'function') return;
  const current = (el.getAttribute(ATTR) || '').split(' ').filter(Boolean);
  if (current.includes(uuid)) return;
  current.push(uuid);
  el.setAttribute(ATTR, current.join(' '));
}

/** Whether the element carries any of `uuids`. */
function stampedWith(el, uuids) {
  const value = el?.getAttribute?.(ATTR);
  if (!value) return false;
  return value.split(' ').some((uuid) => uuids.has(uuid));
}

/**
 * A tool group after some of its cards left: its count follows, an empty
 * group goes, and a group down to one card becomes that card again, which is
 * what `appendToolCard` would have drawn for a single call. A group that is
 * `root` itself (a stored entry) cannot be swapped for its card from in here,
 * so it keeps its frame with the count corrected.
 *
 * @returns {'drop'|null} 'drop' when `root` itself is the group that emptied
 */
function tidyGroup(group, root) {
  const items = group.querySelector('.chat-tool-group-items');
  const count = items ? items.childElementCount : 0;
  if (count === 0) {
    if (group === root) return 'drop';
    group.remove();
    return null;
  }
  if (count === 1 && group !== root && group.parentNode) {
    group.replaceWith(items.firstElementChild);
    return null;
  }
  const badge = group.querySelector('.chat-tool-group-badge');
  if (badge) badge.textContent = `×${count}`;
  return null;
}

/**
 * Remove every element under `root` stamped with one of `uuids`.
 *
 * @param {Element} root the transcript, or one stored entry
 * @param {Set<string>} uuids
 * @param {{includeRoot?: boolean}} [options] whether `root` itself may go,
 *   true for a stored entry, false for the transcript element
 * @returns {'drop'|'changed'|null} the answer `TranscriptPruner.editStored` reads
 */
function removeStamped(root, uuids, { includeRoot = false } = {}) {
  if (!root || !uuids || uuids.size === 0) return null;
  if (includeRoot && stampedWith(root, uuids)) return 'drop';
  let matches;
  try {
    matches = Array.from(root.querySelectorAll(`[${ATTR}]`)).filter((el) => stampedWith(el, uuids));
  } catch (_) {
    return null;
  }
  if (!matches.length) return null;
  const groups = new Set();
  for (const el of matches) {
    const group = el.parentElement?.closest('.chat-tool-group');
    if (group && root.contains(group)) groups.add(group);
    el.remove();
  }
  for (const group of groups) {
    // A group that went with a stamped ancestor needs no tidying.
    if (group !== root && !root.contains(group)) continue;
    if (tidyGroup(group, root) === 'drop') return 'drop';
  }
  return 'changed';
}

/**
 * @param {object} deps
 * @param {Element} deps.messagesEl the transcript
 * @param {() => ({editStored: Function}|null)} [deps.getPruner]
 */
function createSupersededTracker({ messagesEl, getPruner = () => null }) {
  // Entries the stream drew that no frame has claimed yet, oldest first.
  let pending = [];

  /**
   * An entry the stream just drew for a content block.
   * @param {'text'|'thinking'|'tool'|'error'} kind
   * @param {Element} el
   * @param {string} [toolUseId] for a tool card, the call it draws
   */
  function noteEntry(kind, el, toolUseId) {
    if (!el) return;
    pending.push({ kind, el, toolUseId: toolUseId || null });
  }

  // Tool cards of the turn by call id, so the user message holding a result
  // can stamp the card it completed.
  const turnTools = new Map();

  function claimNewest(kind, uuid) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].kind !== kind) continue;
      stamp(pending[i].el, uuid);
      pending.splice(i, 1);
      return;
    }
  }

  function claimTool(toolUseId, uuid) {
    const i = pending.findIndex((p) => p.kind === 'tool' && p.toolUseId === toolUseId);
    if (i !== -1) {
      const [entry] = pending.splice(i, 1);
      turnTools.set(toolUseId, entry.el);
      stamp(entry.el, uuid);
      return;
    }
    stamp(turnTools.get(toolUseId), uuid);
  }

  function claim(message) {
    const uuid = message.uuid;
    const content = message.message?.content;
    if (!uuid) return;
    // A failure frame is drawn as one error banner whatever its content says
    if (message.type === 'assistant' && message.error) {
      claimNewest('error', uuid);
      return;
    }
    if (!Array.isArray(content)) return;
    if (message.type === 'assistant') {
      for (const block of content) {
        if (block?.type === 'text') claimNewest('text', uuid);
        else if (block?.type === 'thinking') claimNewest('thinking', uuid);
        else if (block?.type === 'tool_use' && block.id) claimTool(block.id, uuid);
      }
    } else if (message.type === 'user') {
      for (const block of content) {
        if (block?.type === 'tool_result' && block.tool_use_id) stamp(turnTools.get(block.tool_use_id), uuid);
      }
    }
  }

  /**
   * Remove the messages named by `uuids`, plus whatever the stream drew that
   * no frame claimed, from the transcript and from the pruner's stores.
   * @param {string[]} uuids
   * @returns {number} entries removed or changed
   */
  function retract(uuids) {
    if (!uuids.length) return 0;
    for (const entry of pending) stamp(entry.el, uuids[0]);
    pending = [];
    const set = new Set(uuids);
    let touched = removeStamped(messagesEl, set) ? 1 : 0;
    const pruner = getPruner();
    if (pruner && typeof pruner.editStored === 'function') {
      touched += pruner.editStored((el) => removeStamped(el, set, { includeRoot: true }), { mentions: uuids });
    }
    return touched;
  }

  /**
   * Every main-thread frame, once the chat has drawn it.
   * @param {object} message an SDK message
   */
  function onFrame(message) {
    if (!message || message.parent_tool_use_id) return;
    if (message.type === 'result') {
      pending = [];
      turnTools.clear();
      return;
    }
    claim(message);
    const takenBack = supersededUuids(message);
    if (takenBack.length) retract(takenBack);
  }

  function destroy() {
    pending = [];
    turnTools.clear();
  }

  return { noteEntry, onFrame, retract, destroy };
}

module.exports = { createSupersededTracker, removeStamped, stamp, SDK_UUIDS_ATTR: ATTR };
