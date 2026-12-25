/**
 * DevicesPanel - the Devices screen (tab id `connectivity`, kept from when it
 * was called that so pinned tabs and saved orders still find it).
 *
 * One account, one server: signed out, it offers to sign in; signed in, it
 * shows the devices, adds one with a single code, and says whether everything
 * is in sync. Under it stay the two things that need no account: a phone on
 * the same Wi-Fi (RemotePanel) and the conversations on claude.ai
 * (ClaudeRemotePanel).
 *
 * The conversations of the user's other computers are here too, each opened
 * over this screen (components/PeerConversation.js).
 *
 * The account lives in main (CloudAccountService). This screen draws the state
 * it pushes and never sees the token or the encryption key, apart from the
 * recovery key when the user asks to read it. A section is only redrawn when
 * its markup changed, so typing is never interrupted by a sync going by.
 */

'use strict';

const QRCode = require('qrcode');
const { t, getCurrentLanguage } = require('../../i18n');
const { escapeHtml } = require('../../utils/dom');
const { copyText } = require('../../utils/clipboard');
const { showConfirm } = require('../components/Modal');
const Toast = require('../components/Toast');
const RemotePanel = require('./RemotePanel');
const ClaudeRemotePanel = require('./ClaudeRemotePanel');
const peers = require('../../services/peers/peers');
const { openPeerConversation, errorText: driveErrorText, stateText } = require('../components/PeerConversation');

const GUIDE_URL = 'https://github.com/Sterll/claude-terminal/blob/main/cloud/docs/README.md';
const KNOWN_ERRORS = new Set(['address', 'insecure', 'offline', 'not-a-server', 'outdated', 'app-outdated', 'expired', 'signed-in', 'link', 'wrong-key',
  'signed-out', 'plan', 'credentials', 'devices', 'subscribed', 'keychain', 'quota', 'too-large', 'slow-down', 'billing', 'EXISTS', 'DUPLICATE']);

let _ctx = null;
let _state = null;
let _unsubscribe = null;
let _drawn = {};
let _conversation = null; // the one open from another computer
let _greeted = null; // the last device that made the list be read again
// What this screen itself has open. None of it is worth keeping once left.
let _ui = {};
const freshUi = () => ({ busy: null, error: null, own: false, pasting: false, link: null, recoveryKey: null, justCreated: false, elsewhere: [], history: null, deleting: false, starting: null });

const api = () => _ctx?.api || window.electron_api;
const e = value => escapeHtml(String(value ?? ''));
const errorText = ({ code, error }) => (KNOWN_ERRORS.has(code) ? t(`devices.errors.${code}`) : t('devices.errors.failed', { error: error || code }));
const date = (value, options = { dateStyle: 'medium', timeStyle: 'short' }) => (value ? new Date(value).toLocaleString(getCurrentLanguage(), options) : '');
const typeName = type => t(`devices.types.${type}`);

const button = (action, label, { kind = '', data = {}, disabled = false } = {}) =>
  `<button type="button" class="dv-btn ${kind}" data-dv="${action}"${Object.entries(data).map(([key, value]) => ` data-${key}="${e(value)}"`).join('')}${disabled || _ui.busy ? ' disabled' : ''}>${e(label)}</button>`;
const card = (title, body, aside = '') => `<section class="dv-card">${title ? `<header class="dv-card-head"><h3>${e(title)}</h3>${aside}</header>` : ''}${body}</section>`;
const errorHtml = () => (_ui.error ? `<p class="dv-error" role="alert">${e(errorText(_ui.error))}</p>` : '');

// ── Sections ──

function noticeHtml() {
  const { notice } = _state;
  if (!notice) return '';
  const billing = notice === 'plan' ? button('billing', t('devices.subscribe'), { kind: 'primary' }) : '';
  return `<div class="dv-notice" role="status"><span>${e(t(`devices.notices.${notice}`))}</span>${billing}</div>`;
}

