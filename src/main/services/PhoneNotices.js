'use strict';
/**
 * Tells the user's phones that a conversation waits on them, or is done.
 *
 * Only when they are not at this computer: whoever sits in front of it already
 * sees it. A question asked while they were here is held, and goes out if it
 * still waits once they have left. A phone showing the page is not notified
 * either, the page says it itself.
 *
 * What a phone subscribed with is kept in `phone-push.json`, with the few
 * sentences it wants to read: the phone's language is not this computer's.
 */
const fs = require('fs');
const { createSigner, readSubscription, sendPush } = require('../utils/webPush');

const SETTLE_MS = 3000; // a turn that ends and starts again is not "done"
const CHECK_MS = 15_000;
const HOLD_MS = 30 * 60_000;
const BLOCKING = new Set(['permission', 'question', 'plan', 'action', 'input', 'report', 'error', 'due']);
const KINDS = [...BLOCKING, 'result'];

/** One line on what is asked, or on what was answered. */
function askedLine({ asks = [], detail, last }, kind) {
  if (kind === 'result') return last?.role === 'assistant' ? last.text : '';
  const input = asks[0]?.input || {};
  const text = input.questions?.[0]?.question || input.title || input.command || input.file_path || input.plan || detail || '';
  return String(text).trim().split('\n')[0].slice(0, 300);
}

/**
 * @param {object} deps
 * @param {string} deps.file
 * @param {() => boolean} deps.isAway nobody is at this computer
 * @param {string} deps.computer
 */
function createPhoneNotices({ file, isAway, computer, send = sendPush, settleMs = SETTLE_MS, checkMs = CHECK_MS }) {
  let signer = null;
  let phones = read(); // guest -> { subscription, texts }
  const watching = new Set(); // guests with the page on screen
  let known = null; // tabId -> { state, tab }, null until the first list
  const held = new Map(); // tabId -> { kind, timer, until }

  function read() {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); }
    catch (err) { if (err.code !== 'ENOENT') console.warn('[Phone] Notifications have to be turned on again:', err.message); return new Map(); }
  }
  function save() {
    const next = `${file}.tmp`;
    fs.writeFileSync(next, JSON.stringify(Object.fromEntries(phones)), { mode: 0o600 });
    fs.renameSync(next, file);
  }
  const forget = guest => { if (phones.delete(guest)) save(); };

  const stateOf = tab => (tab.column === 'you' ? tab.reason : tab.column === 'working' ? 'working' : 'resting');
  const drop = tabId => { clearTimeout(held.get(tabId)?.timer); held.delete(tabId); };

  function notify(tab, kind) {
    const line = askedLine(tab, kind);
    for (const [guest, { subscription, texts }] of phones) {
      if (watching.has(guest)) continue;
      const body = [texts[kind] || texts.result, line].filter(Boolean).join('\n').slice(0, 400);
      send(signer, subscription, { title: String(tab.name || tab.projectName || computer).slice(0, 120), body, tabId: tab.tabId, computer })
        .then(answer => { if (answer === 'gone' && phones.get(guest)?.subscription === subscription) forget(guest); })
        .catch(err => console.warn('[Phone] Notification not sent:', err.message));
    }
  }

  function look(tabId) {
    const notice = held.get(tabId), now = known?.get(tabId);
    if (!notice || !now || !signer) { drop(tabId); return; }
    // Answered, or at work again.
    const still = notice.kind === 'result' ? now.state === 'result' || now.state === 'resting' : now.state === notice.kind;
    if (!still) { drop(tabId); return; }
    if (isAway()) { drop(tabId); notify(now.tab, notice.kind); return; }
    // Here when it ended with it on screen: read. Otherwise, once they leave.
    if (now.state === 'resting' || Date.now() > notice.until) { drop(tabId); return; }
    wait(tabId, notice, checkMs);
  }
  function wait(tabId, notice, ms) {
    notice.timer = setTimeout(() => look(tabId), ms);
    notice.timer.unref?.();
    held.set(tabId, notice);
  }

  return {
    /** The account opened on this computer, or null when it closed. */
    setKey(key) { signer = key ? createSigner(key) : null; if (!key) for (const tabId of [...held.keys()]) drop(tabId); },
    get publicKey() { return signer?.publicKey || null; },
    subscribe(guest, { subscription, texts } = {}) {
      const valid = readSubscription(subscription);
      if (!valid) throw Object.assign(new Error('This browser cannot be notified'), { code: 'invalid' });
      const said = Object.fromEntries(KINDS.map(kind => [kind, String(texts?.[kind] || '').slice(0, 120)]));
      phones.set(guest, { subscription: valid, texts: said });
      save();
    },
    unsubscribe: forget,
    /** Phones removed from the account stop hearing from it. */
    keepOnly(guests) { const keep = new Set(guests); for (const guest of [...phones.keys()]) if (!keep.has(guest)) forget(guest); },
    visible(guest, on) { if (on) watching.add(guest); else watching.delete(guest); },
    gone(guest) { watching.delete(guest); },
    /** Whether the user has the page in front of them on a phone. */
    get watched() { return watching.size > 0; },
    update(tabs) {
      const before = known;
      known = new Map(tabs.map(tab => [tab.tabId, { state: stateOf(tab), tab }]));
      if (!before || !phones.size || !signer) return;
      for (const [tabId, { state }] of known) {
        const was = before.get(tabId)?.state;
        if (!was || was === state) continue;
        const kind = BLOCKING.has(state) ? state : was === 'working' && (state === 'result' || state === 'resting') ? 'result' : null;
        if (!kind) continue;
        drop(tabId);
        wait(tabId, { kind, until: Date.now() + HOLD_MS }, settleMs);
      }
    },
    stop() { for (const tabId of [...held.keys()]) drop(tabId); },
  };
}

module.exports = { createPhoneNotices };
