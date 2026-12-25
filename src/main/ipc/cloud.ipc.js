'use strict';
/**
 * The user's Claude Terminal account: sign-in, sync, devices and phones.
 * Wires CloudAccountService, SyncService and CloudLink together and exposes
 * them to the Devices screen. Every handler takes plain values: no address,
 * token or path ever comes back out of here except to be shown.
 */
const { ipcMain, dialog, shell, BrowserWindow } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { dataDir } = require('../utils/paths');
const { createSources } = require('../utils/syncSources');
const { createSyncService } = require('../services/SyncService');
const { createCloudLink } = require('../services/CloudLink');
const { createCloudAccount } = require('../services/CloudAccountService');
const { createPeerLink } = require('../services/PeerLink');
const { createPeerHost } = require('../services/PeerHost');
const { sendFeaturePing } = require('../services/TelemetryService');

// The server Claude Terminal runs for its users. Null until it is open: the
// Devices screen then only offers the user's own server.
const HOSTED_SERVER = process.env.CT_CLOUD_SERVER || null;

const KEYCHAIN_SERVICE = 'claude-terminal';
const APPLY_TIMEOUT_MS = 10_000;

const secrets = {
  get: name => require('keytar').getPassword(KEYCHAIN_SERVICE, `cloud:${name}`),
  set: (name, value) => require('keytar').setPassword(KEYCHAIN_SERVICE, `cloud:${name}`, value),
  delete: name => require('keytar').deletePassword(KEYCHAIN_SERVICE, `cloud:${name}`),
};

let mainWindow = null;
let account = null;
let sources = null;
let sync = null;
let link = null;
let peers = null; // this computer's side of the talk with the user's other computers
let host = null; // what they may ask of it
const applying = new Map(); // id -> { resolve, timer }
const commands = new Map(); // id -> { resolve, reject, timer }

