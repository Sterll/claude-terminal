/**
 * DOM Utilities
 * Helper functions for DOM manipulation and sanitization
 */

/**
 * Escape HTML special characters to prevent XSS.
 * `'` is escaped too: several call sites interpolate into single-quoted
 * attributes (e.g. `data-detected='${escapeHtml(...)}'`), which a raw
 * apostrophe would break out of.
 * @param {string} text - Raw text to escape
 * @returns {string} - Escaped HTML-safe string
 */
function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Format large numbers with K/M suffixes
 * @param {number} num - Number to format
 * @returns {string} - Formatted string
 */
function formatNumber(num) {
  if (num >= 1000000) {
    return (num / 1000000).toFixed(1) + 'M';
  }
  if (num >= 1000) {
    return (num / 1000).toFixed(1) + 'K';
  }
  return num.toString();
}

/**
 * Create an element with attributes and children
 * @param {string} tag - HTML tag name
 * @param {Object} attrs - Attributes to set
 * @param {Array|string} children - Child elements or text content
 * @returns {HTMLElement}
 */
function createElement(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);

  Object.entries(attrs).forEach(([key, value]) => {
    if (key === 'className') {
      el.className = value;
    } else if (key === 'style' && typeof value === 'object') {
      Object.assign(el.style, value);
    } else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key.startsWith('data')) {
      el.dataset[key.slice(4).toLowerCase()] = value;
    } else {
      el.setAttribute(key, value);
    }
  });

  if (typeof children === 'string') {
    el.textContent = children;
  } else if (Array.isArray(children)) {
    children.forEach(child => {
      if (typeof child === 'string') {
        el.appendChild(document.createTextNode(child));
      } else if (child instanceof Node) {
        el.appendChild(child);
      }
    });
  }

  return el;
}

/**
 * Query selector with error handling
 * @param {string} selector - CSS selector
 * @param {Element} parent - Parent element (defaults to document)
 * @returns {Element|null}
 */
function $(selector, parent = document) {
  return parent.querySelector(selector);
}

/**
 * Debounce function calls
 * @param {Function} func - Function to debounce
 * @param {number} wait - Delay in ms
 * @returns {Function}
 */
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

/**
 * Open a `position: fixed` menu under its trigger, right edges aligned, or
 * above it when the window has no room below.
 *
 * Fixed is not always relative to the window: an ancestor with a transform,
 * a filter or a backdrop-filter becomes its containing block, which is what
 * the floating panes and the glass themes do. So the menu is placed, measured
 * where it actually landed, and moved by the difference.
 *
 * @param {HTMLElement} menu
 * @param {HTMLElement} trigger
 * @param {{ gap?: number }} [opts]
 */
function placeMenuUnder(menu, trigger, { gap = 4 } = {}) {
  const anchor = trigger.getBoundingClientRect();
  menu.style.left = 'auto';
  menu.style.bottom = 'auto';
  menu.style.minWidth = `${anchor.width}px`;
  let top = anchor.bottom + gap;
  let right = window.innerWidth - anchor.right;
  menu.style.top = `${top}px`;
  menu.style.right = `${right}px`;
  // Measured without the opening animation, whose scale would read as an
  // offset; clearing the inline style afterwards replays it from the start.
  menu.style.animation = 'none';
  const landed = menu.getBoundingClientRect();
  menu.style.animation = '';
  const dy = landed.top - (anchor.bottom + gap);
  right += landed.right - anchor.right;
  const roomBelow = window.innerHeight - anchor.bottom - gap - 8;
  const roomAbove = anchor.top - gap - 8;
  const wanted = landed.height > roomBelow && roomAbove > roomBelow
    ? anchor.top - gap - landed.height
    : anchor.bottom + gap;
  top = wanted - dy;
  menu.style.top = `${top}px`;
  menu.style.right = `${right}px`;
}

module.exports = {
  placeMenuUnder,
  escapeHtml,
  formatNumber,
  createElement,
  $,
  debounce
};
