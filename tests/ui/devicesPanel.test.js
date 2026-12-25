jest.mock('qrcode', () => ({ toCanvas: jest.fn(async () => {}) }));
jest.mock('../../src/renderer/ui/components/Modal', () => ({ showConfirm: jest.fn(async () => true) }));
jest.mock('../../src/renderer/ui/components/Toast', () => ({ show: jest.fn() }));
jest.mock('../../src/renderer/utils/clipboard', () => ({ copyText: jest.fn(async () => true) }));
jest.mock('../../src/renderer/ui/panels/RemotePanel', () => ({ buildHtml: () => '', setupHandlers: jest.fn(), onActivate: jest.fn(), onDeactivate: jest.fn() }));
jest.mock('../../src/renderer/ui/panels/ClaudeRemotePanel', () => ({ buildHtml: () => '<div id="crp-cloud-section"></div>', setupHandlers: jest.fn(), refresh: jest.fn(), refreshCloudSessions: jest.fn() }));
const QRCode = require('qrcode');
const { showConfirm } = require('../../src/renderer/ui/components/Modal');
const Toast = require('../../src/renderer/ui/components/Toast');
const { copyText } = require('../../src/renderer/utils/clipboard');
const Panel = require('../../src/renderer/ui/panels/DevicesPanel');

const ok = result => ({ ok: true, result });
const out = extra => ({ phase: 'signed-out', notice: null, hostedServer: null, server: null, ownServer: false, lastServer: null, email: null, deviceId: null, paused: false, sync: {}, link: { online: false, devices: [] }, details: null, ...extra });
const inside = extra => out({ phase: 'ready', server: 'https://cloud.me', ownServer: true, email: 'a@b.c', deviceId: 'd1', sync: { lastSync: 1, busy: false, error: null, problems: [], held: [] }, link: { online: true, devices: [{ id: 'd2' }] },
  details: { plan: { required: false, active: true }, historyDays: 30, devices: [{ id: 'd1', name: 'PC', kind: 'desktop' }, { id: 'd2', name: '<b>Pixel</b>', kind: 'phone', seenAt: 1 }] }, ...extra });

let cloud, push;
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const $ = selector => document.querySelector(selector);
const text = () => document.body.textContent;
const click = async name => { $(`[data-dv="${name}"]`).click(); await flush(); };
const submit = async (form, value) => { const el = $(`[data-dv-form="${form}"]`); el.querySelector('input').value = value; el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush(); };

async function open(state) {
  jest.clearAllMocks();
  cloud = {
    getState: jest.fn(async () => ok(state)), refresh: jest.fn(async () => ok({})), getProjectsElsewhere: jest.fn(async () => ok([])),
    onChanged: jest.fn(callback => { push = callback; return () => {}; }), onApplied: jest.fn(() => () => {}),
  };
  for (const name of ['signIn', 'signInWithLink', 'enterRecoveryKey', 'cancelSignIn', 'getRecoveryKey', 'createDeviceLink', 'signOut', 'removeDevice', 'deleteAccount', 'manageBilling', 'setPaused', 'syncNow', 'settleDeletion', 'getHistory', 'restore', 'locateProject', 'cloneProject', 'hideProject']) cloud[name] = jest.fn(async () => ok());
  document.body.innerHTML = Panel.buildHtml({});
  Panel.setupHandlers({ api: { cloud, dialog: { openExternal: jest.fn() } }, settingsState: { get: () => ({}) } });
  await Panel.onActivate(); await flush();
}
afterEach(() => Panel.onDeactivate());

test('without a hosted server only the own server is offered, with the last address filled in', async () => {
  await open(out({ lastServer: 'https://old.me', notice: 'upgraded' }));
  expect($('[data-dv="hosted"]')).toBeNull();
  expect($('#dv-address').value).toBe('https://old.me');
  cloud.signIn.mockResolvedValue({ ok: false, code: 'outdated', error: 'x' });
  await submit('own', 'https://old.me');
  expect(cloud.signIn).toHaveBeenCalledWith('https://old.me');
  expect($('[role="alert"]').textContent).toMatch(/version/);
});

test('with a hosted server, one button signs in and the own server is a link below', async () => {
  await open(out({ hostedServer: 'https://hosted' }));
  expect($('#dv-address')).toBeNull();
  await click('hosted'); expect(cloud.signIn).toHaveBeenCalledWith();
  await click('own'); expect($('#dv-address')).not.toBeNull();
});

test('a sync going by does not wipe what is being typed', async () => {
  await open(out());
  $('#dv-address').value = 'https://clo';
  push(out({ sync: { busy: true } })); await flush();
  expect($('#dv-address').value).toBe('https://clo');
});

