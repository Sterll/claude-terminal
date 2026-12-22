/**
 * What a file rewind says it did. `rewindFiles` leaves some files as they are
 * (a failed backup, a link, a moved folder, a protected path) and reports them
 * in `skippedForFailedBackup` and `skippedLinks`; the chat used to read only
 * `filesChanged`, so the user believed every file came back.
 */

const {
  readRewindResult,
  planRewind,
  rewindOutcome,
} = require('../../src/renderer/ui/components/chat/rewindReport');

const t = (key, params = {}) => key + (Object.keys(params).length ? ' ' + JSON.stringify(params) : '');

describe('readRewindResult', () => {
  test('a clean rewind leaves nothing behind', () => {
    expect(readRewindResult({ success: true, canRewind: true, filesChanged: ['a', 'b'], insertions: 3, deletions: 1 }))
      .toEqual({
        ok: true, refused: false, error: null,
        filesChanged: 2, insertions: 3, deletions: 1,
        skippedForFailedBackup: 0, skippedForSafety: 0, skipped: 0,
      });
  });

  test('a real rewind counts failed backups inside skippedLinks, so they are not counted twice', () => {
    const r = readRewindResult({ success: true, canRewind: true, filesChanged: ['a'], skippedLinks: 5, skippedForFailedBackup: 2 });
    expect(r.skipped).toBe(5);
    expect(r.skippedForFailedBackup).toBe(2);
    expect(r.skippedForSafety).toBe(3);
  });

  test('a dry run reports only failed backups, skippedLinks absent', () => {
    const r = readRewindResult({ success: true, canRewind: true, filesChanged: [], skippedForFailedBackup: 2 });
    expect(r.skipped).toBe(2);
    expect(r.skippedForSafety).toBe(0);
  });

  test('a refusal is told apart from a failure before the CLI answered', () => {
    expect(readRewindResult({ success: true, canRewind: false, error: 'File checkpointing is disabled' }))
      .toMatchObject({ ok: false, refused: true, error: 'File checkpointing is disabled' });
    expect(readRewindResult({ success: false, error: 'Session x not found' }))
      .toMatchObject({ ok: false, refused: false, error: 'Session x not found' });
  });

  test('junk counts read as zero', () => {
    const r = readRewindResult({ success: true, canRewind: true, filesChanged: 'nope', skippedLinks: -1, skippedForFailedBackup: NaN });
    expect(r).toMatchObject({ filesChanged: 0, skipped: 0, skippedForFailedBackup: 0, skippedForSafety: 0 });
  });
});

describe('planRewind (the dry run)', () => {
  test('nothing left behind: rewind on the click, as before', () => {
    expect(planRewind({ success: true, canRewind: true, filesChanged: ['a'] }, t)).toEqual({ action: 'proceed' });
  });

  test('a refusal shows the CLI\'s reason, not a generic failure', () => {
    const plan = planRewind({ success: true, canRewind: false, error: 'Rewind is disabled by policy' }, t);
    expect(plan.action).toBe('refuse');
    expect(plan.type).toBe('warning');
    expect(plan.message).toBe('chat.rewindRefused {"error":"Rewind is disabled by policy"}');
  });

  test('a refusal without a reason falls back to the old line', () => {
    expect(planRewind({ success: true, canRewind: false }, t).message).toBe('chat.rewindNotAvailable');
  });

  test('a failure before the CLI answered is an error', () => {
    const plan = planRewind({ success: false, error: 'File rewind not available' }, t);
    expect(plan).toEqual({ action: 'refuse', type: 'error', message: 'File rewind not available' });
  });

  test('files left by a failed backup ask first, with both counts', () => {
    const plan = planRewind({ success: true, canRewind: true, filesChanged: ['a', 'b', 'c'], skippedForFailedBackup: 1 }, t);
    expect(plan.action).toBe('confirm');
    expect(plan.title).toBe('chat.rewindConfirmTitle');
    expect(plan.confirmLabel).toBe('chat.rewindConfirmLabel');
    expect(plan.message.split('\n')).toEqual([
      'chat.rewindWillRestoreMany {"count":3}',
      'chat.rewindWillLeaveBackupOne {"count":1}',
    ]);
  });

  test('nothing to restore but files left: only the left line', () => {
    const plan = planRewind({ success: true, canRewind: true, filesChanged: [], skippedForFailedBackup: 4 }, t);
    expect(plan.message).toBe('chat.rewindWillLeaveBackupMany {"count":4}');
  });
});

