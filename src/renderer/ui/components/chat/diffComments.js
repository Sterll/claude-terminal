/**
 * Review comments on the session's changes, sent to it in one message.
 *
 * Reading a diff used to end with retyping what was seen, file by file, in the
 * composer. Here a line is clicked, a comment is left on it, and the whole
 * review goes out at once, each comment with its file, its line and the line's
 * own text: the numbers are those of the edit, and the file may have moved on
 * since.
 *
 * The diffs themselves come and go (collapsed, redrawn when Claude edits again,
 * switched to side by side), so nothing is kept in them: a comment lives here,
 * under the spot it was left on, and paint() puts it back each time its diff is
 * drawn. That includes one still being typed, since a turn under way redraws the
 * panel under the reader's hands. A spot is a place in one hunk of one diff
 * (`data-at`, DiffRenderer), checked against the line's text: if the hunk no
 * longer says that, the comment is shown above the diff rather than beside the
 * wrong line.
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');

/** A quoted line long enough to recognise, short enough not to be the message. */
const MAX_QUOTE = 300;

/**
 * The review as the user's message.
 * @param {Array<{path: string, side: 'old'|'new', line: number, code: string, text: string}>} comments
 * @param {(path: string) => string} shortPath
 */
function reviewMessage(comments, shortPath) {
  const ordered = [...comments].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const parts = ordered.map((c) => {
    const where = `${shortPath(c.path)}:${c.line}${c.side === 'old' ? ` (${t('chat.reviewRemovedLine')})` : ''}`;
    const code = c.code.trim();
    const quote = code ? `\n> ${code.length > MAX_QUOTE ? `${code.slice(0, MAX_QUOTE)}…` : code}` : '';
    return `${where}${quote}\n${c.text.trim()}`;
  });
  return `${t('chat.reviewIntro')}\n\n${parts.join('\n\n')}`;
}

/** A path as the project's own files are named, when it is one of them. */
function projectRelative(path, root) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const file = norm(path);
  const base = norm(root);
  if (base && file.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return file.slice(base.length + 1);
  return file;
}

/**
 * @param {Object} deps
 * @param {HTMLElement} deps.panelEl - the Changes panel, which is redrawn at will
 * @param {(path: string) => string} deps.shortPath
 * @param {(text: string) => void} deps.send
 */
