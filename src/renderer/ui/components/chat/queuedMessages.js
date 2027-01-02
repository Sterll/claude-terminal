/**
 * A message sent while Claude works.
 *
 * It does not wait for the turn to end: the CLI hands it to Claude with the
 * next tool result, or right after the reply when no tool follows. The bubble
 * only said "Queued", so users stopped Claude to be heard: in a month of one
 * user's conversations, 138 of 207 stops were followed by a message within the
 * minute, most of them a detail to add. So the bubble now says when it will be
 * read, then that it was, and offers the two things a stop was used for:
 *
 *  - Now: a command or a subagent at work goes on in the background, which
 *    gives the CLI the boundary it reads messages at; nothing is lost. Without
 *    one, or when what runs cannot go to the background, the turn is stopped:
 *    the CLI keeps its queue and opens the next turn on the message.
 *  - Take back: the message leaves the queue and returns to the composer.
 *
 * What the CLI tells is its `command_lifecycle` frames (`queued`, `started`,
 * `completed` or `cancelled`), by message uuid. An older CLI, on a remote
 * host, sends none: the line then goes at the next reply, as it always did,
 * and the buttons, which need to know, never show. With a CLI that does, a
 * line never outlives the turn after the one it was sent in, whatever became
 * of its message: `.queued` is what keeps a tab from being put to sleep.
 *
 * The line is markup with delegated clicks, and a bubble scrolled far up is
 * held as markup by TranscriptPruner, hence `editStored`.
 */

'use strict';

/** How long a tool sent to the background has to give its boundary. */
const BOUNDARY_MS = 1500;
const LINE = 'chat-msg-queue';

/**
 * @param {object} deps
 * @param {HTMLElement} deps.messagesEl
 * @param {() => ({ editStored: Function }|null)} [deps.getPruner]
 * @param {(key: string) => string} deps.t
 * @param {(text: string) => string} deps.escapeHtml
 * @param {boolean} [deps.canAct] false for a conversation of another computer
 * @param {() => Promise<any>} deps.backgroundWork
 * @param {() => void} deps.stopTurn
 * @param {(uuid: string) => Promise<boolean>} deps.withdraw true once it left the CLI's queue
 * @param {(sent: object) => void} deps.onWithdrawn its bubble is gone: what was sent goes back to the composer
 * @param {() => void} [deps.onRead] Claude has it, in the turn at work or in one that starts on it
 * @param {() => void} [deps.onTooLate] Claude read it first
 */
