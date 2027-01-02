/**
 * Find-in-conversation, lifted out of ChatView and covered for the first time.
 *
 * jsdom reports `offsetParent` as null for everything and has no
 * `scrollIntoView`, and the subject reads both — so the fixture models them
 * rather than stubbing the subject. `offsetParent` returning null is exactly
 * how the real code recognises a collapsed tool card, which is behaviour
 * worth testing, not worth bypassing.
 */

const { createTranscriptSearch } = require('../../src/renderer/ui/components/chat/transcriptSearch');

let restoreOffsetParent;

beforeAll(() => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      if (this.hidden || this.style.display === 'none') return null;
      return document.body;
    },
  });
  HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  restoreOffsetParent = () => {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, 'offsetParent', descriptor);
  };
});

afterAll(() => restoreOffsetParent());

function mount(transcriptHtml, { getHistory, onJump } = {}) {
  const chatView = document.createElement('div');
  chatView.className = 'chat-view';
  chatView.innerHTML = `
    <div class="chat-tabbar"><button class="chat-tab" data-tab="conversation"></button></div>
    <div class="chat-search" hidden>
      <input class="chat-search-input" />
      <span class="chat-search-count"></span>
      <button class="chat-search-prev"></button>
      <button class="chat-search-next"></button>
      <button class="chat-search-close"></button>
    </div>
    <button class="chat-search-btn"></button>
    <div class="chat-messages">${transcriptHtml}</div>
    <textarea class="chat-input"></textarea>
  `;
  document.body.appendChild(chatView);

  const messagesEl = chatView.querySelector('.chat-messages');
  const pruner = {
    suspend: jest.fn(),
    resume: jest.fn(),
    mountAll: jest.fn(),
  };
  const search = createTranscriptSearch({
    chatView,
    messagesEl,
    tabbarEl: chatView.querySelector('.chat-tabbar'),
    getInputEl: () => chatView.querySelector('.chat-input'),
    getPruner: () => pruner,
    getHistory,
    onJump,
  });

  return {
    search,
    chatView,
    messagesEl,
    pruner,
    input: chatView.querySelector('.chat-search-input'),
    count: () => chatView.querySelector('.chat-search-count').textContent,
    bar: chatView.querySelector('.chat-search'),
    marks: () => Array.from(messagesEl.querySelectorAll('mark.chat-search-hit')),
    current: () => messagesEl.querySelector('mark.chat-search-hit.current'),
    type(value) {
      this.input.value = value;
      this.input.dispatchEvent(new Event('input'));
      jest.advanceTimersByTime(200); // the 180ms debounce
    },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  document.querySelectorAll('.chat-view').forEach((el) => el.remove());
});

