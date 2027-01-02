/**
 * @jest-environment node
 *
 * How the search across conversations reads a query and finds it in a text
 * (src/shared/text-search.js): case and accents aside, every word, and a
 * "quoted phrase" as it is written. The index and the find bar of an opened
 * conversation both go through it.
 */

const {
  fold, foldWithMap, parseQuery, isSearchable, matchesAll, tightestSpan, findRanges, excerptOf,
} = require('../../src/shared/text-search');

const says = (text, query) => matchesAll(fold(text), parseQuery(query));
const marked = (parts) => parts.map((p) => (p.hit ? `[${p.text}]` : p.text)).join('');

describe('what counts as the same text', () => {
  test('case and accents do not count, in the text nor in the query', () => {
    expect(says('Décidé : la clé d\'idempotence', 'decide idempotence')).toBe(true);
    expect(says('we decide on a key', 'DÉCIDÉ')).toBe(true);
    // The same letters, composed or not
    expect(says('de\u0301cide\u0301', 'd\u00e9cid\u00e9')).toBe(true);
  });

  test('letters Unicode does not decompose are typed as anyone types them', () => {
    expect(says('Le cœur de la Straße', 'coeur strasse')).toBe(true);
    expect(says('Smørrebrød à Łódź', 'smorrebrod lodz')).toBe(true);
  });

  test('a typographic quote is the one on the keyboard', () => {
    expect(says('don\u2019t touch it', 'don\'t')).toBe(true);
  });
});

describe('what a query asks for', () => {
  test('every word has to be there, in any order, inside a word too', () => {
    expect(says('the webhook retries twice', 'retries webhook')).toBe(true);
    expect(says('the webhook retries twice', 'webh ret')).toBe(true);
    expect(says('the webhook retries twice', 'webhook refund')).toBe(false);
  });

  test('a quoted phrase has to be there as written, across a line break too', () => {
    expect(says('keep the old table\nfor a week', '"old table for"')).toBe(true);
    expect(says('the table is old', '"old table"')).toBe(false);
    expect(says('the old table, for a week', 'week "old table"')).toBe(true);
  });

  test('the quotes of other languages are quotes, and one still open is a phrase being typed', () => {
    expect(parseQuery('\u00ab vieille table \u00bb semaine')).toEqual(['vieille table', 'semaine']);
    expect(parseQuery('\u201cold table\u201d')).toEqual(['old table']);
    expect(parseQuery('week "old ta')).toEqual(['week', 'old ta']);
  });

  test('blanks and duplicates are dropped', () => {
    expect(parseQuery('  Table  table "" ')).toEqual(['table']);
    expect(parseQuery(null)).toEqual([]);
  });

  test('a single letter is not a search, a single ideogram is', () => {
    expect(isSearchable(parseQuery('a'))).toBe(false);
    expect(isSearchable(parseQuery('"'))).toBe(false);
    expect(isSearchable(parseQuery('ab'))).toBe(true);
    expect(isSearchable(parseQuery('表'))).toBe(true);
    expect(matchesAll('anything', [])).toBe(false);
  });
});

describe('where the words are', () => {
  test('folding with its map gives the same text as folding', () => {
    for (const text of ['Cœur  brisé\n\n ÉTÉ', 'e\u0301te\u0301', '\u{1F600} déjà \u{1F600}', 'ΟΔΟΣ ΟΔΟΣ', '', '   ', 'İstanbul']) {
      const { folded, map } = foldWithMap(text);
      expect(folded).toBe(fold(text));
      expect(map).toHaveLength(folded.length + 1);
      expect(map[folded.length]).toBe(text.length);
    }
  });

  test('a range covers the letters as they are written, accents included', () => {
    const cut = (text, query) => findRanges(text, parseQuery(query)).map(([a, b]) => text.slice(a, b));
    expect(cut('Le Cœur et le COEUR', 'coeur')).toEqual(['Cœur', 'COEUR']);
    expect(cut('de\u0301cide\u0301 !', 'decide')).toEqual(['de\u0301cide\u0301']);
    expect(cut('\u{1F600} été', 'ete')).toEqual(['été']);
  });

  test('overlapping words make one range', () => {
    expect(findRanges('database', ['data', 'tabase'])).toEqual([[0, 8]]);
  });

  test('the tightest stretch is the one where the words are closest', () => {
    const text = 'key first. Then much later the retry key again';
    const { start, end } = tightestSpan(text, ['key', 'retry']);
    expect(text.slice(start, end)).toBe('retry key');
    expect(tightestSpan(text, ['key', 'nowhere'])).toBeNull();
  });
});

describe('an excerpt', () => {
  const long = `${'before '.repeat(60)}the Retry key is kept${' after'.repeat(60)}`;

  test('is cut around the words, on word edges, with the matching parts apart', () => {
    const parts = excerptOf(long, parseQuery('retry key'));
    const text = marked(parts);
    expect(text).toContain('the [Retry] [key] is kept');
    expect(text.startsWith('\u2026before ')).toBe(true);
    expect(text.endsWith('after\u2026')).toBe(true);
    expect(parts.map((p) => p.text).join('').length).toBeLessThan(290);
  });

  test('a short text is given whole, its blank lines as one space', () => {
    expect(marked(excerptOf('Use\n\nthe  key', ['key']))).toBe('Use the [key]');
  });

  test('is plain data: markup in the text stays text', () => {
    const parts = excerptOf('<img src=x onerror=alert(1)> key', ['key']);
    expect(parts).toEqual([{ text: '<img src=x onerror=alert(1)> ', hit: false }, { text: 'key', hit: true }]);
  });

  test('a phrase longer than the excerpt is still marked up to its end', () => {
    const phrase = 'word '.repeat(80).trim();
    const parts = excerptOf(`x ${phrase} y`, [phrase]);
    expect(parts.some((p) => p.hit)).toBe(true);
  });
});
