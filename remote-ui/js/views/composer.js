/** Where the user writes: text, photos, PDFs, names of project files. */
import { h, icon, replace } from '../dom.js';
import { t } from '../i18n.js';
import { ask } from '../store.js';
import { readAttachment } from '../attachments.js';
import { sheet, toast, iconButton, grow } from '../ui.js';
import { choicesLabel, pickSheet } from './pick.js';
import { fileName } from '../format.js';

const DRAFT = 'ct-draft:';
const DRAFTS_KEPT = 30;
function saveDraft(id, text) {
  try {
    if (!text) { localStorage.removeItem(DRAFT + id); return; }
    localStorage.setItem(DRAFT + id, text);
    const all = Object.keys(localStorage).filter(key => key.startsWith(DRAFT));
    if (all.length > DRAFTS_KEPT) localStorage.removeItem(all.find(key => key !== DRAFT + id));
  } catch { /* a full or closed storage loses a draft, nothing more */ }
}

/**
 * @param {object} options
 * @param {string} options.draft names what is being written
 * @param {() => string|null} options.projectId
 * @param {() => object} options.choices
 * @param {(kind: string, value: string) => void} options.onPick
 * @param {(message: { text: string, files: object[] }) => boolean|void|Promise<any>} options.onSend false keeps what was written
 * @param {() => void} [options.onStop]
 */
export function composer({ draft, projectId, choices, onPick, onSend, onStop, placeholder = t('chat.placeholder'), label = t('chat.send') }) {
  let files = [], running = false, reading = 0, shown = null;
  const field = h('textarea', { rows: 1, placeholder, 'aria-label': placeholder, enterKeyHint: 'enter', autocapitalize: 'sentences', value: localStorage.getItem(DRAFT + draft) || '' });
  const fit = grow(field);
  const strip = h('div.attached');
  const input = h('input', { type: 'file', hidden: true, multiple: true, onchange: () => { add([...input.files]); input.value = ''; } });
  const send = h('button.send', { 'aria-label': label }, icon('send'));
  const settings = h('button.choices', { onclick: () => pickSheet(choices(), (kind, value) => { onPick(kind, value); update(); }) });

  async function add(list) {
    reading += list.length; update();
    for (const file of list) {
      try { files.push(await readAttachment(file)); }
      catch (err) { toast(t(err.code === 'too-big' ? 'chat.tooBig' : 'error.failed'), { bad: true }); }
      reading--; update();
    }
  }
  const choose = accept => { input.accept = accept; input.click(); };
  function insert(text) {
    const at = field.selectionStart ?? field.value.length, before = field.value.slice(0, at);
    field.setRangeText(`${before && !/\s$/.test(before) ? ' ' : ''}${text} `, at, field.selectionEnd ?? at, 'end');
    field.dispatchEvent(new Event('input'));
  }
  function pickFile() {
    const search = h('input.search', { type: 'search', placeholder: t('chat.fileSearch'), 'aria-label': t('chat.fileSearch'), autocomplete: 'off', autocapitalize: 'off' }), list = h('div.rows');
    let asked = 0;
    const { close } = sheet(t('chat.file'), () => h('div.picker', null, h('label.search-box', null, icon('search'), search), list), { tall: true });
    const find = async () => {
      const mine = ++asked;
      let found = [];
      try { found = (await ask('files', { projectId: projectId(), query: search.value })).files; } catch { /* nothing found says it */ }
      if (mine !== asked) return;
      replace(list, found.length ? found.map(file => h('button.row', { onclick: () => { close(); insert(`@${file}`); } }, icon('file'), h('span.row-main', null, h('strong', null, fileName(file)), h('span.row-place', null, file)))) : h('p.none', null, t('chat.noFile')));
    };
    let wait = null;
    search.addEventListener('input', () => { clearTimeout(wait); wait = setTimeout(find, 200); });
    find();
    search.focus();
  }
  function attach() {
    const option = (name, text, run) => h('button.row', { onclick: () => { close(); run(); } }, icon(name), h('span.row-main', null, h('strong', null, text)));
    const { close } = sheet(t('chat.attach'), () => h('div.rows', null, option('image', t('chat.photo'), () => choose('image/*')), option('file', t('chat.pdf'), () => choose('application/pdf')), projectId() ? option('at', t('chat.file'), () => setTimeout(pickFile, 60)) : null));
  }

  // The field keeps the focus, so the keyboard stays up for the next message.
  send.addEventListener('mousedown', event => event.preventDefault());
  send.addEventListener('click', async () => {
    // A PDF alone is named: a message without a word is not kept in the history.
    const text = field.value.trim() || (files.some(file => file.kind === 'image') ? '' : files.map(file => file.name).join(', '));
    if (!text && !files.length) { if (running) onStop?.(); return; }
    if (reading || send.classList.contains('busy')) return;
    const mine = files;
    send.classList.add('busy');
    const kept = await onSend({ text, files: mine }) === false;
    send.classList.remove('busy');
    if (!kept) { files = []; field.value = ''; saveDraft(draft, ''); fit(); }
    update();
  });
  field.addEventListener('input', () => { saveDraft(draft, field.value); update(); });
  field.addEventListener('paste', event => { const images = [...(event.clipboardData?.files || [])]; if (images.length) { event.preventDefault(); add(images); } });
  // A keyboard attached to a tablet sends on Enter; the one on screen writes a line.
  field.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(hover: hover) and (pointer: fine)').matches) { event.preventDefault(); send.click(); } });

  function update() {
    const something = !!field.value.trim() || files.length > 0, stop = running && !something;
    // Only when it changes: a finger may be on it.
    if (send.firstChild.classList.contains('icon-stop') !== stop) replace(send, icon(stop ? 'stop' : 'send'));
    send.setAttribute('aria-label', stop ? t('chat.stop') : label);
    send.classList.toggle('stops', stop);
    send.disabled = (!something && !stop) || reading > 0;
    strip.hidden = !files.length && !reading;
    replace(strip, files.map((file, i) => h('span.chip', null, file.kind === 'image' ? h('img', { src: file.url, alt: file.name }) : [icon('file'), h('span', null, file.name)], h('button', { 'aria-label': `${t('common.close')} ${file.name}`, onclick: () => { files.splice(i, 1); update(); } }, icon('close')))), reading ? h('i.spin') : null);
    const [model, mode] = choicesLabel(choices()), said = `${model}|${mode}`;
    if (said === shown) return;
    shown = said;
    replace(settings, h('span', null, model), h(`span.mode${choices().mode === 'bypassPermissions' ? '.danger' : ''}`, null, mode), icon('down'));
  }
  update();
  return {
    el: h('div.composer', null, strip, h('div.composer-line', null, iconButton('plus', t('chat.attach'), attach), field, send), settings, input),
    field, update, insert, fit,
    set running(value) { if (value !== running) { running = value; update(); } },
  };
}