describe('transcript search', () => {
  test('wraps every match and counts them', () => {
    const f = mount('<div>alpha beta alpha</div><div>ALPHA again</div>');
    f.search.open();
    f.type('alpha');

    expect(f.marks()).toHaveLength(3);
    expect(f.count()).toBe('1/3');
  });

  test('matching is case-insensitive but the original text is preserved', () => {
    const f = mount('<div>Alpha and ALPHA</div>');
    f.search.open();
    f.type('alpha');

    expect(f.marks().map((m) => m.textContent)).toEqual(['Alpha', 'ALPHA']);
  });

  test('a one-character needle is ignored', () => {
    const f = mount('<div>aaaa</div>');
    f.search.open();
    f.type('a');

    expect(f.marks()).toHaveLength(0);
    expect(f.count()).toBe('');
  });

  test('reports no results without marking anything', () => {
    const f = mount('<div>alpha</div>');
    f.search.open();
    f.type('zzz');

    expect(f.marks()).toHaveLength(0);
    expect(f.bar.classList.contains('no-results')).toBe(true);
  });

  test('skips text inside a collapsed card, which cannot be scrolled to', () => {
    const f = mount('<div>alpha</div><div style="display:none"><span>alpha</span></div>');
    f.search.open();
    f.type('alpha');

    // Counting the hidden one would inflate the counter past what the reader
    // can ever reach with next/prev.
    expect(f.marks()).toHaveLength(1);
    expect(f.count()).toBe('1/1');
  });

  test('skips a hidden panel and script text', () => {
    const f = mount('<div hidden>alpha</div><script>var alpha = 1;</script><div>alpha</div>');
    f.search.open();
    f.type('alpha');

    expect(f.marks()).toHaveLength(1);
  });

  test('next and previous wrap around the hits', () => {
    const f = mount('<div>alpha alpha alpha</div>');
    f.search.open();
    f.type('alpha');
    const next = f.chatView.querySelector('.chat-search-next');
    const prev = f.chatView.querySelector('.chat-search-prev');

    expect(f.count()).toBe('1/3');
    next.click(); expect(f.count()).toBe('2/3');
    next.click(); expect(f.count()).toBe('3/3');
    next.click(); expect(f.count()).toBe('1/3');
    prev.click(); expect(f.count()).toBe('3/3');
  });

  test('only one hit is current at a time', () => {
    const f = mount('<div>alpha alpha</div>');
    f.search.open();
    f.type('alpha');
    f.chatView.querySelector('.chat-search-next').click();

    expect(f.messagesEl.querySelectorAll('mark.current')).toHaveLength(1);
    expect(f.current().textContent).toBe('alpha');
  });

  test('closing restores the transcript text exactly', () => {
    const f = mount('<div>alpha beta alpha</div>');
    const before = f.messagesEl.innerHTML;

    f.search.open();
    f.type('alpha');
    expect(f.messagesEl.innerHTML).not.toBe(before);

    f.search.close();

    // Unwrapped and re-normalised: no leftover marks, and no text node split
    // where a mark used to be.
    expect(f.messagesEl.innerHTML).toBe(before);
    expect(f.messagesEl.firstChild.childNodes).toHaveLength(1);
  });

  test('the pruner is suspended and fully mounted for the bar\'s lifetime', () => {
    const f = mount('<div>alpha</div>');

    f.search.open();
    // Search walks the mounted tree, so anything the pruner detached has to be
    // back before it runs, or matches in older messages silently do not exist.
    expect(f.pruner.suspend).toHaveBeenCalled();
    expect(f.pruner.mountAll).toHaveBeenCalled();
    expect(f.pruner.resume).not.toHaveBeenCalled();

    f.search.close();
    expect(f.pruner.resume).toHaveBeenCalled();
  });

  test('closing twice is harmless', () => {
    const f = mount('<div>alpha</div>');
    f.search.open();
    f.search.close();
    f.search.close();
    expect(f.pruner.resume).toHaveBeenCalledTimes(1);
  });

  test('navigation re-runs the search when streaming detached the marks', () => {
    const f = mount('<div id="a">alpha</div><div id="b">alpha</div>');
    f.search.open();
    f.type('alpha');
    expect(f.count()).toBe('1/2');

    // What streaming does: replace a message node, orphaning the mark inside.
    f.messagesEl.querySelector('#b').innerHTML = 'alpha rewritten';

    f.chatView.querySelector('.chat-search-next').click();

    // The stale hit was noticed and the search re-ran rather than focusing a
    // mark that is no longer in the document. The re-run keeps the reader's
    // place, then the requested step is applied on top of it.
    expect(f.marks()).toHaveLength(2);
    expect(f.marks().every((m) => m.isConnected)).toBe(true);
    expect(f.count()).toBe('2/2');
  });

  test('Escape in the field closes the bar', () => {
    const f = mount('<div>alpha</div>');
    f.search.open();
    f.type('alpha');

    f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(f.bar.hidden).toBe(true);
    expect(f.marks()).toHaveLength(0);
  });

  test('Enter navigates once the query has settled', () => {
    const f = mount('<div>alpha alpha</div>');
    f.search.open();
    f.type('alpha');

    f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(f.count()).toBe('2/2');

    f.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    expect(f.count()).toBe('1/2');
  });

  test('destroy releases the global shortcut listener', () => {
    const f = mount('<div>alpha</div>');
    f.search.destroy();
    f.chatView.remove();

    // Nothing left bound to document that reaches a detached pane.
    expect(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }));
    }).not.toThrow();
  });
});

