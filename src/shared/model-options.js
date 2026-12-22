/**
 * model-options.js
 * Single source of truth for Claude model / effort choices.
 *
 * Two audiences, two shapes:
 *
 * 1. The `claude` workflow node (graph editor combo widgets, the rich
 *    claude-config field, and the .node.js validators in the main process)
 *    consumes the flat `CLAUDE_MODEL_VALUES` / `MODEL_OPTIONS` lists below.
 *
 * 2. The chat model picker consumes a two-tier catalog built at runtime by
 *    `ModelCatalogService`: the primary tier comes from the Claude CLI
 *    (`initializationResult().models`), so it follows CLI upgrades on its own;
 *    the legacy tier is `LEGACY_MODELS` here, curated by hand.
 *
 * Why a hand-curated legacy tier: the CLI only advertises the current lineup
 * (it dropped Fable 5 the day Fable 5.1 shipped), but it still *accepts* older
 * ids. Keeping them here is what lets "More models" stay useful without the
 * primary tier going stale.
 *
 * Why Mythos appears in none of those lists: it is reserved to the accounts
 * admitted to it, and every one of them is shown to every account. Nor does the
 * CLI's menu carry it, even for an admitted account. Its rows live apart, in
 * `ACCOUNT_GATED_MODELS`, and reach the chat picker through
 * `withAccountModels` only when the Models API lists them for the tab's
 * account (see ModelAccessService).
 */

'use strict';

// Ordered list of accepted `model` property values ('' = inherit / auto).
const CLAUDE_MODEL_VALUES = [
  '',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
  'sonnet',
  'opus',
  'haiku',
];

