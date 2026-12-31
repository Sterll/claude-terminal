/**
 * Opens the card of each image Claude reads, so the image shows without a
 * click (setting `chatOpenReadImages`, off by default).
 *
 * A live Read opens when it answers. One replayed from the transcript opens
 * when it comes near the screen: its image is found by walking the transcript
 * back from its end, too much to do at once for every image of a long session.
 */

const { isImageFile } = require('./toolImages');

/** @param {HTMLElement} card */
function isImageRead(card) {
  if (card.dataset.toolName !== 'Read' || card.dataset.toolDone !== 'done') return false;
  try {
    return isImageFile(JSON.parse(card.dataset.toolInput || '{}').file_path);
  } catch {
    return false;
  }
}

/**
 * @param {object} deps
 * @param {HTMLElement} deps.root the scrolling transcript
 * @param {() => boolean} deps.enabled
 * @param {(card: HTMLElement, images?: string[]) => void} deps.open opens a card that is closed
 * @param {(group: HTMLElement) => void} deps.openGroup unfolds the group a card is in
 */
function createReadImages({ root, enabled, open, openGroup }) {
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        observer.unobserve(target);
        openOnce(target);
      }
    }, { root, rootMargin: '600px 0px' })
    : null;

  /** Content already there means the user opened the card, and maybe closed it. */
  function openOnce(card, images) {
    if (enabled() && !card.querySelector('.chat-tool-content')) open(card, images);
  }

  function unfold(card) {
    const group = card.closest('.chat-tool-group');
    if (group) openGroup(group);
  }

  /** A Read that just answered, with the images of its result. */
  function show(card, images) {
    if (!enabled() || !isImageRead(card)) return;
    unfold(card);
    openOnce(card, images);
  }

  /** A Read drawn from the transcript. */
  function showWhenSeen(card) {
    if (!enabled() || !isImageRead(card)) return;
    // A card in a folded group has no place on screen, so it would never be seen
    unfold(card);
    if (observer) observer.observe(card);
    else openOnce(card);
  }

  /** A group just made around a card: it must not hide the image shown there. */
  function keepShown(card) {
    if (enabled() && isImageRead(card)) unfold(card);
  }

  return { show, showWhenSeen, keepShown, destroy: () => observer?.disconnect() };
}

module.exports = { createReadImages };
