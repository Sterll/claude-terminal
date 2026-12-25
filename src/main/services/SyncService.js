'use strict';
/**
 * Keeps this computer and the account in step, one item at a time.
 *
 * A pass reads what changed here, takes what changed on the server, settles
 * the items both sides touched, then sends the rest. Nobody is ever asked to
 * choose: the most recent edit wins and the other version goes to the
 * account's history, where it can be brought back for 30 days.
 *
 * `known` is what makes that possible: for each item, the revision and the
 * hash both sides last agreed on. Different from it here means "edited here";
 * a higher revision there means "edited there"; gone from here means deleted
 * here, unless its source could not be read.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createBox, createItemId } = require('../../shared/cloud-crypto');
const { writeAtomic, MAX_VALUE } = require('../utils/syncSources');

const DEBOUNCE_MS = 3000;
const PASS_EVERY_MS = 5 * 60_000;
const RETRY_MAX_MS = 10 * 60_000;
const BATCH_ITEMS = 200;
const BATCH_BYTES = 8 * 1024 * 1024;
const TIME_EVERY_MS = 10 * 60_000;
/** Losing this many items of one kind at once looks like an accident, so it waits for a yes. */
const MASS_DELETE = 5;
const RESTORABLE = ['project', 'skill', 'agent', 'claude-md', 'knowledge', 'workspace', 'pack', 'prompt', 'mcp'];

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : stable(item))).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const hashOf = value => crypto.createHash('sha256').update(stable(value)).digest('base64url');
const GONE = 'gone';

/**
 * @param {object} deps
 * @param {string} deps.stateFile
 * @param {{ list: object[] }} deps.sources see syncSources.js
 * @param {(method: string, path: string, body?: object) => Promise<any>} deps.request the account's API
 * @param {(status: object) => void} [deps.onStatus]
 * @param {(types: string[]) => void} [deps.onApplied] kinds of items that just changed on disk
 */
