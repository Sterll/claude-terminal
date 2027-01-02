/**
 * Find-in-conversation: the Ctrl+F bar over the transcript.
 *
 * Highlights by wrapping matched text nodes in <mark> and unwrapping them on
 * clear, rather than re-rendering anything — the transcript holds live tool
 * cards, listeners and streaming nodes that a re-render would destroy.
 *
 * Two things it has to cooperate with. It walks the *mounted* tree, so the
 * transcript pruner is suspended and fully mounted for the bar's whole
 * lifetime, or matches in older messages would silently not exist. And
 * streaming can replace message nodes underneath it, detaching the marks it
 * holds, so navigation re-runs the search when it notices a stale hit.
 *
 * Matches inside collapsed tool cards and hidden panels are skipped: they
 * cannot be scrolled to, so counting them would only inflate the counter.
 *
 * It is also where a result of the search across conversations lands
 * (ui/components/ConversationSearch.js). That search matches words, in any
 * order and whatever their accents, where this bar looks for what was typed as
 * it was typed, so reveal() marks each word in the messages that hold them all
 * and goes to the message that was picked, pulling older history in until it is
 * there. Typing in the bar makes it the plain find bar again.
 */

const { t } = require('../../../i18n');
const { fold, findRanges, matchesAll, parseQuery } = require('../../../../shared/text-search');

