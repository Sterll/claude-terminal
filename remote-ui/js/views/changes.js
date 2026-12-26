/** What changed in a project, and the way to commit and push it. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask, errorText, projectOf } from '../store.js';
import { when, diffRows, fileName } from '../format.js';
import { go, paths } from '../router.js';
import { spinner, empty, toast, busyButton, grow, topBar } from '../ui.js';
import { diffView } from './diff.js';

const SLOW_MS = 130_000;
const STATUS = { '?': 'untracked', A: 'added', D: 'deleted', R: 'renamed', M: 'modified' };
const REFUSED = { 'no-repository': 'git.noRepo', 'no-git': 'git.noGit', disconnected: 'git.disconnected' };
const kept = new Map(); // project -> { left out, message }: a diff opened and closed changes neither

export function changesPane(projectId) {
  const el = h('div', null, spinner()), foot = h('div.commit'), mine = kept.get(projectId) || { out: new Set(), message: '' };
  kept.set(projectId, mine);
  let repo = null;
  const chosen = () => repo.files.filter(file => !mine.out.has(file.path)).map(file => file.path);

  async function act(op, args, said) {
    try { await ask(op, { projectId, ...args }, SLOW_MS); toast(said); }
    catch (err) { toast(errorText(err), { bad: true }); return false; }
    await load();
    return true;
  }
  function branchLine() {
    const { branch, ahead, behind, hasRemote, tracked } = repo;
    const button = (name, label, op, said) => busyButton('button.quiet.small', null, [icon(name), label], () => act(op, {}, said));
    return h('div.branch', null, h('span.branch-name', null, icon('branch'), h('span', null, branch || '')),
      !hasRemote ? h('small', null, t('git.local')) : !tracked ? button('up', t('git.publish'), 'git-push', t('git.pushed')) : [
        behind ? button('pull', `${t('git.pull')} ${behind}`, 'git-pull', t('git.pulled')) : null, ahead ? button('up', `${t('git.push')} ${ahead}`, 'git-push', t('git.pushed')) : null,
        ahead || behind ? null : h('small', null, t('git.synced'))]);
  }
  function fileRow(file) {
    const slash = file.path.replace(/\/$/, '').lastIndexOf('/');
    const box = h('input', { type: 'checkbox', checked: !mine.out.has(file.path), 'aria-label': file.path, onchange: () => { if (box.checked) mine.out.delete(file.path); else mine.out.add(file.path); drawFoot(); } });
    return h('div.file', null, h('label.file-box', null, box), h('button.file-open', { onclick: () => go(paths.diff(projectId, file.path)) },
      h('span.row-main', null, h('strong', null, fileName(file.path) + (file.path.endsWith('/') ? '/' : '')), slash > 0 ? h('span.row-place', null, file.path.slice(0, slash)) : null),
      h('span.file-stat', null, file.additions ? h('b.add', null, `+${file.additions}`) : null, file.deletions ? h('b.del', null, `-${file.deletions}`) : null, h(`span.tag.${STATUS[file.status]}`, null, t(`git.${STATUS[file.status]}`)))));
  }
  let countButton = () => {};
  function drawFoot() { countButton(); }
  function drawCommit() {
    if (!repo?.files.length) { replace(foot); return; }
    const message = h('textarea.field', { rows: 1, placeholder: t('git.message'), 'aria-label': t('git.message'), value: mine.message, oninput: () => { mine.message = message.value; countButton(); } });
    const fit = grow(message, 160);
    const propose = busyButton('button.quiet.small', null, [icon('spark'), t('git.propose')], async () => {
      try { message.value = mine.message = (await ask('git-message', { projectId, files: chosen() }, SLOW_MS)).message; fit(); countButton(); } catch (err) { toast(errorText(err), { bad: true }); }
    });
    const commit = busyButton('button.primary.wide', null, '', async () => {
      if (await act('git-commit', { files: chosen(), message: message.value }, t('git.committed'))) { mine.message = ''; mine.out.clear(); drawCommit(); }
    });
    countButton = () => { const count = chosen().length; commit.textContent = count ? t('git.commit', { count }) : t('git.commitNone'); commit.disabled = !count || !message.value.trim(); propose.disabled = !count; };
    countButton();
    // A button comes back enabled from its work: what is written decides.
    for (const button of [commit, propose]) button.addEventListener('rested', () => countButton());
    replace(foot, h('div.commit-message', null, message, propose), commit);
  }
  function draw() {
    const { files, total, commits } = repo;
    const all = h('input', { type: 'checkbox', checked: !files.some(file => mine.out.has(file.path)), 'aria-label': t('git.all'), onchange: () => { mine.out = new Set(all.checked ? [] : files.map(file => file.path)); draw(); } });
    replace(el, branchLine(),
      files.length ? h('section.group', null, h('div.files-head', null, h('label.file-box', null, all), h('h2', null, t('git.files', { count: total }))), h('div.rows', null, files.map(fileRow)), total > files.length ? h('p.none', null, t('git.more', { count: total - files.length })) : null)
        : empty(t('git.clean'), t('git.cleanHint')),
      commits.length ? h('section.group', null, h('h2', null, t('git.recent')), h('ul.commits', null, commits.map(commit => h('li', null, h('span', null, commit.subject), h('small', null, [commit.author, when(commit.at)].join(' · ')))))) : null);
    drawCommit();
  }
  async function load() {
    try {
      repo = await ask('git', { projectId });
      const there = new Set(repo.files.map(file => file.path));
      for (const path of mine.out) if (!there.has(path)) mine.out.delete(path);
      draw();
    } catch (err) {
      if (repo && err.code === 'offline') return;
      replace(foot); replace(el, h('p.none', null, REFUSED[err.code] ? t(REFUSED[err.code]) : errorText(err)), REFUSED[err.code] ? null : h('button.quiet', { onclick: load }, t('common.retry')));
    }
  }
  load();
  return { el, foot, load };
}

export function diffScreen(root, { projectId, file }) {
  const body = h('main.scroll.flush', null, spinner());
  const slash = file.replace(/\/$/, '').lastIndexOf('/');
  root.append(topBar({ title: fileName(file), subtitle: h('p', null, slash > 0 ? file.slice(0, slash) : projectOf(projectId)?.name || ''), to: paths.project(projectId, 'changes') }), body);
  async function load() {
    try {
      const { diff, reason, cut } = await ask('git-diff', { projectId, file });
      const rows = reason ? [] : diffRows(diff);
      replace(body, reason ? h('p.none', null, t(`git.${reason}`)) : rows.length ? diffView(rows, { max: 4000 }) : h('p.none', null, t('git.noDiff')), cut ? h('p.none', null, t('git.cutDiff')) : null);
    } catch (err) { replace(body, h('p.none', null, errorText(err)), h('button.quiet', { onclick: load }, t('common.retry'))); }
  }
  load();
  return { online: load };
}
