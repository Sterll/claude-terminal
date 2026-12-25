/**
 * Images in the answer of an AskUserQuestion card, on the real ChatView: how
 * they get in (paste, drop, the button's picker), what is sent with the
 * answer, and what the settled and the replayed card show.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));

const { parseAnswerText } = require('../../src/renderer/ui/components/chat/interruptedQuestion');

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
if (typeof global.CSS === 'undefined') global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = (s) => String(s).replace(/["\\]/g, '\\$&');

const project = { id: 'p1', name: 'acme', path: '/code/acme' };
const LOOK = { question: 'Which look?', options: [{ label: 'Flat' }, { label: 'Glass' }] };
const SIZE = { question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] };
const png = (name = 'shot.png', body = 'ABC') => new File([body], name, { type: 'image/png' });
const b64 = (body) => Buffer.from(body).toString('base64');
// A fixed delay alone was too short for a file read on a busy CI machine.
let reading = 0;
const readAsDataURL = FileReader.prototype.readAsDataURL;
FileReader.prototype.readAsDataURL = function (file) {
  reading++;
  this.addEventListener('loadend', () => { reading--; });
  return readAsDataURL.call(this, file);
};
const settle = async () => {
  do { await new Promise((r) => setTimeout(r, 40)); } while (reading);
};

let view, wrapper, listeners, calls;

async function mount({ history = [], options = {} } = {}) {
  jest.resetModules();
  listeners = {};
  calls = [];
  window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_n, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
      calls.push({ ns, method, args });
      if (method === 'loadHistory') return Promise.resolve({ success: true, messages: history, total: null, truncated: false, contextTokens: 0 });
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
  document.body.innerHTML = '';
  wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  view = require('../../src/renderer/ui/components/ChatView').createChatView(wrapper, project, options);
  await settle();
}

async function ask(...questions) {
  await mount();
  view.sendMessage('go');
  await settle();
  listeners.onPermissionRequest({ sessionId: view.getSessionId(), requestId: 'r1', toolName: 'AskUserQuestion', input: { questions } });
  return wrapper.querySelector('.chat-question-card');
}

afterEach(() => { try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ } });

const group = (card) => card.querySelector('.chat-question-group.active');
const field = (card) => group(card).querySelector('.chat-question-custom-input');
const thumbs = (card) => group(card).querySelectorAll('.chat-question-thumbs .chat-image-thumb');
const press = (card) => card.querySelector('.chat-question-submit').click();
const responses = () => calls.filter((c) => c.method === 'respondPermission').map((c) => c.args[0]);

function fire(target, type, data) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, data);
  target.dispatchEvent(event);
  return event;
}
const paste = (card, ...files) => fire(field(card), 'paste', {
  clipboardData: { items: files.map((f) => ({ type: f.type, getAsFile: () => f })) },
});

test('an image pasted in the field goes with the typed answer', async () => {
  const card = await ask(LOOK);
  expect(paste(card, png()).defaultPrevented).toBe(true);
  await settle();
  expect(thumbs(card)).toHaveLength(1);

  field(card).value = 'like this';
  press(card);
  await settle();

  expect(responses()).toEqual([{
    requestId: 'r1',
    result: { behavior: 'allow', updatedInput: { questions: [LOOK], answers: { 'Which look?': 'like this [Image 1]' } } },
    images: [{ base64: b64('ABC'), mediaType: 'image/png' }],
  }]);
  expect(card.querySelector('.chat-qa-answer').textContent).toBe('like this');
  expect(card.querySelector('.chat-qa-images img').src).toBe(`data:image/png;base64,${b64('ABC')}`);
});

test('pressing Enter right after a paste waits for the image, and answers once', async () => {
  const card = await ask(LOOK);
  paste(card, png());
  fire(field(card), 'keydown', { key: 'Enter' });
  fire(field(card), 'keydown', { key: 'Enter' });
  expect(responses()).toHaveLength(0);
  await settle();
  // An image alone is an answer: the first option is not picked for the user
  expect(responses()).toHaveLength(1);
  expect(responses()[0].result.updatedInput.answers).toEqual({ 'Which look?': '[Image 1]' });
  expect(card.querySelector('.chat-qa-answer')).toBeNull();
});

test('each question keeps its own images, numbered across the card', async () => {
  const card = await ask(LOOK, SIZE);
  card.querySelector('.chat-question-option[data-label="Glass"]').click();
  paste(card, png('a.png', 'AAA'), png('b.png', 'BBB'));
  await settle();
  press(card);
  expect(thumbs(card)).toHaveLength(0);
  const picker = group(card).querySelector('.chat-question-file');
  Object.defineProperty(picker, 'files', { value: [png('c.png', 'CCC')] });
  fire(picker, 'change');
  await settle();
  press(card);
  await settle();

  const [sent] = responses();
  expect(sent.result.updatedInput.answers).toEqual({ 'Which look?': 'Glass [Image 1] [Image 2]', 'Which size?': '[Image 3]' });
  expect(sent.images.map((i) => i.base64)).toEqual(['AAA', 'BBB', 'CCC'].map(b64));
  expect([...card.querySelectorAll('.chat-qa-images')].map((d) => d.children.length)).toEqual([2, 1]);
});

test('an image dropped on the card answers it, and stays out of the composer', async () => {
  const card = await ask(LOOK);
  fire(card, 'dragover', {});
  fire(card.querySelector('.chat-question-text'), 'drop', { dataTransfer: { files: [png()], getData: () => '' } });
  await settle();
  expect(thumbs(card)).toHaveLength(1);
  expect(wrapper.querySelectorAll('.chat-image-preview .chat-image-thumb')).toHaveLength(0);
  expect(wrapper.querySelector('.chat-dragover')).toBeNull();
});

test('a removed image is not sent, a file that is no image is refused, and five is the most', async () => {
  const card = await ask(LOOK);
  paste(card, png());
  await settle();
  card.querySelector('.chat-image-remove').click();
  fire(card, 'drop', { dataTransfer: { files: [new File(['x'], 'notes.md', { type: 'text/markdown' })], getData: () => '' } });
  await settle();
  expect(thumbs(card)).toHaveLength(0);
  expect(document.body.textContent).toContain('notes.md');

  paste(card, ...Array.from({ length: 7 }, (_, i) => png(`${i}.png`)));
  await settle();
  expect(thumbs(card)).toHaveLength(5);
  card.querySelectorAll('.chat-image-remove').forEach(() => card.querySelector('.chat-image-remove').click());
  press(card);
  await settle();
  expect(responses()[0]).toEqual({
    requestId: 'r1', result: { behavior: 'allow', updatedInput: { questions: [LOOK], answers: { 'Which look?': 'Flat' } } },
  });
});

test('a replayed question shows the images its answer had', async () => {
  await mount({
    options: { resumeSessionId: 'sess-1' },
    history: [
      { role: 'assistant', type: 'tool_use', toolName: 'AskUserQuestion', toolInput: { questions: [LOOK] }, toolUseId: 'toolu_q' },
      { role: 'tool_result', toolUseId: 'toolu_q', output: '', answers: { 'Which look?': 'like this [Image 1]' } },
      { role: 'question_images', toolUseId: 'toolu_q', images: [{ base64: 'QUJD', mediaType: 'image/png' }] },
    ],
  });
  const card = wrapper.querySelector('.chat-question-card.resolved.history');
  expect(card.querySelector('.chat-qa-answer').textContent).toBe('like this');
  expect(card.querySelectorAll('.chat-qa-images img')).toHaveLength(1);
  expect(wrapper.querySelectorAll('.chat-msg-user')).toHaveLength(0);
});

test('a question cut off by the quit takes images too, without the draft\'s', async () => {
  await mount({
    options: { resumeSessionId: 'sess-1' },
    history: [
      { role: 'assistant', type: 'tool_use', toolName: 'AskUserQuestion', toolInput: { questions: [LOOK] }, toolUseId: 'toolu_q' },
      { role: 'tool_result', toolUseId: 'toolu_q', output: 'refused', interruptedByShutdown: true },
    ],
  });
  fire(wrapper.querySelector('.chat-input'), 'paste', { clipboardData: { items: [{ type: 'image/png', getAsFile: () => png('draft.png', 'DRAFT') }], getData: () => '' } });
  const card = wrapper.querySelector('.chat-question-card.restored');
  paste(card, png());
  await settle();
  press(card);
  await settle();

  const start = calls.filter((c) => c.ns === 'chat' && (c.method === 'start' || c.method === 'send')).pop().args[0];
  expect(parseAnswerText(start.prompt ?? start.text)).toEqual({ 'Which look?': '[Image 1]' });
  expect(start.images.map((i) => i.base64)).toEqual([b64('ABC')]);
  expect(wrapper.querySelectorAll('.chat-question-card.resolved .chat-qa-images img')).toHaveLength(1);
  expect(wrapper.querySelectorAll('.chat-image-preview .chat-image-thumb')).toHaveLength(1);
});
