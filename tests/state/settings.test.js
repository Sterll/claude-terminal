const {
  settingsState,
  getEditorCommand,
  EDITOR_OPTIONS,
  getSettings,
  getSetting,
  updateSettings,
  setSetting,
  loadSettings,
  saveSettings,
  saveSettingsImmediate,
  resetSettings,
  isNotificationsEnabled,
  toggleNotifications,
  onSaveFlush
} = require('../../src/renderer/state/settings.state');

describe('getEditorCommand', () => {
  test('"code" returns "code"', () => {
    expect(getEditorCommand('code')).toBe('code');
  });

  test('"cursor" returns "cursor"', () => {
    expect(getEditorCommand('cursor')).toBe('cursor');
  });

  test('"webstorm" returns "webstorm"', () => {
    expect(getEditorCommand('webstorm')).toBe('webstorm');
  });

  test('"idea" returns "idea"', () => {
    expect(getEditorCommand('idea')).toBe('idea');
  });

  test('unknown editor falls back to "code"', () => {
    expect(getEditorCommand('unknown')).toBe('code');
  });

  test('null falls back to "code"', () => {
    expect(getEditorCommand(null)).toBe('code');
  });
});

describe('EDITOR_OPTIONS', () => {
  test('has 4 items', () => {
    expect(EDITOR_OPTIONS).toHaveLength(4);
  });

  test('each item has value and label', () => {
    EDITOR_OPTIONS.forEach(opt => {
      expect(opt).toHaveProperty('value');
      expect(opt).toHaveProperty('label');
      expect(typeof opt.value).toBe('string');
      expect(typeof opt.label).toBe('string');
    });
  });
});

describe('getSettings', () => {
  test('returns an object with default keys', () => {
    const settings = getSettings();
    expect(settings).toHaveProperty('editor');
    expect(settings).toHaveProperty('accentColor');
    expect(settings).toHaveProperty('language');
    expect(settings).toHaveProperty('notificationsEnabled');
    expect(settings).toHaveProperty('closeAction');
    expect(settings).toHaveProperty('compactProjects');
    expect(settings).toHaveProperty('customPresets');
  });
});

describe('getSetting', () => {
  test('editor defaults to "code"', () => {
    expect(getSetting('editor')).toBe('code');
  });

  test('accentColor defaults to "#d97706"', () => {
    expect(getSetting('accentColor')).toBe('#d97706');
  });

  test('notificationsEnabled defaults to true', () => {
    expect(getSetting('notificationsEnabled')).toBe(true);
  });

  test('unknown key returns undefined', () => {
    expect(getSetting('nonexistent')).toBeUndefined();
  });

  test('shortcut default is a string containing Shift+P', () => {
    const shortcut = getSetting('shortcut');
    expect(typeof shortcut).toBe('string');
    expect(shortcut).toContain('Shift+P');
  });

  test('shortcut default uses Ctrl or Cmd prefix', () => {
    const shortcut = getSetting('shortcut');
    const hasValidPrefix = shortcut.startsWith('Ctrl+') || shortcut.startsWith('Cmd+');
    expect(hasValidPrefix).toBe(true);
  });

  test('defaultTerminalMode defaults to "terminal"', () => {
    expect(getSetting('defaultTerminalMode')).toBe('terminal');
  });

  test('chatModel defaults to null', () => {
    expect(getSetting('chatModel')).toBeNull();
  });
});

// ── New tests below ──

// Helper to store and restore defaults between tests
const defaultSettingsSnapshot = { ...getSettings() };

function resetSettingsState() {
  settingsState.set({ ...defaultSettingsSnapshot });
}

// ── loadSettings ──

