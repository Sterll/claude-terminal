/** @jest-environment node */
// Notifications to the user's phones: the encryption, and when one is sent.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createSigner, readSubscription, encrypt, sendPush } = require('../../src/main/utils/webPush');
const { createPhoneNotices } = require('../../src/main/services/PhoneNotices');

/** The browser's half of a subscription. */
function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/abc') {
  const pair = crypto.createECDH('prime256v1'), point = pair.generateKeys(), auth = crypto.randomBytes(16);
  const hkdf = (salt, ikm, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
  return {
    subscription: { endpoint, keys: { p256dh: point.toString('base64url'), auth: auth.toString('base64url') } },
    // RFC 8291, from the receiving side.
    open(body) {
      const salt = body.subarray(0, 16), length = body[20], sender = body.subarray(21, 21 + length), sealed = body.subarray(21 + length);
      const secret = hkdf(auth, pair.computeSecret(sender), Buffer.concat([Buffer.from('WebPush: info\0'), point, sender]), 32);
      const opening = crypto.createDecipheriv('aes-128-gcm', hkdf(salt, secret, 'Content-Encoding: aes128gcm\0', 16), hkdf(salt, secret, 'Content-Encoding: nonce\0', 12));
      opening.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([opening.update(sealed.subarray(0, -16)), opening.final()]);
      expect(plain.at(-1)).toBe(2);
      return plain.subarray(0, -1).toString('utf8');
    },
  };
}
const KEY = Buffer.alloc(32, 7);

describe('one push', () => {
  test('only the page that subscribed reads it', () => {
    const phone = browser(), body = encrypt(readSubscription(phone.subscription), 'héllo');
    expect(phone.open(body)).toBe('héllo');
    expect(() => browser().open(body)).toThrow();
  });
  test('signed with the account\'s key, the same on each of its computers', () => {
    const signer = createSigner(KEY);
    expect(createSigner(KEY).publicKey).toBe(signer.publicKey);
    expect(createSigner(Buffer.alloc(32, 8)).publicKey).not.toBe(signer.publicKey);
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(signer.authorization('https://fcm.googleapis.com', 1_800_000_000_000));
    const [head, claims, signature] = token.split('.'), point = Buffer.from(key, 'base64url');
    const publicKey = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    expect(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(claims, 'base64url'))).toMatchObject({ aud: 'https://fcm.googleapis.com', exp: 1_800_000_000 + 12 * 3600 });
  });
  test('an address that is not a browser\'s push service is refused', () => {
    const { keys } = browser().subscription, read = endpoint => readSubscription({ endpoint, keys });
    for (const good of ['https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) expect(read(good)).not.toBeNull();
    for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evil.com/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'file:///c:/x', '']) expect(read(bad)).toBeNull();
    expect(readSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'AA', auth: 'AA' } })).toBeNull();
    expect(readSubscription(null)).toBeNull();
  });
  test('sent, gone, or an error', async () => {
    const answer = status => (_url, _options, done) => { const req = new EventEmitter(); req.end = () => { const res = new EventEmitter(); res.statusCode = status; res.resume = () => {}; done(res); }; return req; };
    const send = status => sendPush(createSigner(KEY), readSubscription(browser().subscription), { title: 'x' }, { request: answer(status) });
    await expect(send(201)).resolves.toBe('sent'); await expect(send(410)).resolves.toBe('gone'); await expect(send(500)).rejects.toThrow('500');
    await expect(sendPush(createSigner(KEY), readSubscription(browser().subscription), { body: 'x'.repeat(4000) })).rejects.toThrow('too long');
  });
});

describe('when a phone hears about it', () => {
  let dir, file, away, sent, notices, answer;
  const tab = (column, reason = null, more = {}) => ({ tabId: 't1', name: 'Fix', column, reason, ...more });
  const make = () => createPhoneNotices({ file, isAway: () => away, computer: 'PC', settleMs: 100, checkMs: 1000, send: async (_signer, subscription, payload) => { sent.push({ to: subscription.endpoint, ...payload }); return answer; } });
  const texts = { permission: 'Claude asks', result: 'Claude is done' };
  beforeEach(() => {
    jest.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-notices-')); file = path.join(dir, 'phone-push.json');
    away = true; sent = []; answer = 'sent';
    notices = make(); notices.setKey(KEY); notices.subscribe('phone:a', { subscription: browser().subscription, texts });
    notices.update([tab('working')]);
  });
  afterEach(() => { notices.stop(); jest.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('a request, in the phone\'s own words, with what is asked', () => {
    notices.update([tab('you', 'permission', { asks: [{ input: { command: 'npm test\nmore' } }] })]);
    expect(sent).toEqual([]); jest.advanceTimersByTime(100);
    expect(sent).toEqual([{ to: expect.any(String), title: 'Fix', body: 'Claude asks\nnpm test', tabId: 't1', computer: 'PC' }]);
    notices.update([tab('you', 'permission')]); jest.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(1);
  });
  test('the end of a turn, unless it starts again at once', () => {
    notices.update([tab('you', 'result')]); jest.advanceTimersByTime(50); notices.update([tab('working')]); jest.advanceTimersByTime(5000);
    expect(sent).toEqual([]);
    notices.update([tab('you', 'result', { last: { role: 'assistant', text: 'All green' } })]); jest.advanceTimersByTime(100);
    expect(sent[0].body).toBe('Claude is done\nAll green');
  });
  test('nothing while the user is at the computer; a request still waiting when they leave goes out', () => {
    away = false;
    notices.update([tab('you', 'permission')]); jest.advanceTimersByTime(5000); expect(sent).toEqual([]);
    away = true; jest.advanceTimersByTime(1000); expect(sent).toHaveLength(1);
  });
  test('answered meanwhile, it does not', () => {
    away = false;
    notices.update([tab('you', 'permission')]); jest.advanceTimersByTime(2000); notices.update([tab('working')]); away = true; jest.advanceTimersByTime(5000);
    expect(sent).toEqual([]);
  });
  test('nothing for a phone showing the page, nor for what waited before the app started', () => {
    notices.visible('phone:a', true); notices.update([tab('you', 'permission')]); jest.advanceTimersByTime(100); expect(sent).toEqual([]);
    const later = make(); later.setKey(KEY); later.update([tab('you', 'permission')]); jest.advanceTimersByTime(5000); expect(sent).toEqual([]);
  });
  test('a phone removed from the account, or whose subscription ended, is forgotten on disk too', async () => {
    const kept = () => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
    notices.subscribe('phone:b', { subscription: browser().subscription, texts }); notices.keepOnly(['phone:b']); expect(kept()).toEqual(['phone:b']);
    answer = 'gone'; notices.update([tab('you', 'permission')]); jest.advanceTimersByTime(100); await Promise.resolve(); await Promise.resolve();
    expect(kept()).toEqual([]);
  });
  test('signed out, nothing leaves', () => {
    notices.update([tab('you', 'permission')]); notices.setKey(null); jest.advanceTimersByTime(5000);
    expect(sent).toEqual([]); expect(notices.publicKey).toBeNull();
  });
  test('a browser it would not send to is refused', () => {
    expect(() => notices.subscribe('phone:c', { subscription: { endpoint: 'https://evil.com/x', keys: {} } })).toThrow(expect.objectContaining({ code: 'invalid' }));
  });
});
