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
 * here, unless its source says otherwise (`kept`).
 *
 * The server is not trusted with any of it. Name, content and revision are
 * sealed together, and a deletion is a sealed item like any other, so it can
 * neither delete, nor send an old version again as if it were new.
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
/** Losing this many items of one kind at once, or all of them, looks like an accident, so it waits for a yes. */
const MASS_DELETE = 5;
const RESTORABLE = ['project', 'skill', 'agent', 'claude-md', 'knowledge', 'workspace', 'pack', 'prompt', 'mcp', 'setting'];

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : stable(item))).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const GONE = 'gone';
const STOPPED = Symbol('stopped');

/**
 * @param {object} deps
 * @param {string} deps.stateFile
 * @param {{ list: object[], forgetWaiting?: () => Promise<void> }} deps.sources see syncSources.js
 * @param {(method: string, path: string, body?: object) => Promise<any>} deps.request the account's API
 * @param {(status: object) => void} [deps.onStatus]
 * @param {(types: string[]) => void} [deps.onApplied] kinds of items that just changed on disk
 */
function createSyncService({ stateFile, sources, request, onStatus = () => {}, onApplied = () => {}, now = Date.now, watch = true }) {
  const byType = new Map(sources.list.map(source => [source.type, source]));
  let account = null; // { id, box, itemId }
  let state = null;
  let cache = new Map(); // type -> { items: Map or null when there is nothing to say, kept: Map }
  let dirty = new Set();
  // "type" or "type/id" -> message, by the step that found it, so one step
  // starting over does not wipe what another has to say.
  let problems = { scan: new Map(), pull: new Map(), push: new Map() };
  let held = new Map(); // type -> how many deletions wait for a yes
  let watchers = [];
  let timer = null, periodic = null, failures = 0, running = null, again = false;
  let lastSync = null, lastError = null, sentTimeAt = 0, turn = 0;

  // ── State ──
  //
  //   cursor   how far the server's list was read
  //   known    name -> { rev, hash, sid }
  //   inbox    items received that could not be written yet, still sealed
  //   tried    sid -> { archived, partial }: a write that was started and not
  //            finished. What is on disk since may be half of each version, and
  //            must never pass for an edit of the user's.
  //   recheck  the server went back in time: compare everything again

  async function loadState(accountId) {
    let raw = null;
    try { raw = JSON.parse(await fs.promises.readFile(stateFile, 'utf8')); }
    // Losing this file costs a comparison, never data: every item is looked at
    // again as if this computer had just joined.
    catch (err) { if (err.code !== 'ENOENT') console.warn('[Sync] Starting over, state unreadable:', err.message); }
    const kept = raw && raw.accountId === accountId && raw.known;
    state = { cursor: 0, known: {}, inbox: {}, tried: {}, ...(kept ? raw : {}), accountId };
    // Projects waiting for a folder come from the account. Without a state they
    // are leftovers, maybe of another account: the ones that exist come back.
    if (!kept) await sources.forgetWaiting?.();
    // A kind of item an older version of the app could only step over.
    for (const [name, entry] of Object.entries(state.known)) if (entry.foreign && byType.has(split(name)[0])) { delete state.known[name]; state.cursor = 0; }
  }
  const saveState = () => writeAtomic(stateFile, JSON.stringify(state));

  function status() {
    return {
      running: !!account,
      busy: !!running,
      lastSync,
      error: lastError,
      problems: [...new Map([...problems.scan, ...problems.push, ...problems.pull])].map(([item, message]) => ({ item, message })),
      held: [...held].map(([type, count]) => ({ type, count })),
    };
  }
  const announce = () => onStatus(status());

  // ── This computer ──

  async function scan() {
    for (const source of sources.list) {
      if (!dirty.has(source.type) && cache.has(source.type)) continue;
      const { type } = source;
      for (const key of [...problems.scan.keys()]) if (key === type || key.startsWith(`${type}/`)) problems.scan.delete(key);
      dirty.delete(type);
      const kept = new Map();
      try {
        const items = await source.read({
          unreadable(id, message) { kept.set(id, { message }); problems.scan.set(`${type}/${id}`, message); },
          blocked(id, message) { kept.set(id, { message }); },
          stays(id) { kept.set(id, { stays: true }); },
        });
        if (items) for (const item of items.values()) item.hash = hashOf(type, item.value);
        cache.set(type, { items, kept });
      } catch (err) {
        // Unreadable is not empty. Leave this kind alone, both ways, until the next pass.
        problems.scan.set(type, err.message);
        cache.delete(type);
        dirty.add(type);
      }
    }
  }
  /** `fingerprint` leaves out what may differ from one computer to the next without being an edit. */
  const hashOf = (type, value) => crypto.createHash('sha256').update(stable(byType.get(type)?.fingerprint?.(value) ?? value)).digest('base64url');
  const nameOf = (type, id) => `${type}/${id}`;
  function split(name) { const at = name.indexOf('/'); return [name.slice(0, at), name.slice(at + 1)]; }
  const local = name => { const [type, id] = split(name); return cache.get(type)?.items?.get(id); };

  function deletedHere(name) {
    const [type, id] = split(name);
    const source = byType.get(type), found = cache.get(type);
    return !!source && !source.keepForever && !!found?.items && !found.items.has(id) && !found.kept.has(id) && state.known[name].hash !== GONE;
  }

  // ── The account ──

  const seal = (name, value, at, rev) => account.box.seal({ name, value, at, rev }, account.itemId(name));
  function open(item) {
    const opened = account.box.open(item.blob, item.id);
    if (typeof opened?.name !== 'string' || account.itemId(opened.name) !== item.id || opened.rev !== item.rev || opened.value === undefined) throw new Error('This item is not what a device of the account sent');
    return opened;
  }

  /**
   * Decide what one item from the server means here.
   * @returns the change to write on this computer, `{ wait: true }` to look at
   *   it again later, or undefined when there is nothing to do
   */
  function settle(item) {
    const { name, value, at } = open(item);
    const [type, id] = split(name);
    const source = byType.get(type), known = state.known[name], tried = state.tried[item.id];
    const agreed = { rev: item.rev, hash: value === null ? GONE : hashOf(type, value), sid: item.id };
    const accept = () => { state.known[name] = agreed; delete state.tried[item.id]; };
    if (known && item.rev <= known.rev) {
      if (!state.recheck) return undefined;
      // The server lost what came after. Agree on what it has, and what this
      // computer holds is sent again as an edit.
      if (item.rev < known.rev || agreed.hash === known.hash) { accept(); return undefined; }
    }
    // From a newer version of the app. Keep the revision, touch nothing.
    if (!source) { state.known[name] = { ...agreed, foreign: true }; return undefined; }
    // This kind cannot be read right now, so nothing says what a write would destroy.
    const found = cache.get(type);
    if (!found) return { wait: true };
    const kept = found.kept.get(id);
    // Something of this machine's own has that name. It stays.
    if (kept?.stays) { accept(); return undefined; }
    if (kept) { problems.pull.set(name, kept.message); return { wait: true }; }

    const mine = local(name), hash = mine ? mine.hash : GONE;
    if (hash === agreed.hash) { accept(); return undefined; }
    const ours = tried?.partial !== undefined && tried.partial === hash; // our own unfinished write
    const untouched = ours || (known ? (mine ? hash === known.hash : !deletedHere(name)) : !mine);
    let archive = null;
    if (!untouched) {
      // An edit beats a deletion, whichever side made it. Between two edits the
      // later one wins. A computer that just joined has no say: what it held
      // goes to the history. So does what an interrupted write left.
      const interrupted = tried && tried.partial === undefined;
      if (!interrupted && known && mine && (value === null || (mine.at || now()) > at)) { accept(); return undefined; }
      if (mine && !source.counter && tried?.archived !== hash) {
        archive = { id: item.id, baseRev: 0, blob: seal(name, mine.value, mine.at || now(), 0), archiveOnly: true };
        if (archive.blob.length > MAX_VALUE) { problems.pull.set(name, 'Too large to sync'); return { wait: true }; }
      }
    }
    return { item, name, value, agreed, archive, joining: !known, archived: archive ? hash : tried?.archived };
  }

  /** Write to the disk what the server decided, one kind after the other. @returns the changes that failed */
  async function apply(changes) {
    const failed = [], applied = new Set();
    for (const source of sources.list) {
      const ready = changes.filter(change => split(change.name)[0] === source.type);
      if (!ready.length) continue;
      const run = async group => {
        const joining = new Set(group.filter(change => change.joining).map(change => split(change.name)[1]));
        await source.write(new Map(group.map(change => [split(change.name)[1], change.value])), { joining });
        for (const change of group) { state.known[change.name] = change.agreed; delete state.tried[change.item.id]; }
        applied.add(source.type);
      };
      const fail = (change, err) => {
        problems.pull.set(change.name, err.message);
        // A link is the user's own arrangement. Accept that this one differs here.
        if (err.code === 'LINK') { state.known[change.name] = { ...change.agreed, hash: local(change.name)?.hash || change.agreed.hash }; delete state.tried[change.item.id]; }
        else failed.push(change);
      };
      try { await run(ready); }
      catch (err) {
        // One bad item must not hold the others back: again, one by one.
        if (ready.length === 1 || err.code === 'BUSY') for (const change of ready) fail(change, err);
        else for (const change of ready) await run([change]).catch(error => fail(change, error));
      }
      dirty.add(source.type);
    }
    if (applied.size) onApplied([...applied]);
    return failed;
  }

  async function pull(mine) {
    problems.pull.clear();
    let cursor = state.recheck ? 0 : state.cursor, more = true, restarted = false;
    const received = new Map(Object.entries(state.inbox));
    const listed = new Set();
    while (more) {
      const page = await request('GET', `/v2/items?since=${cursor}`);
      stillOn(mine);
      // Its list is shorter than what was already read: restored from a backup.
      if (page.head < cursor) {
        if (restarted) throw new Error('The server gives a different list each time');
        restarted = state.recheck = true; cursor = 0; listed.clear(); continue;
      }
      for (const item of page.items) { received.set(item.id, item); listed.add(item.id); }
      ({ cursor, more } = page);
    }

    const waiting = {}, changes = [];
    for (const item of received.values()) {
      try {
        const change = settle(item);
        if (change?.wait) waiting[item.id] = item; else if (change) changes.push(change);
      } catch (err) { console.warn('[Sync] Item refused:', err.message); problems.pull.set(`item/${item.id.slice(0, 8)}`, err.message); }
    }
    if (state.recheck) {
      // What the server no longer knows at all is new to it.
      for (const [name, entry] of Object.entries(state.known)) if (!listed.has(entry.sid)) { if (entry.hash === GONE) delete state.known[name]; else state.known[name] = { ...entry, rev: 0, hash: '' }; }
      delete state.recheck;
    }

    // First to the history, then over the local copy.
    let ready = changes, full = null;
    try { await send(changes.map(change => change.archive).filter(Boolean)); }
    catch (err) {
      if (err.code !== 'quota') throw err;
      // No room to keep the old version, so it is not replaced.
      full = err;
      for (const change of changes) if (change.archive) waiting[change.item.id] = change.item;
      ready = changes.filter(change => !change.archive);
    }
    stillOn(mine);
    if (ready.length) {
      for (const change of ready) state.tried[change.item.id] = change.archived ? { archived: change.archived } : {};
      await saveState();
    }
    const failed = await apply(ready);
    for (const change of failed) waiting[change.item.id] = change.item;
    state.inbox = waiting; state.cursor = cursor;
    await saveState();
    if (full) throw full;
    return failed;
  }

  async function send(writes) {
    const results = [];
    let batch = [], size = 0;
    const flush = async () => { if (!batch.length) return; const sent = batch; batch = []; size = 0; results.push(...(await request('POST', '/v2/items', { items: sent })).results); };
    for (const write of writes) {
      const bytes = write.blob.length;
      if (batch.length && (batch.length >= BATCH_ITEMS || size + bytes > BATCH_BYTES)) await flush();
      batch.push(write); size += bytes;
    }
    await flush();
    return results;
  }

  /** @returns whether some of it was refused because another device wrote in between */
  async function push(mine) {
    problems.push.clear();
    const writes = [], names = new Map(), hashes = new Map();
    const add = (name, value, hash, extra = {}) => {
      const sid = account.itemId(name);
      // An item received and not written yet comes first.
      if (state.inbox[sid]) return;
      const baseRev = state.known[name]?.rev ?? 0;
      const blob = seal(name, value, local(name)?.at || now(), baseRev + 1);
      if (blob.length > MAX_VALUE) { problems.push.set(name, 'Too large to sync'); return; }
      names.set(sid, name); hashes.set(sid, hash);
      writes.push({ id: sid, baseRev, blob, ...extra });
    };
    held = new Map();
    for (const source of sources.list) {
      const items = cache.get(source.type)?.items;
      if (!items) continue;
      const extra = source.forget ? { forget: true } : {};
      if (source.type !== 'time' || now() - sentTimeAt >= TIME_EVERY_MS) {
        for (const [id, item] of items) { const name = nameOf(source.type, id); if (state.known[name]?.hash !== item.hash) add(name, item.value, item.hash, extra); }
        if (source.type === 'time') sentTimeAt = now();
      }
      // Projects that never had a folder here say nothing about the ones that did.
      const all = Object.keys(state.known).filter(name => split(name)[0] === source.type && state.known[name].hash !== GONE && !local(name)?.waiting);
      const gone = all.filter(deletedHere);
      const many = gone.length > 1 && (gone.length === all.length || (gone.length >= MASS_DELETE && gone.length * 2 >= all.length));
      if (many && state.confirmed !== source.type) { held.set(source.type, gone.length); continue; }
      for (const name of gone) add(name, null, GONE);
    }

    let refused = false;
    const results = await send(writes);
    stillOn(mine);
    delete state.confirmed;
    for (const result of results) {
      const name = names.get(result.id);
      if (result.ok) { state.known[name] = { rev: result.rev, hash: hashes.get(result.id), sid: result.id }; continue; }
      refused = true; // someone wrote in between: the next pull settles it
      problems.push.set(name, 'Not accepted by the server yet');
      if ((result.current?.rev || 0) < (state.known[name]?.rev || 0)) state.recheck = true;
    }
    await saveState();
    return refused;
  }

  function stillOn(mine) { if (account !== mine) throw STOPPED; }

  async function pass(mine) {
    // Two rounds are the normal worst case (an edit arrived while sending).
    // More would mean two computers answering each other, so it stops there.
    for (let round = 0; round < 3; round++) {
      await scan();
      const failed = await pull(mine);
      await scan();
      // What a failed write left on disk is ours, not an edit.
      for (const change of failed) if (cache.has(split(change.name)[0])) state.tried[change.item.id] = { ...state.tried[change.item.id], partial: local(change.name)?.hash || GONE };
      if (failed.length) await saveState();
      stillOn(mine);
      if (!(await push(mine))) break;
    }
    lastSync = now();
  }

  function labelOf(type, id, value) {
    if (type === 'claude-md') return 'CLAUDE.md';
    if (type === 'setting') return value === null || typeof value === 'object' ? id : `${id}: ${String(value).slice(0, 60)}`;
    return value?.name || value?.title || value?.meta?.title || value?.row?.name || id.replace(/^.*\//, '').replace(/\.md$/, '');
  }

  /** Runs one pass at a time; a call during a pass asks for one more after it. */
  function sync() {
    if (!account) return Promise.resolve();
    clearTimeout(timer); timer = null;
    if (running) { again = true; return running; }
    const mine = account;
    running = (async () => {
      announce();
      try { await pass(mine); failures = 0; lastError = null; }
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
      const mine = ++turn;
      await loadState(id);
      if (mine !== turn) return undefined; // stopped or started again meanwhile
      account = { id, box: createBox(key, 'sync'), itemId: createItemId(key) };
      cache = new Map(); dirty = new Set(byType.keys()); problems = { scan: new Map(), pull: new Map(), push: new Map() }; held = new Map(); failures = 0; lastError = null; sentTimeAt = 0;
      if (watch) {
        startWatching();
        periodic = setInterval(() => { for (const type of byType.keys()) dirty.add(type); sync(); }, PASS_EVERY_MS);
        periodic.unref?.();
      }
      return sync();
    },
    async stop() {
      account = null; turn++;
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
          const { name, value } = account.box.open(version.blob, version.id);
          const [type, id] = split(name);
          if (value === null || !RESTORABLE.includes(type) || !byType.has(type)) continue;
          out.push({ n: version.n, type, id, label: labelOf(type, id, value), replacedAt: version.replacedAt, deviceId: version.deviceId, deleted: state.known[name]?.hash === GONE });
        } catch { /* sealed with a key this device no longer has */ }
      }
      return out;
    },
    async restore(n) {
      const version = (await request('GET', '/v2/history')).versions.find(entry => entry.n === n);
      if (!version) throw new Error('This version is no longer kept');
      const { name, value } = account.box.open(version.blob, version.id);
      const [type, id] = split(name);
      if (value === null || !RESTORABLE.includes(type) || !byType.has(type)) throw new Error('This cannot be restored');
      await running?.catch(() => {});
      await byType.get(type).write(new Map([[id, value]]), { joining: new Set() });
      onApplied([type]);
      return this.sync();
    },
  };
}

module.exports = { createSyncService };
