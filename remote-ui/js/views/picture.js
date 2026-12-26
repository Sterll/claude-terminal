/** An image of the conversation: small in it, whole when touched. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask } from '../store.js';
import { viewer } from '../ui.js';

const KEPT = 80;
const kept = new Map(); // what was asked for -> its address, or the promise of it
const urlOf = ({ base64, mediaType }) => `data:${/^image\/[\w.+-]+$/.test(mediaType) ? mediaType : 'image/png'};base64,${base64}`;

function fetchImage(which) {
  const key = JSON.stringify(which);
  if (kept.has(key)) return kept.get(key);
  const coming = ask('image', which, 60_000).then(image => { const url = urlOf(image); kept.set(key, url); return url; });
  coming.catch(() => kept.delete(key));
  kept.set(key, coming);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value);
  return coming;
}

let watcher = null;
/** Asked for once it is about to be seen: a long conversation holds many. */
function whenSeen(el, run) {
  if (typeof IntersectionObserver === 'undefined') { run(); return; }
  watcher ||= new IntersectionObserver(entries => { for (const entry of entries) if (entry.isIntersecting) { watcher.unobserve(entry.target); entry.target._seen?.(); } }, { rootMargin: '400px' });
  el._seen = run;
  watcher.observe(el);
}

/** @param {{ tabId: string, toolUseId?: string, uuid?: string, index: number, image: object, name: string }} options */
export function picture({ tabId, toolUseId, uuid, index, image, name }) {
  const which = { tabId, ...(toolUseId ? { toolUseId } : { uuid }), index };
  const el = h('button.picture', { 'aria-label': name, onclick: () => { if (el.src) viewer(name, el.src, async () => (image.base64 ? el.src : fetchImage({ ...which, whole: true }))); else if (el.classList.contains('gone')) load(); } });
  const show = src => { el.src = src; el.classList.remove('gone'); replace(el, h('img', { src, alt: '' })); };
  async function load() {
    el.classList.remove('gone'); replace(el, h('i.spin'));
    try { show(await fetchImage(which)); } catch { el.classList.add('gone'); replace(el, icon('image'), h('small', null, t('chat.imageGone'))); }
  }
  const ready = image.base64 ? urlOf(image) : kept.get(JSON.stringify(which));
  if (typeof ready === 'string') show(ready); else { replace(el, h('i.spin')); whenSeen(el, load); }
  return el;
}
