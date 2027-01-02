/**
 * Comments left on the lines of a session's diffs and sent to it as one message
 * (chat/diffComments.js), through the real Changes tab: what they survive is
 * the point, since that panel is redrawn each time Claude edits a file.
 */
function makeApiMock(listeners, calls, responses) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) { listeners[method] = args[0]; return () => {}; }
      calls.push({ namespace, method, args });
      const answer = responses[`${namespace}.${method}`];
      return Promise.resolve(typeof answer === 'function' ? answer() : answer || { success: true, messages: [] });
    },
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `uuid-${++uuidSeq}` }, configurable: true,
});
if (!global.CSS) global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = (s) => String(s).replace(/[^\w-]/g, (c) => `\\${c}`);

const FILE = '/tmp/test/src/app.js';
const hunk = (start, lines) => ({ oldStart: start, oldLines: lines.length, newStart: start, newLines: lines.length, lines });
const FIRST = hunk(10, [' const a = 1;', '-let b = 2;', '+const b = <2>;', ' return a;']);
const entry = (path, hunks) => ({ path, edits: hunks.length, additions: 1, deletions: 1, hunks });

describe('review comments on the changes', () => {
  let listeners, calls, view, files;
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); };
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const sent = () => calls.filter(c => c.namespace === 'chat' && ['start', 'send'].includes(c.method)).map(c => c.args[0].prompt ?? c.args[0].text);
  const rowOf = (at) => $(`.dr-diff [data-at="${at}"]`);
  const type = (text) => {
    const field = $('.dr-comment.editing textarea');
    field.value = text;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    return field;
  };
  const press = (el, key, opts = {}) => el.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
  const comment = (at, text) => {
    rowOf(at).querySelector('.dr-ln').click();
    press(type(text), 'Enter', { ctrlKey: true });
  };
  /** Claude edits something, in the transcript only once the tool has answered. */
  const edits = async (next) => {
    const id = `toolu_${++uuidSeq}`;
    const input = { file_path: next[next.length - 1].path, old_string: 'a', new_string: 'b' };
    const say = (message) => listeners.onMessage({ sessionId: view.getSessionId(), message });
    const stream = (event) => say({ type: 'stream_event', session_id: 'cli-1', event });
    stream({ type: 'message_start', message: { id: `m${uuidSeq}`, role: 'assistant', content: [] } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Edit' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
    stream({ type: 'content_block_stop', index: 0 });
    say({ type: 'assistant', session_id: 'cli-1', message: { id: `m${uuidSeq}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input }] } });
    await flush();
    files = next;
    say({ type: 'user', session_id: 'cli-1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'The file has been updated.' }] } });
    await new Promise(r => setTimeout(r, 350));
    await flush();
  };

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    files = [entry(FILE, [FIRST])];
    window.electron_api = makeApiMock(listeners, calls, { 'claude.sessionChanges': () => ({ success: true, files }) });
    document.body.innerHTML = '<div id="w"></div>';
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(document.getElementById('w'), { id: 'p1', name: 'Test', path: '/tmp/test' });
    view.sendMessage('go');
    await flush();
    await edits(files);
    listeners.onMessage({ sessionId: view.getSessionId(), message: { type: 'result', subtype: 'success', result: '' } });
    $('.chat-tab[data-tab="changes"]').click();
    await flush();
    $('.chat-change-row').click();
    await flush();
    calls.length = 0;
  });

  afterEach(() => { try { view?.destroy?.(); } catch (_) { /* best effort */ } });

  it('sends every comment at once, with its file, line and code', async () => {
    comment('0-n-11', 'Why an object here?');
    comment('0-o-11', 'This one was fine.');
    expect($$('.dr-comment')).toHaveLength(2);
    expect($('.chat-review-count').textContent).toContain('2');
    $('[data-review="send"]').click();
    await flush();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('src/app.js:11\n> const b = <2>;\nWhy an object here?');
    expect(sent()[0]).toMatch(/src\/app\.js:11 \([^)]+\)\n> let b = 2;\nThis one was fine\./);
    expect($$('.dr-comment')).toHaveLength(0);
    expect($('.chat-review-bar')).toBeNull();
    expect($('.chat-changes-panel').hidden).toBe(true);
  });

  it('keeps the open diff, the comments and the one being typed when Claude edits again', async () => {
    comment('0-n-10', 'Rename this.');
    rowOf('0-n-11').querySelector('.dr-ln').click();
    type('half a sen');
    await edits([entry(FILE, [FIRST, hunk(40, ['+added();'])]), entry('/tmp/test/other.js', [FIRST])]);
    expect($$('.chat-change-item')).toHaveLength(2);
    expect($$('.chat-change-item.expanded')).toHaveLength(1);
    expect(rowOf('1-n-40')).not.toBeNull();
    expect($('.dr-comment-text').textContent).toBe('Rename this.');
    expect($('.dr-comment.editing textarea').value).toBe('half a sen');
    expect(document.activeElement).toBe($('.dr-comment.editing textarea'));
    expect(rowOf('0-n-10').nextElementSibling.classList.contains('dr-comment')).toBe(true);
  });

  it('never shows a comment beside a line that says something else', async () => {
    comment('0-n-11', 'About b.');
    await edits([entry(FILE, [hunk(10, [' const a = 1;', '+something else', ' return a;'])])]);
    expect(rowOf('0-n-11').nextElementSibling?.classList.contains('dr-comment')).toBe(false);
    expect($('.dr-comment-where').textContent).toContain('const b = <2>;');
    expect($('.dr-comment-text').textContent).toBe('About b.');
  });

  it('edits, cancels and deletes, and adds nothing for an empty one', () => {
    comment('0-n-11', 'First');
    $('[data-comment="edit"]').click();
    press(type('Changed my mind'), 'Escape');
    expect($('.dr-comment-text').textContent).toBe('First');
    $('[data-comment="edit"]').click();
    type('Second');
    $('[data-comment="save"]').click();
    expect($('.dr-comment-text').textContent).toBe('Second');
    $('[data-comment="delete"]').click();
    expect($('.dr-comment')).toBeNull();
    comment('0-n-11', '   ');
    expect($('.dr-comment')).toBeNull();
    expect($('.chat-review-bar')).toBeNull();
  });

  it('works side by side, one spot per side', async () => {
    $('.chat-changes-split').click();
    await flush();
    comment('0-o-11', 'old side');
    comment('0-n-11', 'new side');
    expect($$('.dr-comment-text').map(el => el.textContent)).toEqual(['old side', 'new side']);
  });

  it('leaves a click in the code to text selection, and hostile code as text', () => {
    rowOf('0-n-11').querySelector('.dr-code').click();
    expect($$('.chat-change-item.expanded')).toHaveLength(1);
    expect($('.dr-comment')).toBeNull();
    comment('0-n-11', '<img src=x onerror=alert(1)>');
    expect($('.dr-comment img')).toBeNull();
  });
});

describe('the paths a review names', () => {
  const { projectRelative } = require('../../src/renderer/ui/components/chat/diffComments');
  it('are the project\'s, and whole outside of it', () => {
    expect(projectRelative('E:\\Perso\\App\\src\\a.js', 'E:\\Perso\\App')).toBe('src/a.js');
    expect(projectRelative('e:/perso/app/src/a.js', 'E:\\Perso\\App\\')).toBe('src/a.js');
    expect(projectRelative('/other/App2/a.js', '/other/App')).toBe('/other/App2/a.js');
  });
});
