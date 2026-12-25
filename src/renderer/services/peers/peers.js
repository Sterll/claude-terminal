/**
 * The user's other computers, as this window knows them: which ones are on,
 * whether they let this one drive them, and their conversations.
 *
 * Main holds the link (main/services/PeerLink.js) and says when a computer
 * answers or goes; the list is asked for then, and pushed after that.
 */

'use strict';

const computers = new Map(); // device id -> { id, name, up, allowed, projects, tabs }
const subscribers = new Set();
const views = new Set(); // open conversations, each { id, tabId, receive }
let state = null; // the account's
let wired = false;

const bridge = () => window.electron_api;
const changed = () => { for (const fn of [...subscribers]) fn(); };
const known = id => { if (!computers.has(id)) computers.set(id, { id, name: '', up: false, allowed: null, projects: [], tabs: [] }); return computers.get(id); };

/** Ask another computer. Rejects with the `code` it, or the link, refused with. */
async function request(id, op, args) {
  const answer = await bridge().peer.request(id, op, args);
  if (!answer.ok) throw Object.assign(new Error(answer.error || 'Refused'), { code: answer.code });
  return answer.result;
}

async function readList(id) {
  try {
    const { projects, tabs } = await request(id, 'list');
    Object.assign(known(id), { up: true, allowed: true, projects, tabs });
  } catch (err) {
    if (err.code !== 'not-allowed') { console.warn('[Peers]', err.message); return; }
    Object.assign(known(id), { up: true, allowed: false, projects: [], tabs: [] });
  }
  changed();
}

const EVENTS = {
  up: id => { known(id).up = true; changed(); readList(id); },
  down: id => { known(id).up = false; changed(); },
  tabs: (id, { tabs }) => { Object.assign(known(id), { allowed: true, tabs }); changed(); },
  allowed: (id, { allowed }) => {
    if (allowed) { readList(id); return; }
    Object.assign(known(id), { allowed: false, projects: [], tabs: [] });
    changed();
  },
  chat: (id, event) => { for (const view of [...views]) if (view.id === id && view.tabId === event.tabId) view.receive(event); },
};

function onAccount(next) {
  state = next;
  const listed = next?.phase === 'ready' ? next.details?.devices : [];
  if (listed) {
    const ids = new Set(listed.filter(device => device.kind === 'desktop' && device.id !== next.deviceId).map(device => device.id));
    for (const id of [...computers.keys()]) if (!ids.has(id) && !computers.get(id).up) computers.delete(id);
    for (const device of listed) if (ids.has(device.id)) known(device.id).name = device.name;
  }
  changed();
}

async function init() {
  if (wired) return;
  wired = true;
  const api = bridge();
  api.peer.onEvent(({ deviceId, ev, data }) => EVENTS[ev]?.(deviceId, data || {}));
  api.cloud.onChanged(onAccount);
  const account = await api.cloud.getState();
  if (account.ok) onAccount(account.result);
  // Those that answered before this window listened.
  const up = await api.peer.up();
  if (up.ok) for (const id of up.result) EVENTS.up(id);
}

/** A conversation that is blocked until the user acts. An answer to read blocks nothing. */
const isWaiting = tab => tab.column === 'you' && tab.reason !== 'result';

module.exports = {
  init,
  request,
  isWaiting,
  list: () => [...computers.values()],
  get: id => computers.get(id) || null,
  account: () => state,
  waitingCount: () => [...computers.values()].reduce((sum, computer) => sum + (computer.up ? computer.tabs.filter(isWaiting).length : 0), 0),
  subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
  /** Receive what one conversation emits. */
  watch(view) { views.add(view); return () => views.delete(view); },
};