// Pages of older history reveal() pulls in at most, doubling each time: with
// the page already there, the last 3200 messages. Everything pulled stays
// mounted while the bar is open, and a longer way up is one the user can
// choose to take by scrolling.
const REVEAL_PAGES = [1, 2, 4];
// A resumed conversation is read and drawn before there is anything to find in
const HISTORY_WAIT_MS = 20000;
/** What a message says, as compared with an excerpt of it: markdown marks are not drawn. */
const spoken = (text) => fold(fold(text).replace(/[`*_#>|~]/g, ''));

/**
 * @param {object} deps
 * @param {HTMLElement} deps.chatView      the whole pane, for scoping Ctrl+F
 * @param {HTMLElement} deps.messagesEl    the transcript being searched
 * @param {HTMLElement} deps.tabbarEl      to reveal the transcript if hidden
 * @param {() => HTMLElement} deps.getInputEl  composer, to hand focus back
 * @param {() => object} deps.getPruner    read late: the pruner is built after
 *                                         this, since it needs the scroll state
 * @param {() => ({ ready: Promise<void>, older: (pages: number) => Promise<boolean> }|null)} [deps.getHistory]
 *   the resumed conversation's pager: `ready` once its first page is drawn,
 *   `older` pulls more in and says whether there was any
 * @param {() => void} [deps.onJump]  the bar is about to take the reader to a
 *   match. The marks it just put in, or a page of history, changed the layout,
 *   and the chat reads a scroll in a new layout as its own: unless told, it
 *   goes back to following the last message.
 */
function createTranscriptSearch({ chatView, messagesEl, tabbarEl, getInputEl, getPruner, getHistory = () => null, onJump = () => {} }) {
  const searchBarEl = chatView.querySelector('.chat-search');
  const searchInputEl = chatView.querySelector('.chat-search-input');
  const searchCountEl = chatView.querySelector('.chat-search-count');
  const searchPrevBtn = chatView.querySelector('.chat-search-prev');
  const searchNextBtn = chatView.querySelector('.chat-search-next');
  const searchCloseBtn = chatView.querySelector('.chat-search-close');
  const searchOpenBtn = chatView.querySelector('.chat-search-btn');
// Tags whose text is never user-visible prose, so never worth highlighting.
const SEARCH_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SVG', 'CANVAS']);
const SEARCH_MAX_HITS = 500;

let searchHits = [];
let searchHitIndex = -1;
let searchDebounceTimer = null;
let searchLastQuery = '';
// What reveal() was asked for, until the user types in the bar or closes it
let passage = null;
// Assigned once the scroll state exists (it needs userHasScrolled); only
// user-triggered paths run before that, and they all guard with ?.
let transcriptPruner = null;

function clearSearchHighlights() {
  for (const mark of messagesEl.querySelectorAll('mark.chat-search-hit')) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent), mark);
    parent.normalize();
  }
  searchHits = [];
  searchHitIndex = -1;
}

// Collapsed tool cards and hidden panels hold text we can never scroll to,
// so matches inside them would only inflate the counter.
function isSearchableElement(el, cache) {
  if (!el || el === messagesEl) return true;
  const cached = cache.get(el);
  if (cached !== undefined) return cached;
  let ok = true;
  if (SEARCH_SKIP_TAGS.has(el.tagName.toUpperCase()) || el.hasAttribute('hidden')) {
    ok = false;
  } else if (el.offsetParent === null) {
    ok = false;
  } else {
    ok = isSearchableElement(el.parentElement, cache);
  }
  cache.set(el, ok);
  return ok;
}

function wrapSearchMatches(textNode, needle) {
  const marks = [];
  let current = textNode;
  for (;;) {
    const idx = current.nodeValue.toLowerCase().indexOf(needle);
    if (idx === -1) break;
    const matchNode = current.splitText(idx);
    const tail = matchNode.splitText(needle.length);
    const mark = document.createElement('mark');
    mark.className = 'chat-search-hit';
    matchNode.parentNode.replaceChild(mark, matchNode);
    mark.appendChild(matchNode);
    marks.push(mark);
    current = tail;
  }
  return marks;
}

/** The message a passage is in, when it is drawn: by its id, else by its words. */
function passageElement({ uuid, near }) {
  if (/^[\w-]+$/.test(uuid || '')) {
    const el = messagesEl.querySelector(`[data-message-uuid="${uuid}"], [data-prompt-uuid="${uuid}"], [data-sdk-uuids~="${uuid}"]`);
    if (el) return el.closest('.chat-msg') || el;
  }
  if (!near) return null;
  const messages = messagesEl.querySelectorAll('.chat-msg, .chat-question-card');
  for (let i = messages.length - 1; i >= 0; i--) {
    if (spoken(messages[i].textContent).includes(near)) return messages[i];
  }
  return null;
}

/** Mark every word of the passage's search in the messages that hold them all. */
function markPassage({ terms, target }) {
  const visibilityCache = new Map();
  for (const message of messagesEl.querySelectorAll('.chat-msg, .chat-question-card')) {
    if (message !== target && !matchesAll(fold(message.textContent), terms)) continue;
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const ranges = findRanges(node.nodeValue || '', terms);
      if (!ranges.length || !isSearchableElement(node.parentElement, visibilityCache)) continue;
      const marks = [];
      // From the end, so the offsets before stay true
      for (const [start, end] of ranges.reverse()) {
        const match = node.splitText(start);
        match.splitText(end - start);
        const mark = document.createElement('mark');
        mark.className = 'chat-search-hit';
        match.parentNode.replaceChild(mark, match);
        mark.appendChild(match);
        marks.unshift(mark);
      }
      searchHits.push(...marks);
    }
    if (searchHits.length >= SEARCH_MAX_HITS) break;
  }
}

/**
 * Open the bar on a passage found by the search across conversations.
 * @param {{ query: string, uuid?: string, near?: string }} wanted
 *   near: some of the passage's own text, to find it by when its id is not on
 *   the message (one sent in this tab, one that came in during a turn)
 * @returns {Promise<boolean>} whether the passage is on screen
 */
async function reveal({ query, uuid = '', near = '' }) {
  const mine = { query, uuid, near: spoken(near).trim(), terms: parseQuery(query), target: null };
  if (!mine.terms.length) return false;
  showBar();
  passage = mine;
  searchInputEl.value = query;
  searchLastQuery = query;
  searchInputEl.focus();
  const current = () => passage === mine && !searchBarEl.hidden;

  const history = getHistory();
  if (history) {
    searchCountEl.textContent = t('conversationSearch.loading');
    let timer;
    await Promise.race([history.ready, new Promise((resolve) => { timer = setTimeout(resolve, HISTORY_WAIT_MS); })]);
    clearTimeout(timer);
  }
  for (let step = 0; current(); step++) {
    mine.target = passageElement(mine);
    if (mine.target || !history || step >= REVEAL_PAGES.length) break;
    searchCountEl.textContent = t('conversationSearch.loading');
    if (!await history.older(REVEAL_PAGES[step])) break;
  }
  if (!current()) return false;
  runSearch(query);
  // A tab just opened gives the focus to its composer. It comes back here, for
  // Enter to go on to the next match, unless a message is being written there.
  const composer = getInputEl();
  if (composer && !(composer.value ?? composer.textContent ?? '').trim()) searchInputEl.focus();
  return Boolean(mine.target);
}

/** The marks of a passage, and where to go first. */
function runPassageSearch({ keepIndex, previousIndex }) {
  if (passage.target && !passage.target.isConnected) passage.target = passageElement(passage);
  const { target } = passage;
  markPassage(passage);
  searchBarEl.classList.toggle('no-results', searchHits.length === 0 && !target);
  if (!target && !keepIndex) {
    // Further up than what is loaded: the bar says so rather than landing
    // somewhere else. The arrows still go through the matches that are.
    searchCountEl.textContent = t('conversationSearch.notLoaded');
    return;
  }
  if (!searchHits.length) {
    searchCountEl.textContent = '';
    onJump();
    target?.scrollIntoView({ block: 'center' });
    return;
  }
  const inTarget = searchHits.findIndex((mark) => target?.contains(mark));
  const index = keepIndex && previousIndex >= 0 ? Math.min(previousIndex, searchHits.length - 1) : Math.max(0, inTarget);
  focusSearchHit(index, { scroll: !keepIndex, smooth: false });
}

function runSearch(query, { keepIndex = false } = {}) {
  const previousIndex = searchHitIndex;
  clearSearchHighlights();
  searchLastQuery = query;
  if (passage) { runPassageSearch({ keepIndex, previousIndex }); return; }
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) {
    searchCountEl.textContent = '';
    searchBarEl.classList.remove('no-results');
    return;
  }

  const visibilityCache = new Map();
  const walker = document.createTreeWalker(messagesEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(needle)) return NodeFilter.FILTER_REJECT;
      return isSearchableElement(node.parentElement, visibilityCache)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    }
  });

  const targets = [];
  let node;
  while ((node = walker.nextNode())) targets.push(node);

  for (const target of targets) {
    searchHits.push(...wrapSearchMatches(target, needle));
    if (searchHits.length >= SEARCH_MAX_HITS) break;
  }

  searchBarEl.classList.toggle('no-results', searchHits.length === 0);
  if (!searchHits.length) {
    searchCountEl.textContent = t('chat.searchNoResults') || 'No results';
    return;
  }
  const nextIndex = keepIndex && previousIndex >= 0
    ? Math.min(previousIndex, searchHits.length - 1)
    : 0;
  focusSearchHit(nextIndex, { scroll: !keepIndex });
}

function focusSearchHit(index, { scroll = true, smooth = true } = {}) {
  if (!searchHits.length) return;
  searchHits[searchHitIndex]?.classList.remove('current');
  searchHitIndex = (index + searchHits.length) % searchHits.length;
  const hit = searchHits[searchHitIndex];
  hit.classList.add('current');
  if (scroll) {
    onJump();
    hit.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
  }
  const total = searchHits.length >= SEARCH_MAX_HITS ? `${SEARCH_MAX_HITS}+` : `${searchHits.length}`;
  searchCountEl.textContent = `${searchHitIndex + 1}/${total}`;
}

function navigateSearch(forward) {
  // Streaming can replace message nodes under us, detaching the marks we hold.
  if (searchHits.length && searchHits.some(h => !h.isConnected)) {
    runSearch(searchLastQuery, { keepIndex: true });
    if (!searchHits.length) return;
  }
  if (!searchHits.length) return;
  focusSearchHit(searchHitIndex + (forward ? 1 : -1));
}

function showBar() {
  // The Changes tab hides the transcript, so there would be nothing to match against.
  if (messagesEl.hidden) tabbarEl.querySelector('.chat-tab[data-tab="conversation"]')?.click();
  // Search walks the mounted DOM — bring the pruned entries back for its
  // whole lifetime, or matches in older messages would silently vanish.
  getPruner()?.suspend();
  getPruner()?.mountAll();
  searchBarEl.hidden = false;
}

function openSearch() {
  showBar();
  // Seed with the current selection so "select then Ctrl+F" works like a browser.
  const selected = String(window.getSelection() || '').trim();
  if (selected && selected.length <= 100 && messagesEl.contains(window.getSelection()?.anchorNode || null)) {
    searchInputEl.value = selected;
    runSearch(selected);
  } else if (searchInputEl.value.trim()) {
    runSearch(searchInputEl.value);
  }
  searchInputEl.focus();
  searchInputEl.select();
}

function closeSearch({ refocusInput = true } = {}) {
  if (searchBarEl.hidden) return;
  clearTimeout(searchDebounceTimer);
  clearSearchHighlights();
  // Its words are not a text to look for as it is: the bar reopens empty
  if (passage) searchInputEl.value = '';
  passage = null;
  searchBarEl.hidden = true;
  searchBarEl.classList.remove('no-results');
  searchCountEl.textContent = '';
  getPruner()?.resume();
  if (refocusInput) getInputEl()?.focus();
}

searchInputEl.addEventListener('input', () => {
  passage = null;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => runSearch(searchInputEl.value), 180);
});

searchInputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (searchInputEl.value !== searchLastQuery) {
      clearTimeout(searchDebounceTimer);
      runSearch(searchInputEl.value);
      return;
    }
    navigateSearch(!e.shiftKey);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeSearch();
  }
});

searchPrevBtn.addEventListener('click', () => navigateSearch(false));
searchNextBtn.addEventListener('click', () => navigateSearch(true));
searchCloseBtn.addEventListener('click', () => closeSearch());
searchOpenBtn.addEventListener('click', () => {
  if (searchBarEl.hidden) openSearch(); else closeSearch();
});

// Only the visible chat view claims Ctrl+F; hidden tabs keep display:none wrappers.
function _onSearchShortcut(e) {
  // With Shift it is the search across every conversation (ConversationSearch.js)
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f' || e.altKey || e.shiftKey) return;
  if (!chatView.isConnected || chatView.offsetParent === null) return;
  const active = document.activeElement;
  if (active && active !== document.body && !chatView.contains(active)) return;
  e.preventDefault();
  e.stopPropagation();
  openSearch();
}
document.addEventListener('keydown', _onSearchShortcut, true);
  function destroy() {
    clearTimeout(searchDebounceTimer);
    document.removeEventListener('keydown', _onSearchShortcut, true);
  }

  return { open: openSearch, close: closeSearch, reveal, destroy };
}

module.exports = { createTranscriptSearch };
