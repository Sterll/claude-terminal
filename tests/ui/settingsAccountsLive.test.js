/**
 * Settings → Claude → Accounts follows `accounts-changed`.
 *
 * "Connect an account" does not redraw the list itself: it relies on the
 * broadcast main sends once the sign-in is recorded. The subscription used to
 * be registered in the middle of renderSettingsTab and torn down a few hundred
 * lines later by the same render's _runCleanups(), so the list never moved
 * until Settings was rendered again, and a freshly connected account looked
 * as if it had not been saved.
 */

jest.mock('../../src/renderer/services/ContextPromptService', () => ({
  getContextPacks: () => [],
  getPromptTemplates: () => [],
}));

const { SettingsPanel } = require('../../src/renderer/ui/panels/SettingsPanel');
const { settingsState } = require('../../src/renderer/state/settings.state');
const themes = require('../../src/renderer/ui/themes/terminal-themes');

const TERMINAL_THEMES = themes.TERMINAL_THEMES || themes;

const TEAM = { id: 'acc-team', name: 'Team', color: '#3b82f6', fingerprint: 'aaaaaaaa' };
const PERSO = { id: 'acc-perso', name: 'Perso', color: null, fingerprint: 'bbbbbbbb' };

/**
 * Every `api.<namespace>.<method>()` resolves to an empty object, except the
 * accounts namespace, which serves `stored` and keeps the live listeners.
 */
function makeApi(stored) {
  const listeners = new Set();
  const accounts = {
    list: jest.fn(async () => ({ success: true, data: { accounts: stored.slice(), defaultId: TEAM.id, liveId: TEAM.id, hasCredentials: true } })),
    usage: jest.fn(async () => ({ success: true, data: {} })),
    onChanged: jest.fn((cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
  };
  const method = () => jest.fn(async () => ({}));
  const namespace = () => new Proxy({}, { get: (_, key) => (typeof key === 'string' ? method() : undefined) });
  const api = new Proxy({}, {
    get: (_, key) => {
      if (key === 'accounts') return accounts;
      return typeof key === 'string' ? namespace() : undefined;
    },
  });
  /** What main does after a sign-in: store the account, then broadcast. */
  const broadcast = () => {
    for (const cb of [...listeners]) cb({ accounts: stored.slice(), defaultId: TEAM.id, liveId: TEAM.id, hasCredentials: true });
  };
  return { api, accounts, listeners, broadcast };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

const rowNames = () => [...document.querySelectorAll('#claude-accounts-list .account-row .account-row-name')]
  .map(el => el.firstChild.textContent.trim());

let panel;
let stored;
let harness;

beforeEach(async () => {
  document.body.innerHTML = '<div id="tab-settings"></div>';
  settingsState.set({ ...settingsState.get(), terminalFontSize: 14, terminalTheme: 'claude' });
  stored = [TEAM];
  harness = makeApi(stored);
  const ctx = {
    settingsState,
    saveSettings: jest.fn(),
    saveSettingsImmediate: jest.fn(),
    applyAccentColor: jest.fn(),
    TerminalManager: { updateAllTerminalsFontSize: jest.fn(), updateAllTerminalsTheme: jest.fn() },
    TERMINAL_THEMES,
    QuickActions: { QUICK_ACTION_ICONS: { play: '>' } },
    ShortcutsManager: { renderShortcutsPanel: () => '', setupShortcutsPanelHandlers: () => {} },
  };
  panel = new SettingsPanel(document.getElementById('tab-settings'), { api: harness.api, ctx });
  await panel.renderSettingsTab('claude');
  await settle();
});

afterEach(() => {
  panel.destroy();
});

test('an account connected while Settings is open appears without a re-render', async () => {
  expect(rowNames()).toEqual(['Team']);

  stored.push(PERSO);
  harness.broadcast();
  await settle();

  expect(rowNames()).toEqual(['Team', 'Perso']);
});

test('the render leaves exactly one live subscription', () => {
  expect(harness.listeners.size).toBe(1);
});

test('rendering again replaces the subscription rather than adding one', async () => {
  await panel.renderSettingsTab('claude');
  await settle();

  expect(harness.listeners.size).toBe(1);
});

test('destroying the panel lets go of it', () => {
  panel.destroy();

  expect(harness.listeners.size).toBe(0);
});
