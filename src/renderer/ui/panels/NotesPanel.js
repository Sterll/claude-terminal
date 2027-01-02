/**
 * Notes screen: the user's notes vault (any folder of Markdown notes, an
 * Obsidian vault in particular), searched and read here. This is where a vault
 * is connected, and where the user decides what Claude may do with it.
 *
 * Everything goes through `electron_api.vault` (VaultService in main): this
 * file names notes by vault-relative path, never touches the disk, and never
 * hands over a folder. Notes are read, not edited: the two writes offered, a
 * new note and an addition to today's, only ever add.
 *
 * A vault whose folder is gone (an unplugged drive) is a state of its own.
 * Main says so in `status()`, and every refused read or search asks it again,
 * so the screen never answers an unplugged drive with an empty list.
 *
 * Lazy-loaded (see `_LAZY_PANELS` in renderer.js). The note's rendering and
 * the list's HTML are in `notes/noteView.js`. What was on screen survives
 * leaving the tab, and is refreshed on the way back and whenever the window
 * gets the focus, which is when a note edited in Obsidian is worth re-reading.
 */

'use strict';

const { t } = require('../../i18n');
const { escapeHtml } = require('../../utils');
const MarkdownRenderer = require('../../services/MarkdownRenderer');
const VaultOpenRequest = require('../../services/VaultOpenRequest');
const { mountEmptyState } = require('../components/EmptyState');
const Modal = require('../components/Modal');
const { noteName, noteFolder } = require('../../../shared/vault-format');
const view = require('./notes/noteView');

const SEARCH_DEBOUNCE_MS = 200;
const LIST_LIMIT = 200;
const CONTENT_LIMIT = 50; // main's own ceiling for a search inside the notes
const MAX_EMBEDS = 10;
const MAX_KNOWN = 6;
const MAX_TRAIL = 50;

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  book: svg('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7M9 11h5"/>'),
  missing: svg('<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  today: svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M12 14v4M10 16h4"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>'),
  folder: svg('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'),
  disconnect: svg('<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><path d="M12 2v10"/>'),
  back: svg('<path d="M19 12H5M12 19l-7-7 7-7"/>'),
  external: svg('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6M10 14L21 3"/>'),
};

let deps = { api: null, showToast: () => {} };
let root = null;
let state = null;
let listeners = [];
let searchTimer = null;
// Each counts the requests sent: an answer that is not the latest is dropped.
let syncSeq = 0;
let listSeq = 0;
let noteSeq = 0;

function init(injected) {
  deps = { ...deps, ...injected };
}

const bridge = () => deps.api.vault;

