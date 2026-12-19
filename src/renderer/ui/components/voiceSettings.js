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

const CARET_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 10l5 5 5-5z"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

/**
 * The settings panel's own dropdown (`.settings-dropdown`), not a native
 * <select>: the native popup is drawn by the OS and clashes with the rest of
 * Settings. Wired here by wireDropdown(), since this card is mounted after the
 * panel wired its own.
 *
 * @param {string} id
 * @param {string} labelledBy
 * @param {Array<{value: string, label: string}>} options
 * @param {string} value
 */
function dropdownHtml(id, labelledBy, options, value) {
  const current = options.find((o) => o.value === value) || options[0] || { value: '', label: '' };
  const items = options.map((o) => `
    <div class="settings-dropdown-option${o.value === current.value ? ' selected' : ''}" role="option" aria-selected="${o.value === current.value}" data-value="${escapeHtml(o.value)}">
      <span class="dropdown-check">${CHECK_SVG}</span><span class="voice-dropdown-text">${escapeHtml(o.label)}</span>
    </div>`).join('');
  return `
    <div class="settings-dropdown voice-dropdown" id="${id}" data-value="${escapeHtml(current.value)}">
      <button type="button" class="settings-dropdown-trigger" aria-haspopup="listbox" aria-labelledby="${labelledBy}">
        <span class="voice-dropdown-text">${escapeHtml(current.label)}</span>${CARET_SVG}
      </button>
      <div class="settings-dropdown-menu" role="listbox">${items}</div>
    </div>`;
}

function wireDropdown(el, onChange) {
  if (!el) return;
  const trigger = el.querySelector('.settings-dropdown-trigger');
  const menu = el.querySelector('.settings-dropdown-menu');
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.settings-dropdown.open').forEach((d) => { if (d !== el) d.classList.remove('open'); });
    const opening = !el.classList.contains('open');
    el.classList.toggle('open', opening);
    if (opening) {
      const rect = trigger.getBoundingClientRect();
      menu.style.top = `${rect.bottom + 4}px`;
      menu.style.right = `${window.innerWidth - rect.right}px`;
      menu.style.minWidth = `${rect.width}px`;
    }
  });
  for (const opt of menu.querySelectorAll('.settings-dropdown-option')) {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      el.classList.remove('open');
      if (opt.dataset.value === el.dataset.value) return;
      el.dataset.value = opt.dataset.value;
      trigger.querySelector('.voice-dropdown-text').textContent = opt.textContent.trim();
      for (const o of menu.querySelectorAll('.settings-dropdown-option')) {
        o.classList.toggle('selected', o === opt);
        o.setAttribute('aria-selected', String(o === opt));
      }
      onChange(opt.dataset.value);
    });
  }
}

/** The microphones: the system default first, then each one by name. */
function micOptions(mics) {
  return [
    { value: '', label: t('voice.settings.micDefault') },
    ...mics.map((m, i) => ({ value: m.deviceId, label: m.label || t('voice.settings.micUnnamed', { n: i + 1 }) })),
  ];
}

function micDropdownHtml(mics, selected) {
  const chosen = mics.some((m) => m.deviceId === selected) ? selected : '';
  return dropdownHtml('voice-mic', 'voice-mic-label', micOptions(mics), chosen);
}

function shortcutLabel(settings) {
  const key = settings.globalShortcuts?.globalPushToTalk;
  return key ? key.split('+').join(' + ') : '';
}

function shortcutKeysHtml(settings) {
  const key = settings.globalShortcuts?.globalPushToTalk;
  if (!key) return '';
  return `<span class="voice-keys">${key.split('+').map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join('<span class="voice-keys-plus">+</span>')}</span>`;
}

