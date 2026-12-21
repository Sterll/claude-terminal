/**
 * The project bar's tools step down through denser forms until they fit in
 * what the project tabs leave, and never paint over the tabs.
 */

const { fitTools, markOverflow } = require('../../src/renderer/ui/projectBarFit');

function setup() {
  document.body.className = '';
  document.body.innerHTML = `
    <div class="project-bar" id="project-bar">
      <div class="project-tabs" id="project-tabs"></div>
      <div class="project-bar-tools" id="project-bar-tools">
        <div class="terminals-filter" id="terminals-filter"></div>
      </div>
    </div>
    <div class="terminals-header" id="terminals-header"></div>`;
  const els = {
    bar: document.getElementById('project-bar'),
    tools: document.getElementById('project-bar-tools'),
    filter: document.getElementById('terminals-filter'),
  };
  // jsdom has no layout: stand in for "drawn".
  for (const el of [els.tools, els.filter]) el.getClientRects = () => [{}];
  return els;
}

/** A measure that fits once the tools carry `atClass` (or at once with null). */
const fitsAt = (tools, atClass) => () => (atClass === null ? true : tools.classList.contains(atClass));
const never = () => false;

describe('fitTools', () => {
  test('keeps the full form when it fits', () => {
    const els = setup();
    els.tools.classList.add('tools-compact', 'tools-minimal', 'tools-starved');
    expect(fitTools(els, fitsAt(els.tools, null))).toBe(0);
    expect(els.tools.className).toBe('project-bar-tools');
  });

  test('drops the labels first', () => {
    const els = setup();
    expect(fitTools(els, fitsAt(els.tools, 'tools-compact'))).toBe(1);
    expect(els.tools.classList.contains('tools-compact')).toBe(true);
    expect(els.tools.classList.contains('tools-minimal')).toBe(false);
  });

  test('then goes minimal', () => {
    const els = setup();
    expect(fitTools(els, fitsAt(els.tools, 'tools-minimal'))).toBe(2);
    expect(els.tools.classList.contains('tools-compact')).toBe(true);
    expect(els.tools.classList.contains('tools-minimal')).toBe(true);
    expect(els.tools.classList.contains('tools-starved')).toBe(false);
  });

  test('makes the tabs give way when even the minimal form does not fit', () => {
    const els = setup();
    expect(fitTools(els, never)).toBe('starved');
    expect(els.tools.classList.contains('tools-minimal')).toBe(true);
    expect(els.tools.classList.contains('tools-starved')).toBe(true);
  });

  test('widening again goes back to the full form', () => {
    const els = setup();
    fitTools(els, never);
    expect(fitTools(els, fitsAt(els.tools, null))).toBe(0);
    expect(els.tools.className).toBe('project-bar-tools');
  });

  test('never starves outside the project bar (column mode header)', () => {
    const els = setup();
    document.getElementById('terminals-header').appendChild(els.tools);
    expect(fitTools(els, never)).toBe(2);
    expect(els.tools.classList.contains('tools-starved')).toBe(false);
  });

  test('leaves the focus layout to its own rules', () => {
    const els = setup();
    els.tools.classList.add('tools-compact', 'tools-starved');
    document.body.classList.add('ct-layout-focus');
    const measure = jest.fn(() => false);
    expect(fitTools(els, measure)).toBeNull();
    expect(measure).not.toHaveBeenCalled();
    expect(els.tools.className).toBe('project-bar-tools');
  });

  test('measures nothing while hidden, and keeps the level it had', () => {
    const els = setup();
    els.tools.classList.add('tools-compact');
    els.tools.getClientRects = () => [];
    const measure = jest.fn(() => true);
    expect(fitTools(els, measure)).toBeNull();
    expect(measure).not.toHaveBeenCalled();
    expect(els.tools.classList.contains('tools-compact')).toBe(true);
  });
});

describe('markOverflow', () => {
  function strip({ scrollWidth, clientWidth, scrollLeft }) {
    const el = document.createElement('div');
    Object.defineProperty(el, 'scrollWidth', { value: scrollWidth });
    Object.defineProperty(el, 'clientWidth', { value: clientWidth });
    Object.defineProperty(el, 'scrollLeft', { value: scrollLeft });
    return el;
  }

  test('no fade when every tab is visible', () => {
    const el = strip({ scrollWidth: 300, clientWidth: 300, scrollLeft: 0 });
    markOverflow(el);
    expect(el.classList.contains('overflow-start')).toBe(false);
    expect(el.classList.contains('overflow-end')).toBe(false);
  });

  test('fades the side that hides tabs', () => {
    const atStart = strip({ scrollWidth: 600, clientWidth: 300, scrollLeft: 0 });
    markOverflow(atStart);
    expect(atStart.classList.contains('overflow-start')).toBe(false);
    expect(atStart.classList.contains('overflow-end')).toBe(true);

    const middle = strip({ scrollWidth: 600, clientWidth: 300, scrollLeft: 150 });
    markOverflow(middle);
    expect(middle.classList.contains('overflow-start')).toBe(true);
    expect(middle.classList.contains('overflow-end')).toBe(true);

    const atEnd = strip({ scrollWidth: 600, clientWidth: 300, scrollLeft: 300 });
    markOverflow(atEnd);
    expect(atEnd.classList.contains('overflow-start')).toBe(true);
    expect(atEnd.classList.contains('overflow-end')).toBe(false);
  });
});
