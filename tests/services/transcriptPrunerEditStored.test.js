/**
 * `TranscriptPruner.editStored`: changing or dropping entries that are not
 * mounted, in `above` (nodes and flattened markup alike) and in `below`.
 */

const { createTranscriptPruner } = require('../../src/renderer/ui/components/TranscriptPruner');

const ENTRY_H = 100;
const VIEW_H = 500;

function entry(i) {
  const el = document.createElement('div');
  el.className = 'chat-msg';
  el.dataset.i = String(i);
  el.dataset.serializable = '1';
  el.innerHTML = `<p>entry ${i}</p>`;
  Object.defineProperty(el, 'offsetHeight', { value: ENTRY_H, configurable: true });
  Object.defineProperty(el, 'offsetTop', {
    configurable: true,
    get() {
      const parent = el.parentNode;
      return parent ? Array.prototype.indexOf.call(parent.children, el) * ENTRY_H : 0;
    },
  });
  return el;
}

function layout(messagesEl, scrollTop) {
  Object.defineProperty(messagesEl, 'clientHeight', { value: VIEW_H, configurable: true });
  Object.defineProperty(messagesEl, 'scrollHeight', {
    configurable: true,
    get() { return messagesEl.children.length * ENTRY_H; },
  });
  Object.defineProperty(messagesEl, 'scrollTop', { value: scrollTop, writable: true, configurable: true });
}

describe('TranscriptPruner.editStored', () => {
  let messagesEl, pruner;

  beforeEach(() => {
    messagesEl = document.createElement('div');
    document.body.appendChild(messagesEl);
    pruner = createTranscriptPruner({
      messagesEl,
      isPinnedToBottom: () => false,
      translate: (key, vars) => `${key} ${vars?.count ?? ''}`,
      minMounted: 5,
      serializeAfter: 10,
      canSerialize: (el) => el.dataset?.serializable === '1',
    });
    // Reader parked over entry 50: both stores fill, the far side of
    // `above` as markup.
    for (let i = 0; i < 100; i++) messagesEl.appendChild(entry(i));
    layout(messagesEl, 5000);
    pruner.prune();
  });

  afterEach(() => {
    pruner.destroy();
    messagesEl.remove();
  });

  const allIds = () => {
    pruner.mountAll();
    return Array.from(messagesEl.querySelectorAll('.chat-msg')).map((el) => Number(el.dataset.i));
  };

  test('drops entries from both stores and from flattened markup', () => {
    expect(pruner.flattenedCount).toBeGreaterThan(0);
    const above = pruner.prunedCount;
    const below = pruner.prunedBelowCount;

    const gone = new Set([0, 30, 90]);
    const touched = pruner.editStored((el) => (gone.has(Number(el.dataset.i)) ? 'drop' : null));

    expect(touched).toBe(3);
    expect(pruner.prunedCount).toBe(above - 2);
    expect(pruner.prunedBelowCount).toBe(below - 1);
    expect(pruner.markerEl.textContent).toBe(`chat.olderMessages ${above - 2}`);
    expect(pruner.bottomMarkerEl.textContent).toBe(`chat.newerMessages ${below - 1}`);
    expect(allIds()).toEqual(Array.from({ length: 100 }, (_, i) => i).filter((i) => !gone.has(i)));
  });

  test('a change to a flattened entry is kept as markup', () => {
    const flattened = pruner.flattenedCount;
    pruner.editStored((el) => {
      if (el.dataset.i !== '0') return null;
      el.querySelector('p').textContent = 'edited';
      return 'changed';
    });
    expect(pruner.flattenedCount).toBe(flattened);
    pruner.mountAll();
    expect(messagesEl.querySelector('[data-i="0"] p').textContent).toBe('edited');
  });

  test('flattened markup that mentions none of the strings is not even parsed', () => {
    const seen = [];
    pruner.editStored((el) => { seen.push(Number(el.dataset.i)); return null; }, { mentions: ['data-i="3"'] });
    // The flattened entries are 0..28; of those only entry 3 was rebuilt. The
    // stored nodes are always handed over.
    expect(seen.filter((i) => i < 29)).toEqual([3]);
    expect(seen.length).toBe(1 + (pruner.prunedCount - pruner.flattenedCount) + pruner.prunedBelowCount);
  });

  test('nothing to do changes nothing', () => {
    const above = pruner.prunedCount;
    expect(pruner.editStored(() => null)).toBe(0);
    expect(pruner.prunedCount).toBe(above);
  });
});
