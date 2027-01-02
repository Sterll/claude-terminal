/**
 * The Notes screen over the real VaultService and a real folder of notes, so
 * what the panel asks for is answered as main answers it: the bridge below
 * only adds the wrapping of vault.ipc.js. The markdown renderer is the real
 * one too, since a note is the untrusted part.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setImmediate: realImmediate } = require('timers');

const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-notes-panel-'));
jest.mock('../../src/main/utils/paths', () => {
  const p = require('path');
  return { dataDir: p.join(mockDir, 'data'), settingsFile: p.join(mockDir, 'data', 'settings.json') };
});

const { t } = require('../../src/renderer/i18n');
const VaultService = require('../../src/main/services/VaultService');
const VaultOpenRequest = require('../../src/renderer/services/VaultOpenRequest');
const panel = require('../../src/renderer/ui/panels/NotesPanel');

const vault = path.join(mockDir, 'Second brain');
let api;
let deps;
let root;
let inflight = 0;

/** window.electron_api.vault, as vault.ipc.js and the preload make it. */
function bridge() {
  const wrap = (fn) => jest.fn(async (...args) => {
    inflight++;
    try {
      return { success: true, ...(await fn(...args)) };
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      inflight--;
    }
  });
  return {
    status: wrap(async (opts) => ({ status: await VaultService.status(opts) })),
    known: wrap(async () => ({ vaults: [
      { id: 'k1', name: 'Second brain', path: vault, available: true },
      { id: 'k2', name: 'Gone', path: path.join(mockDir, 'gone'), available: false },
    ] })),
    connect: wrap(async () => ({ status: await VaultService.connect(vault) })),
    disconnect: wrap(async () => ({ status: VaultService.disconnect() })),
    setOptions: wrap(async (opts) => ({ status: await VaultService.setOptions(opts) })),
    search: wrap((query, opts) => VaultService.search(query, opts)),
    read: wrap(async (p) => ({ note: await VaultService.read(p) })),
    resolve: wrap((target, from) => VaultService.resolve(target, from)),
    appendDaily: wrap((text) => VaultService.appendDaily({ text })),
    createNote: wrap((params) => VaultService.createNote(params)),
    openInObsidian: wrap(async () => ({})),
    reveal: wrap(async () => ({})),
  };
}

function write(rel, text) {
  const file = path.join(vault, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Advance the clock, then let disk reads and their rendering finish (see issuesPanel.test.js). */
async function flush(ms = 0) {
  await jest.advanceTimersByTimeAsync(ms);
  const deadline = process.hrtime.bigint() + 10_000_000_000n;
  for (let quiet = 0; quiet < 10 && process.hrtime.bigint() < deadline;) {
    await new Promise((resolve) => realImmediate(resolve));
    quiet = inflight === 0 ? quiet + 1 : 0;
  }
}

const $ = (selector) => root.querySelector(selector);
const rows = () => [...root.querySelectorAll('.notes-row')].map((r) => r.dataset.path).sort();
const title = () => $('.note-title')?.textContent ?? null;
const ask = (notePath) => window.dispatchEvent(new CustomEvent('ct-vault-open', { detail: { path: notePath } }));

async function mount({ connected = true } = {}) {
  if (connected) await VaultService.connect(vault);
  await panel.loadPanel(root);
  await flush();
}

function type(text) {
  $('.notes-search').value = text;
  $('.notes-search').dispatchEvent(new Event('input', { bubbles: true }));
}

beforeAll(() => VaultOpenRequest.listen());

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'performance', 'Date'] });
  fs.rmSync(mockDir, { recursive: true, force: true, maxRetries: 5 });
  fs.mkdirSync(path.join(mockDir, 'data'), { recursive: true });
  write('Auth plan.md', '---\ntags: [work]\naliases: [login]\n---\nDecided with [[Budget]] and [[Team/Ana]].\n\n## Scope\n\nSee [[Nobody]]. #security\n');
  write('Budget.md', 'Numbers. Back to [[Auth plan#Scope|the scope]].\n');
  write('Team/Ana.md', 'Works on auth.\n\n![[Budget]]\n');
  VaultService._reset();
  panel._reset();
  api = { vault: bridge() };
  deps = { api, showToast: jest.fn() };
  panel.init(deps);
  document.body.innerHTML = '<div id="notes-panel-root"></div>';
  root = document.getElementById('notes-panel-root');
});

