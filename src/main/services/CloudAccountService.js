'use strict';
/**
 * The Claude Terminal account of this computer: signing in, the encryption key,
 * the other devices, and starting sync and the live link once both are there.
 *
 * Not to be confused with `AccountManager`, which holds the user's Claude
 * accounts. Nothing of those is ever sent here.
 *
 * `cloud-account.json` says which server and which account. The device token
 * and the encryption key are in the system's password store, never in a file,
 * and never handed to the renderer, except the recovery key on request.
 */
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { createAccountKey, keyId, linkSecret, toRecoveryKey, fromRecoveryKey } = require('../../shared/cloud-crypto');
const { writeAtomic } = require('../utils/syncSources');

const REQUEST_MS = 20_000;
const UPLOAD_MS = 120_000;
const POLL_MS = 2000;
const PROTOCOL = 2;

function accountError(code, message) { return Object.assign(new Error(message), { code }); }

/** An address is only safe to hand a token to over https, or on this machine or network. */
function normalizeServer(input) {
  let text = String(input || '').trim();
  if (!text) throw accountError('address', 'Enter the address of your server');
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { throw accountError('address', 'This is not a valid address'); }
  // The ranges only count for a real IP: 10.evil.com is a name anyone can buy.
  const nearby = net.isIPv4(url.hostname)
    ? /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(url.hostname)
    : /^(localhost|\[::1\]|.+\.local|.+\.ts\.net)$/.test(url.hostname);
  if (url.protocol !== 'https:' && !nearby) throw accountError('insecure', 'This server must use https');
  return url.origin;
}

/**
 * @param {object} deps
 * @param {string} deps.file cloud-account.json
 * @param {{ get: Function, set: Function, delete: Function }} deps.secrets
 * @param {string|null} deps.hostedServer the paid server, null while there is none
 * @param {{ name: string, platform: string }} deps.device
 * @param {(url: string) => Promise<void>} deps.openBrowser
 * @param {object} deps.sync see SyncService.js
 * @param {object} deps.link see CloudLink.js
 * @param {(state: object) => void} deps.onChange
 */