function signedOutHtml() {
  const { hostedServer, lastServer } = _state;
  const own = _ui.own || !hostedServer;
  const address = lastServer && lastServer !== hostedServer ? lastServer : '';
  const ownForm = `
    <form class="dv-form" data-dv-form="own">
      <label for="dv-address">${e(t('devices.ownText'))}</label>
      <div class="dv-field"><input id="dv-address" type="text" value="${e(address)}" placeholder="https://cloud.example.com" autocomplete="off" spellcheck="false">
      <button type="submit" class="dv-btn primary"${_ui.busy ? ' disabled' : ''}>${e(t('devices.signIn'))}</button></div>
      <button type="button" class="dv-link" data-dv="guide">${e(t('devices.guide'))}</button>
    </form>`;
  const linkForm = `
    <form class="dv-form" data-dv-form="link">
      <label for="dv-link">${e(t('devices.linkText'))}</label>
      <div class="dv-field"><input id="dv-link" type="text" placeholder="https://…/#pair=…" autocomplete="off" spellcheck="false">
      <button type="submit" class="dv-btn primary"${_ui.busy ? ' disabled' : ''}>${e(t('devices.signIn'))}</button></div>
    </form>`;
  const others = [
    hostedServer && !_ui.own && `<button type="button" class="dv-link" data-dv="own">${e(t('devices.useOwn'))}</button>`,
    !_ui.pasting && `<button type="button" class="dv-link" data-dv="paste">${e(t('devices.haveLink'))}</button>`,
  ].filter(Boolean).join('');
  return card('', `
    <div class="dv-intro">
      <h2>${e(t('devices.outTitle'))}</h2>
      <p>${e(t('devices.outText'))}</p>
      <p class="dv-dim">${e(t('devices.private'))}</p>
    </div>
    ${hostedServer && !_ui.own && !_ui.pasting ? `<div class="dv-actions">${button('hosted', t('devices.signIn'), { kind: 'primary' })}</div>` : ''}
    ${_ui.pasting ? linkForm : own ? ownForm : ''}
    ${errorHtml()}
    <div class="dv-others">${others}</div>`);
}

const waitingHtml = () => card('', `
  <div class="dv-intro"><h2>${e(t('devices.waitingTitle'))}</h2><p>${e(t('devices.waitingText'))}</p></div>
  <div class="dv-actions"><button type="button" class="dv-btn" data-dv="cancel">${e(t('common.cancel'))}</button></div>`);

// The notice above says why. The account is still there: nothing to type again.
const lockedHtml = () => card(_state.email || '', `<div class="dv-actions">${button('unlock', t('common.retry'), { kind: 'primary' })}${button('sign-out', t('devices.signOut'))}</div>`);

const needsKeyHtml = () => card('', `
  <div class="dv-intro"><h2>${e(t('devices.needsKeyTitle'))}</h2><p>${e(t('devices.needsKeyText', { email: _state.email }))}</p></div>
  <form class="dv-form" data-dv-form="key">
    <label for="dv-key">${e(t('devices.recoveryKey'))}</label>
    <div class="dv-field"><input id="dv-key" class="dv-mono" type="text" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false">
    <button type="submit" class="dv-btn primary"${_ui.busy ? ' disabled' : ''}>${e(t('devices.unlock'))}</button></div>
  </form>
  ${errorHtml()}
  <p class="dv-dim">${e(t('devices.lostKey'))}</p>
  <div class="dv-actions">${button('sign-out', t('devices.signOut'))}${button('delete', t('devices.deleteAccount'), { kind: 'danger' })}</div>
  ${deleteFormHtml()}`);

