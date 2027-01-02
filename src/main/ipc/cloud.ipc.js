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
const { createProjectOperations } = require('../services/peerProjects');
const { createPhoneGuests } = require('../services/PhoneGuests');
const { createPhoneNotices } = require('../services/PhoneNotices');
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
let host = null; // what they, and the user's phones, may ask of it
let phones = null; // the phones connected now
let notices = null; // what they are told while the page is closed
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

const readJson = async name => JSON.parse(await fs.promises.readFile(path.join(dataDir, name), 'utf8'));
const readSettings = () => readJson('settings.json').catch(() => ({}));
async function readProjects() {
  // The remote tag is a label: a phone shows where a project lives, nothing else.
  return (await readJson('projects.json')).projects || [];
}

/** This computer, for a phone that just arrived. */
async function describeComputer() {
  const settings = await readSettings();
  const { modelTier, matchModel } = require('../../shared/model-options');
  const { modeFromSetting, PERMISSION_MODE_IDS } = require('../../shared/permission-modes');
  const catalog = await require('../services/ModelCatalogService').getCatalog().catch(() => ({ primary: [], legacy: [] }));
  const row = older => model => ({
    value: model.value, name: model.displayName, older,
    premium: modelTier(model) === 'premium', efforts: model.supportsEffort === false ? [] : model.supportedEffortLevels || null,
  });
  const usage = require('../services/UsageService').getUsageData();
  const stored = await readJson('projects.json').catch(() => ({}));
  // As the desktop's own picker starts: the stored model, else the one the CLI recommends.
  const all = [...catalog.primary, ...catalog.legacy], model = matchModel(all, settings.chatModel) || matchModel(all, catalog.recommended) || catalog.primary[0];
  return {
    computer: os.hostname().replace(/\.local$/, ''),
    accent: settings.accentColor || null,
    models: [...catalog.primary.map(row(false)), ...catalog.legacy.map(row(true))],
    modes: PERMISSION_MODE_IDS,
    defaults: { model: model?.value || null, effort: settings.effortLevel || null, mode: modeFromSetting(settings.executionMode) },
    folders: (stored.folders || []).map(({ id, name, parentId, color }) => ({ id, name, parentId: parentId || null, color: color || null })),
    usage: (usage?.data?.buckets || []).map(({ id, type, label, utilization, resetsAt }) => ({ id, type, label, utilization, resetsAt })),
    push: notices.publicKey,
  };
}

/** A computer may only drive this one if the user said so here. A phone was linked for that. */
const isComputer = guest => guest.startsWith('pc:');
const mayDrive = guest => !isComputer(guest) || (account.state().phase === 'ready' && account.state().drivable);

function isAway() {
  if (require('../services/AwayService').isAway()) return true;
  try { return require('electron').powerMonitor.getSystemIdleState(60) !== 'active'; } catch { return false; }
}

/** An image as a phone shows it in the conversation. One Electron cannot read goes as it is. */
const THUMB_PX = 900;
function shrinkImage(image) {
  const small = require('electron').nativeImage.createFromBuffer(Buffer.from(image.base64, 'base64'));
  const { width, height } = small.getSize();
  if (!width || image.base64.length < 120_000) return image;
  const ratio = Math.min(1, THUMB_PX / Math.max(width, height));
  const jpeg = small.resize({ width: Math.max(1, Math.round(width * ratio)), quality: 'good' }).toJPEG(80);
  return jpeg.length ? { base64: jpeg.toString('base64'), mediaType: 'image/jpeg' } : image;
}

