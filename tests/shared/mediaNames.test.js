const { mediaKind, isMediaName, mediaNames } = require('../../src/shared/media-names');

test.each([
  ['(image tools/dorothy/renders/coussin_v1.png) : quel look', ['tools/dorothy/renders/coussin_v1.png']],
  ['ouverte (E:\\FiveM\\Okto\\maquette_v3.mp4, 16,7 s)', ['E:\\FiveM\\Okto\\maquette_v3.mp4']],
  ['mix_a.jpg, mix_b.jpg et mix_a.jpg.', ['mix_a.jpg', 'mix_b.jpg']],
  ['« mon image finale.png » et l\'anim d\'ulti.mp4', ['mon image finale.png', 'ulti.mp4']],
  ['`out/a b.mp4` or out/SHOT.PNG?', ['out/a b.mp4', 'out/SHOT.PNG']],
  ['a.png.bak, b.pngx, notes.md and v1.2', []],
  ['', []],
])('the files a question names: %s', (text, names) => {
  expect(mediaNames(text)).toEqual(names);
});

test('a URL and a network path are not files to open', () => {
  expect(mediaNames('https://x.test/a.png //srv/share/b.png \\\\srv\\share\\c.mp4 file:///etc/d.png')).toEqual([]);
  expect(isMediaName('//srv/b.png')).toBe(false);
  expect(isMediaName(' \\\\srv\\b.png')).toBe(false);
});

test('a name is taken whole or not at all', () => {
  expect(isMediaName('see out/a.png')).toBe(true); // inline code may hold a path with spaces
  expect(isMediaName('a.png\nb.png')).toBe(false);
  expect(isMediaName('*.png')).toBe(false);
  expect(isMediaName(null)).toBe(false);
  expect([mediaKind('a.PNG'), mediaKind('b.webm'), mediaKind('c.txt')]).toEqual(['image', 'video', null]);
});

test('a long line without a file is read at once', () => {
  const started = Date.now();
  mediaNames('a/'.repeat(200000));
  mediaNames('"'.repeat(50000));
  expect(Date.now() - started).toBeLessThan(2000);
});
