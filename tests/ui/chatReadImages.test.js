/**
 * `chatOpenReadImages`: the card of an image Claude reads opens on its own, as
 * it answers or, replayed from the transcript, once it nears the screen. Off,
 * which is the default, nothing opens without a click.
 */

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `read-img-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const flush = () => new Promise(r => setTimeout(r, 0));
const PNG = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }];
const listeners = {};
let wrapper, view;

async function mount({ on, reads = [] }) {
  jest.resetModules();
  const messages = [{ role: 'user', text: 'look', uuid: 'u-0' }];
  reads.forEach(([file, isError], i) => messages.push(
    { role: 'assistant', type: 'tool_use', toolName: 'Read', toolInput: { file_path: file }, toolUseId: `old_${i}` },
    { role: 'tool_result', toolUseId: `old_${i}`, output: isError ? 'File does not exist.' : '', isError },
  ));
  window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_u, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
      if (ns === 'chat' && method === 'loadHistory') return Promise.resolve({ success: true, total: null, truncated: false, contextTokens: 0, messages });
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
  if (on !== undefined) require('../../src/renderer/state/settings.state').settingsState.setProp('chatOpenReadImages', on);
  document.body.innerHTML = '';
  wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  view = require('../../src/renderer/ui/components/ChatView')
    .createChatView(wrapper, { id: 'p1', name: 'Test', path: 'C:\\proj' }, { resumeSessionId: 's' });
  await flush();
  await flush();
}

const card = (id) => wrapper.querySelector(`.chat-tool-card[data-tool-use-id="${id}"]`);
const shown = (id) => card(id).classList.contains('expanded') && !!card(id).querySelector('.chat-inline-img');
const emit = (message) => listeners.onMessage({ sessionId: view.getSessionId(), message });

async function turn() {
  view.sendMessage('again');
  await flush();
  await flush();
}

function call(id, file, index = 0) {
  const stream = (event) => emit({ type: 'stream_event', event });
  stream({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'Read' } });
  stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: file }) } });
  stream({ type: 'content_block_stop', index });
}

async function answer(id, content = PNG, is_error = false) {
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
  await flush();
}

afterEach(() => {
  delete global.IntersectionObserver;
  try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  view = null;
});

test('off by default: a click opens the image, live and replayed', async () => {
  await mount({ reads: [['C:\\proj\\old.png']] });
  expect(card('old_0').querySelector('.chat-tool-content')).toBeNull();
  await turn();
  call('live', 'C:\\proj\\a.png');
  await answer('live');
  expect(card('live').querySelector('.chat-tool-content')).toBeNull();
});

test('a live Read shows its image as it answers, once', async () => {
  await mount({ on: true });
  await turn();
  call('live', 'C:\\proj\\a.PNG');
  expect(card('live').classList.contains('expanded')).toBe(false);
  await answer('live');
  expect(card('live').querySelector('.chat-inline-img').src).toBe('data:image/png;base64,QUJD');
  expect(card('live').querySelectorAll('.chat-tool-content')).toHaveLength(1);

  card('live').click();
  expect(card('live').classList.contains('expanded')).toBe(false);
});

test('a text file, a failed Read and a card the user closed stay closed', async () => {
  await mount({ on: true });
  await turn();
  call('text', 'C:\\proj\\a.js');
  await answer('text', 'const a = 1;');
  call('failed', 'C:\\proj\\gone.png', 1);
  await answer('failed', 'File does not exist.', true);
  call('closed', 'C:\\proj\\b.png', 2);
  card('closed').click();
  await flush();
  card('closed').click();
  await answer('closed');
  for (const id of ['text', 'failed', 'closed']) expect(card(id).classList.contains('expanded')).toBe(false);
});

test('the group made around it is open, and one the user folds stays folded for a text file', async () => {
  await mount({ on: true });
  await turn();
  call('one', 'C:\\proj\\a.png');
  await answer('one');
  call('two', 'C:\\proj\\a.js', 1);
  const group = card('one').closest('.chat-tool-group');
  expect(group.classList.contains('open')).toBe(true);
  expect(shown('one')).toBe(true);

  group.querySelector('.chat-tool-group-header').click();
  expect(group.classList.contains('open')).toBe(false);
  await answer('two', 'const a = 1;');
  expect(group.classList.contains('open')).toBe(false);
  call('three', 'C:\\proj\\c.png', 2);
  await answer('three');
  expect(group.classList.contains('open')).toBe(true);
  expect(shown('three')).toBe(true);
});

test('a replayed Read opens only once it nears the screen', async () => {
  const observed = new Set();
  let seen;
  global.IntersectionObserver = class {
    constructor(callback, options) {
      this.mine = options?.rootMargin === '600px 0px';
      if (this.mine) seen = (target) => callback([{ isIntersecting: true, target }]);
    }
    observe(el) { if (this.mine) observed.add(el); }
    unobserve(el) { if (this.mine) observed.delete(el); }
    disconnect() { if (this.mine) observed.clear(); }
  };
  await mount({ on: true, reads: [['C:\\proj\\a.png'], ['C:\\proj\\b.js'], ['C:\\proj\\gone.png', true], ['C:\\proj\\c.webp']] });
  expect([...observed]).toEqual([card('old_0'), card('old_3')]);
  expect(card('old_0').closest('.chat-tool-group').classList.contains('open')).toBe(true);
  expect(shown('old_0')).toBe(false);

  seen(card('old_0'));
  await flush();
  expect(shown('old_0')).toBe(true);
  expect(shown('old_3')).toBe(false);
  expect([...observed]).toEqual([card('old_3')]);

  view.destroy();
  view = null;
  expect(observed.size).toBe(0);
});
