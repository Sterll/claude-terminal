/**
 * Images in a tool's output: the ones the CLI saved are drawn, the paths it
 * names open on click, and no path may reach a network share.
 */

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `tool-img-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const {
  resolveImagePath, splitImageSources, linkImagePaths, imagesOfResult, urlSafePath,
} = require('../../src/renderer/ui/components/chat/toolImages');

const BLOB = 'C:\\Users\\a b\\.claude\\projects\\p\\tool-results\\mcp-rbx-blob-1-x.jpg';

const linksOf = (text, base = 'C:\\proj') => {
  const el = document.createElement('div');
  el.innerHTML = linkImagePaths(text, base);
  expect(el.textContent).toBe(text);
  return [...el.querySelectorAll('.chat-image-link')].map(a => [a.textContent, a.dataset.imagePath]);
};

describe('resolveImagePath', () => {
  it.each([
    ['C:\\a\\b.png', 'C:\\proj', 'C:\\a\\b.png'],
    ['C:\\\\a\\\\b.png', 'C:\\proj', 'C:\\a\\b.png'],
    ['/e/Perso/b.png', 'C:\\proj', 'E:/Perso/b.png'],
    ['/e/Perso/b.png', '/home/me', '/e/Perso/b.png'],
    ['.playwright-mcp\\page.jpeg', 'C:\\proj\\', 'C:\\proj/.playwright-mcp/page.jpeg'],
    ['./out/b.png', '/home/me', '/home/me/out/b.png'],
  ])('%s from %s', (named, base, expected) => {
    expect(resolveImagePath(named, base)).toBe(expected);
  });

  it.each([
    '\\\\evil\\share\\b.png', '\\\\\\\\evil\\\\b.png', '//evil/b.png', '/\\evil/b.png',
    'https://example.com/b.png', 'b.png', 'src/x.js:12:img/b.png', '~/b.png',
  ])('leaves %s alone', (named) => {
    expect(resolveImagePath(named, 'C:\\proj')).toBeNull();
  });
});

describe('reading an output', () => {
  it('takes the saved images out of the text, once each', () => {
    expect(splitImageSources(`Captured.\n\n[Image: source: ${BLOB}]\n[Image: source: ${BLOB}]`))
      .toEqual({ text: 'Captured.', sources: [BLOB] });
    expect(splitImageSources('  as is \n')).toEqual({ text: '  as is \n', sources: [] });
  });

  it('links the paths and keeps every character of the text', () => {
    expect(linksOf('saved C:\\a\\b.png, and (out/c.JPG).\nout/d.webp:12: x "C:\\a b\\e.png" <b>')).toEqual([
      ['C:\\a\\b.png', 'C:\\a\\b.png'],
      ['out/c.JPG', 'C:\\proj/out/c.JPG'],
      ['out/d.webp', 'C:\\proj/out/d.webp'],
      ['C:\\a b\\e.png', 'C:\\a b\\e.png'],
    ]);
    expect(linksOf('{"path":"C:\\\\a\\\\b.png","text":"see out/c.png here"}')).toEqual([
      ['C:\\\\a\\\\b.png', 'C:\\a\\b.png'],
      ['out/c.png', 'C:\\proj/out/c.png'],
    ]);
    expect(linksOf('https://x.com/a.png a.pngx b.png /a.png/dir')).toEqual([]);
  });

  it('stays linear on one very long line', () => {
    const start = Date.now();
    linkImagePaths(`${'/a.png'.repeat(50000)}x${'y'.repeat(300000)}${'"'.repeat(50000)}`, 'C:\\proj');
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it('reads the images of a result and escapes what a URL would cut on', () => {
    const image = (media_type, data) => ({ type: 'image', source: { type: 'base64', media_type, data } });
    expect(imagesOfResult([{ type: 'text', text: 'x' }, image('image/png', 'QUJD'), image('text/html', 'QUJD')]))
      .toEqual(['data:image/png;base64,QUJD']);
    expect(imagesOfResult('text')).toEqual([]);
    expect(urlSafePath('C:/a #1/50%.png')).toBe('C:/a %231/50%25.png');
  });
});

describe('a tool card', () => {
  const flush = () => new Promise(r => setTimeout(r, 0));
  const listeners = {};
  let wrapper, view, probes;
  const RealImage = global.Image;

  let transcript, asked;
  const fail = async (img) => {
    img.dispatchEvent(new Event('error'));
    await flush();
  };

  async function open(output, projectPath = 'C:\\proj', call = { toolName: 'mcp__rbx__see', toolInput: {} }) {
    jest.resetModules();
    const ns = (name) => new Proxy({}, {
      get: (_t, method) => (...args) => {
        if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
        if (name === 'chat' && method === 'loadHistory') {
          return Promise.resolve({ success: true, total: null, truncated: false, contextTokens: 0, messages: [
            { role: 'user', text: 'look', uuid: 'u-0' },
            { role: 'assistant', type: 'tool_use', ...call, toolUseId: 'toolu_1' },
            { role: 'tool_result', toolUseId: 'toolu_1', output },
          ] });
        }
        if (method === 'loadToolImage') {
          asked.push(args[0]);
          return Promise.resolve(transcript ? { success: true, image: transcript } : { success: false });
        }
        return Promise.resolve({ success: true, messages: [] });
      },
    });
    window.electron_api = new Proxy({}, { get: (_t, name) => ns(name) });
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: projectPath }, { resumeSessionId: 's' });
    await flush();
    await flush();
    const card = wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_1"]');
    card.click();
    await flush();
    return card;
  }

  beforeEach(() => {
    probes = [];
    asked = [];
    transcript = null;
    global.Image = class { set src(url) { probes.push(this); this.url = url; } };
  });

  afterEach(() => {
    global.Image = RealImage;
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  it('draws the image an MCP server returned, and the lightbox opens it', async () => {
    const card = await open(`Captured the Client view.\n\n[Image: source: ${BLOB}]`);
    expect(card.querySelector('.chat-tool-output pre').textContent).toBe('Captured the Client view.');
    const img = card.querySelector('.chat-inline-img');
    expect(img.getAttribute('src')).toMatch(/^file:\/\/\/C:\/Users\/a b\/.*mcp-rbx-blob-1-x\.jpg\?v=/);

    img.click();
    expect(document.querySelector('.chat-lightbox-img').src).toBe(img.src);
    expect(card.classList.contains('expanded')).toBe(true);
  });

  it('says where the image was once its file is gone', async () => {
    const card = await open(`[Image: source: ${BLOB}]`);
    expect(card.querySelector('.chat-tool-output')).toBeNull();
    await fail(card.querySelector('.chat-inline-img'));
    expect(card.querySelector('.chat-inline-img')).toBeNull();
    expect(card.querySelector('.chat-inline-images').textContent).toBe(BLOB);
  });

  it('opens a path of the text on click, only if the image loads', async () => {
    const card = await open('Saved to out/shot.png');
    const link = card.querySelector('.chat-image-link');
    link.click();
    await flush();
    probes[0].onerror(new Event('error'));
    await flush();
    expect(document.querySelector('.chat-lightbox')).toBeNull();
    expect(document.body.textContent).toContain('C:\\proj/out/shot.png');

    link.click();
    await flush();
    probes[1].onload();
    await flush();
    expect(document.querySelector('.chat-lightbox-img').getAttribute('src')).toMatch(/^file:\/\/\/C:\/proj\/out\/shot\.png\?v=/);
    expect(card.classList.contains('expanded')).toBe(true);
  });

  it('never loads an image from a network share', async () => {
    const card = await open('[Image: source: \\\\evil\\share\\x.png]');
    expect(card.querySelector('img').getAttribute('src')).toBe('data:,');
    await fail(card.querySelector('img'));
    expect(card.querySelector('img')).toBeNull();
    expect(card.textContent).toContain('evil');
  });

  it('reads the image of a remote host back from its transcript, never from a local file', async () => {
    transcript = { base64: 'QUJD', mediaType: 'image/png' };
    const card = await open('[Image: source: /home/me/.claude/x.png]', 'ssh-remote://abcd1234/home/me/app');
    const img = card.querySelector('img');
    expect(img.getAttribute('src')).toBe('data:,');
    await fail(img);
    expect(asked).toEqual([{ projectPath: 'ssh-remote://abcd1234/home/me/app', sessionId: 's', toolUseId: 'toolu_1', index: 0 }]);
    expect(img.src).toBe('data:image/png;base64,QUJD');
    expect(img.closest('.chat-inline-img-wrap').hidden).toBe(false);
    await fail(img);
    expect(asked).toHaveLength(1);
    expect(card.querySelector('img')).toBeNull();
  });

  it('shows what a Read returned, whatever its file became', async () => {
    transcript = { base64: 'QUJD', mediaType: 'image/jpeg' };
    const card = await open('', 'C:\\proj', { toolName: 'Read', toolInput: { file_path: 'C:\\proj\\sheet.png' } });
    const img = card.querySelector('.chat-inline-img');
    await fail(img);
    expect(img.src).toBe('data:image/jpeg;base64,QUJD');
  });

  it('shows the file of a Read whose image left the transcript, then nothing', async () => {
    const card = await open('', 'C:\\proj', { toolName: 'Read', toolInput: { file_path: 'C:\\proj\\sheet.png' } });
    const img = card.querySelector('.chat-inline-img');
    await fail(img);
    expect(asked).toHaveLength(1);
    expect(img.getAttribute('src')).toMatch(/^file:\/\/\/C:\/proj\/sheet\.png/);
    await fail(img);
    expect(asked).toHaveLength(1);
    expect(card.querySelector('.chat-inline-img')).toBeNull();
  });

  it('draws a Read again when it answers, opened before its file was written', async () => {
    await open('nothing');
    view.sendMessage('again');
    await flush();
    await flush();
    const emit = (message) => listeners.onMessage({ sessionId: view.getSessionId(), message });
    const stream = (event) => emit({ type: 'stream_event', event });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_read', name: 'Read' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"C:\\\\proj\\\\sheet.png"}' } });
    stream({ type: 'content_block_stop', index: 0 });
    const card = wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_read"]');
    card.click();
    await flush();
    await fail(card.querySelector('.chat-inline-img'));
    await fail(card.querySelector('.chat-inline-img'));
    expect(card.querySelector('.chat-inline-img')).toBeNull();

    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ] }] } });
    await flush();
    expect(card.querySelector('.chat-inline-img').src).toBe('data:image/png;base64,QUJD');
  });

  it('puts a live result in a card opened while its tool ran, from its own bytes when no file holds the image', async () => {
    await open('nothing');
    view.sendMessage('again');
    await flush();
    await flush();
    const emit = (message) => listeners.onMessage({ sessionId: view.getSessionId(), message });
    const stream = (event) => emit({ type: 'stream_event', event });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_live', name: 'mcp__cam__shot' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"view":"client"}' } });
    stream({ type: 'content_block_stop', index: 0 });
    const card = wrapper.querySelector('.chat-tool-card[data-tool-use-id="toolu_live"]');
    card.click();
    await flush();
    expect(card.querySelector('.chat-tool-content').textContent).toContain('client');

    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_live', content: [
      { type: 'text', text: 'Done.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ] }] } });
    await flush();
    expect(card.querySelectorAll('.chat-tool-content')).toHaveLength(1);
    expect(card.classList.contains('expanded')).toBe(true);
    expect(card.querySelector('.chat-tool-output pre').textContent.trim()).toBe('Done.');
    expect(card.querySelector('.chat-inline-img').src).toBe('data:image/png;base64,QUJD');
  });
});
