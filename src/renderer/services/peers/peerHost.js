/**
 * This computer driven from another one, renderer side: main asks for the tabs
 * (main/services/PeerHost.js), and for what only a tab can do.
 *
 * A message goes in through the tab's own composer path (`sendFromPeer`), so
 * its sleep, its compaction and its queue work as when it is typed here.
 */

'use strict';

const { sessionMove } = require('../dashboard/moves');

const PUSH_MS = 300;
let drivable = false;
let timer = null;
let pushed = null; // what main was last told, to say nothing when nothing changed

const terminals = () => require('../../state/terminals.state').terminalsState.get().terminals;

function describe(td) {
  const { column, reason = null, tool = null, title = null } = sessionMove(td) || { column: 'resting' };
  return {
    tabId: td.tabId,
    name: td.name || '',
    projectId: td.parentProjectId || td.project?.id || null,
    projectName: td.project?.name || '',
    topic: td.topic?.name || null,
    column, reason, tool, detail: title,
    choices: td.chatView.getChoices(),
    // For main only: neither leaves this computer.
    projectPath: td.project?.path || null,
    cliSessionId: td.claudeSessionId || null,
  };
}

function push() {
  clearTimeout(timer); timer = null;
  if (!drivable) return;
  const tabs = [...terminals().values()].filter(td => td.tabId && td.mode === 'chat' && td.chatView).map(describe);
  const text = JSON.stringify(tabs);
  if (text === pushed) return;
  pushed = text;
  window.electron_api.peer.pushTabs(tabs);
}
const pushSoon = () => { if (drivable && !timer) timer = setTimeout(push, PUSH_MS); };

function onAccount(state) {
  const next = state?.phase === 'ready' && !!state.drivable;
  if (next === drivable) return;
  drivable = next; pushed = null;
  push();
}

function find(tabId) {
  for (const [id, td] of terminals()) if (td.tabId === tabId && td.chatView) return { id, td };
  throw Object.assign(new Error('This conversation is no longer open there'), { code: 'no-tab' });
}

function write(chatView, { text, images, documents, mentions, uuid }) {
  chatView.sendFromPeer(text, {
    images, uuid,
    mentions: [
      ...mentions.map(({ label, content }) => ({ type: 'attachment', label, data: { kind: 'resolved', name: label, content } })),
      ...documents.map(({ name, base64 }) => ({ type: 'attachment', label: name, data: { kind: 'pdf', name, base64 } })),
    ],
  });
}

const COMMANDS = {
  send: command => write(find(command.tabId).td.chatView, command),
  interrupt({ tabId }) { find(tabId).td.chatView.interrupt(); },
  choose({ tabId, kind, value }) { find(tabId).td.chatView.choose(kind, value); push(); },
  /** Read over there: it is no longer an answer to read here. */
  seen({ tabId }) {
    const { id, td } = find(tabId);
    if (td.attention === 'result') require('../../ui/components/TerminalManager').setTerminalAttention(id, null);
  },
  async start({ projectId, ...message }) {
    const project = require('../../state/projects.state').projectsState.get().projects.find(p => p.id === projectId);
    if (!project) throw Object.assign(new Error('This project is not on that computer'), { code: 'no-project' });
    // In the background: whoever is at this computer keeps their screen.
    const id = await require('../../ui/components/TerminalManager').createTerminal(project, { mode: 'chat', background: true });
    const td = terminals().get(id);
    if (!td?.chatView) throw Object.assign(new Error('The conversation could not be opened'), { code: 'failed' });
    if (message.text || message.images.length || message.documents.length) write(td.chatView, message);
    push(); // main knows the tab before the other computer asks for it
    return { tabId: td.tabId };
  },
};

async function run({ id, type, ...command }) {
  const done = window.electron_api.peer.commandDone;
  try { done({ id, ok: true, result: await COMMANDS[type](command) }); }
  catch (err) { done({ id, ok: false, code: err.code || 'failed', error: err.message }); }
}

async function init() {
  const api = window.electron_api;
  api.peer.onCommand(run);
  api.cloud.onChanged(onAccount);
  require('../../state/terminals.state').terminalsState.subscribe(pushSoon);
  const account = await api.cloud.getState();
  if (account.ok) onAccount(account.result);
}

module.exports = { init, describe, run };