const recoveryHtml = () => (_ui.recoveryKey ? card(t(_ui.justCreated ? 'devices.keepKeyTitle' : 'devices.recoveryKey'), `
  <p>${e(t('devices.keepKeyText'))}</p>
  <code class="dv-key">${e(_ui.recoveryKey)}</code>
  <div class="dv-actions">${button('copy-key', t('common.copy'))}${button('hide-key', t(_ui.justCreated ? 'devices.keptKey' : 'common.close'), { kind: _ui.justCreated ? 'primary' : '' })}</div>`) : '');

const deleteFormHtml = () => (_ui.deleting ? `
  <form class="dv-form dv-danger" data-dv-form="delete">
    <label for="dv-password">${e(t('devices.deleteText'))}</label>
    <div class="dv-field"><input id="dv-password" type="password" autocomplete="current-password" placeholder="${e(t('devices.password'))}">
    <button type="submit" class="dv-btn danger"${_ui.busy ? ' disabled' : ''}>${e(t('devices.deleteAccount'))}</button></div>
  </form>` : '');

function planHtml() {
  const plan = _state.details?.plan;
  if (!plan?.required) return '';
  const text = !plan.active ? t('devices.planEnded') : plan.trial ? t('devices.planTrial', { date: date(plan.until, { dateStyle: 'long' }) }) : t('devices.planActive');
  return `<div class="dv-row"><div class="dv-row-text"><div>${e(t('devices.plan'))}</div><div class="dv-dim">${e(text)}</div></div>${button('billing', t(plan.active && !plan.trial ? 'devices.manage' : 'devices.subscribe'))}</div>`;
}

const accountHtml = () => card(_state.email, `
  <div class="dv-row"><div class="dv-row-text"><div class="dv-dim"><span class="dv-dot ${_state.link.online ? 'on' : ''}"></span>${e(t(_state.link.online ? 'devices.connected' : 'devices.reconnecting'))}${_state.ownServer ? ` · ${e(new URL(_state.server).host)}` : ''}</div></div>
  ${button('show-key', t('devices.showKey'))}${button('sign-out', t('devices.signOut'))}</div>
  ${planHtml()}`);

function linkHtml() {
  if (!_ui.link) return '';
  const phone = _ui.link.url.startsWith('https:');
  return `<div class="dv-add">
    <canvas id="dv-qr" class="dv-qr${phone ? '' : ' hidden'}" aria-label="${e(t('devices.qrLabel'))}"></canvas>
    <div><p><strong>${e(t('devices.addPhone'))}</strong><br>${e(t(phone ? 'devices.addPhoneText' : 'devices.phoneNeedsHttps'))}</p>
    <p><strong>${e(t('devices.addComputer'))}</strong><br>${e(t('devices.addComputerText'))}</p>
    <p class="dv-dim">${e(t('devices.linkOnce', { minutes: Math.max(1, Math.round(_ui.link.expiresIn / 60)) }))}</p>
    <div class="dv-actions">${button('copy-link', t('devices.copyLink'), { kind: 'primary' })}${phone ? button('copy-phone-link', t('devices.copyPhoneLink')) : ''}${button('hide-link', t('common.close'))}</div></div>
  </div>`;
}

function devicesHtml() {
  const online = new Set([_state.deviceId, ...(_state.link.devices || []).map(device => device.id)]);
  const rows = (_state.details?.devices || []).map(device => {
    const mine = device.id === _state.deviceId;
    const seen = mine ? t('devices.thisComputer') : online.has(device.id) ? t('devices.online') : t('devices.seen', { date: date(device.seenAt) });
    return `<div class="dv-row"><span class="dv-dot ${online.has(device.id) ? 'on' : ''}"></span>
      <div class="dv-row-text"><div>${e(device.name)}</div><div class="dv-dim">${e(t(device.kind === 'phone' ? 'devices.phone' : 'devices.computer'))} · ${e(seen)}</div></div>
      ${mine ? '' : button('remove', t('common.remove'), { data: { id: device.id, name: device.name } })}</div>`;
  }).join('');
  return card(t('devices.yours'), linkHtml() + rows, _ui.link ? '' : button('add', t('devices.add'), { kind: 'primary' }));
}

