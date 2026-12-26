'use strict';
// The app's sign-in and live link, and the phone page's own code, against the real server.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
// CI installs this folder alone: the app's files find `ws` here.
process.env.NODE_PATH = path.join(__dirname, '..', 'node_modules'); Module._initPaths();
const { WebSocket } = require('ws');
const { createServer } = require('../dist/app');
const { loadConfig } = require('../dist/config');
const { createCloudAccount, normalizeServer } = require('../../src/main/services/CloudAccountService');
const { createCloudLink } = require('../../src/main/services/CloudLink');
const { createBox } = require('../../src/shared/cloud-crypto');
// The phone's own module. Alone, it needs nothing else of the page.
const AccountLink = new Function(`${fs.readFileSync(path.join(__dirname, '../../remote-ui/js/link.js'), 'utf8').replace('export const AccountLink', 'const AccountLink')}\nreturn AccountLink;`)();

const PASSWORD = 'correct horse battery';
let server, base, root, stops;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-account-')); stops = [];
  server = createServer({ ...loadConfig({ SIGNUPS: 'open' }), dataDir: ':memory:' }, { sendMail: null });
  base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
});
afterEach(async () => { for (const stop of stops) stop(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); });

const until = async (check, what = 'nothing came') => {
  for (let i = 0; i < 300; i++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(what);
};

/** A computer running the app. `browser` stands for what the user does on the page that opens. */
function computer(name, { mode = 'create', email = 'a@example.com', password = PASSWORD, keychain = new Map(), cut = false } = {}) {
  const pc = { keychain, received: [], phones: [], gone: [], opened: [], synced: 0, syncing: null, states: [] };
  pc.link = createCloudLink({
    onMessage: (phone, message, reply) => { pc.received.push(message); reply.send(JSON.stringify({ type: 'pong', data: message.data })); },
    onPhone: (phone, reply) => { pc.phones.push(phone); pc.line = reply; reply.send(JSON.stringify({ type: 'hello', data: { pc: name } })); },
    onPhoneGone: phone => pc.gone.push(phone),
    onSync: () => { pc.synced++; }, onHook: (id, payload) => { pc.hook = { id, payload }; },
    onState: () => pc.account.changed(), onRefused: reason => { pc.refused = reason; pc.account.refused(reason); },
  });
  pc.account = createCloudAccount({
    file: path.join(root, `${name}.json`), hostedServer: null, device: { name, platform: 'win32' }, pollMs: 10,
    secrets: { get: async key => { if (pc.locked) throw new Error('locked'); return keychain.get(key) ?? null; }, set: async (key, value) => { keychain.set(key, value); }, delete: async key => { keychain.delete(key); } },
    openBrowser: async url => {
      pc.opened.push(url);
      if (pc.browser) return pc.browser(url);
      const response = await fetch(`${base}/connect`, { method: 'POST', body: new URLSearchParams({ code: new URL(url).searchParams.get('code'), email, password, mode }) });
      assert.equal(response.status, 200);
    },
    sync: { status: () => ({}), start: options => { pc.syncing = options; }, stop: async () => { pc.syncing = null; }, reset: async () => { pc.syncing = null; await pc.reset?.(); } },
    // `cut`: the answer to the first PUT is lost on the way.
    fetch: async (url, options) => { const response = await fetch(url, options); if (cut && options.method === 'PUT') { cut = false; throw new Error('cut'); } return response; },
    link: pc.link, onChange: state => { pc.states.push(state); },
  });
  stops.push(() => pc.link.stop());
  pc.phase = () => pc.account.state().phase;
  pc.online = () => until(() => pc.account.state().link.online, `${name} never came online`);
  return pc;
}
/** A phone that scanned the code: the page's own code, with node's WebSocket. */
async function phone(link, name = 'iPhone') {
  const { code, key } = AccountLink.parse(link);
  const token = await AccountLink.claim({ origin: base, code, name, platform: name });
  const it = { token, key, messages: [], opened: 0, computers: [] };
  it.connect = options => {
    it.socket = AccountLink.connect({ origin: base, token, key, onComputers: (computers, current) => { it.computers = computers; it.current = current; }, ...options });
    it.socket.onopen = () => { it.opened++; };
    it.socket.onmessage = event => it.messages.push(JSON.parse(event.data));
    it.socket.onclose = event => { it.closed = event.code; };
    stops.push(() => it.socket.close());
    return until(() => it.opened, 'the computer never answered');
  };
  it.say = (type, data) => it.socket.send(JSON.stringify({ type, data }));
  it.heard = type => until(() => it.messages.find(message => message.type === type), `no ${type}`);
  return it;
}
const refusedWith = code => err => { assert.equal(err.code, code); return true; };

test('addresses: https, or a machine nearby', () => {
  assert.equal(normalizeServer(' cloud.example.com/ '), 'https://cloud.example.com');
  assert.equal(normalizeServer('http://192.168.1.4:3800/x'), 'http://192.168.1.4:3800');
  assert.equal(normalizeServer('http://pc.tail1.ts.net'), 'http://pc.tail1.ts.net');
  for (const bad of ['http://example.com', 'http://10.evil.com', 'http://127.evil.com', 'http://192.168.evil.com', 'http://localhost.evil.com', 'http://172.32.0.1', 'http://evil.com/.local']) assert.throws(() => normalizeServer(bad), refusedWith('insecure'), bad);
  for (const bad of ['', 'ht tp://x']) assert.throws(() => normalizeServer(bad), refusedWith('address'), bad);
});

test('first computer: the browser signs in, a recovery key comes out, and the next launch asks nothing', async () => {
  const pc = computer('win');
  const { recoveryKey } = await pc.account.signIn(base);
  assert.match(recoveryKey, /^([0-9A-Z]{4}-){6}[0-9A-Z]{4}$/);
  assert.equal(pc.phase(), 'ready'); assert.ok(pc.syncing.key.length === 16);
  assert.equal(pc.account.recoveryKey(), recoveryKey);
  const onDisk = fs.readFileSync(path.join(root, 'win.json'), 'utf8');
  for (const secret of pc.keychain.values()) assert.ok(!onDisk.includes(secret), 'a secret is in the file');
  assert.ok(!JSON.stringify(pc.states).includes(pc.keychain.get('key')) && !JSON.stringify(pc.states).includes(pc.keychain.get('token')), 'a secret went to the window');
  await pc.online(); pc.link.stop();

  const again = computer('win', { keychain: pc.keychain });
  again.browser = () => assert.fail('asked to sign in again');
  await again.account.resume();
  assert.equal(again.phase(), 'ready'); await again.online();
});

test('second computer: browser then recovery key, or one link for both', async () => {
  const pc = computer('win');
  const { recoveryKey } = await pc.account.signIn(base);
  const mac = computer('mac', { mode: 'signin' });
  assert.deepEqual(await mac.account.signIn(base), { needsKey: true });
  assert.equal(mac.syncing, null, 'nothing syncs without the key');
  await assert.rejects(mac.account.enterRecoveryKey('0000-0000-0000-0000-0000-0000-0000'), refusedWith('wrong-key'));
  await mac.account.enterRecoveryKey(recoveryKey.toLowerCase().replace(/-/g, ' '));
  assert.deepEqual(mac.syncing.key, pc.syncing.key);

  const { url } = await pc.account.createDeviceLink();
  const linux = computer('linux');
  await linux.account.signInWithLink(` ${url}\n`);
  assert.equal(linux.phase(), 'ready'); assert.deepEqual(linux.syncing.key, pc.syncing.key);
  await assert.rejects(computer('thief').account.signInWithLink(url), 'a link works once');
  await assert.rejects(computer('x').account.signInWithLink('https://example.com/hello'), refusedWith('link'));
  assert.deepEqual((await pc.account.refresh()).devices.map(d => d.name).sort(), ['linux', 'mac', 'win']);
});

test('a link whose key was swapped signs nobody in', async () => {
  const pc = computer('win'); await pc.account.signIn(base);
  const { url } = await pc.account.createDeviceLink();
  const mac = computer('mac');
  await assert.rejects(mac.account.signInWithLink(url.replace(/\.[\w-]{22}$/, `.${Buffer.alloc(16).toString('base64url')}`)), refusedWith('wrong-key'));
  assert.equal(mac.phase(), 'signed-out'); assert.equal(mac.keychain.size, 0);
});

test('what goes wrong on the way in is said, and leaves nothing behind', async () => {
  const pc = computer('win');
  await assert.rejects(pc.account.signIn(''), refusedWith('address'));
  await assert.rejects(pc.account.signIn('http://127.0.0.1:9'), refusedWith('offline'));
  pc.browser = () => {}; // the user closes the page
  const waiting = pc.account.signIn(base);
  await until(() => pc.phase() === 'waiting');
  pc.account.cancelSignIn();
  assert.deepEqual(await waiting, { cancelled: true });
  assert.equal(pc.phase(), 'signed-out'); assert.equal(pc.keychain.size, 0);
  pc.browser = null; await pc.account.signIn(base);
  await assert.rejects(pc.account.signIn(base), refusedWith('signed-in'));
});

test('signing out, being removed, a locked keychain, deleting the account', async () => {
  const pc = computer('win'); const { recoveryKey } = await pc.account.signIn(base);
  const mac = computer('mac'); await mac.account.signInWithLink((await pc.account.createDeviceLink()).url); await mac.online();
  const macId = mac.account.state().deviceId;
  await pc.account.removeDevice(macId);
  await until(() => mac.phase() === 'signed-out', 'the removed computer still thinks it is in');
  assert.equal(mac.account.state().notice, 'removed'); assert.equal(mac.keychain.size, 0); assert.equal(mac.syncing, null);

  const locked = computer('win', { keychain: pc.keychain }); locked.locked = true;
  await locked.account.resume();
  assert.equal(locked.account.state().notice, 'keychain'); assert.equal(pc.keychain.size, 2, 'a locked keychain is not a sign-out');
  assert.equal(locked.phase(), 'locked');
  await assert.rejects(locked.account.signIn(), refusedWith('keychain'));
  locked.locked = false; await locked.account.signIn();
  assert.equal(locked.phase(), 'ready', 'unlocked, it goes on without a restart'); locked.link.stop();

  await pc.account.signOut();
  assert.equal(pc.phase(), 'signed-out'); assert.equal(pc.keychain.size, 0); assert.equal(pc.account.state().lastServer, base);
  const back = computer('win2', { mode: 'signin' }); await back.account.signIn(base); await back.account.enterRecoveryKey(recoveryKey);
  await assert.rejects(back.account.deleteAccount('wrong password'));
  assert.equal(back.phase(), 'ready');
  await back.account.deleteAccount(PASSWORD);
  assert.equal(back.account.state().notice, 'deleted'); assert.equal(server.accounts.list?.().length ?? 0, 0);
});

test('a phone drives the computer, and the server reads none of it', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const mobile = await phone((await pc.account.createDeviceLink()).phoneUrl);
  await mobile.connect();
  assert.deepEqual((await mobile.heard('hello')).data, { pc: 'win' });
  const long = 'é secret '.repeat(5000); // past the point where frames are compressed
  mobile.say('chat:send', { text: long }); mobile.say('ping', { n: 1 }); mobile.say('ping', { n: 2 });
  await until(() => pc.received.length === 3);
  assert.equal(pc.received[0].data.text, long); assert.deepEqual(pc.received.slice(1).map(m => m.data.n), [1, 2]);
  await until(() => mobile.messages.length === 4);
  pc.line.send(JSON.stringify({ type: 'chat-idle', data: { big: long } }));
  assert.equal((await mobile.heard('chat-idle')).data.big, long);
});