function buildPeers() {
  const chat = require('../services/ChatService');
  // Lazily: claude.ipc is large, and most launches never need it from here.
  const history = () => require('./claude.ipc');
  host = createPeerHost({
    chat,
    readHistory: (...args) => history().loadSessionHistory(...args),
    readToolOutput: (...args) => history().loadToolResultOutput(...args),
    readImage: (...args) => history().loadHistoryImage(...args),
    readSubagent: (...args) => history().loadSubagentHistory(...args),
    shrinkImage,
    projects: async () => (await readProjects()).map(({ id, name, color, icon, folderId, remote }) => ({ id, name, color: color || null, icon: icon || null, folderId: folderId || null, host: remote?.hostLabel || null })),
    about: describeComputer,
    operations: {
      ...createProjectOperations({
        async projectOf(id) {
          const project = (await readProjects()).find(entry => entry.id === id);
          if (!project) throw Object.assign(new Error('This project is not on that computer'), { code: 'no-project' });
          return project;
        },
        git: require('../utils/git'),
        sessionsOf: projectPath => history().getClaudeSessions(projectPath),
        proposeMessage: async (projectPath, files) => require('./git.ipc').proposeCommitMessage(projectPath, files, { useAi: (await readSettings()).aiCommitMessages !== false }),
        command: commandTab,
        openSessions: () => host.openSessions(),
      }),
      subscribe: async (guest, args) => notices.subscribe(guest, args),
      unsubscribe: async guest => notices.unsubscribe(guest),
      visible: async (guest, { on }) => notices.visible(guest, on === true),
    },
    command: commandTab,
    emit: (guest, ev, data) => (isComputer(guest) ? peers.emit(guest.slice(3), ev, data) : phones.emit(guest, ev, data)),
    guests: () => [...peers.guests().map(id => `pc:${id}`), ...phones.guests()],
    isAllowed: mayDrive,
    onTabs: tabs => notices.update(tabs),
  });
  notices = createPhoneNotices({ file: path.join(dataDir, 'phone-push.json'), isAway, computer: os.hostname() });
  require('../services/AwayService').setOnPhone(() => notices.watched);
  phones = createPhoneGuests({
    request: (guest, op, args) => host.request(guest, op, args),
    about: describeComputer,
    onGone(guest) { host.gone(guest); notices.gone(guest); },
  });
  require('../services/RemoteServer').setPhones(phones);
  peers = createPeerLink({
    transmit: (to, payload) => link.sendPeer(to, payload),
    onRequest: (id, op, args) => host.request(`pc:${id}`, op, args),
    onEvent: (deviceId, ev, data) => notify('peer:event', { deviceId, ev, data }),
    onUp: deviceId => notify('peer:event', { deviceId, ev: 'up' }),
    onDown: deviceId => notify('peer:event', { deviceId, ev: 'down' }),
    onGone: id => host.gone(`pc:${id}`),
  });
  host.start();
}
const computersOf = ({ online, devices }) => (online ? devices.filter(device => device.kind === 'desktop') : []);

function build() {
  const knowledge = require('../services/KnowledgeService');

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
    onMessage: (phoneId, message, reply) => { phones.message(`phone:${phoneId}`, message, reply).catch(err => console.warn('[Cloud] Phone message failed:', err.message)); },
    onPhone: (phoneId, reply) => { phones.connected(`phone:${phoneId}`, reply).catch(err => console.warn('[Cloud] Phone greeting failed:', err.message)); },
    onPhoneGone: phoneId => phones.gone(`phone:${phoneId}`),
    onSync: () => sync.nudge(),
    onHook: (workflowId, payload) => { triggerWebhook(workflowId, payload).catch(err => console.warn('[Cloud] Webhook failed:', err.message)); },
    onPeer: (from, payload) => peers.receive(from, payload),
    onState: ({ online, devices }) => { peers.present(computersOf({ online, devices })); account.changed(); },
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
    link: {
      start(options) { notices.setKey(options.key); link.start(options); },
      stop() { link.stop(); peers.present([]); notices.setKey(null); },
      state: () => link.state(),
    },
    onChange(state) {
      if (state.phase === 'ready' && state.details?.devices) notices.keepOnly(state.details.devices.filter(device => device.kind === 'phone').map(device => `phone:${device.id}`));
      notify('cloud:changed', state);
    },
  });
}

/** From the workflow's own address on the account's server. Only one that starts on a webhook. */
async function triggerWebhook(workflowId, payload) {
  const workflows = require('../services/WorkflowService');
  const workflow = await workflows.getWorkflow(workflowId);
  if (workflow?.trigger?.type !== 'webhook') { console.warn(`[Cloud] Webhook for ${workflowId}: no such workflow, or it does not start on a webhook`); return; }
  await workflows.trigger(workflowId, { source: 'webhook', triggerData: { source: 'webhook', payload: payload || {}, triggeredAt: new Date().toISOString() } });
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