// ── Conversations of the other computers ──

const COLUMNS = ['you', 'working', 'resting'];
const urgency = tab => (peers.isWaiting(tab) ? -1 : COLUMNS.indexOf(tab.column));

function computerHtml(computer) {
  const { id, name, up, allowed, projects, tabs } = computer;
  const head = (text, action = '') => `<div class="dv-row dv-computer"><span class="dv-dot ${up ? 'on' : ''}"></span><div class="dv-row-text"><div>${e(name)}</div>${text ? `<div class="dv-dim">${e(text)}</div>` : ''}</div>${action}</div>`;
  if (!up) return head(t('devices.drive.off'));
  if (allowed === false) return head(t('devices.drive.closed'));
  if (allowed === null) return head(t('devices.drive.opening'));
  const picker = _ui.starting !== id ? '' : `<form class="dv-form" data-dv-form="start" data-id="${e(id)}">
      <label for="dv-project">${e(t('devices.drive.inProject'))}</label>
      <div class="dv-field"><select id="dv-project">${[...projects].sort((a, b) => a.name.localeCompare(b.name)).map(project => `<option value="${e(project.id)}">${e(project.name)}</option>`).join('')}</select>
      <button type="submit" class="dv-btn primary"${_ui.busy ? ' disabled' : ''}>${e(t('devices.drive.open'))}</button>${button('start-cancel', t('common.cancel'))}</div>
    </form>`;
  const rows = [...tabs].sort((a, b) => urgency(a) - urgency(b)).map(tab => `
    <button type="button" class="dv-row dv-conversation${peers.isWaiting(tab) ? ' waiting' : ''}" data-dv="open-conversation" data-id="${e(id)}" data-tab-id="${e(tab.tabId)}">
      <span class="dv-row-text"><span>${e(tab.name || tab.projectName)}</span><span class="dv-dim">${e([tab.projectName, tab.topic].filter(Boolean).join(' · '))}</span></span>
      <span class="dv-state ${e(tab.column)}">${e(stateText(tab))}</span>
    </button>`).join('');
  return head(tabs.length ? '' : t('devices.drive.empty'), projects.length && !picker ? button('start', t('devices.drive.new'), { data: { id } }) : '') + picker + rows;
}

const driveHtml = () => card(t('devices.drive.title'), `
  <div class="dv-row"><div class="dv-row-text"><div>${e(t('devices.drive.allow'))}</div><div class="dv-dim">${e(t('devices.drive.allowText'))}</div></div>
    <label class="settings-toggle"><input type="checkbox" data-dv-toggle="drive" aria-label="${e(t('devices.drive.allow'))}"${_state.drivable ? ' checked' : ''}><span class="settings-toggle-slider"></span></label></div>
  ${peers.list().sort((a, b) => b.up - a.up || a.name.localeCompare(b.name)).map(computerHtml).join('')}`);

function openConversation(id, tabId) {
  const root = document.getElementById('dv-peer');
  _conversation?.close();
  root.hidden = false;
  document.querySelector('.dv-column').inert = true;
  _conversation = openPeerConversation(root, { id, tabId, onClose() { _conversation = null; root.hidden = true; document.querySelector('.dv-column').inert = false; } });
}

