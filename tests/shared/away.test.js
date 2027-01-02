const { look, HERE, asideReason, readAside, AUTO_AFTER_S, LEFT_AFTER_S } = require('../../src/shared/away');

const NOW = 1_800_000_000_000;
const seen = (over = {}) => ({ idle: 0, locked: false, now: NOW, auto: false, ...over });
const looks = (state, ...list) => list.reduce((s, over) => look(s, seen(over)), state);
const switchedOn = { ...HERE, on: true, by: 'user', since: NOW };

describe('leaving the computer', () => {
  it('is never decided for the user unless they asked for it', () => {
    expect(look(HERE, seen({ idle: 99999, locked: true }))).toBe(HERE);
  });

  it('counts from the last time the keyboard was touched', () => {
    expect(look(HERE, seen({ idle: AUTO_AFTER_S - 1, auto: true }))).toBe(HERE);
    expect(look(HERE, seen({ idle: AUTO_AFTER_S, auto: true }))).toMatchObject({ on: true, by: 'auto', since: NOW - AUTO_AFTER_S * 1000 });
    expect(look(HERE, seen({ idle: 2, locked: true, auto: true })).on).toBe(true);
  });
});

describe('coming back', () => {
  it('needs the user to have left: the last message before leaving is not a return', () => {
    expect(looks(switchedOn, {}, {}, {}, {}, {}).on).toBe(true);
    const gone = looks(switchedOn, { idle: LEFT_AFTER_S });
    expect(looks(gone, {}, {}).on).toBe(true);
    expect(looks(gone, {}, {}, {})).toBe(HERE);
  });

  it('is someone at work, not a desk that was bumped', () => {
    const gone = looks(switchedOn, { locked: true });
    expect(looks(gone, {}, {}, { idle: 15 }, {}, {}).on).toBe(true);
    expect(looks(gone, { locked: true }, {}, {}, { locked: true }, {}, {}).on).toBe(true);
  });
});

describe('what a put-aside question leaves in the transcript', () => {
  it('reads back, whatever the CLI wraps it in', () => {
    expect(readAside(`Hook said no: ${asideReason(['Which database?', 'Deploy?'], 'Carry on.')}`)).toBe('Which database? / Deploy?');
    expect(readAside('Which database?')).toBeNull();
    expect(readAside(undefined)).toBeNull();
  });
});