test('a frame kept by the server and sent again is refused, both ways', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const mobile = await phone((await pc.account.createDeviceLink()).phoneUrl);
  const frames = [];
  const route = WebSocket.prototype.send;
  await mobile.connect();
  // Everything that passes on the wire, as a dishonest server would keep it.
  WebSocket.prototype.send = function (data, ...rest) { frames.push([this, data]); return route.call(this, data, ...rest); };
  try {
    mobile.say('chat:permission-response', { allow: true });
    await until(() => pc.received.length === 1);
    await mobile.heard('pong');
    const count = mobile.messages.length;
    const kept = frames.filter(([, data]) => String(data).includes('"t":"msg"') && JSON.parse(data).from);
    assert.ok(kept.length >= 2, 'both directions were seen');
    for (const [socket, data] of kept) route.call(socket, data);
    mobile.say('ping', {});
    await until(() => pc.received.length === 2);
    await until(() => mobile.messages.length === count + 1);
    assert.deepEqual(pc.received.map(m => m.type), ['chat:permission-response', 'ping']);
    assert.equal(mobile.messages.length, count + 1);
  } finally { WebSocket.prototype.send = route; }
});

test('a device of the account without the key gets nowhere', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const { code } = AccountLink.parse((await pc.account.createDeviceLink()).phoneUrl);
  const token = await AccountLink.claim({ origin: base, code, name: 'x', platform: 'x' });
  const socket = AccountLink.connect({ origin: base, token, key: Buffer.alloc(32).toString('base64url') });
  stops.push(() => socket.close());
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(socket.readyState, 0); assert.equal(pc.phones.length, 0); assert.equal(pc.received.length, 0);
});

