'use strict';

/**
 * The images and videos a text names, a question or a reply: `hud_v2.png`,
 * `out/ulti/ulti.mp4`, `E:\renders\choix.jpg`. What is asked about them is
 * what the user has to look at, and a name is all the text holds.
 *
 * Only says what is named. Where the file is depends on the folder the session
 * was in (main/utils/namedMedia.js).
 */

const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif']);
const VIDEOS = new Set(['mp4', 'webm', 'mov', 'm4v']);

const EXT = '(?:png|jpe?g|gif|webp|bmp|avif|mp4|webm|mov|m4v)';
// Quoted, the only way a name with spaces can be told apart, else a run
// without a space. A dot or a letter right after the extension is another one.
const NAME_RE = new RegExp(
  `["“«\`]\\s?([^"“”«»\`\\n]{1,300}?\\.${EXT})\\s?["”»\`]|([^\\s"'’\`<>|*?()\\[\\]{},;=«»“”]{1,300}\\.${EXT})(?![\\w\\\\/-]|\\.\\w)`, 'gi');

/** @returns {'image'|'video'|null} */
function mediaKind(name) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1].toLowerCase();
  return IMAGES.has(ext) ? 'image' : VIDEOS.has(ext) ? 'video' : null;
}

/**
 * Whether a whole string is such a name. Not a URL, and not a network path:
 * loading one would make Windows sign in to the server it names.
 */
function isMediaName(text) {
  return typeof text === 'string' && text.length <= 300 && !/[\n*?<>|"]/.test(text)
    && !/^\s*[\\/]{2}/.test(text) && !/^[a-z][a-z0-9+.-]+:/i.test(text) && mediaKind(text) !== null;
}

/**
 * @param {string} text
 * @returns {string[]} each name once, in order
 */
function mediaNames(text) {
  const names = [];
  for (const [, quoted, word] of String(text || '').matchAll(NAME_RE)) {
    const name = (quoted || word).trim();
    if (isMediaName(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

module.exports = { mediaKind, isMediaName, mediaNames };