function createCloudAccount({ file, secrets, hostedServer, device, openBrowser, sync, link, onChange, fetch = globalThis.fetch, pollMs = POLL_MS }) {
  let stored = null; // { server, account: { id, email, keyId }, deviceId, machine, paused, drivable }
  let phase = 'signed-out'; // signed-out | waiting | locked | needs-key | ready
  let token = null, key = null;
  let notice = null; // why the user finds themselves signed out, or limited
  let details = null; // last GET /v2/account
  let attempt = null; // the browser sign-in under way
  let loaded = null;
  let session = new AbortController(); // ends every request of a sign-in with it
  let leaving = null; // the sign-out under way

  // ── Store ──

  async function load() {
    let raw;
    try { raw = await fs.promises.readFile(file, 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') { stored = {}; return; } throw err; }
    try { stored = JSON.parse(raw); } catch { throw accountError('unreadable', 'cloud-account.json is not readable'); }
  }
  const ready = () => (loaded = loaded || load().catch(err => { loaded = null; throw err; }));
  const save = () => writeAtomic(file, JSON.stringify(stored, null, 2));

  function state() {
    return {
      phase, notice, hostedServer,
      server: stored?.server || null,
      ownServer: !!stored?.server && stored.server !== hostedServer,
      lastServer: stored?.lastServer || null,
      email: stored?.account?.email || null,
      deviceId: stored?.deviceId || null,
      paused: !!stored?.paused,
      drivable: !!stored?.drivable,
      sync: sync.status(),
      link: link.state(),
      details,
    };
  }
  const changed = () => onChange(state());

  // ── Server ──

  async function call(server, method, path, body, auth, ending) {
    let response;
    try {
      response = await fetch(server + path, {
        method, redirect: 'error',
        headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([AbortSignal.timeout(path === '/v2/items' ? UPLOAD_MS : REQUEST_MS), ...(ending ? [ending] : [])]),
      });
    } catch { throw accountError('offline', 'The server cannot be reached'); }
    const json = await response.json().catch(() => null);
    if (response.ok && json) return { status: response.status, json };
    throw accountError(json?.code || 'server', json?.error || `The server answered ${response.status}`);
  }
  /** Every call made as this device. A refused token ends the sign-in here too. */
  async function request(method, path, body) {
    if (!token) throw accountError('signed-out', 'Not signed in');
    const used = token;
    try { return (await call(stored.server, method, path, body, used, session.signal)).json; }
    catch (err) {
      // Not awaited: signing out waits for sync to stop, and sync may be what is asking.
      if (err.code === 'signed-out' && token === used) forget('removed').catch(error => console.warn('[Cloud] Sign-out:', error.message));
      if (err.code === 'plan' && notice !== 'plan') { notice = 'plan'; changed(); }
      throw err;
    }
  }
  async function checkServer(server) {
    const { json } = await call(server, 'GET', '/health').catch(err => { throw err.code === 'offline' ? err : accountError('not-a-server', 'There is no Claude Terminal server at this address'); });
    if (json.protocol === undefined && json.relay !== undefined) throw accountError('outdated', 'This server runs the old version');
    if (json.app !== 'claude-terminal') throw accountError('not-a-server', 'There is no Claude Terminal server at this address');
    if (json.protocol !== PROTOCOL) throw accountError(json.protocol > PROTOCOL ? 'app-outdated' : 'outdated', 'This server and this app are too far apart');
  }

  // ── Phases ──

  function startSync() { Promise.resolve(sync.start({ id: stored.account.id, key })).catch(err => console.error('[Cloud] Sync could not start:', err.message)); }

  async function run() {
    phase = 'ready'; notice = null;
    changed();
    link.start({ url: stored.server, token, key });
    if (!stored.paused) startSync();
    refresh().catch(() => {});
  }

  /** The server gave this device a token. What is missing now is the key. */
  async function admit(server, granted, givenKey = null) {
    try { return await enter(server, granted, givenKey); }
    catch (err) {
      // Nobody is behind this device: do not leave it in the list.
      if (!stored.account) {
        await call(server, 'DELETE', `/v2/devices/${granted.deviceId}`, undefined, granted.token).catch(() => {});
        await Promise.all(['token', 'key'].map(dropSecret));
      }
      throw err;
    }
  }
  async function enter(server, granted, givenKey) {
    const { id, email, keyId: known } = granted.account;
    let next = givenKey;
    let created = false;
    if (givenKey && known !== keyId(givenKey)) throw accountError('wrong-key', 'This link does not match the account');
    // The server names the key for good, so it is stored here before it is
    // named there. A first try whose answer got lost is found again this way.
    const draft = !givenKey && await keepSecret(() => secrets.get('key-draft'));
    const [draftOf, draftKey] = String(draft || '').split(' ');
    const drafted = draftOf === id && draftKey ? Buffer.from(draftKey, 'base64') : null;
    if (!known) {
      next = drafted || createAccountKey(); created = true;
      if (!drafted) await keepSecret(() => secrets.set('key-draft', `${id} ${next.toString('base64')}`));
      await call(server, 'PUT', '/v2/account/key', { keyId: keyId(next) }, granted.token);
    } else if (drafted && keyId(drafted) === known) { next = drafted; created = true; }
    // Secrets first: an account on file whose token was never stored would look
    // signed in and answer nothing.
    await keepSecret(() => secrets.set('token', granted.token));
    if (next) await keepSecret(() => secrets.set('key', next.toString('base64'))); else await dropSecret('key');
    stored = { machine: stored.machine || crypto.randomUUID(), server, account: { id, email, keyId: next ? keyId(next) : known }, deviceId: granted.deviceId };
    try { await save(); } catch (err) { stored = { machine: stored.machine, lastServer: server }; throw err; }
    if (draft || created) await dropSecret('key-draft');
    token = granted.token; key = next; session = new AbortController();
    if (!key) { phase = 'needs-key'; changed(); return { needsKey: true }; }
    await run();
    return { recoveryKey: created ? toRecoveryKey(key) : null };
  }

  const dropSecret = name => Promise.resolve().then(() => secrets.delete(name)).catch(() => {});
  async function keepSecret(run) {
    try { return await run(); }
    catch (err) { throw Object.assign(accountError('keychain', 'The password store of this computer did not answer'), { cause: err }); }
  }

  /** The access goes first and at once. Waiting for sync to stop comes last. */
  function forget(reason = null) {
    link.stop(); session.abort();
    token = null; key = null; details = null; phase = 'signed-out'; notice = reason;
    stored = { machine: stored.machine, lastServer: stored.server || stored.lastServer };
    leaving = (async () => {
      const stopped = Promise.resolve(sync.reset()).catch(err => console.warn('[Cloud] Sync could not be reset:', err.message));
      await Promise.all(['token', 'key'].map(dropSecret));
      await save();
      changed();
      await stopped;
    })();
    return leaving;
  }

  async function refresh() {
    details = await request('GET', '/v2/account');
    if (details.plan?.active && notice === 'plan') { notice = null; if (!link.state().online) await run(); }
    if (details.plan && !details.plan.active) notice = 'plan';
    changed();
    return details;
  }
  const signedIn = () => { if (phase !== 'ready') throw accountError('signed-out', 'Not signed in'); };

  return {
    state, request,
    /** An id for this installation, kept across sign-outs so its hours are never counted twice. */
    machine: () => stored?.machine || 'unknown',
    /** The address version 1 synced with, offered again on the sign-in form. */
    async legacyServer(server) {
      await ready();
      if (stored.server || stored.lastServer) return;
      stored.lastServer = server; notice = 'upgraded';
      await save(); changed();
    },

    /** At launch: pick up where the last session left off, asking nothing. */
    async resume() {
      await ready();
      if (!stored.account || token) return;
      try { [token, key] = [await secrets.get('token'), await secrets.get('key')]; }
      // A locked keychain is not a sign-out: keep the account, and let the user try again.
      catch { phase = 'locked'; notice = 'keychain'; changed(); return; }
      if (!token) { await forget('removed'); return; }
      key = key ? Buffer.from(key, 'base64') : null;
      notice = null;
      if (!key) { phase = 'needs-key'; changed(); return; }
      await run();
    },

    /** Opens the browser and waits until the user is done there. */
    async signIn(address) {
      await ready(); await leaving?.catch(() => {});
      if (phase === 'locked') {
        await this.resume();
        if (phase === 'locked') throw accountError('keychain', 'The password store of this computer did not answer');
        return { resumed: true };
      }
      if (stored.account) throw accountError('signed-in', 'Already signed in');
      const server = normalizeServer(address || hostedServer);
      attempt?.cancel();
      let cancelled = false, wake = () => {};
      const mine = attempt = { cancel() { cancelled = true; wake(); } };
      try {
        await checkServer(server);
        const started = (await call(server, 'POST', '/v2/connect', device)).json;
        if (new URL(started.url).protocol !== 'https:') normalizeServer(started.url);
        phase = 'waiting'; notice = null; changed();
        // The page comes from the address the user typed, whatever the server
        // believes its own address to be.
        await openBrowser(`${server}/connect?code=${encodeURIComponent(started.userCode)}`);
        const deadline = Date.now() + started.expiresIn * 1000;
        while (!cancelled) {
          if (Date.now() > deadline) throw accountError('expired', 'The sign-in page expired');
          await new Promise(resolve => { wake = resolve; setTimeout(resolve, pollMs); });
          if (cancelled) break;
          let answer;
          try { answer = await call(server, 'POST', '/v2/connect/finish', { deviceCode: started.deviceCode }); }
          catch (err) { if (err.code === 'offline' || err.code === 'slow-down') continue; throw err; }
          if (answer.json.token) return await admit(server, answer.json);
        }
        return { cancelled: true };
      } finally {
        if (attempt === mine) { attempt = null; if (phase === 'waiting') { phase = 'signed-out'; changed(); } }
      }
    },
    cancelSignIn() { attempt?.cancel(); },

    /** Second computer: the link shown by the first one signs in and brings the key. */
    async signInWithLink(text) {
      await ready(); await leaving?.catch(() => {});
      if (stored.account) throw accountError('signed-in', 'Already signed in');
      const match = /^(https?:\/\/[^#]+?)\/*#pair=([\w-]+)\.([\w-]+)$/.exec(String(text || '').trim());
      const given = match && Buffer.from(match[3], 'base64url');
      if (!match || given.length !== 16) throw accountError('link', 'This is not a device link');
      const server = normalizeServer(match[1]);
      await checkServer(server);
      return admit(server, (await call(server, 'POST', '/v2/pair/claim', { ...device, code: match[2] })).json, given);
    },

    async enterRecoveryKey(text) {
      if (phase !== 'needs-key') return;
      const given = fromRecoveryKey(text);
      if (!given || keyId(given) !== stored.account.keyId) throw accountError('wrong-key', 'This is not the recovery key of this account');
      await secrets.set('key', given.toString('base64'));
      key = given;
      await run();
    },
    recoveryKey() { signedIn(); return toRecoveryKey(key); },

    /**
     * The key sits after the #, which a browser never sends to the server. A
     * computer gets the account's; a phone, only the one of the live link.
     */
    async createDeviceLink() {
      signedIn();
      const { code, phoneCode, expiresIn } = await request('POST', '/v2/pair', {});
      return { url: `${stored.server}/#pair=${code}.${key.toString('base64url')}`, phoneUrl: `${stored.server}/#phone=${phoneCode}.${linkSecret(key).toString('base64url')}`, expiresIn };
    },

    async signOut() {
      await ready();
      // Best effort: signing out offline must work, the device can be removed elsewhere.
      if (token) await call(stored.server, 'DELETE', `/v2/devices/${stored.deviceId}`, undefined, token).catch(() => {});
      await forget();
    },
    async removeDevice(id) { signedIn(); await request('DELETE', `/v2/devices/${encodeURIComponent(id)}`); return refresh(); },
    /** Also without the key: it is the way out for someone who lost it. */
    async deleteAccount(password) { await request('POST', '/v2/account/delete', { password }); await forget('deleted'); },
    async manageBilling() { signedIn(); const { url } = await request('POST', '/v2/billing', {}); if (!/^https:\/\//.test(url)) throw accountError('server', 'Invalid payment address'); await openBrowser(url); },
    async setPaused(paused) { signedIn(); stored.paused = !!paused; await save(); if (paused) await sync.stop(); else startSync(); changed(); },
    /** Whether the user's other computers may drive this one. Decided here only, and forgotten with the account. */
    async setDrivable(allowed) { signedIn(); stored.drivable = allowed === true; await save(); changed(); },
    refresh,

    /** From the link: the server refused this device. */
    refused(reason) { if (reason === 'signed-out') return token ? forget('removed') : Promise.resolve(); notice = 'plan'; changed(); return refresh().catch(() => {}); },
    changed,
  };
}

module.exports = { createCloudAccount, normalizeServer };