test('the phone follows a computer that goes away and comes back, and can change computer', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const mobile = await phone((await pc.account.createDeviceLink()).phoneUrl);
  await mobile.connect();
  pc.link.stop();
  await until(() => mobile.current === null, 'the phone did not see it leave');
  assert.equal(mobile.socket.readyState, 0); assert.throws(() => mobile.say('ping', {}));
  pc.link.start({ url: base, token: pc.keychain.get('token'), key: pc.syncing.key });
  await until(() => mobile.opened === 2, 'no new session');
  mobile.say('ping', { after: true }); await until(() => pc.received.length === 1);

  const mac = computer('mac'); await mac.account.signInWithLink((await pc.account.createDeviceLink()).url); await mac.online();
  await until(() => mobile.computers.length === 2);
  assert.equal(mobile.current, pc.account.state().deviceId, 'a second computer does not take over');
  mobile.socket.choose(mac.account.state().deviceId);
  await until(() => mobile.opened === 3);
  mobile.say('ping', { to: 'mac' }); await until(() => mac.received.length === 1);
  assert.equal(pc.received.length, 1);

  // The one in use goes away: the phone waits for it, the other one being on.
  mac.link.stop();
  await until(() => mobile.current === null); assert.equal(mobile.computers.length, 1); assert.equal(mobile.socket.readyState, 0);
  mac.link.start({ url: base, token: mac.keychain.get('token'), key: mac.syncing.key });
  await until(() => mobile.opened === 4); assert.equal(mobile.current, mac.account.state().deviceId);
  mac.link.stop(); await until(() => mobile.current === null);
  mobile.socket.choose(pc.account.state().deviceId);
  await until(() => mobile.opened === 5); mobile.say('ping', { to: 'pc' }); await until(() => pc.received.length === 2);
});

