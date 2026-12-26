'use strict';
/**
 * What seals everything that leaves this machine for the account's server.
 *
 * One 128-bit account key, made on the first device and never sent anywhere:
 * the server stores and forwards what `seal` returns and can read none of it.
 * Each use gets its own key derived from it, and every box names what it is
 * for (`context`), so a box moved to another place no longer opens.
 *
 * The phone page opens the same boxes with WebCrypto (`remote-ui/js/link.js`):
 * base64(iv[12] | ciphertext | tag[16]), the first plaintext byte saying
 * whether the rest is gzip.
 */
const crypto = require('crypto');
const zlib = require('zlib');

const GZIP_FROM = 1024;
const MAX_OPENED = 64 * 1024 * 1024;
// Crockford's base32: no I, L, O or U to misread on the way to paper and back.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const derive = (key, use, length = 32) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), `claude-terminal/${use}`, length));

function createAccountKey() { return crypto.randomBytes(16); }

/** Names the key without giving it away: how a second device checks it typed the right one. */
function keyId(key) { return derive(key, 'key-id', 24).toString('base64url'); }

function checksum(key) { return crypto.createHash('sha256').update('claude-terminal/recovery').update(key).digest()[0]; }

/** The key as something a person can copy: 28 characters, the last few catching a typo. */
function toRecoveryKey(key) {
  let bits = '';
  for (const byte of [...key, checksum(key)]) bits += byte.toString(2).padStart(8, '0');
  bits = bits.padEnd(140, '0');
  let out = '';
  for (let i = 0; i < 140; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  return out.match(/.{4}/g).join('-');
}

/** @returns {Buffer|null} null when it is not a recovery key, or has a typo */
function fromRecoveryKey(text) {
  const clean = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (clean.length !== 28) return null;
  let bits = '';
  for (const char of clean) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return null;
    bits += value.toString(2).padStart(5, '0');
  }
  const bytes = Buffer.from(bits.slice(0, 136).match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const key = bytes.subarray(0, 16);
  return bytes[16] === checksum(key) && !bits.slice(136).includes('1') ? Buffer.from(key) : null;
}

/**
 * The part of the account key a phone gets. It opens what the phone and a
 * computer say to each other, and nothing of what is synced.
 */
function linkSecret(key) { return derive(key, 'link'); }

/** @param {'sync'|'link'|'peer'} use `peer` is between computers: a phone cannot derive it */
function createBox(key, use) {
  const secret = derive(key, use);
  return {
    seal(value, context) {
      const json = Buffer.from(JSON.stringify(value), 'utf8');
      const packed = json.length >= GZIP_FROM;
      const plain = Buffer.concat([Buffer.from([packed ? 1 : 0]), packed ? zlib.gzipSync(json, { level: 6 }) : json]);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
      cipher.setAAD(Buffer.from(context, 'utf8'));
      return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    /** Throws when the box was altered, moved, or sealed with another key. */
    open(sealed, context) {
      const raw = Buffer.from(String(sealed), 'base64');
      if (raw.length < 29) throw new Error('Unreadable data');
      const decipher = crypto.createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
      const body = plain.subarray(1);
      return JSON.parse((plain[0] === 1 ? zlib.gunzipSync(body, { maxOutputLength: MAX_OPENED }) : body).toString('utf8'));
    },
  };
}

/** The server sees this instead of "skill/my-secret-client". Same input, same id, on every device. */
function createItemId(key) {
  const secret = derive(key, 'item-id');
  return name => crypto.createHmac('sha256', secret).update(name, 'utf8').digest('base64url');
}

module.exports = { createAccountKey, keyId, linkSecret, toRecoveryKey, fromRecoveryKey, createBox, createItemId };
