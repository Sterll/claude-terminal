/** @jest-environment node */
// A phone on the same Wi-Fi: the PIN, the files of the page, the socket. Over
// a real port: what a browser would get is what is checked.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { once } = require('events');
const { WebSocket } = require('ws');

const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-remote-'));
jest.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => require('path').join(__dirname, '..', '..') } }));
jest.mock('../../src/main/utils/paths', () => ({ settingsFile: require('path').join(mockDir, 'settings.json'), projectsFile: require('path').join(mockDir, 'projects.json') }));

let remote, port, phones, sockets;
const freePort = () => new Promise(resolve => { const probe = http.createServer().listen(0, () => { const { port: found } = probe.address(); probe.close(() => resolve(found)); }); });
function call(url, { method = 'GET', body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => { let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text })); });
    req.on('error', reject); req.end(body);
  });
}
const enter = pin => call('/auth', { method: 'POST', body: JSON.stringify({ pin }) });
const token = async () => JSON.parse((await enter((await remote.getPin()).pin)).text).token;
function connect(secret, headers) { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${secret}`, { headers }); ws.on('error', () => {}); sockets.push(ws); return ws; }
// Not `once`: a refused upgrade is an 'error' first.
const closed = ws => new Promise(resolve => ws.on('close', resolve));

beforeEach(async () => {
  jest.resetModules(); sockets = [];
  for (const name of ['debug', 'warn']) jest.spyOn(console, name).mockImplementation(() => {});
  remote = require('../../src/main/services/RemoteServer');
  phones = { connected: jest.fn(), message: jest.fn(), gone: jest.fn() };
  remote.setPhones(phones); port = await freePort(); remote.start(port);
  for (let i = 0; i < 100; i++) { try { await call('/'); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
  await remote.generatePin();
});
afterEach(async () => { for (const ws of sockets) ws.terminate(); await remote.stop(); jest.restoreAllMocks(); });
afterAll(() => fs.rmSync(mockDir, { recursive: true, force: true }));

test('a PIN is six digits and serves once', async () => {
  const { pin } = await remote.getPin();
  expect(pin).toMatch(/^\d{6}$/);
  expect((await enter(pin)).status).toBe(200); expect((await enter(pin)).status).toBe(401);
});

test('a few wrong ones, and even the right one is refused from there', async () => {
  const wrong = (await remote.getPin()).pin === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) expect((await enter(wrong)).status).toBe(401);
  expect((await enter((await remote.getPin()).pin)).status).toBe(401);
  expect((await call('/auth', { method: 'POST', body: '{' })).status).toBe(400);
});

test('the page and its modules, with their policy; nothing above its folder', async () => {
  const page = await call('/');
  expect(page).toMatchObject({ status: 200, headers: { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' } });
  expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect((await call('/js/main.js')).headers['content-type']).toMatch(/javascript/);
  // A module that is missing must not come back as the page.
  expect((await call('/js/nope.js')).status).toBe(404);
  for (const url of ['/../package.json', '/..%2fpackage.json', '/js/../../package.json']) expect((await call(url)).text).not.toContain('"claude-terminal"');
});

test('another site can neither try a PIN nor open a socket', async () => {
  expect((await call('/auth', { method: 'POST', body: '{}', headers: { origin: 'http://evil.com' } })).status).toBe(403);
  const secret = await token(), refused = connect(secret, { origin: 'http://evil.com' });
  await closed(refused); expect(phones.connected).not.toHaveBeenCalled();
});

test('what a phone writes goes to the phones, junk does not', async () => {
  const ws = connect(await token()); await once(ws, 'open');
  ws.send('{nope'); ws.send(JSON.stringify({ type: 'ask', data: { id: '1' } }));
  while (!phones.message.mock.calls.length) await new Promise(resolve => setTimeout(resolve, 5));
  const [guest] = phones.connected.mock.calls[0];
  expect(guest).toMatch(/^lan:/); expect(phones.message.mock.calls).toEqual([[guest, { type: 'ask', data: { id: '1' } }, expect.anything()]]);
  expect(remote.getConnectedClients()).toHaveLength(1);
});

test('a phone comes back with the same access, and its new line replaces the old one', async () => {
  const secret = await token(), first = connect(secret); await once(first, 'open');
  const second = connect(secret); await Promise.all([once(second, 'open'), closed(first)]);
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(remote.getConnectedClients()).toHaveLength(1);
  second.close(); await closed(second);
  const third = connect(secret); await once(third, 'open');
});

test('sent away, or never let in, a phone is told which', async () => {
  expect(await closed(connect('made-up'))).toBe(4401);
  const secret = await token(), ws = connect(secret); await once(ws, 'open');
  const told = closed(ws); expect(remote.disconnectClient(remote.getConnectedClients()[0].id)).toBe(true);
  expect(await told).toBe(4403); expect(await closed(connect(secret))).toBe(4401);
});

test('stopped, it forgets every access', async () => {
  const secret = await token(); await remote.stop();
  expect((await remote.getServerInfo()).running).toBe(false);
  remote.start(port); await new Promise(resolve => setTimeout(resolve, 50));
  expect(await closed(connect(secret))).toBe(4401);
});
