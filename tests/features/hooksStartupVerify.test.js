/**
 * The startup hooks check (renderer.js -> api.hooks.verify) has to run after
 * the settings are loaded.
 *
 * It is gated on the `hooksEnabled` setting. Written at the top level of
 * renderer.js, it ran while the boot IIFE was still awaiting its first step,
 * read the default `false` and never called verify. Nothing repaired the hooks
 * at startup, so a deleted launcher (~/.claude-terminal/hooks/...) left every
 * Claude Code hook failing with "No such file or directory" for months.
 *
 * renderer.js boots the whole app and cannot be require()d in jsdom, so this
 * reads it as text, like the other renderer.js suites.
 */

const fs = require('fs');
const path = require('path');

const RENDERER = path.join(__dirname, '..', '..', 'renderer.js');
// Windows checkouts have CRLF line endings
const source = fs.readFileSync(RENDERER, 'utf8').replace(/\r\n/g, '\n');

describe('startup hooks verification', () => {
  const VERIFY = 'api.hooks.verify(';
  const SETTINGS_LOADED = 'await initializeState();';

  test('is called once', () => {
    expect(source.split(VERIFY).length - 1).toBe(1);
  });

  test('runs inside the boot sequence, after the settings are loaded', () => {
    const loaded = source.indexOf(SETTINGS_LOADED);
    expect(loaded).toBeGreaterThan(-1);
    // The boot IIFE is the first top-level `})();` after that await
    const bootEnd = source.indexOf('\n})();', loaded);
    expect(bootEnd).toBeGreaterThan(loaded);

    const verify = source.indexOf(VERIFY);
    expect(verify).toBeGreaterThan(loaded);
    expect(verify).toBeLessThan(bootEnd);
  });
});
