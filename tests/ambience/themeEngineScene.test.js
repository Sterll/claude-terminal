/**
 * A theme with a scene marks both <html> and <body> with `ct-ambient`, and the
 * classic theme removes it from both. styles/ambience.css clears the <html>
 * background through that class, because the `html:has(body.ct-ambient)` it
 * replaced made every DOM mutation re-match a :has() across the whole document
 * (see tests/styles/document-scoped-has.test.js).
 */

jest.mock('../../src/renderer/ambience/AmbientBackground', () => ({
  AmbientBackground: jest.fn().mockImplementation(() => ({
    setOptions: jest.fn(),
    setScene: jest.fn(),
    unmount: jest.fn(),
  })),
}));
jest.mock('../../src/renderer/i18n', () => ({ t: (key) => key }));

function settingsStore(initial) {
  let value = { ...initial };
  const listeners = [];
  return {
    get: () => value,
    set(patch) {
      value = { ...value, ...patch };
      listeners.forEach((fn) => fn(value));
    },
    subscribe: (fn) => listeners.push(fn),
  };
}

describe('ThemeEngine scene class', () => {
  let ThemeEngine;
  let settings;

  beforeEach(() => {
    jest.resetModules();
    document.documentElement.className = '';
    document.body.className = '';
    ThemeEngine = require('../../src/renderer/ambience/ThemeEngine');
    settings = settingsStore({ appTheme: 'classic', ambientSoundEnabled: false });
    ThemeEngine.init({
      settingsState: settings,
      setSetting: (key, val) => settings.set({ [key]: val }),
      applyAccentColor: jest.fn(),
      registerTerminalTheme: jest.fn(),
      applyTerminalTheme: jest.fn(),
    });
  });

  test('classic leaves neither element marked', () => {
    expect(document.documentElement.classList.contains('ct-ambient')).toBe(false);
    expect(document.body.classList.contains('ct-ambient')).toBe(false);
  });

  test('a scene theme marks <html> and <body>, classic clears both', () => {
    settings.set({ appTheme: 'midnight-ocean' });
    expect(document.documentElement.classList.contains('ct-ambient')).toBe(true);
    expect(document.body.classList.contains('ct-ambient')).toBe(true);

    settings.set({ appTheme: 'classic' });
    expect(document.documentElement.classList.contains('ct-ambient')).toBe(false);
    expect(document.body.classList.contains('ct-ambient')).toBe(false);
  });
});