// Human-readable labels, in the same order.
const MODEL_OPTIONS = [
  { value: '',                  label: 'Default (inherit)' },
  { value: 'claude-fable-5-2',  label: 'Fable 5.2' },
  { value: 'claude-fable-5-1',  label: 'Fable 5.1' },
  { value: 'claude-fable-5',    label: 'Fable 5' },
  { value: 'claude-opus-5-6',   label: 'Opus 5.6' },
  { value: 'claude-opus-5-5',   label: 'Opus 5.5' },
  { value: 'claude-opus-5',     label: 'Opus 5' },
  { value: 'claude-opus-4-8',   label: 'Opus 4.8' },
  { value: 'claude-opus-4-7',   label: 'Opus 4.7' },
  { value: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { value: 'claude-sonnet-5',   label: 'Sonnet 5' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-5-5',  label: 'Haiku 5.5' },
  { value: 'claude-haiku-4-5',  label: 'Haiku 4.5' },
  { value: 'sonnet',            label: 'Sonnet (alias)' },
  { value: 'opus',              label: 'Opus (alias)' },
  { value: 'haiku',             label: 'Haiku (alias)' },
];

// Ordered list of accepted `effort` property values ('' = inherit / auto).
const EFFORT_VALUES = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_OPTIONS = [
  { value: '',       label: 'Default (inherit)' },
  { value: 'low',    label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high',   label: 'High' },
  { value: 'xhigh',  label: 'XHigh' },
  { value: 'max',    label: 'Max' },
];

// ── Subagent effort ─────────────────────────────────────────────────────────

/**
 * The effort a session's subagents run at when nothing else names one: not
 * their agent definition, not the Agent tool call, not the user. Without it
 * they inherit the session's effort. Handed to the CLI as an environment
 * variable (CLI 2.1.316+; an older CLI ignores it), so it is fixed for the
 * life of the CLI process and a change applies from the next session.
 */
const SUBAGENT_EFFORT_ENV = 'CLAUDE_CODE_SUBAGENT_EFFORT';
const SUBAGENT_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A subagent effort level, or null for "not set" (anything else, '' included).
 * @param {*} value
 * @returns {string|null}
 */
function normalizeSubagentEffort(value) {
  return SUBAGENT_EFFORT_LEVELS.includes(value) ? value : null;
}

/**
 * The environment a CLI should get for this subagent effort. Returns `env`
 * itself when there is no level, so whatever the user exported is left alone.
 * @param {Object} env
 * @param {*} level
 * @returns {Object}
 */
function withSubagentEffort(env, level) {
  const effort = normalizeSubagentEffort(level);
  return effort ? { ...env, [SUBAGENT_EFFORT_ENV]: effort } : env;
}

// ── Chat catalog ────────────────────────────────────────────────────────────

const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// xhigh arrived with Opus 4.7; anything older tops out at high/max.
const PRE_4_7_EFFORTS = ['low', 'medium', 'high', 'max'];

/**
 * The CLI's "whatever we currently recommend" row.
 *
 * Advertised by the CLI, deliberately **not** offered in the picker. As a menu
 * entry it read like a model of its own while resolving to whichever model the
 * CLI favours that week: someone who left it alone expecting Opus was running
 * Sonnet 5, and the menu said "Default (recommended)" either way. The list of
 * models plus the "use for new conversations" row already says everything that
 * entry was there to say, and says it with a name attached.
 *
 * The row survives as *data*: `recommendedModelId` reads the model it points
 * at, which is what the picker shows and pins when nothing has been chosen, and
 * `dropDefaultAlias` keeps the alias itself out of every menu.
 */
const DEFAULT_ALIAS = 'default';

/**
 * Models the CLI still accepts but no longer advertises. Shaped like the SDK's
 * `ModelInfo` so both tiers render through one code path.
 */
const LEGACY_MODELS = [
  {
    value: 'claude-fable-5-1',
    displayName: 'Fable 5.1',
    description: 'Previous generation Fable',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-fable-5',
    displayName: 'Fable 5',
    description: 'Older Fable generation',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-opus-5',
    displayName: 'Opus 5',
    description: 'Previous generation Opus',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-opus-4-8',
    displayName: 'Opus 4.8',
    description: 'Older Opus generation',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-opus-4-7',
    displayName: 'Opus 4.7',
    description: 'Long-horizon agentic work',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-opus-4-6',
    displayName: 'Opus 4.6',
    description: 'Older Opus generation',
    supportsEffort: true,
    supportedEffortLevels: PRE_4_7_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-sonnet-5',
    displayName: 'Sonnet 5',
    description: 'Previous generation Sonnet',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-sonnet-4-6',
    displayName: 'Sonnet 4.6',
    description: 'Older Sonnet generation',
    supportsEffort: true,
    supportedEffortLevels: PRE_4_7_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    // The `haiku` alias moved to Haiku 5.5 with CLI 2.1.293.
    value: 'claude-haiku-4-5-20251001',
    displayName: 'Haiku 4.5',
    description: 'Previous generation Haiku',
    supportsEffort: false,
    supportedEffortLevels: [],
    supportsAdaptiveThinking: false,
  },
];

/**
 * Used only when the CLI cannot be reached (offline, first launch, a spawn
 * that failed). Deliberately short: a stale fallback that pretends to be
 * exhaustive is worse than one that obviously isn't.
 *
 * Carries no recommendation, because offline there is none to read: the CLI is
 * the only thing that knows which model it currently favours. With nothing
 * stored, `resolveModelSelection` falls back to the first standard-tier row and
 * never writes it down, so the CLI's answer still gets the last word.
 */
const FALLBACK_PRIMARY = [
  {
    value: 'claude-opus-5-6',
    displayName: 'Opus 5.6',
    description: 'Complex agentic coding and enterprise work',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-fable-5-2',
    displayName: 'Fable 5.2',
    description: 'Demanding reasoning and long-horizon agentic work',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-sonnet-5-6',
    displayName: 'Sonnet 5.6',
    description: 'Best combination of speed and intelligence',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
  {
    value: 'claude-haiku-5-5',
    displayName: 'Haiku 5.5',
    description: 'Fastest for quick answers',
    supportsEffort: true,
    supportedEffortLevels: ALL_EFFORTS,
    supportsAdaptiveThinking: true,
  },
];

/**
 * Models offered only to the accounts the Models API lists them for, one list
 * per tier. Never shown unconditionally: `withAccountModels` is the only way
 * in, and it needs the account's own model list.
 *
 * Two kinds of row live here. Mythos is reserved to admitted accounts and the
 * CLI's menu never lists it. Fable 5.2 is the CLI lagging: its menu comes from
 * a per-account server answer, and on 2026-11-12 that answer still offered
 * Fable 5.1 to accounts the Models API lists Fable 5.2 for. A CLI that lists
 * Fable 5.2 itself keeps its own row and this one is never added. Opus 5.6 and
 * Sonnet 5.6 are the same lag a release later: on 2026-12-22 the Models API
 * listed both while CLI 0.3.355 (which knows both ids) still pointed its
 * `opus` and `sonnet` aliases at the 5.5 builds.
 */
const ACCOUNT_GATED_MODELS = {
  primary: [
    {
      value: 'claude-fable-5-2',
      displayName: 'Fable 5.2',
      description: 'Demanding reasoning and long-horizon agentic work',
      supportsEffort: true,
      supportedEffortLevels: ALL_EFFORTS,
      supportsAdaptiveThinking: true,
    },
    {
      value: 'claude-mythos-5-2',
      displayName: 'Mythos 5.2',
      description: 'Demanding reasoning and long-horizon agentic work',
      supportsEffort: true,
      supportedEffortLevels: ALL_EFFORTS,
      supportsAdaptiveThinking: true,
    },
    {
      value: 'claude-opus-5-6',
      displayName: 'Opus 5.6',
      description: 'For complex work and everyday tasks',
      supportsEffort: true,
      supportedEffortLevels: ALL_EFFORTS,
      supportsAdaptiveThinking: true,
    },
    {
      value: 'claude-sonnet-5-6',
      displayName: 'Sonnet 5.6',
      description: 'Most efficient for simpler tasks',
      supportsEffort: true,
      supportedEffortLevels: ALL_EFFORTS,
      supportsAdaptiveThinking: true,
    },
  ],
  legacy: [
    {
      value: 'claude-mythos-5-1',
      displayName: 'Mythos 5.1',
      description: 'Previous generation Mythos',
      supportsEffort: true,
      supportedEffortLevels: ALL_EFFORTS,
      supportsAdaptiveThinking: true,
    },
  ],
};

/**
 * The catalog one account sees: `catalog` plus each gated row whose id
 * `available` lists, in its own tier. A row the catalog already covers is not
 * added twice, so a CLI that one day lists Mythos keeps its own row.
 *
 * An added row can be newer than the version the CLI offers for its family
 * (Fable 5.2 over the CLI's Fable 5.1). The CLI's row then moves to More
 * models, by the same rule `ModelCatalogService` applies to the CLI's own list,
 * and a curated legacy row wins over it so More models describes it the usual
 * way.
 *
 * An alias row goes the same way here, unlike in `splitSuperseded`, when an
 * added row is newer than the version it resolves to (the CLI's `opus` still on
 * Opus 5.5 once Opus 5.6 is added). There the alias is all the CLI offers for
 * its family, so it may be somebody's remap; here the account's own model list
 * names a newer build, and two rows for one family read as a duplicate. The
 * alias keeps its value in More models, so a tab or a setting holding `opus`
 * still finds it.
 *
 * @param {{primary: Array<object>, legacy: Array<object>}} catalog
 * @param {Array<string>|null} available Model ids the account may run, or
 *   null when unknown, which adds nothing.
 * @returns {object} `catalog` itself when there is nothing to add
 */
function withAccountModels(catalog, available) {
  if (!catalog || !Array.isArray(available) || available.length === 0) return catalog;
  const allowed = new Set(available.map(baseModelId));
  const known = [...(catalog.primary || []), ...(catalog.legacy || [])];
  const extra = tier => ACCOUNT_GATED_MODELS[tier]
    .filter(m => allowed.has(m.value) && !matchModel(known, m.value));
  const added = extra('primary');
  const addedLegacy = extra('legacy');
  if (added.length === 0 && addedLegacy.length === 0) return catalog;

  const split = splitSuperseded([...(catalog.primary || []), ...added]);
  const lagging = new Set(split.current.filter(m => !added.includes(m) && lagsBehind(m, added)));
  const current = split.current.filter(m => !lagging.has(m));
  const superseded = [...split.superseded, ...lagging];
  const gatedLegacy = ACCOUNT_GATED_MODELS.legacy.filter(m => allowed.has(m.value));
  const seen = new Set();
  const curated = [...LEGACY_MODELS, ...gatedLegacy, ...(catalog.legacy || [])].filter((m) => {
    const id = baseModelId(m.value);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return {
    ...catalog,
    primary: orderPrimary(current),
    legacy: legacyTier(current, superseded, curated),
  };
}

/**
 * Whether `row` resolves to an older version of a family one of `newer` covers.
 *
 * @param {object} row
 * @param {Array<object>} newer
 * @returns {boolean}
 */
function lagsBehind(row, newer) {
  const v = wireVersion(row?.resolvedModel || row?.value);
  if (!v) return false;
  return newer.some((m) => {
    const n = wireVersion(m.resolvedModel || m.value);
    return !!n && n.family === v.family && compareVersions(v, n) < 0;
  });
}

/**
 * Strip a CLI variant suffix: 'claude-opus-5[1m]' -> 'claude-opus-5'.
 *
 * The CLI advertises context variants as a bracketed suffix on the id. Two ids
 * that differ only by suffix are the same model, so identity comparisons have
 * to run on the base.
 */
function baseModelId(id) {
  if (typeof id !== 'string') return '';
  const bracket = id.indexOf('[');
  return bracket === -1 ? id : id.slice(0, bracket);
}

/**
 * Find the catalog row covering `id`.
 *
 * A persisted setting can hold any of three things: the exact `value` the CLI
 * advertises ('opus[1m]'), a canonical wire id ('claude-opus-5'), or a legacy
 * id chosen from the More models submenu. The stream adds a fourth spelling:
 * the CLI's init message names the model it is running the way `resolvedModel`
 * spells it ('claude-opus-5[1m]'), while the API answers with the bare wire id
 * ('claude-opus-5'). Match in that order of specificity so an exact hit always
 * wins over a base-id one — that is what keeps one turn's two spellings of one
 * model on a single row, instead of moving the label mid-answer.
 *
 * Rows reach here already stripped of the CLI's `default` alias
 * (`dropDefaultAlias`), so nothing has to guard against an id resolving onto a
 * row whose target moves between releases.
 *
 * @param {Array<object>} models Catalog rows (SDK ModelInfo shape).
 * @param {string} id Persisted or requested model id.
 * @returns {object|null}
 */
function matchModel(models, id) {
  if (!Array.isArray(models) || !id) return null;

  const byValue = models.find(m => m.value === id);
  if (byValue) return byValue;

  const exact = models.find(m => m.resolvedModel === id);
  if (exact) return exact;

  const base = baseModelId(id);
  if (!base) return null;
  return models.find(m => baseModelId(m.value) === base || baseModelId(m.resolvedModel) === base) || null;
}

/**
 * The concrete model the CLI's `default` row points at.
 *
 * Read before the alias is dropped, which is the whole trick: the row keeps
 * informing the picker without ever appearing in it. Empty when the catalog
 * carries no such row — the offline fallback, or a CLI that stopped
 * advertising one.
 *
 * @param {Array<object>} models Raw catalog rows, alias included.
 * @returns {string} a model id, or ''
 */
function recommendedModelId(models) {
  const alias = Array.isArray(models) ? models.find(m => m?.value === DEFAULT_ALIAS) : null;
  return alias ? String(alias.resolvedModel || '') : '';
}

/**
 * Every row except the CLI's `default` alias — the tier the menus render.
 *
 * @param {Array<object>} models
 * @returns {Array<object>}
 */
function dropDefaultAlias(models) {
  return Array.isArray(models) ? models.filter(m => m?.value !== DEFAULT_ALIAS) : [];
}

/**
 * Label for an id no catalog row covers.
 *
 * Deliberately literal. A prettified guess loses part of the version: the chat
 * footer used to take `split('-').slice(1, 3)`, which turned 'claude-opus-5-5'
 * into 'opus-5' and named the previous model for the one actually running.
 *
 * @param {string} id
 * @returns {string}
 */
function uncataloguedModelLabel(id) {
  return String(id || '').replace(/^claude-/, '');
}

/**
 * Decide what the picker should show, and whether that decision is worth
 * storing.
 *
 * Splits apart two questions the footer used to answer with one variable:
 * *which* model is active, and whether anyone actually chose it. A selection
 * merely derived from the catalog — the row shown when nothing is stored — must
 * never be written back. Persisting it turned a render race into a permanent
 * setting: a first paint that landed before the CLI catalog arrived saw a
 * different `primary[0]`, adopted it, and saved it as if the user had picked.
 *
 * @param {Array<object>} models Catalog rows, both tiers, in menu order.
 * @param {string} preferred The id in play — a stored setting, the one this
 *   view already resolved, or the CLI's own recommendation when nothing has
 *   been chosen. '' when even that is unknown.
 * @param {boolean} explicit Whether `preferred` came from a real choice.
 * @returns {{value: string, label: string, persist: boolean}|null} null when
 *   there is nothing to paint: no preference, and no catalog to default to.
 */
function resolveModelSelection(models, preferred, explicit) {
  const current = matchModel(models, preferred);
  if (current) {
    return {
      value: current.value,
      label: current.displayName,
      // Adopting the catalog's own id is worth storing only when the id it
      // replaces was a real choice. That is what upgrades a stored
      // 'claude-opus-5' to the CLI's 'opus[1m]' build — without inventing a
      // choice out of a value the picker itself supplied a moment earlier.
      persist: !!explicit && current.value !== preferred,
    };
  }

  if (!preferred) {
    // Nothing chosen *and* no recommendation to resolve — the offline fallback,
    // or a CLI that stopped advertising one. (The caller passes the CLI's
    // recommendation as `preferred` when it has one; see ChatView.)
    //
    // Lead with the first standard-tier row rather than `models[0]`: the menu
    // order puts the premium family first, and a state nobody chose must not
    // read as one that spends a usage limit of its own. `persist: false`, so
    // the CLI's answer still overwrites this on the next pass.
    const rows = Array.isArray(models) ? models : [];
    const first = rows.find(m => modelTier(m) === 'standard') || rows[0] || null;
    return first ? { value: first.value, label: first.displayName, persist: false } : null;
  }

  // An id the catalog doesn't cover — an older setting, or a CLI that moved on.
  // Show it rather than silently swapping the user's model.
  return { value: preferred, label: uncataloguedModelLabel(preferred), persist: false };
}

// A description segment that is purely pricing, e.g. "$5/$25 per Mtok".
const PRICE_SEGMENT = /^\$|per\s+Mtok/i;
// The CLI spells the large-context build into the prose too; the id already
// carries it, so repeating it in the label is noise.
const CONTEXT_NOTE = /\s*(?:with\s+1M\s+context|\(1M\s+context\))/i;
// Family and version out of a wire id: 'claude-haiku-4-5-20251001' -> haiku 4.5.
// The version is one or two short numeric segments, so a trailing date is not
// read as part of it.
const WIRE_VERSION = /(fable|mythos|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/;

/**
 * 'Opus 4.8' for 'claude-opus-4-8', or '' when the id does not spell a family
 * and version this way (a provider-prefixed id, an older naming scheme).
 *
 * @param {string} id
 * @returns {string}
 */
function wireModelName(id) {
  const v = wireVersion(id);
  if (!v) return '';
  const family = v.family[0].toUpperCase() + v.family.slice(1);
  return `${family} ${v.minor ? `${v.major}.${v.minor}` : v.major}`;
}

/**
 * Family and numeric version of a wire id, or null when it spells neither.
 *
 * @param {string} id e.g. 'claude-opus-4-8[1m]'
 * @returns {{family: string, major: number, minor: number}|null}
 */
function wireVersion(id) {
  const m = WIRE_VERSION.exec(baseModelId(id).toLowerCase());
  return m ? { family: m[1], major: Number(m[2]), minor: m[3] ? Number(m[3]) : 0 } : null;
}

function compareVersions(a, b) {
  return (a.major - b.major) || (a.minor - b.minor);
}

/**
 * Turn a CLI row into what the picker should actually show.
 *
 * The CLI splits the name across two fields — `displayName` is the bare family
 * ("Opus", "Fable") and the version hides in the first segment of the
 * description ("Opus 5 with 1M context · … · $5/$25 per Mtok"). Rendered as-is
 * that gives a menu of unversioned names with prices trailing every row.
 *
 * So: promote the versioned name into the label, drop the context note it
 * repeats, and strip pricing from the description. When the description's lead
 * segment isn't a name for this row at all, the label falls back to
 * `displayName` and the segment stays in the description, where it belongs —
 * the CLI's `default` row reads that way ("Use the default model (currently
 * …)"), and while the catalog now drops it before this runs, any future row
 * with prose in that slot must not lose it either.
 *
 * The description is prose, `resolvedModel` is what the CLI will actually
 * request, and they can disagree. `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-8`
 * remaps the `opus` alias, and CLI 0.3.280 then reports that row as resolving
 * to `claude-opus-4-8` while its description still opens with "Opus 5.5". The
 * menu said Opus 5.5, every turn ran on Opus 4.8, and the chip flipped to 4.8
 * as soon as the stream named the model. When the two name different versions
 * the label follows `resolvedModel`.
 *
 * @param {object} m Catalog row (SDK ModelInfo shape).
 * @returns {object} a copy with `displayName`/`description` rewritten
 */
function normalizeModelRow(m) {
  if (!m || typeof m !== 'object') return m;

  const segments = String(m.description || '')
    .split('·')
    .map(s => s.trim())
    .filter(Boolean);

  const family = String(m.displayName || '').split(/[\s(]/)[0];
  const lead = segments[0] ? segments[0].replace(CONTEXT_NOTE, '').trim() : '';
  // Only treat the lead segment as a name if it names *this* family — that is
  // what separates "Opus 5 with 1M context" from "Use the default model (…)".
  const leadIsName = !!family && !!lead && lead.startsWith(family);

  const rest = (leadIsName ? segments.slice(1) : segments)
    .filter(s => !PRICE_SEGMENT.test(s));

  const served = wireModelName(m.resolvedModel);
  const name = leadIsName && served && served.toLowerCase() !== lead.toLowerCase()
    ? served
    : (leadIsName ? lead : String(m.displayName || ''));

  return {
    ...m,
    displayName: name,
    description: rest.join(' · '),
  };
}

// ── Families and cost tiers ─────────────────────────────────────────────────

// Model families, most capable first. Menu order for the primary tier follows
// it — the CLI's own order puts Opus ahead of Fable; we surface the more capable
// model first — and so does the family colour on the footer chip. Anything
// unrecognised sorts last in the order the CLI gave it. Mythos is Fable's tier
// (same capabilities and prices), offered only to the accounts admitted to it.
const MODEL_FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];

/**
 * Families the plan meters on their own.
 *
 * Not a billing claim: on a subscription these do not cost extra, they draw on
 * a usage limit of their own — the usage API returns it as a model-scoped
 * `limits` entry beside `session` and `weekly_all` (see UsageService), and the
 * app already draws that bar — and that usage also counts toward the overall
 * limit. So a tab left on one quietly spends a quota the next tab may want.
 *
 * Hand-curated, because the CLI catalog says nothing about it: its descriptions
 * carry per-token prices only, which are stripped for display anyway. Fable and
 * Mythos are the families this applies to, so they are the ones the chip, the
 * composer border and the tab tag single out.
 */
const PREMIUM_FAMILIES = ['fable', 'mythos'];

/**
 * Effort levels flagged as heavy on the chip whatever the model — they spend
 * the usage limit faster, on any tier. Only the top of the ladder: xhigh is the
 * everyday coding setting for many, and a warning that is always on is one
 * nobody reads.
 */
const PREMIUM_EFFORT_LEVELS = ['max'];

/**
 * Family of a catalog row or a bare id: one of MODEL_FAMILIES, or '' when
 * unrecognised. Rows resolve through `resolvedModel` first, so the `default`
 * alias reports whatever it currently points at.
 *
 * @param {object|string|null} rowOrId
 * @returns {string}
 */
function modelFamily(rowOrId) {
  const id = typeof rowOrId === 'string'
    ? rowOrId
    : String(rowOrId?.resolvedModel || rowOrId?.value || '');
  const lower = id.toLowerCase();
  return MODEL_FAMILIES.find(f => lower.includes(f)) || '';
}

/**
 * 'premium' for a family metered on its own limit, 'standard' for everything
 * else — including ids we cannot place, which must not be dressed up as costly
 * on a guess.
 *
 * @param {object|string|null} rowOrId
 * @returns {'premium'|'standard'}
 */
function modelTier(rowOrId) {
  return PREMIUM_FAMILIES.includes(modelFamily(rowOrId)) ? 'premium' : 'standard';
}

function familyRank(m) {
  const i = MODEL_FAMILIES.indexOf(modelFamily(m));
  return i === -1 ? MODEL_FAMILIES.length : i;
}

/**
 * Order the primary tier for display.
 *
 * Stable: models of the same family keep their CLI-given order, so a future
 * second Opus build lands next to the first rather than jumping the list.
 *
 * @param {Array<object>} models
 * @returns {Array<object>} a new, ordered array
 */
function orderPrimary(models) {
  if (!Array.isArray(models)) return [];
  return models
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (familyRank(a.m) - familyRank(b.m)) || (a.i - b.i))
    .map(({ m }) => m);
}

/**
 * Does this id name a 1M-context variant?
 *
 * The CLI expresses the large-context build as a `[1m]` suffix on the id
 * ('claude-opus-5[1m]'), so the context window is a property of the selected
 * model, not of the app's `enable1MContext` setting alone.
 */
function hasOneMContext(id) {
  return typeof id === 'string' && id.includes('[1m]');
}

/**
 * Drop legacy rows already covered by the primary tier.
 *
 * The CLI promotes models between releases — Fable 5.1 replaced Fable 5 in the
 * primary tier the moment the CLI knew about it. Without this the promoted
 * model would show up in both menus at once.
 */
function dedupeLegacy(primary, legacy) {
  const seen = new Set();
  for (const m of primary || []) {
    if (m?.value) seen.add(baseModelId(m.value));
    if (m?.resolvedModel) seen.add(baseModelId(m.resolvedModel));
  }
  return (legacy || []).filter(m => !seen.has(baseModelId(m.value)));
}

/**
 * Split CLI rows into the lineup it currently offers and the models a newer
 * version of the same family has replaced.
 *
 * The CLI does not always build its list from the one compiled into its
 * binary. Behind a server-side flag it serves a published catalog instead, and
 * that catalog holds the current lineup followed by every older model the CLI
 * still accepts (Sonnet 5, Opus 5, Fable 5, Opus 4.x, Sonnet 4.6), flattened
 * into one array. `ModelInfo` carries no section, so no row says which part it
 * came from. Taken as-is, every older model lands in the primary menu and More
 * models is left empty.
 *
 * A row is superseded when it names a model by explicit id and the list also
 * offers a newer version of the same family. Two kinds of row never are:
 *
 * - An alias row (`opus`, `sonnet`, `opus[1m]`). It is what the CLI resolves a
 *   family to, `ANTHROPIC_DEFAULT_OPUS_MODEL` included, so an alias pointing at
 *   an older version is somebody's choice, not a leftover.
 * - A row whose id spells no family and version, a provider-prefixed one for
 *   instance. What cannot be placed stays where the CLI put it.
 *
 * Same version, different context window (`opus` and `opus[1m]`) is not
 * "newer", so both stay. And a CLI that lists a single version per family, the
 * compiled list, gets back exactly what it sent.
 *
 * @param {Array<object>} models Catalog rows, `default` alias already dropped.
 * @returns {{current: Array<object>, superseded: Array<object>}}
 */
function splitSuperseded(models) {
  const rows = Array.isArray(models) ? models : [];
  const versionOf = m => wireVersion(m?.resolvedModel || m?.value);

  const newest = new Map();
  for (const m of rows) {
    const v = versionOf(m);
    if (v && (!newest.has(v.family) || compareVersions(v, newest.get(v.family)) > 0)) {
      newest.set(v.family, v);
    }
  }

  const current = [];
  const superseded = [];
  for (const m of rows) {
    const v = versionOf(m);
    const explicit = baseModelId(m?.value).startsWith('claude-');
    const replaced = explicit && !!v && compareVersions(v, newest.get(v.family)) < 0;
    (replaced ? superseded : current).push(m);
  }
  return { current, superseded };
}

/**
 * The More models tier: the hand-curated legacy rows the primary tier does not
 * cover, plus any superseded CLI row the curated list does not name.
 *
 * Curated rows win a tie, so what More models says about a model does not
 * change with the CLI's catalog source. Family order, stable, so a CLI-only row
 * lands next to its own family instead of trailing the list.
 *
 * @param {Array<object>} primary Rows the primary menu shows.
 * @param {Array<object>} superseded From `splitSuperseded`.
 * @param {Array<object>} [curated]
 * @returns {Array<object>}
 */
function legacyTier(primary, superseded, curated = LEGACY_MODELS) {
  const rows = dedupeLegacy(primary, curated);
  const seen = new Set(rows.map(m => baseModelId(m.value)));
  // dedupeLegacy again: an alias can resolve to the very model a superseded
  // explicit row names, and one model must not sit in both menus.
  for (const m of dedupeLegacy(primary, superseded)) {
    const id = baseModelId(m?.resolvedModel || m?.value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push(m);
  }
  return orderPrimary(rows);
}

module.exports = {
  CLAUDE_MODEL_VALUES,
  MODEL_OPTIONS,
  EFFORT_VALUES,
  EFFORT_OPTIONS,
  SUBAGENT_EFFORT_ENV,
  SUBAGENT_EFFORT_LEVELS,
  normalizeSubagentEffort,
  withSubagentEffort,
  LEGACY_MODELS,
  FALLBACK_PRIMARY,
  ACCOUNT_GATED_MODELS,
  withAccountModels,
  DEFAULT_ALIAS,
  MODEL_FAMILIES,
  PREMIUM_FAMILIES,
  PREMIUM_EFFORT_LEVELS,
  modelFamily,
  modelTier,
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
  orderPrimary,
  normalizeModelRow,
};
