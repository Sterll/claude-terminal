/** The projects of the computer, in their folders. */
import { h, icon, keyed, replace } from '../dom.js';
import { t } from '../i18n.js';
import { state, refresh, isWaiting } from '../store.js';
import { go, paths } from '../router.js';
import { glyph, spinner } from '../ui.js';

const plain = text => String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export function openIn(projectId) { return state.tabs.filter(tab => tab.projectId === projectId); }

/** Folders in the order of the names, each project once, those outside any folder first. */
export function grouped(projects, folders, search = '') {
  const words = plain(search).split(/\s+/).filter(Boolean);
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const pathOf = id => { const names = []; for (let at = byId.get(id), seen = 0; at && seen < 20; at = byId.get(at.parentId), seen++) names.unshift(at.name); return names.join(' / '); };
  const groups = new Map();
  for (const project of projects) {
    const folder = pathOf(project.folderId);
    if (!words.every(word => plain(`${project.name} ${folder}`).includes(word))) continue;
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(project);
  }
  return [...groups].sort(([a], [b]) => (a ? 1 : 0) - (b ? 1 : 0) || a.localeCompare(b)).map(([folder, items]) => ({ folder, projects: items.sort((a, b) => a.name.localeCompare(b.name)) }));
}

export function projectRow(project, onclick) {
  const tabs = openIn(project.id);
  return h('button.row', { onclick }, glyph(project.id, project.name),
    h('span.row-main', null, h('span.row-head', null, h('strong', null, project.name)),
      tabs.length || project.host ? h('span.row-place', null, [project.host && t('projects.on', { host: project.host }), tabs.length && t('projects.open', { count: tabs.length })].filter(Boolean).join(' · ')) : null),
    tabs.some(isWaiting) ? h('i.dot.ask', { 'aria-label': t('home.waiting') }) : null, icon('next'));
}
/** The list with its search, for this screen and for choosing where to start. */
export function projectPicker(pick) {
  const field = h('input.search', { type: 'search', placeholder: t('common.search'), 'aria-label': t('common.search'), autocomplete: 'off', enterKeyHint: 'search' });
  const list = h('div'), nothing = h('div');
  const update = () => {
    const groups = grouped(state.projects, state.about?.folders || [], field.value);
    keyed(list, groups, {
      key: group => group.folder || '-', signature: group => JSON.stringify([group, group.projects.map(project => openIn(project.id).map(isWaiting))]),
      render: group => h('section.group', null, group.folder ? h('h2', null, group.folder) : null, h('div.rows', null, group.projects.map(project => projectRow(project, () => pick(project))))),
    });
    replace(nothing, groups.length ? null : !state.listed ? spinner() : h('p.none', null, t(state.projects.length ? 'projects.noMatch' : 'projects.none')));
  };
  field.addEventListener('input', update);
  update();
  return { el: h('div.picker', null, h('label.search-box', null, icon('search'), field), list, nothing), update, field };
}

export function projectsView(root) {
  const picker = projectPicker(project => go(paths.project(project.id)));
  root.append(h('header.home-bar', null, h('h1', null, t('nav.projects'))), h('main.scroll', null, picker.el));
  refresh(); // projects are not pushed: they rarely change
  return { update: picker.update };
}