function notify(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/**
 * settings.json belongs to the renderer, which holds it in memory and would
 * write its own copy back over anything put in the file. So it applies them,
 * saves, and says so.
 */
function applySettings(values) {
  return new Promise((resolve, reject) => {
    const id = require('crypto').randomUUID();
    const timer = setTimeout(() => { applying.delete(id); reject(Object.assign(new Error('The settings could not be applied right now'), { code: 'BUSY' })); }, APPLY_TIMEOUT_MS);
    applying.set(id, { resolve, timer });
    notify('cloud:apply-settings', { id, values });
  });
}

/** Something another computer asks of a tab. The renderer owns the tabs, so it does it and answers. */
function commandTab(command) {
  return new Promise((resolve, reject) => {
    if (!mainWindow || mainWindow.isDestroyed()) { reject(Object.assign(new Error('The app has no window open there'), { code: 'no-window' })); return; }
    const id = require('crypto').randomUUID();
    const timer = setTimeout(() => { commands.delete(id); reject(Object.assign(new Error('The other computer is busy'), { code: 'timeout' })); }, APPLY_TIMEOUT_MS);
    commands.set(id, { resolve, reject, timer });
    notify('peer:command', { ...command, id });
  });
}

function buildPeers() {
  const chat = require('../services/ChatService');
  // Lazily: claude.ipc is large, and most launches never need it from here.
  const history = () => require('./claude.ipc');
  host = createPeerHost({
    chat,
    readHistory: (...args) => history().loadSessionHistory(...args),
    readToolOutput: (...args) => history().loadToolResultOutput(...args),
    async projects() {
      const stored = JSON.parse(await fs.promises.readFile(path.join(dataDir, 'projects.json'), 'utf8'));
      return (stored.projects || []).map(({ id, name }) => ({ id, name }));
    },
    command: commandTab,
    emit: (guest, ev, data) => peers.emit(guest, ev, data),
    guests: () => peers.guests(),
    isAllowed: () => account.state().phase === 'ready' && account.state().drivable,
  });
  peers = createPeerLink({
    transmit: (to, payload) => link.sendPeer(to, payload),
    onRequest: (guest, op, args) => host.request(guest, op, args),
    onEvent: (deviceId, ev, data) => notify('peer:event', { deviceId, ev, data }),
    onUp: deviceId => notify('peer:event', { deviceId, ev: 'up' }),
    onDown: deviceId => notify('peer:event', { deviceId, ev: 'down' }),
    onGone: guest => host.gone(guest),
  });
  host.start();
}
const computersOf = ({ online, devices }) => (online ? devices.filter(device => device.kind === 'desktop') : []);

function build() {
  const knowledge = require('../services/KnowledgeService');
  const remoteServer = require('../services/RemoteServer');

  sources = createSources({
    home: os.homedir(),
    machine: () => account.machine(),
    applySettings,
    updateClaudeConfig: require('../utils/claudeConfig').updateClaudeConfig,
    refreshKnowledge: async () => { await knowledge.syncToClaudeMd(); },
    knowledgeMarkers: [knowledge._markers.BLOCK_START, knowledge._markers.BLOCK_END],
  });
  sync = createSyncService({
    stateFile: path.join(dataDir, 'cloud-sync.json'),
    sources,
    request: (...args) => account.request(...args),
    onStatus: () => account.changed(),
    onApplied: types => notify('cloud:applied', types),
  });
  link = createCloudLink({
    onMessage: (phoneId, message, reply) => { Promise.resolve(remoteServer.handlePhoneMessage(phoneId, message, reply)).catch(err => console.warn('[Cloud] Phone message failed:', err.message)); },
    onPhone: (_phoneId, reply) => { Promise.resolve(remoteServer.greetPhone(reply)).catch(err => console.warn('[Cloud] Phone greeting failed:', err.message)); },
    onSync: () => sync.nudge(),
    onHook: (workflowId, payload) => { Promise.resolve(remoteServer.triggerWebhook(workflowId, payload)).catch(err => console.warn('[Cloud] Webhook failed:', err.message)); },
    onPeer: (from, payload) => peers.receive(from, payload),
    onState: ({ online, devices }) => { peers.present(computersOf({ online, devices })); remoteServer.setExternalTransport(online ? link : null); account.changed(); },
    onRefused: reason => { account.refused(reason).catch(err => console.warn('[Cloud]', err.message)); },
  });
  buildPeers();
  account = createCloudAccount({
    file: path.join(dataDir, 'cloud-account.json'),
    secrets,
    hostedServer: HOSTED_SERVER,
    device: { name: os.hostname().replace(/\.local$/, ''), platform: process.platform },
    openBrowser: url => shell.openExternal(url),
    sync,
    link: { start: options => link.start(options), stop() { link.stop(); peers.present([]); }, state: () => link.state() },
    onChange: state => notify('cloud:changed', state),
  });
}

/** Errors cross IPC as data: Electron would keep the message and lose the code. */
const answer = run => async (_event, ...args) => {
  try { return { ok: true, result: await run(...args) }; }
  catch (err) {
    if (!err.code) console.error('[Cloud]', err);
    return { ok: false, code: err.code || 'failed', error: err.message };
  }
};

async function chooseFolder(title) {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow || BrowserWindow.getFocusedWindow(), { title, properties: ['openDirectory', 'createDirectory'] });
  return canceled ? null : filePaths[0];
}
/** The folder is now a project of this user, so the renderer may read it. */
async function place(id, folder) {
  await sources.placeProject(id, folder);
  require('../utils/rendererSecurity').grant(folder);
  notify('cloud:applied', ['project']);
  sync.sync();
}

