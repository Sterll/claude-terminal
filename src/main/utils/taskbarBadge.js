'use strict';

/**
 * The taskbar's "a session waits on you" mark on Windows.
 *
 * macOS and Linux put a number on the dock icon themselves (app.setBadgeCount).
 * On Windows Electron draws its own generic number over the taskbar icon,
 * which reads as a stray "1" on top of the app's glyph. The taskbar's overlay
 * slot is 16 px, too small for a legible figure anyway, so Windows gets a dot
 * in the accent colour, ringed in the icon's own dark so it stands off the
 * glyph, and the count goes in the overlay's description (read by screen
 * readers and shown nowhere else).
 *
 * Drawn here rather than shipped as a file so it follows the accent colour.
 */

const RING = { r: 0x1a, g: 0x1a, b: 0x1a };

/** '#rrggbb' or '#rgb' to {r, g, b}; the default accent when unreadable. */
function parseHex(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return { r: 0xd9, g: 0x77, b: 0x06 };
  let v = m[1];
  if (v.length === 3) v = v.split('').map((c) => c + c).join('');
  return { r: parseInt(v.slice(0, 2), 16), g: parseInt(v.slice(2, 4), 16), b: parseInt(v.slice(4, 6), 16) };
}

/**
 * A ringed dot, antialiased by 4x4 supersampling, as BGRA pixels (what
 * nativeImage.createFromBitmap reads on Windows).
 *
 * @param {number} size - side in pixels
 * @param {string} accent - '#rrggbb'
 * @returns {Buffer}
 */
function drawDot(size, accent) {
  const fill = parseHex(accent);
  const buf = Buffer.alloc(size * size * 4);
  const c = size / 2;
  // A little inside the 16 px slot: a dot filling it outweighed the icon.
  const outer = size * 0.4; // the ring
  const inner = outer - size / 9; // the fill
  const SS = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ringHits = 0;
      let fillHits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = x + (sx + 0.5) / SS - c;
          const dy = y + (sy + 0.5) / SS - c;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d <= inner) fillHits++;
          else if (d <= outer) ringHits++;
        }
      }
      const total = SS * SS;
      const alpha = (ringHits + fillHits) / total;
      if (!alpha) continue;
      // Colour of the covered part, then premultiplied by its coverage.
      const wf = fillHits / (ringHits + fillHits);
      const r = fill.r * wf + RING.r * (1 - wf);
      const g = fill.g * wf + RING.g * (1 - wf);
      const b = fill.b * wf + RING.b * (1 - wf);
      const i = (y * size + x) * 4;
      buf[i] = Math.round(b * alpha);
      buf[i + 1] = Math.round(g * alpha);
      buf[i + 2] = Math.round(r * alpha);
      buf[i + 3] = Math.round(alpha * 255);
    }
  }
  return buf;
}

/**
 * Put the mark on the window's taskbar button, or take it off.
 *
 * @param {import('electron').BrowserWindow} win
 * @param {number} count
 * @param {Object} deps
 * @param {typeof import('electron').nativeImage} deps.nativeImage
 * @param {string} deps.accent
 * @param {string} [deps.description]
 */
function setTaskbarBadge(win, count, { nativeImage, accent, description }) {
  if (!win || win.isDestroyed?.() || typeof win.setOverlayIcon !== 'function') return;
  if (!count) {
    win.setOverlayIcon(null, '');
    return;
  }
  const image = nativeImage.createFromBitmap(drawDot(16, accent), { width: 16, height: 16, scaleFactor: 1 });
  image.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: drawDot(32, accent) });
  win.setOverlayIcon(image, description || `${count} waiting`);
}

module.exports = { setTaskbarBadge, drawDot, parseHex };