/** One card per local model: what it is, where it stands, the one action that applies. */
function modelCardHtml(row, selectedId, supported) {
  const meta = LOCAL_VOICE_MODELS[row.id];
  const name = t(`voice.settings.models.${row.id}.name`);
  const desc = t(`voice.settings.models.${row.id}.desc`);
  const pct = row.downloading?.total ? (row.downloading.received / row.downloading.total) * 100 : 0;
  let action;
  let stateText;
  let state;
  if (row.downloading) {
    state = 'downloading';
    stateText = t('voice.settings.downloading', { percent: Math.floor(pct) });
    action = `<button type="button" class="voice-btn voice-model-cancel">${escapeHtml(t('voice.settings.cancel'))}</button>`;
  } else if (row.installed) {
    state = 'installed';
    stateText = t('voice.settings.installed', { size: formatSize(row.totalBytes) });
    action = `<button type="button" class="voice-btn voice-btn-danger voice-model-remove">${escapeHtml(t('voice.settings.remove'))}</button>`;
  } else {
    state = 'missing';
    stateText = t('voice.settings.notInstalled', { size: formatSize(row.totalBytes) });
    action = `<button type="button" class="voice-btn voice-btn-primary voice-model-download"${supported ? '' : ' disabled'}>${escapeHtml(t('voice.settings.download'))}</button>`;
  }
  const selected = row.id === selectedId;
  return `
    <div class="voice-model${selected ? ' selected' : ''}" data-model-id="${escapeHtml(row.id)}" data-state="${state}" data-installed="${row.installed ? 'true' : 'false'}">
      <label class="voice-model-pick">
        <input type="radio" name="voice-local-model" value="${escapeHtml(row.id)}"${selected ? ' checked' : ''}${meta ? '' : ' disabled'}>
        <span class="voice-model-info">
          <span class="voice-model-name">${escapeHtml(name)}</span>
          <span class="voice-model-desc">${escapeHtml(desc)}</span>
        </span>
      </label>
      <div class="voice-model-foot">
        <span class="voice-model-state"><span class="voice-dot"></span><span class="voice-model-state-text">${escapeHtml(stateText)}</span></span>
        ${action}
      </div>
      <div class="voice-model-progress"${row.downloading ? '' : ' hidden'}><span style="width:${pct.toFixed(1)}%"></span></div>
    </div>`;
}

