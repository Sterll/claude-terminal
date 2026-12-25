/**
 * A conversation of another computer, on screen here: the chat view every tab
 * uses, over a link instead of a local session (services/peers/peerApi.js).
 *
 * When the link drops the conversation stays readable, says so, and is opened
 * again once the computer is back, with what was being written.
 */

'use strict';

const { t } = require('../../i18n');
const { escapeHtml } = require('../../utils/dom');
const peers = require('../../services/peers/peers');
const { createPeerApi } = require('../../services/peers/peerApi');

const KNOWN = new Set(['offline', 'timeout', 'not-allowed', 'no-tab', 'no-project', 'no-window', 'too-large', 'unknown']);
const errorText = err => (KNOWN.has(err.code) ? t(`devices.drive.errors.${err.code}`) : t('devices.errors.failed', { error: err.message }));

/** What a conversation is doing, in a word or two. */
function stateText({ column, reason, detail }) {
  if (column === 'working') return t('devices.drive.working');
  if (column !== 'you') return t('devices.drive.resting');
  if (reason === 'result') return t('devices.drive.result');
  if (reason === 'error') return t('devices.drive.failed');
  return detail ? `${t('devices.drive.waiting')} · ${detail}` : t('devices.drive.waiting');
}

/**
 * @param {HTMLElement} root emptied when the conversation closes
 * @param {{ id: string, tabId: string, onClose: () => void }} options
 */
function openPeerConversation(root, { id, tabId, onClose }) {
  let view = null, unwatch = null, closed = false, draft = '', shownChoices = '', broken = false;
  let lost = false; // the link went away: what is on screen stays, and is replaced once it is back

  root.innerHTML = `
    <header class="dv-peer-head">
      <button type="button" class="dv-btn" data-peer="back">${escapeHtml(t('devices.drive.back'))}</button>
      <div class="dv-row-text"><div class="dv-peer-name"></div><div class="dv-dim dv-peer-where"></div></div>
    </header>
    <div class="dv-peer-note" role="status" hidden><span></span><button type="button" class="dv-btn" data-peer="retry">${escapeHtml(t('common.retry'))}</button></div>
    <div class="dv-peer-body"></div>`;
  const body = root.querySelector('.dv-peer-body');
  const note = root.querySelector('.dv-peer-note');
  const tab = () => peers.get(id)?.tabs.find(item => item.tabId === tabId) || null;

  function say(text, { retry = false } = {}) {
    note.hidden = !text;
    note.querySelector('span').textContent = text || '';
    note.querySelector('button').hidden = !retry;
    // Readable, but nothing in it can be used while nobody answers.
    body.inert = !!text;
  }

  function unmount() {
    if (!view) return;
    draft = view.getDraft() || draft;
    unwatch(); view.destroy(); view = null; body.replaceChildren();
  }

  function mount() {
    unmount();
    broken = false;
    const { choices } = tab() || {};
    shownChoices = JSON.stringify(choices);
    const wrapper = document.createElement('div');
    wrapper.className = 'dv-peer-chat';
    body.appendChild(wrapper);
    say(t('devices.drive.opening'));
    const link = createPeerApi({
      tabId, errorText, local: window.electron_api,
      request: (op, args) => peers.request(id, op, args),
      imagesText: count => t('devices.drive.images', { count }),
      onReady: () => { say(null); view?.focus(); },
      onFailed: err => { broken = true; say(errorText(err), { retry: true }); },
    });
    unwatch = peers.watch({ id, tabId, receive: link.receive });
    // No id and no path: nothing here may take this project for a local one.
    view = require('./ChatView').createChatView(wrapper, { id: null, path: null, name: tab()?.projectName || '', type: 'general' }, {
      peer: { ...link.peer, get running() { return link.peer.running; }, mode: choices?.mode },
      resumeSessionId: link.peer.sessionId,
      initialModel: choices?.model || null,
      initialEffort: choices?.effort || null,
      draftPrompt: draft || null,
      background: true,
    });
    draft = '';
  }

  function refresh() {
    if (closed) return;
    const computer = peers.get(id), current = tab();
    if (current) root.querySelector('.dv-peer-name').textContent = current.name || current.projectName;
    root.querySelector('.dv-peer-where').textContent = [computer?.name, current?.projectName, current && computer.up ? stateText(current) : ''].filter(Boolean).join(' · ');
    if (!computer?.up) { lost = true; say(t('devices.drive.reconnecting')); return; }
    if (computer.allowed === false) { say(errorText({ code: 'not-allowed' })); return; }
    if (!current) { say(errorText({ code: 'no-tab' })); return; }
    if (lost) { lost = false; mount(); return; }
    const next = JSON.stringify(current.choices);
    if (view && next !== shownChoices) { shownChoices = next; view.showChoices(current.choices); }
  }

  function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    unmount();
    peers.request(id, 'leave', { tabId }).catch(() => {}); // it may be gone already
    root.replaceChildren();
    onClose();
  }

  root.querySelector('[data-peer="back"]').addEventListener('click', close);
  root.querySelector('[data-peer="retry"]').addEventListener('click', () => { if (broken) mount(); });
  const unsubscribe = peers.subscribe(refresh);
  mount();
  refresh();
  return { close, id, tabId };
}

module.exports = { openPeerConversation, errorText, stateText };
