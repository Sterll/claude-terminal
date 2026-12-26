/** The conversations open on the computer: those blocked on the user first. */
import { h, icon, keyed, replace } from '../dom.js';
import { t } from '../i18n.js';
import { state, isWaiting, isOnline } from '../store.js';
import { when } from '../format.js';
import { go, paths } from '../router.js';
import { glyph, empty, spinner, iconButton } from '../ui.js';
import { askBrief } from './ask.js';
import { openSettings } from './settings.js';

const lastAt = tab => tab.last?.at || 0;
const open = tab => go(paths.chat(tab.tabId));
const place = tab => [tab.projectName, tab.topic].filter(Boolean).join(' · ');

export function chatRow(tab, { withProject = true } = {}) {
  const unread = tab.column === 'you' && tab.reason === 'result', busy = tab.column === 'working';
  const last = tab.last ? (tab.last.role === 'user' ? t('home.you', { text: tab.last.text }) : tab.last.text) : '';
  return h(`button.row${unread ? '.unread' : ''}`, { onclick: () => open(tab) },
    withProject ? glyph(tab.projectId, tab.projectName) : null,
    h('span.row-main', null,
      h('span.row-head', null, h('strong', null, tab.name || tab.projectName), h('time', null, busy ? h('i.pulse', { 'aria-label': t('home.working') }) : when(lastAt(tab)))),
      withProject ? h('span.row-place', null, place(tab)) : null,
      last ? h('span.row-last', null, last) : null),
    unread ? h('i.dot', { 'aria-label': t('home.unread') }) : null);
}
function waitCard(tab) {
  const since = lastAt(tab);
  return h('article.wait', null,
    h('button.wait-head', { onclick: () => open(tab) }, glyph(tab.projectId, tab.projectName), h('span.row-main', null, h('strong', null, tab.name || tab.projectName), h('span.row-place', null, place(tab))), since ? h('time', null, when(since)) : null, icon('next')),
    askBrief(tab, () => open(tab)));
}
/** Minutes pass: what a row shows of time is part of what it is. */
const signature = tab => JSON.stringify([tab, when(lastAt(tab)), state.projects.length]);

export function homeView(root) {
  const computer = h('button.computer', { onclick: openSettings });
  const sections = Object.fromEntries(['waiting', 'working', 'recent'].map(name => [name, { list: h('div.rows'), title: h('h2') }]));
  const body = h('main.scroll', null, Object.entries(sections).map(([name, section]) => (section.el = h(`section.group.${name}`, null, section.title, section.list))));
  const nothing = h('div');
  body.append(nothing);
  root.append(h('header.home-bar', null, computer, iconButton('sliders', t('settings.title'), openSettings)), body);

  function update() {
    const { link, about, tabs, listed } = state;
    const name = about?.computer || link.computer?.name || t('app.name');
    replace(computer, h(`i.state${isOnline() ? '.on' : ''}`), h('span', null, name), link.computers.length > 1 ? icon('down') : null);
    const recent = [...tabs].sort((a, b) => lastAt(b) - lastAt(a));
    const groups = { waiting: recent.filter(isWaiting).reverse(), working: recent.filter(tab => tab.column === 'working'), recent: recent.filter(tab => !isWaiting(tab) && tab.column !== 'working') };
    for (const [key, items] of Object.entries(groups)) {
      const section = sections[key];
      section.el.hidden = !items.length;
      replace(section.title, t(`home.${key}`), key === 'waiting' ? h('span.count', null, items.length) : null);
      keyed(section.list, items, { key: tab => tab.tabId, signature, render: key === 'waiting' ? waitCard : tab => chatRow(tab) });
    }
    if (tabs.length) replace(nothing);
    else if (listed) replace(nothing, empty(t('home.empty'), t('home.emptyHint'), h('button.primary', { onclick: () => go(paths.start()) }, t('nav.new'))));
    else if (isOnline()) replace(nothing, spinner());
    else replace(nothing);
  }
  update();
  const minute = setInterval(update, 30_000);
  return { update, destroy: () => clearInterval(minute) };
}
