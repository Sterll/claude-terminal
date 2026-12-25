import crypto from 'crypto';
import { promisify } from 'util';
import { Config } from './config';
import { Db, transaction } from './db';
import { HttpError } from './errors';

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, length: number, options: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const CONNECT_TTL = 15 * 60_000;
const PAIR_TTL = 10 * 60_000;
const RESET_TTL = 60 * 60_000;
const SEEN_EVERY = 60_000;
const MAX_DEVICES = 20;
// No vowels and no lookalikes: read off one screen, typed on another.
const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789';

export interface Account {
  id: string; email: string; password: string; key_id: string | null; hook_token: string;
  seq: number; created_at: number; stripe_customer: string | null; paid_until: number | null;
}
export interface Device {
  id: string; account_id: string; name: string; platform: string; kind: 'desktop' | 'phone';
  created_at: number; seen_at: number;
}
type Grant = 'pair' | 'pair-phone' | 'reset';
export interface DeviceInfo { name?: unknown; platform?: unknown; kind?: unknown }

export const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const secret = (prefix: string): string => prefix + crypto.randomBytes(32).toString('base64url');

function text(value: unknown, fallback: string, max = 80): string {
  const clean = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
  return clean || fallback;
}

export function normalizeEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'email', 'Enter a valid email address.');
  return email;
}

function checkPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 10) throw new HttpError(400, 'password', 'Use at least 10 characters for the password.');
  if (value.length > 256) throw new HttpError(400, 'password', 'That password is too long.');
  return value;
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64')}:${(await scrypt(password, salt, 32, SCRYPT)).toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':').map(part => Buffer.from(part, 'base64'));
  const actual = await scrypt(password, salt, 32, SCRYPT);
  return actual.length === hash.length && crypto.timingSafeEqual(actual, hash);
}

export class Accounts {
  // Compared against when the address is unknown, so both cases take as long.
  private decoy = hashPassword(crypto.randomBytes(16).toString('hex'));

  constructor(private db: Db, private config: Config, private now: () => number = Date.now) {}

  empty(): boolean { return !this.db.prepare('SELECT 1 FROM accounts LIMIT 1').get(); }
  signupsOpen(): boolean {
    if (this.config.signups === 'open') return true;
    if (this.config.signups === 'closed') return false;
    return this.empty();
  }

