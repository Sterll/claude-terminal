'use strict';
// Two computers of one account, one driving the other, over the real server.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../dist/app');
const { loadConfig } = require('../dist/config');
const { createCloudLink } = require('../../src/main/services/CloudLink');
const { createPeerLink } = require('../../src/main/services/PeerLink');
const { createPeerHost } = require('../../src/main/services/PeerHost');
const { createAccountKey, createBox, linkSecret } = require('../../src/shared/cloud-crypto');

let server, base, account, key, stops;

beforeEach(async () => {
  stops = [];
  server = createServer({ ...loadConfig({ SIGNUPS: 'open' }), dataDir: ':memory:' }, { sendMail: null });
  base = `http://127.0.0.1:${await server.listen(0, '127.0.0.1')}`;
  account = await server.accounts.signUp('a@example.com', 'correct horse battery');
  key = createAccountKey();
});
afterEach(async () => { for (const stop of stops) stop(); await server.close(); });

const until = async (check, what = 'nothing came') => {
  for (let i = 0; i < 300; i++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(what);
};
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

/** ChatService, as far as the host reads it. */
function fakeChat() {
  let listener = () => {};
  return {
    sessions: new Map(), pendingPermissions: new Map(), answered: [],
    addEventListener(fn) { listener = fn; return () => { listener = () => {}; }; },
    resolvePermission(id, result) { this.pendingPermissions.delete(id); this.answered.push([id, result.behavior]); return true; },
    say: (channel, data) => listener(channel, data),
  };
}

function computer(name, { withKey = key } = {}) {
  const pc = { name, events: [], up: new Set(), allowed: true, commands: [], history: [], chat: fakeChat(), frames: [] };
  const { token, device: { id } } = server.accounts.addDevice(account.id, { name, kind: 'desktop' });
  pc.id = id; pc.token = token;
  pc.link = createCloudLink({
    onMessage() {}, onPhone() {}, onSync() {}, onHook() {}, onRefused() {},
    onPeer: (from, payload) => { pc.frames.push([from, payload]); pc.peers.receive(from, payload); },
    onState: ({ online, devices }) => pc.peers.present(online ? devices.filter(device => device.kind === 'desktop') : []),
  });
  pc.host = createPeerHost({
    chat: pc.chat,
    readHistory: async () => ({ messages: pc.history.map(message => ({ ...message })), total: pc.history.length, truncated: false }),
    readToolOutput: async () => ({ success: true, output: 'whole' }),
    projects: async () => [{ id: 'p1', name: 'Site' }],
    command: async command => { pc.commands.push(command); return command.type === 'start' ? { tabId: 'new' } : undefined; },
    emit: (...args) => pc.peers.emit(...args), guests: () => pc.peers.guests(), isAllowed: () => pc.allowed,
  });
  pc.peers = createPeerLink({
    transmit: (to, payload) => pc.link.sendPeer(to, payload),
    onRequest: (guest, op, args) => pc.host.request(guest, op, args),
    onEvent: (from, ev, data) => pc.events.push({ from, ev, data }),
    onUp: other => pc.up.add(other), onDown: other => pc.up.delete(other), onGone: guest => pc.host.gone(guest),
    requestMs: 8000, helloMs: 200,
  });
  pc.host.start();
  pc.connect = () => pc.link.start({ url: base, token, key: withKey });
  pc.connect();
  stops.push(() => { pc.link.stop(); pc.peers.present([]); });
  pc.ask = (other, op, args) => pc.peers.request(other.id, op, args);
  return pc;
}
const TAB = { tabId: 't1', name: 'Fix it', projectName: 'Site', column: 'resting', projectPath: 'C:\\secret\\site', cliSessionId: 'cli-1' };
async function pair() {
  const desk = computer('desk'), laptop = computer('laptop');
  await until(() => laptop.up.has(desk.id) && desk.up.has(laptop.id), 'they never met');
  desk.host.setTabs([TAB]);
  desk.chat.sessions.set('s1', { tabId: 't1', sdkSessionId: 'cli-1' });
  return { desk, laptop };
}
const refused = code => err => err.code === code;
const stream = event => ({ sessionId: 's1', message: { type: 'stream_event', event } });
const text = value => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } });
const chats = pc => pc.events.filter(event => event.ev === 'chat').map(event => event.data);

test('the list names the conversations, never where they are on the disk', async () => {
  const { desk, laptop } = await pair();
  const list = await laptop.ask(desk, 'list');
  assert.deepEqual(list, { projects: [{ id: 'p1', name: 'Site' }], tabs: [{ tabId: 't1', name: 'Fix it', projectName: 'Site', column: 'resting', asks: [] }] });
  assert.ok(!JSON.stringify(laptop.events).includes('secret'));
});

