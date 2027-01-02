/**
 * The search across every past conversation, as it is used: the overlay
 * (ui/components/ConversationSearch.js) driven from the keyboard against an
 * index played by the test.
 *
 * What matters most here: an answer that comes late never replaces a newer
 * one, and a passage, which is whatever somebody or a model once wrote, is
 * never read as markup.
 */

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

const { openConversationSearch, searchLinkHtml, bindSearchLink, partsHtml } = require('../../src/renderer/ui/components/ConversationSearch');
const { projectsState } = require('../../src/renderer/state');

const shop = { id: 'p-shop', name: 'shop', path: '/code/shop' };
const remote = { id: 'p-far', name: 'far', path: 'ssh-remote://h1/home/me/far', remote: { profileId: 'h1', path: '/home/me/far', hostLabel: 'box' } };

const excerpt = (uuid, text, role = 'user') => ({ uuid, role, at: 1, parts: [{ text: 'about ', hit: false }, { text, hit: true }] });
const conversation = (sessionId, excerpts, extra = {}) => ({
  sessionId, title: `Title ${sessionId}`, titleLocked: false, projectId: 'p-shop', projectName: 'shop', cwd: '/code/shop',
  folderExists: true, archived: false, at: Date.now(), matches: excerpts.length, excerpts, ...extra,
});
const found = (...conversations) => ({ success: true, conversations, total: conversations.length, messages: conversations.reduce((n, c) => n + c.matches, 0), building: false });

let asked; let progress; let opened; let overlay; let api;

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const $ = (selector) => overlay.element.querySelector(selector);
const $$ = (selector) => [...overlay.element.querySelectorAll(selector)];
const texts = (selector) => $$(selector).map((el) => el.textContent.trim().replace(/\s+/g, ' '));
const input = () => $('.cs-input');
const key = (name, target = input(), extra = {}) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra });
  target.dispatchEvent(event);
  return event;
};
async function type(value, { wait = true } = {}) {
  input().value = value;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  if (wait) { jest.advanceTimersByTime(200); await settle(); }
}
/** Answer the nth question asked. */
const answer = async (n, result) => { asked[n].resolve(result); await settle(); };

function open(opts = {}) {
  overlay = openConversationSearch({ onOpen: (...args) => opened.push(args), ...opts });
  jest.advanceTimersByTime(20); // the frame it takes the focus in
  return overlay;
}

beforeEach(() => {
  jest.useFakeTimers();
  asked = [];
  opened = [];
  progress = null;
  api = {
    open: jest.fn(async () => ({ success: true, building: false })),
    query: jest.fn((request) => new Promise((resolve, reject) => asked.push({ request, resolve, reject }))),
    onProgress: jest.fn((cb) => { progress = cb; return () => { progress = null; }; }),
  };
  window.electron_api.conversationSearch = api;
  projectsState.set({ projects: [shop], folders: [], rootOrder: [], selectedProjectFilter: 0 });
});
afterEach(() => {
  overlay?.close();
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
  document.body.innerHTML = '';
});

describe('asking', () => {
  test('opens on what it is for, brings the index up to date and asks nothing yet', async () => {
    open();
    await settle();
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(0);
    expect($('.cs-empty').textContent).toContain('Find where something was said');
    expect(document.activeElement).toBe(input());
  });

  test('waits for a pause in the typing, and asks once', async () => {
    open();
    await type('web', { wait: false });
    await type('webhook', { wait: false });
    jest.advanceTimersByTime(100);
    expect(asked).toHaveLength(0);
    jest.advanceTimersByTime(100);
    expect(asked.map((a) => a.request)).toEqual([{ query: 'webhook', projectId: null, days: 0 }]);
  });

  test('a letter alone is not asked for', async () => {
    open();
    await type('w');
    expect(asked).toHaveLength(0);
    expect($('.cs-empty').textContent).toContain('Find where something was said');
  });

  test('an older answer never replaces a newer one', async () => {
    open();
    await type('web');
    await type('webhook');
    await answer(1, found(conversation('new', [excerpt('u1', 'webhook')])));
    expect(texts('.cs-group-title')).toEqual(['Title new']);
    await answer(0, found(conversation('old', [excerpt('u2', 'web')])));
    expect(texts('.cs-group-title')).toEqual(['Title new']);
  });

  test('nor does a late failure, nor an answer to a box emptied since', async () => {
    open();
    await type('web');
    await type('webhook');
    await answer(1, found(conversation('new', [excerpt('u1', 'webhook')])));
    asked[0].reject(new Error('stopped'));
    await settle();
    expect(texts('.cs-group-title')).toEqual(['Title new']);

    await type('webhooks');
    await type('');
    await answer(2, found(conversation('late', [excerpt('u3', 'webhooks')])));
    expect($$('.cs-item')).toHaveLength(0);
  });

  test('a failure is said, and Enter asks again', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    open();
    await type('webhook');
    await answer(0, { success: false, error: 'The conversation search stopped' });
    expect($('.cs-empty').textContent).toContain('did not answer');
    key('Enter');
    await answer(1, found(conversation('s1', [excerpt('u1', 'webhook')])));
    expect($$('.cs-item')).toHaveLength(1);
    warn.mockRestore();
  });

  test('nothing found says what was looked for', async () => {
    open();
    await type('<b>nowhere</b>');
    await answer(0, found());
    expect($('.cs-empty').textContent).toContain('<b>nowhere</b>');
    expect($('.cs-empty b')).toBeNull();
  });
});