function syncHtml() {
  const { sync, paused } = _state;
  const status = paused ? t('devices.syncPaused')
    : sync.error ? errorText({ code: sync.error.code, error: sync.error.message })
    : sync.busy || !sync.lastSync ? t('devices.syncing')
    : t('devices.synced', { date: date(sync.lastSync, { timeStyle: 'short' }) });
  const held = (sync.held || []).map(({ type, count }) => `
    <div class="dv-row dv-ask"><div class="dv-row-text"><div>${e(t('devices.heldTitle', { count, type: typeName(type) }))}</div><div class="dv-dim">${e(t('devices.heldText'))}</div></div>
    ${button('held-back', t('devices.bringBack'), { data: { type } })}${button('held-delete', t('devices.deleteEverywhere'), { kind: 'danger', data: { type } })}</div>`).join('');
  const problems = (sync.problems || []).map(({ item, message }) => `<li><strong>${e(item)}</strong> ${e(message)}</li>`).join('');
  return card(t('devices.sync'), `
    <div class="dv-row"><div class="dv-row-text"><div class="dv-dim">${e(t('devices.syncText'))}</div><div aria-live="polite">${e(status)}</div></div>
      ${paused ? '' : button('sync-now', t('devices.syncNow'))}
      <label class="settings-toggle"><input type="checkbox" data-dv-toggle="sync" aria-label="${e(t('devices.sync'))}"${paused ? '' : ' checked'}><span class="settings-toggle-slider"></span></label></div>
    ${held}
    ${problems ? `<div class="dv-problems"><div>${e(t('devices.problems'))}</div><ul>${problems}</ul></div>` : ''}
    ${historyHtml()}`);
}

function historyHtml() {
  if (!_ui.history) return `<div class="dv-row"><div class="dv-row-text"><div>${e(t('devices.history'))}</div><div class="dv-dim">${e(t('devices.historyText', { days: _state.details?.historyDays || 30 }))}</div></div>${button('history', t('devices.historyShow'))}</div>`;
  const rows = _ui.history.map(version => `<div class="dv-row"><div class="dv-row-text"><div>${e(version.label)}</div><div class="dv-dim">${e(typeName(version.type))} · ${e(date(version.replacedAt))}${version.deleted ? ` · ${e(t('devices.deleted'))}` : ''}</div></div>${button('restore', t('devices.restore'), { data: { n: version.n } })}</div>`).join('');
  return `<div class="dv-history"><div class="dv-row"><div class="dv-row-text">${e(t('devices.history'))}</div>${button('history-hide', t('common.close'))}</div>${rows || `<p class="dv-dim dv-pad">${e(t('devices.historyEmpty'))}</p>`}</div>`;
}

const elsewhereHtml = () => (_ui.elsewhere.length ? card(t('devices.elsewhere'), `<p class="dv-dim dv-pad">${e(t('devices.elsewhereText'))}</p>${_ui.elsewhere.map(project => `
  <div class="dv-row"><div class="dv-row-text"><div>${e(project.name)}</div>${project.gitRemote ? `<div class="dv-dim">${e(project.gitRemote)}</div>` : ''}</div>
  ${project.gitRemote ? button('clone', t('devices.clone'), { data: { id: project.id } }) : ''}${button('locate', t('devices.locate'), { data: { id: project.id } })}${button('hide', t('devices.notHere'), { data: { id: project.id } })}</div>`).join('')}`) : '');

const dangerHtml = () => `<div class="dv-others"><button type="button" class="dv-link" data-dv="delete">${e(t('devices.deleteAccount'))}</button></div>${deleteFormHtml()}`;

function sections() {
  if (!_state) return { main: '' };
  if (_state.phase === 'waiting') return { main: waitingHtml() };
  if (_state.phase === 'locked') return { notice: noticeHtml(), main: lockedHtml() };
  if (_state.phase === 'needs-key') return { notice: noticeHtml(), main: needsKeyHtml() };
  if (_state.phase !== 'ready') return { notice: noticeHtml(), main: signedOutHtml() };
  return { notice: noticeHtml(), main: errorHtml() + recoveryHtml() + accountHtml(), drive: driveHtml(), devices: devicesHtml(), elsewhere: elsewhereHtml(), sync: syncHtml(), end: dangerHtml() };
}

const SLOTS = ['notice', 'main', 'drive', 'devices', 'elsewhere', 'sync', 'end'];

