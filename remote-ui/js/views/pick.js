/** Model, effort and permissions, of one conversation or of the next one. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { state } from '../store.js';
import { sheet } from '../ui.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const same = (a, b) => a === b || a?.replace(/\[1m\]$/, '') === b?.replace(/\[1m\]$/, '');
export const modelOf = value => (state.about?.models || []).find(model => model.value === value) || (state.about?.models || []).find(model => same(model.value, value)) || null;
export const modelName = value => modelOf(value)?.name || String(value || '').replace(/^claude-/, '') || t('pick.default');
const effortsOf = value => modelOf(value)?.efforts ?? EFFORTS;

/** "Opus 5.6 · Élevé" and "Demander", the two lines the composer shows. */
export function choicesLabel({ model, effort, mode }) {
  return [[modelName(model), effort && effortsOf(model).includes(effort) ? t(`effort.${effort}`) : null].filter(Boolean).join(' · '), t(`mode.${mode || 'default'}`)];
}

export function pickSheet(choices, onPick) {
  const now = { ...choices };
  sheet(t('pick.title'), () => {
    const box = h('div');
    const row = (kind, value, label, hint) => h('button.choice', { role: 'radio', 'aria-checked': String(kind === 'model' ? modelOf(now.model)?.value === value : now[kind] === value), onclick: () => { now[kind] = value; onPick(kind, value); draw(); } },
      h('span.row-main', null, h('strong', null, label), hint && h('small', null, hint)), icon('check'));
    const group = (title, ...rows) => h('section.group', { role: 'radiogroup', 'aria-label': title }, h('h2', null, title), h('div.rows', null, rows));
    function draw() {
      const models = state.about?.models || [], efforts = effortsOf(now.model);
      const older = models.filter(model => model.older);
      const modelRow = model => row('model', model.value, model.name, model.premium ? t('pick.premium') : null);
      const opened = box.querySelector('details')?.open || older.some(model => model.value === modelOf(now.model)?.value);
      replace(box,
        group(t('pick.mode'), (state.about?.modes || []).map(mode => row('mode', mode, t(`mode.${mode}`), t(`mode.${mode}.hint`)))),
        efforts.length ? h('section.group', null, h('h2', null, t('pick.effort')), h('div.segments.small', { role: 'radiogroup', 'aria-label': t('pick.effort') }, EFFORTS.filter(level => efforts.includes(level)).map(level => h('button', { role: 'radio', 'aria-checked': String(now.effort === level), onclick: () => { now.effort = level; onPick('effort', level); draw(); } }, t(`effort.${level}`))))) : null,
        group(t('pick.model'), models.filter(model => !model.older).map(modelRow)),
        older.length ? h('details.more', { open: opened }, h('summary', null, t('pick.olderModels')), h('div.rows', { role: 'radiogroup', 'aria-label': t('pick.olderModels') }, older.map(modelRow))) : null);
    }
    draw();
    return box;
  });
}