describe('what is shown', () => {
  test('each conversation with its project and count, and its passages marked', async () => {
    open();
    await type('webhook');
    await answer(0, found(
      conversation('s1', [excerpt('u1', 'webhook'), excerpt('u2', 'Webhook', 'assistant'), excerpt('u3', 'webhook', 'session')]),
      conversation('s2', [excerpt('u4', 'webhook')], { archived: true, title: '', projectName: 'site' }),
    ));
    expect(texts('.cs-group-project')).toEqual(['shop', 'site']);
    expect(texts('.cs-group-count')).toEqual(['3', '1']);
    expect(texts('.cs-item-role')).toEqual(['You', 'Claude', 'Session', 'You']);
    expect(texts('.cs-badge')).toEqual(['Archived']);
    expect(texts('mark')).toEqual(['webhook', 'Webhook', 'webhook', 'webhook']);
    expect($('.cs-status').textContent).toBe('Conversations: 2 · Messages: 4');
  });

  test('a passage is escaped, then marked', async () => {
    const evil = '<img src=x onerror="alert(1)">';
    expect(partsHtml([{ text: evil, hit: false }, { text: '<b>', hit: true }]))
      .toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;<mark class="qp-hl">&lt;b&gt;</mark>');

    open();
    await type('webhook');
    await answer(0, found(conversation('s1', [excerpt('u1', evil)], { title: evil, projectName: evil })));
    expect($$('.cs-list img')).toHaveLength(0);
    expect($('.cs-group-title').textContent).toBe(evil);
    expect($('mark').textContent).toBe(evil);
  });

  test('a list cut short says so', async () => {
    open();
    await type('webhook');
    await answer(0, { ...found(conversation('s1', [excerpt('u1', 'webhook')])), total: 80 });
    expect($('.cs-note').textContent).toContain('Only the first 1');
  });
});

describe('the keyboard', () => {
  const two = () => found(conversation('s1', [excerpt('u1', 'one'), excerpt('u2', 'two')]), conversation('s2', [excerpt('u3', 'three')]));
  const selected = () => $('.cs-item.selected').dataset.index;

  test('the arrows go from passage to passage, and stop at the ends', async () => {
    open();
    await type('webhook');
    await answer(0, two());
    expect(selected()).toBe('0');
    expect(key('ArrowDown').defaultPrevented).toBe(true);
    key('ArrowDown');
    expect(selected()).toBe('2');
    expect(input().getAttribute('aria-activedescendant')).toBe('cs-item-2');
    key('ArrowDown');
    expect(selected()).toBe('2');
    key('PageUp');
    expect(selected()).toBe('0');
    expect($$('[aria-selected="true"]')).toHaveLength(1);
  });

  test('Enter opens the passage selected, with the words it answers', async () => {
    open();
    await type('webhook ');
    await answer(0, two());
    key('ArrowDown');
    key('Enter');
    expect(opened).toHaveLength(1);
    const [conv, exc, query] = opened[0];
    expect([conv.sessionId, exc.uuid, query]).toEqual(['s1', 'u2', 'webhook']);
    expect(progress).toBeNull(); // closed, and no longer listening
  });

  test('Enter on words the list does not answer yet asks for them instead', async () => {
    open();
    await type('webhook');
    await answer(0, two());
    await type('webhook retry', { wait: false });
    key('Enter');
    expect(opened).toHaveLength(0);
    expect(asked[1].request.query).toBe('webhook retry');
  });

  test('Escape closes, and gives the focus back to where it was', () => {
    const before = document.createElement('textarea');
    document.body.appendChild(before);
    before.focus();
    open();
    expect(document.activeElement).toBe(input());
    key('Escape');
    expect(document.activeElement).toBe(before);
    jest.advanceTimersByTime(300);
    expect(document.querySelector('.cs-overlay')).toBeNull();
  });

  test('an answer that comes after it closed draws nothing', async () => {
    open();
    await type('webhook');
    key('Escape');
    await answer(0, two());
    expect($$('.cs-item')).toHaveLength(0);
  });

  test('a click opens the passage under it', async () => {
    open();
    await type('webhook');
    await answer(0, two());
    $('[data-index="2"] mark').click();
    expect(opened[0][0].sessionId).toBe('s2');
  });

  test('asked for twice, there is one overlay', async () => {
    open();
    await type('webhook');
    expect(openConversationSearch({ query: 'refund' })).toBe(overlay);
    expect(document.querySelectorAll('.cs-overlay')).toHaveLength(1);
    expect(input().value).toBe('refund');
  });
});