function draw() {
  const wanted = sections();
  for (const slot of SLOTS) {
    const html = wanted[slot] || '';
    if (_drawn[slot] === html) continue;
    const el = document.getElementById(`dv-${slot}`);
    if (!el) return;
    // A refusal redraws the form: what was typed in it stays, the cursor too.
    const typed = [...el.querySelectorAll('input[id], select[id]')].filter(input => input.type !== 'password').map(({ id, value }) => [id, value]);
    const focused = el.contains(document.activeElement) ? document.activeElement.id : '';
    el.innerHTML = html;
    _drawn[slot] = html;
    for (const [id, value] of typed) { const input = document.getElementById(id); if (input && value) input.value = value; }
    if (focused) document.getElementById(focused)?.focus();
  }
  const canvas = document.getElementById('dv-qr');
  if (canvas && _ui.link && canvas.dataset.url !== _ui.link.phoneUrl) {
    canvas.dataset.url = _ui.link.phoneUrl;
    // The phone's own link: it does not carry the key of what is synced.
    QRCode.toCanvas(canvas, _ui.link.phoneUrl, { width: 180, margin: 2 }).catch(err => console.warn('[Devices] QR code:', err.message));
  }
}

// ── Actions ──

/** One action at a time. A refusal is shown where the user is looking. */
async function run(name, call, { toast = false } = {}) {
  if (_ui.busy) return null;
  _ui.busy = name; _ui.error = null; draw();
  let answer;
  try { answer = await call(); } catch (err) { answer = { ok: false, code: 'failed', error: err.message }; }
  _ui.busy = null;
  if (!answer.ok) { if (toast) Toast.show(errorText(answer), 'error'); else _ui.error = answer; }
  draw();
  return answer.ok ? answer.result ?? {} : null;
}

/** The device being added just came online: list it, and put its used-up code away. */
function greetNewDevice() {
  const listed = _state.details?.devices;
  const fresh = listed && (_state.link.devices || []).find(device => !listed.some(known => known.id === device.id));
  if (!fresh || fresh.id === _greeted) return;
  _greeted = fresh.id; _ui.link = null;
  api().cloud.refresh();
}

async function loadElsewhere() {
  const answer = await api().cloud.getProjectsElsewhere();
  if (answer.ok) { _ui.elsewhere = answer.result; draw(); }
}

function signedIn(result) {
  if (!result || result.cancelled || result.needsKey) return;
  _ui.own = _ui.pasting = false;
  if (result.recoveryKey) { _ui.recoveryKey = result.recoveryKey; _ui.justCreated = true; }
  draw();
}

const FORMS = {
  own: async form => signedIn(await run('sign-in', () => api().cloud.signIn(form.querySelector('input').value))),
  link: async form => signedIn(await run('sign-in', () => api().cloud.signInWithLink(form.querySelector('input').value))),
  key: form => run('key', () => api().cloud.enterRecoveryKey(form.querySelector('input').value)),
  start: async form => {
    const { id } = form.dataset, projectId = form.querySelector('select').value;
    if (_ui.busy) return;
    _ui.busy = 'start'; draw();
    try {
      const { tabId } = await peers.request(id, 'start', { projectId, text: '' });
      _ui.starting = null;
      openConversation(id, tabId);
    } catch (err) { Toast.show(driveErrorText(err), 'error'); }
    _ui.busy = null; draw();
  },
  delete: async form => { if (await run('delete', () => api().cloud.deleteAccount(form.querySelector('input').value))) { _ui = freshUi(); draw(); } },
};