afterEach(async () => {
  await flush(1000);
  panel._reset();
  jest.useRealTimers();
});

afterAll(() => fs.rmSync(mockDir, { recursive: true, force: true, maxRetries: 5 }));

describe('without a vault', () => {
  test('offers Obsidian\'s vaults by name and a folder, and connects nothing by itself', async () => {
    await mount({ connected: false });
    expect($('.empty-guide-title').textContent).toBe(t('notes.connect.title'));
    expect([...root.querySelectorAll('.empty-guide-example')].map((b) => b.textContent)).toEqual(['Second brain']);
    expect(api.vault.connect).not.toHaveBeenCalled();

    $('.empty-guide-example').click();
    await flush();
    expect(api.vault.connect).toHaveBeenCalledWith('k1');
    expect($('.notes-vault').textContent).toBe('Second brain');
    expect($('.notes-count').textContent).toBe('3');
    expect(rows()).toEqual(['Auth plan.md', 'Budget.md', 'Team/Ana.md']);
  });

  test('a closed folder dialog changes nothing, a refused folder says why', async () => {
    await mount({ connected: false });
    api.vault.connect.mockResolvedValueOnce({ success: true, canceled: true });
    $('.empty-guide-action').click();
    await flush();
    expect(deps.showToast).not.toHaveBeenCalled();

    api.vault.connect.mockResolvedValueOnce({ success: false, error: 'This folder cannot be used as a vault' });
    $('.empty-guide-action').click();
    await flush();
    expect(deps.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: t('notes.connect.failedHint') }));
    expect($('.empty-guide')).not.toBeNull();
  });
});

describe('search', () => {
  test('waits for the typing to stop, and an older answer never replaces a newer one', async () => {
    await mount();
    api.vault.search.mockClear();
    const answers = {};
    api.vault.search.mockImplementation((query) => new Promise((resolve) => { answers[query] = resolve; }));
    const found = (name) => ({ success: true, partial: false, results: [{ path: `${name}.md`, name, folder: '', mtime: 1, tags: [], aliases: [], backlinks: 0 }] });

    type('a');
    type('au');
    await flush(250);
    type('budget');
    await flush(250);
    expect(api.vault.search.mock.calls.map((c) => c[0])).toEqual(['au', 'budget']);

    answers.budget(found('Budget'));
    await flush();
    answers.au(found('Auth plan'));
    await flush();
    expect(rows()).toEqual(['Budget.md']);
  });

  test('inside the notes only when asked, and never for a tag', async () => {
    await mount();
    type('numbers');
    await flush(250);
    expect(rows()).toEqual([]);
    expect($('.notes-list').textContent).toContain(t('notes.search.none', { query: 'numbers' }));

    $('.notes-inside-input').click();
    await flush();
    expect(rows()).toEqual(['Budget.md']);
    expect($('.notes-row-line').textContent).toContain('Numbers.');

    type('#work');
    await flush(250);
    // A frontmatter tag, which the text search would not find as "#work".
    expect(rows()).toEqual(['Auth plan.md']);
  });
});

