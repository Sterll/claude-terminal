/**
 * Images attached to an answer: to a question, to an action the user was asked
 * to take, or to the reason they turn a plan or a tool call down.
 *
 * Pasted into an answer field, dropped on the card, or picked with the button
 * beside the field. A question card keeps each question's apart. They are kept
 * here until the card is answered; how they reach the session is in
 * src/shared/question-images.js.
 *
 * Reads are asynchronous, so a slot is reserved when a read starts (a batch
 * would otherwise pass the cap whole) and `ready()` tells the card when they
 * have all landed: Enter right after a paste must not send the answer without
 * its image.
 */

'use strict';

const { escapeHtml } = require('../../../utils');
const { t } = require('../../../i18n');
const { classifyFile, formatBytes, MAX_IMAGE_BYTES } = require('../../../utils/attachments');
const { MAX_QUESTION_IMAGES, readTaggedAnswer } = require('../../../../shared/question-images');

const MEDIA_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** The type the browser gave, else the one its extension says (classifyFile takes both). */
function mediaTypeOf(file) {
  return file.type || MEDIA_TYPES[String(file.name || '').split('.').pop().toLowerCase()] || 'image/png';
}

/**
 * An answer field that takes images: the input, its button and the strip of
 * what is attached. The element around it is what createQuestionImages() takes.
 */
function imageFieldHtml(inputClass, placeholder) {
  const label = escapeHtml(t('chat.questionAttachImage'));
  return `<div class="chat-question-field">
    <input type="text" class="${inputClass}" placeholder="${escapeHtml(placeholder)}" />
    <button type="button" class="chat-question-attach" title="${label}" aria-label="${label}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
    </button>
    <input type="file" class="chat-question-file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden />
  </div>
  <div class="chat-question-thumbs" hidden></div>`;
}

/**
 * @param {object} deps
 * @param {HTMLElement} deps.card the card, drawn
 * @param {HTMLElement[]} deps.groups what holds each imageFieldHtml(), in the
 *   order their images are numbered
 * @param {() => HTMLElement|null|undefined} deps.activeGroup the one a drop
 *   goes to; none, and the drop is the composer's
 * @param {() => void} [deps.onDrop] a drop the card took, which the chat's own
 *   drop zone never hears about
 */
function createQuestionImages({ card, groups, activeGroup, onDrop }) {
  /** One list per field, by its place in `groups`. */
  const byStep = new Map();
  const reads = new Set();

  const listOf = (step) => {
    if (!byStep.has(step)) byStep.set(step, []);
    return byStep.get(step);
  };
  const stepOf = (group) => groups.indexOf(group);
  const fieldOf = (group) => group.querySelector('.chat-question-field > input[type="text"]');
  const total = () => [...byStep.values()].reduce((sum, list) => sum + list.length, 0);

  function warn(message, type = 'warning') {
    require('../Toast').showToast({ message, type });
  }

  function draw(group) {
    const strip = group.querySelector('.chat-question-thumbs');
    const list = listOf(stepOf(group));
    strip.hidden = !list.length;
    strip.innerHTML = list.map((image, i) => `
      <div class="chat-image-thumb">
        <img src="${escapeHtml(image.dataUrl)}" alt="${escapeHtml(image.name)}" />
        <button type="button" class="chat-image-remove" data-index="${i}" title="${escapeHtml(t('common.remove'))}">&times;</button>
      </div>`).join('');
  }

  function add(group, files) {
    for (const file of files) {
      const name = file.name || '';
      if (classifyFile(file) !== 'image') {
        warn(t('chat.questionImagesOnly', { name }));
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        warn(t('chat.attachTooLarge', { name, max: formatBytes(MAX_IMAGE_BYTES) }));
        continue;
      }
      if (total() + reads.size >= MAX_QUESTION_IMAGES) {
        warn(t('chat.attachTooMany', { max: MAX_QUESTION_IMAGES }));
        return;
      }
      const read = new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          const mediaType = mediaTypeOf(file);
          const base64 = String(reader.result).split(',')[1] || '';
          listOf(stepOf(group)).push({ base64, mediaType, name, dataUrl: `data:${mediaType};base64,${base64}` });
          draw(group);
          resolve();
        };
        reader.onerror = () => {
          warn(t('chat.attachReadFailed', { name }), 'error');
          resolve();
        };
        reader.readAsDataURL(file);
      });
      reads.add(read);
      read.then(() => reads.delete(read));
    }
  }

  for (const group of groups) {
    const field = fieldOf(group);
    const picker = group.querySelector('.chat-question-file');

    group.querySelector('.chat-question-attach').addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      add(group, [...picker.files]);
      picker.value = '';
      field.focus();
    });
    field.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.items || [])]
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      add(group, files);
    });
    group.querySelector('.chat-question-thumbs').addEventListener('click', (e) => {
      const remove = e.target.closest('.chat-image-remove');
      if (!remove) return;
      listOf(stepOf(group)).splice(Number(remove.dataset.index), 1);
      draw(group);
      field.focus();
    });
  }

  // Files dropped on an open card go with its answer. Anything else dropped
  // there (a path from the file explorer) still goes to the composer.
  card.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    const group = activeGroup();
    if (!files.length || !group || card.classList.contains('resolved')) return;
    e.preventDefault();
    e.stopPropagation();
    onDrop?.();
    add(group, files);
    fieldOf(group).focus();
  });

  /** Images made for a field rather than attached by hand, in place of the last ones from that source. */
  function put(group, source, images) {
    const list = listOf(stepOf(group));
    list.splice(0, list.length, ...list.filter((image) => image.source !== source));
    const room = MAX_QUESTION_IMAGES - total() - reads.size;
    if (images.length > room) warn(t('chat.attachTooMany', { max: MAX_QUESTION_IMAGES }));
    list.push(...images.slice(0, Math.max(0, room)).map((image) => ({ ...image, source })));
    draw(group);
  }

  return {
    put,
    /** Null when every image has landed, else a promise for when they have. */
    ready: () => (reads.size ? Promise.all([...reads]) : null),
    count: (step) => listOf(step).length,
    /** How many images the questions before this one carry. */
    countBefore: (step) => [...byStep].reduce((sum, [s, list]) => sum + (s < step ? list.length : 0), 0),
    /** Every image of the card, in the order the answers number them. */
    all: () => [...byStep].sort(([a], [b]) => a - b).flatMap(([, list]) => list),
  };
}

/** Images under an answer, with the classes the lightbox opens. */
function answerImagesHtml(images) {
  if (!images?.length) return '';
  return `<div class="chat-msg-images chat-qa-images">${images.map((image) =>
    `<img src="${escapeHtml(`data:${image.mediaType || 'image/png'};base64,${image.base64}`)}" alt="" class="chat-msg-image" />`).join('')}</div>`;
}

/**
 * One answered question of a settled card: the answer without its tags, and
 * the images they name under it.
 *
 * @param {string|string[]} answer
 * @param {Array<{ base64: string, mediaType: string }>} [images] the card's
 * @returns {{ text: string, imagesHtml: string }}
 */
function answerParts(answer, images) {
  const read = readTaggedAnswer(Array.isArray(answer) ? answer.join(', ') : String(answer ?? ''), images);
  return { text: read.text, imagesHtml: answerImagesHtml(read.images) };
}

module.exports = { createQuestionImages, imageFieldHtml, answerImagesHtml, answerParts };
