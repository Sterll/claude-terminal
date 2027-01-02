/**
 * SettingsPanel
 * Full settings tab: general, claude, github, themes, shortcuts
 * Extracted from renderer.js — migrated to OOP (BasePanel)
 */

const { BasePanel } = require('../../core/BasePanel');
const { escapeHtml } = require('../../utils');
const { t, setLanguage, getCurrentLanguage, getAvailableLanguages } = require('../../i18n');

// ── Module-level constants ──

const { BUILTIN_TOOLS } = require('../../utils/toolRegistry');
const { getProjectsForAccount } = require('../../state/projects.state');
const { buildAccountUsageHtml } = require('../components/accountUsage');
const { mountTicketsSettings } = require('../components/ticketsSettings');
const { ThemeStudio } = require('./ThemeStudio');
// One studio for the panel's lifetime; mount() resets it on every re-render.
const themeStudio = new ThemeStudio();
const { normalizeHandoffThreshold, MIN_HANDOFF_THRESHOLD } = require('../components/chat/contextHandoff');
const { hibernateDelayMs } = require('../components/chat/idleHibernation');
const { EFFORT_OPTIONS, SUBAGENT_EFFORT_LEVELS, normalizeSubagentEffort } = require('../../../shared/model-options');
const { AUTO_COMPACT_WINDOW_MIN, AUTO_COMPACT_WINDOW_MAX, normalizeAutoCompactWindow, autoCompactMode, autoCompactSettingFor } = require('../../../shared/auto-compact');

// ── Settings search ──
//
// Nine groups over seven sub-tabs, and the only way to find anything was to
// scroll. The filter matches the *rendered* text of every row — its label and
// its help line — rather than a parallel keyword table, so it works in all five
// locales for free and cannot drift from what the panel actually says.
//
// Matching is case- and diacritic-insensitive (`substringMatch`), and the
// highlighter is the palette's own `highlightStr`, so a match looks the same
// wherever the user finds it.

/** Rows the filter operates on. Everything else is group-level furniture. */
const { bilingualMatch } = require('../components/settingsSearchMatching');

const SETTINGS_ROW_SELECTOR = '.settings-row, .settings-toggle-row';

/** Attribute holding a node's pre-highlight text, so highlighting is reversible. */
const ORIGINAL_TEXT_ATTR = 'settingsSearchText';

function _searchApi() {
  return require('../../services/MentionSourceRegistry');
}

/**
 * Read the two strings a settings row is searchable by.
 * A row with neither (a bare control) falls back to everything it renders, so
 * it stays findable instead of silently never matching.
 * @returns {{ labelEl: Element|null, descEl: Element|null, label: string, desc: string, fallback: string }}
 */
function readSettingRow(row) {
  const labelEl = row.querySelector('.settings-label > div:first-child, .settings-toggle-label > div:first-child');
  const descEl = row.querySelector('.settings-desc, .settings-toggle-desc');
  const label = labelEl ? labelEl.textContent.trim() : '';
  const desc = descEl ? descEl.textContent.trim() : '';
  return {
    labelEl,
    descEl,
    label,
    desc,
    fallback: (!label && !desc) ? row.textContent.trim() : '',
  };
}

/**
 * Does a row match the query? Pure — takes the strings, not the DOM.
 * @param {{label?: string, desc?: string, fallback?: string}} parts
 * @param {string} query
 * @returns {boolean}
 */
function settingMatches(parts, query) {
  const q = String(query || '').trim();
  if (!q) return true;
  const { substringMatch } = _searchApi();
  if (substringMatch(q, parts.label || '').match) return true;
  if (substringMatch(q, parts.desc || '').match) return true;
  if (parts.fallback && substringMatch(q, parts.fallback).match) return true;
  // Second pass, only once the literal one has failed: the same row read
  // through its English original and a short synonym table, so `shortcut`
  // reaches "Raccourcis". It cannot drive the highlight - there is no matched
  // substring to mark - so the row simply shows unmarked.
  return bilingualMatch([parts.label, parts.desc, parts.fallback].filter(Boolean).join(' '), q);
}

/**
 * Is this node safe to rewrite as highlighted HTML?
 * Only nodes that are pure text, or that we highlighted ourselves on an earlier
 * pass — anything with real markup inside (a badge, an icon) is left alone
 * rather than being flattened into its own textContent.
 */
function isHighlightable(el) {
  if (!el) return false;
  if (el.dataset[ORIGINAL_TEXT_ATTR] !== undefined) return true;
  return el.childNodes.length > 0 && [...el.childNodes].every(n => n.nodeType === 3);
}

/**
 * Wrap the matched substring of `el` in the palette's <mark>, or restore the
 * node's original text when `query` is empty / does not match.
 */
function highlightSettingText(el, query) {
  if (!isHighlightable(el)) return;
  const original = el.dataset[ORIGINAL_TEXT_ATTR] ?? el.textContent;
  const q = String(query || '').trim();

  if (!q) {
    if (el.dataset[ORIGINAL_TEXT_ATTR] !== undefined) {
      el.textContent = original;
      delete el.dataset[ORIGINAL_TEXT_ATTR];
    }
    return;
  }

  const { match, indices } = _searchApi().substringMatch(q, original);
  if (!match) {
    if (el.dataset[ORIGINAL_TEXT_ATTR] !== undefined) {
      el.textContent = original;
      delete el.dataset[ORIGINAL_TEXT_ATTR];
    }
    return;
  }

  el.dataset[ORIGINAL_TEXT_ATTR] = original;
  // highlightStr escapes every character it copies, so this is not an injection
  // point even though `original` is a translated string.
  const { highlightStr } = require('../../features/QuickPicker');
  el.innerHTML = highlightStr(original, indices);
}

/** The group's own title node — not a nested group's. */
function groupTitleEl(group) {
  return group.querySelector(':scope > .settings-group-title')
    || group.querySelector(':scope > .settings-group-header .settings-group-title');
}

/**
 * Everything in a group that is neither its title nor a searchable row: colour
 * pickers, mode-card grids, standalone hints. When a group survives only because
 * one of its rows matched, this furniture is hidden with the rows around it.
 */
function groupExtras(group) {
  const extras = [];
  group.querySelectorAll(':scope > .settings-card').forEach(card => {
    for (const child of card.children) {
      if (!child.matches(SETTINGS_ROW_SELECTOR)) extras.push(child);
    }
  });
  for (const child of group.children) {
    if (child.matches('.settings-group-title, .settings-group-header, .settings-card')) continue;
    extras.push(child);
  }
  return extras;
}

/**
 * Apply the filter to a rendered settings container.
 *
 * While a query is active every sub-tab is searched, not just the visible one —
 * "which tab is `showDotfiles` under?" is exactly the question the filter exists
 * to remove. Panels that keep at least one group are shown side by side, each
 * under its tab's name.
 *
 * @returns {{ rows: number, groups: number, panels: number }} what survived
 */
function applySettingsFilter(container, rawQuery) {
  if (!container) return { rows: 0, groups: 0, panels: 0 };
  const query = String(rawQuery || '').trim();
  const active = query.length > 0;
  const { substringMatch } = _searchApi();

  const wrapper = container.querySelector('.settings-inline-wrapper') || container;
  wrapper.classList.toggle('settings-search-active', active);

  let rows = 0, groups = 0, panels = 0;

  container.querySelectorAll('.settings-panel').forEach(panel => {
    let panelGroups = 0;

    panel.querySelectorAll('.settings-group').forEach(group => {
      const titleEl = groupTitleEl(group);
      const titleMatches = active && !!titleEl
        && (substringMatch(query, titleEl.textContent).match || bilingualMatch(titleEl.textContent, query));
      highlightSettingText(titleEl, titleMatches ? query : '');

      // A group whose *title* matches keeps all of its content: the user asked
      // for the section, not for one line inside it.
      const rowQuery = titleMatches ? '' : query;
      let groupRows = 0;

      group.querySelectorAll(SETTINGS_ROW_SELECTOR).forEach(row => {
        const parts = readSettingRow(row);
        const show = !active || titleMatches || settingMatches(parts, query);
        row.classList.toggle('settings-search-hidden', !show);
        highlightSettingText(parts.labelEl, show ? rowQuery : '');
        highlightSettingText(parts.descEl, show ? rowQuery : '');
        if (show) groupRows++;
      });

      const hideExtras = active && !titleMatches;
      groupExtras(group).forEach(el => el.classList.toggle('settings-search-hidden', hideExtras));

      // Rowless groups (execution modes, themes, the accounts list) are reachable
      // by their title only — there is no row text to match them on.
      const groupVisible = !active || titleMatches || groupRows > 0;
      group.classList.toggle('settings-search-hidden', !groupVisible);
      if (groupVisible && active) { groups++; panelGroups++; rows += groupRows; }
    });

    panel.classList.toggle('settings-search-match', active && panelGroups > 0);
    if (active && panelGroups > 0) panels++;
  });

  return { rows, groups, panels };
}

// ── Module-level pure helpers ──

function hexToRgbParts(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `${r}, ${g}, ${b}`;
}

function renderAgentColorRow(key, label, badge, color) {
  const swatchStyle = color ? `background:${color}; border-color:${color};` : '';
  return `
    <div class="agent-color-row" data-key="${escapeHtml(key)}">
      <div class="agent-color-dot" style="${swatchStyle}"></div>
      <span class="agent-color-name">${escapeHtml(label)}</span>
      ${badge ? `<span class="agent-color-badge">${escapeHtml(badge)}</span>` : ''}
      <input type="color" class="agent-color-input" value="${color || '#6366f1'}" ${color ? '' : 'data-unset="true"'}>
      ${color ? `<button class="agent-color-reset" title="${t('settings.agentColorReset')}">×</button>` : ''}
    </div>`;
}

function buildContextItemRow(item, index) {
  const typeOptions = ['file', 'folder', 'text'].map(type =>
    `<option value="${type}" ${item.type === type ? 'selected' : ''}>${type === 'file' ? t('settings.contextPackItemFile') : type === 'folder' ? t('settings.contextPackItemFolder') : t('settings.contextPackItemText')}</option>`
  ).join('');

  let valueField = '';
  if (item.type === 'file') {
    valueField = `<input type="text" class="form-input ctx-item-value" value="${escapeHtml(item.path || '')}" placeholder="${t('settings.contextPackFilePath')}" />`;
  } else if (item.type === 'folder') {
    valueField = `<input type="text" class="form-input ctx-item-value" value="${escapeHtml(item.path || '')}" placeholder="${t('settings.contextPackFolderPath')}" />
      <input type="number" class="form-input ctx-item-depth" value="${item.maxDepth || 2}" min="1" max="5" title="${t('settings.contextPackFolderDepth')}" />`;
  } else {
    valueField = `<textarea class="form-input ctx-item-value" rows="2" placeholder="${t('settings.contextPackTextContent')}">${escapeHtml(item.content || '')}</textarea>`;
  }

  return `
    <div class="ctx-item-row" data-index="${index}">
      <select class="ctx-item-type">${typeOptions}</select>
      <div class="ctx-item-value-wrap">${valueField}</div>
      <button class="ctx-item-remove" title="${t('settings.removeItem')}">&times;</button>
    </div>
  `;
}

function setupContextItemHandlers() {
  const { showConfirm } = require('../components/Modal');

  document.querySelectorAll('.ctx-item-type').forEach(select => {
    // Store current type for revert on cancel (issue 5)
    if (!select.dataset.prevType) select.dataset.prevType = select.value;

    select.onchange = async () => {
      const row = select.closest('.ctx-item-row');
      const wrap = row.querySelector('.ctx-item-value-wrap');
      const prevType = select.dataset.prevType;
      const newType = select.value;

      // Check if current value has content — confirm before clearing (issue 5)
      const valueEl = wrap.querySelector('.ctx-item-value');
      const currentValue = valueEl ? (valueEl.value || valueEl.textContent || '').trim() : '';
      if (currentValue) {
        const confirmed = await showConfirm({
          title: t('settings.contextPackItems'),
          message: t('settings.confirmTypeChange'),
        });
        if (!confirmed) {
          select.value = prevType;
          return;
        }
      }

      select.dataset.prevType = newType;
      if (newType === 'file') {
        wrap.innerHTML = `<input type="text" class="form-input ctx-item-value" value="" placeholder="${t('settings.contextPackFilePath')}" />`;
      } else if (newType === 'folder') {
        wrap.innerHTML = `<input type="text" class="form-input ctx-item-value" value="" placeholder="${t('settings.contextPackFolderPath')}" />
          <input type="number" class="form-input ctx-item-depth" value="2" min="1" max="5" title="${t('settings.contextPackFolderDepth')}" />`;
      } else {
        wrap.innerHTML = `<textarea class="form-input ctx-item-value" rows="2" placeholder="${t('settings.contextPackTextContent')}"></textarea>`;
      }
    };
  });

  // Issue 3: delete item with undo toast
  document.querySelectorAll('.ctx-item-remove').forEach(btn => {
    btn.onclick = () => {
      const row = btn.closest('.ctx-item-row');
      const container = row.parentNode;
      const nextSibling = row.nextSibling;
      const savedHtml = row.outerHTML;

      row.remove();

      const { withUndo } = require('../components/Toast');
      withUndo(t('settings.itemDeleted'), () => {
        // Restore item
        const temp = document.createElement('div');
        temp.innerHTML = savedHtml;
        const restored = temp.firstElementChild;
        if (nextSibling && container.contains(nextSibling)) {
          container.insertBefore(restored, nextSibling);
        } else {
          container.appendChild(restored);
        }
        setupContextItemHandlers();
      }, { type: 'info', duration: 5000 });
    };
  });
}

function collectContextItems() {
  const items = [];
  document.querySelectorAll('.ctx-item-row').forEach(row => {
    const type = row.querySelector('.ctx-item-type').value;
    if (type === 'file' || type === 'folder') {
      const path = row.querySelector('.ctx-item-value').value.trim();
      if (!path) return;
      const item = { type, path };
      if (type === 'folder') {
        const depthEl = row.querySelector('.ctx-item-depth');
        if (depthEl) item.maxDepth = parseInt(depthEl.value) || 2;
      }
      items.push(item);
    } else {
      const content = row.querySelector('.ctx-item-value').value.trim();
      if (!content) return;
      items.push({ type, content });
    }
  });
  return items;
}

// ── SettingsPanel class ──

/** @type {SettingsPanel|null} */
let _instance = null;

class SettingsPanel extends BasePanel {
  constructor(el, options = {}) {
    super(el, options);
    /** @type {object} full legacy context */
    this._ctx = options.ctx || null;
    /** @type {Function[]} cleanup functions for panel teardown */
    this._cleanups = [];
    /** @type {number} side effects (startup registration, hooks) still in flight */
    this._sideEffectsPending = 0;
    /** @type {boolean} a disk flush succeeded while side effects were still running */
    this._deferredSaveSuccess = false;
    /** @type {boolean} a side effect failed — suppress the "settings saved" toast */
    this._sideEffectFailed = false;
    /** @type {Function|null} document-level Escape guard for the search field */
    this._escapeHandler = null;
  }

  // ── Save feedback helpers ──

  /**
   * Save on behalf of the user. Only these saves earn the "settings saved"
   * toast: settings.json is also written by the app on its own while this
   * screen is open (opening Settings records it as the active tab), and a
   * "saved" for a change nobody made is noise.
   */
  _userSave() {
    this._userSavePending = true;
    this._ctx.saveSettings();
  }

  /**
   * Show the deferred "settings saved" toast once every side effect settled.
   * Nothing is shown when a side effect failed: the failure already surfaced
   * its own error toast, and a green "saved" on top of it would be a lie.
   */
  _flushDeferredSaveToast() {
    if (this._sideEffectsPending > 0) return;
    if (!this._deferredSaveSuccess) return;

    this._deferredSaveSuccess = false;
    // `_sideEffectFailed` is intentionally NOT cleared here: reverting a failed
    // toggle writes settings.json again, and that follow-up flush must stay
    // silent too. It is reset when the next save attempt starts.
    if (this._sideEffectFailed) return;

    const { showSuccess } = require('../components/Toast');
    showSuccess(t('settings.saved'), 2000);
  }

  // ── Cleanup helpers ──

  /** Run all registered cleanups and reset the list */
  _runCleanups() {
    for (const fn of this._cleanups) {
      try { if (typeof fn === 'function') fn(); } catch (_) {}
    }
    this._cleanups = [];
  }

  // ── Library panel builder ──

  buildLibraryPanel() {
    const ContextPromptService = require('../../services/ContextPromptService');
    const projectId = require('../../state/projects.state').projectsState.get().openedProjectId || null;
    const packs = ContextPromptService.getContextPacks(projectId);
    const templates = ContextPromptService.getPromptTemplates(projectId);

    const packItems = packs.length > 0 ? packs.map(p => `
      <div class="library-item" data-id="${escapeHtml(p.id)}">
        <div class="library-item-icon context-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
        </div>
        <div class="library-item-info">
          <div class="library-item-name">${escapeHtml(p.name)}${p.scope === 'project' ? `<span class="library-item-badge">${t('settings.projectBadge')}</span>` : ''}</div>
          <div class="library-item-desc">${escapeHtml(p.description || '')}</div>
          ${p.items ? `<div class="library-item-meta">${p.items.length > 1 ? t('settings.itemCountPlural', { count: p.items.length }) : t('settings.itemCount', { count: p.items.length })} &middot; ${p.items.map(i => i.type).filter((v, i, a) => a.indexOf(v) === i).join(', ')}</div>` : ''}
        </div>
        <div class="library-item-actions">
          <button class="btn-icon library-edit-pack" data-id="${escapeHtml(p.id)}" title="${escapeHtml(t('settings.editContextPack'))}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
          <button class="btn-icon library-delete-pack" data-id="${escapeHtml(p.id)}" title="${escapeHtml(t('settings.confirmDeleteContextPack'))}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3,6 5,6 21,6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg></button>
        </div>
      </div>
    `).join('') : `<div class="library-empty">
      <div class="library-empty-icon context-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg></div>
      <div class="library-empty-text">${escapeHtml(t('settings.libraryEmpty'))}</div>
      <div class="library-empty-hint">${escapeHtml(t('settings.contextPacksDesc'))}</div>
    </div>`;

    const templateItems = templates.length > 0 ? templates.map(tmpl => `
      <div class="library-item" data-id="${escapeHtml(tmpl.id)}">
        <div class="library-item-icon prompt-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg>
        </div>
        <div class="library-item-info">
          <div class="library-item-name">${escapeHtml(tmpl.name)}${tmpl.scope === 'project' ? `<span class="library-item-badge">${t('settings.projectBadge')}</span>` : ''}</div>
          <div class="library-item-desc">${escapeHtml(tmpl.description || '')}</div>
        </div>
        <div class="library-item-actions">
          <button class="btn-icon library-edit-template" data-id="${escapeHtml(tmpl.id)}" title="${escapeHtml(t('settings.editPromptTemplate'))}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
          <button class="btn-icon library-delete-template" data-id="${escapeHtml(tmpl.id)}" title="${escapeHtml(t('settings.confirmDeletePromptTemplate'))}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3,6 5,6 21,6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg></button>
        </div>
      </div>
    `).join('') : `<div class="library-empty">
      <div class="library-empty-icon prompt-empty"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg></div>
      <div class="library-empty-text">${escapeHtml(t('settings.libraryEmpty'))}</div>
      <div class="library-empty-hint">${escapeHtml(t('settings.promptTemplatesDesc'))}</div>
    </div>`;

    return `
      <div class="settings-group">
        <div class="settings-group-header">
          <div class="settings-group-title">
            <span class="library-section-icon context-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg></span>
            ${t('settings.contextPacks')}
          </div>
          <button class="library-new-btn" id="btn-new-context-pack">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
            ${t('settings.newContextPack')}
          </button>
        </div>
        <div class="settings-group-desc">${t('settings.contextPacksDesc')}</div>
        <div class="library-section">
          <div class="library-items-list">${packItems}</div>
        </div>
      </div>
      <div class="settings-group">
        <div class="settings-group-header">
          <div class="settings-group-title">
            <span class="library-section-icon prompt-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg></span>
            ${t('settings.promptTemplates')}
          </div>
          <button class="library-new-btn" id="btn-new-prompt-template">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
            ${t('settings.newPromptTemplate')}
          </button>
        </div>
        <div class="settings-group-desc">${t('settings.promptTemplatesDesc')}</div>
        <div class="library-section">
          <div class="library-items-list">${templateItems}</div>
        </div>
      </div>
    `;
  }

