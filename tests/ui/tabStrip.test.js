/**
 * The sessions bar as a strip that scrolls (terminal/tabStrip.js): the active
 * tab kept in view, and kept in place while its row sorts.
 *
 * jsdom has no layout, so the geometry is given: each tab's box follows the
 * bar's scrollLeft, as it would on screen.
 */

const { createTabStrip, revealScroll } = require('../../src/renderer/ui/components/terminal/tabStrip');

describe('revealScroll', () => {
  const view = { viewLeft: 100, viewRight: 500 };

  test('a tab in view: the bar does not move', () => {
    expect(revealScroll({ scrollLeft: 40, ...view, left: 120, right: 200 })).toBe(40);
  });

  test('past the right edge: just enough to bring its right edge back', () => {
    expect(revealScroll({ scrollLeft: 0, ...view, left: 520, right: 600 })).toBe(100);
  });

  test('past the left edge: just enough to bring it back, never below zero', () => {
    expect(revealScroll({ scrollLeft: 300, ...view, left: 60, right: 140 })).toBe(260);
    expect(revealScroll({ scrollLeft: 10, ...view, left: -200, right: -120 })).toBe(0);
  });

  test('wider than the view: aligned on its left', () => {
    expect(revealScroll({ scrollLeft: 0, ...view, left: 300, right: 800 })).toBe(200);
  });
});

describe('createTabStrip', () => {
  let bar, tabs, strip;
  const frame = () => new Promise((r) => setTimeout(r, 0));
  /**
   * A bar 400px wide at x=0, tabs 100px wide laid side by side from x=0 in
   * their DOM order, so a tab moved in the bar moves on screen.
   */
  const layout = (ids, { pilot = null } = {}) => {
    bar.innerHTML = '';
    tabs = {};
    ids.forEach((id) => {
      const el = document.createElement('div');
      el.className = 'terminal-tab';
      if (id === pilot) el.classList.add('topic-pilot');
      el.dataset.id = id;
      el.getBoundingClientRect = () => {
        // The pilot sticks at the left edge; the others scroll.
        const x = id === pilot ? 0 : Array.from(bar.children).indexOf(el) * 100 - bar.scrollLeft;
        return { left: x, right: x + 100, width: 100, top: 0, bottom: 30, height: 30 };
      };
      Object.defineProperty(el, 'offsetWidth', { configurable: true, value: 100 });
      bar.appendChild(el);
      tabs[id] = el;
    });
    Object.defineProperty(bar, 'scrollWidth', { configurable: true, value: ids.length * 100 });
  };

  beforeEach(() => {
    document.body.innerHTML = '<div class="terminals-tabs-row"><div id="terminals-tabs"></div></div>';
    bar = document.getElementById('terminals-tabs');
    bar.getBoundingClientRect = () => ({ left: 0, right: 400, width: 400, top: 0, bottom: 30, height: 30 });
    Object.defineProperty(bar, 'clientWidth', { configurable: true, value: 400 });
    let scroll = 0;
    Object.defineProperty(bar, 'scrollLeft', {
      configurable: true,
      get: () => scroll,
      set: (v) => { scroll = Math.max(0, Math.min(v, bar.scrollWidth - 400)); },
    });
    strip = createTabStrip({ getBar: () => bar });
  });

  test('reveal brings the active tab in view, at the end of a long row', async () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6', 't7']);
    tabs.t7.classList.add('active');
    strip.reveal();
    await frame();
    expect(bar.scrollLeft).toBe(300);
  });

  test('reveal brings back a tab scrolled off the left edge', async () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6', 't7']);
    bar.scrollLeft = 300;
    tabs.t2.classList.add('active'); // at x=-200
    strip.reveal();
    await frame();
    expect(bar.scrollLeft).toBe(100);
  });

  test('reveal clears the sticky pilot on the left, and the scrollbar track starts past it', async () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6', 't7'], { pilot: 't1' });
    // jsdom computes no style: the pilot reads as sticky through its inline style.
    tabs.t1.style.position = 'sticky';
    bar.scrollLeft = 300;
    tabs.t3.classList.add('active'); // at x=-100, under the pilot
    strip.reveal();
    await frame();
    expect(bar.scrollLeft).toBe(100); // t3 now starts at x=100, past the pilot
    expect(bar.style.getPropertyValue('--tab-strip-start')).toBe('100px');

    // A pilot that does not stick (the focus layout) covers nothing.
    tabs.t1.style.position = '';
    strip.refresh();
    await frame();
    expect(bar.style.getPropertyValue('--tab-strip-start')).toBe('');
    strip.destroy();
  });

  test('reveal leaves a tab of another group alone: it is hidden', async () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6', 't7']);
    tabs.t7.classList.add('active', 'out-of-group');
    strip.reveal();
    await frame();
    expect(bar.scrollLeft).toBe(0);
  });

  test('keepInPlace scrolls by however far a reorder pushed the active tab', () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6']);
    tabs.t3.classList.add('active');
    expect(tabs.t3.getBoundingClientRect().left).toBe(200);
    // t6 starts waiting and jumps ahead of t2: t3 is pushed one slot right.
    expect(strip.keepInPlace(() => { bar.insertBefore(tabs.t6, tabs.t2); return true; })).toBe(true);
    expect(bar.scrollLeft).toBe(100);
    expect(tabs.t3.getBoundingClientRect().left).toBe(200);
  });

  test('keepInPlace leaves the bar alone when the active tab did not move', () => {
    layout(['t1', 't2', 't3', 't4', 't5', 't6']);
    tabs.t2.classList.add('active');
    strip.keepInPlace(() => bar.insertBefore(tabs.t6, tabs.t4));
    expect(bar.scrollLeft).toBe(0);
  });
});
