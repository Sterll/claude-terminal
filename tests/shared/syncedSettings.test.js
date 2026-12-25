const { SYNCED, LOCAL } = require('../../src/shared/synced-settings');
const { settingsState } = require('../../src/renderer/state/settings.state');

test('every setting is said to travel or to stay, and only once', () => {
  const known = [...SYNCED, ...LOCAL];
  expect(known.filter((key, i) => known.indexOf(key) !== i)).toEqual([]);
  expect(Object.keys(settingsState.get()).filter(key => !known.includes(key))).toEqual([]);
});

test('no secret, permission or machine detail travels', () => {
  for (const key of ['skipPermissions', 'executionMode', 'mcpPermissionGrantsEnabled', 'alwaysAllowBypassesSession', 'remotePersistentPin',
    'remotePersistentPinValue', 'telemetryUuid', 'telemetryEnabled', 'terminalShellCustomPath', 'externalTerminalCustomCommand', 'customEditorCommand']) {
    expect(SYNCED).not.toContain(key);
  }
  expect(SYNCED.filter(key => /path|key|token|secret|pin$|pinvalue/i.test(key))).toEqual([]);
});
