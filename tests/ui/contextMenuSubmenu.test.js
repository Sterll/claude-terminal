/**
 * Submenus in the context menu (ui/components/ContextMenu.js).
 *
 * The tab menu used to list every other topic inline, capped at six because
 * ContextMenu had no submenus: with many topics the menu stopped being one.
 * A row can now open a menu beside it, on hover, on a click or with
 * ArrowRight; a long one starts with a filter field; Escape and ArrowLeft
 * close the deepest menu first, and a click outside every menu closes them
 * all.
 */

const { ContextMenu } = require('../../src/renderer/ui/components/ContextMenu');

const key = (k, target = document.activeElement || document.body) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
const menus = () => Array.from(document.querySelectorAll('.context-menu'));
const labels = (menu) => Array.from(menu.querySelectorAll('.context-menu-item')).filter(b => !b.hidden).map(b => b.querySelector('.context-menu-label').textContent);
const row = (menu, label) => Array.from(menu.querySelectorAll('.context-menu-item')).find(b => b.querySelector('.context-menu-label').textContent === label);

describe('ContextMenu submenus', () => {
  let cm;
  let picked;
  const topics = (n) => Array.from({ length: n }, (_, i) => ({ label: `Topic ${i}`, count: i, onClick: () => picked.push(`Topic ${i}`) }));

  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = '';
    picked = [];
    cm = new ContextMenu();
  });

  afterEach(() => {
    cm.hideContextMenu();
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  const open = (submenu) => cm.showContextMenu({
    x: 10, y: 10, target: 't',
    items: [
      { label: 'Rename', onClick: () => picked.push('rename') },
      { label: 'Move to topic', submenu, filterPlaceholder: 'Find a topic…' },
      { separator: true },
      { label: 'Close', onClick: () => picked.push('close') },
    ],
  });

  test('a row with a submenu says so, and opens it beside the menu on a click', () => {
    open(topics(3));
    const [root] = menus();
    const moveRow = row(root, 'Move to topic');
    expect(moveRow.classList.contains('has-submenu')).toBe(true);
    expect(moveRow.getAttribute('aria-haspopup')).toBe('menu');
    expect(moveRow.querySelector('.context-menu-chevron')).not.toBeNull();
    moveRow.click();
    expect(menus()).toHaveLength(2);
    expect(moveRow.getAttribute('aria-expanded')).toBe('true');
    expect(labels(menus()[1])).toEqual(['Topic 0', 'Topic 1', 'Topic 2']);
    expect(menus()[1].querySelector('.context-menu-count').textContent).toBe('0');
    // Short: no filter.
    expect(menus()[1].querySelector('.context-menu-filter')).toBeNull();
  });

  test('picking a row in the submenu runs it and closes every menu', () => {
    open(topics(3));
    row(menus()[0], 'Move to topic').click();
    row(menus()[1], 'Topic 2').click();
    expect(picked).toEqual(['Topic 2']);
    expect(menus().every(m => !m.classList.contains('show'))).toBe(true);
  });

  test('hovering opens it, hovering another row closes it', () => {
    open(topics(3));
    row(menus()[0], 'Move to topic').dispatchEvent(new MouseEvent('mouseenter'));
    jest.advanceTimersByTime(200);
    expect(menus()).toHaveLength(2);
    row(menus()[0], 'Rename').dispatchEvent(new MouseEvent('mouseenter'));
    jest.advanceTimersByTime(200);
    expect(menus()).toHaveLength(1);
  });

  test('a long submenu starts with a filter that narrows it as one types', () => {
    open([{ header: 'This project' }, ...topics(6), { header: 'Other projects' }, ...topics(12).slice(6)]);
    row(menus()[0], 'Move to topic').click();
    const sub = menus()[1];
    const input = sub.querySelector('.context-menu-filter');
    expect(input.placeholder).toBe('Find a topic…');
    expect(document.activeElement).toBe(input);
    input.value = 'topic 1';
    input.dispatchEvent(new Event('input'));
    expect(labels(sub)).toEqual(['Topic 1', 'Topic 10', 'Topic 11']);
    const headers = Array.from(sub.querySelectorAll('.context-menu-header')).map(h => [h.textContent, h.hidden]);
    expect(headers).toEqual([['This project', false], ['Other projects', false]]);
    input.value = 'topic 10';
    input.dispatchEvent(new Event('input'));
    expect(Array.from(sub.querySelectorAll('.context-menu-header')).map(h => h.hidden)).toEqual([true, false]);
    // Enter picks the first one left.
    key('Enter', input);
    expect(picked).toEqual(['Topic 10']);
  });

  test('nothing left says so', () => {
    open(topics(10));
    row(menus()[0], 'Move to topic').click();
    const sub = menus()[1];
    const input = sub.querySelector('.context-menu-filter');
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
    expect(labels(sub)).toEqual([]);
    expect(sub.querySelector('.context-menu-empty').hidden).toBe(false);
  });

  test('the keyboard: arrows move, ArrowRight opens, ArrowLeft and Escape close the deepest first', () => {
    open(topics(3));
    const [root] = menus();
    row(root, 'Rename').focus();
    key('ArrowDown');
    expect(document.activeElement).toBe(row(root, 'Move to topic'));
    key('ArrowRight');
    expect(menus()).toHaveLength(2);
    expect(document.activeElement).toBe(row(menus()[1], 'Topic 0'));
    key('ArrowDown');
    expect(document.activeElement).toBe(row(menus()[1], 'Topic 1'));
    key('ArrowLeft');
    expect(menus()).toHaveLength(1);
    expect(document.activeElement).toBe(row(root, 'Move to topic'));
    key('ArrowRight');
    key('Escape');
    expect(menus()).toHaveLength(1);
    expect(root.classList.contains('show') || root.isConnected).toBe(true);
    key('Escape');
    jest.advanceTimersByTime(200);
    expect(menus()).toHaveLength(0);
  });

  test('a click inside the submenu does not close the menus; one outside closes them all', () => {
    open(topics(10));
    row(menus()[0], 'Move to topic').click();
    menus()[1].querySelector('.context-menu-filter').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(menus()).toHaveLength(2);
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    jest.advanceTimersByTime(200);
    expect(menus()).toHaveLength(0);
  });

  test('at the right edge the menu and its submenu open leftwards, measured while still hidden', () => {
    // jsdom has no layout: a menu measures 200 wide once displayed, 0 while display: none.
    const real = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (!this.classList.contains('context-menu')) return { left: 0, right: 0, top: 20, bottom: 40, width: 0, height: 20 };
      const shown = this.style.display === 'block' || this.classList.contains('show');
      const left = parseFloat(this.style.left) || 0;
      return { left, right: left + (shown ? 200 : 0), top: 10, bottom: 210, width: shown ? 200 : 0, height: shown ? 200 : 0 };
    };
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
      cm.showContextMenu({ x: 950, y: 10, items: [{ label: 'Move to topic', submenu: topics(3) }] });
      const [root] = menus();
      expect(parseFloat(root.style.left)).toBe(750);
      row(root, 'Move to topic').click();
      expect(parseFloat(menus()[1].style.left)).toBe(552); // left of the root menu, not past the window
    } finally {
      Element.prototype.getBoundingClientRect = real;
    }
  });

  test('labels are text, never markup', () => {
    open([{ label: '<img src=x onerror=alert(1)>', onClick() {} }]);
    row(menus()[0], 'Move to topic').click();
    expect(menus()[1].querySelector('img')).toBeNull();
  });
});