describe('loadSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSettingsState();
  });

  test('loads valid JSON from settings file', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ editor: 'cursor', accentColor: '#ff0000' })
    );

    await loadSettings();

    expect(getSetting('editor')).toBe('cursor');
    expect(getSetting('accentColor')).toBe('#ff0000');
  });

  test('merges saved settings with defaults', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ editor: 'webstorm' })
    );

    await loadSettings();

    // Custom value loaded
    expect(getSetting('editor')).toBe('webstorm');
    // Default value preserved
    expect(getSetting('notificationsEnabled')).toBe(true);
    expect(getSetting('accentColor')).toBe('#d97706');
  });

  test('back-fills workspace and errorlog into a saved pin list, but not artifacts', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ pinnedTabs: ['claude', 'git'] })
    );

    await loadSettings();

    const tabs = getSetting('pinnedTabs');
    expect(tabs).toContain('workspace');
    expect(tabs).toContain('errorlog');
    expect(tabs).not.toContain('artifacts');
  });

  test('slots the new cost tab under time tracking in a saved pin list and nav order', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({
        pinnedTabs: ['claude', 'timetracking', 'database'],
        tabsOrder: ['claude', 'timetracking', 'database'],
      })
    );

    await loadSettings();

    const pinned = getSetting('pinnedTabs');
    expect(pinned.indexOf('cost')).toBe(pinned.indexOf('timetracking') + 1);
    const order = getSetting('tabsOrder');
    expect(order.indexOf('cost')).toBe(order.indexOf('timetracking') + 1);
  });

  test('slots the new Tickets tab under Git in a saved pin list and nav order', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ pinnedTabs: ['claude', 'git', 'memory'], tabsOrder: ['claude', 'dashboard', 'git', 'memory'] })
    );

    await loadSettings();

    const pinned = getSetting('pinnedTabs');
    expect(pinned.indexOf('tickets')).toBe(pinned.indexOf('git') + 1);
    const order = getSetting('tabsOrder');
    expect(order.indexOf('tickets')).toBe(order.indexOf('git') + 1);
  });

  test('slots the new Notes tab under Workspaces in a saved pin list and nav order', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({
        pinnedTabs: ['claude', 'git', 'tickets', 'workspace', 'memory'],
        pinnedTabsBackfilled: ['workspace', 'errorlog', 'files', 'cost', 'tickets'],
        tabsOrder: ['claude', 'dashboard', 'git', 'workspace', 'memory'],
      })
    );

    await loadSettings();

    expect(getSetting('pinnedTabs')).toEqual(['claude', 'git', 'tickets', 'workspace', 'notes', 'memory']);
    const order = getSetting('tabsOrder');
    expect(order.indexOf('notes')).toBe(order.indexOf('workspace') + 1);
  });

  test('back-fills a new tab once, then leaves an unpin alone across reloads', async () => {
    const { access, readFile } = window.electron_nodeModules.fs.promises;
    access.mockResolvedValue(undefined);
    // A pin list saved before Tickets existed: Tickets is offered once.
    readFile.mockResolvedValue(JSON.stringify({ pinnedTabs: ['claude', 'git', 'memory'] }));
    await loadSettings();
    expect(getSetting('pinnedTabs')).toContain('tickets');
    expect(getSetting('pinnedTabsBackfilled')).toEqual(
      expect.arrayContaining(['workspace', 'errorlog', 'files', 'cost', 'tickets', 'notes'])
    );

    // The user unpins it, and the whole state is what gets saved.
    const saved = {
      ...getSettings(),
      pinnedTabs: getSetting('pinnedTabs').filter(id => id !== 'tickets'),
    };
    resetSettingsState();
    readFile.mockResolvedValue(JSON.stringify(saved));
    await loadSettings();
    expect(getSetting('pinnedTabs')).not.toContain('tickets');

    // And again on the launch after that.
    readFile.mockResolvedValue(JSON.stringify({ ...getSettings() }));
    resetSettingsState();
    await loadSettings();
    expect(getSetting('pinnedTabs')).not.toContain('tickets');
  });

  test('back-fills only the tabs a saved profile has not been offered yet', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({
        pinnedTabs: ['claude', 'dashboard', 'git'],
        pinnedTabsBackfilled: ['workspace', 'errorlog', 'files', 'cost', 'notes'],
      })
    );

    await loadSettings();

    const pinned = getSetting('pinnedTabs');
    expect(pinned).toEqual(['claude', 'dashboard', 'git', 'tickets']);
    expect(getSetting('pinnedTabsBackfilled')).toContain('tickets');
  });

  test('a fresh profile starts with every tab pinned and nothing left to back-fill', async () => {
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    window.electron_nodeModules.fs.promises.readFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

    await loadSettings();

    const pinned = getSetting('pinnedTabs');
    for (const id of ['workspace', 'errorlog', 'files', 'cost', 'tickets', 'notes']) {
      expect(pinned).toContain(id);
      expect(getSetting('pinnedTabsBackfilled')).toContain(id);
    }
  });

  test('moves a saved comfortable width left by the old default to full width, once', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ chatWidth: 'comfortable' })
    );

    await loadSettings();

    expect(getSetting('chatWidth')).toBe('full');
    expect(getSetting('chatWidthFullDefault')).toBe(true);
  });

  test('keeps a column width chosen after the migration', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ chatWidth: 'comfortable', chatWidthFullDefault: true })
    );

    await loadSettings();

    expect(getSetting('chatWidth')).toBe('comfortable');
  });

  test('leaves a saved narrow width alone', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue(
      JSON.stringify({ chatWidth: 'narrow' })
    );

    await loadSettings();

    expect(getSetting('chatWidth')).toBe('narrow');
  });

  test('handles missing file gracefully', async () => {
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(enoent);
    window.electron_nodeModules.fs.promises.readFile.mockRejectedValue(enoent);

    await loadSettings();
    // Defaults should remain
    expect(getSetting('editor')).toBe('code');
  });

  test('handles corrupted JSON — falls back to backup', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile
      .mockRejectedValueOnce(new Error('Parse error')) // main file fails
      .mockResolvedValueOnce(JSON.stringify({ editor: 'idea' })); // backup works

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await loadSettings();

    expect(getSetting('editor')).toBe('idea');
    consoleSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('handles corrupted main and backup gracefully', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile
      .mockRejectedValueOnce(new Error('Parse error'))
      .mockRejectedValueOnce(new Error('Backup also corrupt'));

    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await loadSettings();
    // Should not throw -- defaults remain
    expect(getSetting('editor')).toBeDefined();
    consoleSpy.mockRestore();
  });

  test('handles empty file content', async () => {
    window.electron_nodeModules.fs.promises.access.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.readFile.mockResolvedValue('   ');

    await loadSettings();
    // Defaults should remain
    expect(getSetting('editor')).toBe('code');
  });
});

