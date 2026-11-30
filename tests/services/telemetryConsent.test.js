// TelemetryService — what makes an opt-out default lawful rather than a dark pattern.
//
// `telemetryEnabled` is true for a fresh install, so the flag alone cannot be
// the gate: a default is not a notice. Collection waits for
// `telemetryConsentShown`, which only the first-launch notice (or the setup
// wizard, whose screen says the same thing) writes. And a user who turns
// telemetry off stays off: nothing here writes that flag back.

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-telemetry-'));
const mockSettingsFile = path.join(tmpDir, 'settings.json');
const mockProjectsFile = path.join(tmpDir, 'projects.json');

jest.mock('electron', () => ({
  app: { getVersion: () => '1.4.0', getLocale: () => 'en' }
}));

jest.mock('../../src/main/utils/paths', () => ({
  settingsFile: mockSettingsFile,
  projectsFile: mockProjectsFile
}));

const sent = [];
jest.mock('https', () => ({
  request: (opts) => {
    const chunks = [];
    return {
      on: () => {},
      write: (chunk) => chunks.push(chunk),
      end: () => sent.push({ path: opts.path, body: chunks.join('') }),
      destroy: () => {}
    };
  }
}));

function writeSettings(settings) {
  fs.writeFileSync(mockSettingsFile, JSON.stringify(settings), 'utf8');
  // The service caches on mtime, and two writes inside the same millisecond
  // would be served from that cache.
  const future = new Date(Date.now() + 1000 * (writeSettings._n = (writeSettings._n || 0) + 1));
  fs.utimesSync(mockSettingsFile, future, future);
}

function loadService() {
  jest.resetModules();
  return require('../../src/main/services/TelemetryService');
}

// Events are batched on a 5 s timer; `sendStartupPing` flushes the buffer as it
// goes, which is how a test reads what a queued ping would have carried.
function flushedEventTypes(telemetry) {
  telemetry.sendStartupPing();
  return sent.flatMap(({ body }) => JSON.parse(body).events.map(e => e.event_type));
}

beforeEach(() => {
  sent.length = 0;
});

describe('the notice gate', () => {
  test('an enabled-by-default profile sends nothing before the notice is shown', () => {
    writeSettings({ telemetryEnabled: true, telemetryConsentShown: false });
    const telemetry = loadService();

    telemetry.sendStartupPing();
    telemetry.sendFeaturePing('terminal:create');

    expect(sent).toHaveLength(0);
  });

  test('a profile with no telemetry keys at all sends nothing', () => {
    writeSettings({});
    const telemetry = loadService();

    telemetry.sendStartupPing();

    expect(sent).toHaveLength(0);
  });

  test('once the notice has been shown, events go out', () => {
    writeSettings({ telemetryEnabled: true, telemetryConsentShown: true });
    const telemetry = loadService();

    telemetry.sendStartupPing();

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body).events[0].event_type).toBe('app:start');
  });

  test('a user who turned it off is never collected from, notice or not', () => {
    writeSettings({ telemetryEnabled: false, telemetryConsentShown: true });
    const telemetry = loadService();

    telemetry.sendStartupPing();
    telemetry.sendFeaturePing('chat:send');
    telemetry.sendQuitPing();

    expect(sent).toHaveLength(0);
  });

  test('nothing in the service re-enables telemetry a user turned off', () => {
    // The whole point of the opt-out design: the flag is the user's, and this
    // module only ever reads it. A "reminder" that flips it back would make the
    // withdrawal unreal.
    writeSettings({ telemetryEnabled: false, telemetryConsentShown: true });
    const telemetry = loadService();

    telemetry.sendStartupPing();
    telemetry.sendQuitPing();

    expect(JSON.parse(fs.readFileSync(mockSettingsFile, 'utf8')).telemetryEnabled).toBe(false);
  });
});

describe('error reports are a separate, opt-in category', () => {
  test('they are off when the categories say nothing', () => {
    writeSettings({ telemetryEnabled: true, telemetryConsentShown: true });
    const telemetry = loadService();

    telemetry.sendErrorPing(new Error('boom'));

    expect(flushedEventTypes(telemetry)).toEqual(['app:start']);
  });

  test('they are off when the other two categories are on', () => {
    writeSettings({
      telemetryEnabled: true,
      telemetryConsentShown: true,
      telemetryCategories: { app: true, features: true }
    });
    const telemetry = loadService();

    telemetry.sendErrorPing(new Error('boom'));

    expect(flushedEventTypes(telemetry)).not.toContain('errors:uncaught');
  });

  test('they go out only once the user turns them on', () => {
    writeSettings({
      telemetryEnabled: true,
      telemetryConsentShown: true,
      telemetryCategories: { app: true, features: true, errors: true }
    });
    const telemetry = loadService();

    telemetry.sendErrorPing(new Error('boom'));

    expect(flushedEventTypes(telemetry)).toContain('errors:uncaught');
  });

  test('a stack trace never carries the home directory', () => {
    writeSettings({
      telemetryEnabled: true,
      telemetryConsentShown: true,
      telemetryCategories: { app: true, features: true, errors: true }
    });
    const telemetry = loadService();

    const error = new Error('failed at C:\\Users\\someone\\projects\\secret\\app.js');
    error.stack = 'Error: at /home/someone/projects/secret/app.js:1:1';
    telemetry.sendErrorPing(error);
    telemetry.sendStartupPing();

    const body = sent.map(s => s.body).join('');
    expect(body).not.toContain('someone');
    expect(body).toContain('<home>');
  });

  test('getStatus reports the gate, not just the flag', () => {
    writeSettings({ telemetryEnabled: true, telemetryConsentShown: false });
    let telemetry = loadService();
    expect(telemetry.getStatus()).toMatchObject({ enabled: false, noticeShown: false });

    writeSettings({ telemetryEnabled: true, telemetryConsentShown: true });
    telemetry = loadService();
    expect(telemetry.getStatus()).toMatchObject({
      enabled: true,
      noticeShown: true,
      categories: { app: true, features: true, errors: false }
    });
  });
});