function createQueuedMessages({ messagesEl, getPruner = () => null, t, escapeHtml, canAct = true, backgroundWork, stopTurn, withdraw, onWithdrawn, onRead = () => {}, onTooLate = () => {} }) {
  /**
   * The bubbles drawn as queued, by uuid.
   * @type {Map<string, { state: 'sent'|'queued'|'read', turn: number, sent: object }>}
   */
  const tracked = new Map();
  let turns = 0;
  /** Whether this CLI says where its messages are. */
  let tells = false;
  /** Read while the message was on its way, before its bubble asked. */
  const waiters = new Map();
  /** The main thread's tool calls without a result yet. */
  const openCalls = new Set();
  let destroyed = false;

  /** The line under a bubble. `parked`: it only leaves once this turn is over. */
  function lineHtml({ parked = false } = {}) {
    const label = t(parked ? 'chat.queuedParked' : 'chat.queued');
    const button = (action, text, hint) => `<button type="button" class="chat-msg-queue-btn" data-queue-action="${action}" title="${escapeHtml(t(hint))}">${escapeHtml(t(text))}</button>`;
    return `<div class="${LINE}"><span class="chat-msg-queue-label">${escapeHtml(label)}</span>`
      + button('now', 'chat.queuedNow', 'chat.queuedNowHint')
      + button('withdraw', 'chat.queuedWithdraw', 'chat.queuedWithdrawHint')
      + '</div>';
  }

  /** Run `edit` on a message's bubble, mounted or held off screen. */
  function editBubble(uuid, edit) {
    for (const el of messagesEl.querySelectorAll('.chat-msg-user')) {
      if (el.dataset.userMessageUuid !== uuid) continue;
      if (edit(el) === 'drop') el.remove();
      return;
    }
    getPruner()?.editStored?.(el => (el.dataset?.userMessageUuid === uuid ? edit(el) : null), { mentions: [uuid] });
  }

  function drawQueued(el) {
    el.classList.add('can-act');
    const label = el.querySelector('.chat-msg-queue-label');
    if (label) label.textContent = t('chat.queued');
    return 'changed';
  }

  function drawRead(el) {
    el.classList.remove('queued', 'can-act');
    const line = el.querySelector(`.${LINE}`);
    if (line) {
      line.classList.add('read');
      line.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg><span class="chat-msg-queue-label">${escapeHtml(t('chat.queuedRead'))}</span>`;
    }
    return 'changed';
  }

  function clearLine(el) {
    el.classList.remove('queued', 'can-act');
    el.querySelector(`.${LINE}`)?.remove();
    return 'changed';
  }

  function settle(uuid, state) {
    tracked.get(uuid).state = state;
    for (const done of waiters.get(uuid) || []) done();
    waiters.delete(uuid);
  }

  /** Resolves once the message is read, or after `ms`. */
  const readWithin = (uuid, ms) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    waiters.set(uuid, [...(waiters.get(uuid) || []), () => { clearTimeout(timer); resolve(); }]);
  });

  async function readNow(uuid) {
    if (openCalls.size) {
      const read = readWithin(uuid, BOUNDARY_MS);
      try { await backgroundWork(); } catch (_) { /* nothing could go to the background */ }
      await read;
    }
    if (!destroyed && tracked.get(uuid)?.state === 'queued') stopTurn();
  }

  async function takeBack(uuid) {
    let withdrawn = false;
    try { withdrawn = await withdraw(uuid) === true; } catch (_) { /* still the CLI's */ }
    if (destroyed) return;
    if (!withdrawn) { onTooLate(); return; }
    const sent = tracked.get(uuid)?.sent;
    tracked.delete(uuid);
    editBubble(uuid, () => 'drop');
    if (sent) onWithdrawn(sent);
  }

  function onClick(event) {
    const button = event.target.closest?.('.chat-msg-queue-btn');
    const uuid = button?.closest('.chat-msg-user')?.dataset.userMessageUuid;
    if (!uuid || tracked.get(uuid)?.state !== 'queued') return;
    for (const other of button.parentElement.querySelectorAll('button')) other.disabled = true;
    const run = button.dataset.queueAction === 'now' ? readNow(uuid) : takeBack(uuid);
    run.finally(() => {
      if (destroyed || tracked.get(uuid)?.state !== 'queued') return;
      editBubble(uuid, el => { el.querySelectorAll('.chat-msg-queue-btn').forEach(b => { b.disabled = false; }); return 'changed'; });
    });
  }
  messagesEl.addEventListener('click', onClick);

  return {
    lineHtml,
    /** A bubble was drawn as queued. `sent` is what it holds, for taking it back. */
    track(uuid, sent = {}) { if (uuid) tracked.set(uuid, { state: 'sent', turn: turns, sent }); },
    /** Every frame of the session, as the chat receives it. */
    onFrame(message) {
      if (!message || message.parent_tool_use_id) return;
      if (message.type === 'assistant' || message.type === 'user') {
        const content = Array.isArray(message.message?.content) ? message.message.content : [];
        for (const part of content) {
          if (part?.type === 'tool_use') openCalls.add(part.id);
          else if (part?.type === 'tool_result') openCalls.delete(part.tool_use_id);
        }
        return;
      }
      if (message.type === 'result') { openCalls.clear(); turns++; return; }
      if (message.type !== 'command_lifecycle') return;
      tells = true;
      const uuid = message.command_uuid;
      const state = tracked.get(uuid)?.state;
      if (!state) return;
      if (message.state === 'queued' && state === 'sent') {
        settle(uuid, 'queued');
        if (canAct) editBubble(uuid, drawQueued);
      } else if (message.state === 'started' && state !== 'read') {
        settle(uuid, 'read');
        editBubble(uuid, drawRead);
        onRead();
      }
    },
    /** A reply starts. Only settles what the CLI did not. */
    onReplyStart() {
      for (const [uuid, { state, turn }] of tracked) {
        if (state === 'read' || (tells && turn === turns)) continue;
        tracked.delete(uuid);
        editBubble(uuid, clearLine);
      }
      // Drawn without a uuid: nothing will ever name it
      for (const el of messagesEl.querySelectorAll('.chat-msg-user.queued')) if (!el.dataset.userMessageUuid) clearLine(el);
    },
    /** The turn is over: "Read" has said what it had to. */
    onTurnEnd() {
      openCalls.clear();
      for (const [uuid, { state }] of tracked) {
        if (state !== 'read') continue;
        tracked.delete(uuid);
        editBubble(uuid, clearLine);
      }
    },
    destroy() {
      destroyed = true;
      messagesEl.removeEventListener('click', onClick);
      for (const list of waiters.values()) for (const done of list) done();
      waiters.clear();
      tracked.clear();
    },
  };
}

module.exports = { createQueuedMessages, BOUNDARY_MS };
