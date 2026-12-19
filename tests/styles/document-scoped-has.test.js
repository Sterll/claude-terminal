/**
 * Guards a performance trap: a `:has()` whose subject is <html>, <body> or
 * :root, such as `html:has(body.ct-ambient)`.
 *
 * Such a selector scopes its match to the whole document. On its own Blink can
 * mostly skip it, but once any `:has()` argument anywhere in the stylesheets
 * holds a `:not()`, Blink can no longer tell which DOM mutations may change a
 * `:has()` result, so it re-matches the anchored ones after every insertion or
 * removal. Streaming chat mutates the DOM many times a second, and each of
 * those re-matches walked every mounted transcript.
 *
 * Measured in Chromium with a 120k-element DOM and 200 streaming mutations:
 * 346 ms of style recalc with `html:has(body.ct-ambient)` beside a
 * `:has(... :not(:checked))` rule, 11 ms with `html.ct-ambient` instead.
 *
 * The fix is always the same: set a class on the element from JavaScript and
 * select that class (ThemeEngine.applyScene puts `ct-ambient` on <html>).
 */

'use strict';

const fs = require('fs');
const path = require('path');

const STYLES_DIR = path.join(__dirname, '..', '..', 'styles');

// The subject compound starts with html, body or :root, carries only classes,
// ids, attributes or simple pseudo-classes, and then a :has().
const DOCUMENT_HAS = /(?:^|[\s,>+~(])(html|body|:root)((?:[.#][\w-]+|\[[^\]]*\]|:(?!has\()[\w-]+(?:\([^()]*\))?)*):has\(/g;

// Comments become blank lines, so reported line numbers stay those of the file.
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ''));
}

function findDocumentScopedHas(css) {
  const hits = [];
  const text = stripComments(css);
  let m;
  DOCUMENT_HAS.lastIndex = 0;
  while ((m = DOCUMENT_HAS.exec(text))) {
    const line = text.slice(0, m.index).split('\n').length;
    hits.push({ line, selector: text.slice(m.index, text.indexOf('{', m.index)).trim() });
  }
  return hits;
}

describe('document-scoped :has()', () => {
  test('the detector catches the shapes it is meant to catch', () => {
    expect(findDocumentScopedHas('html:has(body.x) { a: b }')).toHaveLength(1);
    expect(findDocumentScopedHas('body.theme:has(.modal) { a: b }')).toHaveLength(1);
    expect(findDocumentScopedHas(':root:has(.x) { a: b }')).toHaveLength(1);
    expect(findDocumentScopedHas('.a,\nhtml:has(.x) { a: b }')).toHaveLength(1);
    expect(findDocumentScopedHas('/* html:has(.x) */ .a { a: b }')).toHaveLength(0);
    expect(findDocumentScopedHas('html.ct-ambient, body.ct-ambient { a: b }')).toHaveLength(0);
    expect(findDocumentScopedHas('.modal:has(.wizard-form) { a: b }')).toHaveLength(0);
    expect(findDocumentScopedHas('body.ct-ambient .x:has(> .y) { a: b }')).toHaveLength(0);
  });

  test('no stylesheet anchors a :has() on html, body or :root', () => {
    const offenders = [];
    for (const file of fs.readdirSync(STYLES_DIR).filter((f) => f.endsWith('.css'))) {
      const css = fs.readFileSync(path.join(STYLES_DIR, file), 'utf8');
      for (const hit of findDocumentScopedHas(css)) offenders.push(`${file}:${hit.line}  ${hit.selector}`);
    }
    expect(offenders).toEqual([]);
  });
});
