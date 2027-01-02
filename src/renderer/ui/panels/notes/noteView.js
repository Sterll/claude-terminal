/**
 * The pure half of the Notes screen: a note's text turned into sanitised DOM
 * with working links, and the HTML of the list. NotesPanel.js owns the state,
 * the requests and the events.
 *
 * A note is untrusted text (a web clipping, a shared vault), and the app's
 * markdown renderer knows nothing of `[[wikilinks]]`, embeds or `#tags`. They
 * are taken out of the text before it is rendered, each leaving a mark made of
 * two private-use characters around its number, and put back afterwards as
 * elements built with the DOM API. Nothing read from the note is ever written
 * into markup here: the one innerHTML is the renderer's own sanitised output,
 * in an inert template, where no picture loads before this file has decided
 * which ones may.
 */

'use strict';

const { t, getCurrentLanguage } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const { formatRelativeTimeIntl } = require('../../../utils/format');
const { noteName } = require('../../../../shared/vault-format');

const OPEN = '\uE010';
const CLOSE = '\uE011';
const MARKS = /\uE010(\d+)\uE011/g;
// A Markdown link to a note keeps its own text, so only its address is
// replaced. The renderer lets `#` addresses through.
const LINK_HREF = '#ct-note-';

// Files a vault keeps beside its notes. The vault API only reads notes, so
// they are named, not shown.
const ATTACHMENT = /\.(?:png|jpe?g|gif|bmp|svg|webp|avif|pdf|mp3|wav|m4a|ogg|3gp|flac|mp4|webm|ogv|mov|mkv|canvas|base)$/i;

// One pass, the first alternative wins: whatever sits inside code, a comment,
// an address or a Markdown link is taken whole, so it is never read as a link
// or a tag of its own. The link and tag shapes are those of vault-format.js.
// A link's text is bounded so a line of nothing but brackets is read in one go.
const TOKENS = new RegExp([
  '(?:^|(?<=\\n))[ \\t>]*(?<fence>`{3,}|~{3,})[\\s\\S]*?(?:\\n[ \\t>]*\\k<fence>[^\\n]*(?=\\n|$)|$)',
  '(?<!`)(?<tick>`+)(?!`)[^\\n]*?(?<!`)\\k<tick>(?!`)',
  '(?<comment>%%[\\s\\S]*?%%)',
  '(?<!\\\\)\\$(?<math>[^$\\n]+?)\\$',
  '(?<wiki>(?<embed>!?)\\[\\[(?<target>[^\\[\\]|#^\\n]*)(?<sub>(?:#[^\\[\\]|\\n]*)?)(?:\\|(?<alias>[^\\[\\]\\n]*))?\\]\\])',
  '(?<md>(?<image>!?)\\[(?<text>[^\\]\\n]{0,500})\\]\\((?<href>[^)\\s]+)\\))',
  'https?:\\/\\/[^\\s<>)\\]]+',
  '(?<=^|[\\s(,;])#(?<tag>[\\p{L}\\p{N}_\\-/]+)',
].join('|'), 'gu');

/**
 * The note's text ready for the markdown renderer, and what its marks stand for.
 * @param {string} body
 * @returns {{ text: string, refs: Array<{ kind: 'link'|'embed'|'tag', raw: string, target: string, subpath: string, label: string }> }}
 */
function prepareBody(body) {
  const refs = [];
  const mark = (ref) => `${OPEN}${refs.push(ref) - 1}${CLOSE}`;
  const read = (source) => source.replace(TOKENS, (raw, ...args) => {
    const g = args[args.length - 1];
    if (g.comment) return '';
    // The renderer reads $...$ as a formula. "costs $5, see [[Budget]], then
    // $6" is not one: what holds a link goes back to being text.
    if (g.math) return g.math.includes('[[') ? `\\$${read(g.math)}\\$` : raw;
    if (g.wiki) {
      // In a table the pipe of an alias is escaped: [[Note\|alias]].
      const target = g.target.replace(/\\$/, '').trim();
      if (!target && !g.sub) return raw;
      const where = g.sub.split('#').filter(Boolean).join(' > ');
      const label = (g.alias || '').trim() || [target, where].filter(Boolean).join(' > ');
      return mark({ kind: g.embed ? 'embed' : 'link', raw, target, subpath: g.sub, label });
    }
    if (g.md) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(g.href)) return raw;
      const hash = g.href.indexOf('#');
      let target = hash >= 0 ? g.href.slice(0, hash) : g.href;
      try { target = decodeURIComponent(target); } catch { /* keep it as written */ }
      if (!/\.md$/i.test(target)) return raw;
      const ref = { kind: g.image ? 'embed' : 'link', raw, target, subpath: hash >= 0 ? g.href.slice(hash) : '', label: g.text || noteName(target) };
      if (g.image) return mark(ref);
      return `[${g.text || noteName(target)}](${LINK_HREF}${refs.push(ref) - 1})`;
    }
    if (g.tag && /[^\d/]/.test(g.tag)) {
      const tag = g.tag.replace(/\/+$/, '');
      return mark({ kind: 'tag', raw, target: tag.toLowerCase(), subpath: '', label: `#${tag}` });
    }
    return raw;
  });
  return { text: read(String(body || '').replace(/[\uE010\uE011]/g, '')), refs };
}