  async signUp(emailInput: unknown, passwordInput: unknown, { force = false } = {}): Promise<Account> {
    const email = normalizeEmail(emailInput);
    const hash = await hashPassword(checkPassword(passwordInput));
    // Checked again inside the transaction: hashing yields, and two sign-ups
    // racing for a "first account only" server must not both win.
    return transaction(this.db, () => {
      if (!force && !this.signupsOpen()) throw new HttpError(403, 'closed', 'This server does not accept new accounts.');
      if (this.byEmail(email)) throw new HttpError(409, 'exists', 'An account already uses this address. Sign in instead.');
      const id = crypto.randomUUID();
      this.db.prepare('INSERT INTO accounts (id, email, password, hook_token, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, email, hash, secret('h_'), this.now());
      return this.get(id)!;
    });
  }

  async signIn(emailInput: unknown, password: unknown): Promise<Account> {
    const account = this.byEmail(normalizeEmail(emailInput));
    const ok = await verifyPassword(typeof password === 'string' ? password.slice(0, 256) : '', account ? account.password : await this.decoy);
    if (!account || !ok) throw new HttpError(401, 'credentials', 'Wrong email or password.');
    return account;
  }

  get(id: string): Account | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as unknown as Account | undefined;
  }
  byEmail(email: string): Account | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE email = ?').get(email) as unknown as Account | undefined;
  }
  list(): Account[] { return this.db.prepare('SELECT * FROM accounts ORDER BY created_at').all() as unknown as Account[]; }
  delete(id: string): void { this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id); }

  async setPassword(id: string, password: unknown): Promise<void> {
    const hash = await hashPassword(checkPassword(password));
    this.db.prepare('UPDATE accounts SET password = ? WHERE id = ?').run(hash, id);
  }

  /** The first device names the encryption key; nobody can swap it afterwards. */
  setKeyId(id: string, keyId: unknown): void {
    if (typeof keyId !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(keyId)) throw new HttpError(400, 'key', 'Invalid key id.');
    this.db.prepare('UPDATE accounts SET key_id = ? WHERE id = ? AND key_id IS NULL').run(keyId, id);
    if (this.get(id)?.key_id !== keyId) throw new HttpError(409, 'key', 'This account already has an encryption key.');
  }

  // Devices

  addDevice(accountId: string, info: DeviceInfo): { token: string; device: Device } {
    if (this.devices(accountId).length >= MAX_DEVICES) throw new HttpError(409, 'devices', `An account can have ${MAX_DEVICES} devices. Remove one first.`);
    const token = secret('ctd_');
    const id = crypto.randomUUID();
    const kind = info.kind === 'phone' ? 'phone' : 'desktop';
    this.db.prepare('INSERT INTO devices (id, account_id, token_hash, name, platform, kind, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, accountId, sha256(token), text(info.name, kind === 'phone' ? 'Phone' : 'Computer'), text(info.platform, 'unknown', 20), kind, this.now(), this.now());
    return { token, device: this.device(accountId, id)! };
  }

  devices(accountId: string): Device[] {
    return this.db.prepare('SELECT id, account_id, name, platform, kind, created_at, seen_at FROM devices WHERE account_id = ? ORDER BY created_at').all(accountId) as unknown as Device[];
  }
  device(accountId: string, id: string): Device | undefined { return this.devices(accountId).find(device => device.id === id); }

  removeDevice(accountId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM devices WHERE account_id = ? AND id = ?').run(accountId, id).changes > 0;
  }

  authenticate(token: unknown): { account: Account; device: Device } | null {
    if (typeof token !== 'string' || !token.startsWith('ctd_') || token.length > 100) return null;
    const device = this.db.prepare('SELECT id, account_id, name, platform, kind, created_at, seen_at FROM devices WHERE token_hash = ?').get(sha256(token)) as unknown as Device | undefined;
    if (!device) return null;
    if (this.now() - device.seen_at > SEEN_EVERY) this.db.prepare('UPDATE devices SET seen_at = ? WHERE id = ?').run(this.now(), device.id);
    return { account: this.get(device.account_id)!, device };
  }

  // One-time codes. `connect`: an app waits while its user signs in here.
  // `pair`: a signed-in device lets another one in. `reset`: a password link.

  private prune(): void { this.db.prepare('DELETE FROM grants WHERE expires_at < ?').run(this.now()); }

  startConnect(info: DeviceInfo): { deviceCode: string; userCode: string; expiresIn: number } {
    this.prune();
    const deviceCode = secret('c_');
    const letters = Array.from({ length: 8 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
    const userCode = `${letters.slice(0, 4)}-${letters.slice(4)}`;
    this.db.prepare('INSERT INTO grants (code_hash, kind, user_code, name, platform, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sha256(deviceCode), 'connect', userCode, text(info.name, 'Computer'), text(info.platform, 'unknown', 20), this.now() + CONNECT_TTL);
    return { deviceCode, userCode, expiresIn: CONNECT_TTL / 1000 };
  }

  pendingConnect(userCode: unknown): { name: string; platform: string; user_code: string } | undefined {
    this.prune();
    const code = typeof userCode === 'string' ? userCode.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    if (code.length !== 8) return undefined;
    return this.db.prepare("SELECT name, platform, user_code FROM grants WHERE kind = 'connect' AND user_code = ? AND account_id IS NULL")
      .get(`${code.slice(0, 4)}-${code.slice(4)}`) as any;
  }

  approveConnect(userCode: string, accountId: string): boolean {
    this.prune();
    return this.db.prepare("UPDATE grants SET account_id = ? WHERE kind = 'connect' AND user_code = ? AND account_id IS NULL").run(accountId, userCode).changes > 0;
  }

  /** null while the user has not approved yet; throws once the code is gone. */
  finishConnect(deviceCode: unknown): { token: string; device: Device; account: Account } | null {
    this.prune();
    return transaction(this.db, () => {
      const hash = sha256(String(deviceCode));
      const grant = this.db.prepare("SELECT * FROM grants WHERE kind = 'connect' AND code_hash = ?").get(hash) as any;
      if (!grant) throw new HttpError(410, 'expired', 'This sign-in expired. Start again.');
      if (!grant.account_id) return null;
      this.db.prepare('DELETE FROM grants WHERE code_hash = ?').run(hash);
      const added = this.addDevice(grant.account_id, { name: grant.name, platform: grant.platform, kind: 'desktop' });
      return { ...added, account: this.get(grant.account_id)! };
    });
  }

  private issue(kind: Grant, accountId: string, ttl: number): string {
    this.prune();
    const code = secret(kind === 'reset' ? 'r_' : 'p_');
    this.db.prepare('INSERT INTO grants (code_hash, kind, account_id, expires_at) VALUES (?, ?, ?, ?)').run(sha256(code), kind, accountId, this.now() + ttl);
    return code;
  }
  private consume(kinds: Grant[], code: unknown): { accountId: string; kind: Grant } {
    this.prune();
    const row = this.db.prepare(`DELETE FROM grants WHERE kind IN (${kinds.map(() => '?').join()}) AND code_hash = ? RETURNING account_id, kind`).get(...kinds, sha256(String(code))) as any;
    if (!row) throw new HttpError(410, 'expired', 'This code was already used or has expired. Create a new one.');
    return { accountId: row.account_id, kind: row.kind };
  }

  /** One code for a computer, one for a phone: what a device may do is decided here, not by the device. */
  createPairing(accountId: string): { code: string; phoneCode: string; expiresIn: number } {
    return { code: this.issue('pair', accountId, PAIR_TTL), phoneCode: this.issue('pair-phone', accountId, PAIR_TTL), expiresIn: PAIR_TTL / 1000 };
  }
  claimPairing(code: unknown, info: DeviceInfo): { token: string; device: Device; account: Account } {
    return transaction(this.db, () => {
      const { accountId, kind } = this.consume(['pair', 'pair-phone'], code);
      return { ...this.addDevice(accountId, { ...info, kind: kind === 'pair' ? 'desktop' : 'phone' }), account: this.get(accountId)! };
    });
  }

  createReset(accountId: string): string { return this.issue('reset', accountId, RESET_TTL); }
  async resetPassword(code: unknown, password: unknown): Promise<Account> {
    checkPassword(password);
    const { accountId } = this.consume(['reset'], code);
    await this.setPassword(accountId, password);
    return this.get(accountId)!;
  }
}
