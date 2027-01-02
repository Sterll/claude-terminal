/**
 * The image or the video a question is about, on the real ChatView: shown on
 * its card, annotated, and what of it goes with the answer. Then the same from
 * a file named in a reply, whose notes go to the composer.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
  isChatServiceHandle: (id) => typeof id === 'string' && id.startsWith('chat-'),
}));

Object.defineProperty(global, 'crypto', { value: { randomUUID: require('node:crypto').randomUUID }, configurable: true });
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
if (typeof global.CSS === 'undefined') global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = (s) => String(s).replace(/["\\]/g, '\\$&');
window.PointerEvent = class extends MouseEvent {};

const ctx = new Proxy({}, { get: (o, key) => (key in o ? o[key] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
window.HTMLCanvasElement.prototype.getContext = () => ctx;
window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,UElD';
window.HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
Object.defineProperty(window.HTMLImageElement.prototype, 'naturalWidth', { get: () => 800, configurable: true });
Object.defineProperty(window.HTMLImageElement.prototype, 'naturalHeight', { get: () => 600, configurable: true });
// A player that obeys at once
const media = window.HTMLMediaElement.prototype;
const state = new WeakMap();
const of = (el) => { if (!state.has(el)) state.set(el, { paused: true, time: 0 }); return state.get(el); };
Object.defineProperties(media, {
  paused: { get() { return of(this).paused; }, configurable: true },
  currentTime: { get() { return of(this).time; }, set(t) { of(this).time = t; this.dispatchEvent(new Event('seeked')); }, configurable: true },
  duration: { get: () => 6, configurable: true },
  readyState: { get: () => 4, configurable: true },
  seeking: { get: () => false, configurable: true },
});
Object.defineProperties(window.HTMLVideoElement.prototype, {
  videoWidth: { get: () => 1280, configurable: true },
  videoHeight: { get: () => 720, configurable: true },
});
media.play = function () { of(this).paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); };
media.pause = function () { if (of(this).paused) return; of(this).paused = true; this.dispatchEvent(new Event('pause')); };
media.load = () => {};

const project = { id: 'p1', name: 'acme', path: '/code/acme' };
const SWING = { question: 'Is the swing in out/slash.mp4 right?', options: [{ label: 'Yes' }, { label: 'No' }] };
const SHEET = { question: 'Which one in sheet.png, or gone.png?', options: [{ label: 'A' }, { label: 'B' }] };
const settle = () => new Promise((r) => setTimeout(r, 40));

let view, wrapper, listeners, calls;
async function mount(options = {}, folder = project, history = []) {
  jest.resetModules();
  listeners = {};
  calls = [];
  window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_n, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
      calls.push({ ns, method, args });
      if (method === 'loadHistory') return Promise.resolve({ success: true, messages: history, total: null, truncated: false, contextTokens: 0 });
      if (method === 'findMedia') return Promise.resolve({ success: true, files: Object.fromEntries(args[0].names.filter((n) => !n.startsWith('gone')).map((n) => [n, `/code/acme/${n}`])) });
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
  document.body.innerHTML = '';
  wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  view = require('../../src/renderer/ui/components/ChatView').createChatView(wrapper, folder, options);
  await settle();
}
async function ask(...questions) {
  await mount();
  view.sendMessage('go');
  await settle();
  listeners.onPermissionRequest({ sessionId: view.getSessionId(), requestId: 'r1', toolName: 'AskUserQuestion', input: { questions } });
  await settle();
  return wrapper.querySelector('.chat-question-card');
}
afterEach(() => { try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ } });

const review = () => document.querySelector('.media-review');
const $ = (selector) => review().querySelector(selector);
const loaded = () => $('.mr-media').dispatchEvent(new Event($('video') ? 'loadedmetadata' : 'load'));
const write = (text) => { $('textarea').value = text; $('textarea').dispatchEvent(new Event('input')); };
const key = (name, init = {}) => $('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
const point = (type, x, y) => $('.mr-ink').dispatchEvent(new window.PointerEvent(type, { clientX: x, clientY: y, bubbles: true }));
const stroke = (...points) => { point('pointerdown', ...points[0]); for (const p of points.slice(1)) point('pointermove', ...p); point('pointerup', ...points.at(-1)); };
const answer = () => calls.filter((c) => c.method === 'respondPermission').at(-1).args[0];
const annotate = (card) => { card.querySelector('.chat-question-group.active .chat-media-annotate').click(); loaded(); };

describe('on a question card', () => {
  test('each question shows its own files, and nothing for a name without one', async () => {
    const card = await ask(SWING, SHEET);
    const [swing, sheet] = card.querySelectorAll('.chat-question-group');
    expect([...swing.querySelectorAll('.chat-media-name')].map((n) => n.title)).toEqual(['out/slash.mp4']);
    expect(swing.querySelector('video').src).toMatch(/^file:\/\/.*\/code\/acme\/out\/slash\.mp4/);
    expect([...sheet.querySelectorAll('.chat-media-name')].map((n) => n.title)).toEqual(['sheet.png']);
    // One that turns out not to load goes, and its empty strip with it
    sheet.querySelector('img').dispatchEvent(new Event('error'));
    expect(sheet.querySelector('.chat-question-media')).toBeNull();
  });

  test('a question naming no file asks for nothing', async () => {
    await ask({ question: 'Which look?', options: [{ label: 'Flat' }] });
    expect(calls.some((c) => c.method === 'findMedia')).toBe(false);
  });

  test('notes on a video go with the answer, each with its time, and no option is picked for the user', async () => {
    const card = await ask(SWING);
    card.querySelector('video').currentTime = 3.2;
    annotate(card);
    expect($('video').currentTime).toBeCloseTo(3.2, 2); // where the card's player stood
    stroke([10, 10], [40, 40], [10, 40]);
    write('the arm goes through');
    key('Enter');
    expect($('textarea').value).toBe('');
    key('ArrowRight', { shiftKey: true });
    write('too soft');
    $('[data-mr="submit"]').click();
    expect(review()).toBeNull();
    expect(card.querySelector('.chat-media-annotate').classList).toContain('noted');
    card.querySelector('.chat-question-submit').click();
    const { result, images } = answer();
    expect(result.updatedInput.answers[SWING.question]).toMatch(/out\/slash\.mp4.*\n1\. .*3.20 s.* the arm goes through\n2\. .*4.20 s.* too soft \[Image 1\] \[Image 2\]$/);
    expect(images).toHaveLength(2);
    // Read whole on the settled card, not cut to a line
    expect(card.querySelector('.chat-qa-pair').classList).toContain('long');
  });

  test('leaving with Escape keeps the notes in the answer, and opening it again changes them', async () => {
    const card = await ask(SWING);
    annotate(card);
    stroke([50, 50]);
    write('first');
    key('Escape');
    expect(card.querySelectorAll('.chat-question-thumbs .chat-image-thumb')).toHaveLength(1);
    annotate(card);
    expect($('.mr-note-text').textContent).toBe('first');
    $('[data-mr="open"]').click();
    expect($('textarea').value).toBe('first');
    write('second');
    key('Enter', { ctrlKey: true });
    card.querySelector('.chat-question-option').click();
    card.querySelector('.chat-question-submit').click();
    const said = answer().result.updatedInput.answers[SWING.question];
    expect(said).toMatch(/^Yes\n\n/);
    expect(said).toMatch(/second/);
    expect(said).not.toMatch(/first/);
    expect(answer().images).toHaveLength(1);
  });

  test('notes all deleted leave the answer as it was', async () => {
    const card = await ask(SWING);
    annotate(card);
    write('no');
    key('Escape');
    annotate(card);
    $('[data-mr="delete"]').click();
    key('Escape');
    expect(card.querySelector('.chat-media-annotate').classList).not.toContain('noted');
    card.querySelector('.chat-question-submit').click();
    expect(answer().result.updatedInput.answers[SWING.question]).toBe('Yes');
    expect(answer().images).toBeUndefined();
  });

  test('notes made before answering in the chat go too', async () => {
    const card = await ask(SHEET);
    annotate(card);
    write('left one');
    key('Escape');
    card.dataset.shownAt = '1'; // seen long ago
    const input = wrapper.querySelector('.chat-input');
    input.textContent = 'see my note';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(answer().result.updatedInput.answers[SHEET.question]).toMatch(/1\. left one/);
  });
});

describe('the review itself', () => {
  test('writing stops a video that plays, on the frame it showed', async () => {
    const card = await ask(SWING);
    annotate(card);
    expect($('video').paused).toBe(false); // nothing said yet: it plays
    write('h');
    expect($('video').paused).toBe(true);
  });

  test('a mark on another frame is another note, and one without a mark follows the pen', async () => {
    const card = await ask(SWING);
    annotate(card);
    const range = $('.mr-bar input');
    const go = (t) => { range.value = String(t); range.dispatchEvent(new Event('input')); range.dispatchEvent(new Event('change')); };
    go(1);
    write('from one to two');
    go(2);
    stroke([10, 10], [30, 30]);
    expect($('.mr-notes').children).toHaveLength(0);
    expect($('.mr-at').textContent).toMatch(/^2.00/);
    go(3);
    stroke([10, 10], [30, 30]);
    expect([...$('.mr-notes').children].map((li) => li.textContent.replace(/\s+/g, ' ').trim())).toEqual([expect.stringMatching(/^12.00 s ?from one to two$/)]);
    expect($('textarea').value).toBe('');
  });

  test('undo takes the last mark back, unless a text is being written', async () => {
    const card = await ask(SHEET);
    annotate(card);
    stroke([10, 10], [30, 30]);
    stroke([50, 50]);
    key('z', { ctrlKey: true });
    expect($('[data-mr="undo"]').disabled).toBe(false);
    key('z', { ctrlKey: true });
    expect($('[data-mr="undo"]').disabled).toBe(true);
    expect($('[data-mr="submit"]').disabled).toBe(true);
    stroke([10, 10], [30, 30]);
    write('x');
    key('z', { ctrlKey: true });
    expect($('[data-mr="undo"]').disabled).toBe(false);
  });

  test('no key reaches what is behind it, and it lets go of the file on the way out', async () => {
    const card = await ask(SWING);
    const behind = jest.fn();
    document.addEventListener('keydown', behind);
    annotate(card);
    const video = $('video');
    key('t', { ctrlKey: true });
    key('Escape');
    expect(behind).not.toHaveBeenCalled();
    expect(video.hasAttribute('src')).toBe(false);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
    expect(behind).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', behind);
  });

  test('closing the conversation closes it', async () => {
    const card = await ask(SWING);
    annotate(card);
    view.destroy();
    expect(review()).toBeNull();
  });
});

describe('a file named in a reply', () => {
  const reply = [{ role: 'user', text: 'go' }, { role: 'assistant', type: 'text', text: 'See `out/slash.mp4`, `sheet.png`, `gone.png` and `npm test`.' }];
  const link = (name) => [...wrapper.querySelectorAll('.chat-media-link')].find((l) => l.textContent === name);
  const open = async () => mount({ resumeSessionId: 'cli-1' }, project, reply);

  test('a video opens to be annotated, and its notes wait in the composer, unsent', async () => {
    await open();
    expect([...wrapper.querySelectorAll('.chat-media-link')].map((l) => l.textContent)).toEqual(['out/slash.mp4', 'sheet.png', 'gone.png']);
    link('out/slash.mp4').click();
    await settle();
    loaded();
    write('good');
    key('Escape'); // no answer to join here: kept for the next time
    expect(wrapper.querySelector('.chat-input').textContent).toBe('');
    link('out/slash.mp4').click();
    await settle();
    loaded();
    expect($('textarea').value).toBe('good');
    $('[data-mr="submit"]').click();
    expect(wrapper.querySelector('.chat-input').textContent).toMatch(/out\/slash\.mp4[\s\S]*good/);
    expect(calls.some((c) => c.method === 'send' || c.method === 'start')).toBe(false);
  });

  test('an image opens in the lightbox, which leads to the notes', async () => {
    await open();
    link('sheet.png').click();
    await settle();
    expect(document.querySelector('.chat-lightbox-img').src).toMatch(/sheet\.png/);
    document.querySelector('.chat-lightbox-annotate').click();
    expect($('.mr-name').title).toBe('sheet.png');
    expect(document.querySelector('.chat-lightbox').classList).not.toContain('active');
  });

  test('a conversation of another computer opens nothing of this one', async () => {
    await mount({ resumeSessionId: 'cli-1' }, { ...project, path: '' }, reply);
    link('sheet.png').click();
    await settle();
    expect(calls.some((c) => c.method === 'findMedia')).toBe(false);
    expect(document.querySelector('.chat-lightbox.active')).toBeNull();
  });
});