describe('rewindOutcome (the real rewind)', () => {
  test('everything restored: success toast and notice with the details', () => {
    const out = rewindOutcome({ success: true, canRewind: true, filesChanged: ['a', 'b'], insertions: 4, deletions: 2 }, t);
    expect(out.type).toBe('success');
    expect(out.toast).toBe('chat.rewindSuccess (chat.rewindFilesCount {"count":2}, +4, -2)');
    expect(out.notice).toBe('chat.rewindNotice (chat.rewindFilesCount {"count":2}, +4, -2)');
  });

  test('some files left: a warning that says how many and why, in the toast and the conversation', () => {
    const out = rewindOutcome({
      success: true, canRewind: true, filesChanged: ['a'], insertions: 1,
      skippedLinks: 3, skippedForFailedBackup: 1,
    }, t);
    expect(out.type).toBe('warning');
    expect(out.toast.split('\n')).toEqual([
      'chat.rewindPartial (chat.rewindFilesCount {"count":1}, +1)',
      'chat.rewindLeftBackupOne {"count":1}',
      'chat.rewindLeftSafetyMany {"count":2}',
    ]);
    expect(out.notice).toBe(out.toast);
  });

  test('every file left: it does not say "rewound"', () => {
    const out = rewindOutcome({ success: true, canRewind: true, filesChanged: [], skippedLinks: 1 }, t);
    expect(out.type).toBe('warning');
    expect(out.toast.split('\n')).toEqual(['chat.rewindNoneRestored', 'chat.rewindLeftSafetyOne {"count":1}']);
  });

  test('a refused rewind leaves no line in the conversation', () => {
    const out = rewindOutcome({ success: true, canRewind: false, error: 'No checkpoint' }, t);
    expect(out).toEqual({ type: 'warning', toast: 'chat.rewindRefused {"error":"No checkpoint"}', notice: null });
  });

  test('a failed call is an error with its message', () => {
    expect(rewindOutcome({ success: false, error: 'boom' }, t)).toEqual({ type: 'error', toast: 'boom', notice: null });
    expect(rewindOutcome({ success: false }, t).toast).toBe('chat.rewindError');
  });
});

describe('with the real locales', () => {
  const i18n = require('../../src/renderer/i18n');
  afterAll(() => i18n.setLanguage('en'));

  test.each(['en', 'fr', 'es', 'id', 'zh-CN', 'pt-BR'])('%s: every line is translated and interpolated', (lang) => {
    i18n.setLanguage(lang);
    const out = rewindOutcome({
      success: true, canRewind: true, filesChanged: ['a', 'b'],
      skippedLinks: 5, skippedForFailedBackup: 2,
    }, i18n.t);
    const plan = planRewind({ success: true, canRewind: true, filesChanged: ['a'], skippedForFailedBackup: 1 }, i18n.t);
    const refused = rewindOutcome({ success: true, canRewind: false, error: 'policy' }, i18n.t);
    for (const text of [out.toast, plan.title, plan.message, plan.confirmLabel, refused.toast]) {
      expect(text).not.toMatch(/chat\./);
      expect(text).not.toMatch(/\{(count|error)\}/);
    }
    expect(out.toast).toContain('2');
    expect(out.toast).toContain('3');
    expect(refused.toast).toContain('policy');
  });
});
