/**
 * The search across every past conversation: an overlay in the look of the
 * command palette, driven from the keyboard.
 *
 * What is found comes from an index a worker thread keeps (main/utils/
 * conversationIndex.js). Each result is a conversation, best first, with up to
 * three passages of it; the arrows go from passage to passage, and Enter opens
 * the conversation there (services/ConversationOpener.js).
 *
 * The index may still be reading when somebody searches, the first time above
 * all. Results then come from what it has read so far, the footer says how far
 * it is, and the list is asked for again as it advances, keeping the passage
 * that was selected.
 *
 * A passage is what somebody, or a model, wrote: it arrives as plain parts,
 * each escaped here before the matching ones are marked.
 */

'use strict';

const { escapeHtml } = require('../../utils/dom');
const { t, getCurrentLanguage } = require('../../i18n');
const { projectsState } = require('../../state');
const { can, isRemoteProject } = require('../../../shared/remote-capabilities');
const { parseQuery, isSearchable } = require('../../../shared/text-search');

const DEBOUNCE_MS = 160;
// While the index is being built, how often the open list is asked for again
const REFRESH_MS = 1500;
// Catching up with the last conversations takes a moment each time the search
// opens: only a build worth waiting for is shown
const SHOW_BUILD_MS = 400;
const PERIODS = [0, 7, 30, 90];

const ICON_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
const ICON_TALK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.6L3 21l1.9-5.6A8.5 8.5 0 1 1 21 11.5z"/></svg>';

let current = null; // the open overlay, there is only ever one

