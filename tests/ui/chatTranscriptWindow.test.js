/**
 * The transcript's window over a laid-out pane: it follows the stream while the
 * pruner makes room for it, and pages read from disk keep their place.
 */
let seq = 0;
Object.defineProperty(global, 'crypto', { value: { ...(global.crypto || {}), randomUUID: () => `window-${++seq}` }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const ROW = 100, VIEW = 400;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let view, wrapper, box, top, listeners, saved;

// One page (400) and the start of a second
const total = 500;
const history = Array.from({ length: total }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', type: 'text', uuid: `m${i}`, text: `message ${i}` }));
const shown = () => [...box.querySelectorAll('[data-message-uuid^="m"]')].map((el) => Number(el.dataset.messageUuid.slice(1)));
const scroll = () => box.dispatchEvent(new Event('scroll'));
const gap = () => box.scrollHeight - box.scrollTop - VIEW;
/** A browser tells of every scroll it makes, jsdom of none: told until nothing moves any more, however slow the machine. */
async function settled() {
  const state = () => `${box.scrollHeight}|${box.scrollTop}|${shown().join()}`;
  for (let i = 0, same = 0, last = ''; i < 200 && same < 5; i++) {
    scroll(); await wait(20);
    same = state() === last && shown().includes(total - 1) ? same + 1 : 0;
    last = state();
  }
}

beforeEach(async () => {
  jest.resetModules();
  listeners = {};
  const ns = (name) => new Proxy({}, { get: (_t, method) => (...args) => {
    if (String(method).startsWith('on')) { listeners[`${name}.${method}`] = args[0]; return () => {}; }
    if (method === 'loadHistory') return Promise.resolve({ success: true, messages: history.slice(-args[0].limit), truncated: args[0].limit < total, total });
    return Promise.resolve({ success: true, messages: [] });
  } });
  window.electron_api = new Proxy({}, { get: (_t, name) => ns(name) });
  document.body.innerHTML = '<div id="w"></div>';
  wrapper = document.getElementById('w');
  // Every direct child of the transcript is one row
  saved = ['offsetTop', 'offsetHeight'].map((k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)]);
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get() { return this.parentElement ? [...this.parentElement.children].indexOf(this) * ROW : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => ROW });
  const { createChatView } = require('../../src/renderer/ui/components/ChatView');
  view = createChatView(wrapper, { id: 'p1', name: 'T', path: '/tmp/t' }, { resumeSessionId: 'old', onForkSession: () => {} });
  box = wrapper.querySelector('.chat-messages');
  top = 0;
  const max = () => Math.max(0, box.children.length * ROW - VIEW);
  Object.defineProperties(box, {
    clientHeight: { get: () => VIEW },
    scrollHeight: { get: () => box.children.length * ROW },
    scrollTop: { get: () => (top = Math.min(top, max())), set: (v) => { top = Math.min(Math.max(v, 0), max()); } },
  });
  for (let i = 0; i < 100 && !box.querySelector('.chat-history-divider'); i++) await wait(20);
  await settled();
}, 20000);

afterEach(() => {
  view?.destroy();
  for (const [k, d] of saved) Object.defineProperty(HTMLElement.prototype, k, d);
});

test('a prune that takes out as much as the stream added is not the user scrolling up', async () => {
  expect(gap()).toBe(0);
  const add = () => { const el = document.createElement('div'); el.className = 'chat-tool-card'; box.appendChild(el); };
  const before = box.scrollHeight;
  add();
  await wait(30); // pruned at the top, the view placed one row higher
  while (box.scrollHeight < before) add();
  scroll(); await wait(10); scroll(); await wait(50);
  expect(wrapper.querySelector('.chat-scroll-to-bottom').style.display).toBe('none');
  expect(gap()).toBe(0);
  expect(box.querySelector('.chat-pruned-bottom')).toBeNull();
});

test('scrolling up still stops following', async () => {
  box.scrollTop -= 250; scroll();
  box.appendChild(document.createElement('div'));
  await wait(50); scroll(); await wait(50);
  expect(gap()).toBeGreaterThan(50);
});

test('pages read from disk stay in order all the way up and back down', async () => {
  const errors = [];
  const onError = (e) => errors.push(e.message);
  window.addEventListener('error', onError);
  const seen = new Set();
  const check = () => { const now = shown(); now.forEach((n) => seen.add(n)); expect(now).toEqual([...now].sort((a, b) => a - b)); };
  for (let i = 0; i < 300 && (box.scrollTop > 0 || box.querySelector('.chat-history-top')); i++) { box.scrollTop -= 700; scroll(); await wait(2); check(); }
  expect(seen.size).toBe(total / 2);
  for (let i = 0; i < 300 && (gap() > 0 || box.querySelector('.chat-pruned-bottom')); i++) { box.scrollTop += 700; scroll(); await wait(2); check(); }
  expect(shown().pop()).toBe(total - 1);
  window.removeEventListener('error', onError);
  expect(errors).toEqual([]);
}, 20000);

test('a page read while the search is open leaves everything mounted for it', async () => {
  wrapper.querySelector('.chat-search-btn').click();
  box.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -1 }));
  box.scrollTop = 0; scroll();
  for (let i = 0; i < 100 && box.querySelector('.chat-history-top'); i++) await wait(20);
  await wait(100); // past the prune a resume would have scheduled
  expect(wrapper.querySelector('.chat-search').hidden).toBe(false);
  expect(shown()).toHaveLength(total / 2);
}, 20000);
