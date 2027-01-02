/** What notes on an image or a video become: their text, their times, their pictures. */

const { formatTime, outputSize, reviewText, reviewPictures, copyPicture } = require('../../src/renderer/ui/components/chat/mediaNotes');
const { setLanguage } = require('../../src/renderer/i18n');

const note = (at, text, { order = 1, shapes = [], frame = null } = {}) => ({ at, order, text, shapes, frame });
const ring = { kind: 'spot', points: [[0.5, 0.5]] };

let drawn;
beforeEach(() => {
  drawn = [];
  const ctx = new Proxy({}, { get: (o, key) => (key in o ? o[key] : (...args) => { if (key === 'fillText') drawn.push(args[0]); }), set: (o, k, v) => { o[k] = v; return true; } });
  window.HTMLCanvasElement.prototype.getContext = () => ctx;
  window.HTMLCanvasElement.prototype.toDataURL = function () { return `data:image/jpeg;base64,${Buffer.from(`${this.width}x${this.height}`).toString('base64')}`; };
});
const frame = () => copyPicture({}, { width: 1280, height: 720 });
const sizeOf = (picture) => Buffer.from(picture.base64, 'base64').toString();

test('a time is never past the frame it names', async () => {
  await setLanguage('en');
  expect([0, 3.2, 3.266666, 59.999, 63.2].map(formatTime)).toEqual(['0.00 s', '3.20 s', '3.26 s', '59.99 s', '1:03.20']);
});

test('pictures are sent at a size the model keeps, small ones enlarged', () => {
  expect(outputSize({ width: 3840, height: 2160 })).toEqual({ width: 1568, height: 882 });
  expect(outputSize({ width: 64, height: 32 })).toEqual({ width: 640, height: 320 });
  expect(outputSize({ width: 1280, height: 720 })).toEqual({ width: 1280, height: 720 });
});

test('the notes of a video are numbered in the order of the video', async () => {
  await setLanguage('en');
  const text = reviewText({ name: 'out/slash.mp4', kind: 'video', notes: [note(5, 'too soft\nhere', { order: 1 }), note(3.2, 'the arm goes through', { order: 2 }), note(5, '', { order: 3, shapes: [ring] })] });
  expect(text).toBe('Notes on out/slash.mp4:\n1. At 3.20 s: the arm goes through\n2. At 5.00 s: too soft\n   here\n3. At 5.00 s: the place marked on the picture');
  expect(reviewText({ name: 'x.png', kind: 'image', notes: [] })).toBe('');
});

test('one picture per moment, its caption saying which notes it carries', async () => {
  await setLanguage('en');
  const pictures = reviewPictures({ name: 'out/slash.mp4', kind: 'video', notes: [note(5, 'b', { order: 1, frame: frame(), shapes: [ring] }), note(3.2, 'a', { order: 2, frame: frame() }), note(5, 'c', { order: 3, shapes: [ring] }), note(9, 'no frame')] });
  expect(pictures.map((p) => [p.name, p.mediaType, sizeOf(p)])).toEqual([['slash.mp4', 'image/jpeg', '1280x752'], ['slash.mp4', 'image/jpeg', '1280x752']]);
  expect(drawn).toEqual(['slash.mp4   3.20 s   n° 1', '2', '3', 'slash.mp4   5.00 s   n° 2, n° 3']);
});

test('an image goes along when it was drawn on, or when the session has no file to open', () => {
  const copy = frame();
  const plain = { kind: 'image', notes: [note(0, 'darker')], copy };
  expect(reviewPictures({ ...plain, name: 'a.png' })).toEqual([]);
  expect(reviewPictures({ ...plain, name: '' })).toHaveLength(1);
  const marked = reviewPictures({ name: 'a.png', kind: 'image', notes: [note(0, 'x', { shapes: [ring, { kind: 'arrow', points: [[0, 0], [1, 1]] }, { kind: 'box', points: [[0, 0], [1, 1]] }, { kind: 'pen', points: [[0, 0], [1, 1]] }] })], copy });
  expect(marked.map(sizeOf)).toEqual(['1280x720']); // no caption over nor under it
});
