/**
 * What the CLI replaced leaves the transcript (chat/superseded.js).
 *
 * After a refusal retried on a fallback model, or a response the CLI dropped,
 * the replacement assistant message names what it replaces in `supersedes`.
 * The transcript is drawn from stream events, which carry no uuid, so each
 * entry learns its uuid from the frame that follows its block, and the
 * entries a later frame names are removed: in the mounted transcript, inside
 * a tool group, and in the pruner's stores, flattened or not.
 */

const { createSupersededTracker, removeStamped, stamp } = require('../../src/renderer/ui/components/chat/superseded');
const { createTranscriptPruner } = require('../../src/renderer/ui/components/TranscriptPruner');

function textEntry(messagesEl, text) {
  const el = document.createElement('div');
  el.className = 'chat-msg chat-msg-assistant';
  el.dataset.serializable = '1';
  el.innerHTML = `<div class="chat-msg-content"><p>${text}</p></div>`;
  messagesEl.appendChild(el);
  return el;
}

function thinkingEntry(messagesEl) {
  const el = document.createElement('div');
  el.className = 'chat-thinking';
  messagesEl.appendChild(el);
  return el;
}

function toolCard(id) {
  const el = document.createElement('div');
  el.className = 'chat-tool-card';
  el.dataset.toolUseId = id;
  return el;
}

function toolGroup(messagesEl, cards) {
  const group = document.createElement('div');
  group.className = 'chat-tool-group';
  group.innerHTML = `<div class="chat-tool-group-header"><span class="chat-tool-group-badge">×${cards.length}</span></div><div class="chat-tool-group-items"></div>`;
  for (const card of cards) group.querySelector('.chat-tool-group-items').appendChild(card);
  messagesEl.appendChild(group);
  return group;
}

const assistant = (uuid, content, extra = {}) => ({ type: 'assistant', uuid, message: { role: 'assistant', content }, ...extra });
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id) => ({ type: 'tool_use', id, name: 'Bash', input: {} });
const toolResults = (uuid, ...ids) => ({
  type: 'user', uuid,
  message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'out' })) },
});

describe('removeStamped', () => {
  let messagesEl;
  beforeEach(() => {
    messagesEl = document.createElement('div');
    document.body.appendChild(messagesEl);
  });
  afterEach(() => messagesEl.remove());

  test('removes the stamped entries and nothing else', () => {
    const kept = textEntry(messagesEl, 'kept');
    const gone = textEntry(messagesEl, 'gone');
    stamp(kept, 'k');
    stamp(gone, 'g');

    expect(removeStamped(messagesEl, new Set(['g']))).toBe('changed');
    expect(gone.isConnected).toBe(false);
    expect(kept.isConnected).toBe(true);
    // Twice is a no-op, as is an uuid nothing carries
    expect(removeStamped(messagesEl, new Set(['g', 'nobody']))).toBeNull();
  });

  test('an element answers to every uuid it was stamped with', () => {
    const card = toolCard('t1');
    messagesEl.appendChild(card);
    stamp(card, 'call');
    stamp(card, 'result');
    stamp(card, 'result');
    expect(card.getAttribute('data-sdk-uuids')).toBe('call result');

    removeStamped(messagesEl, new Set(['result']));
    expect(card.isConnected).toBe(false);
  });

  test('a tool group keeps its count, becomes its last card, or goes', () => {
    const [a, b, c] = ['t1', 't2', 't3'].map(toolCard);
    const group = toolGroup(messagesEl, [a, b, c]);
    stamp(a, 'x');
    removeStamped(messagesEl, new Set(['x']));
    expect(group.querySelector('.chat-tool-group-badge').textContent).toBe('×2');

    stamp(b, 'y');
    removeStamped(messagesEl, new Set(['y']));
    // One call left is drawn as the lone card appendToolCard would have drawn
    expect(group.isConnected).toBe(false);
    expect(c.parentNode).toBe(messagesEl);

    const [d, e] = ['t4', 't5'].map(toolCard);
    const second = toolGroup(messagesEl, [d, e]);
    stamp(d, 'z');
    stamp(e, 'z');
    removeStamped(messagesEl, new Set(['z']));
    expect(second.isConnected).toBe(false);
  });

  test('a stored entry can be dropped whole', () => {
    const entry = textEntry(messagesEl, 'stored');
    entry.remove();
    stamp(entry, 'g');
    expect(removeStamped(entry, new Set(['g']), { includeRoot: true })).toBe('drop');

    const group = toolGroup(messagesEl, [toolCard('t1')]);
    group.remove();
    stamp(group.querySelector('.chat-tool-card'), 'g');
    expect(removeStamped(group, new Set(['g']), { includeRoot: true })).toBe('drop');
  });
});

