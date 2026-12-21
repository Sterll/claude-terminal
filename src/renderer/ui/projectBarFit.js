/**
 * Project bar fit
 *
 * The project tabs and the project tools (pull / push, changes, branch,
 * actions, prompts) share one row. The tools were laid out `flex-end` with no
 * way to shrink, so on a narrow window they overflowed to the left and were
 * painted over the project tabs: the projects ended up under Push and Changes.
 *
 * The rule now is that the projects come first. The tools take what the tabs
 * leave and step down through denser forms until they fit:
 *
 *   0  full          icons and labels
 *   1  compact       labels dropped (the buttons keep their tooltip), long
 *                    branch names cut
 *   2  minimal       dropdown arrows dropped, the branch name cut shorter
 *   starved          even the minimal form does not fit in what the tabs
 *                    leave: the tools keep that minimal width and the tabs
 *                    give way instead, scrolling (with a fade on the side
 *                    that hides tabs)
 *
 * The level is recomputed on a frame after anything that can change either
 * side: the row's size, a tab opened or closed, the branch name, a tool shown
 * or hidden. Each pass measures at most three forms, all inside one frame, so
 * nothing in between is ever painted.
 */

const LEVEL_CLASSES = ['tools-compact', 'tools-minimal'];
const LEVELS = [[], ['tools-compact'], ['tools-compact', 'tools-minimal']];
const STARVED = 'tools-starved';

/**
 * Width the in-flow children of a flex row need, side by side, at the size
 * they are drawn now. When the row overflows they sit at their min-content
 * width, so this is more than the room the row has; when it fits, less.
 * @param {HTMLElement} row
 * @returns {number}
 */
function neededWidth(row) {
  const win = row.ownerDocument.defaultView;
  const style = win.getComputedStyle(row);
  const gap = parseFloat(style.columnGap) || 0;
  let total = 0;
  let count = 0;
  for (const child of row.children) {
    const cs = win.getComputedStyle(child);
    if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue;
    // Margins left out on purpose: the computed value of an `auto` margin is
    // the free space it absorbed, which would make every row read as full.
    total += child.getBoundingClientRect().width;
    count++;
  }
  return total + gap * Math.max(0, count - 1);
}

/**
 * Room a flex row has for its children.
 * @param {HTMLElement} row
 */
function availableWidth(row) {
  const style = row.ownerDocument.defaultView.getComputedStyle(row);
  return row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
}

/** True when the row's children fit in it, with half a pixel of rounding. */
function fits(row) {
  return neededWidth(row) <= availableWidth(row) + 0.5;
}

/**
 * Pick the densest-needed level for the tools and apply it.
 * Exported for tests; `measure` lets a test stand in for layout.
 * @param {{ tools: HTMLElement, filter: HTMLElement, bar: HTMLElement|null }} els
 * @param {(filter: HTMLElement) => boolean} [measure]
 * @returns {number|'starved'|null} the level applied, null when nothing was measured
 */
function fitTools(els, measure = fits) {
  const { tools, filter, bar } = els;
  if (!tools || !filter) return null;
  const doc = tools.ownerDocument;

  // The focus layout draws the tools in its own header with its own rules.
  if (doc.body.classList.contains('ct-layout-focus')) {
    tools.classList.remove(...LEVEL_CLASSES, STARVED);
    return null;
  }
  // Hidden (another screen, or the filter not shown yet): nothing to measure.
  // The resize observer calls again when it comes back.
  if (!tools.getClientRects().length || !filter.getClientRects().length) return null;

  // Starving only makes sense in the project bar, where the tabs can give way.
  const canStarve = !!bar && tools.parentElement === bar;
  tools.classList.remove(STARVED);

  for (let level = 0; level < LEVELS.length; level++) {
    for (const cls of LEVEL_CLASSES) tools.classList.toggle(cls, LEVELS[level].includes(cls));
    if (measure(filter)) return level;
  }
  if (canStarve) {
    tools.classList.add(STARVED);
    return 'starved';
  }
  return LEVELS.length - 1;
}

/**
 * Mark which sides of the tab strip hide tabs, for the fade. Writes only when
 * a side changes.
 * @param {HTMLElement} strip
 */
function markOverflow(strip) {
  if (!strip) return;
  const max = strip.scrollWidth - strip.clientWidth;
  const start = max > 1 && strip.scrollLeft > 1;
  const end = max > 1 && strip.scrollLeft < max - 1;
  if (strip.classList.contains('overflow-start') !== start) strip.classList.toggle('overflow-start', start);
  if (strip.classList.contains('overflow-end') !== end) strip.classList.toggle('overflow-end', end);
}

/**
 * Watch the bar and keep the tools fitted. Idempotent.
 * @param {Document} [doc]
 * @returns {() => void} stops watching
 */
function initProjectBarFit(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return () => {};
  const win = doc.defaultView;
  const tools = doc.getElementById('project-bar-tools');
  const filter = doc.getElementById('terminals-filter');
  const strip = doc.getElementById('project-tabs');
  const bar = doc.getElementById('project-bar');
  if (!tools || !filter) return () => {};
  if (tools._ctFitStop) return tools._ctFitStop;

  let frame = 0;
  const run = () => {
    frame = 0;
    fitTools({ tools, filter, bar });
    markOverflow(strip);
  };
  const schedule = () => {
    if (!frame) frame = win.requestAnimationFrame(run);
  };

  const observers = [];
  if (typeof win.ResizeObserver === 'function') {
    const ro = new win.ResizeObserver(schedule);
    ro.observe(tools);
    if (strip) ro.observe(strip);
    observers.push(ro);
  }
  if (typeof win.MutationObserver === 'function') {
    // The tools' content: branch name, changes count, a dropdown shown or hidden.
    const mo = new win.MutationObserver(schedule);
    mo.observe(filter, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] });
    observers.push(mo);
    // A tab opened or closed changes what the strip needs even when its box,
    // already at its limit, does not move.
    if (strip) {
      const tabs = new win.MutationObserver(schedule);
      tabs.observe(strip, { childList: true });
      observers.push(tabs);
    }
    // Entering or leaving the focus layout. Body classes change for many other
    // reasons, so only that one schedules a pass.
    let focus = doc.body.classList.contains('ct-layout-focus');
    const body = new win.MutationObserver(() => {
      const now = doc.body.classList.contains('ct-layout-focus');
      if (now !== focus) { focus = now; schedule(); }
    });
    body.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    observers.push(body);
  }
  const onScroll = () => markOverflow(strip);
  if (strip) strip.addEventListener('scroll', onScroll, { passive: true });
  schedule();

  const stop = () => {
    observers.forEach(o => o.disconnect());
    if (strip) strip.removeEventListener('scroll', onScroll);
    if (frame) win.cancelAnimationFrame(frame);
    delete tools._ctFitStop;
  };
  tools._ctFitStop = stop;
  return stop;
}

module.exports = {
  initProjectBarFit,
  fitTools,
  markOverflow,
  neededWidth,
  availableWidth,
};
