'use strict';

/**
 * How the search across conversations reads a query and finds it in a text.
 *
 * Shared by the index (main/utils/conversationIndex.js, in its worker thread)
 * and by the find bar of a conversation opened from a result
 * (renderer/ui/components/chat/transcriptSearch.js): the passage the index
 * found has to be one the bar finds again.
 *
 * Case and accents do not count, every word of the query has to be in the
 * text, and a "quoted phrase" has to be there as it is written. Words match
 * anywhere, inside another word too, which is what lets results come in while
 * the word is still being typed.
 *
 * Pure: no DOM, no file system.
 */

// Letters that Unicode does not decompose but that nobody types in a search
// ("coeur" for "cœur"), and the typographic quotes an editor puts where the
// keyboard has a plain one. Final sigma: toLowerCase() picks it from what
// surrounds the letter, so a text folded whole and the same text folded
// letter by letter would differ.
const SPECIAL = {
  'œ': 'oe', 'æ': 'ae', 'ß': 'ss', 'ø': 'o', 'ł': 'l', 'ς': 'σ',
  '\u2018': '\'', '\u2019': '\'', '\u201c': '"', '\u201d': '"', '\u2026': '...',
};
const SPECIAL_RE = /[œæßøłς\u2018\u2019\u201c\u201d\u2026]/g;
const MARKS_RE = /[\u0300-\u036f]/g;
const NON_ASCII_RE = /[^\x00-\x7f]/;

function foldLetters(text) {
  if (!NON_ASCII_RE.test(text)) return text.toLowerCase();
  return text.normalize('NFD').replace(MARKS_RE, '').toLowerCase().replace(SPECIAL_RE, (c) => SPECIAL[c]);
}

/**
 * A text as it is compared: lower case, no accents, any run of spaces and line
 * breaks as one space, so a phrase is found across the end of a line.
 * @param {string} text
 * @returns {string}
 */
function fold(text) {
  return foldLetters(String(text == null ? '' : text)).replace(/\s+/g, ' ');
}

/**
 * fold(), with where each of its characters came from: `map[i]` is the index
 * in `text` of the character that gave `folded[i]`, and `map[folded.length]`
 * the end of the text. Much slower than fold(), so only for a text that
 * matched and is about to be shown.
 * @param {string} text
 * @returns {{ folded: string, map: number[] }}
 */
function foldWithMap(text) {
  const source = String(text == null ? '' : text);
  const map = [];
  let folded = '';
  let inSpace = false;
  let i = 0;
  for (const char of source) {
    const at = i;
    i += char.length;
    if (/\s/.test(char)) {
      if (!inSpace) { folded += ' '; map.push(at); }
      inSpace = true;
      continue;
    }
    const letters = foldLetters(char);
    if (!letters) continue; // a combining mark of the letter before it
    inSpace = false;
    for (let k = 0; k < letters.length; k++) map.push(at);
    folded += letters;
  }
  map.push(source.length);
  return { folded, map };
}

/**
 * The words and phrases a query asks for, folded, without duplicates. A quote
 * still open is a phrase being typed. « » and the curly quotes count as quotes.
 * @param {string} query
 * @returns {string[]}
 */
function parseQuery(query) {
  const text = fold(String(query == null ? '' : query).replace(/[\u00ab\u00bb\u201c\u201d\u201e]/g, '"'));
  const terms = [];
  text.split('"').forEach((part, i) => {
    const wanted = i % 2 ? [part.trim()] : part.split(' ');
    for (const term of wanted) if (term && !terms.includes(term)) terms.push(term);
  });
  return terms;
}

/**
 * Whether a query is worth running: one letter alone is in every message. Not
 * so for a script that writes a word in one character.
 * @param {string[]} terms from parseQuery()
 */
function isSearchable(terms) {
  return terms.some((term) => term.length > 1 || NON_ASCII_RE.test(term));
}

/** Whether a folded text holds every term. */
function matchesAll(folded, terms) {
  for (const term of terms) if (!folded.includes(term)) return false;
  return terms.length > 0;
}