/** A bridge call that always answers `{ success }`, even when main could not. */
async function ask(call) {
  try {
    return (await call()) || { success: false, error: '' };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function freshState() {
  return {
    status: null,       // what main last said of the vault
    error: null,        // the status itself could not be read
    known: [],          // vaults Obsidian knows, when none is connected
    ...freshVaultState(),
  };
}

/** What belongs to one vault, and goes with it. */
function freshVaultState() {
  return {
    query: '',
    inside: false,
    list: null,         // the last answer: { results, partial, query, inside }
    listError: null,
    selected: null,
    note: null,
    noteError: null,
    trail: [],          // notes left behind by following links, for Back
    wanted: null,       // a note asked for before the vault was ready
  };
}

/** Which of its five faces the screen shows. */
function mode() {
  if (state.error) return 'error';
  if (!state.status) return 'loading';
  if (!state.status.connected) return 'disconnected';
  return state.status.missing ? 'missing' : 'vault';
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Vault ────────────────────────────────────────────────────────────────────

/** Take main's word on the vault: a new one starts from a clean screen. */
function applyStatus(res) {
  const before = state.status?.path;
  state.error = res.success ? null : (res.error || t('common.errorOccurred'));
  if (!res.success) return;
  state.status = res.status;
  if (before !== undefined && before !== res.status.path) {
    Object.assign(state, freshVaultState(), { wanted: state.wanted });
  }
}

/** Read the vault again: its status, then the list and the note on screen. */
async function sync({ refresh = false } = {}) {
  const mine = ++syncSeq;
  const res = await ask(() => bridge().status({ refresh }));
  if (mine !== syncSeq) return;
  applyStatus(res);
  if (mode() === 'disconnected') {
    const known = await ask(() => bridge().known());
    if (mine !== syncSeq) return;
    state.known = known.success ? known.vaults.filter((v) => v.available) : [];
    state.wanted = null; // a note of a vault that is not connected any more
  }
  render();
  if (mode() !== 'vault') return;
  const wanted = state.wanted;
  state.wanted = null;
  await Promise.all([
    loadList({ silent: !!state.list }),
    wanted ? openNote(wanted) : state.selected ? openNote(state.selected, { silent: true, redraw: refresh }) : null,
  ]);
}

/**
 * A read or a search was refused. Most refusals are the vault itself having
 * gone away, which main knows and the error alone does not say in a way to
 * rely on.
 * @returns {Promise<boolean>} whether the whole screen changed
 */
async function vaultLost() {
  const mine = ++syncSeq;
  const res = await ask(() => bridge().status());
  if (mine !== syncSeq) return true;
  applyStatus(res);
  if (mode() === 'vault') return false;
  await sync();
  return true;
}

async function connect(knownId) {
  const res = await ask(() => bridge().connect(knownId));
  if (res.canceled) return;
  if (!res.success) {
    deps.showToast({ type: 'error', title: t('notes.connect.failed'), message: t('notes.connect.failedHint') });
    return;
  }
  await sync();
}

async function disconnect() {
  const confirmed = await Modal.showConfirm({
    title: t('notes.disconnect.title', { name: state.status.name }),
    message: t('notes.disconnect.text'),
    confirmLabel: t('notes.disconnect.confirm'),
  });
  if (!confirmed) return;
  const res = await ask(() => bridge().disconnect());
  if (!res.success) deps.showToast({ type: 'error', title: t('common.errorOccurred'), message: res.error });
  await sync();
}

async function setAccess(input) {
  const res = await ask(() => bridge().setOptions({ [input.dataset.option]: input.checked }));
  if (res.success) state.status = res.status;
  else deps.showToast({ type: 'error', title: t('notes.access.failed'), message: res.error });
  render(); // what is saved, whatever the switch was moved to
}

// ── List ─────────────────────────────────────────────────────────────────────

async function loadList({ silent = false } = {}) {
  const mine = ++listSeq;
  const { query } = state;
  // Tags are in the index, frontmatter ones included; the text only has some.
  const inside = state.inside && !!query && !query.startsWith('#');
  const limit = inside ? CONTENT_LIMIT : LIST_LIMIT;
  if (!silent) root?.querySelector('.notes-list')?.classList.add('loading');
  const res = await ask(() => bridge().search(query, { content: inside, limit }));
  if (mine !== listSeq) return;
  if (!res.success) {
    if (await vaultLost() || mine !== listSeq) return;
    state.list = null;
    state.listError = res.error;
  } else {
    const list = { results: res.results, partial: !!res.partial, query, inside, limit };
    const unchanged = silent && same(list, state.list);
    state.list = list;
    state.listError = null;
    // Redrawing the same rows would only take the focus off one.
    if (unchanged) {
      root?.querySelector('.notes-list')?.classList.remove('loading');
      return;
    }
  }
  renderList();
}

/** Search for `query` now, as a tag click does; typing goes through the timer. */
function searchFor(query) {
  clearTimeout(searchTimer);
  state.query = query;
  const input = root.querySelector('.notes-search');
  if (input && input.value.trim() !== query) input.value = query;
  return loadList();
}

// ── Note ─────────────────────────────────────────────────────────────────────

/**
 * Show a note. `silent` is a re-read of the one on screen: nothing moves
 * unless the note did, or `redraw` asks for its embeds to be read again too.
 */
async function openNote(path, { subpath = '', silent = false, redraw = false, back = false } = {}) {
  const mine = ++noteSeq;
  if (!silent && !back && state.note && state.selected !== path) {
    state.trail = [...state.trail, state.selected].slice(-MAX_TRAIL);
  }
  state.selected = path;
  markSelected();
  if (!silent) root?.querySelector('.notes-note')?.classList.add('loading');
  const res = await ask(() => bridge().read(path));
  if (mine !== noteSeq) return;
  if (!res.success) {
    if (await vaultLost() || mine !== noteSeq) return;
    state.note = null;
    state.noteError = res.error;
    renderNote();
    return;
  }
  const unchanged = silent && !redraw && same(res.note, state.note);
  const keepScroll = silent && state.note?.path === res.note.path;
  state.note = res.note;
  state.noteError = null;
  // Main may know it under another spelling of the same path.
  state.selected = res.note.path;
  markSelected();
  if (unchanged) root?.querySelector('.notes-note')?.classList.remove('loading');
  else renderNote({ keepScroll });
  if (subpath) scrollToHeading(subpath);
}

/** A [[link]]: main says which note it is, from the one it is written in. */
async function followLink(target, { subpath = '', from = state.selected } = {}) {
  if (!target) {
    scrollToHeading(subpath);
    return;
  }
  const res = await ask(() => bridge().resolve(target, from));
  if (res.success && res.path) {
    if (res.path === state.selected && subpath) scrollToHeading(subpath);
    else await openNote(res.path, { subpath });
    return;
  }
  if (!res.success && await vaultLost()) return;
  deps.showToast({
    type: 'info',
    title: t('notes.create.missing', { name: target }),
    action: t('notes.create.createIt'),
    onAction: () => openCreate({ title: noteName(target), folder: noteFolder(target) }),
  });
}

function goBack() {
  const path = state.trail[state.trail.length - 1];
  if (!path) return;
  state.trail = state.trail.slice(0, -1);
  openNote(path, { back: true });
}

function scrollToHeading(subpath) {
  const body = root?.querySelector('.note-body');
  const wanted = view.headingKey(subpath);
  if (!body || !wanted) return;
  const heading = [...body.querySelectorAll('h1, h2, h3, h4, h5, h6')]
    .find((h) => !h.closest('.note-embed') && view.headingKey(h.textContent) === wanted);
  heading?.scrollIntoView?.({ block: 'start' });
}

/** Read the notes embedded in the one on screen and put them in their place. */
async function fillEmbeds(body) {
  const embeds = [...body.querySelectorAll('.note-embed[data-path]')].slice(0, MAX_EMBEDS);
  await Promise.all(embeds.map(async (embed) => {
    const res = await ask(() => bridge().read(embed.dataset.path));
    // Another note may be on screen by now, and this one's text gone with it.
    if (!embed.isConnected || !res.success || res.note.tooLarge) return;
    const { subpath } = embed.dataset;
    const text = subpath ? view.sectionOf(res.note.body, subpath) : res.note.body;
    if (text === null) return;
    const inner = document.createElement('div');
    inner.className = 'note-embed-body';
    inner.appendChild(view.noteFragment({ ...res.note, body: text }, MarkdownRenderer.render, { embeds: false }));
    embed.appendChild(inner);
    MarkdownRenderer.postProcess(inner);
  }));
}

// ── Writing ──────────────────────────────────────────────────────────────────

/** A small form in a modal. It closes once `submit` says the write is done. */
function openForm({ id, title, content, submitLabel, submit }) {
  let busy = false;
  const send = async (modal) => {
    if (busy) return;
    busy = true;
    const button = modal.querySelector('.btn-primary');
    button.disabled = true;
    try {
      if (await submit(modal)) Modal.closeModal(modal);
    } finally {
      busy = false;
      button.disabled = false;
    }
  };
  const modal = Modal.createModal({
    id,
    title,
    content,
    buttons: [
      { label: t('common.cancel'), action: 'cancel', onClick: (m) => Modal.closeModal(m) },
      { label: submitLabel, action: 'submit', primary: true, onClick: send },
    ],
  });
  modal.addEventListener('keydown', (event) => {
    // Enter sends from a one-line field, and with Ctrl or Cmd from the text.
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.target.matches('input') || (event.target.matches('textarea') && (event.ctrlKey || event.metaKey))) {
      event.preventDefault();
      send(modal);
    }
  });
  Modal.showModal(modal);
  return modal;
}

function openCreate({ title = '', folder = '' } = {}) {
  openForm({
    id: 'notes-create-modal',
    title: t('notes.create.title'),
    submitLabel: t('notes.create.submit'),
    content: `
      <div class="form-group"><label for="notes-create-name">${escapeHtml(t('notes.create.name'))}</label>
        <input type="text" id="notes-create-name" value="${escapeHtml(title)}" maxlength="120" spellcheck="false"></div>
      <div class="form-group"><label for="notes-create-folder">${escapeHtml(t('notes.create.folder'))}</label>
        <input type="text" id="notes-create-folder" value="${escapeHtml(folder)}" placeholder="${escapeHtml(t('notes.create.folderHint'))}" spellcheck="false"></div>
      <div class="form-group"><label for="notes-create-text">${escapeHtml(t('notes.create.text'))}</label>
        <textarea id="notes-create-text" class="notes-form-text"></textarea></div>`,
    submit: async (modal) => {
      const nameInput = modal.querySelector('#notes-create-name');
      const name = nameInput.value.trim();
      if (!name) {
        nameInput.focus();
        return false;
      }
      const place = modal.querySelector('#notes-create-folder').value.trim();
      const res = await ask(() => bridge().createNote({
        title: name,
        content: modal.querySelector('#notes-create-text').value,
        // Absent, not empty: an empty folder means the vault's root, and
        // Obsidian may be set to put new notes elsewhere.
        ...(place ? { folder: place } : {}),
      }));
      return written(res, t('notes.create.failed'));
    },
  });
}

function openDaily() {
  openForm({
    id: 'notes-daily-modal',
    title: t('notes.daily.title'),
    submitLabel: t('notes.daily.submit'),
    content: `
      <p class="modal-prompt-message">${escapeHtml(t('notes.daily.hint', { heading: state.status.dailyHeading }))}</p>
      <div class="form-group"><label for="notes-daily-text">${escapeHtml(t('notes.daily.text'))}</label>
        <textarea id="notes-daily-text" class="notes-form-text"></textarea></div>`,
    submit: async (modal) => {
      const input = modal.querySelector('#notes-daily-text');
      if (!input.value.trim()) {
        input.focus();
        return false;
      }
      return written(await ask(() => bridge().appendDaily(input.value)), t('notes.daily.failed'));
    },
  });
}

/** After a write: say a refusal and keep the form, or show the note written. */
async function written(res, failedTitle) {
  if (!res.success) {
    deps.showToast({ type: 'error', title: failedTitle, message: res.error });
    await vaultLost();
    return false;
  }
  // Not awaited: the form can close, the note is on disk.
  sync();
  openNote(res.path);
  return true;
}

async function simple(call) {
  const res = await ask(call);
  if (res.success) return;
  deps.showToast({ type: 'error', title: t('common.errorOccurred'), message: res.error });
  await vaultLost();
}

// ── Rendering ────────────────────────────────────────────────────────────────

/** Draw the screen for what is known of the vault. The vault's own frame is kept while it is the same one. */
function render() {
  if (!root) return;
  const current = mode();
  if (current === 'vault') {
    if (root.dataset.vault !== state.status.path) {
      renderFrame();
      renderList();
      renderNote();
    }
    renderStatus();
    return;
  }
  delete root.dataset.vault;
  if (current === 'loading') {
    root.innerHTML = `<div class="notes-state">${escapeHtml(t('common.loading'))}</div>`;
  } else if (current === 'error') {
    mountEmptyState(root, {
      id: 'notes-error',
      icon: ICONS.book,
      title: t('notes.statusFailed'),
      purpose: state.error,
      action: { label: t('notes.retry'), onClick: () => sync() },
    });
  } else if (current === 'missing') {
    mountEmptyState(root, {
      id: 'notes-missing',
      icon: ICONS.missing,
      title: t('notes.missing.title', { name: state.status.name }),
      purpose: t('notes.missing.text', { path: state.status.path }),
      action: { label: t('notes.missing.retry'), onClick: () => sync({ refresh: true }) },
      links: [
        { label: t('notes.missing.other'), onClick: () => connect() },
        { label: t('notes.actions.disconnect'), onClick: () => disconnect() },
      ],
    });
  } else {
    mountEmptyState(root, {
      id: 'notes',
      icon: ICONS.book,
      title: t('notes.connect.title'),
      // The saved vault could not be read: it is not "no vault yet".
      purpose: state.status.error ? t('notes.connect.lostSetting') : t('notes.connect.purpose'),
      action: { label: t('notes.connect.choose'), onClick: () => connect() },
      examples: { label: t('notes.connect.known'), items: knownItems() },
    });
  }
}

/** Obsidian's vaults by name; two of the same name also say where they are. */
function knownItems() {
  const known = state.known.slice(0, MAX_KNOWN);
  return known.map((v) => {
    const twin = known.some((o) => o !== v && o.name === v.name);
    return { label: twin ? `${v.name} (${v.path})` : v.name, icon: ICONS.book, onClick: () => connect(v.id) };
  });
}

function renderFrame() {
  const { name, path } = state.status;
  root.dataset.vault = path;
  root.innerHTML = `
    <div class="notes-panel">
      <div class="notes-header">
        <h2 class="notes-title">${escapeHtml(t('notes.title'))}</h2>
        <span class="notes-vault" title="${escapeHtml(path)}">${escapeHtml(name)}</span>
        <span class="notes-count"></span>
        <span class="notes-spacer"></span>
        <button type="button" class="btn-sm btn-secondary" data-action="daily">${ICONS.today}${escapeHtml(t('notes.actions.daily'))}</button>
        <button type="button" class="btn-sm notes-primary" data-action="create">${ICONS.plus}${escapeHtml(t('notes.actions.create'))}</button>
        ${iconButton('refresh', ICONS.refresh, t('notes.actions.refresh'))}
        ${iconButton('reveal', ICONS.folder, t('notes.actions.reveal'))}
        ${iconButton('disconnect', ICONS.disconnect, t('notes.actions.disconnect'))}
      </div>
      <div class="notes-body">
        <div class="notes-side">
          <div class="notes-find">
            <input type="search" class="notes-search" placeholder="${escapeHtml(t('notes.search.placeholder'))}" aria-label="${escapeHtml(t('notes.search.placeholder'))}" spellcheck="false">
            <label class="notes-inside"><input type="checkbox" class="notes-inside-input"> ${escapeHtml(t('notes.search.inside'))}</label>
          </div>
          <div class="notes-list"></div>
          <div class="notes-access">
            ${accessRow('mcpRead', t('notes.access.read'))}
            ${accessRow('mcpWrite', t('notes.access.write'))}
          </div>
        </div>
        <div class="notes-note"></div>
      </div>
    </div>`;
  root.querySelector('.notes-search').value = state.query;
  root.querySelector('.notes-inside-input').checked = state.inside;
  MarkdownRenderer.attachInteractivity(root.querySelector('.notes-note'));
}

function iconButton(action, icon, label) {
  return `<button type="button" class="notes-icon-btn" data-action="${action}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon}</button>`;
}

function accessRow(option, label) {
  return `<label class="notes-access-row">
    <span class="notes-access-text"><span class="notes-access-label">${escapeHtml(label)}</span><span class="notes-access-hint"></span></span>
    <span class="settings-toggle"><input type="checkbox" data-option="${option}"><span class="settings-toggle-slider"></span></span>
  </label>`;
}

/** What may change while the same vault stays on screen: its count and the two switches. */
function renderStatus() {
  const { notes, mcpRead, mcpWrite } = state.status;
  root.querySelector('.notes-count').textContent = String(Number(notes) || 0);
  const set = (option, { checked, disabled, hint }) => {
    const input = root.querySelector(`[data-option="${option}"]`);
    const row = input.closest('.notes-access-row');
    input.checked = checked;
    input.disabled = disabled;
    row.classList.toggle('disabled', disabled);
    row.querySelector('.notes-access-hint').textContent = hint;
  };
  set('mcpRead', { checked: mcpRead, disabled: false, hint: t('notes.access.readHint') });
  // The MCP server refuses both once reading is off (tools/vault.js).
  set('mcpWrite', {
    checked: mcpRead && mcpWrite,
    disabled: !mcpRead,
    hint: mcpRead ? t('notes.access.writeHint') : t('notes.access.writeNeedsRead'),
  });
}

function renderList() {
  const el = root?.querySelector('.notes-list');
  if (!el) return;
  el.classList.remove('loading');
  if (state.listError !== null) {
    el.innerHTML = `<div class="notes-state"><p>${escapeHtml(t('notes.search.failed'))}</p><p class="notes-state-detail">${escapeHtml(state.listError)}</p>
      <button type="button" class="btn-sm btn-secondary" data-action="retry-list">${escapeHtml(t('notes.retry'))}</button></div>`;
    return;
  }
  if (!state.list) {
    el.innerHTML = `<div class="notes-state">${escapeHtml(t('common.loading'))}</div>`;
    return;
  }
  const { results, query } = state.list;
  const note = view.listNote({ ...state.list, status: state.status });
  const noteLine = note ? `<p class="notes-list-note">${escapeHtml(note)}</p>` : '';
  if (!results.length) {
    // A drive unplugged under a folder that stays there reads as an empty one.
    el.innerHTML = query
      ? `<div class="notes-state"><p>${escapeHtml(t('notes.search.none', { query }))}</p></div>${noteLine}`
      : `<div class="notes-state"><p>${escapeHtml(t('notes.search.empty'))}</p><p class="notes-state-detail">${escapeHtml(t('notes.search.emptyHint', { path: state.status.path }))}</p></div>`;
    return;
  }
  el.innerHTML = view.rowsHtml(results, state.selected) + noteLine;
}

/** Without redrawing the list, so the row just clicked keeps the focus. */
function markSelected() {
  root?.querySelectorAll('.notes-row').forEach((row) => {
    row.classList.toggle('selected', row.dataset.path === state.selected);
  });
}

function renderNote({ keepScroll = false } = {}) {
  const pane = root?.querySelector('.notes-note');
  if (!pane) return;
  pane.classList.remove('loading');
  const { note } = state;
  if (!note) {
    pane.innerHTML = state.noteError !== null
      ? `<div class="notes-state"><p>${escapeHtml(t('notes.note.gone', { name: noteName(state.selected) }))}</p></div>`
      : `<div class="notes-state">${ICONS.book}<p>${escapeHtml(t('notes.note.pick'))}</p></div>`;
    return;
  }
  const scrollTop = keepScroll ? pane.scrollTop : 0;
  const meta = [note.path, note.mtime ? view.relativeTime(note.mtime) : '', ...(note.aliases || [])].filter(Boolean).join(' · ');
  pane.innerHTML = `
    <article class="note">
      <header class="note-head">
        <div class="note-head-top">
          ${state.trail.length ? iconButton('back', ICONS.back, t('notes.actions.back')) : ''}
          <h3 class="note-title">${escapeHtml(noteName(note.path))}</h3>
          ${state.status.isObsidian ? `<button type="button" class="btn-sm btn-secondary" data-action="obsidian">${ICONS.external}${escapeHtml(t('notes.actions.obsidian'))}</button>` : ''}
        </div>
        <p class="note-meta">${escapeHtml(meta)}</p>
        ${note.tags?.length ? `<div class="note-tags">${note.tags.map((tag) => `<button type="button" class="note-tag-chip" data-tag="${escapeHtml(tag)}">#${escapeHtml(tag)}</button>`).join('')}</div>` : ''}
      </header>
      <div class="note-body fv-markdown chat-msg-content"></div>
      ${note.tooLarge ? '' : view.relatedHtml(note)}
    </article>`;
  const body = pane.querySelector('.note-body');
  if (note.tooLarge) {
    body.textContent = t('notes.note.tooLarge');
  } else {
    body.appendChild(view.noteFragment(note, MarkdownRenderer.render));
    MarkdownRenderer.postProcess(body);
    fillEmbeds(body);
  }
  pane.scrollTop = scrollTop;
}

// ── Events ───────────────────────────────────────────────────────────────────

const ACTIONS = {
  create: () => openCreate(),
  daily: () => openDaily(),
  refresh: () => sync({ refresh: true }),
  reveal: () => simple(() => bridge().reveal()),
  obsidian: () => simple(() => bridge().openInObsidian(state.selected)),
  disconnect: () => disconnect(),
  back: () => goBack(),
  'retry-list': () => loadList(),
};

function onClick(event) {
  const { target } = event;
  // Links first: none of a note's own addresses may reach the page's. The web
  // ones were already sent to the browser by the renderer's own handler.
  const link = target.closest('.notes-note a');
  if (link) event.preventDefault();

  const tag = target.closest('[data-tag]');
  if (tag) return searchFor(`#${tag.dataset.tag}`);
  const wiki = target.closest('[data-target]');
  if (wiki) {
    // A link inside an embedded note is read from that note, not from this one.
    const from = wiki.closest('.note-embed-body')?.parentElement.dataset.path;
    return followLink(wiki.dataset.target, { subpath: wiki.dataset.subpath, from });
  }
  if (link) {
    const href = link.getAttribute('href') || '';
    if (href.length > 1 && href.startsWith('#')) scrollToHeading(href);
    return undefined;
  }

  const note = target.closest('.notes-row, .note-related-item');
  if (note) return openNote(note.dataset.path);
  const action = target.closest('[data-action]');
  return action ? ACTIONS[action.dataset.action]?.() : undefined;
}

function onInput(event) {
  if (!event.target.matches('.notes-search')) return;
  clearTimeout(searchTimer);
  const query = event.target.value.trim();
  searchTimer = setTimeout(() => {
    if (query !== state.query) searchFor(query);
  }, SEARCH_DEBOUNCE_MS);
}

function onChange(event) {
  if (event.target.matches('.notes-inside-input')) {
    state.inside = event.target.checked;
    if (state.query) loadList();
  } else if (event.target.dataset.option) {
    setAccess(event.target);
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function on(target, type, handler) {
  target.addEventListener(type, handler);
  listeners.push(() => target.removeEventListener(type, handler));
}

/** Mount (or re-mount) the screen: what was there is drawn at once, then refreshed. */
async function loadPanel(container) {
  cleanup();
  root = container;
  delete root.dataset.vault;
  if (!state) state = freshState();
  render();
  on(root, 'click', onClick);
  on(root, 'input', onInput);
  on(root, 'change', onChange);
  on(window, 'focus', () => sync());
  // A note asked for before the vault is known waits in the state for sync().
  listeners.push(VaultOpenRequest.subscribe((path) => {
    if (mode() === 'vault') openNote(path);
    else state.wanted = path;
  }));
  await sync();
}

/** Leave the tab: stop the listeners, keep what was loaded. */
function cleanup() {
  clearTimeout(searchTimer);
  for (const off of listeners) off();
  listeners = [];
}

/** Tests only: forget everything, as a fresh start of the app would. */
function _reset() {
  cleanup();
  state = null;
  root = null;
}

module.exports = { init, loadPanel, cleanup, _reset };
