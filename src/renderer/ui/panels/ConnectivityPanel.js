/**
 * ConnectivityPanel
 * Unified "Connectivity" tab: merges Local Wi-Fi (RemotePanel), the
 * self-hosted relay (CloudPanel) and claude.ai (ClaudeRemotePanel) into a
 * single panel with sub-tabs.
 *
 * The relay's sub-tab used to read "Cloud", which users took for Claude's own
 * cloud: someone whose sessions live on claude.ai/code went there to find
 * them. It now says "Relay", and claude.ai/code sessions are under claude.ai.
 */

const { t } = require('../../i18n');
const RemotePanel = require('./RemotePanel');
const CloudPanel = require('./CloudPanel');
const ClaudeRemotePanel = require('./ClaudeRemotePanel');

let _activeSubTab = 'cloud'; // default sub-tab

function buildHtml(settings) {
  return `
    <div class="cn-panel">
      <!-- Sub-tab bar -->
      <div class="cn-tab-bar">
        <button class="cn-tab ${_activeSubTab === 'local' ? 'active' : ''}" data-cn-tab="local">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M5 12.55a11 11 0 0 1 14.08 0"/>
            <path d="M1.42 9a16 16 0 0 1 21.16 0"/>
            <path d="M8.53 16.11a6 6 0 0 1 6.95 0"/>
            <line x1="12" y1="20" x2="12.01" y2="20"/>
          </svg>
          <span>${t('connectivity.localTab', 'Local')}</span>
        </button>
        <button class="cn-tab ${_activeSubTab === 'cloud' ? 'active' : ''}" data-cn-tab="cloud">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>
          </svg>
          <span>${t('connectivity.cloudTab')}</span>
        </button>
        <button class="cn-tab ${_activeSubTab === 'claude' ? 'active' : ''}" data-cn-tab="claude">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="5" y="2" width="14" height="20" rx="2"/>
            <line x1="12" y1="18" x2="12.01" y2="18"/>
          </svg>
          <span>${t('connectivity.claudeTab', 'claude.ai')}</span>
        </button>
      </div>

      <!-- Sub-tab content -->
      <div class="cn-content">
        <div class="cn-sub-panel ${_activeSubTab === 'local' ? 'active' : ''}" data-cn-panel="local">
          <div class="cn-sub-panel-inner cn-local-content">
            ${RemotePanel.buildHtml(settings)}
          </div>
        </div>
        <div class="cn-sub-panel ${_activeSubTab === 'cloud' ? 'active' : ''}" data-cn-panel="cloud">
          <div class="cn-sub-panel-inner">
            ${CloudPanel.buildHtml(settings)}
          </div>
        </div>
        <div class="cn-sub-panel ${_activeSubTab === 'claude' ? 'active' : ''}" data-cn-panel="claude">
          <div class="cn-sub-panel-inner">
            ${ClaudeRemotePanel.buildHtml(settings)}
          </div>
        </div>
      </div>
    </div>
  `;
}

function setupHandlers(context) {
  // Wire sub-tab switching
  const tabBtns = document.querySelectorAll('.cn-tab[data-cn-tab]');
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.cnTab;
      _activeSubTab = target;

      // Update tab active state
      tabBtns.forEach(b => b.classList.toggle('active', b.dataset.cnTab === target));

      // Update panel visibility
      document.querySelectorAll('.cn-sub-panel[data-cn-panel]').forEach(panel => {
        panel.classList.toggle('active', panel.dataset.cnPanel === target);
      });

      // The mirror count and the last error go stale while the tab is hidden.
      if (target === 'claude') {
        ClaudeRemotePanel.refresh();
        ClaudeRemotePanel.refreshCloudSessions();
      }
    });
  });

  // Setup the sub-panels
  RemotePanel.setupHandlers(context);
  CloudPanel.setupHandlers(context);
  ClaudeRemotePanel.setupHandlers(context);
  // The claude.ai/code list is a network read with the account's token: only
  // when its sub-tab is the one showing.
  if (_activeSubTab === 'claude') ClaudeRemotePanel.refreshCloudSessions();
}

function cleanup() {
  CloudPanel.cleanup();
  ClaudeRemotePanel.cleanup();
}

function openCloudConflicts() {
  _activeSubTab = 'cloud';
  document.querySelector('.nav-tab[data-tab="connectivity"]')?.click();
  document.querySelector('[data-cn-tab="cloud"]')?.click();
  document.querySelector('#cp-conflicts')?.scrollIntoView?.({ block: 'center' });
}

/** Connectivity → claude.ai, scrolled to the claude.ai/code session list. */
function openClaudeSessions() {
  _activeSubTab = 'claude';
  document.querySelector('.nav-tab[data-tab="connectivity"]')?.click();
  document.querySelector('[data-cn-tab="claude"]')?.click();
  document.querySelector('#crp-cloud-section')?.scrollIntoView?.({ block: 'start' });
}

module.exports = { openCloudConflicts, openClaudeSessions, buildHtml, setupHandlers, cleanup };