describe('createSupersededTracker', () => {
  let messagesEl, tracker;
  beforeEach(() => {
    messagesEl = document.createElement('div');
    document.body.appendChild(messagesEl);
    tracker = createSupersededTracker({ messagesEl });
  });
  afterEach(() => {
    tracker.destroy();
    messagesEl.remove();
  });

  /** One streamed block and its frame, the way the CLI sends them. */
  function streamText(uuid, t, extra) {
    const el = textEntry(messagesEl, t);
    tracker.noteEntry('text', el);
    tracker.onFrame(assistant(uuid, [text(t)], extra));
    return el;
  }

  function streamTool(uuid, id, extra) {
    const card = toolCard(id);
    messagesEl.appendChild(card);
    tracker.noteEntry('tool', card, id);
    tracker.onFrame(assistant(uuid, [toolUse(id)], extra));
    return card;
  }

  test('a refused attempt, its tool card and its result go when the replacement arrives', () => {
    const before = streamText('a0', 'earlier turn');
    const refused = streamText('a1', 'refused answer');
    const thinking = thinkingEntry(messagesEl);
    tracker.noteEntry('thinking', thinking);
    tracker.onFrame(assistant('a2', [{ type: 'thinking', thinking: '...' }]));
    const card = streamTool('a3', 't1');
    tracker.onFrame(toolResults('r1', 't1'));

    const replacement = streamText('b1', 'fallback answer', { supersedes: ['a1', 'a2', 'a3', 'r1'] });

    expect(refused.isConnected).toBe(false);
    expect(thinking.isConnected).toBe(false);
    expect(card.isConnected).toBe(false);
    expect(before.isConnected).toBe(true);
    expect(replacement.isConnected).toBe(true);
    expect(replacement.getAttribute('data-sdk-uuids')).toBe('b1');
  });

  test("a failure frame claims its banner, not a text entry", () => {
    const pendingText = textEntry(messagesEl, 'streaming');
    tracker.noteEntry('text', pendingText);
    const banner = document.createElement('div');
    banner.className = 'chat-error';
    messagesEl.appendChild(banner);
    tracker.noteEntry('error', banner);
    tracker.onFrame(assistant('e1', [text('refused')], { error: 'invalid_request' }));
    expect(banner.getAttribute('data-sdk-uuids')).toBe('e1');
    expect(pendingText.hasAttribute('data-sdk-uuids')).toBe(false);

    tracker.onFrame(assistant('t1', [text('streaming')]));
    tracker.onFrame(assistant('b1', [], { supersedes: ['e1'] }));
    expect(banner.isConnected).toBe(false);
    expect(pendingText.isConnected).toBe(true);
  });

  test('the notice that names the same messages again changes nothing', () => {
    const refused = streamText('a1', 'refused answer');
    const replacement = streamText('b1', 'fallback answer', { supersedes: ['a1'] });
    expect(refused.isConnected).toBe(false);

    const html = messagesEl.innerHTML;
    tracker.onFrame({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['a1'] });
    expect(messagesEl.innerHTML).toBe(html);
    expect(replacement.isConnected).toBe(true);
  });

  test('the notice alone is enough when the replacement carried no supersedes', () => {
    const refused = streamText('a1', 'refused answer');
    streamText('b1', 'fallback answer');
    tracker.onFrame({ type: 'result', subtype: 'success' });
    tracker.onFrame({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['a1'] });
    expect(refused.isConnected).toBe(false);
  });

  test("a dropped response's unsent tool card goes with the rest of it", () => {
    const said = streamText('a1', 'let me run this');
    // The call whose input could not be parsed: drawn, never sent as a frame
    const broken = toolCard('t-broken');
    messagesEl.appendChild(broken);
    tracker.noteEntry('tool', broken, 't-broken');

    const retry = streamText('b1', 'let me run this', { supersedes: ['a1'] });

    expect(said.isConnected).toBe(false);
    expect(broken.isConnected).toBe(false);
    expect(retry.isConnected).toBe(true);
  });

  test('the replacement claims its own entry, not an older unclaimed one', () => {
    // A partial the CLI never sent a frame for, then the replacement's block
    const partial = textEntry(messagesEl, 'partial');
    tracker.noteEntry('text', partial);
    const replacement = streamText('b1', 'replacement', { supersedes: ['a1'] });
    expect(partial.isConnected).toBe(false);
    expect(replacement.isConnected).toBe(true);
  });

  test('a finished turn leaves nothing a later replacement could take', () => {
    const unclaimed = toolCard('t-old');
    messagesEl.appendChild(unclaimed);
    tracker.noteEntry('tool', unclaimed, 't-old');
    tracker.onFrame({ type: 'result', subtype: 'success' });

    streamText('a1', 'next turn');
    streamText('b1', 'replacement', { supersedes: ['a1'] });
    expect(unclaimed.isConnected).toBe(true);
  });

  test("a subagent's frame neither claims nor removes", () => {
    const main = streamText('a1', 'main');
    tracker.onFrame(assistant('s1', [text('sub')], { parent_tool_use_id: 't9', supersedes: ['a1'] }));
    expect(main.isConnected).toBe(true);
  });

  test('entries the pruner holds are removed from its stores', () => {
    const editStored = jest.fn(() => 1);
    const withPruner = createSupersededTracker({ messagesEl, getPruner: () => ({ editStored }) });
    withPruner.onFrame(assistant('b1', [text('x')], { supersedes: ['a1', 'a2'] }));

    expect(editStored).toHaveBeenCalledTimes(1);
    const [edit, options] = editStored.mock.calls[0];
    expect(options).toEqual({ mentions: ['a1', 'a2'] });
    const stored = textEntry(messagesEl, 'stored');
    stored.remove();
    stamp(stored, 'a2');
    expect(edit(stored)).toBe('drop');
  });
});