const ACTIONS = {
  'open-conversation': ({ id, tabId }) => openConversation(id, tabId),
  start: ({ id }) => { _ui.starting = id; draw(); document.getElementById('dv-project')?.focus(); },
  'start-cancel': () => { _ui.starting = null; draw(); },
  guide: () => api().dialog.openExternal(GUIDE_URL),
  own: () => { _ui.own = true; _ui.pasting = false; _ui.error = null; draw(); document.getElementById('dv-address')?.focus(); },
  paste: () => { _ui.pasting = true; _ui.error = null; draw(); document.getElementById('dv-link')?.focus(); },
  hosted: async () => signedIn(await run('sign-in', () => api().cloud.signIn())),
  unlock: () => run('unlock', () => api().cloud.signIn(), { toast: true }),
  // Not through run(): the sign-in it ends is what is running.
  cancel: () => api().cloud.cancelSignIn(),
  billing: () => run('billing', () => api().cloud.manageBilling(), { toast: true }),
  add: async () => { const link = await run('add', () => api().cloud.createDeviceLink()); if (link) { _ui.link = link; draw(); } },
  'hide-link': () => { _ui.link = null; draw(); },
  'copy-link': () => copy(_ui.link.url),
  'copy-phone-link': () => copy(_ui.link.phoneUrl),
  'show-key': async () => { const key = await run('key', () => api().cloud.getRecoveryKey()); if (typeof key === 'string') { _ui.recoveryKey = key; _ui.justCreated = false; draw(); } },
  'copy-key': () => copy(_ui.recoveryKey),
  'hide-key': () => { _ui.recoveryKey = null; _ui.justCreated = false; draw(); },
  'sign-out': async () => {
    if (!await showConfirm({ title: t('devices.signOut'), message: t('devices.signOutText'), confirmLabel: t('devices.signOut') })) return;
    if (await run('sign-out', () => api().cloud.signOut())) { _ui = freshUi(); draw(); }
  },
  delete: () => { _ui.deleting = !_ui.deleting; draw(); document.getElementById('dv-password')?.focus(); },
  remove: async ({ id, name }) => {
    if (!await showConfirm({ title: t('devices.removeTitle', { name }), message: t('devices.removeText'), confirmLabel: t('common.remove'), danger: true })) return;
    await run('remove', () => api().cloud.removeDevice(id), { toast: true });
  },
  'sync-now': () => run('sync', () => api().cloud.syncNow(), { toast: true }),
  'held-back': ({ type }) => run('held', () => api().cloud.settleDeletion({ type, everywhere: false }), { toast: true }),
  'held-delete': ({ type }) => run('held', () => api().cloud.settleDeletion({ type, everywhere: true }), { toast: true }),
  history: async () => { const list = await run('history', () => api().cloud.getHistory(), { toast: true }); if (list) { _ui.history = list; draw(); } },
  'history-hide': () => { _ui.history = null; draw(); },
  restore: async ({ n }) => { if (await run('restore', () => api().cloud.restore(Number(n)), { toast: true })) { Toast.show(t('devices.restored'), 'success'); await ACTIONS.history(); } },
  clone: ({ id }) => place('clone', () => api().cloud.cloneProject(id)),
  locate: ({ id }) => place('locate', () => api().cloud.locateProject(id)),
  hide: ({ id }) => place('hide', () => api().cloud.hideProject(id)),
};

async function place(name, call) { if (await run(name, call, { toast: true })) await loadElsewhere(); }
async function copy(text) { const ok = await copyText(text); Toast.show(t(ok ? 'common.copied' : 'common.copyFailed'), ok ? 'success' : 'error'); }

// ── Lifecycle ──

function buildHtml(settings) {
  return `<div class="dv-screen">
    <div class="dv-column">
      ${SLOTS.map(slot => `<div id="dv-${slot}"></div>`).join('')}
      <details class="dv-more" id="dv-wifi"><summary data-i18n="devices.wifi">${e(t('devices.wifi'))}</summary>${RemotePanel.buildHtml(settings)}</details>
      <details class="dv-more" id="dv-claude"><summary data-i18n="devices.claude">${e(t('devices.claude'))}</summary>${ClaudeRemotePanel.buildHtml(settings)}</details>
    </div>
    <div id="dv-peer" class="dv-peer" hidden></div>
  </div>`;
}