function dateOf(at) {
  if (!at) return '';
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  try {
    return date.toLocaleDateString(getCurrentLanguage(), { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
  } catch {
    return date.toLocaleDateString();
  }
}

/** A passage as markup: every part escaped, then the matching ones marked. */
function partsHtml(parts) {
  return (parts || [])
    .map(({ text, hit }) => (hit ? `<mark class="qp-hl">${escapeHtml(text)}</mark>` : escapeHtml(text)))
    .join('');
}

const ROLE_KEYS = { user: 'conversationSearch.you', session: 'conversationSearch.session' };
const roleLabel = (role) => (ROLE_KEYS[role] ? t(ROLE_KEYS[role]) : 'Claude');

const keyOf = (sessionId, excerpt) => `${sessionId}/${excerpt.uuid || excerpt.at}`;

/**
 * @param {Array<object>} conversations
 * @param {number} selected index among every passage of the list
 */
function resultsHtml(conversations, selected) {
  let index = -1;
  return conversations.map((c) => `
    <div class="cs-group" role="group" aria-label="${escapeHtml(c.title || t('sessions.untitled'))}">
      <div class="cs-group-head">
        <span class="cs-group-title">${escapeHtml(c.title || t('sessions.untitled'))}</span>
        ${c.archived ? `<span class="cs-badge">${escapeHtml(t('conversationSearch.archived'))}</span>` : ''}
        <span class="cs-group-count" title="${escapeHtml(t('conversationSearch.matches', { count: c.matches }))}">${escapeHtml(String(c.matches))}</span>
        <span class="cs-group-meta"><span class="cs-group-project">${escapeHtml(c.projectName || '')}</span><span>${escapeHtml(dateOf(c.at))}</span></span>
      </div>
      ${c.excerpts.map((excerpt) => {
        index++;
        return `<div class="cs-item${index === selected ? ' selected' : ''}" id="cs-item-${index}" role="option" aria-selected="${index === selected}" data-index="${index}">
          <span class="cs-item-role cs-item-role--${excerpt.role === 'assistant' ? 'claude' : 'you'}">${escapeHtml(roleLabel(excerpt.role))}</span>
          <span class="cs-item-text">${partsHtml(excerpt.parts)}</span>
        </div>`;
      }).join('')}
    </div>`).join('');
}

/**
 * @param {object} [opts]
 * @param {object|null} [opts.project] the project on screen, offered as a filter
 * @param {string} [opts.query] what to search for at once
 * @param {(conversation: object, excerpt: object, query: string) => void} [opts.onOpen]
 * @returns {{ close: () => void, element: HTMLElement }}
 */
function openConversationSearch({ project = null, query = '', onOpen } = {}) {
  if (current) {
    if (query) current.setQuery(query);
    current.focus();
    return current;
  }
  const api = window.electron_api.conversationSearch;
  const open = onOpen || ((...found) => require('../../services/ConversationOpener').openFound(...found)
    .catch((err) => console.error('[ConversationSearch] could not open the conversation:', err)));
  const scope = project ? can(project, 'conversationSearch') : { ok: false };
  const returnFocus = document.activeElement;

  const state = {
    query: '', projectOnly: false, days: 0,
    // What is on screen: the answer, the query it answers, every passage in order
    answer: null, answered: '', items: [], selected: 0,
    failed: false, asking: false,
    progress: null, buildingSince: 0, token: 0, refreshedAt: 0,
  };
  let debounceTimer = null;
  let refreshTimer = null;
  let closed = false;

  const overlay = document.createElement('div');
  overlay.className = 'quick-picker-overlay cs-overlay';
  overlay.innerHTML = `
    <div class="quick-picker cs-panel" tabindex="-1" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('conversationSearch.title'))}">
      <div class="quick-picker-search">
        ${ICON_SEARCH}
        <input type="text" class="cs-input" placeholder="${escapeHtml(t('conversationSearch.placeholder'))}" spellcheck="false" autocomplete="off"
          role="combobox" aria-expanded="true" aria-controls="cs-list" aria-label="${escapeHtml(t('conversationSearch.title'))}">
        <span class="quick-picker-shortcut">Esc</span>
      </div>
      <div class="cs-filters">
        <div class="cs-segment" data-filter="scope" role="group">
          <button type="button" class="cs-chip active" data-scope="all" aria-pressed="true">${escapeHtml(t('conversationSearch.allProjects'))}</button>
          ${project ? `<button type="button" class="cs-chip" data-scope="project" aria-pressed="false"${scope.ok ? '' : ` aria-disabled="true" title="${escapeHtml(t(scope.reasonKey))}"`}>${escapeHtml(project.name || '')}</button>` : ''}
        </div>
        <div class="cs-segment" data-filter="period" role="group">
          ${PERIODS.map((days) => `<button type="button" class="cs-chip${days ? '' : ' active'}" data-days="${days}" aria-pressed="${!days}">${escapeHtml(days ? t('conversationSearch.lastDays', { count: days }) : t('conversationSearch.anyTime'))}</button>`).join('')}
        </div>
      </div>
      <div class="cs-list" id="cs-list" role="listbox" aria-label="${escapeHtml(t('conversationSearch.title'))}"></div>
      <div class="cs-progress" hidden><div class="cs-progress-bar"></div></div>
      <div class="quick-picker-footer">
        <span class="cs-status" role="status"></span>
        <span class="cs-keys"><kbd>\u2191\u2193</kbd> ${escapeHtml(t('quickPicker.nav.navigate'))} &nbsp;<kbd>\u21b5</kbd> ${escapeHtml(t('quickPicker.nav.open'))}</span>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const input = overlay.querySelector('.cs-input');
  const list = overlay.querySelector('.cs-list');
  const status = overlay.querySelector('.cs-status');
  const progressEl = overlay.querySelector('.cs-progress');
  const progressBar = overlay.querySelector('.cs-progress-bar');

  // Said where a remote project's conversations would be looked for, and only
  // to somebody who has one.
  const remoteNote = projectsState.get().projects.some(isRemoteProject)
    ? `<p class="cs-note">${escapeHtml(t('conversationSearch.remote'))}</p>` : '';

  // Something to search for: a letter alone is not, nor is an empty quote
  const asks = () => isSearchable(parseQuery(state.query));
  const building = () => Boolean(state.progress?.building);
  const showsBuild = () => building() && (state.progress.first || Date.now() - state.buildingSince > SHOW_BUILD_MS);

  function messageHtml(title, hint = '') {
    return `<div class="cs-empty">${ICON_TALK}<p>${escapeHtml(title)}</p>${hint ? `<p class="cs-empty-hint">${escapeHtml(hint)}</p>` : ''}${remoteNote}</div>`;
  }

  function drawList() {
    input.removeAttribute('aria-activedescendant');
    if (!asks()) {
      list.innerHTML = messageHtml(t('conversationSearch.intro'), t('conversationSearch.hint'));
    } else if (state.failed) {
      list.innerHTML = messageHtml(t('conversationSearch.failed'));
    } else if (!state.answer) {
      list.innerHTML = messageHtml(t('conversationSearch.searching'));
    } else if (!state.items.length) {
      list.innerHTML = messageHtml(t('conversationSearch.noResults', { query: state.answered }), t('conversationSearch.hint'));
    } else {
      const { conversations, total } = state.answer;
      const more = total > conversations.length ? `<p class="cs-note">${escapeHtml(t('conversationSearch.firstShown', { count: conversations.length }))}</p>` : '';
      list.innerHTML = resultsHtml(conversations, state.selected) + more + remoteNote;
      input.setAttribute('aria-activedescendant', `cs-item-${state.selected}`);
    }
  }

  function drawStatus() {
    progressEl.hidden = !showsBuild();
    if (showsBuild()) {
      const percent = Math.min(100, Math.max(0, state.progress.percent || 0));
      progressBar.style.width = `${percent}%`;
      status.textContent = t('conversationSearch.indexing', { percent });
    } else if (state.answer?.total) {
      status.textContent = t('conversationSearch.summary', { conversations: state.answer.total, messages: state.answer.messages });
    } else {
      status.textContent = '';
    }
  }

  function select(index, { scroll = true } = {}) {
    if (!state.items.length) return;
    const next = Math.min(Math.max(index, 0), state.items.length - 1);
    list.querySelector('.cs-item.selected')?.classList.remove('selected');
    list.querySelector('[aria-selected="true"]')?.setAttribute('aria-selected', 'false');
    state.selected = next;
    const el = list.querySelector(`[data-index="${next}"]`);
    el?.classList.add('selected');
    el?.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', `cs-item-${next}`);
    if (!scroll || !el) return;
    // The first passage brings its conversation's title back in view with it
    const head = el.previousElementSibling?.classList.contains('cs-group-head') ? el.previousElementSibling : null;
    (next === 0 && head ? head : el).scrollIntoView?.({ block: 'nearest' });
  }

  /**
   * Ask for what is in the box. The answer is drawn only while it answers the
   * last question asked: a slower one that comes after it is dropped.
   * @param {{ keep?: boolean }} [opts] keep: same question, the index moved on
   */
  async function ask({ keep = false } = {}) {
    clearTimeout(debounceTimer);
    const token = ++state.token;
    const { query: asked } = state;
    state.refreshedAt = Date.now();
    if (!asks()) {
      Object.assign(state, { answer: null, answered: '', items: [], selected: 0, failed: false });
      drawList();
      drawStatus();
      return;
    }
    let answer;
    try {
      answer = await api.query({ query: asked, projectId: state.projectOnly ? project.id : null, days: state.days });
    } catch (err) {
      answer = { success: false, error: err?.message };
    }
    if (closed || token !== state.token) return;
    state.failed = !answer?.success;
    if (state.failed) console.warn('[ConversationSearch]', answer?.error);
    const was = keep ? state.items[state.selected] : null;
    state.answer = state.failed ? null : answer;
    state.answered = asked.trim();
    state.items = (state.answer?.conversations || []).flatMap((conversation) => conversation.excerpts.map((excerpt) => ({ conversation, excerpt, key: keyOf(conversation.sessionId, excerpt) })));
    state.selected = was ? Math.max(0, state.items.findIndex((item) => item.key === was.key)) : 0;
    const scrollTop = keep ? list.scrollTop : 0;
    drawList();
    list.scrollTop = scrollTop;
    drawStatus();
  }

  function setQuery(value) {
    input.value = value;
    state.query = value;
    ask();
  }

  function onProgress(progress) {
    if (closed) return;
    const wasBuilding = building();
    if (progress.building && !wasBuilding) state.buildingSince = Date.now();
    state.progress = progress;
    drawStatus();
    clearTimeout(refreshTimer);
    if (!asks()) return;
    if (!progress.building) {
      if (progress.changed || (wasBuilding && !state.items.length)) ask({ keep: true });
      return;
    }
    // More conversations to find in every moment: look again, but not at each step
    const wait = state.refreshedAt + REFRESH_MS - Date.now();
    refreshTimer = setTimeout(() => { if (!closed && asks()) ask({ keep: true }); }, Math.max(0, wait));
  }

  function activate(index) {
    const item = state.items[index];
    if (!item) return;
    close({ refocus: false });
    open(item.conversation, item.excerpt, state.answered);
  }

  function close({ refocus = true } = {}) {
    if (closed) return;
    closed = true;
    current = null;
    clearTimeout(debounceTimer);
    clearTimeout(refreshTimer);
    unsubscribe?.();
    overlay.classList.remove('active');
    setTimeout(() => overlay.remove(), 200);
    if (refocus && returnFocus?.isConnected) returnFocus.focus?.({ preventScroll: true });
  }

  function pick(button) {
    if (button.getAttribute('aria-disabled') === 'true') return;
    for (const other of button.parentElement.children) {
      other.classList.toggle('active', other === button);
      other.setAttribute('aria-pressed', String(other === button));
    }
    if (button.dataset.scope) state.projectOnly = button.dataset.scope === 'project';
    else state.days = Number(button.dataset.days) || 0;
    input.focus();
    ask();
  }

  input.addEventListener('input', () => {
    state.query = input.value;
    clearTimeout(debounceTimer);
    // Emptied: nothing to wait for
    if (!asks()) ask();
    else debounceTimer = setTimeout(ask, DEBOUNCE_MS);
  });

  overlay.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // the Enter that ends an IME composition
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(state.selected + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault();
      select(state.selected + (e.key === 'PageDown' ? 8 : -8));
    } else if (e.key === 'Enter' && !e.target.closest?.('.cs-chip')) {
      e.preventDefault();
      // Typed and entered at once: the list on screen answers the text before
      if (state.query.trim() !== state.answered || !state.answer) ask();
      else activate(state.selected);
    } else if (e.key === 'Tab') {
      // The page behind is not reachable while this is open
      const stops = [input, ...overlay.querySelectorAll('.cs-chip')];
      const at = stops.indexOf(document.activeElement);
      const next = (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
      e.preventDefault();
      stops[next].focus();
    } else if (e.target !== input && e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      input.focus(); // typing goes on after a click in the list or on a filter
    }
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) { close(); return; }
    const chip = e.target.closest('.cs-chip');
    if (chip) { pick(chip); return; }
    const item = e.target.closest('.cs-item');
    if (item) activate(Number(item.dataset.index));
  });
  // Moved, not entered: a list redrawn under a still pointer keeps its selection
  list.addEventListener('mousemove', (e) => {
    const item = e.target.closest('.cs-item');
    if (item && Number(item.dataset.index) !== state.selected) select(Number(item.dataset.index), { scroll: false });
  });

  const unsubscribe = api.onProgress?.(onProgress);
  // Brings the index up to date; its progress comes through onProgress
  Promise.resolve(api.open()).then((res) => {
    if (res && res.success === false) console.warn('[ConversationSearch]', res.error);
  }).catch((err) => console.warn('[ConversationSearch]', err?.message));

  current = { close, element: overlay, setQuery, focus: () => { input.focus(); input.select(); } };
  setQuery(query);
  requestAnimationFrame(() => {
    overlay.classList.add('active');
    input.focus();
    input.select();
  });
  return current;
}

// ── The way in from a sessions list ──

/**
 * The link the two sessions lists carry beside their own search, which only
 * knows titles (the Sessions panel and the "Resume a conversation" dialog).
 * @param {object} project
 */
function searchLinkHtml(project) {
  const allowed = can(project, 'conversationSearch');
  const title = allowed.ok ? t('conversationSearch.placeholder') : t(allowed.reasonKey);
  return `<button type="button" class="cs-link" title="${escapeHtml(title)}"${allowed.ok ? '' : ' aria-disabled="true"'}>${ICON_SEARCH}<span>${escapeHtml(t('conversationSearch.link'))}</span></button>`;
}

/**
 * @param {HTMLElement} root the list holding the link
 * @param {() => string} getQuery what its own search box holds, carried over
 * @param {() => void} [beforeOpen]
 */
function bindSearchLink(root, getQuery, beforeOpen = () => {}) {
  const link = root?.querySelector('.cs-link');
  link?.addEventListener('click', () => {
    if (link.getAttribute('aria-disabled') === 'true') {
      require('./Toast').showToast({ type: 'info', message: link.title });
      return;
    }
    const query = getQuery() || '';
    beforeOpen();
    document.dispatchEvent(new CustomEvent('ct-search-conversations', { detail: { query } }));
  });
}

module.exports = { openConversationSearch, searchLinkHtml, bindSearchLink, partsHtml };
