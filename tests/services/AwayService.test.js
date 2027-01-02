const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAwayService } = require('../../src/main/services/AwayService');

describe('AwayService', () => {
  let dir, file, seen, auto, sent, clock;
  const service = () => createAwayService({ file, presence: () => seen, auto: () => auto, broadcast: (s) => sent.push(s), now: () => clock });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-away-'));
    file = path.join(dir, 'away.json');
    seen = { idle: 0, locked: false };
    auto = false;
    sent = [];
    clock = 1_800_000_000_000;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('outlives a restart, and ends once the user is back', () => {
    service().set(true);
    seen = { idle: 600, locked: false };
    const again = service();
    expect(again.isAway()).toBe(true);
    again.tick();
    clock += 3_600_000;
    seen = { idle: 0, locked: false };
    for (let i = 0; i < 3; i++) again.tick();
    expect(again.isAway()).toBe(false);
    expect(sent[sent.length - 1]).toMatchObject({ on: false, after: 3_600_000 });
    expect(service().isAway()).toBe(false);
  });

  it('tells the windows once per change', () => {
    const away = service();
    away.set(true);
    away.set(true);
    away.tick();
    away.set(false);
    expect(sent.map((s) => s.on)).toEqual([true, false]);
  });

  it('counts an unreadable file as the user being here', () => {
    fs.writeFileSync(file, '{"on": tr');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(service().isAway()).toBe(false);
    warn.mockRestore();
  });

  it('does not hold questions from a user reading them on a phone', () => {
    const away = service();
    let watching = true;
    away.setOnPhone(() => watching);
    away.set(true);
    expect(away.isAway()).toBe(true);
    expect(away.isUnreachable()).toBe(false);
    watching = false;
    expect(away.isUnreachable()).toBe(true);
  });
});
