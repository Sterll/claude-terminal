/** A new conversation: which project, and what to do there. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask, state, projectOf, errorText } from '../store.js';
import { go, paths } from '../router.js';
import { topBar, glyph, toast } from '../ui.js';
import { composer } from './composer.js';
import { projectPicker } from './projects.js';

export function startView(root, { projectId }) {
  const main = h('main.scroll'), foot = h('footer.foot.chat-foot');
  root.append(topBar({ title: t('new.title') }), main, foot);
  let picker = null, write = null, shown = null;
  const picked = {};

  function choose() {
    picker = projectPicker(project => go(paths.start(project.id), { instead: true }));
    replace(main, h('p.lead', null, t('new.pick')), picker.el);
  }
  function compose(project) {
    write = composer({
      draft: `new:${project.id}`, projectId: () => project.id, placeholder: t('chat.empty'), label: t('new.start'),
      choices: () => ({ ...state.about?.defaults, ...picked }), onPick: (kind, value) => { picked[kind] = value; },
      async onSend({ text, files }) {
        try {
          const { tabId } = await ask('start', {
            projectId: project.id, text, choices: picked,
            images: files.filter(file => file.kind === 'image').map(({ base64, mediaType }) => ({ base64, mediaType })),
            documents: files.filter(file => file.kind === 'pdf').map(({ base64, mediaType, name }) => ({ base64, mediaType, name })),
          }, 60_000);
          go(paths.chat(tabId), { instead: true });
          return true;
        } catch (err) { toast(errorText(err), { bad: true }); return false; }
      },
    });
    replace(main, h('div.start', null, h('p.lead', null, t('new.project')), h('button.row.picked', { onclick: () => go(paths.start(), { instead: true }) }, glyph(project.id, project.name), h('span.row-main', null, h('strong', null, project.name)), icon('down'))));
    replace(foot, h('div.dock', null, write.el));
    write.fit();
    write.field.focus();
  }
  function update() {
    const project = projectId && projectOf(projectId);
    if (projectId && !project && !state.listed) return;
    if (!shown) { shown = true; if (project) compose(project); else choose(); }
    picker?.update(); write?.update();
  }
  update();
  return { update };
}