test('the first sign-in shows the recovery key until it is kept, even after leaving the screen', async () => {
  await open(out());
  cloud.signIn.mockResolvedValue(ok({ recoveryKey: 'AAAA-BBBB' }));
  await submit('own', 'https://cloud.me'); push(inside()); await flush();
  expect($('.dv-key').textContent).toBe('AAAA-BBBB');
  Panel.onDeactivate(); expect($('.dv-key')).not.toBeNull();
  cloud.getState.mockResolvedValue(ok(inside()));
  await Panel.onActivate(); await click('hide-key'); expect($('.dv-key')).toBeNull();
});

test('a recovery key asked for later leaves the screen with the user', async () => {
  await open(inside()); cloud.getRecoveryKey.mockResolvedValue(ok('CCCC'));
  await click('show-key'); expect($('.dv-key').textContent).toBe('CCCC');
  await click('copy-key'); expect(copyText).toHaveBeenCalledWith('CCCC');
  Panel.onDeactivate(); expect($('.dv-key')).toBeNull();
});

test('devices: names are text, this one cannot be removed here, a removal is confirmed', async () => {
  await open(inside());
  expect($('#dv-devices b')).toBeNull(); expect(text()).toContain('<b>Pixel</b>');
  expect(document.querySelectorAll('[data-dv="remove"]')).toHaveLength(1);
  showConfirm.mockResolvedValueOnce(false); await click('remove'); expect(cloud.removeDevice).not.toHaveBeenCalled();
  await click('remove'); expect(cloud.removeDevice).toHaveBeenCalledWith('d2');
});

test('one link adds a phone or a computer; without https the code is hidden', async () => {
  await open(inside());
  cloud.createDeviceLink.mockResolvedValue(ok({ url: 'https://cloud.me/#pair=a.b', expiresIn: 600 }));
  await click('add'); expect(QRCode.toCanvas).toHaveBeenCalledTimes(1); expect($('#dv-qr').className).not.toContain('hidden');
  await click('copy-link'); expect(copyText).toHaveBeenCalledWith('https://cloud.me/#pair=a.b');
  await click('hide-link');
  cloud.createDeviceLink.mockResolvedValue(ok({ url: 'http://192.168.1.2:3800/#pair=a.b', expiresIn: 600 }));
  await click('add'); expect($('#dv-qr').className).toContain('hidden');
});

test('a device that just came online is listed at once, and its code put away', async () => {
  await open(inside());
  cloud.createDeviceLink.mockResolvedValue(ok({ url: 'https://cloud.me/#pair=a.b', expiresIn: 600 }));
  await click('add'); cloud.refresh.mockClear();
  const joined = inside({ link: { online: true, devices: [{ id: 'd2' }, { id: 'd3' }] } });
  push(joined); push(joined); await flush();
  expect(cloud.refresh).toHaveBeenCalledTimes(1); expect($('.dv-add')).toBeNull();
});

test('deletions held back wait for an answer', async () => {
  await open(inside({ sync: { lastSync: 1, problems: [{ item: 'skill/x', message: '<i>big</i>' }], held: [{ type: 'skill', count: 12 }] } }));
  expect(text()).toContain('12'); expect($('.dv-problems i')).toBeNull();
  await click('held-back'); expect(cloud.settleDeletion).toHaveBeenCalledWith({ type: 'skill', everywhere: false });
  await click('held-delete'); expect(cloud.settleDeletion).toHaveBeenLastCalledWith({ type: 'skill', everywhere: true });
});

test('a refused switch goes back to what is true', async () => {
  await open(inside());
  cloud.setPaused.mockResolvedValue({ ok: false, code: 'failed', error: 'no' });
  const toggle = $('[data-dv-toggle="sync"]'); toggle.checked = false; toggle.dispatchEvent(new Event('change', { bubbles: true })); await flush();
  expect($('[data-dv-toggle="sync"]').checked).toBe(true); expect(Toast.show).toHaveBeenCalled();
});

test('projects of other computers are cloned, located or left out', async () => {
  await open(inside());
  cloud.getProjectsElsewhere.mockResolvedValue(ok([{ id: 'p1', name: 'Site', gitRemote: 'https://github.com/a/b' }, { id: 'p2', name: 'Local', gitRemote: null }]));
  await Panel.onActivate(); await flush();
  expect(document.querySelectorAll('[data-dv="clone"]')).toHaveLength(1);
  await click('clone'); expect(cloud.cloneProject).toHaveBeenCalledWith('p1');
});

test('deleting the account asks for the password, also for someone who lost the key', async () => {
  await open(out({ phase: 'needs-key', email: 'a@b.c' }));
  expect(text()).toContain('a@b.c');
  await click('delete'); await submit('delete', 'secret');
  expect(cloud.deleteAccount).toHaveBeenCalledWith('secret');
});

test('payment shows only where the server asks for it', async () => {
  await open(inside()); expect($('[data-dv="billing"]')).toBeNull();
  push(inside({ notice: 'plan', details: { ...inside().details, plan: { required: true, active: false } } })); await flush();
  await click('billing'); expect(cloud.manageBilling).toHaveBeenCalled();
});