test('a computer that does not allow it answers nothing, and stops when it is taken back', async () => {
  const { desk, laptop } = await pair();
  await laptop.ask(desk, 'open', { tabId: 't1' });
  desk.allowed = false; desk.host.allowedChanged();
  desk.commands.length = 0;
  for (const op of ['list', 'open', 'history', 'send', 'start', 'answer', 'interrupt', 'choose']) await assert.rejects(laptop.ask(desk, op, { tabId: 't1', text: 'x', projectId: 'p1' }), refused('not-allowed'));
  desk.chat.say('chat-message', text('private'));
  desk.host.setTabs([TAB]);
  await settle();
  assert.deepEqual(laptop.events.at(-1), { from: desk.id, ev: 'allowed', data: { allowed: false } });
  assert.equal(chats(laptop).length, 0);
  assert.deepEqual(desk.commands, []);
});

test('only the listed operations, on what exists there', async () => {
  const { desk, laptop } = await pair();
  for (const op of ['constructor', '__proto__', 'eval']) await assert.rejects(laptop.ask(desk, op), refused('unknown'));
  await assert.rejects(laptop.ask(desk, 'open', { tabId: 'nope' }), refused('no-tab'));
  await assert.rejects(laptop.ask(desk, 'start', { projectId: 'nope', text: 'x' }), refused('no-project'));
  await assert.rejects(laptop.ask(desk, 'choose', { tabId: 't1', kind: 'account', value: 'x' }), refused('invalid'));
});

test('a message goes through the tab, and only a prompt of that tab can be answered', async () => {
  const { desk, laptop } = await pair();
  await laptop.ask(desk, 'send', { tabId: 't1', text: 'go on', uuid: '11111111-2222', mentions: [{ label: 'a.txt', content: 'A', path: 'C:\\x' }] });
  assert.deepEqual(desk.commands.at(-1), { type: 'send', tabId: 't1', uuid: '11111111-2222', text: 'go on', images: [], documents: [], mentions: [{ label: 'a.txt', content: 'A' }] });
  desk.chat.pendingPermissions.set('r1', { sessionId: 's1' }); desk.chat.pendingPermissions.set('r2', { sessionId: 'another' });
  assert.equal(await laptop.ask(desk, 'answer', { tabId: 't1', requestId: 'r2', result: { behavior: 'allow' } }), false);
  assert.equal(await laptop.ask(desk, 'answer', { tabId: 't1', requestId: 'r1', result: { behavior: 'allow' } }), true);
  assert.deepEqual(desk.chat.answered, [['r1', 'allow']]);
  await laptop.ask(desk, 'interrupt', { tabId: 't1' });
  assert.deepEqual(desk.commands.at(-1), { type: 'interrupt', tabId: 't1' });
});

test('opened in the middle of an answer: what is written once, then what follows', async () => {
  const { desk, laptop } = await pair();
  // A finished turn, in the transcript; then a prompt written and an answer that is not.
  desk.history = [{ role: 'user', uuid: 'u1', text: 'first' }, { role: 'assistant', uuid: 'a1', text: 'done' }, { role: 'user', uuid: 'u2', text: 'second' }];
  desk.chat.say('chat-user-message', { sessionId: 's1', text: 'first', uuid: 'u1' });
  desk.chat.say('chat-message', stream({ type: 'message_start' }));
  desk.chat.say('chat-message', { sessionId: 's1', message: { type: 'assistant', uuid: 'a1' } });
  desk.chat.say('chat-message', { sessionId: 's1', message: { type: 'result' } });
  desk.chat.say('chat-user-message', { sessionId: 's1', text: 'second', uuid: 'u2' });
  desk.chat.say('chat-message', stream({ type: 'message_start' }));
  desk.chat.say('chat-message', text('Hel'));
  desk.chat.say('chat-message', text('lo'));
  desk.chat.say('chat-permission-request', { sessionId: 's1', requestId: 'r1' });
  const opened = await laptop.ask(desk, 'open', { tabId: 't1' });
  assert.equal(opened.running, true);
  const drawn = [...opened.history.messages.map(message => message.uuid), ...opened.events.map(({ data }) => data.uuid).filter(Boolean)];
  assert.deepEqual(drawn, ['u1', 'a1', 'u2'], 'each message once, in order');
  const deltas = opened.events.filter(({ data }) => data.message?.event?.delta);
  assert.deepEqual(deltas.map(({ data }) => data.message.event.delta.text), ['Hello']);
  assert.equal(opened.events.at(-1).data.requestId, 'r1');
  desk.chat.say('chat-message', text(' you'));
  await until(() => chats(laptop).length, 'the rest never came');
  assert.equal(chats(laptop)[0].data.message.event.delta.text, ' you');
  await laptop.ask(desk, 'leave', { tabId: 't1' });
  desk.chat.say('chat-message', text('!'));
  await settle();
  assert.equal(chats(laptop).length, 1);
});

