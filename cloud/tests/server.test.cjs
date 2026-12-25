'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createServer } = require('../dist/app');
const { loadConfig } = require('../dist/config');

let server, base, mails, clock, stripeCalls;
const PASSWORD = 'correct horse battery';
const id = n => `item-${String(n).padStart(20, '0')}`;

async function start(env = {}) {
  mails = []; stripeCalls = []; clock = Date.now();
  server = createServer({ ...loadConfig(env), dataDir: ':memory:' }, {
    sendMail: env.NO_MAIL ? null : async (to, subject, text) => { mails.push({ to, text }); },
    now: () => clock,
    request: async (url, options) => { stripeCalls.push({ url, body: options.body }); return { ok: true, json: async () => ({ url: 'https://pay.example/x' }) }; },
  });
  base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
}
beforeEach(() => start({ SIGNUPS: 'open' }));
afterEach(() => server.close());

const call = async (method, path, { token, body, headers } = {}) => {
  const response = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { /* a page */ }
  return { status: response.status, body: json, text };
};
const form = (path, fields) => fetch(base + path, { method: 'POST', body: new URLSearchParams(fields) });

async function signIn(email, { mode = 'create', name = 'PC' } = {}) {
  const started = (await call('POST', '/v2/connect', { body: { name, platform: 'win32' } })).body;
  assert.equal((await call('POST', '/v2/connect/finish', { body: started })).status, 202);
  const page = await form('/connect', { code: started.userCode, email, password: PASSWORD, mode });
  assert.equal(page.status, 200, await page.text());
  return (await call('POST', '/v2/connect/finish', { body: started })).body;
}
async function live(token) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/relay`);
  const frames = []; const waiting = [];
  ws.on('message', raw => { frames.push(JSON.parse(raw)); for (const check of [...waiting]) check(); });
  ws.closed = once(ws, 'close').then(([code]) => code);
  ws.next = match => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no such frame, got ${JSON.stringify(frames)}`)), 2000);
    const check = () => { const at = frames.findIndex(match); if (at < 0) return; clearTimeout(timer); waiting.splice(waiting.indexOf(check), 1); resolve(frames.splice(at, 1)[0]); };
    waiting.push(check); check();
  });
  ws.frames = frames;
  await once(ws, 'open');
  ws.send(JSON.stringify({ t: 'auth', token }));
  return ws;
}

test('an app signs in through the browser, once per code', async () => {
  const started = (await call('POST', '/v2/connect', { body: { name: '<b>PC</b>', platform: 'win32' } })).body;
  const page = await call('GET', `/connect?code=${started.userCode}`);
  assert.match(page.text, /&lt;b&gt;PC/);
  assert.doesNotMatch(page.text, /<b>PC/);
  await form('/connect', { code: started.userCode, email: 'a@example.com', password: PASSWORD, mode: 'create' });
  const done = await call('POST', '/v2/connect/finish', { body: started });
  assert.equal(done.body.account.email, 'a@example.com');
  assert.equal((await call('POST', '/v2/connect/finish', { body: started })).status, 410);
  assert.equal((await call('GET', '/v2/account', { token: done.body.token })).body.devices.length, 1);
  assert.equal((await call('GET', '/v2/account', { token: 'ctd_nope' })).status, 401);
});

test('a wrong password, a short one and a taken address are refused', async () => {
  await signIn('a@example.com');
  const { userCode } = (await call('POST', '/v2/connect', { body: {} })).body;
  const attempt = fields => form('/connect', { code: userCode, ...fields });
  assert.equal((await attempt({ email: 'a@example.com', password: 'wrong password', mode: 'signin' })).status, 401);
  assert.equal((await attempt({ email: 'nobody@example.com', password: PASSWORD, mode: 'signin' })).status, 401);
  assert.equal((await attempt({ email: 'b@example.com', password: 'short', mode: 'create' })).status, 400);
  assert.equal((await attempt({ email: 'A@example.com', password: PASSWORD, mode: 'create' })).status, 409);
});

test('guessing passwords is cut off', async () => {
  const { userCode } = (await call('POST', '/v2/connect', { body: {} })).body;
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await form('/connect', { code: userCode, email: 'a@example.com', password: 'wrong password', mode: 'signin' })).status);
  assert.equal(codes.at(-1), 429);
});

