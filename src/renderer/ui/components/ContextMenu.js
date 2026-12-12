/**
 * Context Menu Component
 * Right-click context menu functionality
 */

const { BaseComponent } = require('../../core/BaseComponent');
const { escapeHtml } = require('../../utils/dom');
const { t } = require('../../i18n');

/** A submenu with more entries than this gets a filter field. */
const FILTER_MIN = 8;
/** How long the pointer rests on a row before its submenu opens, or another closes. */
const HOVER_MS = 120;

/**
 * Items, at any level:
 *   { label, detail?, icon?, shortcut?, count?, danger?, disabled?, title?, onClick(target) }
 *     `detail` is a second, muted line under the label.
 *   { label, icon?, submenu: Item[] | () => Item[], filterPlaceholder? }   a row opening a menu
 *   { separator: true }
 *   { header: 'text' }                                                    a section's title
 *   { swatches: [{ id, color, title, selected }], label, onPick(id) }
 * A submenu opens beside its row, on hover, on a click or with ArrowRight,
 * and flips to the other side at the edge of the window. Past FILTER_MIN
 * entries it starts with a field that filters them as one types. Escape and
 * ArrowLeft close the deepest menu first.
 */
class ContextMenu extends BaseComponent {
  constructor() {
    super(null);
    /** The open menus, the root first. */
    this._menus = [];
    this._hoverTimer = null;
    this._handleClickOutside = this._handleClickOutside.bind(this);
    this._handleKeydown = this._handleKeydown.bind(this);
  }

  /** The root menu, for callers that only knew one. */
  get _currentMenu() {
    return this._menus[0]?.el || null;
  }

  showContextMenu({ x, y, items, target }) {
    this.hideContextMenu();
    const el = this._renderMenu(items, target, 0);
    document.body.appendChild(el);
    this._place(el, x, y);
    this._menus = [{ el, items, target }];
    requestAnimationFrame(() => el.classList.add('show'));

    document.addEventListener('click', this._handleClickOutside);
    document.addEventListener('contextmenu', this._handleClickOutside);
    document.addEventListener('keydown', this._handleKeydown);
  }