test('a prompt queued in the middle of a turn is not drawn after its answer', async () => {
  const { desk, laptop } = await pair();
  const queued = { sessionId: 's1', text: 'also this', uuid: 'q1' };
  desk.history = [{ role: 'user', uuid: 'u1' }, { role: 'assistant', uuid: 'a1' }];
  desk.chat.say('chat-user-message', { sessionId: 's1', text: 'first', uuid: 'u1' });
  desk.chat.say('chat-message', stream({ type: 'message_start' }));
  desk.chat.say('chat-message', { sessionId: 's1', message: { type: 'assistant', uuid: 'a1' } });
  desk.chat.say('chat-user-message', queued);
  // Still waiting: whoever opens the conversation sees it.
  assert.deepEqual((await laptop.ask(desk, 'open', { tabId: 't1' })).events.map(({ data }) => data), [queued]);
  // Taken into the turn: the transcript has the answer, and no line for it.
  desk.chat.say('chat-message', stream({ type: 'message_start' }));
  desk.chat.say('chat-message', { sessionId: 's1', message: { type: 'assistant', uuid: 'a2' } });
  desk.chat.say('chat-message', { sessionId: 's1', message: { type: 'result' } });
  desk.history.push({ role: 'assistant', uuid: 'a2' });
  const opened = await laptop.ask(desk, 'open', { tabId: 't1' });
  assert.deepEqual([opened.events, opened.history.messages.length, opened.running], [[], 3, false]);
});

test('what an automation says is nobody else\'s conversation', async () => {
  const { desk, laptop } = await pair();
  desk.chat.sessions.set('auto', {});
  await laptop.ask(desk, 'open', { tabId: 't1' });
  desk.chat.say('chat-message', { sessionId: 'auto', message: { type: 'assistant', uuid: 'x' } });
  await settle();
  assert.equal(chats(laptop).length, 0);
});

test('a frame kept and sent again does nothing', async () => {
  const { desk, laptop } = await pair();
  await laptop.ask(desk, 'send', { tabId: 't1', text: 'once' });
  const [from, frame] = desk.frames.at(-1);
  desk.peers.receive(from, frame);
  await settle();
  assert.equal(desk.commands.filter(({ type }) => type === 'send').length, 1);
  const count = laptop.events.length;
  desk.host.setTabs([TAB]);
  await until(() => laptop.events.length > count);
  laptop.peers.receive(...laptop.frames.at(-1));
  assert.equal(laptop.events.length, count + 1);
});

test('a phone, or another account\'s key, is not a computer', async () => {
  const { desk } = await pair();
  const { token, device: { id } } = server.accounts.addDevice(account.id, { name: 'phone', kind: 'phone' });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/relay`);
  await new Promise(resolve => ws.once('open', resolve));
  ws.send(JSON.stringify({ t: 'auth', token }));
  await settle();
  const before = desk.frames.length;
  // All a phone holds is the link key, whatever it writes in front.
  for (const box of [createBox(key, 'link'), createBox(linkSecret(key), 'peer'), createBox(createAccountKey(), 'peer')]) {
    ws.send(JSON.stringify({ t: 'msg', to: desk.id, data: `p:${box.seal({ r: 'g', hi: 'x' }, `${id}>${desk.id}`)}` }));
  }
  await settle();
  assert.equal(desk.frames.length, before);
  ws.close();
  const stranger = computer('stranger', { withKey: createAccountKey() });
  await settle();
  assert.equal(stranger.up.size, 0);
  await assert.rejects(stranger.ask(desk, 'list'), refused('offline'));
});

test('a cut connection is said, and mends', async () => {
  const { desk, laptop } = await pair();
  await laptop.ask(desk, 'open', { tabId: 't1' });
  desk.link.stop(); desk.peers.present([]);
  await until(() => !laptop.up.has(desk.id), 'nobody noticed');
  await assert.rejects(laptop.ask(desk, 'list'), refused('offline'));
  desk.connect();
  await until(() => laptop.up.has(desk.id), 'it never came back');
  assert.equal((await laptop.ask(desk, 'list')).tabs.length, 1);
  desk.chat.say('chat-message', text('unseen'));
  await settle();
  assert.equal(chats(laptop).length, 0, 'opened again only when asked');
});

test('an answer too heavy for the connection is refused, not fatal', async () => {
  const { desk, laptop } = await pair();
  desk.history = [{ role: 'user', uuid: 'u1', text: require('node:crypto').randomBytes(10 * 1024 * 1024).toString('base64') }];
  await assert.rejects(laptop.ask(desk, 'open', { tabId: 't1' }), refused('too-large'));
  assert.ok((await laptop.ask(desk, 'list')).tabs.length);
});
