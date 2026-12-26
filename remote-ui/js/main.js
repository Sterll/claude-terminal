/** Puts the right screen up, and keeps what is around it: the bar at the foot, the state of the line. */
import { h, icon, replace } from './dom.js';
import { t } from './i18n.js';
import { state, subscribe, onEvent, connection, waiting, isOnline } from './store.js';
import * as router from './router.js';
import * as push from './push.js';
import { applyTheme, applyAccent, startLanguage } from './look.js';
import { toast, clearToast } from './ui.js';
import { homeView } from './views/home.js';
import { projectsView } from './views/projects.js';
import { projectView } from './views/project.js';
import { diffScreen } from './views/changes.js';
import { conversationView } from './views/conversation.js';
import { startView } from './views/start.js';
import { pairView } from './views/pair.js';

const { paths, go } = router;
const VIEWS = { chats: homeView, projects: projectsView, project: projectView, diff: diffScreen, chat: conversationView, new: startView, pair: pairView };
const app = document.getElementById('app');
const screen = h('div.screen'), line = h('div.line', { role: 'status', hidden: true }), nav = h('nav.nav');
let view = null, shown = null, route = { name: 'chats' }, awaySince = null, accent = null;

function show(next) {
  route = next;
  const name = state.link.phase === 'pair' ? 'pair' : next.name;
  const key = name === 'pair' ? 'pair' : JSON.stringify(next);
  if (key === shown) return;
  shown = key;
  view?.destroy?.();
  document.querySelectorAll('.veil').forEach(el => el.remove());
  app.inert = false;
  screen.className = `screen at-${name}`;
  clearToast();
  replace(screen);
  view = VIEWS[name](screen, next) || {};
  drawNav(name);
  update();
}
function drawNav(name) {
  nav.hidden = !['chats', 'projects'].includes(name);
  if (nav.hidden) return;
  const link = (to, label, glyph, hash) => h('button', { 'aria-current': name === to ? 'page' : null, onclick: () => go(hash, { instead: true }) }, h('span.nav-icon', null, icon(glyph), to === 'chats' && waiting().length ? h('b', null, waiting().length) : null), h('span', null, label));
  replace(nav, link('chats', t('nav.chats'), 'chats', paths.chats()), h('button.nav-new', { 'aria-label': t('nav.new'), onclick: () => go(paths.start()) }, icon('plus')), link('projects', t('nav.projects'), 'folder', paths.projects()));
}
/** What is wrong with the line, if it lasts: a phone waking up reconnects in a blink. */
function drawLine() {
  const { link } = state;
  if (link.phase !== 'in' || (link.status === 'open' && !link.mismatch)) { awaySince = null; line.hidden = true; return; }
  if (link.mismatch) { line.hidden = false; replace(line, t(link.mismatch === 'app' ? 'link.updateApp' : 'link.updatePage'), link.mismatch === 'page' ? h('button.link', { onclick: () => location.reload() }, t('link.reload')) : null); return; }
  awaySince = awaySince || Date.now();
  const lasted = Date.now() - awaySince;
  if (lasted < 1200) { setTimeout(drawLine, 1300 - lasted); return; }
  line.hidden = false;
  const off = link.via === 'account' && link.reached && !link.computer;
  replace(line, off ? [h('strong', null, link.computers.length ? t('link.away', { name: state.about?.computer || t('app.name') }) : t('link.awayAny')), h('span', null, t('link.awayHint')), link.computers.map(({ id, name }) => h('button.link', { onclick: () => connection.choose(id) }, t('link.use', { name })))] : [h('i.spin'), h('span', null, t(state.listed ? 'link.reconnecting' : 'link.connecting'))]);
}

let known = null; // who waited last time
function alertNew() {
  const now = new Map(waiting().map(tab => [tab.tabId, tab]));
  if (known) for (const [id, tab] of now) if (!known.has(id) && !(route.name === 'chat' && route.tabId === id) && route.name !== 'chats') toast(t('notice.waits', { name: tab.name || tab.projectName }), { onclick: () => go(paths.chat(id)) });
  known = state.listed ? new Set(now.keys()) : null;
  if (now.size) navigator.setAppBadge?.(now.size).catch(() => {}); else navigator.clearAppBadge?.().catch(() => {});
}
function update() {
  if ((state.link.phase === 'pair') !== (shown === 'pair')) { show(state.link.phase === 'pair' ? route : router.parse()); return; }
  if (state.about?.accent !== accent) { accent = state.about?.accent; applyAccent(); }
  drawLine(); alertNew();
  if (!nav.hidden) drawNav(route.name);
  view?.update?.();
}

/** On iPhone the keyboard covers the page instead of shrinking it. */
function followKeyboard() {
  const port = window.visualViewport;
  if (!port) return;
  let tallest = port.height;
  const fit = () => {
    tallest = Math.max(tallest, port.height);
    document.documentElement.style.setProperty('--height', `${Math.round(port.height)}px`);
    document.documentElement.classList.toggle('typing', port.height < tallest * 0.75);
    if (port.offsetTop) window.scrollTo(0, 0);
  };
  port.addEventListener('resize', fit); fit();
}

async function boot() {
  await startLanguage();
  applyTheme();
  followKeyboard();
  app.append(line, screen, nav);
  subscribe(update);
  onEvent(ev => {
    // What was on screen belongs to the computer that was left.
    if (ev === 'elsewhere' && !['chats', 'projects'].includes(route.name)) go(paths.chats(), { instead: true });
    if (ev !== 'online') return;
    push.renew(); push.sayVisible();
    view?.online?.();
  });
  document.addEventListener('visibilitychange', () => {
    if (isOnline()) push.sayVisible();
    if (document.visibilityState === 'visible') { connection.wake(); push.clearShown(); }
  });
  addEventListener('online', () => connection.wake());
  addEventListener('pageshow', event => { if (event.persisted) connection.wake(); });
  // Same address, another key: a phone link opened in the page already there.
  addEventListener('hashchange', () => { if (connection.readLink(location.href)) { connection.leave(); shown = null; show(route); } });
  navigator.serviceWorker?.addEventListener('message', ({ data }) => { if (data?.open) go(paths.chat(data.open)); });
  navigator.serviceWorker?.register('/sw.js').catch(err => console.warn('[Worker]', err.message));
  push.clearShown();
  const linking = connection.readLink(location.href);
  if (linking) state.link = { ...state.link, phase: 'pair' };
  router.start(show);
  if (!linking) connection.start();
}
boot();