test('removing a phone cuts it off at once', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const mobile = await phone((await pc.account.createDeviceLink()).phoneUrl, 'Pixel 9');
  await mobile.connect();
  const { devices } = await pc.account.refresh();
  assert.deepEqual(devices.filter(d => d.kind === 'phone').map(d => d.name), ['Pixel 9']);
  await pc.account.removeDevice(devices.find(d => d.kind === 'phone').id);
  await until(() => mobile.closed === 4401);
  await until(() => pc.gone.length === 1, 'the computer still counts it'); assert.equal(pc.line.readyState, 3);
});

test('a phone never gets the key of what is synced', async () => {
  const pc = computer('win'); await pc.account.signIn(base);
  const { url, phoneUrl } = await pc.account.createDeviceLink();
  const accountKey = pc.syncing.key.toString('base64url');
  assert.ok(url.includes(accountKey)); assert.ok(!phoneUrl.includes(accountKey));
  assert.equal(AccountLink.parse(url), null, 'the phone does not take the link of a computer');
  await assert.rejects(computer('mac').account.signInWithLink(phoneUrl), refusedWith('link'));
  const box = createBox(Buffer.from(AccountLink.parse(phoneUrl).key, 'base64url'), 'sync');
  assert.throws(() => box.open(createBox(pc.syncing.key, 'sync').seal({ a: 1 }, 'x'), 'x'));
});

