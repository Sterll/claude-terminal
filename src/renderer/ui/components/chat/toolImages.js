/**
 * The images a tool's output names, whichever tool or MCP server wrote it.
 *
 * The CLI saves each image an MCP tool returns to a file and says where on a
 * line of its own, `[Image: source: <path>]`: that line is drawn as the image.
 * Any other image path in an output stays where it is and opens on click.
 *
 * Output is untrusted text. A path starting with two slashes is never
 * resolved: loading it would make Windows sign in to the server it names.
 */

const { escapeHtml } = require('../../../utils/dom');

const MARKER_RE = /^\[Image: source: (.+)\]\r?$/gm;
// Whole words, or a quoted run (the only way a path with spaces can be told
// apart). Each is tested on its own, so a megabyte on one line stays linear.
const WORD_RE = /"[^"\n]*"|[^\s"'`<>|*?()[\]{},;=]+/g;
const IMAGE_WORD_RE = /^(.*?\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif))(?::\d+)*[.:!]*$/i;
const ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|\/)/;

/**
 * The absolute path of an image named in an output, or null when it is not one
 * this app may load.
 *
 * @param {string} named as the output wrote it
 * @param {string} base the project's folder, for a relative path
 * @returns {string|null}
 */
function resolveImagePath(named, base) {
  if (/^[\\/]{2}/.test(named)) return null;
  const windows = /^[A-Za-z]:/.test(base || '');
  // A path copied out of JSON still has its backslashes doubled.
  if (/^[A-Za-z]:/.test(named)) return ABSOLUTE_RE.test(named) ? named.replace(/\\{2,}/g, '\\') : null;
  if (named.startsWith('/')) {
    // Git Bash writes C:\x as /c/x.
    const drive = windows && /^\/([A-Za-z])(\/.*)$/.exec(named);
    return drive ? `${drive[1].toUpperCase()}:${drive[2]}` : named;
  }
  // A bare name says nothing of its folder, and a colon is a URL or `file:12:`.
  if (!/[\\/]/.test(named) || /[:~]/.test(named)) return null;
  if (!base || !ABSOLUTE_RE.test(base) || /^[\\/]{2}/.test(base)) return null;
  return `${base.replace(/[\\/]+$/, '')}/${named.replace(/\\+/g, '/').replace(/^(?:\.\/)+/, '')}`;
}

/**
 * Splits an output into its text and the images it says were saved.
 * @param {string} output
 * @returns {{ text: string, sources: string[] }}
 */
function splitImageSources(output) {
  const sources = [];
  const text = String(output || '').replace(MARKER_RE, (_line, source) => {
    if (!sources.includes(source)) sources.push(source);
    return '';
  });
  return sources.length ? { text: text.replace(/\n{3,}/g, '\n\n').trim(), sources } : { text, sources };
}

/**
 * Output text as HTML, each image path in it opening on click.
 * @param {string} text
 * @param {string} base
 * @returns {string}
 */
function linkImagePaths(text, base) {
  let html = '';
  let done = 0;
  let match;
  WORD_RE.lastIndex = 0;
  while ((match = WORD_RE.exec(text)) !== null) {
    const quoted = match[0].startsWith('"');
    const word = quoted ? match[0].slice(1, -1) : match[0];
    const named = IMAGE_WORD_RE.exec(word)?.[1];
    if (quoted && !(named && ABSOLUTE_RE.test(named))) {
      // Not a path as a whole: its words are read one by one.
      WORD_RE.lastIndex = match.index + 1;
      continue;
    }
    const path = named && resolveImagePath(named, base);
    if (!path) continue;
    const start = match.index + (quoted ? 1 : 0);
    html += escapeHtml(text.slice(done, start));
    html += `<span class="chat-image-link" role="button" tabindex="0" data-image-path="${escapeHtml(path)}">${escapeHtml(named)}</span>`;
    done = start + named.length;
  }
  return html + escapeHtml(text.slice(done));
}

// The src of an image to be read from the transcript: it fails to load, and
// chat/toolImageViewer reads back any image of a result that failed.
const FROM_TRANSCRIPT = 'data:,';

/**
 * Thumbnails, in the markup the transcript's lightbox opens. Each carries its
 * place among the images of the result, which is how the transcript finds it.
 * @param {Array<{ src: string, path?: string, alt?: string, fallback?: string }>} images
 *   `path` is what is said in place of an image that cannot be loaded,
 *   `fallback` the URL tried once the transcript does not have it
 * @returns {string}
 */
function imageGalleryHtml(images) {
  if (!images.length) return '';
  const items = images.map(({ src, path = '', alt = path, fallback }, index) =>
    `<div class="chat-inline-img-wrap" data-image-index="${index}"${path ? ` data-image-source="${escapeHtml(path)}" title="${escapeHtml(path)}"` : ''}${fallback ? ` data-fallback-src="${escapeHtml(fallback)}"` : ''}><img src="${escapeHtml(src)}" class="chat-inline-img" alt="${escapeHtml(alt)}" loading="lazy"></div>`);
  return `<div class="chat-inline-images">${items.join('')}</div>`;
}

/** The images a tool_result block carries, as data: URLs. */
function imagesOfResult(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter(part => part?.type === 'image' && part.source?.type === 'base64')
    .map(part => imageDataUrl(part.source.data, part.source.media_type))
    .filter(Boolean);
}

/** @returns {string|null} */
function imageDataUrl(base64, mediaType) {
  return base64 && /^image\/[\w.+-]+$/.test(mediaType) ? `data:${mediaType};base64,${base64}` : null;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);

/** Whether a Read of this file is shown as an image. */
function isImageFile(path) {
  return typeof path === 'string' && IMAGE_EXTS.has(path.split('.').pop().toLowerCase());
}

/** A path as `projectFs.fileUrl` can take it: it does not escape these. */
function urlSafePath(path) {
  return path.replace(/[%#?]/g, encodeURIComponent);
}

module.exports = { resolveImagePath, splitImageSources, linkImagePaths, imageGalleryHtml, imagesOfResult, imageDataUrl, isImageFile, urlSafePath, FROM_TRANSCRIPT };
