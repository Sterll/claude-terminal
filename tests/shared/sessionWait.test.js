/**
 * A session's dated wait (src/shared/session-wait.js): the dates a wait
 * accepts, what it is stored as, and the dates in a reply's last words that
 * send a turn back to set one.
 */

const S = require('../../src/shared/session-wait');

// Wednesday 9 December 2026, noon, local time.
const NOW = new Date(2026, 11, 9, 12, 0).getTime();
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe('the date a wait is asked for', () => {
  test('a day resumes at 09:00 local; a day and a time, at that time; an ISO stamp keeps its offset', () => {
    expect(S.parseWaitDate('2026-12-16').getTime()).toBe(local(2026, 12, 16, 9));
    expect(S.parseWaitDate('2026-12-16T14:30').getTime()).toBe(local(2026, 12, 16, 14, 30));
    expect(S.parseWaitDate('2026-12-16 14:30').getTime()).toBe(local(2026, 12, 16, 14, 30));
    expect(S.parseWaitDate('2026-12-16T00:00:00Z').toISOString()).toBe('2026-12-16T00:00:00.000Z');
  });

  test('anything else, or a day that does not exist, is not a date', () => {
    for (const bad of ['', 'tomorrow', '16/12', '2026-02-30', '2026-12-16T25:00', '2026-13-01', null, 42]) {
      expect(S.parseWaitDate(bad)).toBeNull();
    }
  });

  test('a wait must be ahead, and within a year', () => {
    expect(S.checkWaitDate('2026-12-16', NOW)).toEqual({ ok: true, at: new Date(local(2026, 12, 16, 9)).toISOString() });
    expect(S.checkWaitDate('2026-12-09T11:59', NOW)).toEqual({ ok: false, error: 'past' });
    expect(S.checkWaitDate('2028-01-01', NOW)).toEqual({ ok: false, error: 'tooFar' });
    expect(S.checkWaitDate('soon', NOW)).toEqual({ ok: false, error: 'invalid' });
  });

  test('toLocalInput gives what an <input type="datetime-local"> takes', () => {
    expect(S.toLocalInput(new Date(local(2026, 12, 16, 9, 5)))).toBe('2026-12-16T09:05');
    expect(S.toLocalInput('not a date')).toBe('');
  });
});

describe('a wait as stored', () => {
  const base = { cliSessionId: 'abc-123', at: '2026-12-16T08:00:00.000Z' };

  test('needs a session id and a date; keeps the rest, trimmed and capped', () => {
    expect(S.cleanWait({ at: base.at })).toBeNull();
    expect(S.cleanWait({ cliSessionId: '../etc', at: base.at })).toBeNull();
    expect(S.cleanWait({ cliSessionId: 'abc', at: 'never' })).toBeNull();
    const wait = S.cleanWait({ ...base, reason: '  window closes  ', prompt: 'x'.repeat(5000), auto: 'yes', setBy: 'session' });
    expect(wait).toMatchObject({ cliSessionId: 'abc-123', reason: 'window closes', auto: false, setBy: 'session', dueAt: null });
    expect(wait.prompt.length).toBe(4000);
    expect(S.cleanWait({ ...base, setBy: 'anyone' }).setBy).toBe('user');
  });

  test('due once its date is past or main marked it; late when it came due unseen', () => {
    expect(S.isDue({ at: new Date(NOW + 1000).toISOString() }, NOW)).toBe(false);
    expect(S.isDue({ at: new Date(NOW - 1000).toISOString() }, NOW)).toBe(true);
    expect(S.isDue({ at: new Date(NOW + 1000).toISOString(), dueAt: 'x' }, NOW)).toBe(true);
    expect(S.isLate({ at: new Date(NOW - 60 * 1000).toISOString() }, NOW)).toBe(false);
    expect(S.isLate({ at: new Date(NOW - 60 * 60 * 1000).toISOString() }, NOW)).toBe(true);
  });

  test('the prompt sent on resuming is the one left, or a plain "carry on" with the reason', () => {
    expect(S.resumePromptOf({ prompt: 'Review v2 by hand.' })).toBe('Review v2 by hand.');
    expect(S.resumePromptOf({ reason: 'window closes' })).toMatch(/has come \(window closes\)\. Pick the work up/);
    expect(S.resumePromptOf({})).toMatch(/^The date this conversation was waiting for has come\./);
  });

  test('the tool is recognised whatever the MCP server was registered as', () => {
    expect(S.isWaitTool('mcp__claude-terminal__session_wait_until')).toBe(true);
    expect(S.isWaitTool('mcp__ct__session_wait_until')).toBe(true);
    expect(S.isWaitTool('session_wait_until')).toBe(false);
    expect(S.isWaitTool('mcp__x__session_wait_until_later')).toBe(false);
  });
});

describe('dates still ahead in a reply', () => {
  const days = (text) => S.futureDatesIn(text, NOW).map((d) => d.getTime());

  test('a reply with a date behind and a date ahead: the 16/12 ahead, not the 08/12 behind', () => {
    const text = 'Le ticket ENG-7226 est à jour : la v1 est en production depuis le 08/12 à 18:28 UTC.\n\n'
      + 'Plus rien n\'est en cours de mon côté. La suite démarre le 16/12, avec la revue à la main de la v2. '
      + 'Je peux poser un rappel pour cette date si tu veux.';
    expect(days(text)).toEqual([local(2026, 12, 16)]);
  });

  test('ISO days, written-out months in English and French, with or without a year', () => {
    expect(days('see 2026-12-20')).toEqual([local(2026, 12, 20)]);
    expect(days('on December 16th')).toEqual([local(2026, 12, 16)]);
    expect(days('le 1er décembre 2027')).toEqual([local(2027, 12, 1)]);
    expect(days('16 déc.')).toEqual([local(2026, 12, 16)]);
    expect(days('Jan 5')).toEqual([local(2027, 1, 5)]);
    expect(days('16.12.2026')).toEqual([local(2026, 12, 16)]);
  });

  test('a day long past without its year is next year\'s; one recently past is a fact', () => {
    expect(days('10/01')).toEqual([local(2027, 1, 10)]);
    expect(days('déployé le 15 octobre')).toEqual([]);
    expect(days('today, 09/12')).toEqual([]);
  });

  test('not dates: a half, a version number, a time', () => {
    expect(days('1/2 of the tests, v4.11, 1.4.11, 18:28')).toEqual([]);
  });

  test('not dates: a score, though a date with its year still is one', () => {
    expect(days('11/12 tests pass, 11/12 checks passed, 12/12 fichiers')).toEqual([]);
    expect(days('due 20/12/2026 ok').length).toBe(1);
  });
});
