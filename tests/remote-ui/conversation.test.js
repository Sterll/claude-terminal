// The page itself, over the Wi-Fi line, facing a computer played by the test.
const { openPage, flush } = require('./harness');

const TAB = { tabId: 't1', name: 'Contact form', projectId: 'p1', projectName: 'Shop', column: 'resting', reason: null, choices: { model: 'claude-opus-5-6', effort: 'high', mode: 'default' }, last: { role: 'assistant', text: 'All good', at: Date.now() }, asks: [] };
const PROJECTS = [{ id: 'p1', name: 'Shop' }, { id: 'p2', name: 'Bot' }];
const permission = { requestId: 'r1', toolName: 'Bash', input: { command: 'npm test' }, always: true };
const opened = (more = {}) => ({ tab: TAB, history: { messages: [{ role: 'user', text: 'fix it', uuid: 'u1' }, { role: 'assistant', type: 'text', text: 'Fixed **it**.' }], truncated: false }, events: [], running: false, ...more });
const refused = code => Object.assign(new Error(code), { code });
const raf = () => new Promise(resolve => setTimeout(resolve, 5));
const settle = async () => { await flush(); await raf(); await flush(); };

let page;
async function start({ tabs = [TAB], hash = '', ...answers } = {}) {
  page = await openPage({ hash, answers: { list: { projects: PROJECTS, tabs }, open: opened(), send: null, decide: true, ...answers } });
  page.socket.hello(); await settle();
  return page;
}
const type = (field, text) => { field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })); };
const last = op => page.asked.filter(entry => entry.op === op).at(-1)?.args;
const chat = (channel, data) => page.event('chat', { tabId: 't1', channel, data });
afterEach(() => page?.close());

test('a PIN opens the page, and a wrong one says so', async () => {
  page = await openPage({ token: null });
  expect(page.sockets).toHaveLength(0);
  const pin = document.querySelector('.pin');
  page.fetch.mockResolvedValueOnce({ ok: false }); type(pin, '1a11111'); await settle();
  expect(JSON.parse(page.fetch.mock.calls.at(-1)[1].body)).toEqual({ pin: '111111' });
  expect(document.querySelector('.problem').textContent).toMatch(/./);
  page.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ token: 'new' }) }); document.querySelector('.primary').click(); await settle();
  expect(page.socket.url).toMatch(/\/ws\?token=new$/);
});

test('sent away from the computer, the PIN is asked again; a lost line only reconnects', async () => {
  await start();
  page.socket.drop(1006); await flush();
  expect(localStorage.getItem('ct-lan')).toBe('tok'); expect(document.querySelector('.pin')).toBeNull();
  window.dispatchEvent(new Event('online')); await flush();
  expect(page.sockets).toHaveLength(2);
  page.socket.hello(); await settle();
  page.socket.drop(4403); await settle();
  expect(localStorage.getItem('ct-lan')).toBeNull(); expect(document.querySelector('.pin')).not.toBeNull();
});

test('another version of the app is said, and nothing is asked of it', async () => {
  page = await openPage(); page.socket.hello({ version: 1 }); await settle();
  expect(document.querySelector('.line').hidden).toBe(false);
  expect(page.asked).toEqual([]);
});

test('who waits comes first, and is answered from the list', async () => {
  await start({ tabs: [TAB, { ...TAB, tabId: 't2', name: 'Tests', column: 'you', reason: 'permission', asks: [permission] }] });
  expect(document.querySelectorAll('.wait')).toHaveLength(1);
  expect(document.querySelector('.wait').textContent).toContain('npm test');
  document.querySelector('.wait .ask-buttons .primary').click(); await settle();
  expect(last('decide')).toEqual({ tabId: 't2', requestId: 'r1', decision: 'allow' });
  page.event('tabs', { tabs: [TAB] }); await settle();
  expect(document.querySelectorAll('.wait')).toHaveLength(0);
});

test('a command that is not all on screen is never allowed from the list', async () => {
  await start({ tabs: [{ ...TAB, column: 'you', reason: 'permission', asks: [{ ...permission, cut: true }] }] });
  document.querySelector('.wait .ask-buttons .primary').click(); await settle();
  expect(last('decide')).toBeUndefined();
  expect(location.hash).toBe('#/chat/t1');
});