describe('a note', () => {
  const open = async (notePath) => {
    [...root.querySelectorAll('.notes-row')].find((r) => r.dataset.path === notePath).click();
    await flush();
  };

  test('shows its text, its tags, what it links to and what links to it', async () => {
    await mount();
    await open('Auth plan.md');
    expect(title()).toBe('Auth plan');
    expect($('.note-body').textContent).toContain('Decided with Budget');
    expect($('.note-body').textContent).not.toContain('aliases');
    expect($('.note-meta').textContent).toContain('login');
    expect([...root.querySelectorAll('.note-tag-chip')].map((c) => c.textContent)).toEqual(['#work', '#security']);
    const [to, from] = [...root.querySelectorAll('.note-related')]
      .map((s) => [...s.querySelectorAll('.note-related-item')].map((i) => i.textContent));
    expect(to).toEqual(['Budget', 'Ana', 'Nobody']);
    expect(from).toEqual(['Budget']);
    expect($('.notes-row.selected').dataset.path).toBe('Auth plan.md');
  });

  test('a wikilink opens the note main resolves, on its heading, and Back returns', async () => {
    const scrolled = [];
    Element.prototype.scrollIntoView = function scroll() { scrolled.push(this.textContent); };
    await mount();
    await open('Budget.md');
    $('.note-body a.note-link').click();
    await flush();
    expect(api.vault.resolve).toHaveBeenCalledWith('Auth plan', 'Budget.md');
    expect(title()).toBe('Auth plan');
    expect(scrolled).toEqual(['Scope']);

    $('[data-action="back"]').click();
    await flush();
    expect(title()).toBe('Budget');
    expect($('[data-action="back"]')).toBeNull();
    delete Element.prototype.scrollIntoView;
  });

  test('a link to a note that does not exist offers to create it, and creates nothing by itself', async () => {
    await mount();
    await open('Auth plan.md');
    [...root.querySelectorAll('.note-body a.note-link')].find((a) => a.textContent === 'Nobody').click();
    await flush();
    expect(title()).toBe('Auth plan');
    expect(api.vault.createNote).not.toHaveBeenCalled();
    const toast = deps.showToast.mock.calls[0][0];
    expect(toast.title).toBe(t('notes.create.missing', { name: 'Nobody' }));

    toast.onAction();
    const modal = document.getElementById('notes-create-modal');
    expect(modal.querySelector('#notes-create-name').value).toBe('Nobody');
    modal.querySelector('#notes-create-text').value = 'Hello';
    modal.querySelector('.btn-primary').click();
    await flush();
    expect(title()).toBe('Nobody');
    expect(fs.readFileSync(path.join(vault, 'Nobody.md'), 'utf8')).toContain('Hello');
  });

  test('a tag lists the notes that carry it', async () => {
    await mount();
    await open('Auth plan.md');
    $('.note-body .note-tag').click();
    await flush();
    expect($('.notes-search').value).toBe('#security');
    expect(rows()).toEqual(['Auth plan.md']);
  });

  test('an embedded note is read and drawn in place', async () => {
    await mount();
    await open('Team/Ana.md');
    expect($('.note-embed .note-embed-body').textContent).toContain('Numbers.');
    // Its links are read from the embedded note, not from the one around it.
    $('.note-embed-body a.note-link').click();
    await flush();
    expect(api.vault.resolve).toHaveBeenLastCalledWith('Auth plan', 'Budget.md');
  });

  test('an embed read while the note was re-read is still drawn', async () => {
    await mount();
    let answer;
    const real = api.vault.read.getMockImplementation();
    api.vault.read.mockImplementation((p) => (p === 'Budget.md' ? new Promise((resolve) => { answer = () => resolve(real(p)); }) : real(p)));
    await open('Team/Ana.md');
    window.dispatchEvent(new Event('focus'));
    await flush();
    answer();
    await flush();
    expect($('.note-embed-body').textContent).toContain('Numbers.');
  });

  test('hostile content reaches the page as text', async () => {
    const html = '<img src=x onerror="window.pwned=1">';
    write('Evil.md', `---\ntags: ["${html}"]\naliases: ["${html}"]\n---\n${html}\n\n[[${html}]] ![s](//evil/share/x.png)\n\n<script>window.pwned=1</script>\n\n[go](javascript:window.pwned=1)\n`);
    await mount();
    await open('Evil.md');
    expect(title()).toBe('Evil');
    expect(root.querySelector('img, script, [onerror]')).toBeNull();
    for (const a of root.querySelectorAll('.note-body a')) {
      expect(a.getAttribute('href')).toBe('#');
      a.click();
    }
    await flush();
    expect(window.pwned).toBeUndefined();
  });

  test('an edit made elsewhere shows when the window gets the focus', async () => {
    await mount();
    await open('Budget.md');
    write('Budget.md', 'New numbers, longer than before.\n');
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect($('.note-body').textContent).toContain('New numbers');
  });
});

