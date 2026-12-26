/**
 * Building the page without a framework, and without a string of HTML: text
 * always goes in as text. The one exception is markdown.js, which sanitizes.
 */

/**
 * @param {string} tag `button.primary.wide`
 * @param {object} [props] `on*` listeners, `class`, `data`, properties the element has, else attributes
 * @param {...(Node|string|number|Array|null|false)} children
 */
export function h(tag, props, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name);
  if (classes.length) el.className = classes.join(' ');
  if (name === 'button') el.type = 'button';
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = [el.className, value].filter(Boolean).join(' ');
    else if (key === 'data') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && !key.startsWith('aria') && key !== 'list') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  fill(el, children);
  return el;
}
function fill(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === '') continue;
    el.append(child instanceof Node ? child : String(child));
  }
}
export function replace(el, ...children) { el.textContent = ''; fill(el, children); return el; }

/**
 * A list redrawn row by row: a row whose signature did not change keeps its
 * element, so a finger already on its button still lands on it.
 */
export function keyed(container, items, { key, signature = item => JSON.stringify(item), render }) {
  const known = container._rows || (container._rows = new Map());
  const next = new Map();
  let at = container.firstChild;
  for (const item of items) {
    const id = key(item), sign = signature(item);
    let row = known.get(id);
    if (!row || row.sign !== sign) {
      const el = render(item);
      if (row) { if (at === row.el) at = el; row.el.replaceWith(el); }
      row = { el, sign };
    }
    next.set(id, row);
    if (row.el !== at) container.insertBefore(row.el, at); else at = at.nextSibling;
  }
  for (const [id, row] of known) if (!next.has(id)) row.el.remove();
  container._rows = next;
}

const PATHS = {
  back: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  down: 'M6 9l6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  send: 'M12 19V5M5.5 11.5L12 5l6.5 6.5',
  stop: 'M8 8h8v8H8z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  chats: 'M20 15a2 2 0 01-2 2H9l-4 4V6a2 2 0 012-2h11a2 2 0 012 2z',
  folder: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  computer: 'M4 5h16v11H4zM9 20h6M12 16v4',
  terminal: 'M5 7l5 5-5 5M13 17h6',
  file: 'M7 3h7l5 5v13H7zM14 3v5h5',
  edit: 'M4 20h4L19 9l-4-4L4 16z',
  globe: 'M12 21a9 9 0 100-18 9 9 0 000 18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  agent: 'M12 4v3M7 7h10a2 2 0 012 2v8a2 2 0 01-2 2H7a2 2 0 01-2-2V9a2 2 0 012-2zM9.5 12v2M14.5 12v2',
  tool: 'M14 6a4 4 0 005 5l-8 8a2.1 2.1 0 01-3-3zM14 6l3-2',
  thought: 'M12 4a6 6 0 00-4 10.5V17h8v-2.500A6 6 0 0012 4zM10 20h4',
  list: 'M9 6h11M9 12h11M9 18h11M4.500 6h.01M4.500 12h.01M4.500 18h.01',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9h.01',
  at: 'M16 12a4 4 0 10-4 4c2 0 4-1 4-4zm0 0c0 4 4 3 4 0a8 8 0 10-3.500 6.600',
  branch: 'M7 4v12M7 20a2 2 0 100-4 2 2 0 000 4zM17 8a2 2 0 100-4 2 2 0 000 4zM17 8c0 5-10 3-10 8',
  bell: 'M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4',
  up: 'M12 19V5M6 11l6-6 6 6',
  pull: 'M12 5v14M6 13l6 6 6-6',
  alert: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  history: 'M4 12a8 8 0 108-8 8 8 0 00-7 4M4 4v4h4M12 8v4l3 2',
  spark: 'M12 3l1.800 5.200L19 10l-5.200 1.800L12 17l-1.800-5.200L5 10l5.200-1.800z',
  sliders: 'M4 8h10M18 8h2M4 16h2M10 16h10M16 6v4M8 14v4',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z',
};
const SVG = 'http://www.w3.org/2000/svg';
export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', `icon icon-${name}`);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', PATHS[name] || PATHS.tool);
  svg.append(path);
  return svg;
}
