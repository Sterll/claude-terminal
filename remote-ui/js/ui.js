/** The pieces several screens share. */
import { h, icon, replace } from './dom.js';
import { t } from './i18n.js';
import { layer, back } from './router.js';
import { projectOf } from './store.js';

export function iconButton(name, label, onclick, more = '') { return h(`button.icon-button${more}`, { 'aria-label': label, onclick }, icon(name)); }

/** The bar at the top of a screen one goes into. */
export function topBar({ title, subtitle, actions = [], to }) {
  return h('header.bar', null, iconButton('back', t('common.back'), () => back(to)), h('div.bar-title', null, h('h1', null, title), subtitle), h('div.bar-actions', null, actions));
}

/** A sheet from the bottom. `build(close)` gives its content. */
export function sheet(title, build, { tall = false } = {}) {
  const before = document.activeElement;
  let close = () => {};
  const panel = h(`section.sheet${tall ? '.tall' : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1 });
  const veil = h('div.veil', { onclick: event => { if (event.target === veil) close(); } }, panel);
  const inert = document.getElementById('app');
  const onKey = event => { if (event.key === 'Escape') close(); };
  close = layer(() => {
    removeEventListener('keydown', onKey);
    inert.inert = false;
    veil.classList.add('leaving');
    setTimeout(() => veil.remove(), 180);
    before?.focus?.({ preventScroll: true });
  });
  addEventListener('keydown', onKey);
  panel.append(h('header.sheet-head', null, h('h2', null, title), iconButton('close', t('common.close'), () => close())), h('div.sheet-body', null, build(close)));
  document.body.append(veil);
  inert.inert = true;
  panel.focus({ preventScroll: true });
  return { close: () => close(), panel };
}

/** An image over the whole screen: small at first, whole once it is here. A tap brings it to its real size. */
export function viewer(name, small, whole) {
  const before = document.activeElement;
  const img = h('img', { src: small, alt: name, onclick: () => { stage.classList.toggle('close-up'); } }), stage = h('div.stage', null, img);
  const el = h('div.viewer', { role: 'dialog', 'aria-modal': 'true', 'aria-label': name, tabIndex: -1 }, h('header', null, h('span', null, name), iconButton('close', t('common.close'), () => close())), stage);
  const inert = document.getElementById('app'), onKey = event => { if (event.key === 'Escape') close(); };
  const close = layer(() => { removeEventListener('keydown', onKey); inert.inert = false; el.remove(); before?.focus?.({ preventScroll: true }); });
  addEventListener('keydown', onKey);
  document.body.append(el);
  inert.inert = true;
  el.focus({ preventScroll: true });
  whole().then(src => { img.src = src; }, () => { /* the small one stays */ });
}

let toastTimer = null;
/** One line at the top, gone by itself. `onclick` makes it somewhere to go. */
export function toast(text, { onclick, bad = false } = {}) {
  document.querySelector('.toast')?.remove();
  clearTimeout(toastTimer);
  const el = h(`${onclick ? 'button' : 'div'}.toast${bad ? '.bad' : ''}`, { role: 'status', onclick: onclick && (() => { el.remove(); onclick(); }) }, text);
  document.body.append(el);
  toastTimer = setTimeout(() => el.remove(), bad ? 6000 : onclick ? 5000 : 2200);
}
export function clearToast() { document.querySelector('.toast')?.remove(); }

const HUES = [18, 42, 88, 150, 188, 214, 262, 318];
/** A project, recognised at a glance: its own icon and colour, or a letter. */
export function glyph(projectId, name = '') {
  const project = projectOf(projectId);
  const text = project?.icon || (project?.name || name || '?').trim()[0]?.toUpperCase() || '?';
  const el = h('span.glyph', { 'aria-hidden': 'true' }, text);
  if (/^#[0-9a-f]{6}$/i.test(project?.color || '')) el.style.setProperty('--glyph', project.color);
  else el.style.setProperty('--glyph', `hsl(${HUES[[...(projectId || name)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % HUES.length]} 45% 55%)`);
  return el;
}

export const spinner = label => h('div.loading', { role: 'status' }, h('i.spin'), label && h('span', null, label));
export function empty(title, text, action) { return h('div.empty', null, h('h2', null, title), text && h('p', null, text), action); }

/** A button whose work takes a moment: it says so, and cannot be pressed twice. */
export function working(button, run) {
  return async event => {
    if (button.disabled) return;
    button.disabled = true; button.classList.add('busy');
    try { await run(event); } finally { button.disabled = false; button.classList.remove('busy'); button.dispatchEvent(new Event('rested')); }
  };
}
export function busyButton(spec, props, label, run) {
  const button = h(spec, props, label);
  button.addEventListener('click', working(button, run));
  return button;
}
/** A field that grows with what is written in it. */
export function grow(field, max = 180) {
  const fit = () => { if (!field.isConnected) return; field.style.height = 'auto'; field.style.height = `${Math.min(field.scrollHeight, max)}px`; };
  field.addEventListener('input', fit);
  requestAnimationFrame(fit);
  return fit;
}
export { replace };
