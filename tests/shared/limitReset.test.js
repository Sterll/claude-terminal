/**
 * When a usage limit lifts: the CLI's event when there is one, else the date in
 * the sentence it writes. Dates are local, so none of these name a UTC hour.
 */
const { parseResetText, limitResetAt } = require('../../src/shared/limit-reset');

const ZONE = 'Europe/Paris';
const at = (...parts) => new Date(...parts).getTime();
const NOW = at(2026, 11, 14, 15, 30);

describe('parseResetText', () => {
  it('reads an hour as the next time it comes', () => {
    expect(parseResetText("You've hit your weekly limit · resets 8pm (Europe/Paris)", NOW, ZONE).getTime()).toBe(at(2026, 11, 14, 20, 0));
    expect(parseResetText('resets 3:10pm', NOW, ZONE).getTime()).toBe(at(2026, 11, 15, 15, 10));
    expect(parseResetText('resets 12am', NOW, ZONE).getTime()).toBe(at(2026, 11, 15, 0, 0));
  });

  it('reads a date, across the new year too', () => {
    expect(parseResetText('resets Dec 15, 8pm (Europe/Paris)', NOW, ZONE).getTime()).toBe(at(2026, 11, 15, 20, 0));
    expect(parseResetText('resets Jan 2, 9am', at(2026, 11, 30, 10), ZONE).getTime()).toBe(at(2027, 0, 2, 9, 0));
  });

  it('gives up on another time zone, an impossible hour or no date at all', () => {
    expect(parseResetText('resets 8pm (America/New_York)', NOW, ZONE)).toBeNull();
    expect(parseResetText('resets 14pm', NOW, ZONE)).toBeNull();
    expect(parseResetText('resets Feb 31, 8pm', NOW, ZONE)).toBeNull();
    expect(parseResetText('try again later', NOW, ZONE)).toBeNull();
  });
});

describe('limitResetAt', () => {
  const inHours = (h) => Math.round(NOW / 1000) + h * 3600;

  it('believes the event over the sentence', () => {
    const info = { status: 'rejected', rateLimitType: 'seven_day', resetsAt: inHours(5) };
    expect(Date.parse(limitResetAt({ text: 'resets 8pm', info, now: NOW }))).toBe(inHours(5) * 1000);
  });

  it('falls back on the sentence when the event is past, absent or not a refusal', () => {
    const expected = new Date(at(2026, 11, 14, 20, 0)).toISOString();
    for (const info of [null, { status: 'rejected', resetsAt: inHours(-1) }, { status: 'allowed', resetsAt: inHours(2) }]) {
      expect(limitResetAt({ text: 'resets 8pm', info, now: NOW })).toBe(expected);
    }
  });

  it('has no date for what waiting does not lift', () => {
    expect(limitResetAt({ text: "You've hit your individual spend limit · your session limit resets 3:10pm", now: NOW })).toBeNull();
    expect(limitResetAt({ info: { status: 'rejected', rateLimitType: 'overage', resetsAt: inHours(3) }, now: NOW })).toBeNull();
    expect(limitResetAt({ info: { status: 'rejected', errorCode: 'credits_required', resetsAt: inHours(3) }, now: NOW })).toBeNull();
    expect(limitResetAt({ info: { status: 'rejected', resetsAt: inHours(24 * 30) }, now: NOW })).toBeNull();
  });
});