  // ── Context Pack Modal ──

  showContextPackModal(existingPack = null) {
    const self = this;
    const { createModal, showModal, closeModal } = require('../components/Modal');
    const projectId = require('../../state/projects.state').projectsState.get().openedProjectId || null;

    const pack = existingPack || { name: '', description: '', items: [] };
    const isEdit = !!existingPack;
    const scope = existingPack?.scope || 'global';

    const itemsHtml = (pack.items || []).map((item, i) => buildContextItemRow(item, i)).join('');

    const modal = createModal({
      title: isEdit ? t('settings.editContextPack') : t('settings.newContextPack'),
      size: 'medium',
      content: `
        <div class="library-modal-form">
          <div class="form-field">
            <label>${t('settings.contextPackName')}</label>
            <input type="text" id="ctx-pack-name" class="form-input" value="${escapeHtml(pack.name)}" placeholder="${t('settings.contextPackNamePlaceholder')}" />
          </div>
          <div class="form-field">
            <label>${t('settings.contextPackDescription')}</label>
            <input type="text" id="ctx-pack-desc" class="form-input" value="${escapeHtml(pack.description || '')}" placeholder="${t('settings.contextPackDescription')}" />
          </div>
          ${projectId ? `
          <div class="form-field">
            <label>${t('settings.contextPackScope')}</label>
            <div class="form-radio-group">
              <label class="form-radio"><input type="radio" name="ctx-scope" value="global" ${scope === 'global' ? 'checked' : ''}> ${t('settings.contextPackScopeGlobal')}</label>
              <label class="form-radio"><input type="radio" name="ctx-scope" value="project" ${scope === 'project' ? 'checked' : ''}> ${t('settings.contextPackScopeProject')}</label>
            </div>
          </div>` : ''}
          <div class="form-field">
            <label>${t('settings.contextPackItems')}</label>
            <div class="ctx-items-container" id="ctx-pack-items">${itemsHtml}</div>
            <button class="ctx-add-item-btn" id="btn-add-ctx-item">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
              ${t('settings.contextPackAddItem')}
            </button>
          </div>
        </div>
      `,
      buttons: [
        { label: t('common.cancel'), action: 'cancel', onClick: () => closeModal(modal) },
        { label: t('common.save'), action: 'save', primary: true, onClick: () => {
          const nameInput = document.getElementById('ctx-pack-name');
          const name = nameInput.value.trim();
          if (!name) {
            nameInput.classList.add('error');
            let errMsg = nameInput.parentNode.querySelector('.setting-error-msg');
            if (!errMsg) {
              errMsg = document.createElement('div');
              errMsg.className = 'setting-error-msg';
              nameInput.parentNode.appendChild(errMsg);
            }
            errMsg.textContent = t('settings.nameRequired');
            nameInput.focus();
            return;
          }

          const description = document.getElementById('ctx-pack-desc').value.trim();
          const scopeEl = document.querySelector('input[name="ctx-scope"]:checked');
          const newScope = scopeEl?.value || 'global';
          const items = collectContextItems();

          const ContextPromptService = require('../../services/ContextPromptService');
          const data = { name, description, items };
          if (isEdit) data.id = pack.id;
          if (isEdit) data.createdAt = pack.createdAt;
          ContextPromptService.saveContextPack(data, newScope === 'project' ? projectId : null);

          closeModal(modal);
          self.renderSettingsTab('library');
        }}
      ]
    });

    showModal(modal);

    // Validation: clear error on input
    const nameInput = document.getElementById('ctx-pack-name');
    if (nameInput) {
      nameInput.addEventListener('input', () => {
        nameInput.classList.remove('error');
        const errMsg = nameInput.parentNode.querySelector('.setting-error-msg');
        if (errMsg) errMsg.remove();
      });
    }

    // Add item button
    const addBtn = document.getElementById('btn-add-ctx-item');
    if (addBtn) {
      addBtn.onclick = () => {
        const itemsContainer = document.getElementById('ctx-pack-items');
        const idx = itemsContainer.querySelectorAll('.ctx-item-row').length;
        itemsContainer.insertAdjacentHTML('beforeend', buildContextItemRow({ type: 'file', path: '' }, idx));
        setupContextItemHandlers();
      };
    }
    setupContextItemHandlers();
  }

  // ── Prompt Template Modal ──

  showPromptTemplateModal(existingTemplate = null) {
    const self = this;
    const { createModal, showModal, closeModal } = require('../components/Modal');
    const projectId = require('../../state/projects.state').projectsState.get().openedProjectId || null;

    const tmpl = existingTemplate || { name: '', description: '', template: '' };
    const isEdit = !!existingTemplate;
    const scope = existingTemplate?.scope || 'global';

    const modal = createModal({
      title: isEdit ? t('settings.editPromptTemplate') : t('settings.newPromptTemplate'),
      size: 'medium',
      content: `
        <div class="library-modal-form">
          <div class="form-field">
            <label>${t('settings.promptTemplateName')}</label>
            <input type="text" id="prompt-tmpl-name" class="form-input" value="${escapeHtml(tmpl.name)}" placeholder="${t('settings.templateNamePlaceholder')}" />
          </div>
          <div class="form-field">
            <label>${t('settings.promptTemplateDescription')}</label>
            <input type="text" id="prompt-tmpl-desc" class="form-input" value="${escapeHtml(tmpl.description || '')}" placeholder="${t('settings.promptTemplateDescription')}" />
          </div>
          ${projectId ? `
          <div class="form-field">
            <label>${t('settings.promptTemplateScope')}</label>
            <div class="form-radio-group">
              <label class="form-radio"><input type="radio" name="prompt-scope" value="global" ${scope === 'global' ? 'checked' : ''}> ${t('settings.contextPackScopeGlobal')}</label>
              <label class="form-radio"><input type="radio" name="prompt-scope" value="project" ${scope === 'project' ? 'checked' : ''}> ${t('settings.contextPackScopeProject')}</label>
            </div>
          </div>` : ''}
          <div class="form-field">
            <label>${t('settings.promptTemplateContent')}</label>
            <textarea id="prompt-tmpl-content" class="form-input" rows="6" placeholder="${t('settings.templateContentPlaceholder')}">${escapeHtml(tmpl.template || '')}</textarea>
            <div class="form-help">${t('settings.promptTemplateVariablesHelp')}</div>
          </div>
        </div>
      `,
      buttons: [
        { label: t('common.cancel'), action: 'cancel', onClick: () => closeModal(modal) },
        { label: t('common.save'), action: 'save', primary: true, onClick: () => {
          const tmplNameInput = document.getElementById('prompt-tmpl-name');
          const name = tmplNameInput.value.trim();
          if (!name) {
            tmplNameInput.classList.add('error');
            let errMsg = tmplNameInput.parentNode.querySelector('.setting-error-msg');
            if (!errMsg) {
              errMsg = document.createElement('div');
              errMsg.className = 'setting-error-msg';
              tmplNameInput.parentNode.appendChild(errMsg);
            }
            errMsg.textContent = t('settings.nameRequired');
            tmplNameInput.focus();
            return;
          }

          const description = document.getElementById('prompt-tmpl-desc').value.trim();
          const template = document.getElementById('prompt-tmpl-content').value;
          const scopeEl = document.querySelector('input[name="prompt-scope"]:checked');
          const newScope = scopeEl?.value || 'global';

          const ContextPromptService = require('../../services/ContextPromptService');
          const data = { name, description, template };
          if (isEdit) data.id = tmpl.id;
          if (isEdit) data.createdAt = tmpl.createdAt;
          ContextPromptService.savePromptTemplate(data, newScope === 'project' ? projectId : null);

          closeModal(modal);
          self.renderSettingsTab('library');
        }}
      ]
    });

    showModal(modal);

    // Validation: clear error on input
    const tmplNameEl = document.getElementById('prompt-tmpl-name');
    if (tmplNameEl) {
      tmplNameEl.addEventListener('input', () => {
        tmplNameEl.classList.remove('error');
        const errMsg = tmplNameEl.parentNode.querySelector('.setting-error-msg');
        if (errMsg) errMsg.remove();
      });
    }
  }

  // ── Agent Colors Panel ──

  /**
   * Fill in the "Claude in Chrome" status line.
   *
   * Three things have to line up for the bridge to work, and each fails
   * differently, so the line names the one that is missing rather than showing
   * a generic error: the platform must support native messaging, the browser
   * extension must be installed, and the native host must be registered.
   *
   * @param {boolean} [force] Re-scan for the extension instead of using the
   *   30s cache — passed after sending the user to the Web Store.
   */
  async refreshChromeBridgeStatus(force = false) {
    const row = document.getElementById('chrome-bridge-status');
    if (!row) return;
    const text = row.querySelector('.chrome-bridge-text');
    const installBtn = document.getElementById('chrome-bridge-install');

    const set = (state, message, showInstall = false) => {
      // The panel can be re-rendered or closed while the IPC is in flight.
      if (!document.body.contains(row)) return;
      row.dataset.state = state;
      if (text) text.textContent = message;
      if (installBtn) installBtn.hidden = !showInstall;
    };

    let res;
    try {
      res = await this.api.chrome.status({ force });
    } catch (e) {
      set('error', e.message || t('common.errorOccurred'));
      return;
    }
    if (!res?.success) {
      set('error', res?.error || t('common.errorOccurred'));
      return;
    }

    const st = res.status;
    if (!st.supported) return set('error', t('settings.chrome.unsupported'));
    if (!st.cliAvailable) return set('error', t('settings.chrome.cliMissing'));
    if (!st.extensionInstalled) return set('warn', t('settings.chrome.extensionMissing'), true);
    if (!st.enabled) {
      return set('idle', t('settings.chrome.readyDisabled', { browser: st.browserLabel || 'Chrome' }));
    }
    if (!st.hostInstalled) return set('error', t('settings.chrome.hostFailed'));
    set('ok', t('settings.chrome.connected', { browser: st.browserLabel || 'Chrome' }));
  }

  async loadAgentsColorPanel() {
    const content = document.getElementById('agent-colors-content');
    if (!content) return;

    const { fileExists: fileExistsAsync, fsp: fspLocal } = require('../../utils/fs-async');
    const { path, os } = window.electron_nodeModules;
    const home = os.homedir();
    const agentColors = this._ctx.settingsState.get().agentColors || {};

    // Load custom agents
    const agents = [];
    const agentsDir = path.join(home, '.claude', 'agents');
    try {
      if (await fileExistsAsync(agentsDir)) {
        const entries = await fspLocal.readdir(agentsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith('.md')) {
            agents.push({ id: entry.name.replace(/\.md$/, ''), name: entry.name.replace(/\.md$/, '') });
          } else if (entry.isDirectory()) {
            agents.push({ id: entry.name, name: entry.name });
          }
        }
      }
    } catch { /* ignore */ }

    // Load MCPs
    const mcps = [];
    const claudeConfigFile = path.join(home, '.claude.json');
    try {
      if (await fileExistsAsync(claudeConfigFile)) {
        const config = JSON.parse(await fspLocal.readFile(claudeConfigFile, 'utf8'));
        const servers = config.mcpServers || {};
        Object.keys(servers).forEach(name => mcps.push({ id: name, name }));
      }
    } catch { /* ignore */ }

    const self = this;

    function buildSection(title, items, badge) {
      if (items.length === 0) return '';
      const rows = items.map(item => {
        const color = agentColors[item.id] || null;
        return renderAgentColorRow(item.id, item.name, badge, color);
      }).join('');
      return `
        <div class="settings-group">
          <div class="settings-group-title">${title}</div>
          <div class="settings-card agent-colors-list">${rows}</div>
        </div>`;
    }

    content.innerHTML =
      buildSection(t('settings.agentColorsBuiltin'), BUILTIN_TOOLS.map(n => ({ id: n, name: n })), null) +
      (agents.length ? buildSection(t('settings.agentColorsAgents'), agents, t('settings.agentBadgeAgent')) : '') +
      (mcps.length ? buildSection(t('settings.agentColorsMcp'), mcps, t('settings.agentBadgeMcp')) : '');

    // Save color on change
    content.querySelectorAll('.agent-color-input').forEach(input => {
      input.addEventListener('input', () => {
        const key = input.closest('.agent-color-row').dataset.key;
        const newColors = { ...self._ctx.settingsState.get().agentColors, [key]: input.value };
        self._ctx.settingsState.set({ ...self._ctx.settingsState.get(), agentColors: newColors });
        self._userSave();
        const dot = input.closest('.agent-color-row').querySelector('.agent-color-dot');
        if (dot) { dot.style.background = input.value; dot.style.borderColor = input.value; }
        delete input.dataset.unset;
        // Ensure reset button present
        if (!input.nextElementSibling?.classList.contains('agent-color-reset')) {
          const btn = document.createElement('button');
          btn.className = 'agent-color-reset';
          btn.title = t('settings.agentColorReset');
          btn.textContent = '×';
          input.insertAdjacentElement('afterend', btn);
          btn.addEventListener('click', () => resetAgentColor(btn));
        }
      });
    });

    content.querySelectorAll('.agent-color-reset').forEach(btn => {
      btn.addEventListener('click', () => resetAgentColor(btn));
    });

