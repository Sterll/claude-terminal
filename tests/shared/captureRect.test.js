/** From the region drawn over a frozen screen to the pixels cut out of its image. */
const { rectBetween, cropRect, MIN_SIZE } = require('../../src/shared/capture-rect');

const VIEWPORT = { width: 1280, height: 720 };
const IMAGE = { width: 1920, height: 1080 };

describe('rectBetween', () => {
  it('is the same rectangle whichever corner it was drawn from, kept on the screen', () => {
    const expected = { x: 10, y: 20, width: 90, height: 60 };
    expect(rectBetween({ x: 10, y: 20 }, { x: 100, y: 80 }, VIEWPORT)).toEqual(expected);
    expect(rectBetween({ x: 100, y: 80 }, { x: 10, y: 20 }, VIEWPORT)).toEqual(expected);
    expect(rectBetween({ x: -50, y: 700 }, { x: 40, y: 900 }, VIEWPORT)).toEqual({ x: 0, y: 700, width: 40, height: 20 });
  });
});

describe('cropRect', () => {
  it('follows the ratio between the overlay and the image', () => {
    expect(cropRect({ x: 100, y: 50, width: 200, height: 100 }, VIEWPORT, IMAGE)).toEqual({ x: 150, y: 75, width: 300, height: 150 });
  });

  it('never reaches past the image', () => {
    expect(cropRect({ x: 1200, y: 700, width: 500, height: 500 }, VIEWPORT, IMAGE)).toEqual({ x: 1800, y: 1050, width: 120, height: 30 });
  });

  it('takes the whole image without a region', () => {
    expect(cropRect(null, VIEWPORT, IMAGE)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  it('cuts nothing from a click, a broken message or an empty image', () => {
    expect(cropRect({ x: 1, y: 1, width: MIN_SIZE - 1, height: 50 }, VIEWPORT, IMAGE)).toBeNull();
    expect(cropRect({ x: 'a', y: 1, width: 50, height: 50 }, VIEWPORT, IMAGE)).toBeNull();
    expect(cropRect({ x: 1, y: 1, width: 50, height: 50 }, undefined, IMAGE)).toBeNull();
    expect(cropRect({ x: 1, y: 1, width: 50, height: 50 }, { width: 0, height: 0 }, IMAGE)).toBeNull();
    expect(cropRect(null, VIEWPORT, { width: 0, height: 0 })).toBeNull();
  });
});