// Where a result of the search across conversations lands: the same bar, on
// words in any order and whatever their accents, and on the message picked.
describe('a passage found by the search across conversations', () => {
  const msg = (text, attrs = '') => `<div class="chat-msg" ${attrs}><div class="chat-msg-content">${text}</div></div>`;
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

  /** A resumed conversation: `pages` is what each request for older history brings. */
  function history(pages) {
    const asked = [];
    let f = null;
    return {
      asked,
      attach(fixture) { f = fixture; },
      getHistory: () => ({
        ready: Promise.resolve(),
        older: async (count) => {
          asked.push(count);
          const html = pages.shift();
          if (html === undefined) return false;
          f.messagesEl.insertAdjacentHTML('afterbegin', html);
          return true;
        },
      }),
    };
  }

  test('marks each word in the messages that hold them all, and goes to the one picked', async () => {
    const f = mount([
      msg('the retry key', 'data-prompt-uuid="u1"'),
      msg('a key alone'),
      msg('Clé de <b>RETRY</b> : une key', 'data-sdk-uuids="a1 a2"'),
    ].join(''));
    expect(await f.search.reveal({ query: 'key retry', uuid: 'a2' })).toBe(true);
    expect(f.bar.hidden).toBe(false);
    expect(f.input.value).toBe('key retry');
    expect(f.marks().map((m) => m.textContent)).toEqual(['retry', 'key', 'RETRY', 'key']);
    expect(f.current().textContent).toBe('RETRY');
    expect(f.count()).toBe('3/4');
  });

  test('accents do not count, and the text is left as it is written', async () => {
    const f = mount(msg('Décidé : la clé', 'data-message-uuid="a1"'));
    await f.search.reveal({ query: 'decide "la cle"', uuid: 'a1' });
    expect(f.marks().map((m) => m.textContent)).toEqual(['Décidé', 'la clé']);
    f.search.close();
    expect(f.messagesEl.textContent).toBe('Décidé : la clé');
  });

  test('a message whose id is not on it is known by its own words, markdown aside', async () => {
    const f = mount(msg('we keep the old table') + msg('then use the webhook retry twice'));
    expect(await f.search.reveal({ query: 'webhook', uuid: 'not-drawn', near: 'use the `webhook` **retry**' })).toBe(true);
    expect(f.current().textContent).toBe('webhook');
  });

  // It was carried back to the last message: the chat follows the tail until
  // told otherwise, and the marks change the layout it judges a scroll by.
  test('the chat is told before the view is moved, so it stops following the last message', async () => {
    const order = [];
    const scrolled = jest.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => order.push('scroll'));
    const f = mount(msg('webhook', 'data-prompt-uuid="u1"') + msg('later'), { onJump: () => order.push('jump') });
    await f.search.reveal({ query: 'webhook', uuid: 'u1' });
    expect(order).toEqual(['jump', 'scroll']);
    scrolled.mockRestore();
  });

  test('further up than the first page, older pages are brought in until it is there', async () => {
    const h = history([msg('something else'), msg('the webhook', 'data-prompt-uuid="u1"')]);
    const f = mount(msg('webhook, the latest'), h);
    h.attach(f);
    expect(await f.search.reveal({ query: 'webhook', uuid: 'u1' })).toBe(true);
    expect(h.asked).toEqual([1, 2]);
    expect(f.current().closest('.chat-msg').dataset.promptUuid).toBe('u1');
  });

  test('further still, the bar says so rather than landing on another match', async () => {
    const h = history([msg('a'), msg('b'), msg('c'), msg('never asked for')]);
    const f = mount(msg('webhook, the latest'), h);
    h.attach(f);
    expect(await f.search.reveal({ query: 'webhook', uuid: 'u1' })).toBe(false);
    expect(h.asked).toEqual([1, 2, 4]);
    expect(f.count()).toBe('Further up');
    expect(f.current()).toBeNull();
    // The matches there are can still be gone through
    f.chatView.querySelector('.chat-search-next').click();
    expect(f.count()).toBe('1/1');
  });

  test('closing the bar while it is looked for leaves everything as it was', async () => {
    let release;
    const f = mount(msg('webhook', 'data-prompt-uuid="u1"'), { getHistory: () => ({ ready: new Promise((resolve) => { release = resolve; }), older: async () => false }) });
    const revealed = f.search.reveal({ query: 'webhook', uuid: 'u1' });
    f.search.close();
    release();
    expect(await revealed).toBe(false);
    expect(f.marks()).toHaveLength(0);
    expect(f.bar.hidden).toBe(true);
  });

  test('a history that never comes does not hold the bar for ever', async () => {
    const f = mount(msg('webhook', 'data-prompt-uuid="u1"'), { getHistory: () => ({ ready: new Promise(() => {}), older: async () => false }) });
    const revealed = f.search.reveal({ query: 'webhook', uuid: 'u1' });
    jest.advanceTimersByTime(20000);
    await settle();
    expect(await revealed).toBe(true);
  });

  test('typing in the bar makes it the plain find bar again', async () => {
    const f = mount(msg('retry key') + msg('key retry', 'data-prompt-uuid="u1"'));
    await f.search.reveal({ query: 'key retry', uuid: 'u1' });
    f.type('key retry');
    expect(f.marks().map((m) => m.textContent)).toEqual(['key retry']);
  });

  test('the composer gets the focus back only when a message is being written', async () => {
    const f = mount(msg('webhook', 'data-prompt-uuid="u1"'));
    await f.search.reveal({ query: 'webhook', uuid: 'u1' });
    expect(document.activeElement).toBe(f.input);

    const composer = f.chatView.querySelector('.chat-input');
    composer.value = 'half a message';
    const revealed = f.search.reveal({ query: 'webhook', uuid: 'u1' });
    composer.focus();
    await revealed;
    expect(document.activeElement).toBe(composer);
  });

  test('Ctrl+Shift+F is not this bar\'s', () => {
    const f = mount(msg('webhook'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(f.bar.hidden).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    expect(f.bar.hidden).toBe(false);
  });
});
