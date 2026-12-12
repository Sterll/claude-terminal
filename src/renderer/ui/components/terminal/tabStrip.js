/**
 * The sessions bar as a strip that scrolls: what keeps the tab the user is on
 * in view.
 *
 * #terminals-tabs scrolls sideways once a group holds more sessions than fit,
 * and nothing used to move it. So a session added at the end of a long topic
 * opened out of view with the bar still at its start, and a session that
 * started waiting on the user was lifted to the front of its row
 * (TerminalManager._sortTopicRows) and pushed the active tab off the edge.
 *   - reveal(): once the active tab changes, scroll just enough to show it,
 *     on the next frame, when the bar is laid out;
 *   - keepInPlace(fn): run a reorder keeping the active tab where it is on
 *     screen, so a row can sort itself around the user without taking their
 *     place.
 *
 * Measuring follows CLAUDE.md's drag-reorder rule: read first, write only
 * what changed.
 */

'use strict';

/**
 * The scrollLeft that brings a tab spanning [left, right] (screen x) inside
 * [viewLeft, viewRight], scrolling as little as it can: the edge it went past
 * comes back to that edge. A tab wider than the view is aligned on its left.
 * @returns {number} scrollLeft itself when the tab is already in view
 */
function revealScroll({ scrollLeft, viewLeft, viewRight, left, right }) {
  if (right - left > viewRight - viewLeft) return Math.max(0, scrollLeft + (left - viewLeft));
  if (left < viewLeft) return Math.max(0, scrollLeft - (viewLeft - left));
  if (right > viewRight) return scrollLeft + (right - viewRight);
  return scrollLeft;
}

/**
 * @param {Object} deps
 * @param {() => HTMLElement|null} deps.getBar #terminals-tabs
 */
function createTabStrip({ getBar }) {
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
  let frame = null;
  let pendingReveal = false;

  function schedule() {
    if (frame != null) return;
    frame = raf(() => { frame = null; update(); });
  }

  /** Where tabs show, in screen x: the bar's content box. */
  function view(bar) {
    const r = bar.getBoundingClientRect();
    const cs = getComputedStyle(bar);
    const left = r.left + bar.clientLeft + (parseFloat(cs.paddingLeft) || 0);
    const right = r.left + bar.clientLeft + bar.clientWidth - (parseFloat(cs.paddingRight) || 0);
    return { left, right };
  }

  function update() {
    const bar = getBar();
    if (!bar || !pendingReveal) return;
    pendingReveal = false;
    const tab = bar.querySelector('.terminal-tab.active');
    if (!tab || tab.classList.contains('out-of-group') || tab.style.display === 'none') return;
    const r = tab.getBoundingClientRect();
    if (!r.width) return;
    const v = view(bar);
    const next = revealScroll({ scrollLeft: bar.scrollLeft, viewLeft: v.left, viewRight: v.right, left: r.left, right: r.right });
    if (Math.round(next) !== Math.round(bar.scrollLeft)) bar.scrollLeft = next;
  }

  return {
    /** Bring the active tab into view, next frame. */
    reveal() {
      pendingReveal = true;
      schedule();
    },
    /**
     * Run `fn`, which moves tabs, and scroll by however far the active tab
     * moved, so it stays where the user sees it. Measures only around a move.
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    keepInPlace(fn) {
      const bar = getBar();
      const act = bar?.querySelector('.terminal-tab.active');
      const before = act && !act.classList.contains('out-of-group') ? act.getBoundingClientRect() : null;
      const out = fn();
      if (before?.width && act.isConnected) {
        const after = act.getBoundingClientRect();
        if (after.width && Math.round(after.left) !== Math.round(before.left)) bar.scrollLeft += after.left - before.left;
      }
      return out;
    },
  };
}

module.exports = { createTabStrip, revealScroll };