/** Where the terms are in a folded text, in order, overlaps merged. */
function rangesOf(folded, terms) {
  const found = [];
  for (const term of terms) {
    for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + term.length)) {
      found.push([at, at + term.length]);
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const range of found) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range.slice());
  }
  return merged;
}

/**
 * The shortest stretch of a folded text that holds every term.
 * @returns {{ start: number, end: number }|null} null when a term is missing
 */
function tightestSpan(folded, terms) {
  const hits = [];
  for (let t = 0; t < terms.length; t++) {
    let at = folded.indexOf(terms[t]);
    if (at === -1) return null;
    // Bounded: a word repeated thousands of times is no better placed for it
    for (let n = 0; at !== -1 && n < 500; n++) {
      hits.push({ t, start: at, end: at + terms[t].length });
      at = folded.indexOf(terms[t], at + terms[t].length);
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const seen = new Array(terms.length).fill(0);
  let missing = terms.length;
  let best = null;
  let from = 0;
  for (const hit of hits) {
    if (seen[hit.t]++ === 0) missing--;
    while (missing === 0) {
      const first = hits[from];
      let end = 0;
      for (let k = from; hits[k] !== hit; k++) end = Math.max(end, hits[k].end);
      end = Math.max(end, hit.end);
      if (!best || end - first.start < best.end - best.start) best = { start: first.start, end };
      if (--seen[first.t] === 0) missing++;
      from++;
    }
  }
  return best;
}

/** The end in `text` of the character at `at`, its combining marks included. */
function endOfChar(text, at) {
  let end = at + (text.codePointAt(at) > 0xffff ? 2 : 1);
  while (end < text.length && /[\u0300-\u036f]/.test(text[end])) end++;
  return end;
}

/**
 * The terms in a text, as ranges of the text itself (not of its folded form).
 * @param {string} text
 * @param {string[]} terms
 * @returns {Array<[number, number]>}
 */
function findRanges(text, terms) {
  const { folded, map } = foldWithMap(text);
  return rangesOf(folded, terms).map(([start, end]) => [map[start], endOfChar(text, map[end - 1])]);
}

/** Move a cut on to the next space within `reach`, so no word is cut in half. */
function toWordEdge(folded, at, reach) {
  if (at <= 0) return 0;
  const space = folded.indexOf(' ', at);
  if (space !== -1 && space - at <= reach) return space;
  return space === -1 && folded.length - at <= reach ? folded.length : at;
}

/**
 * The passage of a text around where its terms are closest together, cut into
 * plain and matching parts. Plain data: the caller escapes each part and marks
 * the matching ones, so nothing in the text is ever read as markup.
 *
 * @param {string} text
 * @param {string[]} terms
 * @param {{ before?: number, length?: number }} [opts]
 * @returns {Array<{ text: string, hit: boolean }>}
 */
function excerptOf(text, terms, { before = 70, length = 240 } = {}) {
  const { folded, map } = foldWithMap(text);
  const span = tightestSpan(folded, terms) || { start: 0, end: 0 };
  let start = toWordEdge(folded, span.start - before, 20);
  if (folded[start] === ' ') start++;
  if (start > span.start) start = span.start;
  const end = toWordEdge(folded, Math.min(folded.length, start + length), 20);

  const parts = [];
  const push = (from, to, hit) => {
    if (to <= from) return;
    const slice = text.slice(from, to).replace(/\s+/g, ' ');
    if (slice) parts.push({ text: slice, hit });
  };
  let at = map[start];
  if (start > 0) parts.push({ text: '\u2026', hit: false });
  for (const [s, e] of rangesOf(folded, terms)) {
    if (e <= start) continue;
    if (s >= end) break;
    const from = map[Math.max(s, start)];
    const to = endOfChar(text, map[Math.min(e, end) - 1]);
    push(at, from, false);
    push(from, to, true);
    at = to;
  }
  push(at, map[end], false);
  if (end < folded.length) parts.push({ text: '\u2026', hit: false });
  return parts;
}

module.exports = { fold, foldWithMap, parseQuery, isSearchable, matchesAll, rangesOf, tightestSpan, findRanges, excerptOf };
