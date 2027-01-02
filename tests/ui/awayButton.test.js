/** The titlebar's "I'm stepping away" switch, and what it says on the way back. */
const { t } = require('../../src/renderer/i18n');

describe('the away button', () => {
  let mod, onChanged, api, terminals, toasts, nextWaiting, settings, setSetting;
  const btn = () => document.getElementById('away-btn');

  beforeEach(async () => {
    jest.resetModules();
    jest.useFakeTimers();
    document.body.innerHTML = '<div><span id="anchor"></span></div>';
    api = { get: jest.fn(async () => ({ on: false })), set: jest.fn(), onChanged: (fn) => { onChanged = fn; } };
    terminals = new Map();
    toasts = [];
    nextWaiting = jest.fn();
    settings = {};
    setSetting = jest.fn();
    mod = require('../../src/renderer/ui/components/AwayButton');
    mod.mountAwayButton({
      anchor: document.getElementById('anchor'), api, getTerminals: () => terminals, nextWaiting,
      showToast: (o) => toasts.push(o), settingsState: { get: () => settings }, setSetting,
    });
    await Promise.resolve();
  });
  afterEach(() => jest.useRealTimers());

  it('asks main, and shows what main answers', () => {
    btn().click();
    expect(api.set).toHaveBeenLastCalledWith(true);
    expect(btn().getAttribute('aria-pressed')).toBe('false');
    onChanged({ on: true, by: 'user', since: Date.now() });
    expect(btn().getAttribute('aria-pressed')).toBe('true');
    expect(btn().textContent).toBe(t('away.label'));
    jest.advanceTimersByTime(12 * 60 * 1000);
    expect(btn().textContent).toContain('12m');
    mod.toggleAway();
    expect(api.set).toHaveBeenLastCalledWith(false);
  });

  it('says what waits on the way back, and leads there', () => {
    terminals.set('a', { status: 'ready', attention: 'input', pendingPermission: { tool: 'AskUserQuestion', since: 1 } });
    terminals.set('b', { status: 'ready', attention: 'result' });
    terminals.set('c', { status: 'working' });
    onChanged({ on: true, by: 'auto', since: Date.now() });
    onChanged({ on: false, by: null, since: null, after: 2 * 3600 * 1000 });
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toContain('2h');
    expect(toasts[0].message).toBe(`${t('away.waitingOne', { count: 1 })} ${t('away.resultsOne', { count: 1 })}`);
    toasts[0].onAction();
    expect(nextWaiting).toHaveBeenCalled();
  });

  it('says nothing when nothing waits, or after a moment', () => {
    onChanged({ on: true, by: 'user', since: Date.now() });
    onChanged({ on: false, after: 3600 * 1000 });
    terminals.set('b', { status: 'ready', attention: 'result' });
    onChanged({ on: true, by: 'user', since: Date.now() });
    onChanged({ on: false, after: 5000 });
    expect(toasts).toEqual([]);
  });
});