function createDiffComments({ panelEl, shortPath, send }) {
  /** `<path>\n<view>:<at>` -> { path, view, at, side, line, code, text, draft } ; `draft` is null once saved */
  const comments = new Map();
  const keyOf = (path, view, at) => `${path}\n${view}:${at}`;
  const saved = () => [...comments.values()].filter((c) => c.text);

  const lineEl = (diffEl, at) => diffEl.querySelector(`[data-at="${at}"]`);
  const codeOf = (el) => el?.querySelector('.dr-code')?.textContent ?? '';

  function boxFor(key, c, { detached = false } = {}) {
    const box = document.createElement('div');
    box.className = 'dr-comment';
    box.dataset.key = key;
    const where = detached ? `<div class="dr-comment-where">${escapeHtml(t('chat.reviewMoved', { line: c.line }))} <code>${escapeHtml(c.code.trim())}</code></div>` : '';
    if (c.draft == null) {
      box.innerHTML = `${where}<div class="dr-comment-text">${escapeHtml(c.text)}</div>
        <div class="dr-comment-actions">
          <button type="button" data-comment="edit">${escapeHtml(t('common.edit'))}</button>
          <button type="button" data-comment="delete">${escapeHtml(t('common.delete'))}</button>
        </div>`;
      return box;
    }
    box.classList.add('editing');
    box.innerHTML = `${where}<textarea rows="3" placeholder="${escapeHtml(t('chat.reviewPlaceholder'))}"></textarea>
      <div class="dr-comment-actions">
        <button type="button" class="primary" data-comment="save">${escapeHtml(t('chat.reviewAdd'))}</button>
        <button type="button" data-comment="cancel">${escapeHtml(t('common.cancel'))}</button>
      </div>`;
    box.querySelector('textarea').value = c.draft;
    return box;
  }

  function place(diffEl, key, c) {
    const el = lineEl(diffEl, c.at);
    const row = el?.closest('.dr-row');
    if (row && codeOf(el) === c.code) {
      // Under the comments the line already has: one spot each side in split view
      let after = row;
      while (after.nextElementSibling?.classList.contains('dr-comment')) after = after.nextElementSibling;
      const box = boxFor(key, c);
      after.after(box);
      return box;
    }
    const box = boxFor(key, c, { detached: true });
    diffEl.prepend(box);
    return box;
  }

  function drawBar() {
    panelEl.querySelector('.chat-review-bar')?.remove();
    const count = saved().length;
    if (!count || !panelEl.querySelector('.chat-changes-list')) return;
    const bar = document.createElement('div');
    bar.className = 'chat-review-bar';
    bar.innerHTML = `<span class="chat-review-count">${escapeHtml(t(count > 1 ? 'chat.reviewCountMany' : 'chat.reviewCountOne', { count }))}</span>
      <button type="button" data-review="discard">${escapeHtml(t('chat.reviewDiscard'))}</button>
      <button type="button" class="primary" data-review="send">${escapeHtml(t('chat.reviewSend'))}</button>`;
    panelEl.appendChild(bar);
  }

  /** Redraw one comment's box where it stands. */
  function redraw(key, { focus = false } = {}) {
    const box = [...panelEl.querySelectorAll('.dr-comment')].find((b) => b.dataset.key === key);
    const c = comments.get(key);
    if (!c) box?.remove();
    else if (box) {
      const next = boxFor(key, c, { detached: !!box.querySelector('.dr-comment-where') });
      box.replaceWith(next);
      if (focus) next.querySelector('textarea')?.focus();
    }
    drawBar();
  }

  function close(key) {
    const c = comments.get(key);
    if (!c) return;
    if (c.text) c.draft = null;
    else comments.delete(key);
    redraw(key);
  }

  function save(key) {
    const c = comments.get(key);
    const text = (c?.draft || '').trim();
    if (!c) return;
    if (text) Object.assign(c, { text, draft: null });
    else comments.delete(key);
    redraw(key);
  }

  function open(target) {
    const el = target.closest('[data-at]');
    const diffEl = target.closest('.chat-change-diff');
    const item = target.closest('.chat-change-item');
    if (!el || !diffEl || !item) return;
    const { path, diffMode: view = 'session' } = item.dataset;
    const key = keyOf(path, view, el.dataset.at);
    const known = comments.get(key);
    if (known) {
      if (known.draft == null) known.draft = known.text;
      redraw(key, { focus: true });
      return;
    }
    const [, side, line] = el.dataset.at.split('-');
    const c = { path, view, at: el.dataset.at, side: side === 'o' ? 'old' : 'new', line: Number(line), code: codeOf(el), text: '', draft: '' };
    comments.set(key, c);
    place(diffEl, key, c).querySelector('textarea').focus();
  }

  function sendAll() {
    const list = saved();
    if (!list.length) return;
    // A comment still open was not added: it stays, with the line it is on.
    for (const [key, c] of comments) if (c.text && c.draft == null) comments.delete(key);
    for (const c of comments.values()) c.text = '';
    panelEl.querySelectorAll('.dr-comment:not(.editing)').forEach((b) => b.remove());
    drawBar();
    send(reviewMessage(list, shortPath));
  }

  /** @returns {boolean} whether the click was this module's */
  function onClick(e) {
    const review = e.target.closest('[data-review]');
    if (review) {
      if (review.dataset.review === 'send') sendAll();
      else {
        comments.clear();
        panelEl.querySelectorAll('.dr-comment').forEach((b) => b.remove());
        drawBar();
      }
      return true;
    }
    const box = e.target.closest('.dr-comment');
    if (box) {
      const { key } = box.dataset;
      const c = comments.get(key);
      const action = e.target.closest('[data-comment]')?.dataset.comment;
      if (action === 'save') save(key);
      else if (action === 'cancel') close(key);
      else if (action === 'delete') { comments.delete(key); redraw(key); }
      else if (action === 'edit' && c) { c.draft = c.text; redraw(key, { focus: true }); }
      return true;
    }
    if (e.target.closest('.dr-ln, .dr-sign') && e.target.closest('.dr-diff--comments [data-at]')) {
      open(e.target);
      return true;
    }
    return false;
  }

  function onInput(e) {
    const c = comments.get(e.target.closest('.dr-comment')?.dataset.key);
    if (c && c.draft != null) c.draft = e.target.value;
  }

  /** @returns {boolean} whether the key was this module's */
  function onKeydown(e) {
    const box = e.target.closest?.('.dr-comment');
    if (!box) return false;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(box.dataset.key); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(box.dataset.key); }
    return true;
  }

  return {
    onClick,
    onInput,
    onKeydown,
    drawBar,
    /** Put a file's comments back into its diff, just drawn. */
    paint(diffEl, path, view = 'session') {
      for (const [key, c] of comments) {
        if (c.path === path && c.view === view) place(diffEl, key, c);
      }
    },
    /** What is being typed, so a redraw can give the caret back. */
    focused() {
      const el = document.activeElement;
      const box = el?.closest?.('.dr-comment.editing');
      if (!box || !panelEl.contains(box)) return null;
      return { key: box.dataset.key, start: el.selectionStart, end: el.selectionEnd };
    },
    refocus(at) {
      if (!at) return;
      const box = [...panelEl.querySelectorAll('.dr-comment.editing')].find((b) => b.dataset.key === at.key);
      const field = box?.querySelector('textarea');
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(at.start, at.end);
    },
    get count() { return saved().length; },
  };
}

module.exports = { createDiffComments, reviewMessage, projectRelative };