describe('ct-vault-open', () => {
  test('before the screen was ever mounted', async () => {
    ask('Budget.md');
    await mount();
    expect(title()).toBe('Budget');
  });

  test('once it is on screen', async () => {
    await mount();
    ask('Team/Ana.md');
    await flush();
    expect(title()).toBe('Ana');
  });

  test('while its first status is still on its way', async () => {
    await VaultService.connect(vault);
    const loading = panel.loadPanel(root);
    ask('Budget.md');
    await loading;
    await flush();
    expect(title()).toBe('Budget');
  });

  test('after the user left the tab, it waits for the way back', async () => {
    await mount();
    panel.cleanup();
    ask('Budget.md');
    await flush();
    expect(title()).toBeNull();
    await panel.loadPanel(root);
    await flush();
    expect(title()).toBe('Budget');
  });
});

describe('a folder that is gone', () => {
  const unplug = () => fs.renameSync(vault, `${vault}.away`);
  const plug = () => fs.renameSync(`${vault}.away`, vault);

  test('is said at once, never shown as an empty vault, and comes back', async () => {
    await VaultService.connect(vault);
    unplug();
    await mount({ connected: false });
    expect($('[data-empty-state="notes-missing"]')).not.toBeNull();
    expect(root.textContent).toContain('Second brain');
    expect($('.notes-list')).toBeNull();

    plug();
    $('.empty-guide-action').click();
    await flush();
    expect(rows()).toHaveLength(3);
  });

  test('is said when it goes while the screen is open', async () => {
    await mount();
    unplug();
    type('budget');
    await flush(250);
    expect($('[data-empty-state="notes-missing"]')).not.toBeNull();
    plug();
  });
});

describe('actions', () => {
  test('the two switches save what Claude may do, and writing needs reading', async () => {
    await mount();
    const read = $('[data-option="mcpRead"]');
    const writing = $('[data-option="mcpWrite"]');
    expect([read.checked, writing.checked]).toEqual([true, false]);

    writing.click();
    await flush();
    expect(JSON.parse(fs.readFileSync(path.join(mockDir, 'data', 'vault.json'), 'utf8')).mcpWrite).toBe(true);

    read.click();
    await flush();
    expect([read.checked, writing.checked, writing.disabled]).toEqual([false, false, true]);

    api.vault.setOptions.mockResolvedValueOnce({ success: false, error: 'disk full' });
    read.click();
    await flush();
    expect(read.checked).toBe(false);
    expect(deps.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: t('notes.access.failed') }));
  });

  test('a refused write keeps the form and what was typed', async () => {
    await mount();
    $('[data-action="daily"]').click();
    const modal = document.getElementById('notes-daily-modal');
    expect(modal.textContent).toContain('Claude Terminal');
    modal.querySelector('#notes-daily-text').value = 'Shipped it';
    api.vault.appendDaily.mockResolvedValueOnce({ success: false, error: 'EACCES' });
    modal.querySelector('.btn-primary').click();
    await flush(300);
    expect(modal.isConnected).toBe(true);
    expect(modal.querySelector('#notes-daily-text').value).toBe('Shipped it');

    modal.querySelector('.btn-primary').click();
    await flush();
    await flush(300); // the modal's closing animation
    expect(modal.isConnected).toBe(false);
    expect($('.note-body').textContent).toContain('Shipped it');
  });

  test('disconnecting asks first and leaves the notes alone', async () => {
    await mount();
    $('[data-action="disconnect"]').click();
    document.querySelector('.confirm-btn-cancel').click();
    await flush(300);
    expect(api.vault.disconnect).not.toHaveBeenCalled();

    $('[data-action="disconnect"]').click();
    document.querySelector('.confirm-btn-ok').click();
    await flush(300);
    expect($('.empty-guide-title').textContent).toBe(t('notes.connect.title'));
    expect(fs.existsSync(path.join(vault, 'Budget.md'))).toBe(true);
  });

  test('Open in Obsidian is offered for an Obsidian vault only', async () => {
    await mount();
    ask('Budget.md');
    await flush();
    expect($('[data-action="obsidian"]')).toBeNull();

    fs.mkdirSync(path.join(vault, '.obsidian'));
    $('[data-action="refresh"]').click();
    await flush();
    ask('Auth plan.md');
    await flush();
    $('[data-action="obsidian"]').click();
    expect(api.vault.openInObsidian).toHaveBeenCalledWith('Auth plan.md');
  });
});