// ── Elements ─────────────────────────────────────────────────────────────────

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function attachmentEl(name) {
  const node = el('span', 'note-attachment', name);
  node.title = t('notes.note.attachment');
  return node;
}

/** @param {Map<string, string|null>} resolved - what main made of each link of the note */
function linkEl(ref, resolved) {
  if (ATTACHMENT.test(ref.target)) return attachmentEl(ref.label);
  const node = el('a', 'note-link', ref.label);
  node.href = '#';
  node.dataset.target = ref.target;
  if (ref.subpath) node.dataset.subpath = ref.subpath;
  if (ref.target && resolved.get(ref.target) === null) {
    node.classList.add('is-missing');
    node.title = t('notes.note.notCreated');
  }
  return node;
}

function embedEl(ref, resolved) {
  const node = el('div', 'note-embed');
  node.appendChild(linkEl(ref, resolved));
  const path = resolved.get(ref.target);
  // `^id` names one paragraph, which the vault API does not single out: the
  // link is shown rather than the whole note in its place.
  if (path && !ref.subpath.includes('^')) {
    node.dataset.path = path;
    if (ref.subpath) node.dataset.subpath = ref.subpath;
  }
  return node;
}

function refEl(ref, resolved, { embeds }) {
  if (ref.kind === 'tag') {
    const node = el('a', 'note-tag', ref.label);
    node.href = '#';
    node.dataset.tag = ref.target;
    return node;
  }
  if (ref.kind === 'embed' && embeds && !ATTACHMENT.test(ref.target)) return embedEl(ref, resolved);
  return linkEl(ref, resolved);
}

const unmark = (text, refs) => String(text).replace(MARKS, (_, n) => refs[n]?.raw ?? '');

