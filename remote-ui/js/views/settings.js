/** The phone's own settings, and which computer it shows. */
import { h, icon, replace } from '../dom.js';
import { t, LANGUAGES, language } from '../i18n.js';
import { state, connection, subscribe, refreshAbout } from '../store.js';
import { until } from '../format.js';
import { sheet, toast } from '../ui.js';
import * as push from '../push.js';
import { applyTheme, theme, changeLanguage } from '../look.js';

function computers() {
  const { computers: all, computer } = state.link;
  if (!all.length) return null;
  return h('section.group', null, h('h2', null, t('settings.computers')), h('div.rows', { role: 'radiogroup', 'aria-label': t('settings.computers') }, all.map(entry => h('button.choice', { role: 'radio', 'aria-checked': String(entry.id === computer?.id), onclick: () => { if (entry.id !== computer?.id) connection.choose(entry.id); } }, icon('computer'), h('span.row-main', null, h('strong', null, entry.name)), icon('check')))));
}
function usage() {
  const buckets = state.about?.usage || [];
  if (!buckets.length) return null;
  return h('section.group', null, h('h2', null, t('settings.usage')), h('div.usage', null, buckets.map(({ type, label, utilization, resetsAt }) => {
    const name = type === 'session' ? t('settings.session') : type === 'weekly' ? t('settings.weekly') : label || t('settings.weekly'), percent = Math.round(utilization);
    const bar = h('i'); bar.style.width = `${Math.min(100, percent)}%`;
    const reset = resetsAt && until(resetsAt);
    return h(`div.meter${percent >= 90 ? '.high' : ''}`, null, h('p', null, h('span', null, name), h('b', null, `${percent} %`)), h('div', { role: 'meter', 'aria-label': name, 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }, bar), reset ? h('small', null, t('settings.resets', { when: reset })) : null);
  })));
}
function notifications() {
  const box = h('section.group');
  const draw = () => {
    const blocked = push.obstacle(), on = push.wanted() && !blocked;
    const button = h('button.choice', { role: 'switch', 'aria-checked': String(on), disabled: !!blocked, onclick: async () => {
      button.disabled = true;
      try { if (on) await push.turnOff(); else await push.turnOn(); } catch (err) { console.warn('[Push]', err); toast(t('settings.notifyFailed'), { bad: true }); }
      draw();
    } }, icon('bell'), h('span.row-main', null, h('strong', null, t('settings.notify')), h('small', null, t(blocked ? { lan: 'settings.notifyLan', install: 'settings.notifyInstall', blocked: 'settings.notifyBlocked' }[blocked] : 'settings.notifyHint'))), h('i.switch'));
    replace(box, h('div.rows', null, button));
  };
  draw();
  return box;
}
function look(close) {
  const themes = h('div.segments.small', { role: 'radiogroup', 'aria-label': t('settings.theme') });
  const draw = () => replace(themes, ['auto', 'dark', 'light'].map(name => h('button', { role: 'radio', 'aria-checked': String(theme() === name), onclick: () => { applyTheme(name); draw(); } }, t(`theme.${name}`))));
  draw();
  const picker = h('select', { 'aria-label': t('settings.language'), onchange: () => { close(); changeLanguage(picker.value); } }, Object.entries(LANGUAGES).map(([code, name]) => h('option', { value: code, selected: code === language }, name)));
  return [h('section.group', null, h('h2', null, t('settings.theme')), themes), h('section.group', null, h('h2', null, t('settings.language')), h('label.select', null, picker, icon('down')))];
}
export function openSettings() {
  refreshAbout();
  let stop = () => {};
  const { panel } = sheet(t('settings.title'), close => {
    const live = h('div');
    const update = () => replace(live, computers(), usage());
    update();
    stop = subscribe(update);
    let sure = false;
    const leave = h('button.danger.wide', { onclick: () => {
      if (!sure) { sure = true; leave.textContent = t('settings.leaveSure'); setTimeout(() => { sure = false; leave.textContent = t('settings.leave'); }, 4000); return; }
      push.turnOff().catch(() => {}); close(); connection.leave();
    } }, t('settings.leave'));
    return h('div', null, live, notifications(), look(close), h('section.group', null, leave, state.link.via === 'account' ? h('p.none', null, t('settings.leaveHint')) : null));
  }, { tall: true });
  const gone = setInterval(() => { if (!panel.isConnected) { stop(); clearInterval(gone); } }, 1000);
}
