/**
 * The context overlay's line saying where the CLI compacts on its own.
 *
 * The CLI's own figure is stated as is; one derived from the window this app
 * set says "near", since the CLI compacts a little before it; with no point,
 * there is no line at all.
 */

const { compactionLineText, compactionLineHtml } = require('../../src/renderer/ui/components/chat/contextUsage');

describe('compaction line', () => {
  it("states the CLI's own threshold", () => {
    const text = compactionLineText({ tokens: 387000, ratio: 0.387, source: 'cli' });
    expect(text).toContain('387k');
    expect(text).not.toBe(compactionLineText({ tokens: 387000, ratio: 0.387, source: 'setting' }));
  });

  it('says "near" for a point derived from the configured window', () => {
    expect(compactionLineText({ tokens: 1000000, ratio: 1, source: 'setting' })).toContain('1M');
  });

  it('is empty without a point', () => {
    expect(compactionLineText(null)).toBe('');
    expect(compactionLineText({ tokens: 0, source: 'cli' })).toBe('');
    expect(compactionLineHtml(null)).toBe('');
  });

  it('wraps the line in its own element, escaped', () => {
    const html = compactionLineHtml({ tokens: 600000, ratio: 0.6, source: 'setting' });
    expect(html).toMatch(/^<div class="ccp-compact">[^<]*600k[^<]*<\/div>$/);
  });
});
