// model-options — the id-matching rules the chat model picker depends on.
//
// These exist because the CLI and the app do not speak the same ids: the CLI
// advertises aliases with context-variant suffixes ('opus[1m]'), while settings
// persist whatever the user picked, which may be a canonical wire id or a
// legacy id the CLI no longer lists.

const {
  baseModelId,
  matchModel,
  recommendedModelId,
  dropDefaultAlias,
  resolveModelSelection,
  uncataloguedModelLabel,
  dedupeLegacy,
  splitSuperseded,
  legacyTier,
  hasOneMContext,
  normalizeModelRow,
  orderPrimary,
  modelFamily,
  modelTier,
  withAccountModels,
  CLAUDE_MODEL_VALUES,
  MODEL_OPTIONS,
  LEGACY_MODELS,
  FALLBACK_PRIMARY,
  DEFAULT_ALIAS,
} = require('../../src/shared/model-options');

// Shaped like the CLI's real init payload.
const CLI_MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5[1m]', displayName: 'Default (recommended)' },
  { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', displayName: 'Opus (1M context)' },
  { value: 'claude-fable-5-1[1m]', resolvedModel: 'claude-fable-5-1', displayName: 'Fable' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet' },
  { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku' },
];

// What every menu actually renders: the CLI payload minus its `default` alias.
// Nothing downstream of the catalog ever sees that row, so this — not
// CLI_MODELS — is the list the matching rules run against.
const MENU_MODELS = dropDefaultAlias(CLI_MODELS);

describe('baseModelId', () => {
  test('strips a context-variant suffix', () => {
    expect(baseModelId('claude-opus-5[1m]')).toBe('claude-opus-5');
    expect(baseModelId('opus[1m]')).toBe('opus');
  });

  test('leaves a plain id alone', () => {
    expect(baseModelId('claude-sonnet-5')).toBe('claude-sonnet-5');
  });

  test('tolerates non-strings rather than throwing', () => {
    expect(baseModelId(undefined)).toBe('');
    expect(baseModelId(null)).toBe('');
  });
});

describe('matchModel', () => {
  test('matches an exact advertised value', () => {
    expect(matchModel(MENU_MODELS, 'sonnet').displayName).toBe('Sonnet');
  });

  test('matches a canonical id via resolvedModel', () => {
    // What a settings file written before the CLI advertised builds would hold.
    expect(matchModel(MENU_MODELS, 'claude-haiku-4-5-20251001').displayName).toBe('Haiku');
  });

  test('matches across a context-variant suffix', () => {
    // Persisted 'claude-opus-5' must find the row whose resolvedModel is
    // 'claude-opus-5[1m]' — otherwise a stored choice silently resets.
    expect(matchModel(MENU_MODELS, 'claude-opus-5')).not.toBeNull();
  });

  test('prefers an exact value over a base-id match', () => {
    expect(matchModel(MENU_MODELS, 'opus[1m]').value).toBe('opus[1m]');
  });

  test('the init id and the API id land on the same row', () => {
    // One turn, two spellings of one model. The label must not move between
    // them, whichever order the events arrive in.
    expect(matchModel(MENU_MODELS, 'claude-opus-5[1m]')).toBe(matchModel(MENU_MODELS, 'claude-opus-5'));
  });

  test('no id lands on a row whose target moves between releases', () => {
    // The alias covered claude-opus-5 too, and sat first. Dropping it upstream
    // of every menu is what removes the ambiguity for good: the id the init
    // message reports resolves to the build the user is actually running.
    expect(MENU_MODELS.find(m => m.value === DEFAULT_ALIAS)).toBeUndefined();
    expect(matchModel(MENU_MODELS, 'claude-opus-5[1m]').value).toBe('opus[1m]');
    expect(matchModel(MENU_MODELS, 'claude-opus-5').value).toBe('opus[1m]');
  });
});

describe('the CLI default alias', () => {
  test('names the model it points at', () => {
    // Read before the row is dropped: it is how the picker can show the model
    // a fresh install runs on, by name, without offering the alias as a choice.
    expect(recommendedModelId(CLI_MODELS)).toBe('claude-opus-5[1m]');
  });

  test('reports nothing when no alias row exists', () => {
    // Offline, and on any CLI that stops advertising one.
    expect(recommendedModelId(FALLBACK_PRIMARY)).toBe('');
    expect(recommendedModelId(MENU_MODELS)).toBe('');
    expect(recommendedModelId(null)).toBe('');
  });

  test('is dropped without disturbing the other rows', () => {
    expect(dropDefaultAlias(CLI_MODELS).map(m => m.value))
      .toEqual(CLI_MODELS.slice(1).map(m => m.value));
    expect(dropDefaultAlias(null)).toEqual([]);
  });
});

describe('normalizeModelRow', () => {
  // Verbatim payloads from Claude Code 2.1.260 — the CLI added the pricing
  // segment in a patch release, which is exactly the kind of drift this
  // normalization has to absorb without a code change.
  const cases = [
    {
      raw: { value: 'opus[1m]', displayName: 'Opus (1M context)', description: 'Opus 5 with 1M context · Best for everyday, complex tasks · $5/$25 per Mtok' },
      displayName: 'Opus 5',
      description: 'Best for everyday, complex tasks',
    },
    {
      raw: { value: 'claude-fable-5-1[1m]', displayName: 'Fable', description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks' },
      displayName: 'Fable 5.1',
      description: 'Most capable for your hardest and longest-running tasks',
    },
    {
      raw: { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5 · Efficient for routine tasks · $2/$10 per Mtok' },
      displayName: 'Sonnet 5',
      description: 'Efficient for routine tasks',
    },
    {
      raw: { value: 'haiku', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers · $1/$5 per Mtok' },
      displayName: 'Haiku 4.5',
      description: 'Fastest for quick answers',
    },
  ];

  test.each(cases)('promotes the version into $displayName', ({ raw, displayName, description }) => {
    const out = normalizeModelRow(raw);
    expect(out.displayName).toBe(displayName);
    expect(out.description).toBe(description);
  });

  test('never leaves pricing in the description', () => {
    for (const { raw } of cases) {
      expect(normalizeModelRow(raw).description).not.toMatch(/\$|Mtok/i);
    }
  });

  test('keeps a row whose lead segment is prose rather than a name', () => {
    // The CLI's `default` row reads that way. The catalog drops it before this
    // runs, but the guard is what stops a future row of the same shape being
    // labelled with its own description.
    const out = normalizeModelRow({
      value: 'default',
      displayName: 'Default (recommended)',
      description: 'Use the default model (currently Opus 5 (1M context)) · $5/$25 per Mtok',
    });
    expect(out.displayName).toBe('Default (recommended)');
    expect(out.description).toBe('Use the default model (currently Opus 5 (1M context))');
  });

  test('leaves the identifying fields untouched', () => {
    const raw = { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', displayName: 'Opus', description: 'Opus 5 · x', supportsAdaptiveThinking: true };
    const out = normalizeModelRow(raw);
    expect(out.value).toBe('opus[1m]');
    expect(out.resolvedModel).toBe('claude-opus-5[1m]');
    expect(out.supportsAdaptiveThinking).toBe(true);
  });

  test('names the model the row resolves to when the description disagrees', () => {
    // Verbatim from CLI 0.3.280 run with ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-8:
    // the alias is remapped, the prose is not. Labelled from the prose, the
    // menu offered "Opus 5.5" and every turn ran on 4.8.
    const out = normalizeModelRow({
      value: 'opus',
      resolvedModel: 'claude-opus-4-8',
      displayName: 'Opus',
      description: 'Opus 5.5 · Best for everyday, complex tasks',
    });
    expect(out.displayName).toBe('Opus 4.8');
    expect(out.description).toBe('Best for everyday, complex tasks');
  });

  test('keeps the promoted name when resolvedModel agrees with it', () => {
    const rows = [
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 with 1M context · x' },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Haiku 4.5 · x' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5 · x' },
      // An id this cannot parse leaves the prose in charge.
      { value: 'opus', resolvedModel: 'us.anthropic.opus-v1:0', displayName: 'Opus', description: 'Opus 5.5 · x' },
    ];
    expect(rows.map(r => normalizeModelRow(r).displayName))
      .toEqual(['Opus 5.5', 'Haiku 4.5', 'Sonnet 5', 'Opus 5.5']);
  });

  test('handles a row with no description', () => {
    const out = normalizeModelRow({ value: 'x', displayName: 'Opus 4.8' });
    expect(out.displayName).toBe('Opus 4.8');
    expect(out.description).toBe('');
  });

  test('passes through non-objects', () => {
    expect(normalizeModelRow(null)).toBeNull();
  });
});

describe('hasOneMContext', () => {
  test('detects the CLI 1M build suffix', () => {
    expect(hasOneMContext('claude-opus-5[1m]')).toBe(true);
    expect(hasOneMContext('opus[1m]')).toBe(true);
  });

  test('is false for a plain id', () => {
    expect(hasOneMContext('claude-opus-5')).toBe(false);
    expect(hasOneMContext('haiku')).toBe(false);
  });

  test('tolerates non-strings', () => {
    expect(hasOneMContext(undefined)).toBe(false);
    expect(hasOneMContext(null)).toBe(false);
  });
});

describe('matchModel — misses and single-row form', () => {
  test('returns null for an unknown id', () => {
    expect(matchModel(MENU_MODELS, 'gpt-4')).toBeNull();
  });

  test('returns null on empty input rather than throwing', () => {
    expect(matchModel(MENU_MODELS, '')).toBeNull();
    expect(matchModel(null, 'sonnet')).toBeNull();
  });

  test('single-row form answers "does this row cover the selection"', () => {
    // How the renderer marks the active row.
    const row = MENU_MODELS[0];
    expect(matchModel([row], 'claude-opus-5')).toBe(row);
    expect(matchModel([row], 'sonnet')).toBeNull();
  });
});

describe('orderPrimary', () => {
  test('puts Fable above Opus, against the CLI order', () => {
    // The CLI ships Opus first; we surface the more capable model first.
    const ordered = orderPrimary(MENU_MODELS).map(m => m.value);
    expect(ordered.indexOf('claude-fable-5-1[1m]')).toBeLessThan(ordered.indexOf('opus[1m]'));
  });

  test('orders the families fable → mythos → opus → sonnet → haiku', () => {
    const rows = [...MENU_MODELS, { value: 'claude-mythos-5-2[1m]', resolvedModel: 'claude-mythos-5-2' }];
    expect(orderPrimary(rows).map(m => m.value)).toEqual([
      'claude-fable-5-1[1m]', 'claude-mythos-5-2[1m]', 'opus[1m]', 'sonnet', 'haiku',
    ]);
  });

  test('is stable within a family', () => {
    // Two Opus builds keep the order the CLI gave them.
    const rows = [
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]' },
      { value: 'opus', resolvedModel: 'claude-opus-5' },
    ];
    expect(orderPrimary(rows).map(m => m.value)).toEqual(['opus[1m]', 'opus']);
  });

  test('sorts an unrecognised family last without dropping it', () => {
    const rows = [{ value: 'mystery-model' }, { value: 'sonnet', resolvedModel: 'claude-sonnet-5' }];
    expect(orderPrimary(rows).map(m => m.value)).toEqual(['sonnet', 'mystery-model']);
  });

  test('does not mutate its input', () => {
    const rows = [...MENU_MODELS];
    orderPrimary(rows);
    expect(rows).toEqual(MENU_MODELS);
  });

  test('tolerates a non-array', () => {
    expect(orderPrimary(null)).toEqual([]);
  });
});

// What CLI 0.3.284 returned on this account when it served its published
// catalog (flag `tengu_delegated_quail`) instead of the compiled list: the
// current lineup, then every older model it still accepts, with nothing in a
// row to tell the two apart.
const SERVED_CLI_MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'For your toughest challenges' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
  { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', description: 'Efficient for routine tasks' },
  { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', description: 'Best for everyday, complex tasks' },
  { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: 'Most capable for your hardest and longest-running tasks' },
  { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Best for everyday, complex tasks' },
  { value: 'claude-opus-4-7', resolvedModel: 'claude-opus-4-7', displayName: 'Opus 4.7', description: 'Best for everyday, complex tasks' },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Best for everyday, complex tasks' },
  { value: 'claude-sonnet-4-6', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Efficient for routine tasks' },
];
const SERVED_OLDER = ['claude-sonnet-5', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6'];

// What CLI 0.3.322 returned on an account without Mythos (served catalog):
// Fable 5.2 behind the `fable` alias, Fable 5.1 appended with the older models.
const SERVED_322_MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable for your hardest and longest-running tasks' },
  { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', description: 'Best for everyday, complex tasks' },
  { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: 'Most capable for your hardest and longest-running tasks' },
];

// What CLI 0.3.322 served on 2026-11-12 to an account the Models API lists
// Fable 5.2 for: its per-account menu still offered Fable 5.1, by explicit id,
// and no Fable 5.2 at all.
const SERVED_322_FABLE_51 = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'For your toughest challenges' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
  { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', description: 'Efficient for routine tasks' },
  { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', description: 'Best for everyday, complex tasks' },
  { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: 'Most capable for your hardest and longest-running tasks' },
  { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Best for everyday, complex tasks' },
  { value: 'claude-opus-4-7', resolvedModel: 'claude-opus-4-7', displayName: 'Opus 4.7', description: 'Best for everyday, complex tasks' },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Best for everyday, complex tasks' },
  { value: 'claude-sonnet-4-6', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Efficient for routine tasks' },
];

// A Mythos row as the CLI would list it, shaped like its Fable row. CLI 0.3.322
// lists none, even for an admitted account (ACCOUNT_GATED_MODELS covers that),
// but a CLI that starts to must still land it in the right place.
const MYTHOS_ROW = { value: 'claude-mythos-5-2[1m]', resolvedModel: 'claude-mythos-5-2', displayName: 'Mythos', description: 'Mythos 5.2 · For your toughest challenges' };

// The pipeline ModelCatalogService._shape runs on every read.
function tiers(raw) {
  const { current, superseded } = splitSuperseded(dropDefaultAlias(raw).map(normalizeModelRow));
  const primary = orderPrimary(current);
  return { primary, legacy: legacyTier(primary, superseded) };
}

describe('splitSuperseded', () => {
  test('takes the older models a served catalog appends out of the lineup', () => {
    const { current, superseded } = splitSuperseded(dropDefaultAlias(SERVED_CLI_MODELS));
    expect(current.map(m => m.value)).toEqual(['opus', 'claude-fable-5-1', 'sonnet', 'haiku']);
    expect(superseded.map(m => m.value)).toEqual(SERVED_OLDER);
  });

  test('gives the compiled list back untouched', () => {
    // One version per family, which is every catalog the CLI built before it
    // could serve one. Nothing to demote, and order is preserved.
    const { current, superseded } = splitSuperseded(MENU_MODELS);
    expect(current).toEqual(MENU_MODELS);
    expect(superseded).toEqual([]);
  });

  test('never demotes an alias row, even one pointing at an older version', () => {
    // ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-8 remaps the alias on purpose.
    const rows = [
      { value: 'opus', resolvedModel: 'claude-opus-4-8' },
      { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
    ];
    expect(splitSuperseded(rows).superseded).toEqual([]);
  });

  test('keeps both context builds of one version', () => {
    const rows = [
      { value: 'opus', resolvedModel: 'claude-opus-5-5' },
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]' },
      { value: 'claude-opus-5-5[1m]', resolvedModel: 'claude-opus-5-5[1m]' },
    ];
    expect(splitSuperseded(rows).superseded).toEqual([]);
  });

  test('compares minor versions, and ignores a trailing date', () => {
    const rows = [
      { value: 'claude-haiku-4-5-20251001' },
      { value: 'claude-haiku-4-6' },
      { value: 'claude-opus-4-10' },
      { value: 'claude-opus-4-8' },
    ];
    expect(splitSuperseded(rows).superseded.map(m => m.value))
      .toEqual(['claude-haiku-4-5-20251001', 'claude-opus-4-8']);
  });

  test('leaves an id it cannot place where the CLI put it', () => {
    const rows = [
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5' },
      { value: 'us.anthropic.claude-sonnet-4-6' },
      { value: 'mystery-model' },
    ];
    expect(splitSuperseded(rows).current).toEqual(rows);
  });

  test('tolerates missing arguments', () => {
    expect(splitSuperseded(null)).toEqual({ current: [], superseded: [] });
  });
});

describe('legacyTier', () => {
  test('a served catalog fills More models instead of the primary menu', () => {
    const { primary, legacy } = tiers(SERVED_CLI_MODELS);

    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.1', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 4.5']);
    for (const id of SERVED_OLDER) {
      expect(legacy.filter(m => baseModelId(m.value) === id)).toHaveLength(1);
    }
  });

  test('a served catalog and the compiled one produce the same menus', () => {
    // What the compiled list looked like on the same CLI, the same day.
    const compiled = [
      SERVED_CLI_MODELS[0],
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'claude-fable-5-1[1m]', resolvedModel: 'claude-fable-5-1', displayName: 'Fable', description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Sonnet 5.5 · Efficient for routine tasks' },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers' },
    ];
    const names = ({ primary, legacy }) => ({
      primary: primary.map(m => m.displayName),
      legacy: legacy.map(m => baseModelId(m.value)).sort(),
    });
    // The curated list may lack a model the served catalog carries; that row
    // is the only difference allowed, and only in More models.
    const served = names(tiers(SERVED_CLI_MODELS));
    const fromCompiled = names(tiers(compiled));
    expect(served.primary).toEqual(fromCompiled.primary);
    expect(fromCompiled.legacy.every(id => served.legacy.includes(id))).toBe(true);
  });

  test('prefers the curated row to the CLI one', () => {
    const { legacy } = tiers(SERVED_CLI_MODELS);
    const curated = LEGACY_MODELS.find(m => m.value === 'claude-opus-4-8');
    expect(legacy.find(m => m.value === 'claude-opus-4-8')).toBe(curated);
  });

  test('files a CLI-only row with its own family', () => {
    const extra = { value: 'claude-opus-4-5', resolvedModel: 'claude-opus-4-5', displayName: 'Opus 4.5' };
    const legacy = legacyTier([], [extra]);
    const at = legacy.indexOf(extra);
    expect(at).toBeGreaterThan(-1);
    expect(legacy.slice(at + 1).some(m => modelFamily(m) === 'opus')).toBe(false);
    expect(legacy.slice(at + 1).every(m => modelFamily(m) !== 'fable')).toBe(true);
  });

  test('never lists one model in both menus', () => {
    // An alias remapped onto the model an explicit row also names.
    const primary = [
      { value: 'opus', resolvedModel: 'claude-opus-4-8' },
      { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5' },
    ];
    const superseded = [{ value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8' }];
    expect(legacyTier(primary, superseded).find(m => baseModelId(m.value) === 'claude-opus-4-8')).toBeUndefined();
  });

  test('with nothing superseded it is the curated tier', () => {
    expect(legacyTier(MENU_MODELS, [])).toEqual(dedupeLegacy(MENU_MODELS, LEGACY_MODELS));
  });
});

describe('Fable 5.2 and Mythos 5.2 (CLI 0.3.322)', () => {
  test('Fable 5.2 leads the menu and Fable 5.1 moves to More models', () => {
    const { primary, legacy } = tiers(SERVED_322_MODELS);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
    expect(legacy.filter(m => baseModelId(m.value) === 'claude-fable-5-1')).toHaveLength(1);
  });

  test('the CLI catalog alone offers no Mythos', () => {
    const { primary, legacy } = tiers(SERVED_322_MODELS);
    expect([...primary, ...legacy].filter(m => modelFamily(m) === 'mythos')).toEqual([]);
  });

  test('a CLI that lists Mythos gets it next to Fable, by name', () => {
    const [defaultRow, opus, fable, ...rest] = SERVED_322_MODELS;
    const { primary } = tiers([defaultRow, opus, fable, MYTHOS_ROW, ...rest]);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Mythos 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
  });

  test('an older Mythos the CLI appends is superseded like any other family', () => {
    const older = { value: 'claude-mythos-5-1', resolvedModel: 'claude-mythos-5-1', displayName: 'Mythos 5.1', description: 'For your toughest challenges' };
    const { primary, legacy } = tiers([...SERVED_322_MODELS, MYTHOS_ROW, older]);
    expect(primary.filter(m => modelFamily(m) === 'mythos').map(m => m.displayName)).toEqual(['Mythos 5.2']);
    expect(legacy.map(m => m.value)).toContain('claude-mythos-5-1');
  });
});

describe('withAccountModels', () => {
  // What the Models API listed for each account on 2026-11-11.
  const ADMITTED = ['claude-mythos-5-2', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-mythos-5-1', 'claude-fable-5-1'];
  const NOT_ADMITTED = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-fable-5-1'];

  test('adds Mythos 5.2 next to Fable and Mythos 5.1 under More models', () => {
    const { primary, legacy } = withAccountModels(tiers(SERVED_322_MODELS), ADMITTED);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Mythos 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
    expect(legacy.map(m => m.displayName).slice(0, 3)).toEqual(['Fable 5.1', 'Fable 5', 'Mythos 5.1']);
  });

  test('adds nothing for an account the Models API lists no Mythos for', () => {
    const catalog = tiers(SERVED_322_MODELS);
    expect(withAccountModels(catalog, NOT_ADMITTED)).toBe(catalog);
  });

  test('adds nothing while the account\'s list is unknown', () => {
    const catalog = tiers(SERVED_322_MODELS);
    expect(withAccountModels(catalog, null)).toBe(catalog);
    expect(withAccountModels(catalog, [])).toBe(catalog);
  });

  test('never adds a row the catalog already has', () => {
    const [defaultRow, opus, fable, ...rest] = SERVED_322_MODELS;
    const catalog = tiers([defaultRow, opus, fable, MYTHOS_ROW, ...rest]);
    const { primary } = withAccountModels(catalog, ADMITTED);
    expect(primary.filter(m => modelFamily(m) === 'mythos')).toHaveLength(1);
  });

  test('puts Fable 5.2 in place of the Fable 5.1 a lagging CLI still offers', () => {
    const { primary, legacy } = withAccountModels(tiers(SERVED_322_FABLE_51), NOT_ADMITTED);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
    const fable51 = legacy.filter(m => baseModelId(m.value) === 'claude-fable-5-1');
    expect(fable51).toEqual([LEGACY_MODELS.find(m => m.value === 'claude-fable-5-1')]);
    expect(legacy.map(m => m.displayName).slice(0, 2)).toEqual(['Fable 5.1', 'Fable 5']);
  });

  test('does the same next to Mythos for an admitted account', () => {
    const { primary, legacy } = withAccountModels(tiers(SERVED_322_FABLE_51), ADMITTED);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Mythos 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
    expect(legacy.map(m => m.displayName).slice(0, 3)).toEqual(['Fable 5.1', 'Fable 5', 'Mythos 5.1']);
  });

  test('moves a Mythos 5.1 the CLI lists by id under More models once Mythos 5.2 is added', () => {
    // Served the same day, between two launches that listed no Mythos at all.
    const mythos51 = { value: 'claude-mythos-5-1', resolvedModel: 'claude-mythos-5-1', displayName: 'Mythos 5.1', description: '' };
    const { primary, legacy } = withAccountModels(tiers([...SERVED_322_FABLE_51, mythos51]), ADMITTED);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Mythos 5.2', 'Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
    const rows = legacy.filter(m => modelFamily(m) === 'mythos');
    expect(rows.map(m => [m.displayName, m.description])).toEqual([['Mythos 5.1', 'Previous generation Mythos']]);
  });

  test('leaves Fable 5.1 alone for an account the Models API lists no Fable 5.2 for', () => {
    const catalog = tiers(SERVED_322_FABLE_51);
    expect(withAccountModels(catalog, ['claude-opus-5-5', 'claude-fable-5-1'])).toBe(catalog);
  });

  test('a gated row is premium and matches the ids the stream reports', () => {
    const models = (({ primary, legacy }) => [...primary, ...legacy])(withAccountModels(tiers(SERVED_322_MODELS), ADMITTED));
    const row = matchModel(models, 'claude-mythos-5-2[1m]');
    expect(row?.displayName).toBe('Mythos 5.2');
    expect(modelTier(row)).toBe('premium');
  });
});

describe('dedupeLegacy', () => {
  test('drops a legacy entry the primary tier already covers', () => {
    const primary = [{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }];
    const result = dedupeLegacy(primary, LEGACY_MODELS);
    expect(result.find(m => m.value === 'claude-opus-4-8')).toBeUndefined();
    expect(result.find(m => m.value === 'claude-opus-4-7')).toBeDefined();
  });

  test('matches on resolvedModel, not just value', () => {
    // The real promotion case: the CLI lists Fable 5.1 as 'claude-fable-5-1[1m]'
    // while the legacy list holds the plain id of the model it replaced.
    const primary = [{ value: 'claude-fable-5[1m]', resolvedModel: 'claude-fable-5' }];
    const result = dedupeLegacy(primary, LEGACY_MODELS);
    expect(result.find(m => m.value === 'claude-fable-5')).toBeUndefined();
  });

  test('keeps the whole legacy tier when nothing overlaps', () => {
    const primary = [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5-5' }];
    expect(dedupeLegacy(primary, LEGACY_MODELS)).toHaveLength(LEGACY_MODELS.length);
  });

  test('hides a legacy row the CLI has not stopped advertising yet', () => {
    // The state every install is in between an app release and the SDK bump
    // that follows it: Opus 5 and Sonnet 5 sit in the legacy tier because
    // Opus 5.5 and Sonnet 5.5 replaced them, while the bundled CLI still lists
    // both as primary. Each must appear once, in the tier the CLI puts it in,
    // not in both menus at once.
    const result = dedupeLegacy(MENU_MODELS, LEGACY_MODELS);
    expect(result.find(m => m.value === 'claude-opus-5')).toBeUndefined();
    expect(result.find(m => m.value === 'claude-sonnet-5')).toBeUndefined();
    // Same for Haiku 4.5: in this catalog `haiku` still resolves to it, as it
    // did before CLI 2.1.293 moved the alias to Haiku 5.5. And for Fable 5.1,
    // which this catalog still offers as the current Fable.
    expect(result.find(m => m.value === 'claude-haiku-4-5-20251001')).toBeUndefined();
    expect(result.find(m => m.value === 'claude-fable-5-1')).toBeUndefined();
    expect(result).toHaveLength(LEGACY_MODELS.length - 4);
  });

  test('tolerates missing arguments', () => {
    expect(dedupeLegacy(null, null)).toEqual([]);
    expect(dedupeLegacy([], LEGACY_MODELS)).toHaveLength(LEGACY_MODELS.length);
  });
});

describe('resolveModelSelection', () => {
  // The footer paints twice: once on whatever catalog is loaded, once after the
  // CLI answers. Both passes go through here, so the interesting cases are the
  // ones where the two passes see different catalogs.
  const FALLBACK = [...orderPrimary(FALLBACK_PRIMARY), ...dedupeLegacy(FALLBACK_PRIMARY, LEGACY_MODELS)];
  const CLI = [...orderPrimary(MENU_MODELS), ...dedupeLegacy(MENU_MODELS, LEGACY_MODELS)];

  test('shows the model the CLI recommends, by name', () => {
    // With nothing chosen the caller passes the CLI's recommendation as the
    // preference, so the chip names a model instead of reading "Default
    // (recommended)" for whichever one the CLI happens to favour.
    const res = resolveModelSelection(CLI, recommendedModelId(CLI_MODELS), false);
    expect(res.value).toBe('opus[1m]');
    expect(res.persist).toBe(false);
  });

  test('never resolves an unchosen state onto a premium model', () => {
    // Offline there is no recommendation to resolve, and the menu order leads
    // with Fable — which draws on a usage limit of its own. A state nobody
    // chose must not be one of those.
    const cold = resolveModelSelection(FALLBACK, '', false);
    expect(modelTier(cold.value)).toBe('standard');
    expect(cold.persist).toBe(false);
  });

  test('never persists a selection nobody made', () => {
    // Second pass of a cold start: `preferred` is the id the first pass derived,
    // not a preference. Storing it froze the race into settings.json.
    const derived = resolveModelSelection(FALLBACK, '', false);
    const second = resolveModelSelection(CLI, derived.value, false);
    expect(derived.persist).toBe(false);
    expect(second.persist).toBe(false);
  });

  test('still upgrades a stored id to the build the CLI advertises', () => {
    // The one case that *should* write: a real choice of 'claude-opus-5' adopts
    // the CLI's 'opus[1m]' row, so the footer stops claiming the wrong context.
    const res = resolveModelSelection(CLI, 'claude-opus-5', true);
    expect(res.value).toBe('opus[1m]');
    expect(res.persist).toBe(true);
  });

  test('does not rewrite a choice that already matches', () => {
    const res = resolveModelSelection(CLI, 'sonnet', true);
    expect(res.value).toBe('sonnet');
    expect(res.persist).toBe(false);
  });

  test('shows an id the catalog does not cover rather than swapping it', () => {
    const res = resolveModelSelection(CLI, 'claude-opus-3', true);
    expect(res.label).toBe('opus-3');
    expect(res.value).toBe('claude-opus-3');
    expect(res.persist).toBe(false);
  });

  test('returns null when there is nothing at all to paint', () => {
    expect(resolveModelSelection([], '', false)).toBeNull();
    expect(resolveModelSelection(null, '', false)).toBeNull();
  });
});

describe('catalog contents', () => {
  test('no tier offers the CLI default alias', () => {
    // The picker lists models by name; "make this the default for new
    // conversations" covers what the alias row was there for.
    expect(FALLBACK_PRIMARY.find(m => m.value === DEFAULT_ALIAS)).toBeUndefined();
    expect(LEGACY_MODELS.find(m => m.value === DEFAULT_ALIAS)).toBeUndefined();
    expect(dropDefaultAlias(CLI_MODELS).find(m => m.value === DEFAULT_ALIAS)).toBeUndefined();
  });

  test('the offline tier can still name a standard-tier model', () => {
    // What `resolveModelSelection` falls back to when no recommendation exists.
    expect(FALLBACK_PRIMARY.some(m => modelTier(m) === 'standard')).toBe(true);
  });

  test('the workflow node accepts the current Fable, Opus and Sonnet ids', () => {
    // Regression guard: this list gates `claude` node validation, and an id
    // missing from it is not rejected — `claude.node.js` silently swaps it for
    // null, so the automation runs on the inherited model without saying so.
    // Fable 5.1 was rejected that way while only Fable 5 was listed.
    expect(CLAUDE_MODEL_VALUES).toContain('claude-fable-5-2');
    expect(CLAUDE_MODEL_VALUES).toContain('claude-opus-5-5');
    expect(CLAUDE_MODEL_VALUES).toContain('claude-sonnet-5-5');
  });

  test('the offline tier offers the current Fable, not the one it replaced', () => {
    expect(FALLBACK_PRIMARY.map(m => m.value)).toContain('claude-fable-5-2');
    expect(FALLBACK_PRIMARY.map(m => m.value)).not.toContain('claude-fable-5-1');
  });

  test('no list shown to every account offers Mythos', () => {
    // Mythos runs only on the accounts admitted to it, so its rows live in
    // ACCOUNT_GATED_MODELS and reach a menu through withAccountModels alone.
    const ids = [
      ...CLAUDE_MODEL_VALUES,
      ...MODEL_OPTIONS.map(o => o.value),
      ...LEGACY_MODELS.map(m => m.value),
      ...FALLBACK_PRIMARY.map(m => m.value),
    ];
    expect(ids.filter(id => modelFamily(id) === 'mythos')).toEqual([]);
  });

  test('a model demoted to the legacy tier stays selectable everywhere else', () => {
    // Moving Fable 5.1, Opus 5 or Sonnet 5 into "More models" must not take it
    // out of the workflow node's accepted values: existing automations name it.
    for (const id of ['claude-fable-5-1', 'claude-opus-5', 'claude-sonnet-5']) {
      expect(LEGACY_MODELS.find(m => m.value === id)).toBeDefined();
      expect(CLAUDE_MODEL_VALUES).toContain(id);
      expect(MODEL_OPTIONS.find(o => o.value === id)).toBeDefined();
    }
  });

  test('every catalog row carries what the picker renders', () => {
    for (const m of [...FALLBACK_PRIMARY, ...LEGACY_MODELS]) {
      expect(typeof m.value).toBe('string');
      expect(m.value.length).toBeGreaterThan(0);
      expect(typeof m.displayName).toBe('string');
    }
  });

});

describe('modelFamily / modelTier', () => {
  test('reads the family off the resolved id, not the advertised value', () => {
    // The CLI's `default` row is the extreme case: its value names no family at
    // all, and `recommended` is read off exactly this.
    expect(modelFamily(CLI_MODELS[0])).toBe('opus');
    expect(modelFamily('claude-fable-5-1[1m]')).toBe('fable');
    expect(modelFamily({ value: 'sonnet' })).toBe('sonnet');
    expect(modelFamily('claude-haiku-4-5-20251001')).toBe('haiku');
  });

  test('flags Fable and Mythos as premium in both tiers, everything else as standard', () => {
    expect(modelTier(CLI_MODELS[2])).toBe('premium');
    expect(modelTier(LEGACY_MODELS.find(m => m.value === 'claude-fable-5'))).toBe('premium');
    expect(modelTier(LEGACY_MODELS.find(m => m.value === 'claude-fable-5-1'))).toBe('premium');
    expect(modelFamily(MYTHOS_ROW)).toBe('mythos');
    expect(modelTier(MYTHOS_ROW)).toBe('premium');
    expect(modelTier(CLI_MODELS[1])).toBe('standard');
    expect(modelTier(MENU_MODELS[0])).toBe('standard');
    expect(modelTier('haiku')).toBe('standard');
  });

  test('an id it cannot place has no family and is never dressed up as costly', () => {
    expect(modelFamily('gpt-5')).toBe('');
    expect(modelTier('')).toBe('standard');
    expect(modelTier(null)).toBe('standard');
  });
});

describe('uncataloguedModelLabel', () => {
  test('keeps the whole version of an id no row covers', () => {
    // The footer's old fallback, split('-').slice(1, 3), read 'claude-opus-5-5'
    // as 'opus-5': the previous model's name for the one actually running.
    expect(uncataloguedModelLabel('claude-opus-5-5')).toBe('opus-5-5');
    expect(uncataloguedModelLabel('claude-opus-5-5[1m]')).toBe('opus-5-5[1m]');
  });

  test('is what resolveModelSelection shows for an id it cannot place', () => {
    expect(resolveModelSelection([], 'claude-opus-5-5', true).label).toBe(uncataloguedModelLabel('claude-opus-5-5'));
  });

  test('tolerates a missing id', () => {
    expect(uncataloguedModelLabel(undefined)).toBe('');
  });
});

describe('Opus 5.6 and Sonnet 5.6 ahead of CLI 0.3.355', () => {
  // What CLI 0.3.355 served on 2026-12-22: it knows both 5.6 ids, but its
  // aliases still resolve to the 5.5 builds.
  const SERVED_355 = [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · For complex work and everyday tasks' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'For your toughest challenges', overflow: true },
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers', overflow: true },
    { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', description: 'Most efficient for simpler tasks', overflow: true },
    { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', description: 'For complex work and everyday tasks', overflow: true },
    { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: 'For your toughest challenges', overflow: true },
    { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'For complex work and everyday tasks', overflow: true },
  ];
  // What the Models API listed for the same account that day.
  const LISTED = ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1'];

  test('the 5.6 builds take the menu and the lagging aliases move to More models', () => {
    const { primary, legacy } = withAccountModels(tiers(SERVED_355), LISTED);
    expect(primary.map(m => m.displayName)).toEqual(['Fable 5.2', 'Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5']);
    expect(legacy.filter(m => m.value === 'opus').map(m => m.displayName)).toEqual(['Opus 5.5']);
    expect(legacy.filter(m => m.value === 'sonnet').map(m => m.displayName)).toEqual(['Sonnet 5.5']);
  });

  test('a setting or a stream naming the 5.5 alias still finds its row', () => {
    const { primary, legacy } = withAccountModels(tiers(SERVED_355), LISTED);
    const all = [...primary, ...legacy];
    expect(matchModel(all, 'opus').displayName).toBe('Opus 5.5');
    expect(matchModel(all, 'claude-opus-5-5').displayName).toBe('Opus 5.5');
    expect(matchModel(all, 'claude-opus-5-6').displayName).toBe('Opus 5.6');
  });

  test('an account the Models API lists no 5.6 for keeps the CLI menu', () => {
    const catalog = tiers(SERVED_355);
    expect(withAccountModels(catalog, LISTED.filter(id => !id.endsWith('5-6')))).toBe(catalog);
  });

  test('a CLI whose aliases moved to 5.6 gets nothing added', () => {
    const moved = SERVED_355.map(m => ({ ...m, resolvedModel: m.resolvedModel.replace(/-(opus|sonnet)-5-5$/, '-$1-5-6') }));
    const catalog = tiers(moved);
    expect(withAccountModels(catalog, LISTED)).toBe(catalog);
  });

  test('the workflow node and the offline fallback know both ids', () => {
    expect(CLAUDE_MODEL_VALUES).toEqual(expect.arrayContaining(['claude-opus-5-6', 'claude-sonnet-5-6']));
    expect(MODEL_OPTIONS.map(o => o.value)).toEqual(CLAUDE_MODEL_VALUES);
  });
});
