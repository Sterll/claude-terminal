/**
 * Settings → Voice: how dictation turns speech into text.
 *
 * Two engines. Local runs Whisper on this machine's GPU: a model is downloaded
 * once on request (main verifies it, see VoiceModelService), nothing leaves the
 * machine and nothing is billed. Groq uses the user's own API key, kept in the
 * OS credential store; the key is typed here, handed to main once, and only
 * ever comes back masked.
 *
 * Mounted by SettingsPanel into `#voice-settings-root`, and saves its own
 * fields, like terminalShellSettings.
 */

'use strict';

const { t } = require('../../i18n');
const { escapeHtml } = require('../../utils');
const settingsStore = require('../../state/settings.state');
const { LOCAL_VOICE_MODELS, DEFAULT_LOCAL_VOICE_MODEL } = require('../../../shared/voice-models');

const GROQ_KEYS_URL = 'https://console.groq.com/keys';
const LANGUAGES = ['app', 'auto', 'fr', 'en', 'es', 'pt', 'id', 'zh', 'de', 'it'];

function formatSize(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

function optionHtml(value, label, selected) {
  return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}

function shortcutLabel(settings) {
  const key = settings.globalShortcuts?.globalPushToTalk;
  return key ? key.split('+').join(' + ') : '';
}

/** One row per local model: what it is, and the one action that applies now. */
function modelRowHtml(row, selectedId, supported) {
  const meta = LOCAL_VOICE_MODELS[row.id];
  const name = t(`voice.settings.models.${row.id}.name`);
  const desc = t(`voice.settings.models.${row.id}.desc`);
  let action;
  let stateText;
  if (row.downloading) {
    const pct = row.downloading.total ? Math.floor((row.downloading.received / row.downloading.total) * 100) : 0;
    stateText = t('voice.settings.downloading', { percent: pct });
    action = `<button type="button" class="btn-sm btn-secondary voice-model-cancel">${escapeHtml(t('voice.settings.cancel'))}</button>`;
  } else if (row.installed) {
    stateText = t('voice.settings.installed', { size: formatSize(row.totalBytes) });
    action = `<button type="button" class="btn-sm btn-outline-danger voice-model-remove">${escapeHtml(t('voice.settings.remove'))}</button>`;
  } else {
    stateText = t('voice.settings.notInstalled', { size: formatSize(row.totalBytes) });
    action = `<button type="button" class="btn-sm btn-primary voice-model-download"${supported ? '' : ' disabled'}>${escapeHtml(t('voice.settings.download'))}</button>`;
  }
  const progress = row.downloading && row.downloading.total
    ? `<div class="voice-model-progress"><span style="width:${((row.downloading.received / row.downloading.total) * 100).toFixed(1)}%"></span></div>`
    : '';
  return `
    <div class="voice-model" data-model-id="${escapeHtml(row.id)}" data-installed="${row.installed ? 'true' : 'false'}">
      <label class="voice-model-pick">
        <input type="radio" name="voice-local-model" value="${escapeHtml(row.id)}"${row.id === selectedId ? ' checked' : ''}${meta ? '' : ' disabled'}>
        <span class="voice-model-info">
          <span class="voice-model-name">${escapeHtml(name)}</span>
          <span class="voice-model-desc">${escapeHtml(desc)}</span>
          <span class="voice-model-state">${escapeHtml(stateText)}</span>
        </span>
      </label>
      ${action}
      ${progress}
    </div>`;
}

function render({ settings, support, models, groq, groqModels }) {
  const engine = settings.voiceEngine === 'groq' ? 'groq' : 'local';
  const selectedModel = settings.voiceLocalModel || DEFAULT_LOCAL_VOICE_MODEL;
  const supportText = support.ok ? t('voice.settings.gpuReady') : t(`voice.settings.gpu.${support.reason || 'no-webgpu'}`);
  const shortcut = shortcutLabel(settings);

  return `
    <div class="settings-group-title">${escapeHtml(t('voice.settings.title'))}</div>
    <p class="voice-settings-intro">${escapeHtml(t('voice.settings.intro'))}</p>
    <div class="settings-card voice-settings">
      <div class="settings-row">
        <div class="settings-label">
          <div id="voice-engine-label">${escapeHtml(t('voice.settings.engine'))}</div>
          <div class="settings-desc">${escapeHtml(t('voice.settings.engineDesc'))}</div>
        </div>
        <select class="settings-select" id="voice-engine" aria-labelledby="voice-engine-label">
          ${optionHtml('local', t('voice.settings.engineLocal'), engine === 'local')}
          ${optionHtml('groq', t('voice.settings.engineGroq'), engine === 'groq')}
        </select>
      </div>

      <div class="voice-engine-panel" data-engine="local"${engine === 'local' ? '' : ' hidden'}>
        <div class="voice-gpu ${support.ok ? 'ok' : 'unsupported'}">${escapeHtml(supportText)}</div>
        <div class="voice-models">
          ${models.map((row) => modelRowHtml(row, selectedModel, support.ok)).join('')}
        </div>
        <div class="voice-status" role="status" aria-live="polite"></div>
      </div>

      <div class="voice-engine-panel" data-engine="groq"${engine === 'groq' ? '' : ' hidden'}>
        <div class="settings-row">
          <div class="settings-label">
            <div>${escapeHtml(t('voice.settings.groqKey'))}</div>
            <div class="settings-desc">${groq.hasKey
              ? escapeHtml(t('voice.settings.groqKeySaved', { key: groq.masked || '••••' }))
              : `${escapeHtml(t('voice.settings.groqKeyDesc'))} <a href="#" class="voice-groq-link">${escapeHtml(t('voice.settings.groqKeyLink'))}</a>`}</div>
          </div>
          ${groq.hasKey ? `
            <span class="voice-inline">
              <button type="button" class="btn-sm btn-secondary voice-groq-test">${escapeHtml(t('voice.settings.test'))}</button>
              <button type="button" class="btn-sm btn-outline-danger voice-groq-clear">${escapeHtml(t('voice.settings.remove'))}</button>
            </span>` : `
            <span class="voice-inline">
              <input type="password" class="settings-input-sm voice-groq-input" autocomplete="off" spellcheck="false" placeholder="gsk_…" aria-label="${escapeHtml(t('voice.settings.groqKey'))}">
              <button type="button" class="btn-sm btn-primary voice-groq-save">${escapeHtml(t('voice.settings.save'))}</button>
            </span>`}
        </div>
        <div class="settings-row">
          <div class="settings-label">
            <div id="voice-groq-model-label">${escapeHtml(t('voice.settings.groqModel'))}</div>
          </div>
          <select class="settings-select" id="voice-groq-model" aria-labelledby="voice-groq-model-label">
            ${groqModels.map((m) => optionHtml(m.id, `${m.id} (${m.label})`, (settings.voiceGroqModel || 'whisper-large-v3-turbo') === m.id)).join('')}
          </select>
        </div>
        <div class="voice-status voice-groq-status" role="status" aria-live="polite"></div>
      </div>

      <div class="settings-row">
        <div class="settings-label">
          <div id="voice-language-label">${escapeHtml(t('voice.settings.language'))}</div>
          <div class="settings-desc">${escapeHtml(t('voice.settings.languageDesc'))}</div>
        </div>
        <select class="settings-select" id="voice-language" aria-labelledby="voice-language-label">
          ${LANGUAGES.map((code) => optionHtml(code, t(`voice.settings.languages.${code}`), (settings.voiceLanguage || 'app') === code)).join('')}
        </select>
      </div>

      <div class="settings-row">
        <div class="settings-label">
          <div>${escapeHtml(t('voice.settings.shortcut'))}</div>
          <div class="settings-desc">${escapeHtml(shortcut ? t('voice.settings.shortcutSet', { key: shortcut }) : t('voice.settings.shortcutUnset'))}</div>
        </div>
        <button type="button" class="btn-sm btn-secondary voice-shortcut-edit">${escapeHtml(t('voice.settings.shortcutEdit'))}</button>
      </div>
    </div>`;
}

/**
 * @param {HTMLElement} root
 * @param {Object} deps
 * @param {Object} deps.api - window.electron_api
 * @param {() => Promise<{ok: boolean, reason?: string}>} [deps.checkSupport] - injected by tests
 */
let currentMount = null;

async function mountVoiceSettings(root, { api, checkSupport } = {}) {
  if (!root || !api?.voice) return { destroy() {} };
  // The settings panel rebuilds its DOM on every open: one live mount at a
  // time, or each open would add a progress listener.
  currentMount?.destroy();
  const probe = checkSupport || (() => require('../../services/voice/LocalWhisperEngine').checkSupport());

  let support = { ok: false, reason: 'no-webgpu' };
  let models = [];
  let groq = { hasKey: false };
  let groqModels = [];
  let destroyed = false;

  async function load() {
    const [s, status, key, list] = await Promise.all([
      probe().catch(() => ({ ok: false, reason: 'no-webgpu' })),
      api.voice.localStatus().catch(() => null),
      api.voice.hasKey().catch(() => null),
      api.voice.models().catch(() => null),
    ]);
    support = s;
    models = status?.models || [];
    groq = { hasKey: !!key?.hasKey, masked: key?.masked || null };
    groqModels = list?.models || [];
  }

  function paint(statusMessage = '', statusSelector = '.voice-engine-panel[data-engine="local"] .voice-status') {
    if (destroyed || !root.isConnected) return;
    root.innerHTML = render({ settings: settingsStore.getSettings(), support, models, groq, groqModels });
    if (statusMessage) {
      const el = root.querySelector(statusSelector);
      if (el) el.textContent = statusMessage;
    }
    wire();
  }

  async function refreshStatus() {
    const status = await api.voice.localStatus().catch(() => null);
    if (status?.models) models = status.models;
  }

  function wire() {
    const $ = (sel) => root.querySelector(sel);

    $('#voice-engine').addEventListener('change', (e) => {
      settingsStore.updateSettings({ voiceEngine: e.target.value });
      paint();
    });
    $('#voice-language').addEventListener('change', (e) => {
      settingsStore.updateSettings({ voiceLanguage: e.target.value });
    });
    $('#voice-groq-model')?.addEventListener('change', (e) => {
      settingsStore.updateSettings({ voiceGroqModel: e.target.value });
    });
    for (const radio of root.querySelectorAll('input[name="voice-local-model"]')) {
      radio.addEventListener('change', () => settingsStore.updateSettings({ voiceLocalModel: radio.value }));
    }

    for (const row of root.querySelectorAll('.voice-model')) {
      const id = row.dataset.modelId;
      row.querySelector('.voice-model-download')?.addEventListener('click', async () => {
        // Downloading a model means wanting to use it.
        settingsStore.updateSettings({ voiceLocalModel: id, voiceEngine: 'local' });
        const pending = api.voice.localDownload(id);
        await refreshStatus();
        paint();
        const res = await pending;
        await refreshStatus();
        paint(res.ok ? t('voice.settings.downloadDone') : (res.cancelled ? '' : t('voice.settings.downloadFailed', { error: res.error || '' })));
      });
      row.querySelector('.voice-model-cancel')?.addEventListener('click', async () => {
        await api.voice.localCancel(id);
      });
      row.querySelector('.voice-model-remove')?.addEventListener('click', async () => {
        const res = await api.voice.localRemove(id);
        // Its GPU memory too, if it was the one loaded.
        try { require('../../services/voice/LocalWhisperEngine').unload(); } catch { /* not loaded */ }
        await refreshStatus();
        paint(res.ok ? '' : res.error);
      });
    }

    $('.voice-groq-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      api.dialog?.openExternal?.(GROQ_KEYS_URL);
    });
    const groqStatus = '.voice-groq-status';
    $('.voice-groq-save')?.addEventListener('click', async () => {
      const input = $('.voice-groq-input');
      const key = input.value.trim();
      // Out of the DOM whatever happens next.
      input.value = '';
      if (!key) return;
      const statusEl = $(groqStatus);
      statusEl.textContent = t('voice.settings.testing');
      const test = await api.voice.testKey(key);
      if (!test?.ok) {
        statusEl.textContent = t('voice.settings.keyRejected', { error: test?.error || '' });
        return;
      }
      const saved = await api.voice.setKey(key);
      groq = { hasKey: !!saved?.ok, masked: saved?.masked || null };
      if (saved?.ok) settingsStore.updateSettings({ voiceEngine: 'groq' });
      paint(saved?.ok ? t('voice.settings.keySaved') : (saved?.error || ''), groqStatus);
    });
    $('.voice-groq-test')?.addEventListener('click', async () => {
      const statusEl = $(groqStatus);
      statusEl.textContent = t('voice.settings.testing');
      const res = await api.voice.testKey();
      statusEl.textContent = res?.ok ? t('voice.settings.keyWorks') : t('voice.settings.keyRejected', { error: res?.error || '' });
    });
    $('.voice-groq-clear')?.addEventListener('click', async () => {
      await api.voice.clearKey();
      groq = { hasKey: false };
      paint();
    });

    $('.voice-shortcut-edit').addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('ct-open-settings', { detail: { tab: 'shortcuts' } }));
    });
  }

  // Download progress is pushed by main; repaint only the bar and the line.
  const offProgress = api.voice.onLocalProgress?.((p) => {
    const row = models.find((m) => m.id === p.id);
    if (row) row.downloading = { received: p.received, total: p.total };
    const el = root.querySelector(`.voice-model[data-model-id="${CSS.escape(p.id)}"]`);
    if (!el) return;
    const pct = p.total ? (p.received / p.total) * 100 : 0;
    const bar = el.querySelector('.voice-model-progress span');
    if (bar) bar.style.width = `${pct.toFixed(1)}%`;
    const state = el.querySelector('.voice-model-state');
    if (state) state.textContent = t('voice.settings.downloading', { percent: Math.floor(pct) });
  });

  const mount = {
    destroy() {
      destroyed = true;
      if (typeof offProgress === 'function') offProgress();
      if (currentMount === mount) currentMount = null;
    },
  };
  currentMount = mount;

  await load();
  paint();
  return mount;
}

module.exports = { mountVoiceSettings, formatSize };
