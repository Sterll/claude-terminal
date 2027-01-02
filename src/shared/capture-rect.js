'use strict';

/**
 * From what the user drew over a frozen screen to what is cut out of its image.
 *
 * The selection is in the overlay's own pixels and the image in the display's
 * physical ones. The ratio between the two is read from their sizes rather than
 * from the display's scale factor: an overlay a fraction of a pixel off, or a
 * display whose scale changed since, would otherwise cut beside the selection.
 */

/** A press that barely moved is a click, not a selection. */
const MIN_SIZE = 6;

/** The rectangle between two points, whichever way it was drawn, inside the viewport. */
function rectBetween(a, b, viewport) {
  const clampX = (v) => Math.max(0, Math.min(viewport.width, v));
  const clampY = (v) => Math.max(0, Math.min(viewport.height, v));
  const x = Math.min(clampX(a.x), clampX(b.x));
  const y = Math.min(clampY(a.y), clampY(b.y));
  return { x, y, width: Math.abs(clampX(a.x) - clampX(b.x)), height: Math.abs(clampY(a.y) - clampY(b.y)) };
}

/**
 * @param {{x:number,y:number,width:number,height:number}|null} rect - null for the whole screen
 * @param {{width:number,height:number}} viewport - the overlay's size
 * @param {{width:number,height:number}} image - the frozen image's size
 * @returns {{x:number,y:number,width:number,height:number}|null} whole pixels, null when there is nothing to cut
 */
function cropRect(rect, viewport, image) {
  if (!(image?.width > 0) || !(image?.height > 0)) return null;
  if (!rect) return { x: 0, y: 0, width: image.width, height: image.height };
  const numbers = [rect.x, rect.y, rect.width, rect.height, viewport?.width, viewport?.height];
  if (!numbers.every(Number.isFinite) || !(viewport.width > 0) || !(viewport.height > 0)) return null;
  if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) return null;
  const sx = image.width / viewport.width;
  const sy = image.height / viewport.height;
  const x = Math.max(0, Math.min(image.width - 1, Math.round(rect.x * sx)));
  const y = Math.max(0, Math.min(image.height - 1, Math.round(rect.y * sy)));
  const right = Math.min(image.width, Math.round((rect.x + rect.width) * sx));
  const bottom = Math.min(image.height, Math.round((rect.y + rect.height) * sy));
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

module.exports = { MIN_SIZE, rectBetween, cropRect };
