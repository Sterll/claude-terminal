/**
 * The session column (`.chat-side`) is an overlay on the right of the
 * transcript, not a flex item. Whatever makes room for it has to move the
 * transcript's *box*, because the box carries the scrollbar: a transcript that
 * only stepped aside on a transform, or made room with padding, kept its right
 * edge under the opaque column, and with it the only scrollbar a long session
 * has. That shipped, and the scrollbar was simply gone whenever the column was
 * open.
 *
 * jsdom does no layout, so this pins the rules rather than the geometry: the
 * margin the transcript gives up is the column less the rail it covers, read
 * from the rules that size them, and nothing slides or pads the transcript
 * under the open column again.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const STYLES_DIR = path.join(__dirname, '..', '..', 'styles');

/** @returns {{ file: string, selector: string, body: string }[]} innermost rules of every stylesheet */
function rules() {
  const out = [];
  for (const file of fs.readdirSync(STYLES_DIR).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(STYLES_DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      out.push({ file, selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
    }
  }
  return out;
}

/** @returns {string|undefined} the last value a rule matching `selector` exactly gives `prop` */
function valueOf(all, file, selector, prop) {
  let value;
  for (const r of all) {
    if (r.file !== file) continue;
    if (!r.selector.split(',').map((s) => s.trim()).includes(selector)) continue;
    const m = r.body.match(new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+)`));
    if (m) value = m[1].trim();
  }
  return value;
}

const px = (v) => {
  const calc = /^calc\(\s*(\d+)px\s*-\s*(\d+)px\s*\)$/.exec(v || '');
  if (calc) return Number(calc[1]) - Number(calc[2]);
  const plain = /^(\d+)px$/.exec(v || '');
  return plain ? Number(plain[1]) : NaN;
};

/** Rules that apply to the transcript while the column is open. */
const openColumnTranscript = (all) => all.filter((r) =>
  r.selector.includes(':not(.chat-side-collapsed)') && /\.chat-messages\b/.test(r.selector));

describe('the transcript beside the open session column', () => {
  const all = rules();

  test("ends where the column begins, so its scrollbar is not under it", () => {
    const column = px(valueOf(all, 'chat.css', '.chat-side', 'width'));
    const rail = px(valueOf(all, 'chat.css', '.chat-side-rail', 'width'));
    expect(column).toBeGreaterThan(0);
    expect(rail).toBeGreaterThan(0);

    const margins = openColumnTranscript(all)
      .map((r) => r.body.match(/margin-right\s*:\s*([^;]+)/)?.[1].trim())
      .filter(Boolean);
    // One rule for every conversation width, giving up the column less the
    // rail, which stays in the flow beside the transcript and is covered too.
    expect(margins).toHaveLength(1);
    expect(px(margins[0])).toBe(column - rail);
  });

  test('is not slid or padded under the column instead', () => {
    const offenders = openColumnTranscript(all)
      .filter((r) => /(?:^|;|\s)(transform|padding-right|padding)\s*:/.test(r.body))
      .map((r) => `${r.file}: ${r.selector}`);
    expect(offenders).toEqual([]);
  });
});
