/** @jest-environment node */
const { createAccountKey, keyId, toRecoveryKey, fromRecoveryKey, createBox, createItemId } = require('../../src/shared/cloud-crypto');

const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');

test('the recovery key survives being copied by hand', () => {
  for (let i = 0; i < 50; i++) { const k = createAccountKey(); expect(fromRecoveryKey(toRecoveryKey(k))).toEqual(k); }
  const text = toRecoveryKey(key);
  expect(text).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
  expect(fromRecoveryKey(` ${text.toLowerCase().replace(/-/g, ' ')} `)).toEqual(key);
  expect(fromRecoveryKey(text.replace(/0/g, 'o').replace(/1/g, 'l'))).toEqual(key);
});

test('a typo in the recovery key is caught, not turned into another key', () => {
  const text = toRecoveryKey(key);
  const wrong = [...text].map((char, i) => (char === '-' ? null : text.slice(0, i) + (char === '7' ? '8' : '7') + text.slice(i + 1))).filter(Boolean);
  // One checksum byte: a typo in it can only be missed 1 time in 256.
  expect(wrong.filter(fromRecoveryKey).length).toBeLessThanOrEqual(1);
  for (const bad of ['', null, 'hello', text + 'A', text.slice(0, -1)]) expect(fromRecoveryKey(bad)).toBeNull();
});

test('a box opens only with its key, its use and its place', () => {
  const box = createBox(key, 'sync');
  const value = { text: 'é'.repeat(3000) };
  const sealed = box.seal(value, 'here');
  expect(sealed.length).toBeLessThan(500); // compressed first
  expect(box.open(sealed, 'here')).toEqual(value);
  expect(box.seal(value, 'here')).not.toBe(sealed);
  expect(() => box.open(sealed, 'elsewhere')).toThrow();
  expect(() => createBox(key, 'link').open(sealed, 'here')).toThrow();
  expect(() => createBox(createAccountKey(), 'sync').open(sealed, 'here')).toThrow();
  const raw = Buffer.from(sealed, 'base64'); raw[20] ^= 1;
  expect(() => box.open(raw.toString('base64'), 'here')).toThrow();
});

test('ids say nothing and agree between devices', () => {
  const id = createItemId(key);
  expect(id('skill/client-x')).toBe(createItemId(Buffer.from(key))('skill/client-x'));
  expect(id('skill/client-x')).not.toContain('client');
  expect(id('a')).not.toBe(createItemId(createAccountKey())('a'));
  expect(keyId(key)).not.toContain(key.toString('base64url'));
});
