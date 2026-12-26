'use strict';
/**
 * Web Push, sent by this computer straight to the push service of the phone's
 * browser. The account's server takes no part in it, and the push service
 * reads nothing: the body is encrypted for the one page that subscribed
 * (RFC 8291, aes128gcm), and the request is signed with a key of the account
 * (RFC 8292, VAPID).
 */
const crypto = require('crypto');
const https = require('https');

const TTL_S = 6 * 3600; // a question from this morning is no news tonight
const MAX_BODY = 3000; // a push service refuses more than 4096 bytes, encryption included
const TIMEOUT_MS = 15_000;
// The address comes from the phone's browser: only the services browsers use.
const SERVICES = [/^fcm\.googleapis\.com$/, /^[\w.-]+\.push\.apple\.com$/, /^[\w.-]+\.push\.services\.mozilla\.com$/, /^[\w.-]+\.notify\.windows\.com$/];

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const hkdf = (salt, ikm, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));

/** The same key on every computer of the account, so one subscription serves them all. */
function createSigner(accountKey) {
  const pair = crypto.createECDH('prime256v1');
  for (let i = 0; ; i++) {
    // Practically always the first: a scalar out of range is a one in 2^32 case.
    try { pair.setPrivateKey(hkdf(Buffer.alloc(0), accountKey, `claude-terminal/push/${i}`, 32)); break; } catch (err) { if (i > 8) throw err; }
  }
  const point = pair.getPublicKey();
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(pair.getPrivateKey()), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } });
  const publicKey = b64(point);
  return {
    publicKey,
    authorization(origin, now = Date.now()) {
      const part = value => b64(JSON.stringify(value));
      const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: 'https://github.com/Sterll/claude-terminal' })}`;
      return `vapid t=${head}.${b64(crypto.sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }))}, k=${publicKey}`;
    },
  };
}

/** @returns {{ endpoint: string, p256dh: string, auth: string }|null} null when it is not one we would send to */
function readSubscription(value) {
  try {
    const url = new URL(value.endpoint);
    if (url.protocol !== 'https:' || url.port || url.username || url.href.length > 1000 || !SERVICES.some(service => service.test(url.hostname))) return null;
    const { p256dh, auth } = value.keys;
    if (Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) return null;
    return { endpoint: url.href, p256dh, auth };
  } catch { return null; }
}

function encrypt({ p256dh, auth }, text) {
  const theirs = Buffer.from(p256dh, 'base64url');
  const mine = crypto.createECDH('prime256v1');
  const own = mine.generateKeys();
  const salt = crypto.randomBytes(16);
  const secret = hkdf(Buffer.from(auth, 'base64url'), mine.computeSecret(theirs), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, own]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(salt, secret, 'Content-Encoding: aes128gcm\0', 16), hkdf(salt, secret, 'Content-Encoding: nonce\0', 12));
  const size = Buffer.alloc(4); size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([own.length]), own, cipher.update(Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
}

/** @returns {Promise<'sent'|'gone'>} 'gone' when that subscription no longer exists. Rejects on anything else. */
function sendPush(signer, subscription, payload, { request = https.request } = {}) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > MAX_BODY) return Promise.reject(new Error('This notification is too long'));
  const url = new URL(subscription.endpoint), body = encrypt(subscription, text);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', timeout: TIMEOUT_MS,
      headers: { Authorization: signer.authorization(url.origin), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, TTL: TTL_S, Urgency: 'high' },
    }, res => {
      res.resume();
      if (res.statusCode === 404 || res.statusCode === 410) resolve('gone');
      else if (res.statusCode >= 200 && res.statusCode < 300) resolve('sent');
      else reject(new Error(`The push service answered ${res.statusCode}`));
    });
    req.on('timeout', () => req.destroy(new Error('The push service did not answer')));
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { createSigner, readSubscription, encrypt, sendPush };