function registerCloudHandlers() {
  if (!account) build();

  ipcMain.handle('cloud:state', answer(() => account.state()));
  ipcMain.handle('cloud:sign-in', answer(async address => { sendFeaturePing('cloud:connect'); return account.signIn(address); }));
  ipcMain.handle('cloud:cancel-sign-in', answer(() => account.cancelSignIn()));
  ipcMain.handle('cloud:sign-in-with-link', answer(text => account.signInWithLink(text)));
  ipcMain.handle('cloud:enter-recovery-key', answer(text => account.enterRecoveryKey(text)));
  ipcMain.handle('cloud:recovery-key', answer(() => account.recoveryKey()));
  ipcMain.handle('cloud:device-link', answer(() => account.createDeviceLink()));
  ipcMain.handle('cloud:sign-out', answer(() => account.signOut()));
  ipcMain.handle('cloud:remove-device', answer(id => account.removeDevice(String(id))));
  ipcMain.handle('cloud:delete-account', answer(password => account.deleteAccount(String(password))));
  ipcMain.handle('cloud:billing', answer(() => account.manageBilling()));
  ipcMain.handle('cloud:refresh', answer(() => account.refresh()));
  ipcMain.handle('cloud:set-paused', answer(paused => account.setPaused(paused)));

  ipcMain.handle('cloud:sync-now', answer(() => sync.sync()));
  ipcMain.handle('cloud:settle-deletion', answer(({ type, everywhere }) => sync.settleDeletion(String(type), everywhere === true)));
  ipcMain.handle('cloud:history', answer(() => sync.history()));
  ipcMain.handle('cloud:restore', answer(n => sync.restore(Number(n))));

  ipcMain.handle('cloud:projects-elsewhere', answer(() => sources.listElsewhere()));
  ipcMain.handle('cloud:hide-project', answer(id => sources.hideProject(String(id))));
  ipcMain.handle('cloud:locate-project', answer(async id => {
    const folder = await chooseFolder();
    if (!folder) return { cancelled: true };
    await place(String(id), folder);
    return { path: folder };
  }));
  ipcMain.handle('cloud:clone-project', answer(async id => {
    const project = (await sources.listElsewhere()).find(entry => entry.id === id);
    // The address was written on another computer: only what the New project
    // dialog accepts, and the GitHub token for GitHub alone.
    if (!project?.gitRemote || !/^(https:\/\/|git@[\w.-]+:)/i.test(project.gitRemote)) throw new Error('This project has no repository to clone');
    const parent = await chooseFolder();
    if (!parent) return { cancelled: true };
    const name = project.gitRemote.replace(/\/+$/, '').split(/[/:\\]/).pop().replace(/\.git$/, '').replace(/[^\w.-]/g, '-').replace(/^\.+/, '') || 'project';
    const target = path.join(parent, name);
    if (fs.existsSync(target)) throw Object.assign(new Error('A folder with this name is already there'), { code: 'EXISTS' });
    const github = require('../services/GitHubAuthService');
    const token = project.gitRemote.startsWith('https://') && github.parseGitHubRemote(project.gitRemote) ? await github.getTokenForGit() : null;
    const result = await require('../utils/git').gitClone(project.gitRemote, target, { token });
    if (!result.success) throw new Error(result.error);
    await place(project.id, target);
    return { path: target };
  }));

  ipcMain.handle('cloud:set-drivable', answer(async allowed => { await account.setDrivable(allowed === true); host.allowedChanged(); }));

  // The user's other computers. Which one may do what is decided over there.
  ipcMain.handle('peer:up', answer(() => computersOf(link.state()).map(device => device.id).filter(id => peers.up(id))));
  ipcMain.handle('peer:request', answer(({ deviceId, op, args }) => peers.request(String(deviceId), String(op), args)));
  ipcMain.on('peer:tabs', (_event, tabs) => host.setTabs(tabs));
  ipcMain.on('peer:command-done', (_event, { id, ok, result, code, error } = {}) => {
    const waiting = commands.get(id);
    if (!waiting) return;
    commands.delete(id); clearTimeout(waiting.timer);
    if (ok) waiting.resolve(result); else waiting.reject(Object.assign(new Error(error || 'Refused'), { code: code || 'failed' }));
  });

  ipcMain.on('cloud:settings-applied', (_event, id) => {
    const waiting = applying.get(id);
    if (!waiting) return;
    applying.delete(id); clearTimeout(waiting.timer); waiting.resolve();
  });
  // The renderer says when it can apply settings and draw a state.
  ipcMain.handle('cloud:ready', async (_event, legacyServer) => {
    if (typeof legacyServer === 'string' && legacyServer) await account.legacyServer(legacyServer);
    account.resume().catch(err => console.error('[Cloud] Could not resume the account:', err.message));
  });
}

function setCloudMainWindow(win) { mainWindow = win; }
/** Back from sleep the socket is dead and nobody noticed: look again now. */
function resumeCloud() { if (sync && account?.state().phase === 'ready') sync.nudge(); }

module.exports = { registerCloudHandlers, setCloudMainWindow, resumeCloud };
