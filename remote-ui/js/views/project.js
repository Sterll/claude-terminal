/** One project: its conversations, open and past, and what changed in it. */
import { h, icon, keyed, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask, state, projectOf, errorText } from '../store.js';
import { when, period } from '../format.js';
import { go, paths } from '../router.js';
import { topBar, spinner, empty, toast } from '../ui.js';
import { chatRow } from './home.js';
import { openIn } from './projects.js';
import { changesPane } from './changes.js';

function chatsPane(projectId) {
  const open = h('div.rows'), openGroup = h('section.group', null, h('h2', null, t('project.openNow')), open);
  const past = h('div', null, spinner());
  let sessions = null, busy = false;

  async function resume(session, row) {
    if (busy) return;
    busy = true; row.classList.add('busy');
    try { go(paths.chat((await ask('resume', { projectId, sessionId: session.sessionId })).tabId)); }
    catch (err) { toast(errorText(err), { bad: true }); }
    busy = false; row.classList.remove('busy');
  }
  const row = session => {
    const el = h('button.row', { onclick: () => resume(session, el) }, h('span.row-main', null,
      h('span.row-head', null, h('strong', null, session.title || t('project.untitled')), h('time', null, when(session.at))),
      h('span.row-place', null, [t('project.messages', { count: session.messages }), session.branch].filter(Boolean).join(' · '))));
    return el;
  };
  function drawPast() {
    if (!sessions.length) { replace(past, h('section.group', null, h('h2', null, t('project.past')), h('p.none', null, t('project.noPast')))); return; }
    const groups = Object.groupBy ? Object.groupBy(sessions, session => period(session.at)) : sessions.reduce((all, session) => { (all[period(session.at)] ||= []).push(session); return all; }, {});
    replace(past, ['today', 'yesterday', 'week', 'older'].filter(name => groups[name]).map(name => h('section.group', null, h('h2', null, t(`time.${name}`)), h('div.rows', null, groups[name].map(row)))));
  }
  async function load() {
    try { sessions = (await ask('sessions', { projectId })).sessions; drawPast(); }
    catch (err) { if (!sessions) replace(past, h('p.none', null, errorText(err)), h('button.quiet', { onclick: load }, t('common.retry'))); }
  }
  const update = () => {
    const tabs = openIn(projectId);
    openGroup.hidden = !tabs.length;
    keyed(open, tabs, { key: tab => tab.tabId, signature: tab => JSON.stringify([tab, when(tab.last?.at)]), render: tab => chatRow(tab, { withProject: false }) });
  };
  update(); load();
  return { el: h('div', null, openGroup, past), foot: h('button.primary.wide', { onclick: () => go(paths.start(projectId)) }, icon('plus'), t('nav.new')), update, load };
}

export function projectView(root, { projectId, part }) {
  const project = projectOf(projectId);
  if (!project && state.listed) { root.append(topBar({ title: '', to: paths.projects() }), empty(t('error.no-project'))); return {}; }
  const pane = part === 'changes' ? changesPane(projectId) : chatsPane(projectId);
  const tab = (name, label) => h('button', { role: 'tab', 'aria-selected': String(part === name), onclick: () => go(paths.project(projectId, name === 'changes' ? name : null), { instead: true }) }, label);
  root.append(
    topBar({ title: project?.name || '', subtitle: project?.host ? h('p', null, t('projects.on', { host: project.host })) : null, to: paths.projects() }),
    h('div.segments', { role: 'tablist' }, tab('chats', t('project.chats')), tab('changes', t('project.changes'))),
    h('main.scroll', null, pane.el), h('footer.foot', null, pane.foot));
  let named = !!project;
  return {
    update() { if (!named && projectOf(projectId)) { named = true; root.querySelector('h1').textContent = projectOf(projectId).name; } pane.update?.(); },
    online: () => pane.load(),
  };
}