function createSyncService({ stateFile, sources, request, onStatus = () => {}, onApplied = () => {}, now = Date.now, watch = true }) {
  const byType = new Map(sources.list.map(source => [source.type, source]));
  let account = null; // { id, box, itemId }
  let state = null;
  let cache = new Map(); // type -> Map of items, or null when the source has nothing to say
  let dirty = new Set();
  let problems = new Map(); // "type" or "type/id" -> message
  let held = new Map(); // type -> how many deletions wait for a yes
  let watchers = [];
  let timer = null, periodic = null, failures = 0, running = null, again = false;
  let lastSync = null, lastError = null, sentTimeAt = 0;

  // ── State ──

  async function loadState(accountId) {
    let raw = null;
    try { raw = JSON.parse(await fs.promises.readFile(stateFile, 'utf8')); }
    // Losing this file costs a comparison, never data: every item is looked at
    // again as if this computer had just joined.
    catch (err) { if (err.code !== 'ENOENT') console.warn('[Sync] Starting over, state unreadable:', err.message); }
    state = raw && raw.accountId === accountId && raw.known ? raw : { accountId, cursor: 0, known: {}, joined: false };
  }
  const saveState = () => writeAtomic(stateFile, JSON.stringify(state));

  function status() {
    return {
      running: !!account,
      busy: !!running,
      lastSync,
      error: lastError,
      problems: [...problems].map(([item, message]) => ({ item, message })),
      held: [...held].map(([type, count]) => ({ type, count })),
    };
  }
  const announce = () => onStatus(status());

  // ── This computer ──

  async function scan() {
    for (const source of sources.list) {
      if (!dirty.has(source.type) && cache.has(source.type)) continue;
      for (const key of [...problems.keys()]) if (key === source.type || key.startsWith(`${source.type}/`)) problems.delete(key);
      dirty.delete(source.type);
      try {
        const items = await source.read((id, err) => problems.set(`${source.type}/${id}`, err.message));
        if (items) for (const item of items.values()) item.hash = hashOf(item.value);
        cache.set(source.type, items);
      } catch (err) {
        // Unreadable is not empty. Leave this kind alone, both ways, until the next pass.
        problems.set(source.type, err.message);
        cache.delete(source.type);
        dirty.add(source.type);
      }
    }
  }
  const nameOf = (type, id) => `${type}/${id}`;
  function split(name) { const at = name.indexOf('/'); return [name.slice(0, at), name.slice(at + 1)]; }
  const local = name => { const [type, id] = split(name); return cache.get(type)?.get(id); };

  function deletedHere(name) {
    const [type, id] = split(name);
    const source = byType.get(type), items = cache.get(type);
    return !!source && !source.keepForever && !!items && !items.has(id) && !problems.has(name) && state.known[name].hash !== GONE;
  }

  // ── The account ──

  const seal = (name, value, at) => account.box.seal({ name, value, at }, account.itemId(name));
  function open(item) {
    const opened = account.box.open(item.blob, item.id);
    if (typeof opened?.name !== 'string' || account.itemId(opened.name) !== item.id) throw new Error('Unreadable item');
    return opened;
  }

  /**
   * Decide what one item from the server means here.
   * @returns the value to write on this computer, or undefined for none
   */
  function settle(item, archive) {
    let name, value = null, at = item.updatedAt;
    if (item.blob === null) {
      name = Object.keys(state.known).find(key => state.known[key].sid === item.id);
      // Deleted elsewhere, and never seen here: the revision is all there is to keep.
      if (!name) { state.gone = { ...state.gone, [item.id]: item.rev }; return undefined; }
    } else ({ name, value, at } = open(item));

    const known = state.known[name];
    if (known && item.rev <= known.rev) return undefined;
    const [type] = split(name);
    const agreed = { rev: item.rev, hash: value === null ? GONE : hashOf(value), sid: item.id };
    // From a newer version of the app. Keep the revision, touch nothing.
    if (!byType.has(type)) { state.known[name] = { ...agreed, foreign: true }; return undefined; }
    // This kind cannot be read right now, so nothing says what a write would destroy.
    if (!cache.has(type)) return { name, retry: true };

    const mine = local(name);
    const untouched = known ? (mine ? mine.hash === known.hash : !deletedHere(name)) : !mine;
    if (!untouched && mine && mine.hash === agreed.hash) { state.known[name] = agreed; return undefined; }
    if (!untouched) {
      // An edit beats a deletion, whichever side made it. Between two edits the
      // later one wins. A computer that just joined has no say: what it held
      // goes to the history.
      const keepMine = known && mine && (value === null || (mine.at || now()) > at);
      if (keepMine) { state.known[name] = agreed; return undefined; }
      if (mine && !byType.get(type).forget) archive.push({ id: item.id, baseRev: 0, blob: seal(name, mine.value, mine.at || now()), archiveOnly: true });
    }
    return { name, value, agreed };
  }

  /** Write to the disk what the server decided, one kind after the other. */
  async function apply(changes) {
    let complete = true;
    const applied = new Set();
    for (const source of sources.list) {
      const mine = changes.filter(change => split(change.name)[0] === source.type);
      if (mine.some(change => change.retry)) complete = false;
      const ready = mine.filter(change => !change.retry);
      if (!ready.length) continue;
      const run = async group => {
        await source.write(new Map(group.map(change => [split(change.name)[1], change.value])));
        for (const change of group) state.known[change.name] = change.agreed;
        applied.add(source.type);
      };
      try { await run(ready); }
      catch {
        // One bad item must not hold the others back: again, one by one.
        for (const change of ready) {
          try { await run([change]); }
          catch (err) {
            problems.set(change.name, err.message);
            // A link is the user's own arrangement. Accept that this one differs here.
            if (err.code === 'LINK') state.known[change.name] = { ...change.agreed, hash: local(change.name)?.hash || change.agreed.hash };
            else complete = false;
          }
        }
      }
      dirty.add(source.type);
    }
    if (applied.size) onApplied([...applied]);
    return complete;
  }

  async function pull() {
    const archive = [], changes = new Map();
    let cursor = state.cursor, more = true;
    while (more) {
      const page = await request('GET', `/v2/items?since=${cursor}`);
      for (const item of page.items) {
        try { const change = settle(item, archive); if (change) changes.set(change.name, change); }
        catch (err) { problems.set(`item/${item.id.slice(0, 8)}`, err.message); }
      }
      ({ cursor, more } = page);
    }
    // First to the history, then over the local copy.
    await send(archive);
    if (await apply([...changes.values()])) state.cursor = cursor;
    await saveState();
  }

  async function send(writes) {
    const results = [];
    let batch = [], size = 0;
    const flush = async () => { if (!batch.length) return; const sent = batch; batch = []; size = 0; results.push(...(await request('POST', '/v2/items', { items: sent })).results); };
    for (const write of writes) {
      const bytes = write.blob?.length || 0;
      if (batch.length && (batch.length >= BATCH_ITEMS || size + bytes > BATCH_BYTES)) await flush();
      batch.push(write); size += bytes;
    }
    await flush();
    return results;
  }

  async function push() {
    const writes = [], names = new Map(), hashes = new Map();
    const add = (name, value, hash, extra = {}) => {
      const sid = account.itemId(name);
      const known = state.known[name];
      const blob = value === null ? null : seal(name, value, local(name)?.at || now());
      if (blob && blob.length > MAX_VALUE) { problems.set(name, 'Too large to sync'); return; }
      names.set(sid, name); hashes.set(sid, hash);
      writes.push({ id: sid, baseRev: known?.rev ?? state.gone?.[sid] ?? 0, blob, ...extra });
    };
    held = new Map();
    for (const source of sources.list) {
      const items = cache.get(source.type);
      if (!items) continue;
      const extra = source.forget ? { forget: true } : {};
      if (source.type !== 'time' || now() - sentTimeAt >= TIME_EVERY_MS) {
        for (const [id, item] of items) { const name = nameOf(source.type, id); if (state.known[name]?.hash !== item.hash) add(name, item.value, item.hash, extra); }
        if (source.type === 'time') sentTimeAt = now();
      }
      const all = Object.keys(state.known).filter(name => split(name)[0] === source.type && state.known[name].hash !== GONE);
      const gone = all.filter(deletedHere);
      if (gone.length >= MASS_DELETE && gone.length * 2 >= all.length && state.confirmed !== source.type) { held.set(source.type, gone.length); continue; }
      for (const name of gone) add(name, null, GONE);
    }
    delete state.confirmed;

    let stale = false;
    for (const result of await send(writes)) {
      const name = names.get(result.id);
      if (result.ok) { state.known[name] = { rev: result.rev, hash: hashes.get(result.id), sid: result.id }; if (state.gone) delete state.gone[result.id]; }
      else stale = true; // someone wrote in between: the next pull settles it
    }
    await saveState();
    return stale;
  }

  async function pass() {
    // Two rounds are the normal worst case (an edit arrived while sending).
    // More would mean two computers answering each other, so it stops there.
    for (let round = 0; round < 3; round++) {
      await scan();
      await pull();
      await scan();
      if (!(await push())) break;
    }
    state.joined = true;
    lastSync = now();
  }

  /** Runs one pass at a time; a call during a pass asks for one more after it. */
  function sync() {
    if (!account) return Promise.resolve();
    clearTimeout(timer); timer = null;
    if (running) { again = true; return running; }
    const mine = account;
    running = (async () => {
      announce();
      try { await pass(); failures = 0; lastError = null; }
      catch (err) {
        if (account !== mine) return;
        failures++;
        lastError = { code: err.code || 'failed', message: err.message };
        if (err.code !== 'signed-out' && err.code !== 'plan') schedule(Math.min(DEBOUNCE_MS * 2 ** failures, RETRY_MAX_MS));
      }
    })().finally(() => {
      running = null;
      if (account !== mine) return;
      announce();
      if (again) { again = false; schedule(DEBOUNCE_MS); }
    });
    return running;
  }
  function schedule(delay = DEBOUNCE_MS) {
    if (!account) return;
    clearTimeout(timer);
    timer = setTimeout(sync, delay);
    timer.unref?.();
  }

  function touch(type) { dirty.add(type); if (running) again = true; else if (!failures) schedule(); }

  function startWatching() {
    for (const source of sources.list) for (const target of source.watch) {
      // The folder is watched rather than the file: every store here is
      // replaced by a rename, which takes a watcher on the file away with it.
      const folder = source.tree && !path.extname(target) ? target : path.dirname(target);
      const name = folder === target ? null : path.basename(target);
      try {
        const watcher = fs.watch(folder, { recursive: !name }, (_event, changed) => {
          if (String(changed || '').includes('.sync-')) return;
          if (!name || !changed || changed === name) touch(source.type);
        });
        watcher.on('error', () => watcher.close());
        watchers.push(watcher);
      } catch { /* not there yet: the periodic pass reads it */ }
    }
  }

  return {
    /** @param {{ id: string, key: Buffer }} options */
    async start({ id, key }) {
      await this.stop();
      await loadState(id);
      account = { id, box: createBox(key, 'sync'), itemId: createItemId(key) };
      cache = new Map(); dirty = new Set(byType.keys()); problems = new Map(); held = new Map(); failures = 0; lastError = null; sentTimeAt = 0;
      if (watch) {
        startWatching();
        periodic = setInterval(() => { for (const type of byType.keys()) dirty.add(type); sync(); }, PASS_EVERY_MS);
        periodic.unref?.();
      }
      return sync();
    },
    async stop() {
      account = null;
      clearTimeout(timer); clearInterval(periodic); timer = periodic = null; again = false;
      for (const watcher of watchers.splice(0)) watcher.close();
      await running?.catch(() => {});
    },
    /** Forget what was agreed with the account. Files on this computer stay. */
    async reset() { await this.stop(); state = null; lastSync = null; lastError = null; await fs.promises.rm(stateFile, { force: true }); },
    sync() { for (const type of byType.keys()) dirty.add(type); failures = 0; return sync(); },
    /** The server says something changed. */
    nudge() { failures = 0; schedule(300); },
    status,

    /** Answer a held deletion: delete everywhere, or bring the items back here. */
    async settleDeletion(type, everywhere) {
      if (!held.has(type)) return;
      if (everywhere) state.confirmed = type;
      else {
        // Forgetting them and reading from the start makes them arrive again.
        for (const name of Object.keys(state.known)) if (split(name)[0] === type && deletedHere(name)) delete state.known[name];
        state.cursor = 0;
      }
      await saveState();
      return sync();
    },

    /** Versions the account still holds, newest first, readable. */
    async history() {
      if (!account) return [];
      const { versions } = await request('GET', '/v2/history');
      const out = [];
      for (const version of versions) {
        try {
          const { name } = account.box.open(version.blob, version.id);
          const [type, id] = split(name);
          if (!RESTORABLE.includes(type) || !byType.has(type)) continue;
          const { value } = account.box.open(version.blob, version.id);
          out.push({ n: version.n, type, id, label: value?.name || value?.title || value?.meta?.title || value?.row?.name || (type === 'claude-md' ? 'CLAUDE.md' : id.replace(/^.*\//, '').replace(/\.md$/, '')), replacedAt: version.replacedAt, deviceId: version.deviceId, deleted: state.known[name]?.hash === GONE });
        } catch { /* sealed with a key this device no longer has */ }
      }
      return out;
    },
    async restore(n) {
      const version = (await request('GET', '/v2/history')).versions.find(entry => entry.n === n);
      if (!version) throw new Error('This version is no longer kept');
      const { name, value } = account.box.open(version.blob, version.id);
      const [type, id] = split(name);
      if (!RESTORABLE.includes(type) || !byType.has(type)) throw new Error('This cannot be restored');
      await running?.catch(() => {});
      await byType.get(type).write(new Map([[id, value]]));
      onApplied([type]);
      return this.sync();
    },
  };
}

module.exports = { createSyncService };