test('a conversation: what was said, a message, its answer', async () => {
  await start({ hash: '#/chat/t1' });
  expect(document.querySelector('.bubble').textContent).toBe('fix it');
  expect(document.querySelector('.prose strong').textContent).toBe('it');
  type(document.querySelector('.composer textarea'), 'and the title'); document.querySelector('.send').click(); await settle();
  const sent = last('send');
  expect(sent).toMatchObject({ tabId: 't1', text: 'and the title', images: [], documents: [] });
  expect([...document.querySelectorAll('.bubble')].map(el => el.textContent)).toEqual(['fix it', 'and the title']);
  chat('chat-user-message', { text: 'and the title', uuid: sent.uuid });
  for (const event of [{ type: 'message_start', message: { id: 'm' } }, { type: 'content_block_start', index: 0, content_block: { type: 'text' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Title done' } }]) chat('chat-message', { message: { type: 'stream_event', event } });
  await settle();
  expect(document.querySelectorAll('.bubble')).toHaveLength(2);
  expect(document.querySelector('.lines').lastChild.textContent.trim()).toBe('Title done');
});

test('a message that did not leave can be sent again, once', async () => {
  let down = true;
  await start({ hash: '#/chat/t1', send: () => { if (down) throw refused('failed'); } });
  type(document.querySelector('.composer textarea'), 'hello'); document.querySelector('.send').click(); await settle();
  const { uuid } = last('send');
  expect(document.querySelector('.failed')).not.toBeNull();
  down = false; document.querySelector('.failed button').click(); await settle();
  expect(last('send').uuid).toBe(uuid);
  expect(document.querySelector('.failed')).toBeNull();
});

test('a request takes the composer\'s place, a refusal carries why, and what was being typed is still there', async () => {
  await start({ hash: '#/chat/t1' });
  type(document.querySelector('.composer textarea'), 'draft');
  chat('chat-permission-request', permission); await settle();
  expect(document.querySelector('.composer')).toBeNull();
  document.querySelector('.ask .quiet').click();
  type(document.querySelector('.ask textarea'), 'not now'); document.querySelector('.ask .danger').click(); await settle();
  expect(last('decide')).toEqual({ tabId: 't1', requestId: 'r1', decision: 'deny', note: 'not now' });
  expect(document.querySelector('.composer textarea').value).toBe('draft');
});

test('answered at the computer, the card goes', async () => {
  await start({ hash: '#/chat/t1', open: opened({ running: true, events: [{ channel: 'chat-permission-request', data: permission }] }) });
  expect(document.querySelector('.ask')).not.toBeNull();
  chat('chat-permission-resolved', { requestId: 'r1' }); await settle();
  expect(document.querySelector('.ask')).toBeNull();
});

test('several questions are one answer', async () => {
  const questions = [{ question: 'Colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }, { question: 'Pages?', multiSelect: true, options: [{ label: 'Home' }, { label: 'Prices' }] }];
  await start({ hash: '#/chat/t1' });
  chat('chat-permission-request', { requestId: 'q', toolName: 'AskUserQuestion', input: { questions } }); await settle();
  const next = () => document.querySelector('.ask .primary');
  expect(next().disabled).toBe(true);
  document.querySelectorAll('.option')[1].click(); next().click(); await settle();
  for (const el of document.querySelectorAll('.option')) el.click();
  next().click(); await settle();
  expect(last('decide')).toEqual({ tabId: 't1', requestId: 'q', decision: 'allow', answers: { 'Colour?': 'Blue', 'Pages?': 'Home, Prices' } });
});

test('text written by the model cannot become part of the page', async () => {
  const text = '<img src=x onerror=alert(1)><script>alert(1)</script><a href="javascript:alert(1)">x</a> <style>*{}</style> [y](https://example.com)';
  await start({ hash: '#/chat/t1', tabs: [{ ...TAB, name: text }], open: opened({ history: { messages: [{ role: 'assistant', type: 'text', text }, { role: 'user', text }], truncated: false } }) });
  const app = document.getElementById('app');
  expect(app.querySelectorAll('script, style, img, [onerror], a[href^="javascript"]')).toHaveLength(0);
  expect(app.querySelector('.prose a').rel).toContain('noopener');
  expect(app.querySelector('.bubble').textContent).toBe(text);
});

test('back after a cut, the conversation is read again and what was missed is there', async () => {
  let messages = [{ role: 'user', text: 'one', uuid: 'u1' }];
  await start({ hash: '#/chat/t1', open: () => opened({ history: { messages, truncated: false } }) });
  page.socket.drop(); messages = [...messages, { role: 'assistant', type: 'text', text: 'missed' }];
  window.dispatchEvent(new Event('online')); await flush(); page.socket.hello(); await settle();
  expect([...document.querySelectorAll('.block')].map(el => el.textContent.trim())).toEqual(['one', 'missed']);
});

test('a conversation closed at the computer says so', async () => {
  await start({ hash: '#/chat/t1' });
  page.event('tabs', { tabs: [] }); await settle();
  expect(document.querySelector('.composer')).toBeNull();
});

const PNG = { base64: 'iVBORw0KGgo=', mediaType: 'image/png' };
const readImage = [{ role: 'assistant', type: 'tool_use', toolName: 'Read', toolInput: { file_path: 'C:\\shop\\logo.png' }, toolUseId: 'r9' }, { role: 'tool_result', toolUseId: 'r9', output: '', imageCount: 1 }];

test('the field is never taken out of the page while one types, so the keyboard stays', async () => {
  await start({ hash: '#/chat/t1' });
  const field = document.querySelector('.composer textarea'), send = document.querySelector('.send');
  const gone = jest.fn(); field.addEventListener('blur', gone);
  field.focus(); type(field, 'one');
  const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true }); send.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  send.click(); await settle();
  chat('chat-user-message', { text: 'one', uuid: last('send').uuid });
  for (const event of [{ type: 'message_start', message: { id: 'm' } }, { type: 'content_block_start', index: 0, content_block: { type: 'text' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Going' } }]) { chat('chat-message', { message: { type: 'stream_event', event } }); await settle(); }
  expect(field.isConnected).toBe(true); expect(document.activeElement).toBe(field); expect(gone).not.toHaveBeenCalled();
});

test('an image Claude read is in the conversation, and whole when touched', async () => {
  await start({ hash: '#/chat/t1', open: opened({ history: { messages: readImage, truncated: false } }), image: PNG });
  expect(last('image')).toEqual({ tabId: 't1', toolUseId: 'r9', index: 0 });
  const shown = document.querySelector('.picture');
  expect(shown.getAttribute('aria-label')).toBe('logo.png');
  expect(shown.querySelector('img').src).toBe('data:image/png;base64,iVBORw0KGgo=');
  shown.click(); await settle();
  expect(document.querySelector('.viewer img')).not.toBeNull();
  expect(last('image')).toEqual({ tabId: 't1', toolUseId: 'r9', index: 0, whole: true });
});

test('an image that is gone says so and can be asked for again', async () => {
  let there = false;
  await start({ hash: '#/chat/t1', open: opened({ history: { messages: readImage.map(entry => ({ ...entry, toolUseId: 'r10' })), truncated: false } }), image: () => { if (!there) throw refused('no-image'); return PNG; } });
  expect(document.querySelector('.picture.gone')).not.toBeNull();
  there = true; document.querySelector('.picture').click(); await settle();
  expect(document.querySelector('.picture img')).not.toBeNull();
});

test('near the top, what came before is read without being asked, and a message on its way stays', async () => {
  const all = Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: `m${i}`, uuid: `u${i}` }));
  let sizes = 0;
  await start({ hash: '#/chat/t1', open: ({ limit }) => { sizes++; return opened({ history: limit > 200 ? { messages: all, truncated: false } : { messages: all.slice(-5), truncated: true } }); }, send: () => new Promise(() => {}) });
  type(document.querySelector('.composer textarea'), 'on its way'); document.querySelector('.send').click(); await settle();
  const scroll = document.querySelector('.talk');
  Object.defineProperties(scroll, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 } });
  scroll.scrollTop = 100; scroll.dispatchEvent(new Event('scroll')); scroll.dispatchEvent(new Event('scroll')); await settle();
  expect(sizes).toBe(2);
  expect(document.querySelectorAll('.bubble')).toHaveLength(31);
  expect([...document.querySelectorAll('.bubble')].at(-1).textContent).toBe('on its way');
  expect(document.querySelector('.failed')).toBeNull();
  scroll.dispatchEvent(new Event('scroll')); await settle(); expect(sizes).toBe(2);
});

test('a new conversation goes to its project with the choices made for it', async () => {
  await start({ hash: '#/new/p2', start: { tabId: 't1' } });
  type(document.querySelector('.composer textarea'), 'begin'); document.querySelector('.send').click(); await settle();
  expect(last('start')).toMatchObject({ projectId: 'p2', text: 'begin', choices: {} });
  expect(location.hash).toBe('#/chat/t1');
});

test('every button and field has a name', async () => {
  await start({ hash: '#/chat/t1' });
  const named = el => el.getAttribute('aria-label') || el.textContent.trim() || el.closest('label')?.textContent.trim();
  expect([...document.querySelectorAll('button, input:not([hidden]), textarea, select')].filter(el => !named(el)).map(el => el.outerHTML)).toEqual([]);
});

describe('a line that says nothing', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'setTimeout'] }));
  afterEach(() => jest.useRealTimers());
  test('is dropped after a ping without an answer, and kept with one', async () => {
    await start();
    jest.advanceTimersByTime(20_000); expect(page.pinged).toBe(true);
    page.socket.say('pong'); jest.advanceTimersByTime(20_000); expect(page.socket.readyState).toBe(1);
    jest.advanceTimersByTime(20_000); expect(page.sockets[0].readyState).toBe(3);
  });
});