test('a first sign-in cut short leaves no account nobody can open', async () => {
  const broken = computer('win');
  const set = broken.keychain.set.bind(broken.keychain);
  broken.keychain.set = () => { throw new Error('no password store'); };
  await assert.rejects(broken.account.signIn(base), refusedWith('keychain'));
  const [account] = server.accounts.list();
  assert.equal(account.key_id, null, 'no key was named that nobody holds');
  assert.equal(server.accounts.devices(account.id).length, 0);
  broken.keychain.set = set;

  // The server takes the key, and its answer is lost on the way back.
  const again = computer('win3', { mode: 'signin', cut: true });
  await assert.rejects(again.account.signIn(base), refusedWith('offline'));
  assert.ok(server.accounts.list()[0].key_id); assert.equal(server.accounts.devices(account.id).length, 0);
  const { recoveryKey } = await again.account.signIn(base);
  assert.match(recoveryKey, /^([0-9A-Z]{4}-){6}/); assert.equal(again.phase(), 'ready');
  assert.deepEqual([...again.keychain.keys()].sort(), ['key', 'token']);
});

test('removed while syncing, a computer still lets go of its access', async () => {
  const pc = computer('win'); await pc.account.signIn(base);
  const mac = computer('mac'); await mac.account.signInWithLink((await pc.account.createDeviceLink()).url); await mac.online();
  mac.link.stop(); // it learns it from sync, not from the live link
  let ended;
  const pass = mac.account.request('GET', '/v2/items?since=0'); await pass;
  mac.reset = () => ended; // sync only stops once the request it is in has answered
  await pc.account.removeDevice(mac.account.state().deviceId);
  ended = mac.account.request('GET', '/v2/items?since=0').catch(err => err);
  assert.equal((await Promise.race([ended, new Promise(resolve => setTimeout(resolve, 2000, 'stuck'))])).code, 'signed-out');
  await until(() => mac.keychain.size === 0, 'the token is still stored');
  assert.equal(mac.phase(), 'signed-out');
});

test('a webhook reaches the computer', async () => {
  const pc = computer('win'); await pc.account.signIn(base); await pc.online();
  const { hookUrl } = await pc.account.refresh();
  const response = await fetch(`${base}${new URL(hookUrl, base).pathname}/wf_1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
  assert.equal(response.status, 202);
  assert.deepEqual(await until(() => pc.hook), { id: 'wf_1', payload: { a: 1 } });
});

test('the phone page and the app seal the same boxes', async () => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  assert.ok(createBox(key, 'link').seal({ a: 1 }, 'x').length > 30);
  assert.throws(() => createBox(key, 'link').open(createBox(key, 'sync').seal({ a: 1 }, 'x'), 'x'));
  assert.throws(() => createBox(key, 'link').open(createBox(key, 'link').seal({ a: 1 }, 'x'), 'y'));
});