    function resetAgentColor(btn) {
      const row = btn.closest('.agent-color-row');
      const key = row.dataset.key;
      const newColors = { ...self._ctx.settingsState.get().agentColors };
      delete newColors[key];
      self._ctx.settingsState.set({ ...self._ctx.settingsState.get(), agentColors: newColors });
      self._userSave();
      const dot = row.querySelector('.agent-color-dot');
      if (dot) { dot.style.background = ''; dot.style.borderColor = ''; }
      const input = row.querySelector('.agent-color-input');
      if (input) input.dataset.unset = 'true';
      btn.remove();
    }
  }

  // ── Tab switching ──

  switchToSettingsTab(initialSubTab = 'general') {
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.getElementById('btn-settings').classList.add('active');
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    document.getElementById('tab-settings').classList.add('active');
    // Settings is not a nav-tab, so nothing else updates the marker the project
    // bar keys off — without this it keeps whichever screen we came from and the
    // bar stays up over a screen that has no project context at all.
    document.body.dataset.activeTab = 'settings';
    this._ctx?.TimeTrackingDashboard?.cleanup();
    // Returned so callers that need the rendered DOM (focusSetting) can await it.
    return this.renderSettingsTab(initialSubTab);
  }

  // ── Settings search ──

  /**
   * Label each panel with the tab it belongs to.
   * Only meaningful in search mode, where several panels are on screen at once
   * and "Enable hooks" alone does not say where the user just landed.
   */
  _labelSearchPanels(container) {
    container.querySelectorAll('.settings-panel').forEach(panel => {
      if (panel.querySelector(':scope > .settings-search-panel-label')) return;
      const tabId = panel.dataset.panel;
      const tabBtn = [...container.querySelectorAll('.settings-tab')]
        .find(btn => btn.dataset.tab === tabId);
      const label = document.createElement('div');
      label.className = 'settings-search-panel-label';
      label.textContent = tabBtn?.textContent?.trim() || tabId || '';
      panel.insertBefore(label, panel.firstChild);
    });
  }

  /** Run the filter and update the status line / empty state around it. */
  _applySearch(container, query) {
    const result = applySettingsFilter(container, query);
    const q = String(query || '').trim();

    const clearBtn = container.querySelector('#settings-search-clear');
    if (clearBtn) clearBtn.hidden = q.length === 0;

    const status = container.querySelector('#settings-search-status');
    if (status) {
      status.textContent = q
        ? t(result.rows === 1 ? 'settings.search.results' : 'settings.search.resultsPlural', { count: result.rows })
        : '';
    }

    const empty = container.querySelector('#settings-search-empty');
    if (empty) {
      const nothing = q.length > 0 && result.panels === 0;
      empty.hidden = !nothing;
      const title = empty.querySelector('.settings-search-empty-title');
      if (title) title.textContent = nothing ? t('settings.search.empty', { query: q }) : '';
    }
    return result;
  }

  /** Set the field and the filter together, from code rather than typing. */
  _setSearchQuery(container, query) {
    const input = container.querySelector('#settings-search-input');
    if (input) input.value = query || '';
    return this._applySearch(container, query || '');
  }

  _wireSettingsSearch(container) {
    const input = container.querySelector('#settings-search-input');
    if (!input) return;
    this._labelSearchPanels(container);

    // Filtering is a synchronous DOM pass over a few hundred nodes; debouncing
    // it would only add lag between the keystroke and the list settling.
    input.oninput = () => this._applySearch(container, input.value);

    // Escape is handled on document, in the capture phase, rather than on the
    // input: an app-level capture listener already calls stopPropagation() on
    // every Escape, so a keydown handler bound to the field would never run.
    // Listeners on the same node still fire after a stopPropagation(), so this
    // one does — and it stays scoped to the field by checking e.target.
    if (this._escapeHandler) {
      document.removeEventListener('keydown', this._escapeHandler, true);
    }
    this._escapeHandler = (e) => {
      if (e.key !== 'Escape' || e.target !== input) return;
      // Only swallow Escape when there is something to clear, so an empty field
      // still lets the global handler close whatever is open.
      if (!input.value) return;
      e.preventDefault();
      e.stopPropagation();
      this._setSearchQuery(container, '');
    };
    document.addEventListener('keydown', this._escapeHandler, true);
    this._cleanups.push(() => {
      document.removeEventListener('keydown', this._escapeHandler, true);
      this._escapeHandler = null;
    });

    const clearBtn = container.querySelector('#settings-search-clear');
    if (clearBtn) {
      clearBtn.onclick = () => {
        this._setSearchQuery(container, '');
        input.focus();
      };
    }
  }

  /**
   * Deep link from the command palette: open Settings on `tab`, pre-fill the
   * filter with `query`, and bring the matching row into view.
   * @param {{ tab?: string, query?: string, anchor?: string|null }} target
   */
  async focusSetting(target = {}) {
    const { tab = 'general', query = '', anchor = null } = target;
    await this.switchToSettingsTab(tab);

    const container = document.getElementById('tab-settings');
    if (!container) return;

    if (query) this._setSearchQuery(container, query);

    const control = anchor ? container.querySelector(`#${anchor}`) : null;
    const row = control?.closest(SETTINGS_ROW_SELECTOR)
      || control
      || container.querySelector('.settings-panel.settings-search-match .settings-group:not(.settings-search-hidden)')
      || container.querySelector('.settings-panel.active .settings-group');

    if (!row) return;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.add('settings-row-focus');
    setTimeout(() => row.classList.remove('settings-row-focus'), 1800);
  }

  // ── Main render ──

  async renderSettingsTab(initialTab = 'general') {
    const self = this;
    const container = document.getElementById('tab-settings');
    const settings = this._ctx.settingsState.get();
    // Execution mode ('safe' | 'auto' | 'acceptEdits' | 'plan' | 'dangerous') is
    // the default a new conversation starts from; each chat tab picks its own in
    // the footer. Derived from the legacy boolean `skipPermissions` when the
    // field is absent (back-compat).
    const execMode = settings.executionMode || (settings.skipPermissions ? 'dangerous' : 'safe');

    let launchAtStartup = false;
    try {
      launchAtStartup = await this.api.app.getLaunchAtStartup();
    } catch (e) {
      console.error('Error getting launch at startup:', e);
    }

    let githubStatus = { authenticated: false };
    try {
      githubStatus = await this.api.github.authStatus();
    } catch (e) {
      console.error('Error getting GitHub status:', e);
    }

    let workspacesList = [];
    try {
      const res = await this.api.workspace.list();
      if (res?.success && Array.isArray(res.workspaces)) workspacesList = res.workspaces;
      else if (Array.isArray(res)) workspacesList = res;
    } catch (e) {
      console.warn('Error getting workspaces list:', e.message);
    }

    const availableLanguages = getAvailableLanguages();
    const currentLang = getCurrentLanguage();

    container.innerHTML = `
      <div class="settings-inline-wrapper">
        <button type="button" class="settings-back" id="settings-back" title="${escapeHtml(t('settings.backHint'))}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
          <span>${escapeHtml(t('settings.back'))}</span>
        </button>
        <div class="settings-search" role="search">
          <svg class="settings-search-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
          <input type="text" role="searchbox" id="settings-search-input" class="settings-search-input"
                 placeholder="${escapeHtml(t('settings.search.placeholder'))}"
                 aria-label="${escapeHtml(t('settings.search.ariaLabel'))}"
                 aria-describedby="settings-search-status"
                 autocomplete="off" autocorrect="off" spellcheck="false">
          <button type="button" class="settings-search-clear" id="settings-search-clear"
                  aria-label="${escapeHtml(t('settings.search.clear'))}" title="${escapeHtml(t('settings.search.clear'))}" hidden>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
          <span class="settings-search-status" id="settings-search-status" role="status" aria-live="polite"></span>
        </div>
        <div class="settings-search-empty" id="settings-search-empty" hidden>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
          <p class="settings-search-empty-title"></p>
          <p class="settings-search-empty-hint">${escapeHtml(t('settings.search.emptyHint'))}</p>
        </div>
        <div class="settings-tabs">
          <button class="settings-tab ${initialTab === 'general' ? 'active' : ''}" data-tab="general">${t('settings.tabGeneral')}</button>
          <button class="settings-tab ${initialTab === 'claude' ? 'active' : ''}" data-tab="claude">${t('settings.tabClaude')}</button>
          <button class="settings-tab ${initialTab === 'github' ? 'active' : ''}" data-tab="github">${t('settings.tabGitHub')}</button>
          <button class="settings-tab ${initialTab === 'ssh' ? 'active' : ''}" data-tab="ssh">${t('ssh.settings.tab')}</button>
          <button class="settings-tab ${initialTab === 'tickets' ? 'active' : ''}" data-tab="tickets">${t('settings.tabTickets')}</button>
          <button class="settings-tab ${initialTab === 'voice' ? 'active' : ''}" data-tab="voice">${t('settings.tabVoice')}</button>
          <button class="settings-tab ${initialTab === 'themes' ? 'active' : ''}" data-tab="themes">${t('settings.tabThemes')}</button>
          <button class="settings-tab ${initialTab === 'shortcuts' ? 'active' : ''}" data-tab="shortcuts">${t('settings.tabShortcuts')}</button>
          <button class="settings-tab ${initialTab === 'library' ? 'active' : ''}" data-tab="library">${t('settings.tabLibrary')}</button>
          <button class="settings-tab ${initialTab === 'agents' ? 'active' : ''}" data-tab="agents">${t('settings.tabAgents')}</button>
          ${(() => {
            const registry = require('../../../project-types/registry');
            const dynamicTabs = registry.collectAllSettingsFields();
            let tabsHtml = '';
            dynamicTabs.forEach((tabData, tabId) => {
              tabsHtml += `<button class="settings-tab ${initialTab === tabId ? 'active' : ''}" data-tab="${tabId}">${tabData.label}</button>`;
            });
            return tabsHtml;
          })()}
        </div>
        <div class="settings-content">
          <!-- General Tab -->
          <div class="settings-panel ${initialTab === 'general' ? 'active' : ''}" data-panel="general">
            <div class="settings-group" data-section="appearance">
              <div class="settings-group-title">${t('settings.appearance')}</div>
              <div class="settings-card">
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.language')}</div>
                    <div class="settings-desc">${t('settings.languageDesc')}</div>
                  </div>
                  <div class="settings-dropdown" id="language-dropdown" data-value="${currentLang}">
                    <div class="settings-dropdown-trigger">
                      <span>${availableLanguages.find(l => l.code === currentLang)?.name || currentLang}</span>
                      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
                    </div>
                    <div class="settings-dropdown-menu">
                      ${availableLanguages.map(lang =>
                        `<div class="settings-dropdown-option ${currentLang === lang.code ? 'selected' : ''}" data-value="${lang.code}">
                          <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                          ${lang.name}
                        </div>`
                      ).join('')}
                    </div>
                  </div>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.accentColor')}</div>
                    <div class="settings-desc">${t('settings.accentColorDesc')}</div>
                  </div>
                </div>
                <div class="color-picker">
                  ${['#d97706', '#dc2626', '#db2777', '#9333ea', '#4f46e5', '#2563eb', '#0891b2', '#0d9488', '#16a34a', '#65a30d'].map(c =>
                    `<button class="color-swatch ${settings.accentColor === c ? 'selected' : ''}" style="background:${c}" data-color="${c}"></button>`
                  ).join('')}
                  <div class="color-swatch-custom ${!['#d97706', '#dc2626', '#db2777', '#9333ea', '#4f46e5', '#2563eb', '#0891b2', '#0d9488', '#16a34a', '#65a30d'].includes(settings.accentColor) ? 'selected' : ''}" style="background:${!['#d97706', '#dc2626', '#db2777', '#9333ea', '#4f46e5', '#2563eb', '#0891b2', '#0d9488', '#16a34a', '#65a30d'].includes(settings.accentColor) ? settings.accentColor : 'var(--bg-tertiary)'}">
                    <input type="color" id="custom-color-input" value="${settings.accentColor}" title="${t('settings.accentColor')}">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
                  </div>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.terminalTheme')}</div>
                    <div class="settings-desc">${t('settings.terminalThemeDesc')}</div>
                  </div>
                  <button type="button" class="btn-outline" id="btn-go-themes">
                    ${this._ctx.TERMINAL_THEMES[settings.terminalTheme || 'claude']?.name || 'Claude'}
                  </button>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div id="terminal-font-size-label">${t('settings.terminalFontSize')}</div>
                    <div class="settings-desc" id="terminal-font-size-desc">${t('settings.terminalFontSizeDesc')}</div>
                  </div>
                  <input type="number" class="settings-input-sm" id="terminal-font-size-input" aria-labelledby="terminal-font-size-label" aria-describedby="terminal-font-size-desc" value="${settings.terminalFontSize || 14}" min="10" max="24" step="1" style="width: 70px; flex: 0 0 auto; text-align: center;">
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.terminalWebglRenderer')}</div>
                    <div class="settings-toggle-desc">${t('settings.terminalWebglRendererDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="terminal-webgl-toggle" ${settings.terminalWebglRenderer !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
              </div>
            </div>
            <div class="settings-group" data-section="shell" id="terminal-shell-settings-root"></div>
            <div class="settings-group" data-section="behavior">
              <div class="settings-group-title">${t('settings.system')}</div>
              <div class="settings-card">
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.launchAtStartup')}</div>
                  <div class="settings-toggle-desc">${t('settings.launchAtStartupDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="launch-at-startup-toggle" ${launchAtStartup ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.orphanReaper')}</div>
                  <div class="settings-toggle-desc">${t('settings.orphanReaperDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="orphan-reaper-toggle" ${settings.orphanReaperEnabled !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('navigationMode.settingsLabel')}</div>
                  <div class="settings-toggle-desc">${t('navigationMode.settingsHint')}</div>
                </div>
                <div class="settings-dropdown" id="navigation-mode-dropdown" data-value="${settings.navigationMode === 'sidebar' ? 'sidebar' : 'tabs'}">
                  <div class="settings-dropdown-trigger">
                    <span>${settings.navigationMode === 'sidebar' ? t('navigationMode.optionSidebar') : t('navigationMode.optionTabs')}</span>
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
                  </div>
                  <div class="settings-dropdown-menu">
                    ${[{ v: 'tabs', l: t('navigationMode.optionTabs') }, { v: 'sidebar', l: t('navigationMode.optionSidebar') }].map(o =>
                      `<div class="settings-dropdown-option ${(settings.navigationMode === 'sidebar' ? 'sidebar' : 'tabs') === o.v ? 'selected' : ''}" data-value="${o.v}">
                        <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                        ${o.l}
                      </div>`
                    ).join('')}
                  </div>
                </div>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.compactProjects')}</div>
                  <div class="settings-toggle-desc">${t('settings.compactProjectsDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="compact-projects-toggle" ${settings.compactProjects !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('discovery.settingLabel')}</div>
                  <div class="settings-toggle-desc">${t('discovery.settingDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="discovery-suggestions-toggle" ${settings.discoverySuggestionsEnabled !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.aiCommitMessages')}</div>
                  <div class="settings-toggle-desc">${t('settings.aiCommitMessagesDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="ai-commit-toggle" ${settings.aiCommitMessages !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-row">
                <div class="settings-label">
                  <div>${t('settings.editor')}</div>
                  <div class="settings-desc">${t('settings.editorDesc')}</div>
                </div>
                <div class="settings-dropdown" id="editor-dropdown" data-value="${settings.editor || 'code'}">
                  <div class="settings-dropdown-trigger">
                    <span>${{'code':'VS Code','cursor':'Cursor','zed':'Zed','subl':'Sublime Text','webstorm':'WebStorm','idea':'IntelliJ IDEA','nvim':'Neovim','vim':'Vim','custom':t('settings.editorCustom')}[settings.editor || 'code'] || (settings.editor || 'code')}</span>
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
                  </div>
                  <div class="settings-dropdown-menu">
                    ${[{v:'code',l:'VS Code'},{v:'cursor',l:'Cursor'},{v:'zed',l:'Zed'},{v:'subl',l:'Sublime Text'},{v:'webstorm',l:'WebStorm'},{v:'idea',l:'IntelliJ IDEA'},{v:'nvim',l:'Neovim'},{v:'vim',l:'Vim'},{v:'custom',l:t('settings.editorCustom')}].map(o =>
                      `<div class="settings-dropdown-option ${(settings.editor || 'code') === o.v ? 'selected' : ''}" data-value="${o.v}">
                        <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                        ${o.l}
                      </div>`
                    ).join('')}
                  </div>
                </div>
                <div class="settings-custom-editor" id="custom-editor-row" style="display: ${settings.editor === 'custom' ? 'block' : 'none'}; margin-top: 8px;">
                  <input type="text" class="settings-input" id="custom-editor-input"
                    value="${(settings.customEditorCommand || '').replace(/"/g, '&quot;')}"
                    placeholder="${t('settings.editorCustomPlaceholder')}" />
                </div>
              </div>
              <div class="settings-row">
                <div class="settings-label">
                  <div>${t('settings.closeWindow')}</div>
                  <div class="settings-desc">${t('settings.closeWindowDesc')}</div>
                </div>
                <div class="settings-dropdown" id="close-action-dropdown" data-value="${settings.closeAction || 'ask'}">
                  <div class="settings-dropdown-trigger">
                    <span>${{'ask':t('settings.closeOptionAsk'),'minimize':t('settings.closeOptionMinimize'),'quit':t('settings.closeOptionQuit')}[settings.closeAction || 'ask']}</span>
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
                  </div>
                  <div class="settings-dropdown-menu">
                    ${[{v:'ask',l:t('settings.closeOptionAsk')},{v:'minimize',l:t('settings.closeOptionMinimize')},{v:'quit',l:t('settings.closeOptionQuit')}].map(o =>
                      `<div class="settings-dropdown-option ${(settings.closeAction || 'ask') === o.v ? 'selected' : ''}" data-value="${o.v}">
                        <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                        ${o.l}
                      </div>`
                    ).join('')}
                  </div>
                </div>
              </div>
              <div class="settings-row">
                <div class="settings-label">
                  <div>${t('settings.checkForUpdates')}</div>
                  <div class="settings-desc">${t('settings.checkForUpdatesDesc')}</div>
                </div>
                <button type="button" class="btn-outline" id="btn-check-updates">
                  ${t('settings.checkForUpdatesBtn')}
                </button>
              </div>
              </div>
            </div>
            <div class="settings-group" data-section="integration">
              <div class="settings-group-title">${t('settings.explorerGroup')}</div>
              <div class="settings-card">
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.filesDockedInChat')}</div>
                    <div class="settings-toggle-desc">${t('settings.filesDockedInChatDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="files-docked-toggle" ${settings.filesDockedInChat ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.showDotfiles')}</div>
                    <div class="settings-toggle-desc">${t('settings.showDotfilesDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="show-dotfiles-toggle" ${settings.showDotfiles !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row" style="margin-top: 8px;">
                  <div class="settings-label">
                    <div>${t('settings.explorerIgnorePatterns')}</div>
                    <div class="settings-desc">${t('settings.explorerIgnorePatternsDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <input type="text" id="explorer-ignore-patterns" class="settings-input-sm" style="width: 100%;"
                    value="${escapeHtml((settings.explorerIgnorePatterns || []).join(', '))}"
                    placeholder="e.g. .env, logs, tmp">
                </div>
              </div>
            </div>
            <div class="settings-group" data-section="secret-backups">
              <div class="settings-group-title">${t('settings.secretBackups')}</div>
              <div class="settings-card"><div class="settings-row">
                <div class="settings-label"><div>${t('settings.secureBackups')}</div><div class="settings-desc">${t('settings.secureBackupsDesc')}</div></div>
                <button class="btn-outline" id="settings-secure-backups">${t('settings.secureBackupsAction')}</button>
              </div><div class="settings-row">
                <div class="settings-label"><div>${t('settings.recoverBackup')}</div><div class="settings-desc">${t('settings.recoverBackupDesc')}</div></div>
                <button class="btn-outline" id="settings-recover-backup">${t('settings.recoverBackupAction')}</button>
              </div><p id="settings-backup-status" role="status" style="padding: 12px; white-space: pre-wrap"></p></div>
            </div>
            <div class="settings-group" data-section="telemetry">
              <div class="settings-group-title">${t('settings.telemetryGroup')}</div>
              <div class="settings-card">
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.telemetryEnabled')}</div>
                    <div class="settings-toggle-desc">${t('settings.telemetryEnabledDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="telemetry-enabled-toggle" ${settings.telemetryEnabled ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                ${settings.telemetryEnabled ? `
                <div class="settings-card-section-divider">
                  <div class="settings-toggle-row">
                    <div class="settings-toggle-label">
                      <div>${t('settings.telemetryCategoryApp')}</div>
                      <div class="settings-toggle-desc">${t('settings.telemetryCategoryAppDesc')}</div>
                    </div>
                    <label class="settings-toggle">
                      <input type="checkbox" id="telemetry-cat-app" ${settings.telemetryCategories?.app !== false ? 'checked' : ''}>
                      <span class="settings-toggle-slider"></span>
                    </label>
                  </div>
                  <div class="settings-toggle-row">
                    <div class="settings-toggle-label">
                      <div>${t('settings.telemetryCategoryFeatures')}</div>
                      <div class="settings-toggle-desc">${t('settings.telemetryCategoryFeaturesDesc')}</div>
                    </div>
                    <label class="settings-toggle">
                      <input type="checkbox" id="telemetry-cat-features" ${settings.telemetryCategories?.features !== false ? 'checked' : ''}>
                      <span class="settings-toggle-slider"></span>
                    </label>
                  </div>
                  <div class="settings-toggle-row">
                    <div class="settings-toggle-label">
                      <div>${t('settings.telemetryCategoryErrors')}</div>
                      <div class="settings-toggle-desc">${t('settings.telemetryCategoryErrorsDesc')}</div>
                    </div>
                    <label class="settings-toggle">
                      <input type="checkbox" id="telemetry-cat-errors" ${settings.telemetryCategories?.errors === true ? 'checked' : ''}>
                      <span class="settings-toggle-slider"></span>
                    </label>
                  </div>
                </div>
                ` : ''}
              </div>
            </div>
            <div class="settings-group" data-section="automation">
              <div class="settings-group-title">${t('settings.automationGroup')}</div>
              <div class="settings-card">
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.parallelAutoKanban')}</div>
                    <div class="settings-toggle-desc">${t('settings.parallelAutoKanbanDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="parallel-auto-kanban-toggle" ${settings.parallelAutoKanban ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row" style="display: ${settings.parallelAutoKanban ? 'flex' : 'none'};" id="parallel-kanban-col-row">
                  <div class="settings-label">
                    <div>${t('settings.parallelAutoKanbanColumn')}</div>
                    <div class="settings-desc">${t('settings.parallelAutoKanbanColumnDesc')}</div>
                  </div>
                  <input type="text" class="settings-input-sm" id="parallel-auto-kanban-column"
                    value="${escapeHtml(settings.parallelAutoKanbanColumn || 'Done')}"
                    placeholder="Done" style="width: 140px;">
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.parallelAutoWorkspaceDoc')}</div>
                    <div class="settings-toggle-desc">${t('settings.parallelAutoWorkspaceDocDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="parallel-auto-workspace-toggle" ${settings.parallelAutoWorkspaceDoc ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row" style="display: ${settings.parallelAutoWorkspaceDoc ? 'flex' : 'none'};" id="parallel-workspace-row">
                  <div class="settings-label">
                    <div>${t('settings.parallelWorkspaceId')}</div>
                    <div class="settings-desc">${t('settings.parallelWorkspaceIdDesc')}</div>
                  </div>
                  <div class="settings-dropdown" id="parallel-workspace-dropdown" data-value="${escapeHtml(settings.parallelWorkspaceId || '')}">
                    <div class="settings-dropdown-trigger">
                      <span>${escapeHtml((workspacesList.find(w => w.id === settings.parallelWorkspaceId)?.name) || t('settings.parallelWorkspaceNone'))}</span>
                      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
                    </div>
                    <div class="settings-dropdown-menu">
                      <div class="settings-dropdown-option ${!settings.parallelWorkspaceId ? 'selected' : ''}" data-value="">
                        <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                        ${t('settings.parallelWorkspaceNone')}
                      </div>
                      ${workspacesList.map(w => `
                        <div class="settings-dropdown-option ${settings.parallelWorkspaceId === w.id ? 'selected' : ''}" data-value="${escapeHtml(w.id)}">
                          <span class="dropdown-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></span>
                          ${escapeHtml(w.icon || '')} ${escapeHtml(w.name || w.id)}
                        </div>
                      `).join('')}
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.quickActionPresets')}</div>
              <div class="settings-card">
              <div class="settings-desc" style="margin-bottom: 10px; padding: 8px 16px 0;">${t('settings.quickActionPresetsDesc')}</div>
              <div class="custom-presets-list" id="custom-presets-list">
                ${(settings.customPresets || []).map((p, i) => `
                  <div class="custom-preset-item" data-index="${i}">
                    <span class="custom-preset-icon">${this._ctx.QuickActions.QUICK_ACTION_ICONS[p.icon] || this._ctx.QuickActions.QUICK_ACTION_ICONS.play}</span>
                    <span class="custom-preset-name">${escapeHtml(p.name)}</span>
                    <code class="custom-preset-cmd">${escapeHtml(p.command)}</code>
                    <button class="custom-preset-delete" data-index="${i}" title="${t('common.delete')}">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                    </button>
                  </div>
                `).join('') || `<div class="custom-presets-empty">${t('settings.noCustomPresets')}</div>`}
              </div>
              <div class="custom-preset-add" id="custom-preset-add-area">
                <div class="custom-preset-add-row" id="custom-preset-form" style="display:none;">
                  <input type="text" id="new-preset-name" placeholder="${t('quickActions.namePlaceholder')}" class="settings-input-sm">
                  <input type="text" id="new-preset-command" placeholder="${t('quickActions.commandPlaceholder')}" class="settings-input-sm" style="flex:2;">
                  <select id="new-preset-icon" class="settings-select-sm">
                    ${Object.keys(this._ctx.QuickActions.QUICK_ACTION_ICONS).map(icon => `<option value="${icon}">${icon}</option>`).join('')}
                  </select>
                  <button class="btn-accent-sm" id="btn-save-preset">${t('common.save')}</button>
                  <button class="btn-ghost-sm" id="btn-cancel-preset">${t('common.cancel')}</button>
                </div>
                <button class="quick-action-add-btn" id="btn-add-preset" style="width:100%;">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
                  <span>${t('settings.addPreset')}</span>
                </button>
              </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.importExportGroup')}</div>
              <div class="settings-card">
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.exportSettings')}</div>
                    <div class="settings-desc">${t('settings.exportSettingsDesc')}</div>
                  </div>
                  <button type="button" class="btn-outline" id="btn-export-settings">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
                    ${t('settings.exportBtn')}
                  </button>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.importSettings')}</div>
                    <div class="settings-desc">${t('settings.importSettingsDesc')}</div>
                  </div>
                  <button type="button" class="btn-outline" id="btn-import-settings">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M9 16h6v-6h4l-7-7-7 7h4zm-4 2h14v2H5z"/></svg>
                    ${t('settings.importBtn')}
                  </button>
                </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.aboutGroup')}</div>
              <div class="settings-card">
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.rerunSetup')}</div>
                    <div class="settings-desc">${t('settings.rerunSetupDesc')}</div>
                  </div>
                  <button type="button" class="btn-outline" id="btn-rerun-setup">
                    <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>
                    ${t('settings.rerunSetupBtn')}
                  </button>
                </div>
              </div>
            </div>
          </div>
          <!-- Claude Tab -->
          <div class="settings-panel ${initialTab === 'claude' ? 'active' : ''}" data-panel="claude">
            <div class="settings-group" data-section="accounts">
              <div class="settings-group-title">${t('settings.accountsGroup') || 'Claude accounts'}</div>
              <div class="settings-card accounts-card">
                <div class="accounts-toolbar">
                  <p class="accounts-intro">${t('settings.accountsDesc') || 'Connect each Claude account you use, then pick one per project or switch to another when one hits its usage limit. "Save current account" keeps the account Claude Code is already signed in with.'}</p>
                  <div class="accounts-actions">
                    <button class="accounts-btn accounts-btn--primary" id="btn-account-login">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
                      <span>${t('accounts.connectAccount')}</span>
                    </button>
                    <button class="accounts-btn" id="btn-account-capture" title="${escapeHtml(t('accounts.captureCurrent') || 'Save current account')}">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>
                      <span>${t('accounts.captureCurrent') || 'Save current account'}</span>
                    </button>
                    <button class="accounts-btn accounts-btn--icon" id="btn-accounts-usage-refresh" title="${escapeHtml(t('accounts.usageRefresh') || 'Refresh usage')}" aria-label="${escapeHtml(t('accounts.usageRefresh') || 'Refresh usage')}">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>
                    </button>
                  </div>
                </div>
                <div class="accounts-list" id="claude-accounts-list">
                  <div class="settings-desc" style="padding: 12px 16px;">${t('common.loading') || 'Loading…'}</div>
                </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.executionMode')}</div>
              <div class="settings-card">
              <div class="execution-mode-selector">
                <div class="execution-mode-card ${execMode === 'safe' ? 'selected' : ''}" data-mode="safe">
                  <div class="execution-mode-icon safe">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeSafe')}</div>
                    <div class="execution-mode-desc">${t('settings.modeSafeDesc')}</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
                <div class="execution-mode-card ${execMode === 'auto' ? 'selected' : ''}" data-mode="auto">
                  <div class="execution-mode-icon auto">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M13 2.05v3.03c3.39.49 6 3.39 6 6.92 0 .9-.18 1.75-.48 2.54l2.6 1.53c.56-1.24.88-2.62.88-4.07 0-5.18-3.95-9.45-9-9.95zM12 19c-3.87 0-7-3.13-7-7 0-3.53 2.61-6.43 6-6.92V2.05c-5.06.5-9 4.76-9 9.95 0 5.52 4.47 10 9.99 10 3.31 0 6.24-1.61 8.06-4.09l-2.6-1.53C16.17 17.98 14.21 19 12 19z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeAuto')}</div>
                    <div class="execution-mode-desc">${t('settings.modeAutoDesc')}</div>
                    <div class="execution-mode-flag">--permission-mode auto</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
                <div class="execution-mode-card ${execMode === 'acceptEdits' ? 'selected' : ''}" data-mode="acceptEdits">
                  <div class="execution-mode-icon accept">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeAcceptEdits')}</div>
                    <div class="execution-mode-desc">${t('settings.modeAcceptEditsDesc')}</div>
                    <div class="execution-mode-flag">--permission-mode acceptEdits</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
                <div class="execution-mode-card ${execMode === 'plan' ? 'selected' : ''}" data-mode="plan">
                  <div class="execution-mode-icon plan">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modePlan')}</div>
                    <div class="execution-mode-desc">${t('settings.modePlanDesc')}</div>
                    <div class="execution-mode-flag">--permission-mode plan</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
                <div class="execution-mode-card ${execMode === 'dangerous' ? 'selected' : ''}" data-mode="dangerous">
                  <div class="execution-mode-icon dangerous">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L1 21h22L12 2zm0 3.99L19.53 19H4.47L12 5.99zM11 10v4h2v-4h-2zm0 6v2h2v-2h-2z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeAutonomous')}</div>
                    <div class="execution-mode-desc">${t('settings.modeAutonomousDesc')}</div>
                    <div class="execution-mode-flag">--dangerously-skip-permissions</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
              </div>
              <div class="settings-warning" id="dangerous-warning" style="display: ${settings.skipPermissions ? 'flex' : 'none'};">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L1 21h22L12 2zm0 3.99L19.53 19H4.47L12 5.99zM11 10v4h2v-4h-2zm0 6v2h2v-2h-2z"/></svg>
                <span>${t('settings.modeAutonomousWarning')}</span>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.alwaysAllowBypass.enable')}</div>
                  <div class="settings-toggle-desc">${t('settings.alwaysAllowBypass.enableDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="always-allow-bypass-toggle" ${settings.alwaysAllowBypassesSession === true ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-warning" id="always-allow-bypass-warning" style="display: ${settings.alwaysAllowBypassesSession === true ? 'flex' : 'none'};">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L1 21h22L12 2zm0 3.99L19.53 19H4.47L12 5.99zM11 10v4h2v-4h-2zm0 6v2h2v-2h-2z"/></svg>
                <span>${t('settings.alwaysAllowBypass.warning')}</span>
              </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.defaultTerminalMode')}</div>
              <div class="settings-card">
              <div class="execution-mode-selector">
                <div class="execution-mode-card terminal-mode-card ${(settings.defaultTerminalMode || 'terminal') === 'terminal' ? 'selected' : ''}" data-terminal-mode="terminal">
                  <div class="execution-mode-icon neutral">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H4V8h16v12zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeTerminal')}</div>
                    <div class="execution-mode-desc">${t('settings.modeTerminalDesc')}</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
                <div class="execution-mode-card terminal-mode-card ${settings.defaultTerminalMode === 'chat' ? 'selected' : ''}" data-terminal-mode="chat">
                  <div class="execution-mode-icon neutral">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>
                  </div>
                  <div class="execution-mode-content">
                    <div class="execution-mode-title">${t('settings.modeChat')}</div>
                    <div class="execution-mode-desc">${t('settings.modeChatDesc')}</div>
                  </div>
                  <div class="execution-mode-check"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></div>
                </div>
              </div>
              </div>
              <div class="settings-toggle-row" style="margin-top: 12px;">
                <div class="settings-toggle-label">
                  <div>${t('settings.restoreTerminalSessions')}</div>
                  <div class="settings-toggle-desc">${t('settings.restoreTerminalSessionsDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="restore-sessions-toggle" ${settings.restoreTerminalSessions !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.terminalGroup')}</div>
              <div class="settings-card">
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.showTabModeToggle')}</div>
                    <div class="settings-toggle-desc">${t('settings.showTabModeToggleDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="show-tab-mode-toggle" ${settings.showTabModeToggle !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.tabRenameOnSlashCommand')}</div>
                    <div class="settings-toggle-desc">${t('settings.tabRenameOnSlashCommandDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="tab-rename-slash-toggle" ${settings.tabRenameOnSlashCommand ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.confirmCloseTab')}</div>
                    <div class="settings-toggle-desc">${t('settings.confirmCloseTabDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="confirm-close-tab-toggle" ${settings.confirmCloseTab !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.aiTabNaming')}</div>
                    <div class="settings-toggle-desc">${t('settings.aiTabNamingDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="ai-tab-naming-toggle" ${settings.aiTabNaming !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.sessionBrief')}</div>
                    <div class="settings-toggle-desc">${t('settings.sessionBriefDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="session-brief-toggle" ${settings.sessionBriefEnabled !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.enableFollowupSuggestions')}</div>
                    <div class="settings-toggle-desc">${t('settings.enableFollowupSuggestionsDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="followup-suggestions-toggle" ${settings.enableFollowupSuggestions !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.chatOpenReadImages')}</div>
                    <div class="settings-toggle-desc">${t('settings.chatOpenReadImagesDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="open-read-images-toggle" ${settings.chatOpenReadImages === true ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.discordRpc')}</div>
                    <div class="settings-toggle-desc">${t('settings.discordRpcDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="discord-rpc-toggle" ${settings.discordRpcEnabled !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.discordRpcShowProject')}</div>
                    <div class="settings-toggle-desc">${t('settings.discordRpcShowProjectDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="discord-rpc-show-project-toggle" ${settings.discordRpcShowProject !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.enhancePrompts')}</div>
                    <div class="settings-toggle-desc">${t('settings.enhancePromptsDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="enhance-prompts-toggle" ${settings.enhancePrompts ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.autoClaudeMdUpdate')}</div>
                    <div class="settings-toggle-desc">${t('settings.autoClaudeMdUpdateDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="auto-claude-md-toggle" ${settings.autoClaudeMdUpdate !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row" style="margin-top: 8px;">
                  <div class="settings-label">
                    <div>${t('settings.maxTurns')}</div>
                    <div class="settings-desc">${t('settings.maxTurnsDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <input type="number" id="max-turns-input" class="settings-input-sm" style="width: 100%;"
                    min="1" step="1"
                    value="${settings.maxTurns != null ? escapeHtml(String(settings.maxTurns)) : ''}"
                    placeholder="${t('settings.maxTurnsPlaceholder')}">
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.contextHandoff')}</div>
                    <div class="settings-toggle-desc">${t('settings.contextHandoffDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="context-handoff-toggle" ${settings.contextHandoffEnabled ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.contextHandoffThreshold')}</div>
                    <div class="settings-desc">${t('settings.contextHandoffThresholdDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <input type="number" id="context-handoff-threshold-input" class="settings-input-sm" style="width: 100%;"
                    min="${MIN_HANDOFF_THRESHOLD / 1000}" step="10"
                    value="${normalizeHandoffThreshold(settings.contextHandoffThreshold) / 1000}">
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.idleCompact')}</div>
                    <div class="settings-toggle-desc">${t('settings.idleCompactDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="idle-compact-toggle" ${settings.idleCompactEnabled !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.chatAutoResume')}</div>
                    <div class="settings-toggle-desc">${t('settings.chatAutoResumeDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="chat-auto-resume-toggle" ${settings.chatAutoResume !== false ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.awayAuto')}</div>
                    <div class="settings-toggle-desc">${t('settings.awayAutoDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="away-auto-toggle" ${settings.awayAuto === true ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.chatAutoCompactWindow')}</div>
                    <div class="settings-desc">${t('settings.chatAutoCompactWindowDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <select id="chat-auto-compact-select" class="settings-select" style="width: 100%;">
                    ${[{ value: 'default', label: t('settings.chatAutoCompactDefault') },
                      { value: 'full', label: t('settings.chatAutoCompactFull') },
                      { value: 'custom', label: t('settings.chatAutoCompactCustom') }]
                      .map(o => `<option value="${o.value}"${autoCompactMode(settings.chatAutoCompactWindow) === o.value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
                      .join('')}
                  </select>
                  <input type="number" id="chat-auto-compact-input" class="settings-input-sm" style="width: 100%; margin-top: 8px;"
                    min="${AUTO_COMPACT_WINDOW_MIN / 1000}" max="${AUTO_COMPACT_WINDOW_MAX / 1000}" step="50"
                    aria-label="${escapeHtml(t('settings.chatAutoCompactCustomSize'))}"
                    placeholder="${escapeHtml(t('settings.chatAutoCompactCustomSize'))}"
                    value="${autoCompactMode(settings.chatAutoCompactWindow) === 'custom' ? normalizeAutoCompactWindow(settings.chatAutoCompactWindow) / 1000 : ''}"
                    ${autoCompactMode(settings.chatAutoCompactWindow) === 'custom' ? '' : 'hidden'}>
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.chatHibernate')}</div>
                    <div class="settings-desc">${t('settings.chatHibernateDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <input type="number" id="chat-hibernate-input" class="settings-input-sm" style="width: 100%;"
                    min="0" step="5"
                    value="${hibernateDelayMs(settings.chatHibernateMinutes) / 60000}">
                </div>
                <div class="settings-row">
                  <div class="settings-label">
                    <div>${t('settings.chatSubagentEffort')}</div>
                    <div class="settings-desc">${t('settings.chatSubagentEffortDesc')}</div>
                  </div>
                </div>
                <div style="padding: 0 16px 12px;">
                  <select id="chat-subagent-effort-select" class="settings-select" style="width: 100%;">
                    ${[{ value: '', label: t('settings.chatSubagentEffortInherit') },
                      ...EFFORT_OPTIONS.filter(o => SUBAGENT_EFFORT_LEVELS.includes(o.value))]
                      .map(o => `<option value="${o.value}"${(normalizeSubagentEffort(settings.chatSubagentEffort) || '') === o.value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
                      .join('')}
                  </select>
                </div>
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.chatBlockWritesOutsideCwd')}</div>
                    <div class="settings-toggle-desc">${t('settings.chatBlockWritesOutsideCwdDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="chat-block-writes-toggle" ${settings.chatBlockWritesOutsideCwd === true ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.personaGroup')}</div>
              <div class="settings-card persona-card">
                <div class="persona-field">
                  <label for="persona-name-input">${t('settings.personaName')}</label>
                  <input type="text" id="persona-name-input" class="persona-input" value="${escapeHtml(settings.personaName || '')}" placeholder="${t('settings.personaNamePlaceholder')}" />
                </div>
                <div class="persona-field">
                  <label for="persona-instructions-input">${t('settings.personaInstructions')}</label>
                  <textarea id="persona-instructions-input" class="persona-input" rows="3" placeholder="${t('settings.personaInstructionsPlaceholder')}">${escapeHtml(settings.personaInstructions || '')}</textarea>
                </div>
                <div class="persona-help">${t('settings.personaHelp')}</div>
              </div>
            </div>
            <div class="settings-group" data-section="chrome">
              <div class="settings-group-title">${t('settings.chrome.title')}</div>
              <div class="settings-card">
                <div class="settings-toggle-row">
                  <div class="settings-toggle-label">
                    <div>${t('settings.chrome.enable')}</div>
                    <div class="settings-toggle-desc">${t('settings.chrome.enableDesc')}</div>
                  </div>
                  <label class="settings-toggle">
                    <input type="checkbox" id="chrome-bridge-toggle" ${settings.chromeBridgeEnabled ? 'checked' : ''}>
                    <span class="settings-toggle-slider"></span>
                  </label>
                </div>
                <div class="chrome-bridge-status" id="chrome-bridge-status" data-state="loading">
                  <span class="chrome-bridge-dot"></span>
                  <span class="chrome-bridge-text">${t('settings.chrome.checking')}</span>
                  <button class="chrome-bridge-action" id="chrome-bridge-install" hidden>${t('settings.chrome.installExtension')}</button>
                </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.hooks.title')}</div>
              <div class="settings-card">
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.hooks.enable')}</div>
                  <div class="settings-toggle-desc">${t('settings.hooks.description')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="hooks-enabled-toggle" ${settings.hooksEnabled ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              </div>
            </div>
            <div class="settings-group" data-section="remote-control">
              <div class="settings-group-title">${t('claudeRemote.settingsGroup')}</div>
              <div class="settings-card">
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('claudeRemote.enable')}</div>
                  <div class="settings-toggle-desc">${t('claudeRemote.enableDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="claude-remote-enabled-toggle" ${settings.claudeRemoteControlEnabled ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('claudeRemote.allowDriving')}</div>
                  <div class="settings-toggle-desc">${t('claudeRemote.drivingDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="claude-remote-drive-toggle" ${settings.claudeRemoteControlDrive !== false ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('claudeRemote.terminals')}</div>
                  <div class="settings-toggle-desc">${t('claudeRemote.terminalsDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="claude-remote-terminals-toggle" ${settings.claudeRemoteControlTerminals ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-desc" style="padding: 0 16px 12px;">${t('claudeRemote.settingsHint')}</div>
              </div>
            </div>
            <div class="settings-group" data-section="mcp-grants">
              <div class="settings-group-title">${t('settings.mcpGrants.title')}</div>
              <div class="settings-card">
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.mcpGrants.enable')}</div>
                  <div class="settings-toggle-desc">${t('settings.mcpGrants.enableDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="mcp-permission-grants-toggle" ${settings.mcpPermissionGrantsEnabled === true ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-warning" id="mcp-permission-grants-warning" style="display: ${settings.mcpPermissionGrantsEnabled === true ? 'flex' : 'none'};">
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L1 21h22L12 2zm0 3.99L19.53 19H4.47L12 5.99zM11 10v4h2v-4h-2zm0 6v2h2v-2h-2z"/></svg>
                <span>${t('settings.mcpGrants.warning')}</span>
              </div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.advanced')}</div>
              <div class="settings-card">
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.enable1MContext')}</div>
                  <div class="settings-toggle-desc">${t('settings.enable1MContextDesc')}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="enable-1m-context-toggle" ${settings.enable1MContext ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              <div class="settings-toggle-row">
                <div class="settings-toggle-label">
                  <div>${t('settings.ephemeralChats') || 'Ephemeral chats'}</div>
                  <div class="settings-toggle-desc">${t('settings.ephemeralChatsDesc') || 'Don\'t write conversation transcripts to disk. Sessions cannot be resumed.'}</div>
                </div>
                <label class="settings-toggle">
                  <input type="checkbox" id="ephemeral-chats-toggle" ${settings.ephemeralChats ? 'checked' : ''}>
                  <span class="settings-toggle-slider"></span>
                </label>
              </div>
              </div>
            </div>
          </div>
          <!-- GitHub Tab -->
          <div class="settings-panel ${initialTab === 'github' ? 'active' : ''}" data-panel="github">
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.githubAccount')}</div>
              <div class="settings-card">
              <div class="github-account-card" id="github-account-card">
                ${githubStatus.authenticated ? `
                  <div class="github-account-connected">
                    <div class="github-account-info">
                      <img src="${/^https:\/\//i.test(githubStatus.avatar_url || '') ? escapeHtml(githubStatus.avatar_url) : ''}" alt="" class="github-avatar" onerror="this.style.display='none'">
                      <div class="github-account-details">
                        <div class="github-account-name">${escapeHtml(githubStatus.name || githubStatus.login || '')}</div>
                        <div class="github-account-login">@${escapeHtml(githubStatus.login || '')}</div>
                      </div>
                    </div>
                    <button type="button" class="btn-outline-danger btn-sm" id="btn-github-disconnect">${t('settings.githubDisconnect')}</button>
                  </div>
                ` : `
                  <div class="github-account-disconnected">
                    <div class="github-account-message">
                      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/></svg>
                      <div>
                        <div class="github-account-title">${t('settings.githubConnectTitle')}</div>
                        <div class="github-account-desc">${t(githubStatus.expired ? 'github.connect.reconnectIntro' : 'settings.githubConnectDesc')}</div>
                      </div>
                    </div>
                  </div>
                  <div class="github-token-form">
                    <div class="github-token-input-group">
                      <input type="password" id="github-token-input" class="github-token-input" placeholder="ghp_xxxxxxxxxxxx">
                      <button type="button" class="btn-github-connect" id="btn-github-connect">${t('settings.githubConnect')}</button>
                    </div>
                    <div class="github-token-help">
                      <a href="#" id="github-token-help-link">${t('settings.githubTokenHelp')}</a>
                    </div>
                  </div>
                `}
              </div>
              <div class="github-device-flow-container" id="github-device-flow" style="display: none;"></div>
              </div>
            </div>
            <div class="settings-group">
              <div class="settings-group-title">${t('settings.githubEnterprise') || 'GitHub Enterprise'}</div>
              <div class="settings-card">
                <div class="settings-row">
                  <div class="settings-row-label">
                    <div class="settings-toggle-label">${t('settings.githubApiUrl') || 'API URL'}</div>
                    <div class="settings-toggle-desc">${t('settings.githubApiUrlDesc') || 'For GitHub Enterprise Server (e.g. https://github.mycompany.com/api/v3)'}</div>
                  </div>
                  <input type="text" class="settings-input" id="settings-github-api-url" value="${escapeHtml(settings.githubApiUrl || 'https://api.github.com')}" placeholder="https://api.github.com" style="width: 300px;">
                </div>
                <div class="settings-row">
                  <div class="settings-row-label">
                    <div class="settings-toggle-label">${t('settings.githubHostname') || 'Hostname'}</div>
                    <div class="settings-toggle-desc">${t('settings.githubHostnameDesc') || 'GitHub hostname used for remote URL detection'}</div>
                  </div>
                  <input type="text" class="settings-input" id="settings-github-hostname" value="${escapeHtml(settings.githubHostname || 'github.com')}" placeholder="github.com" style="width: 300px;">
                </div>
              </div>
            </div>
          </div>
          <!-- SSH hosts Tab (remote projects) -->
          <div class="settings-panel ${initialTab === 'ssh' ? 'active' : ''}" data-panel="ssh">
            <div class="settings-group" data-section="ssh-hosts">
              <div class="settings-group-title">${t('ssh.settings.title')}</div>
              <div class="settings-card">
                <div id="ssh-hosts-settings"></div>
              </div>
            </div>
          </div>
          <!-- Tickets Tab -->
          <div class="settings-panel ${initialTab === 'tickets' ? 'active' : ''}" data-panel="tickets">
            <div class="settings-group" data-section="tickets">
              <div class="settings-group-title">${t('tickets.settings.title')}</div>
              <p class="tickets-settings-intro">${t('tickets.settings.intro')}</p>
              <div class="tickets-settings" id="tickets-settings-root"></div>
            </div>
          </div>
          <!-- Voice Tab: dictation engine, local models, Groq key (voiceSettings.js) -->
          <div class="settings-panel ${initialTab === 'voice' ? 'active' : ''}" data-panel="voice">
            <div class="settings-group" data-section="voice" id="voice-settings-root"></div>
          </div>
          <!-- Themes Tab -->
          <div class="settings-panel ${initialTab === 'themes' ? 'active' : ''}" data-panel="themes">
            <div id="theme-studio-root"></div>
            <div class="settings-group" data-section="terminal-colors">
              <div class="settings-group-title">${t('settings.themesTitle')}</div>
              <div class="settings-desc" style="margin-bottom: 12px; color: var(--text-muted); font-size: 12px;">${t('settings.themesDesc')}</div>
              <div class="theme-grid" id="theme-grid">
                ${Object.entries(this._ctx.TERMINAL_THEMES).map(([id, theme]) => {
                  const isSelected = settings.terminalTheme === id || (!settings.terminalTheme && id === 'claude');
                  const colors = [theme.red, theme.green, theme.yellow, theme.blue, theme.magenta, theme.cyan];
                  return `<div class="theme-card ${isSelected ? 'selected' : ''}" data-theme-id="${id}">
                    <div class="theme-card-preview" style="background:${theme.background}">
                      <span class="theme-card-cursor" style="background:${theme.cursor}"></span>
                      <span class="theme-card-text" style="color:${theme.foreground}">~$&nbsp;</span>
                      <span class="theme-card-text" style="color:${theme.green}">node</span>
                    </div>
                    <div class="theme-card-colors">
                      ${colors.map(c => `<span class="theme-card-swatch" style="background:${c}"></span>`).join('')}
                    </div>
                    <div class="theme-card-name">${theme.name}</div>
                  </div>`;
                }).join('')}
              </div>
            </div>
          </div>
          <!-- Shortcuts Tab -->
          <div class="settings-panel ${initialTab === 'shortcuts' ? 'active' : ''}" data-panel="shortcuts">
            ${this._ctx.ShortcutsManager.renderShortcutsPanel()}
          </div>
          <div class="settings-panel ${initialTab === 'library' ? 'active' : ''}" data-panel="library">
            ${this.buildLibraryPanel()}
          </div>
          <div class="settings-panel ${initialTab === 'agents' ? 'active' : ''}" data-panel="agents">
            <div id="agent-colors-content"><div class="settings-loading-hint">${t('common.loading')}</div></div>
          </div>
          ${(() => {
            const registry = require('../../../project-types/registry');
            const dynamicTabs = registry.collectAllSettingsFields();
            let panelsHtml = '';
            dynamicTabs.forEach((tabData, tabId) => {
              let sectionsHtml = '';
              tabData.sections.forEach((section) => {
                const sectionName = section.typeName.includes('.') ? t(section.typeName) || section.typeName : section.typeName;
                let fieldsHtml = '';
                for (const field of section.fields) {
                  const fieldLabel = field.labelKey ? t(field.labelKey) || field.label : field.label;
                  const fieldDesc = field.descKey ? t(field.descKey) || field.description : field.description;
                  const currentValue = self._ctx.settingsState.get()[field.key];
                  const value = currentValue !== undefined ? currentValue : field.default;
                  if (field.type === 'toggle') {
                    fieldsHtml += `
                      <div class="settings-toggle-row">
                        <div class="settings-toggle-label">
                          <div>${fieldLabel}</div>
                          ${fieldDesc ? `<div class="settings-toggle-desc">${fieldDesc}</div>` : ''}
                        </div>
                        <label class="settings-toggle">
                          <input type="checkbox" class="dynamic-setting-toggle" data-setting-key="${field.key}" ${value ? 'checked' : ''}>
                          <span class="settings-toggle-slider"></span>
                        </label>
                      </div>`;
                  }
                }
                sectionsHtml += `
                  <div class="settings-group">
                    <div class="settings-group-title">${sectionName}</div>
                    <div class="settings-card">
                    ${fieldsHtml}
                    </div>
                  </div>`;
              });
              // Inject core performance settings into the performance tab
              let coreHtml = '';
              if (tabId === 'performance') {
                coreHtml = `
                  <div class="settings-group">
                    <div class="settings-group-title">${t('settings.performanceAnimations')}</div>
                    <div class="settings-card">
                      <div class="settings-toggle-row">
                        <div class="settings-toggle-label">
                          <div>${t('settings.reduceMotion')}</div>
                          <div class="settings-toggle-desc">${t('settings.reduceMotionDesc')}</div>
                        </div>
                        <label class="settings-toggle">
                          <input type="checkbox" id="reduce-motion-toggle" ${settings.reduceMotion ? 'checked' : ''}>
                          <span class="settings-toggle-slider"></span>
                        </label>
                      </div>
                    </div>
                  </div>`;
              }
              panelsHtml += `
                <div class="settings-panel ${initialTab === tabId ? 'active' : ''}" data-panel="${tabId}">
                  ${coreHtml}${sectionsHtml}
                </div>`;
            });
            return panelsHtml;
          })()}
        </div>
      </div>
    `;

    container.querySelector('#settings-back')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('ct-settings-back'));
    });

    // SSH hosts: the same profile editor the Open Remote Project dialog uses.
    // It owns its own markup and repaints on profile or status changes.
    try {
      require('../components/RemoteProjectModal').renderHostsSettings(container.querySelector('#ssh-hosts-settings'));
    } catch (e) {
      console.error('[Settings] SSH hosts section failed to render:', e);
    }

    // Tab switching
    container.querySelectorAll('.settings-tab').forEach(tab => {
      tab.onclick = () => {
        // Search mode shows every panel at once; picking a tab means the user
        // is done searching, so the filter is dropped rather than fought with.
        this._setSearchQuery(container, '');
        container.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
        container.querySelectorAll('.settings-panel').forEach(p => p.classList.remove('active'));
        tab.classList.add('active');
        container.querySelector(`.settings-panel[data-panel="${tab.dataset.tab}"]`)?.classList.add('active');
        if (tab.dataset.tab === 'agents') self.loadAgentsColorPanel();
        // Account usage is only read once its panel is on screen: each account
        // costs a credential-store read, which prompts for the Keychain on macOS.
        if (tab.dataset.tab === 'claude') self._loadAccountsUsage();
      };
    });

    const backupStatus = container.querySelector('#settings-backup-status');
    const renderBackupStatus = result => {
      if (!backupStatus.isConnected) return;
      backupStatus.textContent = result.success === false ? result.error : t('settings.backupMigrationResult', { count: result.secured || 0 });
      if (result.errors?.length) backupStatus.textContent += '\n' + result.errors.map(item => `${item.file}: ${item.error}`).join('\n');
    };
    this.api.database.backupStatus().then(renderBackupStatus).catch(error => { backupStatus.textContent = error.message; });
    container.querySelector('#settings-secure-backups').onclick = async event => {
      const button = event.currentTarget; button.disabled = true;
      try { renderBackupStatus(await this.api.database.secureBackups()); }
      catch (error) { backupStatus.textContent = error.message; }
      finally { button.disabled = false; }
    };
    container.querySelector('#settings-recover-backup').onclick = async event => {
      const button = event.currentTarget; button.disabled = true;
      try { const result = await this.api.database.recoverBackup(); if (result.success) backupStatus.textContent = t('settings.backupRecovered'); }
      catch (error) { backupStatus.textContent = error.message; }
      finally { button.disabled = false; }
    };

    if (initialTab === 'agents') this.loadAgentsColorPanel();

    // Status needs an IPC round-trip (it stats browser profile dirs), so the
    // markup renders a "checking" placeholder and this fills it in.
    this.refreshChromeBridgeStatus();
    const chromeInstallBtn = document.getElementById('chrome-bridge-install');
    if (chromeInstallBtn) {
      chromeInstallBtn.onclick = async () => {
        await this.api.chrome.openStore();
        // The user installs in the browser, so we cannot know when it lands.
        // Re-check on a short delay and skip the cache.
        setTimeout(() => this.refreshChromeBridgeStatus(true), 3000);
      };
    }

    this._ctx.ShortcutsManager.setupShortcutsPanelHandlers();

    // Custom presets management
    const addPresetBtn = document.getElementById('btn-add-preset');
    const presetForm = document.getElementById('custom-preset-form');
    const cancelPresetBtn = document.getElementById('btn-cancel-preset');
    const savePresetBtn = document.getElementById('btn-save-preset');

    if (addPresetBtn) {
      addPresetBtn.onclick = () => {
        presetForm.style.display = 'flex';
        addPresetBtn.style.display = 'none';
        document.getElementById('new-preset-name').focus();
      };
    }

    if (cancelPresetBtn) {
      cancelPresetBtn.onclick = () => {
        presetForm.style.display = 'none';
        addPresetBtn.style.display = '';
      };
    }

    if (savePresetBtn) {
      savePresetBtn.onclick = () => {
        const name = document.getElementById('new-preset-name').value.trim();
        const command = document.getElementById('new-preset-command').value.trim();
        const icon = document.getElementById('new-preset-icon').value;
        if (!name || !command) return;

        const currentPresets = self._ctx.settingsState.get().customPresets || [];
        const updated = [...currentPresets, { name, command, icon }];
        self._ctx.settingsState.set({ ...self._ctx.settingsState.get(), customPresets: updated });
        self._userSave();
        self.renderSettingsTab('general');
      };
    }

    container.querySelectorAll('.custom-preset-delete').forEach(btn => {
      btn.onclick = () => {
        const idx = parseInt(btn.dataset.index);
        const currentPresets = [...(self._ctx.settingsState.get().customPresets || [])];
        currentPresets.splice(idx, 1);
        self._ctx.settingsState.set({ ...self._ctx.settingsState.get(), customPresets: currentPresets });
        self._userSave();
        self.renderSettingsTab('general');
      };
    });

    container.querySelectorAll('.execution-mode-card:not(.terminal-mode-card)').forEach(card => {
      card.onclick = () => {
        container.querySelectorAll('.execution-mode-card:not(.terminal-mode-card)').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        document.getElementById('dangerous-warning').style.display = card.dataset.mode === 'dangerous' ? 'flex' : 'none';
      };
    });

    const mcpGrantsToggle = document.getElementById('mcp-permission-grants-toggle');
    if (mcpGrantsToggle) {
      mcpGrantsToggle.addEventListener('change', () => {
        document.getElementById('mcp-permission-grants-warning').style.display = mcpGrantsToggle.checked ? 'flex' : 'none';
      });
    }

    const alwaysAllowBypassToggle = document.getElementById('always-allow-bypass-toggle');
    if (alwaysAllowBypassToggle) {
      alwaysAllowBypassToggle.addEventListener('change', () => {
        document.getElementById('always-allow-bypass-warning').style.display = alwaysAllowBypassToggle.checked ? 'flex' : 'none';
      });
    }

    container.querySelectorAll('.terminal-mode-card').forEach(card => {
      card.onclick = () => {
        container.querySelectorAll('.terminal-mode-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
      };
    });

    container.querySelectorAll('.color-swatch').forEach(swatch => {
      swatch.onclick = () => {
        container.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('selected'));
        container.querySelector('.color-swatch-custom')?.classList.remove('selected');
        swatch.classList.add('selected');
      };
    });

    const customColorInput = document.getElementById('custom-color-input');
    const customSwatch = container.querySelector('.color-swatch-custom');
    if (customColorInput && customSwatch) {
      // Live preview while picking (no save)
      customColorInput.oninput = (e) => {
        const color = e.target.value;
        customSwatch.style.background = color;
        container.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('selected'));
        customSwatch.classList.add('selected');
        self._ctx.applyAccentColor(color);
      };
      // Save only when picker closes
      customColorInput.onchange = () => saveSettingsHandler();
      customSwatch.onclick = (e) => {
        if (e.target === customColorInput) return;
        customColorInput.click();
      };
    }

    // App themes. Picking one rewrites accentColor and terminalTheme, which
    // this panel's autosave reads back from its own controls, so those
    // controls are moved to match or the next autosave would undo the pick.
    const syncThemeDrivenControls = () => {
      const live = self._ctx.settingsState.get();
      let matched = false;
      container.querySelectorAll('.color-swatch').forEach(sw => {
        const on = sw.dataset.color === live.accentColor;
        sw.classList.toggle('selected', on);
        matched = matched || on;
      });
      const customSwatch = container.querySelector('.color-swatch-custom');
      const customInput = document.getElementById('custom-color-input');
      if (customSwatch) {
        customSwatch.classList.toggle('selected', !matched);
        if (!matched) customSwatch.style.background = live.accentColor;
      }
      if (customInput && !matched && /^#[0-9a-f]{6}$/i.test(live.accentColor || '')) customInput.value = live.accentColor;
      container.querySelectorAll('.theme-card').forEach(c => c.classList.toggle('selected', c.dataset.themeId === (live.terminalTheme || 'claude')));
    };
    const studioRoot = document.getElementById('theme-studio-root');
    if (studioRoot) {
      themeStudio.mount(studioRoot, {
        settingsState: self._ctx.settingsState,
        setSetting: (key, value) => {
          self._ctx.settingsState.setProp(key, value);
          self._userSave();
        },
        showToast: self._ctx.showToast,
        TERMINAL_THEMES: self._ctx.TERMINAL_THEMES,
        onSettingsDomSync: syncThemeDrivenControls,
      });
    }

    container.querySelectorAll('.theme-card').forEach(card => {
      card.onclick = () => {
        container.querySelectorAll('.theme-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        const themeId = card.dataset.themeId;
        self._ctx.TerminalManager.updateAllTerminalsTheme(themeId);
        const btn = document.getElementById('btn-go-themes');
        if (btn) {
          const themeName = self._ctx.TERMINAL_THEMES[themeId]?.name || themeId;
          btn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M12 3c-4.97 0-9 4.03-9 9s4.03 9 9 9c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c2.76 0 5-2.24 5-5 0-4.42-4.03-8-9-8zm-5.5 9c-.83 0-1.5-.67-1.5-1.5S5.67 9 6.5 9 8 9.67 8 10.5 7.33 12 6.5 12zm3-4C8.67 8 8 7.33 8 6.5S8.67 5 9.5 5s1.5.67 1.5 1.5S10.33 8 9.5 8zm5 0c-.83 0-1.5-.67-1.5-1.5S13.67 5 14.5 5s1.5.67 1.5 1.5S15.33 8 14.5 8zm3 4c-.83 0-1.5-.67-1.5-1.5S16.67 9 17.5 9s1.5.67 1.5 1.5-.67 1.5-1.5 1.5z"/></svg> ${themeName}`;
        }
      };
    });

    const btnGoThemes = document.getElementById('btn-go-themes');
    if (btnGoThemes) {
      btnGoThemes.onclick = () => {
        container.querySelectorAll('.settings-tab').forEach(t => t.classList.remove('active'));
        container.querySelectorAll('.settings-panel').forEach(p => p.classList.remove('active'));
        container.querySelector('.settings-tab[data-tab="themes"]')?.classList.add('active');
        container.querySelector('.settings-panel[data-panel="themes"]')?.classList.add('active');
      };
    }

    const btnCheckUpdates = document.getElementById('btn-check-updates');
    if (btnCheckUpdates) {
      btnCheckUpdates.onclick = async () => {
        const originalText = btnCheckUpdates.innerHTML;
        btnCheckUpdates.disabled = true;
        btnCheckUpdates.innerHTML = `<span class="btn-spinner"></span> ${t('settings.checking')}`;
        try {
          const result = await self.api.updates.checkForUpdates();
          if (result?.success && result.version) {
            btnCheckUpdates.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg> v${result.version}`;
          } else {
            btnCheckUpdates.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg> ${t('settings.upToDate')}`;
          }
        } catch (e) {
          btnCheckUpdates.innerHTML = originalText;
        }
        setTimeout(() => {
          btnCheckUpdates.disabled = false;
          btnCheckUpdates.innerHTML = originalText;
        }, 5000);
      };
    }

    async function setupGitHubAuth() {
      const connectBtn = document.getElementById('btn-github-connect');
      const disconnectBtn = document.getElementById('btn-github-disconnect');
      const tokenInput = document.getElementById('github-token-input');
      const helpLink = document.getElementById('github-token-help-link');

      if (connectBtn && tokenInput) {
        connectBtn.onclick = async () => {
          const token = tokenInput.value.trim();
          if (!token) {
            tokenInput.focus();
            tokenInput.classList.add('error');
            setTimeout(() => tokenInput.classList.remove('error'), 1000);
            return;
          }

          connectBtn.disabled = true;
          connectBtn.innerHTML = '<span class="btn-spinner"></span>';

          try {
            const result = await self.api.github.setToken(token);
            if (result.success && result.authenticated) {
              // The views waiting on GitHub (Git tab, Git panel, dashboard) read again.
              require('../components/GitHubConnectModal').notifyGitHubAuthChanged(result);
              self.renderSettingsTab('github');
            } else {
              tokenInput.classList.add('error');
              tokenInput.value = '';
              tokenInput.placeholder = t('settings.githubTokenInvalid');
              setTimeout(() => {
                tokenInput.classList.remove('error');
                tokenInput.placeholder = 'ghp_xxxxxxxxxxxx';
              }, 2000);
              connectBtn.disabled = false;
              connectBtn.innerHTML = t('settings.githubConnect');
            }
          } catch (e) {
            connectBtn.disabled = false;
            connectBtn.innerHTML = t('settings.githubConnect');
          }
        };

        tokenInput.onkeydown = (e) => {
          if (e.key === 'Enter') connectBtn.click();
        };
      }

      if (helpLink) {
        helpLink.onclick = (e) => {
          e.preventDefault();
          self.api.github.openAuthUrl('https://github.com/settings/tokens/new?scopes=repo&description=Claude%20Terminal');
        };
      }

      if (disconnectBtn) {
        disconnectBtn.onclick = async () => {
          await self.api.github.logout();
          require('../components/GitHubConnectModal').notifyGitHubAuthChanged({ authenticated: false });
          self.renderSettingsTab('github');
        };
      }
    }
    setupGitHubAuth();

    // Tickets tab: provider cards fill in once their data arrives, so a slow
    // keychain read never delays opening the settings.
    const ticketsRoot = document.getElementById('tickets-settings-root');
    if (ticketsRoot) {
      mountTicketsSettings(ticketsRoot, { api: self.api }).catch((e) => console.error('[Settings] Tickets tab:', e));
    }

    // Voice: model status, GPU support and the Groq key come from main and the
    // GPU, so the card fills in once they arrive. It saves its own fields.
    const voiceRoot = document.getElementById('voice-settings-root');
    if (voiceRoot) {
      require('../components/voiceSettings')
        .mountVoiceSettings(voiceRoot, { api: self.api })
        .catch((e) => console.error('[Settings] Voice tab:', e));
    }

    // Shell and external terminal: the lists come from main (what is installed
    // here), so the card fills in once they arrive. It saves its own fields.
    const shellRoot = document.getElementById('terminal-shell-settings-root');
    if (shellRoot) {
      require('../components/terminalShellSettings')
        .mountTerminalShellSettings(shellRoot, { api: self.api })
        .catch((e) => console.error('[Settings] Shell settings:', e));
    }

    // GitHub Enterprise settings
    const gheApiUrlInput = document.getElementById('settings-github-api-url');
    const gheHostnameInput = document.getElementById('settings-github-hostname');
    const saveGheSettings = () => {
      const { settingsState } = require('../../state');
      const apiUrl = gheApiUrlInput?.value?.trim() || 'https://api.github.com';
      const hostname = gheHostnameInput?.value?.trim() || 'github.com';
      settingsState.saveSetting('githubApiUrl', apiUrl);
      settingsState.saveSetting('githubHostname', hostname);
      self.api.github.configure({ githubApiUrl: apiUrl, githubHostname: hostname });
    };
    if (gheApiUrlInput) gheApiUrlInput.addEventListener('change', saveGheSettings);
    if (gheHostnameInput) gheHostnameInput.addEventListener('change', saveGheSettings);

    // Library tab handlers
    const btnNewPack = document.getElementById('btn-new-context-pack');
    if (btnNewPack) btnNewPack.onclick = () => self.showContextPackModal();

    const btnNewTemplate = document.getElementById('btn-new-prompt-template');
    if (btnNewTemplate) btnNewTemplate.onclick = () => self.showPromptTemplateModal();

    container.querySelectorAll('.library-edit-pack').forEach(btn => {
      btn.onclick = () => {
        const ContextPromptService = require('../../services/ContextPromptService');
        const pack = ContextPromptService.getContextPack(btn.dataset.id);
        if (pack) self.showContextPackModal(pack);
      };
    });
    container.querySelectorAll('.library-delete-pack').forEach(btn => {
      btn.onclick = async () => {
        const { showConfirm } = require('../components/Modal');
        const confirmed = await showConfirm({ title: t('settings.contextPacks'), message: t('settings.confirmDeleteContextPack'), confirmLabel: t('common.delete') });
        if (!confirmed) return;
        const ContextPromptService = require('../../services/ContextPromptService');
        await ContextPromptService.deleteContextPack(btn.dataset.id);
        self.renderSettingsTab('library');
      };
    });
    container.querySelectorAll('.library-edit-template').forEach(btn => {
      btn.onclick = () => {
        const ContextPromptService = require('../../services/ContextPromptService');
        const tmpl = ContextPromptService.getPromptTemplate(btn.dataset.id);
        if (tmpl) self.showPromptTemplateModal(tmpl);
      };
    });
    container.querySelectorAll('.library-delete-template').forEach(btn => {
      btn.onclick = async () => {
        const { showConfirm } = require('../components/Modal');
        const confirmed = await showConfirm({ title: t('settings.promptTemplates'), message: t('settings.confirmDeletePromptTemplate'), confirmLabel: t('common.delete') });
        if (!confirmed) return;
        const ContextPromptService = require('../../services/ContextPromptService');
        await ContextPromptService.deletePromptTemplate(btn.dataset.id);
        self.renderSettingsTab('library');
      };
    });

    container.querySelectorAll('.settings-dropdown').forEach(dropdown => {
      const trigger = dropdown.querySelector('.settings-dropdown-trigger');
      const menu = dropdown.querySelector('.settings-dropdown-menu');
      trigger.onclick = (e) => {
        e.stopPropagation();
        container.querySelectorAll('.settings-dropdown.open').forEach(d => { if (d !== dropdown) d.classList.remove('open'); });
        const wasOpen = dropdown.classList.contains('open');
        dropdown.classList.toggle('open');
        if (!wasOpen) require('../../utils/dom').placeMenuUnder(menu, trigger);
      };
      menu.querySelectorAll('.settings-dropdown-option').forEach(opt => {
        opt.onclick = (e) => {
          e.stopPropagation();
          const value = opt.dataset.value;
          dropdown.dataset.value = value;
          trigger.querySelector('span').textContent = opt.textContent.trim();
          menu.querySelectorAll('.settings-dropdown-option').forEach(o => o.classList.remove('selected'));
          opt.classList.add('selected');
          dropdown.classList.remove('open');
          setTimeout(() => saveSettingsHandler(), 50);
        };
      });
    });
    // Show/hide custom editor input when editor dropdown changes
    const editorDropdownEl = document.getElementById('editor-dropdown');
    if (editorDropdownEl) {
      const observer = new MutationObserver(() => {
        const customRow = document.getElementById('custom-editor-row');
        if (customRow) {
          customRow.style.display = editorDropdownEl.dataset.value === 'custom' ? 'block' : 'none';
        }
      });
      observer.observe(editorDropdownEl, { attributes: true, attributeFilter: ['data-value'] });
    }

    // Issue 7: centralized cleanup — tear down previous listeners before registering new ones
    this._runCleanups();

    // Wired after the teardown above, not with the rest of the markup: it
    // registers a document-level listener and pushes its own cleanup, both of
    // which _runCleanups() would undo if this ran first.
    this._wireSettingsSearch(container);

    // Same reason: the accounts list follows `accounts-changed`, and that
    // subscription is a cleanup too. Wired before the teardown, it was removed
    // by this very render, so an account connected from Settings only showed
    // up once the panel was rendered again.
    this._wireAccountsSection(container);

    const closeDropdowns = () => container.querySelectorAll('.settings-dropdown.open').forEach(d => d.classList.remove('open'));
    document.addEventListener('click', closeDropdowns);
    const scrollParent = container.closest('.tab-content, .content-area, #settings-tab');
    scrollParent?.addEventListener('scroll', closeDropdowns, { passive: true });
    this._cleanups.push(() => {
      document.removeEventListener('click', closeDropdowns);
      scrollParent?.removeEventListener('scroll', closeDropdowns);
    });

    // Issue 1: subscribe to save flush for toast notification
    const { onSaveFlush } = require('../../state/settings.state');
    const unsubFlush = onSaveFlush(({ success, error }) => {
      if (!success) {
        const { showError } = require('../components/Toast');
        showError(t('settings.saveError'), 4000);
        return;
      }
      // The JSON hit the disk, but toggles with side effects (launch at
      // startup, hooks) may still be in flight or may already have failed.
      // Never claim success until they settle.
      if (!this._userSavePending) return;
      this._userSavePending = false;
      this._deferredSaveSuccess = true;
      this._flushDeferredSaveToast();
    });
    this._cleanups.push(unsubFlush);

    // Issue 6: watch for project changes — invalidate scope radio if project closes
    const { projectsState } = require('../../state/projects.state');
    const unsubProjects = projectsState.subscribe(() => {
      const currentProjectId = projectsState.get().openedProjectId;
      const scopeRadios = container.querySelectorAll('input[name="ctx-scope"], input[name="prompt-scope"]');
      scopeRadios.forEach(radio => {
        if (radio.value === 'project') {
          const label = radio.closest('.form-radio');
          if (!currentProjectId) {
            radio.disabled = true;
            if (label) label.style.opacity = '0.4';
            // Force global if project scope was selected
            if (radio.checked) {
              const globalRadio = radio.closest('.form-radio-group')?.querySelector('input[value="global"]');
              if (globalRadio) globalRadio.checked = true;
            }
          } else {
            radio.disabled = false;
            if (label) label.style.opacity = '';
          }
        }
      });
    });
    this._cleanups.push(unsubProjects);

    const saveSettingsHandler = async () => {
      const selectedMode = container.querySelector('.execution-mode-card:not(.terminal-mode-card).selected');
      const selectedTerminalMode = container.querySelector('.terminal-mode-card.selected');
      const closeActionDropdown = document.getElementById('close-action-dropdown');
      const selectedThemeCard = container.querySelector('.theme-card.selected');
      const languageDropdown = document.getElementById('language-dropdown');
      const newTerminalTheme = selectedThemeCard?.dataset.themeId || 'claude';
      const newLanguage = languageDropdown?.dataset.value || getCurrentLanguage();
      const fontSizeInput = document.getElementById('terminal-font-size-input');
      const newTerminalFontSize = fontSizeInput
        ? Math.min(24, Math.max(10, parseInt(fontSizeInput.value, 10) || 14))
        : (settings.terminalFontSize || 14);
      // Echo the clamped value so the field never shows a size that was not applied.
      if (fontSizeInput && fontSizeInput.value !== String(newTerminalFontSize)) {
        fontSizeInput.value = String(newTerminalFontSize);
      }
      // Read from live state, not the render-time `settings` snapshot: the panel
      // autosaves repeatedly without re-rendering, so 14 -> 16 -> 14 must still
      // apply the second change to open terminals.
      const prevTerminalFontSize = self._ctx.settingsState.get().terminalFontSize;

      const webglToggle = document.getElementById('terminal-webgl-toggle');
      const newTerminalWebgl = webglToggle ? webglToggle.checked : true;

      let accentColor = settings.accentColor;
      const selectedSwatch = container.querySelector('.color-swatch.selected');
      const customSwatchSelected = container.querySelector('.color-swatch-custom.selected');
      if (selectedSwatch) {
        accentColor = selectedSwatch.dataset.color;
      } else if (customSwatchSelected) {
        accentColor = document.getElementById('custom-color-input')?.value || settings.accentColor;
      }

      const compactProjectsToggle = document.getElementById('compact-projects-toggle');
      const newCompactProjects = compactProjectsToggle ? compactProjectsToggle.checked : true;
      const discoveryToggle = document.getElementById('discovery-suggestions-toggle');
      const newDiscoverySuggestions = discoveryToggle ? discoveryToggle.checked : settings.discoverySuggestionsEnabled !== false;
      const restoreSessionsToggle = document.getElementById('restore-sessions-toggle');
      const newRestoreTerminalSessions = restoreSessionsToggle ? restoreSessionsToggle.checked : true;
      const reduceMotionToggle = document.getElementById('reduce-motion-toggle');
      const newReduceMotion = reduceMotionToggle ? reduceMotionToggle.checked : false;
      const aiCommitToggle = document.getElementById('ai-commit-toggle');
      const newAiCommitMessages = aiCommitToggle ? aiCommitToggle.checked : true;
      const tabRenameSlashToggle = document.getElementById('tab-rename-slash-toggle');
      const newTabRenameOnSlashCommand = tabRenameSlashToggle ? tabRenameSlashToggle.checked : false;
      const confirmCloseTabToggle = document.getElementById('confirm-close-tab-toggle');
      const newConfirmCloseTab = confirmCloseTabToggle ? confirmCloseTabToggle.checked : true;
      const aiTabNamingToggle = document.getElementById('ai-tab-naming-toggle');
      const newAiTabNaming = aiTabNamingToggle ? aiTabNamingToggle.checked : true;
      const sessionBriefToggle = document.getElementById('session-brief-toggle');
      const newSessionBriefEnabled = sessionBriefToggle ? sessionBriefToggle.checked : true;
      const followupSuggestionsToggle = document.getElementById('followup-suggestions-toggle');
      const newEnableFollowupSuggestions = followupSuggestionsToggle ? followupSuggestionsToggle.checked : true;
      const openReadImagesToggle = document.getElementById('open-read-images-toggle');
      const newChatOpenReadImages = openReadImagesToggle ? openReadImagesToggle.checked : settings.chatOpenReadImages === true;
      const discordRpcToggle = document.getElementById('discord-rpc-toggle');
      const newDiscordRpcEnabled = discordRpcToggle ? discordRpcToggle.checked : true;
      const discordRpcShowProjectToggle = document.getElementById('discord-rpc-show-project-toggle');
      const newDiscordRpcShowProject = discordRpcShowProjectToggle ? discordRpcShowProjectToggle.checked : true;
      const enhancePromptsToggle = document.getElementById('enhance-prompts-toggle');
      const newEnhancePrompts = enhancePromptsToggle ? enhancePromptsToggle.checked : false;
      const maxTurnsInput = document.getElementById('max-turns-input');
      const parsedMaxTurns = maxTurnsInput ? parseInt(maxTurnsInput.value, 10) : NaN;
      // Blank, zero or junk all mean "no cap", which is the CLI's own default.
      const newMaxTurns = Number.isFinite(parsedMaxTurns) && parsedMaxTurns > 0
        ? parsedMaxTurns
        : null;
      const contextHandoffToggle = document.getElementById('context-handoff-toggle');
      const newContextHandoffEnabled = contextHandoffToggle ? contextHandoffToggle.checked : settings.contextHandoffEnabled === true;
      const idleCompactToggle = document.getElementById('idle-compact-toggle');
      const newIdleCompactEnabled = idleCompactToggle ? idleCompactToggle.checked : settings.idleCompactEnabled !== false;
      const autoResumeToggle = document.getElementById('chat-auto-resume-toggle');
      const newChatAutoResume = autoResumeToggle ? autoResumeToggle.checked : settings.chatAutoResume !== false;
      const awayAutoToggle = document.getElementById('away-auto-toggle');
      const newAwayAuto = awayAutoToggle ? awayAutoToggle.checked : settings.awayAuto === true;
      // Typed in thousands of tokens, stored in tokens.
      const handoffThresholdInput = document.getElementById('context-handoff-threshold-input');
      const parsedHandoffThreshold = handoffThresholdInput ? parseFloat(handoffThresholdInput.value) : NaN;
      const newContextHandoffThreshold = normalizeHandoffThreshold(
        Number.isFinite(parsedHandoffThreshold) ? parsedHandoffThreshold * 1000 : settings.contextHandoffThreshold
      );
      // Minutes; 0 means never. Junk keeps what was stored.
      const hibernateInput = document.getElementById('chat-hibernate-input');
      const parsedHibernate = hibernateInput ? parseFloat(hibernateInput.value) : NaN;
      const newChatHibernateMinutes = Number.isFinite(parsedHibernate) && parsedHibernate >= 0
        ? parsedHibernate
        : (settings.chatHibernateMinutes ?? null);
      // The CLI's default, the full window, or a custom size typed in
      // thousands of tokens (shared/auto-compact.js).
      const autoCompactSelect = document.getElementById('chat-auto-compact-select');
      const autoCompactInput = document.getElementById('chat-auto-compact-input');
      const newChatAutoCompactWindow = autoCompactSelect
        ? autoCompactSettingFor(autoCompactSelect.value, autoCompactInput?.value, settings.chatAutoCompactWindow)
        : normalizeAutoCompactWindow(settings.chatAutoCompactWindow);
      const subagentEffortSelect = document.getElementById('chat-subagent-effort-select');
      const newChatSubagentEffort = subagentEffortSelect
        ? (normalizeSubagentEffort(subagentEffortSelect.value) || '')
        : (settings.chatSubagentEffort || '');
      const blockWritesToggle = document.getElementById('chat-block-writes-toggle');
      const newChatBlockWritesOutsideCwd = blockWritesToggle ? blockWritesToggle.checked : settings.chatBlockWritesOutsideCwd === true;
      const autoClaudeMdToggle = document.getElementById('auto-claude-md-toggle');
      const newAutoClaudeMd = autoClaudeMdToggle ? autoClaudeMdToggle.checked : true;
      const chromeBridgeToggle = document.getElementById('chrome-bridge-toggle');
      const newChromeBridgeEnabled = chromeBridgeToggle ? chromeBridgeToggle.checked : false;
      const hooksToggle = document.getElementById('hooks-enabled-toggle');
      const newHooksEnabled = hooksToggle ? hooksToggle.checked : settings.hooksEnabled;
      const rcEnabledToggle = document.getElementById('claude-remote-enabled-toggle');
      const newRcEnabled = rcEnabledToggle ? rcEnabledToggle.checked : settings.claudeRemoteControlEnabled === true;
      const rcDriveToggle = document.getElementById('claude-remote-drive-toggle');
      const newRcDrive = rcDriveToggle ? rcDriveToggle.checked : settings.claudeRemoteControlDrive !== false;
      const rcTerminalsToggle = document.getElementById('claude-remote-terminals-toggle');
      const newRcTerminals = rcTerminalsToggle ? rcTerminalsToggle.checked : settings.claudeRemoteControlTerminals === true;
      const mcpGrantsToggleEl = document.getElementById('mcp-permission-grants-toggle');
      const newMcpPermissionGrants = mcpGrantsToggleEl ? mcpGrantsToggleEl.checked : settings.mcpPermissionGrantsEnabled === true;
      const alwaysAllowBypassToggleEl = document.getElementById('always-allow-bypass-toggle');
      const newAlwaysAllowBypass = alwaysAllowBypassToggleEl ? alwaysAllowBypassToggleEl.checked : settings.alwaysAllowBypassesSession === true;
      const context1MToggle = document.getElementById('enable-1m-context-toggle');
      const newEnable1MContext = context1MToggle ? context1MToggle.checked : settings.enable1MContext || false;
      const ephemeralChatsToggle = document.getElementById('ephemeral-chats-toggle');
      const newEphemeralChats = ephemeralChatsToggle ? ephemeralChatsToggle.checked : settings.ephemeralChats || false;
      const filesDockedToggle = document.getElementById('files-docked-toggle');
      const newFilesDockedInChat = filesDockedToggle ? filesDockedToggle.checked : settings.filesDockedInChat === true;
      const showDotfilesToggle = document.getElementById('show-dotfiles-toggle');
      const newShowDotfiles = showDotfilesToggle ? showDotfilesToggle.checked : true;
      const ignorePatternsInput = document.getElementById('explorer-ignore-patterns');
      const newIgnorePatterns = ignorePatternsInput
        ? ignorePatternsInput.value.split(',').map(s => s.trim()).filter(Boolean)
        : (settings.explorerIgnorePatterns || []);
      const showTabModeToggleEl = document.getElementById('show-tab-mode-toggle');
      const newShowTabModeToggle = showTabModeToggleEl ? showTabModeToggleEl.checked : true;
      const telemetryEnabledToggle = document.getElementById('telemetry-enabled-toggle');
      // Telemetry is opt-out, so an absent control must not read as a decision:
      // keep whatever the user already has rather than falling back to either end.
      const newTelemetryEnabled = telemetryEnabledToggle
        ? telemetryEnabledToggle.checked
        : settings.telemetryEnabled !== false;
      const orphanReaperToggle = document.getElementById('orphan-reaper-toggle');
      const newOrphanReaperEnabled = orphanReaperToggle ? orphanReaperToggle.checked : true;
      const telemetryCatApp = document.getElementById('telemetry-cat-app');
      const telemetryCatFeatures = document.getElementById('telemetry-cat-features');
      const telemetryCatErrors = document.getElementById('telemetry-cat-errors');
      const newTelemetryCategories = {
        app: telemetryCatApp ? telemetryCatApp.checked : true,
        features: telemetryCatFeatures ? telemetryCatFeatures.checked : true,
        // Error reports stay opt-in: a stack trace is the one payload that can
        // carry something of the user's. Absent control means off, not on.
        errors: telemetryCatErrors ? telemetryCatErrors.checked : false
      };

      const parallelAutoKanbanToggle = document.getElementById('parallel-auto-kanban-toggle');
      const newParallelAutoKanban = parallelAutoKanbanToggle ? parallelAutoKanbanToggle.checked : false;
      const parallelAutoKanbanColumnInput = document.getElementById('parallel-auto-kanban-column');
      const newParallelAutoKanbanColumn = parallelAutoKanbanColumnInput
        ? parallelAutoKanbanColumnInput.value.trim() || 'Done'
        : (settings.parallelAutoKanbanColumn || 'Done');
      const parallelAutoWorkspaceToggle = document.getElementById('parallel-auto-workspace-toggle');
      const newParallelAutoWorkspaceDoc = parallelAutoWorkspaceToggle ? parallelAutoWorkspaceToggle.checked : false;
      const parallelWorkspaceDropdown = document.getElementById('parallel-workspace-dropdown');
      const newParallelWorkspaceId = parallelWorkspaceDropdown?.dataset.value || settings.parallelWorkspaceId || '';

      const personaNameInput = document.getElementById('persona-name-input');
      const personaInstructionsInput = document.getElementById('persona-instructions-input');

      const editorDropdown = document.getElementById('editor-dropdown');
      const customEditorInput = document.getElementById('custom-editor-input');
      const newSettings = {
        editor: editorDropdown?.dataset.value || settings.editor || 'code',
        customEditorCommand: customEditorInput ? customEditorInput.value.trim() : (settings.customEditorCommand || ''),
        executionMode: selectedMode?.dataset.mode || 'safe',
        // Legacy boolean kept in sync so the terminal CLI launch path (which only
        // understands --dangerously-skip-permissions) still works. Only the
        // "dangerous" mode skips all permissions; "auto" relies on SDK classifier checks.
        skipPermissions: selectedMode?.dataset.mode === 'dangerous',
        accentColor,
        closeAction: closeActionDropdown?.dataset.value || 'ask',
        terminalTheme: newTerminalTheme,
        terminalFontSize: newTerminalFontSize,
        terminalWebglRenderer: newTerminalWebgl,
        language: newLanguage,
        compactProjects: newCompactProjects,
        discoverySuggestionsEnabled: newDiscoverySuggestions,
        restoreTerminalSessions: newRestoreTerminalSessions,
        reduceMotion: newReduceMotion,
        aiCommitMessages: newAiCommitMessages,
        defaultTerminalMode: selectedTerminalMode?.dataset.terminalMode || 'terminal',
        hooksEnabled: newHooksEnabled,
        claudeRemoteControlEnabled: newRcEnabled,
        claudeRemoteControlDrive: newRcDrive,
        claudeRemoteControlTerminals: newRcTerminals,
        mcpPermissionGrantsEnabled: newMcpPermissionGrants,
        alwaysAllowBypassesSession: newAlwaysAllowBypass,
        enable1MContext: newEnable1MContext,
        ephemeralChats: newEphemeralChats,
        showDotfiles: newShowDotfiles,
        filesDockedInChat: newFilesDockedInChat,
        explorerIgnorePatterns: newIgnorePatterns,
        showTabModeToggle: newShowTabModeToggle,
        tabRenameOnSlashCommand: newTabRenameOnSlashCommand,
        confirmCloseTab: newConfirmCloseTab,
        aiTabNaming: newAiTabNaming,
        sessionBriefEnabled: newSessionBriefEnabled,
        enableFollowupSuggestions: newEnableFollowupSuggestions,
        chatOpenReadImages: newChatOpenReadImages,
        discordRpcEnabled: newDiscordRpcEnabled,
        discordRpcShowProject: newDiscordRpcShowProject,
        enhancePrompts: newEnhancePrompts,
        chromeBridgeEnabled: newChromeBridgeEnabled,
        autoClaudeMdUpdate: newAutoClaudeMd,
        maxTurns: newMaxTurns,
        contextHandoffEnabled: newContextHandoffEnabled,
        contextHandoffThreshold: newContextHandoffThreshold,
        idleCompactEnabled: newIdleCompactEnabled,
        chatAutoResume: newChatAutoResume,
        awayAuto: newAwayAuto,
        chatAutoCompactWindow: newChatAutoCompactWindow,
        chatHibernateMinutes: newChatHibernateMinutes,
        chatSubagentEffort: newChatSubagentEffort,
        chatBlockWritesOutsideCwd: newChatBlockWritesOutsideCwd,
        telemetryEnabled: newTelemetryEnabled,
        orphanReaperEnabled: newOrphanReaperEnabled,
        telemetryCategories: newTelemetryCategories,
        parallelAutoKanban: newParallelAutoKanban,
        parallelAutoKanbanColumn: newParallelAutoKanbanColumn,
        parallelAutoWorkspaceDoc: newParallelAutoWorkspaceDoc,
        parallelWorkspaceId: newParallelWorkspaceId,
        personaName: personaNameInput ? personaNameInput.value.trim() : (settings.personaName || ''),
        personaInstructions: personaInstructionsInput ? personaInstructionsInput.value : (settings.personaInstructions || '')
      };

      container.querySelectorAll('.dynamic-setting-toggle').forEach(toggle => {
        newSettings[toggle.dataset.settingKey] = toggle.checked;
      });

      self._ctx.settingsState.set(newSettings);

      if (newLanguage !== getCurrentLanguage()) {
        self._ctx.saveSettingsImmediate();
        setLanguage(newLanguage);
        location.reload();
        return;
      }

      self._userSave();

      // Apply Discord Rich Presence change live (no restart needed)
      try {
        window.electron_api?.discordRpc?.applySettings({
          enabled: newDiscordRpcEnabled,
          showProject: newDiscordRpcShowProject,
        });
      } catch (_) { /* discordRpc bridge unavailable */ }

      // Swapping navigation relocates DOM and repaints the project-scoped
      // screens, so it goes back through the renderer rather than being applied
      // here — same path the first-launch card takes.
      const navDropdown = document.getElementById('navigation-mode-dropdown');
      const pickedNav = navDropdown?.dataset.value;
      if (pickedNav && pickedNav !== (settings.navigationMode === 'sidebar' ? 'sidebar' : 'tabs')) {
        document.dispatchEvent(new CustomEvent('navigation-mode-change', { detail: pickedNav }));
      }

      // The docked file column is mounted by the renderer (it borrows the Files
      // screen's tree), so the switch is applied there rather than here.
      if (newFilesDockedInChat !== (settings.filesDockedInChat === true)) {
        document.dispatchEvent(new CustomEvent('files-dock-change', { detail: newFilesDockedInChat }));
      }

      document.body.classList.toggle('compact-projects', newCompactProjects);
      document.body.classList.toggle('reduce-motion', newReduceMotion);
      document.body.classList.toggle('hide-tab-mode-toggle', !newShowTabModeToggle);
      self._ctx.applyAccentColor(newSettings.accentColor);

      if (newTerminalTheme !== settings.terminalTheme) {
        self._ctx.TerminalManager.updateAllTerminalsTheme(newTerminalTheme);
      }

      if (newTerminalFontSize !== prevTerminalFontSize) {
        self._ctx.TerminalManager.updateAllTerminalsFontSize(newTerminalFontSize);
      }

      // Toggles below have side effects outside settings.json (OS login item,
      // ~/.claude/settings.json). Hold back the "settings saved" toast until
      // they settle so a failure is never reported as a success.
      self._sideEffectFailed = false;
      self._sideEffectsPending++;
      try {
        const { showError } = require('../components/Toast');

        // Turning Remote Control off has to drop the conversations already
        // being shared. Leaving them attached would keep streaming transcripts
        // the user has just withdrawn permission for.
        if (settings.claudeRemoteControlEnabled === true && newRcEnabled === false) {
          try {
            await self.api.remoteControl?.disable?.();
          } catch (e) {
            console.error('Error stopping Remote Control mirrors:', e);
          }
        }

        const launchAtStartupToggle = document.getElementById('launch-at-startup-toggle');
        if (launchAtStartupToggle) {
          const requestedLaunchAtStartup = launchAtStartupToggle.checked;
          try {
            await self.api.app.setLaunchAtStartup(requestedLaunchAtStartup);
          } catch (e) {
            console.error('Error setting launch at startup:', e);
            self._sideEffectFailed = true;
            // The OS registration did not happen — put the toggle back so it
            // does not advertise a state the system is not in.
            launchAtStartupToggle.checked = !requestedLaunchAtStartup;
            showError(t('settings.launchAtStartupError'), 5000);
          }
        }

        if (newChromeBridgeEnabled !== settings.chromeBridgeEnabled) {
          try {
            // Turning it on installs the native messaging host so Chrome can
            // reach us; turning it off removes only the manifests we wrote.
            const result = newChromeBridgeEnabled
              ? await self.api.chrome.installHost()
              : await self.api.chrome.removeHost();
            if (result && result.success === false) {
              throw new Error(result.error || t('common.errorOccurred'));
            }
          } catch (e) {
            console.error('Error toggling Claude in Chrome:', e);
            self._sideEffectFailed = true;
            showError(e.message || t('settings.chrome.toggleError'), 5000);
          }
          self.refreshChromeBridgeStatus();
        }

        if (newHooksEnabled !== settings.hooksEnabled) {
          let hooksApplied = false;
          try {
            const result = newHooksEnabled
              ? await self.api.hooks.install()
              : await self.api.hooks.remove();
            if (result && result.success === false) {
              throw new Error(result.error || t('common.errorOccurred'));
            }
            hooksApplied = true;
          } catch (e) {
            console.error('Error toggling hooks:', e);
            self._sideEffectFailed = true;
            // Hooks were never written: revert the toggle and the persisted
            // flag, and leave the event provider alone. Switching it here
            // would point the event bus at a pipeline that does not exist.
            const hooksToggleEl = document.getElementById('hooks-enabled-toggle');
            if (hooksToggleEl) hooksToggleEl.checked = settings.hooksEnabled;
            self._ctx.settingsState.set({ ...self._ctx.settingsState.get(), hooksEnabled: settings.hooksEnabled });
            self._userSave();
            showError(e.message || t('settings.hooks.toggleError'), 5000);
          }

          // Only swap the event provider once the hooks really changed on disk.
          if (hooksApplied) {
            const { switchProvider } = require('../../../renderer/events');
            switchProvider(newHooksEnabled ? 'hooks' : 'scraping');
          }
        }
      } finally {
        self._sideEffectsPending--;
        // Toast is owned by onSaveFlush (issue 1) + this flush — no premature toast here
        self._flushDeferredSaveToast();
      }
    };

    const autoSave = () => saveSettingsHandler();
    container.querySelectorAll('.settings-toggle input, .settings-select').forEach(el => {
      el.addEventListener('change', autoSave);
    });
    container.querySelectorAll('.execution-mode-card, .terminal-mode-card, .theme-card, .color-swatch').forEach(el => {
      el.addEventListener('click', () => setTimeout(autoSave, 50));
    });
    // Persona fields: save on blur (not every keystroke)
    const personaNameEl = document.getElementById('persona-name-input');
    const personaInstructionsEl = document.getElementById('persona-instructions-input');
    if (personaNameEl) personaNameEl.addEventListener('blur', autoSave);
    if (personaInstructionsEl) personaInstructionsEl.addEventListener('blur', autoSave);
    // Number fields commit on change (blur or Enter), not on every keystroke
    for (const id of ['max-turns-input', 'context-handoff-threshold-input', 'chat-hibernate-input', 'chat-auto-compact-input']) {
      document.getElementById(id)?.addEventListener('change', autoSave);
    }
    // The custom size only shows while "Custom size" is picked. Picking it
    // with the field still empty keeps the stored value until a size is
    // typed, which is what the focus is for.
    const autoCompactSelectEl = document.getElementById('chat-auto-compact-select');
    const autoCompactInputEl = document.getElementById('chat-auto-compact-input');
    if (autoCompactSelectEl && autoCompactInputEl) {
      autoCompactSelectEl.addEventListener('change', () => {
        const custom = autoCompactSelectEl.value === 'custom';
        autoCompactInputEl.hidden = !custom;
        if (custom && !autoCompactInputEl.value) autoCompactInputEl.focus();
      });
    }

    // Re-render settings when telemetry master toggle changes (to show/hide sub-toggles)
    const telemetryMasterToggle = document.getElementById('telemetry-enabled-toggle');
    if (telemetryMasterToggle) {
      telemetryMasterToggle.addEventListener('change', () => {
        setTimeout(() => self.renderSettingsTab('general'), 100);
      });
    }

    // Show/hide conditional rows when automation toggles change (no full re-render)
    const parallelKanbanToggle = document.getElementById('parallel-auto-kanban-toggle');
    if (parallelKanbanToggle) {
      parallelKanbanToggle.addEventListener('change', () => {
        const row = document.getElementById('parallel-kanban-col-row');
        if (row) row.style.display = parallelKanbanToggle.checked ? 'flex' : 'none';
      });
    }
    const parallelWorkspaceToggle = document.getElementById('parallel-auto-workspace-toggle');
    if (parallelWorkspaceToggle) {
      parallelWorkspaceToggle.addEventListener('change', () => {
        const row = document.getElementById('parallel-workspace-row');
        if (row) row.style.display = parallelWorkspaceToggle.checked ? 'flex' : 'none';
      });
    }
    // Save on blur for the column text input
    const parallelColumnInput = document.getElementById('parallel-auto-kanban-column');
    if (parallelColumnInput) parallelColumnInput.addEventListener('blur', autoSave);

    // Save + live-apply font size on change
    const fontSizeEl = document.getElementById('terminal-font-size-input');
    if (fontSizeEl) {
      fontSizeEl.addEventListener('change', autoSave);
    }

    // Issue 4: Re-run setup wizard
    const btnRerunSetup = document.getElementById('btn-rerun-setup');
    if (btnRerunSetup) {
      btnRerunSetup.onclick = () => {
        self.api.setupWizard.rerun();
      };
    }

    // Export settings
    const btnExportSettings = document.getElementById('btn-export-settings');
    if (btnExportSettings) {
      btnExportSettings.onclick = async () => {
        const settings = self._ctx.settingsState.get();
        const exportData = {
          _exportVersion: 1,
          _appVersion: await self.api.app.getVersion(),
          _exportedAt: new Date().toISOString(),
          settings
        };
        const content = JSON.stringify(exportData, null, 2);
        const filePath = await self.api.dialog.saveFileDialog({
          defaultPath: `claude-terminal-settings-${new Date().toISOString().slice(0, 10)}.json`,
          filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (filePath) {
          try {
            const { fsp: fspExport } = require('../../utils/fs-async');
            await fspExport.writeFile(filePath, content, 'utf8');
            const { showSuccess } = require('../components/Toast');
            showSuccess(t('settings.exportSuccess'));
          } catch (err) {
            console.error('Export settings error:', err);
            const { showError } = require('../components/Toast');
            showError(t('settings.importError'));
          }
        }
      };
    }

    // Import settings
    const btnImportSettings = document.getElementById('btn-import-settings');
    if (btnImportSettings) {
      btnImportSettings.onclick = async () => {
        const filePath = await self.api.dialog.selectFile({
          filters: [{ name: 'JSON', extensions: ['json'] }]
        });
        if (!filePath) return;
        try {
          const { fsp: fspImport } = require('../../utils/fs-async');
          const raw = await fspImport.readFile(filePath, 'utf8');
          const data = JSON.parse(raw);

          // Accept both wrapped format { settings: {...} } and raw settings object
          const importedSettings = data.settings || data;
          if (typeof importedSettings !== 'object' || Array.isArray(importedSettings)) {
            throw new Error('Invalid settings format');
          }

          // Merge with defaults: only keep known keys
          const { defaultSettings } = require('../../state/settings.state');
          const validKeys = Object.keys(defaultSettings);
          const merged = { ...defaultSettings };
          for (const key of validKeys) {
            if (key in importedSettings) {
              merged[key] = importedSettings[key];
            }
          }

          self._ctx.settingsState.set(merged);
          self._ctx.saveSettingsImmediate();
          self._ctx.applyAccentColor(merged.accentColor);

          const { showSuccess } = require('../components/Toast');
          showSuccess(t('settings.importSuccess'));

          // Re-render to reflect imported settings
          self.renderSettingsTab('general');
        } catch (err) {
          console.error('Import settings error:', err);
          const { showError } = require('../components/Toast');
          showError(t('settings.importError'));
        }
      };
    }
  }

  // ── Claude accounts section ──

  async _wireAccountsSection(container) {
    const listEl = container.querySelector('#claude-accounts-list');
    if (!listEl) return;
    const captureBtn = container.querySelector('#btn-account-capture');

    const renderList = async () => {
      const res = await this.api.accounts.list();
      if (!res.success) {
        listEl.innerHTML = `<div class="settings-desc" style="padding: 12px 16px; color: var(--danger);">${escapeHtml(res.error || 'Failed to load accounts')}</div>`;
        return;
      }
      const { accounts, defaultId, hasCredentials } = res.data;
      if (!accounts.length) {
        listEl.innerHTML = `
          <div class="settings-desc" style="padding: 12px 16px;">
            ${escapeHtml(t('accounts.emptyHint') || 'No saved accounts yet. Click "Connect an account" to sign one in, or "Save current account" to keep the one Claude Code is already using.')}
          </div>`;
        if (captureBtn) captureBtn.disabled = !hasCredentials;
        return;
      }
      const { sanitizeColor } = require('../../utils');
      listEl.innerHTML = accounts.map(a => {
        const color = sanitizeColor(a.color);
        const bound = getProjectsForAccount(a.id);
        // The swatch doubles as an avatar: the account's initial on its colour.
        const initial = escapeHtml((a.name || '?').trim().charAt(0).toUpperCase() || '?');
        const icon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
        return `
        <div class="account-row${a.id === defaultId ? ' active' : ''}" data-id="${a.id}">
          <div class="account-row-head">
            <button type="button" class="account-row-color${color ? '' : ' account-row-color--none'}"
                    data-action="color" data-id="${a.id}" data-color="${color || ''}"
                    ${color ? `style="background:${color}"` : ''}
                    title="${escapeHtml(t('accounts.colorTitle') || 'Account colour')}"
                    aria-label="${escapeHtml(t('accounts.colorTitle') || 'Account colour')}"><span class="account-row-initial">${initial}</span></button>
            <div class="account-row-main">
              <div class="account-row-name">${escapeHtml(a.name)}${a.id === defaultId ? `<span class="account-row-status">${escapeHtml(t('accounts.isDefault') || 'Default')}</span>` : ''}</div>
              <div class="account-row-meta">${escapeHtml((a.fingerprint || '').slice(0, 8))}${bound.length ? ` &middot; ${escapeHtml(t('accounts.boundProjects', { count: bound.length }))}` : ''}</div>
            </div>
            <div class="account-row-buttons">
              ${a.id === defaultId ? '' : `<button class="account-text-btn" data-action="set-default" data-id="${a.id}">${escapeHtml(t('accounts.makeDefault') || 'Make default')}</button>`}
              <button class="account-icon-btn" data-action="reconnect" data-id="${a.id}" title="${escapeHtml(t('accounts.reconnect'))} · ${escapeHtml(t('accounts.reconnectHint'))}" aria-label="${escapeHtml(t('accounts.reconnect'))}">${icon('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>')}</button>
              <button class="account-icon-btn" data-action="rename" data-id="${a.id}" title="${escapeHtml(t('common.rename') || 'Rename')}" aria-label="${escapeHtml(t('common.rename') || 'Rename')}">${icon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>')}</button>
              <button class="account-icon-btn account-icon-btn--danger" data-action="remove" data-id="${a.id}" title="${escapeHtml(t('common.delete') || 'Delete')}" aria-label="${escapeHtml(t('common.delete') || 'Delete')}">${icon('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>')}</button>
            </div>
          </div>
          <div class="account-row-usage" data-usage-for="${a.id}"></div>
        </div>`;
      }).join('');
      // Repaint from whatever was last fetched: a rename or a colour change
      // rebuilds the list, and blanking the bars each time would make the
      // section flicker between two states that are both current.
      this._paintAccountsUsage(listEl);
      this._loadAccountsUsage();
      if (captureBtn) captureBtn.disabled = !hasCredentials;
    };

    listEl.onclick = async (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const { showError } = require('../components/Toast');
      if (action === 'color') {
        // A fixed palette rather than the native picker: these are tags to tell
        // accounts apart, and every preset is known to read on the dark theme.
        const { showAccountColorPicker } = require('../components/AccountMenu');
        const rect = btn.getBoundingClientRect();
        // From the attribute, not style.background: the browser normalises the
        // latter to rgb(), which would never match a hex preset.
        const current = btn.dataset.color || null;
        showAccountColorPicker({
          x: rect.left,
          y: rect.bottom + 4,
          current,
          onPick: async (hex) => {
            // Paint the swatch straight away. The row is rebuilt when the
            // accounts-changed broadcast lands, but that is a main-process
            // round-trip: without this the colour you just picked appears to
            // do nothing.
            btn.dataset.color = hex || '';
            btn.style.background = hex || '';
            btn.classList.toggle('account-row-color--none', !hex);
            try {
              const r = await this.api.accounts.setColor(id, hex);
              if (!r?.success) showError(r?.error || t('accounts.colorError'), 5000);
            } catch (err) {
              showError(err?.message || t('accounts.colorError'), 5000);
            }
          }
        });
      } else if (action === 'set-default') {
        btn.disabled = true;
        try {
          const r = await this.api.accounts.setDefault(id);
          if (!r?.success) {
            showError(r?.error || t('accounts.switchError'), 5000);
            return;
          }
          await renderList();
        } catch (err) {
          showError(err?.message || t('accounts.switchError'), 5000);
        } finally {
          // renderList() rebuilds the row, but an IPC rejection leaves this
          // very button in the DOM — always give it back.
          btn.disabled = false;
        }
      } else if (action === 'reconnect') {
        const { showAccountLoginModal } = require('../components/AccountLoginModal');
        const name = btn.closest('.account-row')?.querySelector('.account-row-name')?.textContent || '';
        const account = await showAccountLoginModal({ reconnect: { id, name } });
        // The list follows through accounts-changed; the figures do not, and
        // the ones on screen are the "unavailable" of the dead login.
        if (account) await this._loadAccountsUsage({ force: true });
      } else if (action === 'rename') {
        const { showPrompt } = require('../components/Modal');
        const newName = await showPrompt({
          title: t('common.rename') || 'Rename',
          defaultValue: btn.closest('.account-row')?.querySelector('.account-row-name')?.textContent || ''
        });
        if (!newName) return;
        try {
          const r = await this.api.accounts.rename(id, newName);
          if (!r?.success) {
            showError(r?.error || t('accounts.renameError'), 5000);
            return;
          }
          await renderList();
        } catch (err) {
          showError(err?.message || t('accounts.renameError'), 5000);
        }
      } else if (action === 'remove') {
        // Refuse while projects still run as this account: silently dropping
        // them onto another one is the last thing you want with billing
        // attached. The user unbinds them first, from the tab menu.
        const bound = getProjectsForAccount(id);
        if (bound.length) {
          showError(t('accounts.removeBlocked', {
            count: bound.length,
            projects: bound.map(p => p.name).join(', ')
          }), 8000);
          return;
        }
        // Same for automations pinned to it, asked of main because the
        // workflow list is only loaded here once the Workflows tab opened.
        // accounts-remove refuses again, so a failed check only costs the
        // early answer, never the account.
        const showAutomationsBlock = (names) => showError(t('accounts.removeBlockedAutomations', {
          count: names.length,
          automations: names.join(', ')
        }), 8000);
        const users = await this.api.accounts.automationsUsing?.(id).catch(() => null);
        if (users?.success && users.data?.length) {
          showAutomationsBlock(users.data);
          return;
        }
        const { showConfirm } = require('../components/Modal');
        const ok = await showConfirm({
          title: t('common.delete') || 'Delete',
          message: t('accounts.removeConfirm') || 'Remove this saved account? The credentials will be deleted from local storage.'
        });
        if (!ok) return;
        try {
          const r = await this.api.accounts.remove(id);
          if (r?.code === 'ACCOUNT_USED_BY_AUTOMATIONS') {
            // An automation was pinned to it while the dialog was open.
            showAutomationsBlock(r.automations);
            return;
          }
          if (!r?.success) {
            showError(r?.error || t('accounts.removeError'), 5000);
            return;
          }
          await renderList();
        } catch (err) {
          showError(err?.message || t('accounts.removeError'), 5000);
        }
      }
    };

    if (captureBtn) {
      captureBtn.onclick = async () => {
        const { showPrompt } = require('../components/Modal');
        const name = await showPrompt({
          title: t('accounts.captureTitle') || 'Save current account',
          message: t('accounts.captureMessage') || 'Give this account a name. The credentials currently active in ~/.claude/.credentials.json will be saved under this name.',
          placeholder: 'e.g. Personal, Work…'
        });
        if (!name) return;
        const { showError } = require('../components/Toast');
        try {
          const r = await this.api.accounts.capture(name);
          if (!r?.success) {
            const { accountErrorMessage } = require('../components/AccountLoginModal');
            showError(accountErrorMessage(r, t('accounts.captureError')), 5000);
            return;
          }
          await renderList();
        } catch (err) {
          showError(err?.message || t('accounts.captureError'), 5000);
        }
      };
    }

    const loginBtn = container.querySelector('#btn-account-login');
    if (loginBtn) {
      loginBtn.onclick = async () => {
        const { showAccountLoginModal } = require('../components/AccountLoginModal');
        // The list follows through accounts-changed.
        await showAccountLoginModal();
      };
    }

    const refreshBtn = container.querySelector('#btn-accounts-usage-refresh');
    if (refreshBtn) {
      refreshBtn.onclick = async () => {
        refreshBtn.disabled = true;
        try {
          await this._loadAccountsUsage({ force: true });
        } finally {
          refreshBtn.disabled = false;
        }
      };
    }

    // Live refresh when accounts change elsewhere (e.g. via switch modal)
    const unsub = this.api.accounts.onChanged(() => renderList());
    this._cleanups.push(unsub);

    await renderList();
  }

  /**
   * Fetch the usage figures of every stored account.
   *
   * Reading an account's credential store costs a Keychain read on macOS, so
   * the sweep is skipped while the Claude tab is off screen — the figures are
   * fetched when the tab that shows them is opened, not when Settings is.
   *
   * @param {{force?: boolean}} [opts] - force also bypasses the main-process
   *   cache, for the explicit refresh button
   */
  async _loadAccountsUsage({ force = false } = {}) {
    const listEl = document.getElementById('claude-accounts-list');
    if (!listEl?.isConnected) return;
    if (!force && !listEl.closest('.settings-panel')?.classList.contains('active')) return;
    // The explicit gesture is never swallowed: a background sweep already in
    // flight would otherwise make the button re-enable itself having done
    // nothing at all.
    if (this._accountsUsageInFlight && !force) return;

    if (force) {
      // Say that every row is being re-read, rather than leaving the previous
      // figures up for the seconds the sweep takes and looking inert.
      this._accountsUsage = {};
      this._paintAccountsUsage(listEl);
    }

    this._accountsUsageInFlight = true;
    try {
      const res = await this.api.accounts.usage(force ? 0 : undefined, force);
      if (res?.success) this._accountsUsage = res.data || {};
    } catch (err) {
      console.warn('[SettingsPanel] account usage failed:', err?.message);
    } finally {
      this._accountsUsageInFlight = false;
    }
    this._paintAccountsUsage();
  }

  /**
   * Paint the cached figures into the account rows.
   *
   * Kept apart from the fetch so a list rebuild — a rename, a colour change —
   * can repaint what is already known without waiting on the API.
   *
   * @param {Element} [listEl]
   */
  _paintAccountsUsage(listEl = document.getElementById('claude-accounts-list')) {
    if (!listEl) return;
    for (const slot of listEl.querySelectorAll('.account-row-usage[data-usage-for]')) {
      const usage = this._accountsUsage?.[slot.dataset.usageFor];
      slot.innerHTML = buildAccountUsageHtml(usage);
      // A signed-out account's way back is its Reconnect button, so that is
      // the one that stands out on its row.
      const row = slot.closest('.account-row');
      const signedOut = !!usage?.signedOut;
      row?.classList.toggle('signed-out', signedOut);
      const btn = row?.querySelector('[data-action="reconnect"]');
      btn?.classList.toggle('btn-primary', signedOut);
      btn?.classList.toggle('btn-secondary', !signedOut);
    }
  }

  // ── BasePanel lifecycle ──

  destroy() {
    this._runCleanups();
    super.destroy();
  }
}

// ── Legacy bridge ──

function init(context) {
  const el = document.getElementById('tab-settings');
  _instance = new SettingsPanel(el, {
    api: context.api,
    ctx: context
  });
}

function switchToSettingsTab(initialSubTab = 'general') {
  return _instance?.switchToSettingsTab(initialSubTab);
}

function renderSettingsTab(initialTab = 'general') {
  return _instance?.renderSettingsTab(initialTab);
}

/** Palette deep link — see SettingsPanel#focusSetting. */
function focusSetting(target) {
  return _instance?.focusSetting(target);
}

function cleanup() {
  _instance?._runCleanups();
}

module.exports = {
  SettingsPanel,
  init,
  switchToSettingsTab,
  renderSettingsTab,
  focusSetting,
  cleanup,
  // Pure search helpers, exported for the tests that cover the matching rules
  // (accent folding in particular) without standing up the whole panel.
  applySettingsFilter,
  settingMatches,
  readSettingRow,
  highlightSettingText,
};