describe('the filters', () => {
  test('the project on screen and a period are asked for at once', async () => {
    open({ project: shop, query: 'webhook' });
    $('[data-scope="project"]').click();
    $('[data-days="30"]').click();
    expect(asked.map((a) => a.request)).toEqual([
      { query: 'webhook', projectId: null, days: 0 },
      { query: 'webhook', projectId: 'p-shop', days: 0 },
      { query: 'webhook', projectId: 'p-shop', days: 30 },
    ]);
    expect($('[data-scope="project"]').getAttribute('aria-pressed')).toBe('true');
    expect($('[data-scope="all"]').classList.contains('active')).toBe(false);
  });

  test('a remote project cannot be picked and says why, where its conversations would be', async () => {
    projectsState.set({ projects: [shop, remote], folders: [], rootOrder: [], selectedProjectFilter: 1 });
    open({ project: remote, query: 'webhook' });
    const chip = $('[data-scope="project"]');
    expect(chip.getAttribute('aria-disabled')).toBe('true');
    expect(chip.title).toContain('on its host');
    chip.click();
    expect(asked).toHaveLength(1);
    await answer(0, found());
    expect($('.cs-note').textContent).toContain('on its host');
  });

  test('nobody without a remote project is told about them', async () => {
    open({ query: 'webhook' });
    await answer(0, found());
    expect($('.cs-note')).toBeNull();
  });
});

describe('while the index is being built', () => {
  test('says how far it is, and looks again as it goes, keeping the passage selected', async () => {
    open();
    progress({ building: true, first: true, done: 1, total: 9, percent: 12 });
    await type('webhook');
    await answer(0, { ...found(conversation('s1', [excerpt('u1', 'webhook'), excerpt('u2', 'webhook')])), building: true });
    expect($('.cs-progress').hidden).toBe(false);
    expect($('.cs-progress-bar').style.width).toBe('12%');
    expect($('.cs-status').textContent).toContain('12%');
    key('ArrowDown');

    progress({ building: true, first: true, done: 2, total: 9, percent: 40 });
    progress({ building: true, first: true, done: 3, total: 9, percent: 50 });
    expect(asked).toHaveLength(1);
    jest.advanceTimersByTime(1600);
    expect(asked).toHaveLength(2);
    // A conversation found meanwhile comes before the one being read
    await answer(1, { ...found(conversation('s0', [excerpt('u0', 'webhook')]), conversation('s1', [excerpt('u1', 'webhook'), excerpt('u2', 'webhook')])), building: true });
    expect($('.cs-item.selected').dataset.index).toBe('2');

    progress({ building: false, first: true, changed: 9 });
    expect(asked).toHaveLength(3);
    await answer(2, found(conversation('s1', [excerpt('u2', 'webhook')])));
    expect($('.cs-progress').hidden).toBe(true);
    expect($('.cs-status').textContent).toBe('Conversations: 1 · Messages: 1');
  });

  test('catching up with what was said since is not announced', () => {
    open();
    progress({ building: true, first: false, done: 0, total: 1, percent: 0 });
    expect($('.cs-progress').hidden).toBe(true);
  });
});

describe('the link of the sessions lists', () => {
  const mount = (project) => {
    const root = document.createElement('div');
    root.innerHTML = searchLinkHtml(project);
    document.body.appendChild(root);
    return root;
  };

  test('carries over what was typed there', () => {
    const root = mount(shop);
    const heard = jest.fn();
    const closeDialog = jest.fn();
    document.addEventListener('ct-search-conversations', heard, { once: true });
    bindSearchLink(root, () => 'webhook', closeDialog);
    root.querySelector('.cs-link').click();
    expect(closeDialog).toHaveBeenCalled();
    expect(heard.mock.calls[0][0].detail).toEqual({ query: 'webhook' });
  });

  test('is disabled with the reason for a remote project', () => {
    const root = mount(remote);
    const heard = jest.fn();
    document.addEventListener('ct-search-conversations', heard);
    bindSearchLink(root, () => 'webhook');
    const link = root.querySelector('.cs-link');
    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(link.title).toContain('on its host');
    link.click();
    expect(heard).not.toHaveBeenCalled();
    document.removeEventListener('ct-search-conversations', heard);
  });
});
