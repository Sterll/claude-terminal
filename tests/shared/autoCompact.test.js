/**
 * Where the CLI compacts a chat on its own (shared/auto-compact.js).
 *
 * What has to hold: a stored value reaches the CLI only inside the range it
 * accepts; the context handoff's window wins over the chat setting while the
 * handoff is on; the settings panel round-trips each of its three choices;
 * and the gauge says where compaction happens only when the CLI said so or
 * this app set the window, never a guess at the CLI's own default.
 */

const {
  AUTO_COMPACT_WINDOW_MIN,
  AUTO_COMPACT_WINDOW_MAX,
  normalizeAutoCompactWindow,
  resolveAutoCompactWindow,
  autoCompactMode,
  autoCompactSettingFor,
  compactionFromContextUsage,
  compactionPoint,
} = require('../../src/shared/auto-compact');

describe('normalizeAutoCompactWindow', () => {
  it('keeps a value the CLI accepts, rounded to whole tokens', () => {
    expect(normalizeAutoCompactWindow(400000)).toBe(400000);
    expect(normalizeAutoCompactWindow('550000')).toBe(550000);
    expect(normalizeAutoCompactWindow(250000.4)).toBe(250000);
    expect(normalizeAutoCompactWindow(AUTO_COMPACT_WINDOW_MIN)).toBe(100000);
    expect(normalizeAutoCompactWindow(AUTO_COMPACT_WINDOW_MAX)).toBe(1000000);
  });

  it('answers null for anything else, rather than clamping it', () => {
    for (const value of [null, undefined, '', 'junk', true, 0, 99999, 1000001, NaN, Infinity, {}]) {
      expect(normalizeAutoCompactWindow(value)).toBeNull();
    }
  });
});

describe('resolveAutoCompactWindow', () => {
  it("is the handoff's window while the handoff is on, whatever the setting", () => {
    expect(resolveAutoCompactWindow({ handoffWindow: 550000, setting: 1000000 })).toBe(550000);
    expect(resolveAutoCompactWindow({ handoffWindow: 550000, setting: 200000 })).toBe(550000);
  });

  it('is the chat setting without the handoff', () => {
    expect(resolveAutoCompactWindow({ handoffWindow: null, setting: 1000000 })).toBe(1000000);
    expect(resolveAutoCompactWindow({ setting: 300000 })).toBe(300000);
  });

  it('falls back to the setting when the handoff window is unusable', () => {
    expect(resolveAutoCompactWindow({ handoffWindow: 50, setting: 300000 })).toBe(300000);
  });

  it("is null, the CLI's own default, with neither", () => {
    expect(resolveAutoCompactWindow()).toBeNull();
    expect(resolveAutoCompactWindow({ handoffWindow: null, setting: null })).toBeNull();
    expect(resolveAutoCompactWindow({ setting: 'junk' })).toBeNull();
  });
});

describe('the settings panel choices', () => {
  it('reads the choice back from the stored value', () => {
    expect(autoCompactMode(null)).toBe('default');
    expect(autoCompactMode(undefined)).toBe('default');
    expect(autoCompactMode(42)).toBe('default');
    expect(autoCompactMode(1000000)).toBe('full');
    expect(autoCompactMode(600000)).toBe('custom');
  });

  it('stores null for the default, the largest window for the full one', () => {
    expect(autoCompactSettingFor('default', '600', 600000)).toBeNull();
    expect(autoCompactSettingFor('full', '', null)).toBe(1000000);
  });

  it('stores a custom size typed in thousands of tokens', () => {
    expect(autoCompactSettingFor('custom', '600', null)).toBe(600000);
    expect(autoCompactSettingFor('custom', '250.5', null)).toBe(250500);
  });

  it('keeps the stored value when the custom size is empty or out of range', () => {
    expect(autoCompactSettingFor('custom', '', 300000)).toBe(300000);
    expect(autoCompactSettingFor('custom', '50', 300000)).toBe(300000);
    expect(autoCompactSettingFor('custom', '5000', null)).toBeNull();
  });

  it('round-trips every choice', () => {
    for (const stored of [null, 1000000, 450000]) {
      const mode = autoCompactMode(stored);
      const typed = mode === 'custom' ? String(stored / 1000) : '';
      expect(autoCompactSettingFor(mode, typed, stored)).toBe(stored);
    }
  });
});

describe('compactionFromContextUsage', () => {
  it("reads the CLI's threshold off a getContextUsage answer", () => {
    expect(compactionFromContextUsage({ isAutoCompactEnabled: true, autoCompactThreshold: 387000 }))
      .toEqual({ enabled: true, threshold: 387000 });
  });

  it('says compaction is off when the CLI says so', () => {
    expect(compactionFromContextUsage({ isAutoCompactEnabled: false, autoCompactThreshold: 387000 }))
      .toEqual({ enabled: false, threshold: 0 });
  });

  it('says nothing for an answer without the fields (an older CLI)', () => {
    expect(compactionFromContextUsage(null)).toBeNull();
    expect(compactionFromContextUsage({ totalTokens: 1000 })).toBeNull();
    expect(compactionFromContextUsage({ isAutoCompactEnabled: true })).toBeNull();
    expect(compactionFromContextUsage({ isAutoCompactEnabled: true, autoCompactThreshold: 0 })).toBeNull();
  });
});

describe('compactionPoint', () => {
  const limit = 1000000;

  it("uses the CLI's own figure first", () => {
    expect(compactionPoint({ reported: { enabled: true, threshold: 387000 }, configuredWindow: 1000000, limit }))
      .toEqual({ tokens: 387000, ratio: 0.387, source: 'cli' });
  });

  it('derives it from the window this app set, capped at the model window', () => {
    expect(compactionPoint({ configuredWindow: 600000, limit }))
      .toEqual({ tokens: 600000, ratio: 0.6, source: 'setting' });
    expect(compactionPoint({ configuredWindow: 1000000, limit: 200000 }))
      .toEqual({ tokens: 200000, ratio: 1, source: 'setting' });
  });

  it("never guesses the CLI's default", () => {
    expect(compactionPoint({ reported: null, configuredWindow: null, limit })).toBeNull();
  });

  it('says nothing when the CLI does not compact, or without a window', () => {
    expect(compactionPoint({ reported: { enabled: false, threshold: 0 }, configuredWindow: 600000, limit })).toBeNull();
    expect(compactionPoint({ configuredWindow: 600000, limit: 0 })).toBeNull();
  });
});
