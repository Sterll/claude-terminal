/**
 * What a file rewind did, and what it is about to do, in words.
 *
 * `Query.rewindFiles()` does not restore every file it tracked. It leaves a
 * file as it is when restoring it would not be safe (a symlink or hard link
 * at the path, a parent folder that moved, a path behind a link sandboxed
 * commands can write, a backup it cannot read) or when a backup failed at a
 * checkpoint. The SDK reports those as two counts:
 *
 *   - `skippedForFailedBackup`: files left because a backup failed. A dry
 *     run reports it too, and leaves those files out of `filesChanged`.
 *   - `skippedLinks`: every file a *real* rewind left, failed backups
 *     included. A dry run never sets it: the link checks only run while
 *     restoring.
 *
 * The chat used to read only `filesChanged`, so a rewind that left files
 * behind still said "Files rewound successfully" and the user believed every
 * file came back. This module turns a result into what the chat says; it
 * holds no DOM and no IPC, so every case is testable on its own.
 *
 * A refused rewind (`canRewind: false`) carries the CLI's own reason in
 * `error`, which is what the user needs to read (a managed policy that turned
 * checkpointing off, no checkpoint at that message...), so it is shown rather
 * than a generic failure.
 */

/** @param {*} n @returns {number} a non-negative integer, 0 for anything else */
function count(n) {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Normalise a `chat-rewind-files` answer.
 *
 * @param {Object} result  The IPC answer: `{ success, error?, ...RewindFilesResult }`
 * @returns {{
 *   ok: boolean, refused: boolean, error: string|null,
 *   filesChanged: number, insertions: number, deletions: number,
 *   skippedForFailedBackup: number, skippedForSafety: number, skipped: number
 * }}
 *   `refused` is the CLI saying no (canRewind false); `ok` false without
 *   `refused` is a failure before the CLI answered (no session, IPC error).
 */
function readRewindResult(result) {
  const r = result && typeof result === 'object' ? result : {};
  const failed = r.success === false;
  const refused = !failed && r.canRewind !== true;
  const failedBackup = count(r.skippedForFailedBackup);
  const links = count(r.skippedLinks);
  // skippedLinks already counts the failed backups on a real rewind; on a dry
  // run it is absent, so the total is never below the failed-backup count
  const skipped = Math.max(links, failedBackup);
  return {
    ok: !failed && !refused,
    refused,
    error: typeof r.error === 'string' && r.error.trim() ? r.error.trim() : null,
    filesChanged: Array.isArray(r.filesChanged) ? r.filesChanged.length : 0,
    insertions: count(r.insertions),
    deletions: count(r.deletions),
    skippedForFailedBackup: failedBackup,
    skippedForSafety: skipped - failedBackup,
    skipped,
  };
}

/** @returns {string} `key + 'One'` or `key + 'Many'`, the app's plural convention */
function plural(t, key, n) {
  return t(n === 1 ? `${key}One` : `${key}Many`, { count: n });
}

/**
 * Why a rewind cannot happen, as the CLI said it.
 * @param {ReturnType<typeof readRewindResult>} report
 * @param {Function} t
 * @returns {string}
 */
function refusalText(report, t) {
  if (report.refused) {
    return report.error
      ? t('chat.rewindRefused', { error: report.error })
      : t('chat.rewindNotAvailable');
  }
  return report.error || t('chat.rewindError');
}

/**
 * What to do with a dry run's answer before the real rewind.
 *
 * Only a rewind that will leave files as they are asks first: the rewind
 * button has always acted on one click, and a confirmation on every click
 * would teach the user to dismiss it. The dry run cannot see the link and
 * safety refusals (the SDK only finds those while restoring), so those are
 * said after the real rewind instead.
 *
 * @param {Object} dryResult  The IPC answer of a `dryRun: true` call
 * @param {Function} t
 * @returns {{action: 'refuse', type: 'warning'|'error', message: string}
 *   | {action: 'confirm', title: string, message: string, confirmLabel: string}
 *   | {action: 'proceed'}}
 */
function planRewind(dryResult, t) {
  const report = readRewindResult(dryResult);
  if (!report.ok) {
    return { action: 'refuse', type: report.refused ? 'warning' : 'error', message: refusalText(report, t) };
  }
  if (report.skippedForFailedBackup === 0) return { action: 'proceed' };

  const lines = [];
  if (report.filesChanged > 0) lines.push(plural(t, 'chat.rewindWillRestore', report.filesChanged));
  lines.push(plural(t, 'chat.rewindWillLeaveBackup', report.skippedForFailedBackup));
  return {
    action: 'confirm',
    title: t('chat.rewindConfirmTitle'),
    message: lines.join('\n'),
    confirmLabel: t('chat.rewindConfirmLabel'),
  };
}

/**
 * The sentences that say which files a real rewind left as they are, and why.
 * @param {ReturnType<typeof readRewindResult>} report
 * @param {Function} t
 * @returns {string[]} empty when every file was restored
 */
function skippedLines(report, t) {
  const lines = [];
  if (report.skippedForFailedBackup > 0) lines.push(plural(t, 'chat.rewindLeftBackup', report.skippedForFailedBackup));
  if (report.skippedForSafety > 0) lines.push(plural(t, 'chat.rewindLeftSafety', report.skippedForSafety));
  return lines;
}

/**
 * What the chat says after a real rewind.
 *
 * @param {Object} result  The IPC answer of the real rewind
 * @param {Function} t
 * @returns {{type: 'success'|'warning'|'error', toast: string, notice: string|null}}
 *   `notice` is the line left in the conversation, null when nothing changed
 *   on disk because the rewind was refused or failed.
 */
function rewindOutcome(result, t) {
  const report = readRewindResult(result);
  if (!report.ok) {
    return { type: report.refused ? 'warning' : 'error', toast: refusalText(report, t), notice: null };
  }

  const details = [];
  if (report.filesChanged > 0) details.push(t('chat.rewindFilesCount', { count: report.filesChanged }));
  if (report.insertions) details.push(`+${report.insertions}`);
  if (report.deletions) details.push(`-${report.deletions}`);
  const detailText = details.length > 0 ? ` (${details.join(', ')})` : '';

  const left = skippedLines(report, t);
  if (left.length === 0) {
    return {
      type: 'success',
      toast: t('chat.rewindSuccess') + detailText,
      notice: t('chat.rewindNotice') + detailText,
    };
  }

  // Some files stayed as they were: say it in the toast and in the
  // conversation, where it is still there when the user looks back
  const head = report.filesChanged > 0
    ? t('chat.rewindPartial') + detailText
    : t('chat.rewindNoneRestored');
  const text = [head, ...left].join('\n');
  return { type: 'warning', toast: text, notice: text };
}

module.exports = { readRewindResult, planRewind, rewindOutcome, skippedLines, refusalText };