// ── saveSettings / saveSettingsImmediate ──

describe('saveSettingsImmediate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('writes settings JSON to temp file', async () => {
    await saveSettingsImmediate();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalled();
    const callArgs = window.electron_nodeModules.fs.promises.writeFile.mock.calls[0];
    expect(callArgs[0]).toContain('.tmp');
    const written = JSON.parse(callArgs[1]);
    expect(written.editor).toBe('code');
  });

  test('renames temp file to settings file', async () => {
    await saveSettingsImmediate();
    expect(window.electron_nodeModules.fs.promises.rename).toHaveBeenCalled();
  });

  test('backs up existing file before writing', async () => {
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    await saveSettingsImmediate();
    expect(window.electron_nodeModules.fs.promises.copyFile).toHaveBeenCalled();
  });

  test('notifies save listeners on success', async () => {
    const listener = jest.fn();
    const unsub = onSaveFlush(listener);
    await saveSettingsImmediate();
    expect(listener).toHaveBeenCalledWith({ success: true });
    unsub();
  });

  test('notifies save listeners on error', async () => {
    window.electron_nodeModules.fs.promises.mkdir.mockRejectedValue(new Error('Disk full'));
    const listener = jest.fn();
    const unsub = onSaveFlush(listener);
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await saveSettingsImmediate();

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    consoleSpy.mockRestore();
    unsub();
  });
});

describe('saveSettings (debounced)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('does not write immediately', () => {
    saveSettings();
    expect(window.electron_nodeModules.fs.promises.writeFile).not.toHaveBeenCalled();
  });

  test('writes after debounce period (500ms)', async () => {
    saveSettings();
    jest.advanceTimersByTime(500);
    // Flush microtasks for async saveSettingsImmediate
    await Promise.resolve();
    await Promise.resolve();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalled();
  });

  test('multiple calls within debounce only write once', async () => {
    saveSettings();
    saveSettings();
    saveSettings();
    jest.advanceTimersByTime(500);
    // Flush microtasks for async saveSettingsImmediate
    await Promise.resolve();
    await Promise.resolve();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalledTimes(1);
  });
});

