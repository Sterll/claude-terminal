/**
 * Notifications: the computer sends them to this phone's own push service,
 * encrypted for this page alone. The sentences go with the subscription, in
 * the phone's language.
 */
import { t } from './i18n.js';
import { ask, state } from './store.js';

const KINDS = ['permission', 'question', 'plan', 'action', 'input', 'report', 'error', 'due', 'result'];
const WANTED = 'ct-notify';
export const wanted = () => localStorage.getItem(WANTED) === '1';
const isApple = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/** @returns {null|'lan'|'install'|'blocked'} what is in the way */
export function obstacle() {
  if (state.link.via === 'lan') return 'lan';
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) return isApple() && !installed() ? 'install' : 'blocked';
  return Notification.permission === 'denied' ? 'blocked' : null;
}
const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
const sameKey = (buffer, key) => !!buffer && btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === key;

async function subscribe() {
  const key = state.about?.push;
  if (!key) throw new Error('This computer cannot send notifications');
  const worker = await navigator.serviceWorker.ready;
  let subscription = await worker.pushManager.getSubscription();
  // One made for another account would be refused by the push service.
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) { await subscription.unsubscribe(); subscription = null; }
  subscription = subscription || await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
  await ask('subscribe', { subscription: subscription.toJSON(), texts: Object.fromEntries(KINDS.map(kind => [kind, t(`notice.${kind}`)])) });
}
/** From a tap: browsers only ask then. */
export async function turnOn() {
  if (await Notification.requestPermission() !== 'granted') return false;
  await subscribe();
  localStorage.setItem(WANTED, '1');
  return true;
}
export async function turnOff() {
  localStorage.removeItem(WANTED);
  ask('unsubscribe').catch(() => {});
  const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  await subscription?.unsubscribe();
}
/** At each arrival: a browser renews its subscription when it likes, and each computer keeps its own copy. */
export function renew() { if (wanted() && !obstacle() && Notification.permission === 'granted') subscribe().catch(err => console.warn('[Push]', err.message)); }

export function sayVisible() { ask('visible', { on: document.visibilityState === 'visible' }).catch(() => {}); }
export async function clearShown() {
  const worker = await navigator.serviceWorker?.getRegistration?.();
  for (const notification of await worker?.getNotifications?.() || []) notification.close();
}
