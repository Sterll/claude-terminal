/**
 * What Claude writes, as elements. The text is never trusted: marked turns it
 * into HTML, DOMPurify keeps the few tags prose needs, and the page's own
 * policy refuses scripts and inline styles anyway.
 */
import { Marked, DOMPurify, hljs } from '../vendor/markdown.js';
import { h } from './dom.js';
import { t } from './i18n.js';

const TAGS = ['p', 'br', 'hr', 'em', 'strong', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input', 'span', 'sub', 'sup', 'kbd', 'details', 'summary'];
const marked = new Marked({ gfm: true, breaks: true });
const HIGHLIGHT_MAX = 20_000; // longer than this, colours cost more than they give

export function highlight(code, language) {
  if (language && hljs.getLanguage(language) && code.length < HIGHLIGHT_MAX) {
    const el = document.createElement('code');
    // hljs escapes the code itself; purified all the same.
    el.innerHTML = DOMPurify.sanitize(hljs.highlight(code, { language, ignoreIllegals: true }).value, { ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'] });
    return el;
  }
  return h('code', null, code);
}

export function copyButton(text) {
  const button = h('button.copy', { 'aria-label': t('common.copy'), onclick: async () => {
    try { await navigator.clipboard.writeText(text); } catch { return; }
    button.classList.add('done'); button.lastChild.textContent = t('common.copied');
    setTimeout(() => { button.classList.remove('done'); button.lastChild.textContent = t('common.copy'); }, 1500);
  } }, h('span', null, t('common.copy')));
  return button;
}

/** @param {boolean} live still being written: no colours until it is done */
export function markdown(text, { live = false } = {}) {
  const root = h('div.prose');
  root.innerHTML = DOMPurify.sanitize(marked.parse(text), { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ['href', 'align', 'type', 'checked', 'disabled', 'class', 'start', 'open'], ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i });
  for (const link of root.querySelectorAll('a')) {
    // A path of the project is a name here, not somewhere to go.
    if (!link.getAttribute('href')) { link.replaceWith(...link.childNodes); continue; }
    link.target = '_blank'; link.rel = 'noopener noreferrer';
  }
  for (const box of root.querySelectorAll('input')) { if (box.type !== 'checkbox') box.remove(); else box.disabled = true; }
  for (const pre of root.querySelectorAll('pre')) {
    const source = pre.textContent.replace(/\n$/, '');
    const language = /language-([\w+#-]+)/.exec(pre.firstElementChild?.className || '')?.[1] || '';
    pre.replaceWith(h('figure.code', null,
      h('figcaption', null, h('span', null, language), live ? null : copyButton(source)),
      h('pre', null, live ? h('code', null, source) : highlight(source, language))));
  }
  for (const table of root.querySelectorAll('table')) { const box = h('div.table'); table.replaceWith(box); box.append(table); }
  return root;
}
