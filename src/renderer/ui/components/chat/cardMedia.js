/**
 * The images and videos a question card is about, shown on the card.
 *
 * "Is the swing in out/slash_v3.mp4 right?" used to send the user looking for
 * the file in a folder, then back to describe what they had seen. The names are
 * read from the question and its options (shared/media-names.js), the files are
 * found where the session left them, and a name without a file shows nothing.
 *
 * Each can be annotated (chat/mediaReview.js). The notes join the answer of the
 * question they were made under: their text with it, their pictures among the
 * images attached to it.
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const { mediaNames, mediaKind } = require('../../../../shared/media-names');
const { emptyReview } = require('./mediaReview');

/** Per question: past this the card is a gallery, and the question is gone. */
const MAX_SHOWN = 6;

const PENCIL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l4-1L19 8l-3-3L5 16z"/><path d="M14 7l3 3"/></svg>';

const notesLabel = (count) => t(count > 1 ? 'chat.mediaNotesMany' : 'chat.mediaNotesOne', { count });

/**
 * @param {object} deps
 * @param {(names: string[]) => Promise<Array<{ name: string, url: string }>>} deps.locate
 *   those of the names that are files, in any order
 * @param {{ open: (media: object) => void }} deps.review
 * @param {(card: HTMLElement) => void} deps.onDrawn a card grew
 */
function createCardMedia({ locate, review, onDrawn }) {
  /** Question group -> name -> what the notes on it say. Gone with the card's body. */
  const notes = new WeakMap();

  function figureFor({ name, url }, group, images) {
    const kind = mediaKind(name);
    const state = emptyReview();
    const figure = document.createElement('figure');
    figure.className = `chat-media-item ${kind}`;
    figure.innerHTML = `${kind === 'video' ? '<video controls loop playsinline preload="metadata"></video>' : `<img alt="" title="${escapeHtml(t('chat.mediaAnnotate'))}">`}
      <figcaption>
        <span class="chat-media-name" title="${escapeHtml(name)}">${escapeHtml(name.split(/[\\/]/).pop())}</span>
        <button type="button" class="chat-media-annotate">${PENCIL}<span>${escapeHtml(t('chat.mediaAnnotate'))}</span></button>
      </figcaption>`;
    const media = figure.firstElementChild;
    const button = figure.querySelector('.chat-media-annotate');

    function annotate() {
      const startAt = kind === 'video' ? media.currentTime : 0;
      if (kind === 'video') media.pause();
      review.open({
        url, name, kind, state, startAt,
        submitLabel: t('chat.mediaToAnswer'),
        submitOnClose: true,
        onSubmit({ text, images: pictures, count }) {
          if (!group.isConnected) return; // answered from elsewhere meanwhile
          const said = notes.get(group) || new Map();
          if (text) said.set(name, text); else said.delete(name);
          notes.set(group, said);
          images.put(group, name, pictures);
          button.classList.toggle('noted', count > 0);
          button.lastElementChild.textContent = count ? notesLabel(count) : t('chat.mediaAnnotate');
        },
      });
    }
    button.addEventListener('click', annotate);
    if (kind === 'image') media.addEventListener('click', annotate);
    media.addEventListener('error', () => {
      const strip = figure.parentElement;
      figure.remove();
      if (strip && !strip.childElementCount) strip.remove();
    });
    media.src = url;
    return figure;
  }

  /**
   * @param {HTMLElement} card
   * @param {HTMLElement[]} groups one per question
   * @param {Array<{ question: string, options?: Array<{ label: string, description?: string }> }>} questions
   * @param {{ put: (group: HTMLElement, source: string, images: object[]) => void }} images the card's (chat/questionImages.js)
   */
  async function attach(card, groups, questions, images) {
    const named = questions.map((q) => mediaNames([q.question, ...(q.options || []).flatMap((o) => [o.label, o.description])].filter(Boolean).join('\n')).slice(0, MAX_SHOWN));
    const names = [...new Set(named.flat())];
    if (!names.length) return;
    const found = new Map((await locate(names)).map((file) => [file.name, file]));
    groups.forEach((group, i) => {
      const files = (named[i] || []).map((name) => found.get(name)).filter(Boolean);
      if (!files.length || !group.isConnected) return;
      const strip = document.createElement('div');
      strip.className = `chat-question-media${files.length === 1 ? ' single' : ''}`;
      strip.append(...files.map((file) => figureFor(file, group, images)));
      group.querySelector('.chat-question-text').after(strip);
    });
    if (card.isConnected && found.size) onDrawn(card);
  }

  return {
    attach,
    /** What the notes made under a question say, or ''. */
    notesOf: (group) => [...(notes.get(group)?.values() || [])].join('\n\n'),
  };
}

module.exports = { createCardMedia };