// ── setSetting ──

describe('setSetting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('updates specific setting value', () => {
    setSetting('editor', 'cursor');
    expect(getSetting('editor')).toBe('cursor');
  });

  test('triggers save', async () => {
    setSetting('editor', 'cursor');
    jest.advanceTimersByTime(500);
    await Promise.resolve();
    await Promise.resolve();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalled();
  });

  test('preserves other settings', () => {
    const originalColor = getSetting('accentColor');
    setSetting('editor', 'webstorm');
    expect(getSetting('accentColor')).toBe(originalColor);
  });
});

// ── updateSettings ──

describe('updateSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('updates multiple settings at once', () => {
    updateSettings({ editor: 'idea', accentColor: '#00ff00' });
    expect(getSetting('editor')).toBe('idea');
    expect(getSetting('accentColor')).toBe('#00ff00');
  });

  test('triggers save', async () => {
    updateSettings({ editor: 'cursor' });
    jest.advanceTimersByTime(500);
    await Promise.resolve();
    await Promise.resolve();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalled();
  });
});

// ── resetSettings ──

describe('resetSettings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('resets all settings to defaults', () => {
    setSetting('editor', 'cursor');
    setSetting('accentColor', '#ff0000');
    resetSettings();
    expect(getSetting('editor')).toBe('code');
    expect(getSetting('accentColor')).toBe('#d97706');
  });

  test('triggers save after reset', async () => {
    resetSettings();
    jest.advanceTimersByTime(500);
    await Promise.resolve();
    await Promise.resolve();
    expect(window.electron_nodeModules.fs.promises.writeFile).toHaveBeenCalled();
  });
});

// ── Setting getters ──

describe('setting default values', () => {
  beforeEach(() => {
    resetSettingsState();
  });

  test('language defaults to null (auto-detect)', () => {
    expect(getSetting('language')).toBeNull();
  });

  test('closeAction defaults to "ask"', () => {
    expect(getSetting('closeAction')).toBe('ask');
  });

  test('compactProjects defaults to true', () => {
    expect(getSetting('compactProjects')).toBe(true);
  });

  test('customPresets defaults to empty array', () => {
    expect(getSetting('customPresets')).toEqual([]);
  });

  test('aiCommitMessages defaults to true', () => {
    expect(getSetting('aiCommitMessages')).toBe(true);
  });

  test('hooksEnabled defaults to false', () => {
    expect(getSetting('hooksEnabled')).toBe(false);
  });

  test('hooksConsentShown defaults to false', () => {
    expect(getSetting('hooksConsentShown')).toBe(false);
  });

  test('enable1MContext defaults to false', () => {
    expect(getSetting('enable1MContext')).toBe(false);
  });

  test('effortLevel defaults to "high"', () => {
    expect(getSetting('effortLevel')).toBe('high');
  });

  test('remoteEnabled defaults to false', () => {
    expect(getSetting('remoteEnabled')).toBe(false);
  });

  test('remotePort defaults to 3712', () => {
    expect(getSetting('remotePort')).toBe(3712);
  });

  test('restoreTerminalSessions defaults to true', () => {
    expect(getSetting('restoreTerminalSessions')).toBe(true);
  });

  test('showDotfiles defaults to true', () => {
    expect(getSetting('showDotfiles')).toBe(true);
  });

  test('showTabModeToggle defaults to true', () => {
    expect(getSetting('showTabModeToggle')).toBe(true);
  });

  test('skipPermissions defaults to false', () => {
    expect(getSetting('skipPermissions')).toBe(false);
  });

  test('shortcuts defaults to empty object', () => {
    expect(getSetting('shortcuts')).toEqual({});
  });

  test('pinnedTabs defaults to array with expected tabs', () => {
    const tabs = getSetting('pinnedTabs');
    expect(Array.isArray(tabs)).toBe(true);
    expect(tabs).toContain('claude');
    expect(tabs).toContain('git');
    expect(tabs).toContain('dashboard');
  });

  // The Artifacts nav button is commented out in index.html: the screen lists
  // `published` artifacts only, and nothing in a Claude Terminal session can
  // produce that kind. Pinning a tab whose button is absent would leave the
  // customize modal offering a screen that cannot be opened.
  test('pinnedTabs leaves out the hidden artifacts tab', () => {
    expect(getSetting('pinnedTabs')).not.toContain('artifacts');
  });

  test('parallelMaxAgents defaults to 3', () => {
    expect(getSetting('parallelMaxAgents')).toBe(3);
  });

  test('telemetryEnabled defaults to true, but the notice has not been shown', () => {
    // Telemetry is opt-out. The pair is what makes that lawful: TelemetryService
    // sends nothing until `telemetryConsentShown` is set, which only the
    // first-launch notice (or the setup wizard) writes.
    expect(getSetting('telemetryEnabled')).toBe(true);
    expect(getSetting('telemetryConsentShown')).toBe(false);
  });

  test('error reports stay opt-in', () => {
    expect(getSetting('telemetryCategories')).toEqual({ app: true, features: true, errors: false });
  });

  test('enableFollowupSuggestions defaults to true', () => {
    expect(getSetting('enableFollowupSuggestions')).toBe(true);
  });

  test('autoClaudeMdUpdate defaults to true', () => {
    expect(getSetting('autoClaudeMdUpdate')).toBe(true);
  });
});