describe('with a real pruner', () => {
  let messagesEl, pruner, tracker;

  beforeEach(() => {
    messagesEl = document.createElement('div');
    document.body.appendChild(messagesEl);
    pruner = createTranscriptPruner({
      messagesEl,
      isPinnedToBottom: () => true,
      translate: (_k, vars) => `older ${vars?.count ?? ''}`,
      cap: 10,
      floor: 4,
      serializeAfter: 2,
      canSerialize: (el) => el.dataset?.serializable === '1',
    });
    tracker = createSupersededTracker({ messagesEl, getPruner: () => pruner });
  });

  afterEach(() => {
    pruner.destroy();
    messagesEl.remove();
  });

  test('detached and flattened entries are taken back as well', () => {
    for (let i = 0; i < 12; i++) {
      const el = textEntry(messagesEl, `turn ${i}`);
      tracker.noteEntry('text', el);
      tracker.onFrame(assistant(`a${i}`, [text(`turn ${i}`)]));
    }
    pruner.prune();
    expect(pruner.prunedCount).toBe(8);
    expect(pruner.flattenedCount).toBe(6);

    // a0 is flattened markup, a6 a detached node, a10 still mounted
    tracker.onFrame(assistant('b1', [], { supersedes: ['a0', 'a6', 'a10'] }));

    expect(pruner.prunedCount).toBe(6);
    expect(pruner.markerEl.textContent).toBe('older 6');
    pruner.mountAll();
    const turns = Array.from(messagesEl.querySelectorAll('.chat-msg-content p')).map((p) => p.textContent);
    expect(turns).toEqual(['turn 1', 'turn 2', 'turn 3', 'turn 4', 'turn 5', 'turn 7', 'turn 8', 'turn 9', 'turn 11']);
  });
});