function setupHandlers(context) {
  _ctx = context; _drawn = {}; _ui = freshUi();
  const root = document.querySelector('.dv-screen');
  root.addEventListener('click', event => {
    const target = event.target.closest('[data-dv]');
    if (target && !target.disabled) ACTIONS[target.dataset.dv]?.(target.dataset);
  });
  root.addEventListener('submit', event => {
    const form = event.target.closest('[data-dv-form]');
    if (!form) return;
    event.preventDefault();
    FORMS[form.dataset.dvForm](form);
  });
  root.addEventListener('change', async event => {
    const { dvToggle } = event.target.dataset;
    if (dvToggle === 'drive') {
      if (!await run('drive', () => api().cloud.setDrivable(event.target.checked), { toast: true })) { _drawn.drive = null; draw(); }
      return;
    }
    if (dvToggle !== 'sync') return;
    // Refused, the switch has to go back to what is true.
    if (!await run('pause', () => api().cloud.setPaused(!event.target.checked), { toast: true })) { _drawn.sync = null; draw(); }
  });

  RemotePanel.setupHandlers(context);
  ClaudeRemotePanel.setupHandlers(context);
  const claude = document.getElementById('dv-claude');
  // A network read with the Claude account's token: only for who opens it.
  claude.addEventListener('toggle', () => { if (claude.open) { ClaudeRemotePanel.refresh(); ClaudeRemotePanel.refreshCloudSessions(); } });
  document.getElementById('dv-wifi').open = !!context.settingsState.get().remoteEnabled;
}

async function onActivate() {
  RemotePanel.onActivate();
  if (!_unsubscribe) {
    const offState = api().cloud.onChanged(state => {
      _state = state;
      if (state.phase !== 'ready') { _ui.link = null; _ui.history = null; _ui.elsewhere = []; } else greetNewDevice();
      draw();
    });
    const offApplied = api().cloud.onApplied(types => { if (types.includes('project')) loadElsewhere(); });
    const offPeers = peers.subscribe(draw);
    _unsubscribe = () => { offState?.(); offApplied?.(); offPeers(); };
  }
  const answer = await api().cloud.getState();
  if (!answer.ok) return;
  _state = answer.result; draw();
  if (_state.phase !== 'ready') return;
  loadElsewhere();
  api().cloud.refresh(); // devices and plan; a failure already shows as "not connected"
}

function onDeactivate() {
  RemotePanel.onDeactivate();
  _unsubscribe?.(); _unsubscribe = null;
  // A key or a sign-in link does not stay on screen for the next person.
  if (!_ui.justCreated) _ui.recoveryKey = null;
  _ui.link = null; _ui.deleting = false; _ui.history = null;
  if (_state) draw();
}

/** On the Devices tab, from boot: how many conversations elsewhere wait on the user. */
function startBadge() {
  let shown = 0;
  peers.subscribe(() => {
    const count = peers.waitingCount();
    if (count === shown) return;
    shown = count;
    const tab = document.querySelector('.nav-tab[data-tab="connectivity"]');
    let badge = tab?.querySelector('.nav-tab-badge');
    if (!count) { badge?.remove(); return; }
    if (!badge) { badge = document.createElement('span'); badge.className = 'nav-tab-badge'; tab?.appendChild(badge); }
    badge.textContent = String(count);
    badge.title = t('devices.drive.waitingCount', { count });
  });
}

/** Devices, scrolled to the claude.ai/code sessions. */
function openClaudeSessions() {
  document.querySelector('.nav-tab[data-tab="connectivity"]')?.click();
  const section = document.getElementById('dv-claude');
  if (!section) return;
  section.open = true;
  document.getElementById('crp-cloud-section')?.scrollIntoView?.({ block: 'start' });
}

module.exports = { buildHtml, setupHandlers, onActivate, onDeactivate, openClaudeSessions, startBadge };
