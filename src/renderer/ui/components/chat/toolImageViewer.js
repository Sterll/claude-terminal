/**
 * What the images of a tool's output do once drawn (chat/toolImages.js): one
 * whose file does not load is read back from the transcript, a click opens the
 * lightbox, and so does a click on an image path.
 *
 * Bound to a root rather than to each image: output is drawn and dropped as
 * cards open and close, and `error` reaches a capturing listener although it
 * does not bubble. An element holding a result says whose with
 * `data-tool-use-id`, and `data-agent-call-id` when a subagent made the call.
 */

const { t } = require('../../../i18n');
const { imageDataUrl } = require('./toolImages');

/**
 * @param {object} deps
 * @param {HTMLElement} deps.root
 * @param {string} deps.holders selector of the elements that hold a result
 * @param {{ open: (srcs: string[], index: number, paths?: string[]) => void }} deps.lightbox
 * @param {(which: { toolUseId: string, agentCallId?: string, index: number }) => Promise<{ base64: string, mediaType: string }|null>} deps.loadImage
 * @param {(path: string) => Promise<string>} deps.urlOf the URL of an image path, rejects when its machine does not give it
 */
function createToolImageViewer({ root, holders, lightbox, loadImage, urlOf }) {
  let destroyed = false;

  /** An image nothing can show. Its path stays when a tool said it was here. */
  function drop(wrap) {
    if (!wrap?.dataset.imageSource) {
      wrap?.remove();
      return;
    }
    const path = document.createElement('div');
    path.className = 'chat-tool-content-path';
    path.textContent = wrap.dataset.imageSource;
    wrap.replaceWith(path);
  }

  /** The transcript still holds what Claude was shown; the file, if there is one, comes after. */
  async function recover(holder, wrap, img) {
    const tried = wrap.dataset.recovered;
    if (tried === 'file' || (tried && !wrap.dataset.fallbackSrc)) {
      drop(wrap);
      return;
    }
    let url = null;
    if (!tried) {
      wrap.dataset.recovered = 'transcript';
      wrap.hidden = true;
      const image = await loadImage({
        toolUseId: holder.dataset.toolUseId,
        agentCallId: holder.dataset.agentCallId,
        index: Number(wrap.dataset.imageIndex) || 0,
      }).catch(() => null);
      url = image && imageDataUrl(image.base64, image.mediaType);
      if (!wrap.isConnected) return;
    }
    if (!url && wrap.dataset.fallbackSrc) {
      wrap.dataset.recovered = 'file';
      url = wrap.dataset.fallbackSrc;
    }
    if (!url) {
      drop(wrap);
      return;
    }
    wrap.hidden = false; // before the src: a lazy image that is not displayed never loads
    img.src = url;
  }

  function onError(e) {
    const img = e.target;
    if (img?.tagName !== 'IMG' || !img.classList.contains('chat-inline-img')) return;
    const wrap = img.closest('.chat-inline-img-wrap');
    const holder = img.closest(holders);
    if (wrap && holder?.dataset.toolUseId) recover(holder, wrap, img);
    else drop(wrap);
  }

  /** Opens an image a tool's output names, or says it is not there. */
  async function openPath(path) {
    try {
      const url = await urlOf(path);
      await new Promise((resolve, reject) => {
        const probe = new Image();
        probe.onload = resolve;
        probe.onerror = reject;
        probe.src = url;
      });
      if (!destroyed) lightbox.open([url], 0, [path]);
    } catch {
      if (destroyed) return;
      const Toast = require('../Toast');
      Toast.showToast({ message: `${t('chat.fileNotFound')}: ${path}`, type: 'warning' });
    }
  }

  /**
   * To be called before whatever folds the card the image is in.
   * @returns {boolean} whether the click was on an image or a path to one
   */
  function handleClick(e) {
    // The wrapper counts too: it carries the border and the pointer cursor.
    const wrap = e.target.closest('.chat-inline-img-wrap');
    const img = e.target.closest('.chat-inline-img') || wrap?.querySelector('.chat-inline-img');
    if (img) {
      const all = [...(img.closest('.chat-inline-images')?.querySelectorAll('.chat-inline-img') || [img])];
      // The file of an image Claude read is the card's own path
      const pathOf = one => one.closest('.chat-inline-img-wrap')?.dataset.imageSource
        || one.closest('.chat-tool-content')?.querySelector('.chat-tool-content-path [data-file-path]')?.dataset.filePath || '';
      lightbox.open(all.map(one => one.src), Math.max(0, all.indexOf(img)), all.map(pathOf));
      return true;
    }
    const link = e.target.closest('.chat-image-link');
    if (link) openPath(link.dataset.imagePath);
    return !!link;
  }

  // A path is a span, so that it wraps like the text around it.
  function onKeydown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const link = e.target.closest?.('.chat-image-link');
    if (!link) return;
    e.preventDefault();
    e.stopPropagation();
    openPath(link.dataset.imagePath);
  }

  root.addEventListener('error', onError, true);
  root.addEventListener('keydown', onKeydown, true);

  function destroy() {
    destroyed = true;
    root.removeEventListener('error', onError, true);
    root.removeEventListener('keydown', onKeydown, true);
  }

  return { handleClick, destroy };
}

module.exports = { createToolImageViewer };