// ── Notifications ──

describe('isNotificationsEnabled / toggleNotifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  test('isNotificationsEnabled returns true by default', () => {
    expect(isNotificationsEnabled()).toBe(true);
  });

  test('toggleNotifications disables when enabled', () => {
    toggleNotifications();
    expect(isNotificationsEnabled()).toBe(false);
  });

  test('toggleNotifications re-enables when disabled', () => {
    toggleNotifications();
    toggleNotifications();
    expect(isNotificationsEnabled()).toBe(true);
  });
});

// ── onSaveFlush ──

describe('onSaveFlush', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSettingsState();
    window.electron_nodeModules.fs.promises.access.mockRejectedValue(new Error('ENOENT'));
    window.electron_nodeModules.fs.promises.mkdir.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.writeFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.rename.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.copyFile.mockResolvedValue(undefined);
    window.electron_nodeModules.fs.promises.unlink.mockResolvedValue(undefined);
  });

  test('listener is called on successful save', async () => {
    const listener = jest.fn();
    const unsub = onSaveFlush(listener);
    await saveSettingsImmediate();
    expect(listener).toHaveBeenCalledWith({ success: true });
    unsub();
  });

  test('unsubscribe removes listener', async () => {
    const listener = jest.fn();
    const unsub = onSaveFlush(listener);
    unsub();
    await saveSettingsImmediate();
    expect(listener).not.toHaveBeenCalled();
  });

  test('multiple listeners all receive notification', async () => {
    const listener1 = jest.fn();
    const listener2 = jest.fn();
    const unsub1 = onSaveFlush(listener1);
    const unsub2 = onSaveFlush(listener2);
    await saveSettingsImmediate();
    expect(listener1).toHaveBeenCalled();
    expect(listener2).toHaveBeenCalled();
    unsub1();
    unsub2();
  });
});

// ── Subscription notifications ──

describe('subscription notifications', () => {
  beforeEach(() => {
    resetSettingsState();
  });

  test('notifies on setting change', async () => {
    const listener = jest.fn();
    settingsState.subscribe(listener);
    settingsState.setProp('editor', 'cursor');
    await new Promise(r => setTimeout(r, 0));
    expect(listener).toHaveBeenCalled();
    const state = listener.mock.calls[0][0];
    expect(state.editor).toBe('cursor');
  });

  test('batches multiple rapid updates', async () => {
    const listener = jest.fn();
    settingsState.subscribe(listener);
    settingsState.setProp('editor', 'cursor');
    settingsState.setProp('accentColor', '#ff0000');
    settingsState.setProp('language', 'en');
    await new Promise(r => setTimeout(r, 0));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