test('by default the first account closes sign-up, even in a race', async () => {
  await server.close(); await start({ SIGNUPS: 'first' });
  const results = await Promise.allSettled(['a', 'b', 'c'].map(n => server.accounts.signUp(`${n}@example.com`, PASSWORD)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(server.accounts.signupsOpen(), false);
});

test('an account keeps one encryption key', async () => {
  const { token } = await signIn('a@example.com');
  const keyId = crypto.randomBytes(24).toString('base64url');
  assert.equal((await call('POST', '/v2/pair', { token, body: {} })).status, 409);
  assert.equal((await call('PUT', '/v2/account/key', { token, body: { keyId } })).status, 200);
  assert.equal((await call('PUT', '/v2/account/key', { token, body: { keyId } })).status, 200);
  assert.equal((await call('PUT', '/v2/account/key', { token, body: { keyId: 'x'.repeat(32) } })).status, 409);
});

test('a pairing code works once and expires', async () => {
  const { token } = await signIn('a@example.com');
  await call('PUT', '/v2/account/key', { token, body: { keyId: 'k'.repeat(32) } });
  const pair = async () => (await call('POST', '/v2/pair', { token, body: {} })).body.code;
  const code = await pair();
  assert.equal((await call('POST', '/v2/pair/claim', { body: { code, name: 'Mac' } })).status, 200);
  assert.equal((await call('POST', '/v2/pair/claim', { body: { code } })).status, 410);
  const late = await pair(); clock += 11 * 60_000;
  assert.equal((await call('POST', '/v2/pair/claim', { body: { code: late } })).status, 410);
});

test('a phone gets the live link and nothing else', async () => {
  const pc = await signIn('a@example.com');
  await call('PUT', '/v2/account/key', { token: pc.token, body: { keyId: 'k'.repeat(32) } });
  const { phoneCode } = (await call('POST', '/v2/pair', { token: pc.token, body: {} })).body;
  const { token, deviceId } = (await call('POST', '/v2/pair/claim', { body: { code: phoneCode, kind: 'desktop' } })).body;
  assert.equal(server.accounts.device(pc.account.id, deviceId).kind, 'phone', 'it does not choose what it is');
  for (const [method, path, body] of [['GET', '/v2/items?since=0'], ['POST', '/v2/items', { items: [] }], ['GET', '/v2/history'], ['GET', '/v2/account'], ['POST', '/v2/pair', {}], ['DELETE', `/v2/devices/${pc.deviceId}`], ['POST', '/v2/account/delete', { password: PASSWORD }], ['POST', '/v2/billing', {}]]) {
    assert.equal((await call(method, path, { token, body })).status, 403, path);
  }
});

test('a server that says nothing about accounts belongs to nobody who asks', async () => {
  await server.close(); await start({});
  const { userCode } = (await call('POST', '/v2/connect', { body: {} })).body;
  assert.match((await call('GET', `/connect?code=${userCode}&new=1`)).text, /ct-server add/);
  assert.equal((await form('/connect', { code: userCode, email: 'a@example.com', password: PASSWORD, mode: 'create' })).status, 403);
});

test('a stale write is refused, and what a write replaces is kept', async () => {
  const { token } = await signIn('a@example.com');
  const write = async items => (await call('POST', '/v2/items', { token, body: { items } })).body;
  assert.deepEqual((await write([{ id: id(1), baseRev: 0, blob: 'one' }])).results, [{ id: id(1), ok: true, rev: 1 }]);
  const stale = await write([{ id: id(1), baseRev: 0, blob: 'two' }]);
  assert.equal(stale.results[0].ok, false);
  assert.equal(stale.results[0].current.blob, 'one');
  await write([{ id: id(1), baseRev: 1, blob: 'sealed deletion' }]);
  const { items, cursor } = (await call('GET', '/v2/items?since=0', { token })).body;
  assert.deepEqual(items.map(i => [i.id, i.blob, i.rev]), [[id(1), 'sealed deletion', 2]]);
  assert.equal((await call('GET', `/v2/items?since=${cursor}`, { token })).body.items.length, 0);
  assert.deepEqual((await call('GET', '/v2/history', { token })).body.versions.map(v => v.blob), ['one']);
  clock += 31 * 86_400_000; server.items.prune();
  assert.equal((await call('GET', '/v2/history', { token })).body.versions.length, 0);
});

test('a long list comes in pages, without a gap', async () => {
  const { token } = await signIn('a@example.com');
  for (let page = 0; page < 3; page++) await call('POST', '/v2/items', { token, body: { items: Array.from({ length: 400 }, (_, i) => ({ id: id(page * 400 + i), baseRev: 0, blob: 'x' })) } });
  const seen = new Set(); let cursor = 0, more = true;
  while (more) { const got = (await call('GET', `/v2/items?since=${cursor}`, { token })).body; got.items.forEach(i => seen.add(i.id)); ({ cursor, more } = got); }
  assert.equal(seen.size, 1200);
});

test('a full account refuses content but still deletes', async () => {
  await server.close(); await start({ SIGNUPS: 'open', MAX_ACCOUNT_SIZE: '10kb', MAX_ITEM_SIZE: '9kb' });
  const { token } = await signIn('a@example.com');
  const write = item => call('POST', '/v2/items', { token, body: { items: [item] } });
  assert.equal((await write({ id: id(1), baseRev: 0, blob: 'x'.repeat(9000) })).status, 200);
  assert.equal((await write({ id: id(2), baseRev: 0, blob: 'x'.repeat(2000) })).body.code, 'quota');
  assert.equal((await write({ id: id(2), baseRev: 0, blob: null })).status, 400);
  assert.equal((await write({ id: id(3), baseRev: 0, blob: 'x'.repeat(9300) })).body.code, 'too-large');
  await write({ id: id(3), baseRev: 0, blob: 'x'.repeat(1000) });
  assert.equal((await write({ id: id(1), baseRev: 1, blob: 'x'.repeat(400) })).status, 200, 'a deletion still goes through');
  let refused; for (let n = 4; n < 20 && !refused; n++) refused = (await write({ id: id(n), baseRev: 0, blob: 'x'.repeat(400) })).body.code;
  assert.equal(refused, 'quota', 'but small items are no way around the limit');
});

test('accounts never see each other', async () => {
  const a = await signIn('a@example.com'), b = await signIn('b@example.com');
  await call('POST', '/v2/items', { token: a.token, body: { items: [{ id: id(1), baseRev: 0, blob: 'secret' }] } });
  assert.equal((await call('GET', '/v2/items?since=0', { token: b.token })).body.items.length, 0);
  assert.equal((await call('DELETE', `/v2/devices/${a.deviceId}`, { token: b.token })).status, 404);
  const wa = await live(a.token), wb = await live(b.token);
  await wa.next(f => f.t === 'ready'); await wb.next(f => f.t === 'ready');
  wb.send(JSON.stringify({ t: 'msg', to: a.deviceId, data: 'hi' })); wb.send(JSON.stringify({ t: 'ping' }));
  await wb.next(f => f.t === 'pong');
  assert.equal(wa.frames.some(f => f.t === 'msg'), false);
  wa.close(); wb.close();
});

test('the live link routes by device, stamps the sender and tells the others about a sync', async () => {
  const pc = await signIn('a@example.com'), mac = await signIn('a@example.com', { mode: 'signin', name: 'Mac' });
  await call('PUT', '/v2/account/key', { token: pc.token, body: { keyId: 'k'.repeat(32) } });
  const { phoneCode } = (await call('POST', '/v2/pair', { token: pc.token, body: {} })).body;
  const phone = (await call('POST', '/v2/pair/claim', { body: { code: phoneCode, kind: 'desktop' } })).body;
  const [wPc, wMac, wPhone] = [await live(pc.token), await live(mac.token), await live(phone.token)];
  await wPc.next(f => f.t === 'online' && f.devices.length === 3);

  wPhone.send(JSON.stringify({ t: 'msg', to: pc.deviceId, from: 'forged', data: 'go' }));
  assert.equal((await wPc.next(f => f.t === 'msg')).from, phone.deviceId);
  // Without a target a phone reaches nobody: one tap must not run everywhere.
  wPhone.send(JSON.stringify({ t: 'msg', data: 'all' })); wPhone.send(JSON.stringify({ t: 'ping' })); await wPhone.next(f => f.t === 'pong');
  assert.equal(wMac.frames.some(f => f.t === 'msg'), false);
  wPc.send(JSON.stringify({ t: 'msg', data: 'news' }));
  assert.equal((await wPhone.next(f => f.t === 'msg')).data, 'news');

  await call('POST', '/v2/items', { token: pc.token, body: { items: [{ id: id(1), baseRev: 0, blob: 'x' }] } });
  assert.equal((await wMac.next(f => f.t === 'sync')).cursor, 1);
  assert.equal(wPc.frames.some(f => f.t === 'sync'), false);

  await call('DELETE', `/v2/devices/${phone.deviceId}`, { token: pc.token });
  assert.equal(await wPhone.closed, 4401);
  assert.equal((await call('GET', '/v2/account', { token: phone.token })).status, 401);
  wPc.close(); wMac.close();
});

test('the live link refuses an unknown device and an old app', async () => {
  assert.equal(await (await live('ctd_nope')).closed, 4401);
  assert.equal((await call('GET', '/api/sync/manifest')).body.code, 'upgrade');
});

test('a webhook reaches the computers, or says nobody is there', async () => {
  const pc = await signIn('a@example.com');
  const { hookUrl } = (await call('GET', '/v2/account', { token: pc.token })).body;
  const path = `${new URL(hookUrl).pathname}/wf-1`;
  assert.equal((await call('POST', path, { body: { a: 1 } })).status, 503);
  const ws = await live(pc.token); await ws.next(f => f.t === 'ready');
  assert.equal((await call('POST', path, { body: { a: 1 } })).status, 202);
  assert.deepEqual(await ws.next(f => f.t === 'hook'), { t: 'hook', workflowId: 'wf-1', payload: { a: 1 } });
  assert.equal((await call('POST', '/hooks/h_wrong/wf-1', { body: {} })).status, 404);
  ws.close();
});

test('a password link is sent only to a known address and works once', async () => {
  await signIn('a@example.com');
  const unknown = await (await form('/reset', { email: 'nobody@example.com' })).text();
  assert.equal(mails.length, 0);
  assert.equal(await (await form('/reset', { email: 'a@example.com' })).text(), unknown);
  const code = new URL(mails[0].text).searchParams.get('code');
  assert.equal((await form('/reset', { code, password: 'another password' })).status, 200);
  assert.equal((await form('/reset', { code, password: 'third password!' })).status, 410);
  await server.accounts.signIn('a@example.com', 'another password');
  await assert.rejects(server.accounts.signIn('a@example.com', PASSWORD));
});

test('deleting an account needs the password and leaves nothing', async () => {
  const pc = await signIn('a@example.com');
  await call('POST', '/v2/items', { token: pc.token, body: { items: [{ id: id(1), baseRev: 0, blob: 'x' }] } });
  assert.equal((await call('POST', '/v2/account/delete', { token: pc.token, body: { password: 'nope' } })).status, 401);
  assert.equal((await call('POST', '/v2/account/delete', { token: pc.token, body: { password: PASSWORD } })).status, 200);
  for (const table of ['accounts', 'devices', 'items', 'history', 'grants']) assert.equal(server.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
});

test('billing: a trial, then a subscription Stripe signed for', async () => {
  assert.throws(() => loadConfig({ STRIPE_SECRET_KEY: 'sk' }), /together/);
  await server.close(); await start({ SIGNUPS: 'open', STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'whsec', STRIPE_PRICE_ID: 'price' });
  const pc = await signIn('a@example.com');
  const write = (n) => call('POST', '/v2/items', { token: pc.token, body: { items: [{ id: id(n), baseRev: 0, blob: 'x' }] } });
  assert.equal((await write(1)).status, 200);
  clock += 15 * 86_400_000;
  assert.equal((await write(2)).status, 402);
  assert.equal((await call('GET', '/v2/items?since=0', { token: pc.token })).body.items.length, 1);
  assert.equal(await (await live(pc.token)).closed, 4402);
  assert.equal((await call('POST', '/v2/billing', { token: pc.token, body: {} })).body.url, 'https://pay.example/x');
  assert.match(stripeCalls[0].url, /checkout/);

  const event = (type, status, { sub = 'sub_a', late = 0 } = {}) => JSON.stringify({ type, created: Math.floor(clock / 1000) - late, data: { object: { id: sub, status, customer: 'cus_1', metadata: { account: pc.account.id }, current_period_end: clock / 1000 + 30 * 86_400 } } });
  const send = (raw, key = 'whsec', at = Math.floor(clock / 1000)) => fetch(`${base}/billing/webhook`, { method: 'POST', body: raw, headers: { 'Stripe-Signature': `t=${at},v1=${crypto.createHmac('sha256', key).update(`${at}.${raw}`).digest('hex')}` } });
  const paid = event('customer.subscription.updated', 'active');
  assert.equal((await send(paid, 'forged')).status, 400);
  assert.equal((await send(paid, 'whsec', Math.floor(clock / 1000) - 600)).status, 400);
  assert.equal((await write(2)).status, 402);
  assert.equal((await send(paid)).status, 200);
  assert.equal((await write(2)).status, 200);
  assert.equal((await call('POST', '/v2/account/delete', { token: pc.token, body: { password: PASSWORD } })).body.code, 'subscribed');
  await call('POST', '/v2/billing', { token: pc.token, body: {} });
  assert.match(stripeCalls[1].url, /billing_portal/);
  // Events come in any order, and an old subscription may end after a new one began.
  await send(event('customer.subscription.updated', 'incomplete'));
  await send(event('customer.subscription.deleted', 'canceled', { late: 60 }));
  assert.equal((await write(3)).status, 200, 'an older event changes nothing');
  clock += 1000;
  await send(event('customer.subscription.updated', 'unpaid'));
  assert.equal((await write(4)).status, 402);
  await send(event('customer.subscription.created', 'active', { sub: 'sub_b' })); clock += 1000;
  await send(event('customer.subscription.deleted', 'canceled'));
  assert.equal((await write(4)).status, 200, 'the new subscription still counts');
  await send(event('customer.subscription.deleted', 'canceled', { sub: 'sub_b' }));
  assert.equal((await write(5)).status, 402);
});