function render({ settings, support, models, groq, groqModels, mics }) {
  const engine = settings.voiceEngine === 'groq' ? 'groq' : 'local';
  const selectedModel = settings.voiceLocalModel || DEFAULT_LOCAL_VOICE_MODEL;
  const supportText = support.ok ? t('voice.settings.gpuReady') : t(`voice.settings.gpu.${support.reason || 'no-webgpu'}`);
  const shortcut = shortcutLabel(settings);
  const segment = (value, label) => `
    <button type="button" role="radio" class="voice-segment${engine === value ? ' active' : ''}" aria-checked="${engine === value}" data-engine="${value}">${escapeHtml(label)}</button>`;

  return `
    <div class="settings-group-title">${escapeHtml(t('voice.settings.title'))}</div>
    <p class="voice-settings-intro">${escapeHtml(t('voice.settings.intro'))}</p>
    <div class="settings-card voice-settings">
      <div class="settings-row">
        <div class="settings-label">
          <div id="voice-mic-label">${escapeHtml(t('voice.settings.mic'))}</div>
          <div class="settings-desc">${escapeHtml(t('voice.settings.micDesc'))}</div>
        </div>
        <span class="voice-inline">
          <span class="voice-mic-slot">${micDropdownHtml(mics, settings.voiceInputDevice || '')}</span>
          <button type="button" class="voice-btn voice-mic-test">${escapeHtml(t('voice.settings.micTest'))}</button>
        </span>
      </div>
      <div class="voice-mic-test-area">
        <div class="voice-mic-meter" hidden><span></span></div>
        <div class="voice-mic-status" role="status" aria-live="polite"></div>
      </div>
      <div class="settings-row">
        <div class="settings-label">
          <div id="voice-language-label">${escapeHtml(t('voice.settings.language'))}</div>
          <div class="settings-desc">${escapeHtml(t('voice.settings.languageDesc'))}</div>
        </div>
        ${dropdownHtml('voice-language', 'voice-language-label', LANGUAGES.map((code) => ({ value: code, label: t(`voice.settings.languages.${code}`) })), settings.voiceLanguage || 'app')}
      </div>
      <div class="settings-row">
        <div class="settings-label">
          <div>${escapeHtml(t('voice.settings.shortcut'))}</div>
          <div class="settings-desc">${escapeHtml(shortcut ? t('voice.settings.shortcutSet', { key: shortcut }) : t('voice.settings.shortcutUnset'))}</div>
        </div>
        <span class="voice-inline">
          ${shortcutKeysHtml(settings)}
          <button type="button" class="voice-btn voice-shortcut-edit">${escapeHtml(t('voice.settings.shortcutEdit'))}</button>
        </span>
      </div>
    </div>

    <div class="settings-group-title voice-subtitle">${escapeHtml(t('voice.settings.transcription'))}</div>
    <div class="settings-card voice-settings">
      <div class="settings-row">
        <div class="settings-label">
          <div id="voice-engine-label">${escapeHtml(t('voice.settings.engine'))}</div>
          <div class="settings-desc">${escapeHtml(t('voice.settings.engineDesc'))}</div>
        </div>
        <div class="voice-segmented" role="radiogroup" aria-labelledby="voice-engine-label">
          ${segment('local', t('voice.settings.engineLocal'))}
          ${segment('groq', t('voice.settings.engineGroq'))}
        </div>
      </div>

      <div class="voice-engine-panel" data-engine="local"${engine === 'local' ? '' : ' hidden'}>
        <div class="voice-gpu ${support.ok ? 'ok' : 'unsupported'}"><span class="voice-dot"></span>${escapeHtml(supportText)}</div>
        <div class="voice-models">
          ${models.map((row) => modelCardHtml(row, selectedModel, support.ok)).join('')}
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
              <button type="button" class="voice-btn voice-groq-test">${escapeHtml(t('voice.settings.test'))}</button>
              <button type="button" class="voice-btn voice-btn-danger voice-groq-clear">${escapeHtml(t('voice.settings.remove'))}</button>
            </span>` : `
            <span class="voice-inline">
              <input type="password" class="voice-groq-input" autocomplete="off" spellcheck="false" placeholder="gsk_…" aria-label="${escapeHtml(t('voice.settings.groqKey'))}">
              <button type="button" class="voice-btn voice-btn-primary voice-groq-save">${escapeHtml(t('voice.settings.save'))}</button>
            </span>`}
        </div>
        <div class="settings-row">
          <div class="settings-label">
            <div id="voice-groq-model-label">${escapeHtml(t('voice.settings.groqModel'))}</div>
          </div>
          ${dropdownHtml('voice-groq-model', 'voice-groq-model-label', groqModels.map((m) => ({ value: m.id, label: `${m.id} (${m.label})` })), settings.voiceGroqModel || 'whisper-large-v3-turbo')}
        </div>
        <div class="voice-status voice-groq-status" role="status" aria-live="polite"></div>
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
  let mics = [];
  let meter = null;
  let destroyed = false;
  const capture = () => require('../../services/VoiceCaptureService');

  async function load() {
    const [s, status, key, list, inputs] = await Promise.all([
      probe().catch(() => ({ ok: false, reason: 'no-webgpu' })),
      api.voice.localStatus().catch(() => null),
      api.voice.hasKey().catch(() => null),
      api.voice.models().catch(() => null),
      capture().listMicrophones().catch(() => []),
    ]);
    support = s;
    mics = inputs;
    models = status?.models || [];
    groq = { hasKey: !!key?.hasKey, masked: key?.masked || null };
    groqModels = list?.models || [];
  }

  function stopMeter() {
    meter?.stop();
    meter = null;
    const bar = root.querySelector('.voice-mic-meter');
    if (bar) bar.hidden = true;
    const btn = root.querySelector('.voice-mic-test');
    if (btn) {
      btn.textContent = t('voice.settings.micTest');
      btn.classList.remove('active');
    }
  }

  /**
   * Listen on the chosen mic and show its level, so the user sees which one
   * hears them. Nothing is recorded.
   */
  async function startMeter() {
    stopMeter();
    const $ = (sel) => root.querySelector(sel);
    const status = $('.voice-mic-status');
    const deviceId = settingsStore.getSettings().voiceInputDevice || null;
    let peak = 0;
    const startedAt = Date.now();
    let opened;
    try {
      opened = await capture().openLevelMeter(deviceId, (rms) => {
        peak = Math.max(peak, rms);
        const fill = root.querySelector('.voice-mic-meter span');
        if (fill) fill.style.width = `${Math.min(100, rms * 600).toFixed(1)}%`;
        if (status && Date.now() - startedAt > 1200) {
          status.textContent = peak >= 0.02 ? t('voice.settings.micHearing') : t('voice.settings.micSilent');
          status.dataset.state = peak >= 0.02 ? 'ok' : 'silent';
        }
      });
    } catch (err) {
      if (status) status.textContent = t('voice.settings.micFailed', { error: err?.message || err?.name || '' });
      return;
    }
    if (destroyed || !root.isConnected) {
      opened.stop();
      return;
    }
    meter = opened;
    $('.voice-mic-meter').hidden = false;
    $('.voice-mic-test').textContent = t('voice.settings.micStop');
    $('.voice-mic-test').classList.add('active');
    if (opened.fellBack && status) status.textContent = t('voice.micFellBack');
    // Names only come once the mic was opened: fill them in now.
    const named = await capture().listMicrophones().catch(() => null);
    if (named && named.some((m) => m.label) && !mics.some((m) => m.label)) {
      mics = named;
      const slot = $('.voice-mic-slot');
      if (slot) {
        slot.innerHTML = micDropdownHtml(mics, settingsStore.getSettings().voiceInputDevice || '');
        wireMicDropdown();
      }
    }
  }

  function wireMicDropdown() {
    wireDropdown(root.querySelector('#voice-mic'), (value) => {
      settingsStore.updateSettings({ voiceInputDevice: value });
      const status = root.querySelector('.voice-mic-status');
      if (status) { status.textContent = ''; delete status.dataset.state; }
      // A test running on the previous mic moves to the new one.
      if (meter) startMeter();
    });
  }

  function paint(statusMessage = '', statusSelector = '.voice-engine-panel[data-engine="local"] .voice-status') {
    if (destroyed || !root.isConnected) return;
    stopMeter();
    root.innerHTML = render({ settings: settingsStore.getSettings(), support, models, groq, groqModels, mics });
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

    for (const btn of root.querySelectorAll('.voice-segment')) {
      btn.addEventListener('click', () => {
        if (btn.classList.contains('active')) return;
        settingsStore.updateSettings({ voiceEngine: btn.dataset.engine });
        paint();
      });
    }
    wireMicDropdown();
    $('.voice-mic-test').addEventListener('click', () => {
      if (meter) stopMeter();
      else startMeter();
    });
    wireDropdown($('#voice-language'), (value) => settingsStore.updateSettings({ voiceLanguage: value }));
    wireDropdown($('#voice-groq-model'), (value) => settingsStore.updateSettings({ voiceGroqModel: value }));
    for (const radio of root.querySelectorAll('input[name="voice-local-model"]')) {
      radio.addEventListener('change', () => {
        settingsStore.updateSettings({ voiceLocalModel: radio.value });
        for (const card of root.querySelectorAll('.voice-model')) {
          card.classList.toggle('selected', card.dataset.modelId === radio.value);
        }
      });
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
    const track = el.querySelector('.voice-model-progress');
    if (track) track.hidden = false;
    const bar = el.querySelector('.voice-model-progress span');
    if (bar) bar.style.width = `${pct.toFixed(1)}%`;
    const state = el.querySelector('.voice-model-state-text');
    if (state) state.textContent = t('voice.settings.downloading', { percent: Math.floor(pct) });
  });

  const mount = {
    destroy() {
      destroyed = true;
      stopMeter();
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
