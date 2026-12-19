/**
 * The taskbar mark on Windows: a dot drawn here, never Electron's number.
 */

const { setTaskbarBadge, drawDot, parseHex } = require('../../src/main/utils/taskbarBadge');

function makeWindow() {
  return { setOverlayIcon: jest.fn(), isDestroyed: () => false };
}

function makeNativeImage() {
  const image = { addRepresentation: jest.fn() };
  return { createFromBitmap: jest.fn(() => image), image };
}

test('a count puts a dot on the taskbar button, described with the count', () => {
  const win = makeWindow();
  const nativeImage = makeNativeImage();
  setTaskbarBadge(win, 2, { nativeImage, accent: '#d97706', description: '2 attendent ton action' });
  expect(nativeImage.createFromBitmap).toHaveBeenCalledWith(expect.any(Buffer), { width: 16, height: 16, scaleFactor: 1 });
  expect(nativeImage.image.addRepresentation).toHaveBeenCalledWith(expect.objectContaining({ scaleFactor: 2, width: 32, height: 32 }));
  expect(win.setOverlayIcon).toHaveBeenCalledWith(nativeImage.image, '2 attendent ton action');
});

test('no count takes the mark off', () => {
  const win = makeWindow();
  setTaskbarBadge(win, 0, { nativeImage: makeNativeImage(), accent: '#d97706' });
  expect(win.setOverlayIcon).toHaveBeenCalledWith(null, '');
});

test('a closed window is left alone', () => {
  const win = { setOverlayIcon: jest.fn(), isDestroyed: () => true };
  setTaskbarBadge(win, 1, { nativeImage: makeNativeImage(), accent: '#d97706' });
  expect(win.setOverlayIcon).not.toHaveBeenCalled();
});

test('the dot is the accent colour in the middle and transparent in the corners', () => {
  const size = 32;
  const px = drawDot(size, '#d97706');
  expect(px.length).toBe(size * size * 4);
  const at = (x, y) => Array.from(px.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));
  expect(at(16, 16)).toEqual([0x06, 0x77, 0xd9, 255]); // BGRA, opaque
  expect(at(0, 0)).toEqual([0, 0, 0, 0]);
});

test('an unreadable accent falls back to the default one', () => {
  expect(parseHex('nonsense')).toEqual({ r: 0xd9, g: 0x77, b: 0x06 });
  expect(parseHex('#fff')).toEqual({ r: 255, g: 255, b: 255 });
});
