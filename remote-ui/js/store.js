/** What the page knows of the computer, and who wants to hear when it changes. */
import { createConnection, OPEN } from './connection.js';
import { t, has } from './i18n.js';

export const state = { link: { phase: 'start', status: 'closed', computers: [], computer: null }, about: null, projects: [], tabs: [], listed: false };
const listeners = new Set();
const eventListeners = new Set();
let queued = false;
let greeting = 0;
let shownComputer = null; // whose conversations are on screen, also while it is away

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
/** Events of the open conversation: (ev, data). `online` when the computer is back,
 * `elsewhere` when it is another one.  */
export function onEvent(fn) { eventListeners.add(fn); return () => eventListeners.delete(fn); }
function changed() {
  if (queued) return;
  queued = true;
  queueMicrotask(() => { queued = false; for (const fn of [...listeners]) fn(); });
}
const say = (ev, data) => { for (const fn of [...eventListeners]) fn(ev, data); };

export const connection = createConnection({
  onState(link) {
    const other = !!link.computer && !!shownComputer && link.computer.id !== shownComputer;
    if (link.computer) shownComputer = link.computer.id;
    if (link.phase === 'pair') shownComputer = null;
    // Another computer: nothing of the previous one stays on screen.
    if (other || link.phase === 'pair') Object.assign(state, { about: null, projects: [], tabs: [], listed: false });
    const back = link.status === OPEN && state.link.status !== OPEN;
    state.link = link;
    if (other) say('elsewhere', {});
    changed();
    if (back && !link.mismatch) arrived();
  },
  onHello(about) { state.about = about; greeting++; },
  onEvent(ev, data) {
    if (ev === 'tabs') { state.tabs = data.tabs; changed(); }
    say(ev, data);
  },
});
export const ask = (...args) => connection.ask(...args);

async function arrived() {
  say('online', {});
  await refresh();
}
export async function refresh() {
  const mine = greeting;
  try {
    const { projects, tabs } = await ask('list');
    if (mine !== greeting) return;
    Object.assign(state, { projects, tabs, listed: true });
    changed();
  } catch (err) { if (err.code !== 'offline') console.warn('[Store]', err.message); }
}
/** The usage bars and the models, when someone is about to look at them. */
export async function refreshAbout() {
  try { state.about = { ...state.about, ...(await ask('about')) }; changed(); } catch { /* what is known stays */ }
}

export const isWaiting = tab => tab.column === 'you' && tab.reason !== 'result';
export const waiting = () => state.tabs.filter(isWaiting);
export const tabOf = id => state.tabs.find(tab => tab.tabId === id) || null;
export const projectOf = id => state.projects.find(project => project.id === id) || null;
export const isOnline = () => state.link.status === OPEN && !state.link.mismatch;

/** An error in the user's words. Git's own words are worth more than ours. */
export function errorText(err) {
  if (err?.code === 'git' && err.message) return err.message;
  return t(has(`error.${err?.code}`) ? `error.${err.code}` : 'error.failed');
}