  /** One menu's element, listeners included. */
  _renderMenu(items, target, level) {
    const menu = document.createElement('div');
    menu.className = level ? 'context-menu context-submenu' : 'context-menu';
    menu.setAttribute('role', 'menu');
    menu.dataset.level = String(level);

    const entries = items.filter(item => !item.separator && !item.header && !item.swatches);
    const filtered = level > 0 && entries.length > FILTER_MIN;
    const html = items.map((item, index) => {
      if (item.separator) return '<div class="context-menu-separator"></div>';
      if (item.header) return `<div class="context-menu-header" role="presentation">${escapeHtml(item.header)}</div>`;
      // A row of colours to pick from (a topic's, in the tab group menu).
      // `color` is a topic palette key, drawn through [data-topic-color].
      if (item.swatches) {
        return `<div class="context-menu-swatches" role="group"${item.label ? ` aria-label="${escapeHtml(item.label)}"` : ''}>${item.swatches.map(s => `
          <button type="button" class="context-menu-swatch${s.selected ? ' selected' : ''}" data-index="${index}" data-swatch="${escapeHtml(s.id)}" data-topic-color="${escapeHtml(s.color || s.id)}" title="${escapeHtml(s.title || s.id)}" aria-label="${escapeHtml(s.title || s.id)}" aria-pressed="${s.selected ? 'true' : 'false'}"></button>`).join('')}
        </div>`;
      }
      const sub = !!item.submenu;
      const classes = ['context-menu-item', item.disabled ? 'disabled' : '', item.danger ? 'danger' : '', sub ? 'has-submenu' : ''].filter(Boolean).join(' ');
      return `
        <button type="button" class="${classes}" data-index="${index}" role="menuitem"${item.disabled ? ' disabled' : ''}${sub ? ' aria-haspopup="menu" aria-expanded="false"' : ''}${item.title ? ` title="${escapeHtml(item.title)}"` : ''}>
          ${item.icon ? `<span class="context-menu-icon">${item.icon}</span>` : ''}
          ${item.detail
    ? `<span class="context-menu-text"><span class="context-menu-label">${escapeHtml(item.label)}</span><span class="context-menu-detail">${escapeHtml(item.detail)}</span></span>`
    : `<span class="context-menu-label">${escapeHtml(item.label)}</span>`}
          ${item.count != null ? `<span class="context-menu-count">${escapeHtml(String(item.count))}</span>` : ''}
          ${item.shortcut ? `<span class="context-menu-shortcut">${escapeHtml(item.shortcut)}</span>` : ''}
          ${sub ? '<span class="context-menu-chevron" aria-hidden="true">›</span>' : ''}
        </button>
      `;
    }).join('');
    const filter = filtered
      ? `<input type="text" class="context-menu-filter" placeholder="${escapeHtml(items.filterPlaceholder || t('common.search'))}" aria-label="${escapeHtml(items.filterPlaceholder || t('common.search'))}">`
      : '';
    menu.innerHTML = `${filter}${html}${filtered ? `<div class="context-menu-empty" hidden>${escapeHtml(t('common.nothingMatches'))}</div>` : ''}`;

    menu.querySelectorAll('.context-menu-swatch').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        items[parseInt(btn.dataset.index, 10)]?.onPick?.(btn.dataset.swatch, target);
        this.hideContextMenu();
      };
    });

    menu.querySelectorAll('.context-menu-item').forEach(btn => {
      const item = items[parseInt(btn.dataset.index, 10)];
      btn.onclick = (e) => {
        e.stopPropagation();
        if (!item || item.disabled) return;
        if (item.submenu) {
          this._openSubmenu(level, btn, item, target, { focus: e.detail === 0 });
          return;
        }
        item.onClick?.(target);
        this.hideContextMenu();
      };
      // Resting on a row opens its submenu, or closes the one open beside it.
      btn.onmouseenter = () => {
        clearTimeout(this._hoverTimer);
        this._hoverTimer = setTimeout(() => {
          if (item?.submenu && !item.disabled) this._openSubmenu(level, btn, item, target);
          else this._closeFrom(level + 1);
        }, HOVER_MS);
      };
    });
    // Reaching the open submenu keeps it open.
    menu.onmouseenter = () => {
      if (level > 0) clearTimeout(this._hoverTimer);
    };

    const input = menu.querySelector('.context-menu-filter');
    if (input) {
      input.oninput = () => this._applyFilter(menu, input.value);
      input.onclick = (e) => e.stopPropagation();
    }
    return menu;
  }

  /**
   * A menu's size before it is shown. `.context-menu` is display: none until
   * `.show`, and a hidden box measures 0 wide, which never flips at the edge.
   */
  _measure(menu) {
    menu.style.display = 'block';
    menu.style.visibility = 'hidden';
    const rect = menu.getBoundingClientRect();
    menu.style.display = '';
    menu.style.visibility = '';
    return rect;
  }

  /** Put a menu at (x, y), pulled back inside the window. */
  _place(menu, x, y) {
    const rect = this._measure(menu);
    if (x + rect.width > window.innerWidth) x = Math.max(4, x - rect.width);
    if (y + rect.height > window.innerHeight) y = Math.max(4, window.innerHeight - rect.height - 4);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }

  /** Open a row's submenu beside it, closing whatever was open at that depth. */
  _openSubmenu(level, row, item, target, { focus = false } = {}) {
    const open = this._menus[level + 1];
    if (open && open.row === row) {
      if (focus) this._focusFirst(open.el);
      return;
    }
    this._closeFrom(level + 1);
    const items = typeof item.submenu === 'function' ? item.submenu() : item.submenu;
    if (!Array.isArray(items) || !items.length) return;
    if (item.filterPlaceholder) items.filterPlaceholder = item.filterPlaceholder;
    const el = this._renderMenu(items, target, level + 1);
    document.body.appendChild(el);
    const r = row.getBoundingClientRect();
    const parent = this._measure(this._menus[level].el);
    const size = this._measure(el);
    // Beside the parent menu, on the side that has room.
    let x = parent.right - 2;
    if (x + size.width > window.innerWidth) x = Math.max(4, parent.left - size.width + 2);
    let y = r.top - 6;
    if (y + size.height > window.innerHeight) y = Math.max(4, window.innerHeight - size.height - 4);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    row.classList.add('open');
    row.setAttribute('aria-expanded', 'true');
    this._menus.push({ el, items, target, row });
    el.classList.add('show');
    if (focus || el.querySelector('.context-menu-filter')) this._focusFirst(el);
  }

  /** Close every menu from this depth down. */
  _closeFrom(level) {
    while (this._menus.length > Math.max(level, 1)) {
      const { el, row } = this._menus.pop();
      row?.classList.remove('open');
      row?.setAttribute('aria-expanded', 'false');
      el.remove();
    }
  }

  _focusFirst(menu) {
    const target = menu.querySelector('.context-menu-filter') || this._rows(menu)[0];
    target?.focus();
  }

  /** The rows one can reach in a menu: enabled, not filtered out. */
  _rows(menu) {
    return Array.from(menu.querySelectorAll('.context-menu-item')).filter(b => !b.disabled && !b.hidden);
  }

  /** Show the rows whose label holds the query, and the headers that still head one. */
  _applyFilter(menu, query) {
    const q = query.trim().toLowerCase();
    let shown = 0;
    let header = null;
    let headerHasRow = false;
    const closeSection = () => { if (header) header.hidden = !headerHasRow; };
    for (const el of Array.from(menu.children)) {
      if (el.classList.contains('context-menu-header')) {
        closeSection();
        header = el;
        headerHasRow = false;
      } else if (el.classList.contains('context-menu-item')) {
        const match = !q || el.querySelector('.context-menu-label').textContent.toLowerCase().includes(q);
        el.hidden = !match;
        if (match) { shown++; headerHasRow = true; }
      } else if (el.classList.contains('context-menu-separator')) {
        el.hidden = !!q;
      }
    }
    closeSection();
    const empty = menu.querySelector('.context-menu-empty');
    if (empty) empty.hidden = shown > 0;
  }

  hideContextMenu() {
    clearTimeout(this._hoverTimer);
    if (!this._menus.length) return;
    const menus = this._menus;
    this._menus = [];
    for (const { el } of menus) {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 150);
    }
    document.removeEventListener('click', this._handleClickOutside);
    document.removeEventListener('contextmenu', this._handleClickOutside);
    document.removeEventListener('keydown', this._handleKeydown);
  }

  _handleClickOutside(e) {
    if (this._menus.length && !this._menus.some(m => m.el.contains(e.target))) {
      this.hideContextMenu();
    }
  }

  /** Escape and ArrowLeft close the deepest menu; arrows move; ArrowRight and Enter open. */
  _handleKeydown(e) {
    if (!this._menus.length) return;
    const deepest = this._menus[this._menus.length - 1];
    const inFilter = e.target?.classList?.contains('context-menu-filter');
    const menuOf = (el) => this._menus.find(m => m.el.contains(el)) || deepest;
    const current = menuOf(document.activeElement);
    const rows = this._rows(current.el);
    const at = rows.indexOf(document.activeElement);

    if (e.key === 'Escape' || (e.key === 'ArrowLeft' && !inFilter)) {
      if (this._menus.length > 1) {
        e.preventDefault();
        const level = this._menus.indexOf(current) > 0 ? this._menus.indexOf(current) : this._menus.length - 1;
        const row = this._menus[level].row;
        this._closeFrom(level);
        row?.focus();
      } else if (e.key === 'Escape') {
        this.hideContextMenu();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!rows.length) return;
      const next = e.key === 'ArrowDown' ? (at + 1) % rows.length : (at <= 0 ? rows.length - 1 : at - 1);
      rows[inFilter && e.key === 'ArrowDown' ? 0 : next].focus();
      return;
    }
    if (e.key === 'ArrowRight' && at >= 0 && rows[at].classList.contains('has-submenu')) {
      e.preventDefault();
      const level = this._menus.indexOf(current);
      this._openSubmenu(level, rows[at], current.items[parseInt(rows[at].dataset.index, 10)], current.target, { focus: true });
      return;
    }
    if (e.key === 'Enter' && inFilter) {
      e.preventDefault();
      rows[0]?.click();
    }
  }

  setupContextMenu(element, getItems, getTarget) {
    element.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();

      const target = getTarget ? getTarget(e) : null;
      const items = getItems(target, e);

      if (items && items.length > 0) {
        this.showContextMenu({
          x: e.clientX,
          y: e.clientY,
          items,
          target
        });
      }
    });
  }

  destroy() {
    this.hideContextMenu();
    super.destroy();
  }
}

const MenuItems = {
  separator: () => ({ separator: true }),

  rename: (onClick) => ({
    label: t('common.rename'),
    icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>',
    onClick
  }),

  delete: (onClick) => ({
    label: t('common.delete'),
    icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
    danger: true,
    onClick
  }),

  openFolder: (onClick) => ({
    label: t('projects.openFolder'),
    icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 19H5V5h7l2 2h5v12zm0-12h-5l-2-2H5c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V9c0-1.1-.9-2-2-2z"/></svg>',
    onClick
  }),

  newFolder: (onClick) => ({
    label: t('projects.newFolder'),
    icon: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z"/></svg>',
    onClick
  })
};

// ── Singleton + legacy bridge ──
let _instance = null;
function _getInstance() {
  if (!_instance) _instance = new ContextMenu();
  return _instance;
}

module.exports = {
  ContextMenu,
  showContextMenu: (opts) => _getInstance().showContextMenu(opts),
  hideContextMenu: () => _getInstance().hideContextMenu(),
  setupContextMenu: (el, getItems, getTarget) => _getInstance().setupContextMenu(el, getItems, getTarget),
  MenuItems
};
