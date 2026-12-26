/** The first screen: linking this phone, by a link from the computer or a PIN on the same Wi-Fi. */
import { h, replace } from '../dom.js';
import { t } from '../i18n.js';
import { connection, state } from '../store.js';
import { busyButton, spinner } from '../ui.js';

const PROBLEMS = { offline: 'pair.offline', unknown: 'pair.used', expired: 'pair.used', invalid: 'pair.used', code: 'pair.used', 'not-found': 'pair.used', pin: 'pair.badPin' };

export function pairView(root) {
  const box = h('main.pair', null, h('img', { src: '/icon-192.png', alt: '', width: 72, height: 72 }), h('h1', null, t('pair.title')));
  const form = h('div.pair-form', null, spinner()), problem = h('p.problem', { role: 'alert' });
  box.append(form, problem);
  root.append(box);
  const say = key => { problem.textContent = key ? t(key) : ''; };
  if (state.link.problem === 'removed') say('link.removed');

  async function link(text) {
    const found = connection.readLink(text);
    if (!found) { say('pair.badLink'); return; }
    if (!connection.supported()) { say('pair.insecure'); return; }
    say(null);
    try { await connection.pair(found); } catch (err) { say(PROBLEMS[err.code] || 'pair.failed'); }
  }
  function byLink() {
    const field = h('input.field', { type: 'text', placeholder: t('pair.link'), 'aria-label': t('pair.link'), autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
    const button = busyButton('button.primary.wide', null, t('pair.go'), () => link(field.value));
    field.addEventListener('keydown', event => { if (event.key === 'Enter') button.click(); });
    replace(form, h('p', null, t('pair.account')), field, button);
  }
  function byPin() {
    const field = h('input.field.pin', { type: 'text', inputMode: 'numeric', maxLength: 6, placeholder: '000000', 'aria-label': t('pair.pin'), autocomplete: 'one-time-code' });
    const button = busyButton('button.primary.wide', null, t('pair.enter'), async () => {
      say(null);
      try { await connection.enterPin(field.value.trim()); } catch (err) { say(PROBLEMS[err.code] || 'pair.failed'); field.select(); }
    });
    field.addEventListener('input', () => { field.value = field.value.replace(/\D/g, ''); if (field.value.length === 6) button.click(); });
    replace(form, h('p', null, t('pair.lan')), field, button);
    field.focus();
  }
  (async () => {
    // Opened from the code on the computer: nothing to ask. The key leaves the
    // address at once, or it would stay in the phone's history.
    const text = location.href;
    if (connection.readLink(text)) {
      history.replaceState(history.state, '', '/');
      replace(form, spinner(t('pair.linking')));
      await link(text);
      if (state.link.phase !== 'pair') return;
    }
    if (await connection.kind() === 'account') byLink(); else byPin();
  })();
  return {};
}