/** What the sanitiser lets through because the chat needs it, and a note must not have. */
function neutralize(root, refs) {
  for (const img of root.querySelectorAll('img')) {
    const src = (img.getAttribute('src') || '').trim();
    // Same pictures as in the chat. A relative or `//server/share` address
    // would be read from this page's own file:// folder, and the second one
    // would sign Windows in to the server it names.
    if (/^https:\/\//i.test(src) || /^data:image\//i.test(src)) continue;
    const alt = unmark(img.getAttribute('alt') || '', refs).trim();
    let name = src.split(/[?#]/)[0].split(/[\\/]/).pop();
    try { name = decodeURIComponent(name); } catch { /* keep it as written */ }
    img.replaceWith(attachmentEl(alt || name || src));
  }
  // An inline style can name a file to load just as an image does.
  for (const node of root.querySelectorAll('[style]')) {
    if (/url|image|\\/i.test(node.getAttribute('style'))) node.removeAttribute('style');
  }
  // Tasks are shown, not ticked: a note is only read here.
  for (const box of root.querySelectorAll('li input[type="checkbox"]')) {
    box.disabled = true;
    box.closest('li').classList.add('note-task');
  }
}

/**
 * A note's text as a fragment ready to insert.
 * @param {{ body: string, links?: Array<{ target: string, path: string|null }> }} note
 * @param {(markdown: string) => string} renderMarkdown - the app's sanitised renderer
 * @param {{ embeds?: boolean }} [opts] - false inside an embed, so one never opens another
 * @returns {DocumentFragment}
 */
function noteFragment(note, renderMarkdown, { embeds = true } = {}) {
  const { text, refs } = prepareBody(note.body);
  const resolved = new Map((note.links || []).map((l) => [l.target, l.path]));
  const template = document.createElement('template');
  template.innerHTML = renderMarkdown(text);
  const root = template.content;
  neutralize(root, refs);

  for (const anchor of root.querySelectorAll(`a[href^="${LINK_HREF}"]`)) {
    const ref = refs[anchor.getAttribute('href').slice(LINK_HREF.length)];
    if (!ref) continue;
    const link = linkEl(ref, resolved);
    link.replaceChildren(...anchor.childNodes);
    anchor.replaceWith(link);
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const marked = [];
  while (walker.nextNode()) if (walker.currentNode.data.includes(OPEN)) marked.push(walker.currentNode);
  for (const node of marked) {
    // An indented code block is only known to be code once rendered.
    if (node.parentElement?.closest('pre, code')) {
      node.data = unmark(node.data, refs);
      continue;
    }
    const parts = [];
    let at = 0;
    for (const m of node.data.matchAll(MARKS)) {
      if (m.index > at) parts.push(node.data.slice(at, m.index));
      at = m.index + m[0].length;
      const ref = refs[m[1]];
      if (ref) parts.push(refEl(ref, resolved, { embeds }));
    }
    if (at < node.data.length) parts.push(node.data.slice(at));
    const paragraph = node.parentElement;
    // An embed on its own line takes the paragraph's place, as Obsidian does.
    if (parts.length === 1 && parts[0].className === 'note-embed' && paragraph?.tagName === 'P' && paragraph.childNodes.length === 1) {
      paragraph.replaceWith(parts[0]);
    } else {
      node.replaceWith(...parts);
    }
  }
  return root;
}

// ── Headings ─────────────────────────────────────────────────────────────────

/** `#My%20Heading`, `#my-heading` and "My Heading" are the same heading. */
function headingKey(text) {
  let s = String(text || '').split('#').filter(Boolean).pop() || '';
  try { s = decodeURIComponent(s); } catch { /* keep it as written */ }
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The part of a note under one heading, or null when it has no such heading. */
function sectionOf(body, subpath) {
  const wanted = headingKey(subpath);
  const lines = String(body || '').split('\n');
  let fence = null;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const f = /^[ \t>]*(`{3,}|~{3,})/.exec(lines[i]);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    const h = !fence && /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[i]);
    if (!h) continue;
    if (start < 0) {
      if (headingKey(h[2]) === wanted) { start = i; level = h[1].length; }
    } else if (h[1].length <= level) {
      return lines.slice(start, i).join('\n');
    }
  }
  return start < 0 ? null : lines.slice(start).join('\n');
}

// ── List ─────────────────────────────────────────────────────────────────────

const relativeTime = (ms) => formatRelativeTimeIntl(ms, { language: getCurrentLanguage() || 'en' });

function rowsHtml(results, selected) {
  return results.map((n) => {
    const where = [n.folder, ...(n.tags || []).slice(0, 3).map((tag) => `#${tag}`)].filter(Boolean).join('  ');
    return `<button type="button" class="notes-row${n.path === selected ? ' selected' : ''}" data-path="${escapeHtml(n.path)}" title="${escapeHtml(n.path)}">
      <span class="notes-row-top">
        <span class="notes-row-name">${escapeHtml(n.name)}</span>
        <span class="notes-row-time">${escapeHtml(relativeTime(n.mtime))}</span>
      </span>
      ${where ? `<span class="notes-row-where">${escapeHtml(where)}</span>` : ''}
      ${n.line ? `<span class="notes-row-line">${escapeHtml(n.line)}</span>` : ''}
    </button>`;
  }).join('');
}

/** What a list of results leaves out, in one line, or ''. */
function listNote({ results, partial, query, limit, status }) {
  if (partial) return t('notes.search.partial');
  if (results.length >= limit && (query || status.notes > limit)) return t('notes.search.capped', { count: results.length });
  if (status.truncated) return t('notes.search.truncated', { count: status.notes });
  return '';
}

// ── Note ─────────────────────────────────────────────────────────────────────

/** The notes a note links to, once each: found ones first, then names nothing carries yet. */
function outgoingLinks(note) {
  const found = new Map();
  const missing = new Map();
  for (const l of note.links || []) {
    const target = l.target.replace(/\\$/, '').trim();
    if (ATTACHMENT.test(target)) continue;
    if (l.path) { if (l.path !== note.path) found.set(l.path, { path: l.path, target, name: noteName(l.path) }); }
    // Main reads the escaped pipe of a table link as part of the name: not
    // known to be missing, so it is left to the link itself.
    else if (!l.target.endsWith('\\')) missing.set(target.toLowerCase(), { path: null, target, name: target });
  }
  return [...found.values(), ...missing.values()];
}

function linkSectionHtml(title, items) {
  if (!items.length) return '';
  return `<section class="note-related">
    <h4>${escapeHtml(title)} <span class="note-related-count">${items.length}</span></h4>
    <div class="note-related-list">${items.map((i) => (i.path
    ? `<button type="button" class="note-related-item" data-path="${escapeHtml(i.path)}" title="${escapeHtml(i.path)}">${escapeHtml(i.name)}</button>`
    : `<button type="button" class="note-related-item is-missing" data-target="${escapeHtml(i.target)}" title="${escapeHtml(t('notes.note.notCreated'))}">${escapeHtml(i.name)}</button>`)).join('')}</div>
  </section>`;
}

function relatedHtml(note) {
  return linkSectionHtml(t('notes.note.linksTo'), outgoingLinks(note))
    + linkSectionHtml(t('notes.note.linkedFrom'), (note.backlinks || []).map((path) => ({ path, name: noteName(path) })));
}

module.exports = {
  prepareBody,
  noteFragment,
  headingKey,
  sectionOf,
  rowsHtml,
  listNote,
  relatedHtml,
  relativeTime,
};
