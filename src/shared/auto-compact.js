/**
 * auto-compact.js
 * Where the CLI compacts a chat on its own: the `chatAutoCompactWindow` chat
 * setting, how it combines with the context handoff's window, and where the
 * context gauge may say compaction happens.
 *
 * Why the setting exists at all: from CLI 2.1.334 the per-model default
 * ("auto") compacts some 1M-context models near 400K rather than near 1M, to
 * lower the cost of long sessions. Measured on CLI 2.1.355 with no setting:
 * Opus 5.5 and Fable 5.2 compact at 367K (a 400K window), Opus 5.6, Sonnet 5.6
 * and `opus[1m]` at 967K. So the default cannot be named as one figure, and a
 * chat on Opus 5.5 compacts while its gauge reads "367k / 1M", which looks
 * like a bug unless the user can see and move that point. The CLI's `autoCompactWindow` setting is the size it
 * compacts near, or the model's own window if that is smaller, which is why
 * the largest accepted value reads as "the full window" for any model.
 *
 * Shared by main (ChatService applies it at session start) and the renderer
 * (the settings panel and the chat's gauge), so both read the same rules.
 */

'use strict';

/** The range the CLI accepts for its `autoCompactWindow` setting (100k to 1M). */
const AUTO_COMPACT_WINDOW_MIN = 100000;
const AUTO_COMPACT_WINDOW_MAX = 1000000;

/**
 * A window the CLI accepts, rounded to whole tokens, or null.
 *
 * Out of range is null rather than clamped: the CLI ignores a value below its
 * minimum, and silently turning 50k into 100k would compact somewhere the
 * user never asked for.
 *
 * @param {*} value
 * @returns {number|null}
 */
function normalizeAutoCompactWindow(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const tokens = Math.round(Number(value));
  if (!Number.isFinite(tokens)) return null;
  return tokens >= AUTO_COMPACT_WINDOW_MIN && tokens <= AUTO_COMPACT_WINDOW_MAX ? tokens : null;
}

/**
 * The window a session hands the CLI.
 *
 * The context handoff's window wins while the handoff is on: it sits 10%
 * above the handoff threshold on purpose, so the handoff happens first and
 * the CLI only compacts what the handoff cannot reach (a subagent, a turn
 * that runs far past the threshold). A lower chat setting would compact the
 * conversation before the handoff ever fired, and a higher one would leave
 * those cases unbounded. Without the handoff, the chat setting applies, and
 * without either nothing is set and the CLI's own per-model default stands.
 *
 * @param {{ handoffWindow?: *, setting?: * }} sources
 * @returns {number|null}
 */
function resolveAutoCompactWindow({ handoffWindow = null, setting = null } = {}) {
  return normalizeAutoCompactWindow(handoffWindow) ?? normalizeAutoCompactWindow(setting);
}

/**
 * Which choice the settings panel shows for a stored value.
 * @param {*} setting the stored `chatAutoCompactWindow`
 * @returns {'default'|'full'|'custom'}
 */
function autoCompactMode(setting) {
  const tokens = normalizeAutoCompactWindow(setting);
  if (tokens === null) return 'default';
  return tokens === AUTO_COMPACT_WINDOW_MAX ? 'full' : 'custom';
}

/**
 * The value to store for a choice in the settings panel.
 *
 * A custom size is typed in thousands of tokens. One outside the accepted
 * range keeps what was stored, as the panel's other number fields do with
 * junk, rather than quietly falling back to the CLI's default.
 *
 * @param {'default'|'full'|'custom'} mode
 * @param {*} thousands the custom field's value
 * @param {*} previous the stored value
 * @returns {number|null}
 */
function autoCompactSettingFor(mode, thousands, previous = null) {
  if (mode === 'full') return AUTO_COMPACT_WINDOW_MAX;
  if (mode !== 'custom') return null;
  const parsed = parseFloat(thousands);
  const tokens = Number.isFinite(parsed) ? normalizeAutoCompactWindow(parsed * 1000) : null;
  return tokens ?? normalizeAutoCompactWindow(previous);
}

/**
 * What the CLI itself says about compaction, from a `getContextUsage()`
 * answer: `autoCompactThreshold` is the occupancy at which it compacts
 * (its window less the slice it keeps for the summary), and
 * `isAutoCompactEnabled: false` means it never will.
 *
 * @param {object|null|undefined} usage
 * @returns {{ enabled: boolean, threshold: number }|null} null when the answer
 *   says nothing about it (an older CLI)
 */
function compactionFromContextUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  if (usage.isAutoCompactEnabled === false) return { enabled: false, threshold: 0 };
  const threshold = Number(usage.autoCompactThreshold);
  if (usage.isAutoCompactEnabled === true && Number.isFinite(threshold) && threshold > 0) {
    return { enabled: true, threshold: Math.round(threshold) };
  }
  return null;
}

/**
 * Where the gauge says compaction happens, or null to say nothing.
 *
 * The CLI's own figure first. Failing that, the window this app handed the
 * CLI, capped at the model's window as the CLI caps it, and marked as
 * approximate since the CLI compacts a little before it. With neither, the
 * CLI's default is in force and only the CLI knows where that lands for a
 * given model and plan, so nothing is guessed.
 *
 * @param {{ reported?: { enabled: boolean, threshold: number }|null,
 *           configuredWindow?: number|null, limit?: number }} input
 * @returns {{ tokens: number, ratio: number, source: 'cli'|'setting' }|null}
 */
function compactionPoint({ reported = null, configuredWindow = null, limit = 0 } = {}) {
  if (!(limit > 0)) return null;
  if (reported && reported.enabled === false) return null;
  let tokens = 0;
  let source = 'cli';
  if (reported && reported.threshold > 0) {
    tokens = reported.threshold;
  } else {
    const configured = normalizeAutoCompactWindow(configuredWindow);
    if (configured === null) return null;
    tokens = Math.min(configured, limit);
    source = 'setting';
  }
  return { tokens, ratio: Math.min(tokens / limit, 1), source };
}

module.exports = {
  AUTO_COMPACT_WINDOW_MIN,
  AUTO_COMPACT_WINDOW_MAX,
  normalizeAutoCompactWindow,
  resolveAutoCompactWindow,
  autoCompactMode,
  autoCompactSettingFor,
  compactionFromContextUsage,
  compactionPoint,
};
