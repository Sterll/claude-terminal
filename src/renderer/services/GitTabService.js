/**
 * Git Tab Service
 * Handles the full Git tab: changes, history, pull requests, branches, stashes
 */

const api = window.electron_api;
const { projectsState, getProject, getFolder, getProjectIndex, getSetting } = require('../state');
const { escapeHtml } = require('../utils');
const { sanitizeColor } = require('../utils/color');
const { t } = require('../i18n');
const Toast = require('../ui/components/Toast');
const { showConfirm, createModal, showModal, closeModal } = require('../ui/components/Modal');
const { isRemoteProject } = require('../../shared/remote-capabilities');
const remotePathLib = require('../../shared/remote-path');
const nestedRepos = require('../utils/nestedRepos');
const { mountEmptyState } = require('../ui/components/EmptyState');
const { connectGitHub, connectButtonHtml, onGitHubAuthChanged } = require('../ui/components/GitHubConnectModal');

// ========== GIT ERROR MAPPER ==========

/**
 * t() with an explicit fallback: it returns the key path itself when a key is
 * missing, which would leak "gitTab.gitNotInstalled" into the UI. The main
 * process already sends an English sentence, so use that until the locale
 * files carry the key.
 */
function tOr(key, fallback) {
  const value = t(key);
  return (value && value !== key) ? value : fallback;
}

const GIT_ERROR_PATTERNS = [
  // Environment failures first - these are not "the repo says no", they are
  // "git could not run", and they must not be mistaken for a clean repo.
  { pattern: /spawn git ENOENT|git is not installed/i, key: 'gitErrors.gitNotInstalled' },
  { pattern: /git command timed out/i, key: 'gitErrors.gitTimedOut' },
  { pattern: /fatal: not a git repository/i, key: 'gitErrors.notARepo' },
  { pattern: /fatal: ref .+ is not a symbolic ref/i, key: 'gitErrors.notSymbolicRef' },
  { pattern: /error: pathspec .+ did not match any file/i, key: 'gitErrors.pathNotFound' },
  { pattern: /fatal: .+ is not a valid branch name/i, key: 'gitErrors.invalidBranchName' },
  { pattern: /error: your local changes .+ would be overwritten/i, key: 'gitErrors.localChangesOverwrite' },
  { pattern: /error: the branch .+ is not fully merged/i, key: 'gitErrors.branchNotMerged' },
  { pattern: /fatal: couldn't find remote ref/i, key: 'gitErrors.remoteRefNotFound' },
  { pattern: /fatal: '.*' does not appear to be a git repo/i, key: 'gitErrors.remoteNotFound' },
  { pattern: /fatal: authentication failed/i, key: 'gitErrors.authFailed' },
  { pattern: /fatal: unable to access/i, key: 'gitErrors.networkError' },
  { pattern: /fatal: could not read from remote/i, key: 'gitErrors.networkError' },
  { pattern: /error: failed to push some refs/i, key: 'gitErrors.pushRejected' },
  { pattern: /merge conflict/i, key: 'gitErrors.mergeConflict' },
  { pattern: /conflict.*merge/i, key: 'gitErrors.mergeConflict' },
  { pattern: /fatal: refusing to merge unrelated histories/i, key: 'gitErrors.unrelatedHistories' },
  { pattern: /fatal: cannot lock ref/i, key: 'gitErrors.lockFailed' },
  { pattern: /cannot remove a locked working tree/i, key: 'gitErrors.worktreeLocked' },
  { pattern: /already exists/i, key: 'gitErrors.alreadyExists' },
  { pattern: /nothing to commit/i, key: 'gitErrors.nothingToCommit' },
];

function friendlyGitError(rawError) {
  if (!rawError || typeof rawError !== 'string') return rawError || t('common.errorOccurred');
  for (const { pattern, key } of GIT_ERROR_PATTERNS) {
    if (pattern.test(rawError)) {
      const friendly = t(key);
      if (friendly && friendly !== key) return friendly;
    }
  }
  // Strip "fatal: " / "error: " prefixes for cleaner display
  return rawError.replace(/^(fatal|error):\s*/i, '');
}

// ========== "GIT COULD NOT RUN" STATE ==========

/**
 * The main process flags the two failures that are the environment's fault
 * (`gitUnavailable`) rather than the repository's. Without this, both render as
 * "this project is not a Git repository", which is how a machine with no git on
 * PATH ended up showing a healthy, empty repo.
 * @param {Object|null} payload - A git-info / git-status-detailed IPC payload
 * @returns {string|null} - Explanation to show, or null when git ran fine
 */
function gitUnavailableMessage(payload) {
  if (!payload || !payload.gitUnavailable) return null;
  if (payload.unavailableReason === 'enoent') {
    return tOr('gitTab.gitNotInstalled', payload.message || 'Git is not installed or not available on PATH');
  }
  if (payload.unavailableReason === 'timeout') {
    return tOr('gitTab.gitTimedOut', payload.message || 'Git command timed out');
  }
  return payload.message || null;
}

/** Where "Install Git" sends the user: the official page, which picks the OS. */
const GIT_DOWNLOAD_URL = 'https://git-scm.com/downloads';

/**
 * Empty-state markup for "git could not run", with the concrete reason, and a
 * way to install it when it is missing rather than slow.
 * @param {string} message
 * @param {string} [reason] - the payload's unavailableReason
 */
function gitUnavailableStateHtml(message, reason) {
  return `<div class="git-empty-state">
    <p>${escapeHtml(tOr('gitTab.gitUnavailable', 'Git could not run'))}</p>
    <p style="color:var(--text-secondary);font-size:var(--font-sm)">${escapeHtml(message)}</p>
    ${reason === 'enoent' ? `<button type="button" class="btn btn-primary btn-sm" data-git-install>${escapeHtml(t('gitTab.installGit'))}</button>` : ''}
  </div>`;
}

/**
 * True for a project folder git answered "not a repository" for, and nothing
 * else: not git missing, not a host that is away, not a folder that groups
 * repositories in its sub-folders (that one gets the repository switcher).
 */
function isPlainNotARepo(payload) {
  return Boolean(selectedProject && payload && payload.success === false
    && payload.error === 'Not a git repository' && !payload.reason && !payload.gitUnavailable
    && !(nestedReposData && nestedReposData.length));
}

/**
 * The Git tab of a folder that is not a repository: what the tab gives once it
 * is one, and `git init` on a click (on the host, for a remote project).
 */
function mountNotARepoState(container) {
  const project = selectedProject;
  const projectId = selectedProjectId;
  mountEmptyState(container, {
    id: 'git-not-a-repo',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="9" r="2.5"/><path d="M6 8.5v7"/><path d="M18 11.5c0 3-3 4-7.5 4.5"/></svg>',
    title: t('gitTab.notGitRepo'),
    // Its sub-folders may hold repositories nobody looked for: say so rather
    // than let "not a repository" read as the whole answer.
    purpose: nestedRepos.wasScanSkipped(projectId) ? t('emptyStates.git.nestedSkipped') : t('emptyStates.git.purpose'),
    action: {
      id: 'git-empty-init',
      label: t('emptyStates.git.action'),
      onClick: async (event) => {
        const btn = event?.currentTarget;
        if (btn) { btn.disabled = true; btn.classList.add('is-busy'); }
        try {
          await api.project.initGit({ projectPath: project.path });
          Toast.showToast({ type: 'success', title: t('emptyStates.git.done', { name: project.name || '' }) });
          if (selectedProjectId === projectId) await selectProjectById(projectId);
        } catch (e) {
          if (btn) { btn.disabled = false; btn.classList.remove('is-busy'); }
          Toast.showToast({ type: 'error', title: t('emptyStates.git.failed'), message: e?.message || String(e) });
        }
      },
    },
  });
}

function openGitDownload() {
  window.electron_api?.dialog?.openExternal(GIT_DOWNLOAD_URL);
}

/**
 * Say once, at startup, that git is missing: on a fresh install nothing else
 * would until the first project's Git tab came up empty. Local git only; a
 * remote project runs the host's own.
 *
 * @param {{ api?: Object, toast?: Function }} [deps]
 * @returns {Promise<boolean>} whether the warning was shown
 */
async function warnIfGitMissing({ api = window.electron_api, toast = (opts) => Toast.showToast(opts) } = {}) {
  if (typeof api?.git?.availability !== 'function') return false;
  let status;
  try {
    status = await api.git.availability();
  } catch (_) {
    return false;
  }
  // Only a missing binary: a timeout says the machine was busy, not that
  // anything needs installing.
  if (!status || status.available || status.reason !== 'enoent') return false;
  toast({
    type: 'warning',
    title: t('gitTab.gitMissingTitle'),
    message: t('gitTab.gitMissingToast'),
    action: t('gitTab.installGit'),
    duration: 20000,
    onAction: openGitDownload,
  });
  return true;
}

/**
 * git-file-diff / git-commit-detail resolve to a string on success and to
 * `{ error: true, message }` on failure - an empty diff must never be
 * confused with a diff that could not be produced.
 * @param {string|{error?: boolean, message?: string}} payload
 * @returns {{failed: boolean, text: string, message: string}}
 */
function readDiffPayload(payload) {
  if (payload && typeof payload === 'object' && payload.error) {
    return { failed: true, text: '', message: payload.message || '' };
  }
  return { failed: false, text: typeof payload === 'string' ? payload : '', message: '' };
}

/** Error-state markup for a diff pane that failed to load. */
function diffErrorHtml(message) {
  return `<div style="padding:16px">
    <p style="color:var(--danger)">${escapeHtml(tOr('gitTab.diffLoadFailed', 'Could not load the diff'))}</p>
    ${message ? `<p style="color:var(--text-secondary);font-size:var(--font-sm)">${escapeHtml(friendlyGitError(message))}</p>` : ''}
  </div>`;
}

// ========== INPUT MODAL HELPER ==========

function showGitInputModal({ title, placeholder = '', defaultValue = '' }) {
  return new Promise((resolve) => {
    const modal = createModal({
      id: 'git-input-modal',
      title,
      content: `<div style="padding: 4px 0">
        <input type="text" class="input" id="git-input-field" value="${escapeAttr(defaultValue)}" placeholder="${escapeAttr(placeholder)}" autocomplete="off" spellcheck="false" style="width:100%">
      </div>`,
      size: 'small',
      buttons: [
        { label: t('common.cancel'), action: 'cancel', onClick: (m) => { closeModal(m); resolve(null); } },
        { label: t('common.confirm'), action: 'confirm', primary: true, onClick: (m) => { const v = m.querySelector('#git-input-field')?.value; closeModal(m); resolve(v); } }
      ]
    });
    showModal(modal);
    setTimeout(() => {
      const inp = modal.querySelector('#git-input-field');
      if (inp) { inp.focus(); inp.select(); }
    }, 50);
    // Enter to confirm, Escape to cancel
    const inp = modal.querySelector('#git-input-field');
    if (inp) {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); const v = inp.value; closeModal(modal); resolve(v); }
      });
    }
  });
}

// ========== STATE ==========
let selectedProject = null;
let selectedProjectId = null;
let currentSubTab = 'changes';
let operationLock = false;

// Data caches
let changesData = null;
let branchesData = null;
let currentBranch = null;
let aheadBehind = null;
let stashesData = null;
let historyData = [];
let historyPage = 0;
let prsData = null;
let remoteUrl = null;

// History filter state
let historyBranchFilter = '';
let historyAuthorFilter = '';
let historyAllBranches = false;

// Worktree data
let worktreesData = [];

// Repositories in the sub-folders of a project whose root is not one: the
// panel then works on the picked one (selectedProject.path is its path).
let nestedReposData = [];

// Tags data
let tagsData = [];

// Remotes data
let remotesData = [];

// Issues data
let issuesData = null;
let issuesPage = 1;
let issuesState = 'open';

// PR/Workflow pagination
let prPage = 1;

// File filter in history
let historyFileFilter = '';

// Merge conflict state
let mergeInProgress = false;
let conflictFiles = [];

// Rebase state
let rebaseInProgress = false;

// History search
let historySearchQuery = '';

// Diff display mode
let diffMode = 'unified'; // 'unified' | 'sidebyside'

// Branch search filter
let branchSearchQuery = '';

// ========== HELPERS ==========
function escapeAttr(str) {
  return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;');
}

function getStatusIcon(status) {
  switch (status) {
    case 'A': return '<span class="git-status-badge added">A</span>';
    case 'M': return '<span class="git-status-badge modified">M</span>';
    case 'D': return '<span class="git-status-badge deleted">D</span>';
    case 'R': return '<span class="git-status-badge renamed">R</span>';
    case '?': return '<span class="git-status-badge untracked">?</span>';
    default: return '<span class="git-status-badge">' + escapeHtml(status) + '</span>';
  }
}

function fileBasename(filePath) {
  return filePath.split('/').pop() || filePath;
}

function fileDir(filePath) {
  const parts = filePath.split('/');
  parts.pop();
  return parts.join('/');
}

async function withLock(fn) {
  if (operationLock) return;
  operationLock = true;
  try {
    await fn();
  } finally {
    operationLock = false;
  }
}

// ========== DATA LOADING ==========

async function loadAllData(project) {
  selectedProject = project;
  const path = project.path;

  // Reset history filters on project switch
  historyBranchFilter = '';
  historyAuthorFilter = '';
  historyAllBranches = false;
  historyHasMore = true;
  historyLoadingMore = false;
  if (historyScrollObserver) { historyScrollObserver.disconnect(); historyScrollObserver = null; }

  const [changesResult, historyResult, gitInfoFullResult] = await Promise.allSettled([
    api.git.statusDetailed({ projectPath: path }),
    api.git.commitHistory({ projectPath: path, skip: 0, limit: 50 }),
    api.git.infoFull(path)
  ]);

  const changes = changesResult.status === 'fulfilled' ? changesResult.value : null;
  const history = historyResult.status === 'fulfilled' ? historyResult.value : [];
  const gitInfoFull = gitInfoFullResult.status === 'fulfilled' ? gitInfoFullResult.value : null;

  changesData = changes;
  branchesData = gitInfoFull?.branches || { local: [], remote: [] };
  currentBranch = gitInfoFull?.branch || null;
  stashesData = gitInfoFull?.stashes || [];
  aheadBehind = gitInfoFull?.aheadBehind || { ahead: 0, behind: 0, hasRemote: false };
  remoteUrl = gitInfoFull?.remoteUrl || null;
  historyData = history || [];
  historyPage = 0;
  historyHasMore = historyData.length >= 50;

  // Load worktrees, tags, remotes in parallel
  worktreesData = [];
  tagsData = [];
  remotesData = [];
  const [wtRes, tagsRes, remotesRes] = await Promise.allSettled([
    api.git.worktreeList({ projectPath: path }),
    api.git.tagList({ projectPath: path }),
    api.git.remotes({ projectPath: path })
  ]);
  if (wtRes.status === 'fulfilled' && wtRes.value?.success && wtRes.value.worktrees?.length > 1) {
    worktreesData = wtRes.value.worktrees;
  }
  if (tagsRes.status === 'fulfilled' && tagsRes.value?.success) {
    tagsData = tagsRes.value.tags || [];
  }
  if (remotesRes.status === 'fulfilled' && remotesRes.value?.success) {
    remotesData = remotesRes.value.remotes || [];
  }

  // Reset pagination
  prPage = 1;
  issuesPage = 1;
  historyFileFilter = '';

  // Check merge/rebase in progress
  mergeInProgress = await api.git.mergeInProgress({ projectPath: path });
  if (mergeInProgress) {
    conflictFiles = await api.git.mergeConflicts({ projectPath: path });
  } else {
    conflictFiles = [];
  }
  rebaseInProgress = await api.git.rebaseInProgress({ projectPath: path });

  if (remoteUrl) {
    api.github.pullRequests({ remoteUrl }).then(result => {
      prsData = result;
      updateGitHubBadges();
    }).catch(() => {});
    // Load issues count
    api.github.issues({ remoteUrl }).then(result => {
      issuesData = result;
      updateGitHubBadges();
    }).catch(() => {});
  }
}

function updateGitHubBadges() {
  const prBadge = document.getElementById('git-pr-badge');
  if (prBadge) {
    const openCount = (prsData?.pullRequests || []).filter(pr => pr.state === 'open').length;
    prBadge.textContent = openCount;
    prBadge.style.display = openCount > 0 ? '' : 'none';
  }
  const issuesBadge = document.getElementById('git-issues-badge');
  if (issuesBadge) {
    const count = (issuesData?.issues || []).length;
    issuesBadge.textContent = count;
    issuesBadge.style.display = count > 0 ? '' : 'none';
  }
}

// ========== GITHUB SIGN-IN ==========

/**
 * The one line a Pull requests or Issues sub-tab shows instead of its form and
 * an empty list when GitHub is not connected, or refused the saved login:
 * "No pull requests" was a guess there, and creating one could only fail.
 * @param {Object|null} result - a github-pull-requests / github-issues payload
 * @param {'prs'|'issues'} kind
 * @returns {string} empty when GitHub answered
 */
function githubConnectNoticeHtml(result, kind) {
  if (!result || result.authenticated !== false) return '';
  const expired = !!result.expired;
  const key = expired ? 'gitTab.githubExpired' : (kind === 'issues' ? 'gitTab.githubConnectIssues' : 'gitTab.githubConnectPRs');
  return '<div class="git-github-connect">'
    + '<p>' + escapeHtml(t(key)) + '</p>'
    + connectButtonHtml({ expired, className: 'btn btn-primary btn-sm' })
    + '</div>';
}

/** Read pull requests and issues again, for the repository on screen. */
async function reloadGitHubData() {
  if (!remoteUrl) return;
  const url = remoteUrl;
  prPage = 1;
  issuesPage = 1;
  const [prs, issues] = await Promise.allSettled([
    api.github.pullRequests({ remoteUrl: url }),
    api.github.issues({ remoteUrl: url, state: issuesState }),
  ]);
  if (url !== remoteUrl) return; // another project was picked meanwhile
  if (prs.status === 'fulfilled') prsData = prs.value;
  if (issues.status === 'fulfilled') issuesData = issues.value;
  updateGitHubBadges();
  if (currentSubTab === 'pullrequests' || currentSubTab === 'issues') renderSubTabContent();
}

let githubConnecting = false;
async function handleConnectGitHub(btn) {
  githubConnecting = true;
  if (btn) btn.disabled = true;
  let status;
  try {
    status = await connectGitHub({ reconnect: btn?.dataset.expired === 'true' });
  } finally {
    githubConnecting = false;
    if (btn) btn.disabled = false;
  }
  if (status) await reloadGitHubData();
}

/**
 * A write GitHub refused for want of a login: one toast that says so, with
 * the button that fixes it, instead of GitHub's bare "Bad credentials". The
 * sub-tab is read again, so it shows the sign-in line from then on.
 * @returns {boolean} whether the result was that
 */
function githubAuthFailure(result) {
  const code = result?.code;
  if (code !== 'GITHUB_TOKEN_EXPIRED' && code !== 'GITHUB_NOT_CONNECTED') return false;
  const expired = code === 'GITHUB_TOKEN_EXPIRED';
  Toast.showToast({
    type: 'error',
    title: t(expired ? 'gitTab.githubExpired' : 'gitTab.githubConnectWrite'),
    action: t(expired ? 'github.connect.reconnect' : 'github.connect.connect'),
    onAction: () => handleConnectGitHub(null),
    duration: 8000,
  });
  reloadGitHubData().catch(() => {});
  return true;
}

async function refreshChanges() {
  if (!selectedProject) return;
  changesData = await api.git.statusDetailed({ projectPath: selectedProject.path });
  const badge = document.getElementById('git-changes-badge');
  if (badge && changesData?.files) {
    badge.textContent = changesData.files.length;
    badge.style.display = changesData.files.length > 0 ? '' : 'none';
  }
  // Refresh merge/rebase state
  mergeInProgress = await api.git.mergeInProgress({ projectPath: selectedProject.path });
  if (mergeInProgress) {
    conflictFiles = await api.git.mergeConflicts({ projectPath: selectedProject.path });
  } else {
    conflictFiles = [];
  }
  rebaseInProgress = await api.git.rebaseInProgress({ projectPath: selectedProject.path });
}

async function refreshBranches() {
  if (!selectedProject) return;
  const [branches, branch] = await Promise.all([
    api.git.branches({ projectPath: selectedProject.path }),
    api.git.currentBranch({ projectPath: selectedProject.path })
  ]);
  branchesData = branches;
  currentBranch = branch;
}

// ========== RENDERING ==========

function renderGitTab() {
  renderSidebar();
  renderSubTabContent();
}

/* Sidebar navigation only: this screen keeps its own project list there.
   In tab-bar mode the container is absent and this returns immediately. */
function countFolderProjects(folder, folders, projects) {
  let count = 0;
  for (const childId of (folder.children || [])) {
    const childFolder = folders.find(f => f.id === childId);
    if (childFolder) count += countFolderProjects(childFolder, folders, projects);
    else if (projects.find(p => p.id === childId)) count++;
  }
  return count;
}


function renderSidebar() {
  // No project list here any more: the docked column is the one project
  // navigation in column mode, and the project bar serves tab-bar mode.
  renderNestedRepos();
  renderQuickActions();
  renderBranches();
  renderTags();
  renderWorktrees();
  renderStashes();
  renderRemotes();
}

async function selectProjectById(projectId) {
  const project = getProject(projectId);
  if (!project) return;

  selectedProjectId = projectId;

  // Show loading
  const content = document.getElementById('git-sub-content');
  if (content) content.innerHTML = '<div class="git-loading"><div class="spinner"></div></div>';

  try {
    // A folder grouping several repositories: work on the one picked, under
    // the project's own id and name.
    const repos = await nestedRepos.listNestedRepos(project);
    if (selectedProjectId !== projectId) return;
    nestedReposData = repos;
    const repo = nestedRepos.getSelectedRepo(projectId, repos);
    await loadAllData(repo ? { ...project, path: repo.path, nestedRepoName: repo.name } : project);
    if (selectedProjectId !== projectId) return;

    // Update badges
    const changesBadge = document.getElementById('git-changes-badge');
    if (changesBadge && changesData?.files) {
      changesBadge.textContent = changesData.files.length;
      changesBadge.style.display = changesData.files.length > 0 ? '' : 'none';
    }

    renderGitTab();
  } catch (e) {
    if (content) content.innerHTML = `<div class="git-empty-state"><p>${t('gitTab.notGitRepo')}</p></div>`;
  }
}

/** The repositories of a folder project, as a switcher at the top of the sidebar. Hidden for a project that is a repository itself. */
function renderNestedRepos() {
  const section = document.getElementById('git-sidebar-repos');
  const container = document.getElementById('git-repos-list');
  if (!section || !container) return;
  if (!nestedReposData.length || !selectedProject) {
    section.style.display = 'none';
    container.innerHTML = '';
    return;
  }
  section.style.display = '';
  const activePath = selectedProject.path;
  container.innerHTML = nestedReposData.map((repo) => {
    const isActive = repo.path === activePath;
    // The active one is what the panel just read; the others are as listed.
    const branch = isActive ? (currentBranch || repo.branch) : repo.branch;
    const changes = isActive && changesData?.success ? (changesData.files || []).length : repo.changes;
    const ahead = isActive && aheadBehind ? aheadBehind.ahead : repo.ahead;
    const behind = isActive && aheadBehind ? aheadBehind.behind : repo.behind;
    const sync = [ahead ? `↑${ahead}` : '', behind ? `↓${behind}` : ''].filter(Boolean).join(' ');
    return `<button type="button" class="git-repo-item ${isActive ? 'active' : ''}" data-repo-path="${escapeAttr(repo.path)}" title="${escapeAttr(repo.name)}"${isActive ? ' aria-current="true"' : ''}>
      <span class="git-repo-name">${escapeHtml(repo.name)}</span>
      <span class="git-repo-meta">
        ${branch ? `<span class="git-repo-branch">${escapeHtml(branch)}</span>` : ''}
        ${sync ? `<span class="git-repo-sync">${escapeHtml(sync)}</span>` : ''}
        ${changes ? `<span class="git-repo-changes" title="${escapeAttr(t('gitTab.nestedRepoChanges', { count: changes }))}">${changes}</span>` : ''}
      </span>
    </button>`;
  }).join('');
  container.onclick = (e) => {
    const item = e.target.closest('.git-repo-item');
    if (!item || item.classList.contains('active') || !selectedProjectId) return;
    nestedRepos.selectRepo(selectedProjectId, item.dataset.repoPath);
  };
}

function renderQuickActions() {
  const container = document.getElementById('git-quick-actions');
  if (!container) return;

  if (!selectedProject) {
    container.innerHTML = '';
    return;
  }

  const aheadText = aheadBehind?.ahead > 0 ? `<span class="git-badge ahead">${aheadBehind.ahead}↑</span>` : '';
  const behindText = aheadBehind?.behind > 0 ? `<span class="git-badge behind">${aheadBehind.behind}↓</span>` : '';

  container.innerHTML = `
    <div class="git-quick-actions-row">
      <button class="git-action-btn" id="git-btn-pull" ${!aheadBehind?.hasRemote ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12"/><path d="M17 11l-5 5-5-5"/></svg>
        ${t('gitTab.pull')} ${behindText}
      </button>
      <button class="git-action-btn" id="git-btn-push" ${!aheadBehind?.hasRemote ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21V9"/><path d="M7 14l5-5 5 5"/></svg>
        ${t('gitTab.push')} ${aheadText}
      </button>
      <button class="git-action-btn" id="git-btn-fetch" ${!aheadBehind?.hasRemote ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>
        ${t('gitTab.fetch')}
      </button>
    </div>
    <div class="git-branch-display">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>
      <span>${escapeHtml(currentBranch || 'HEAD')}</span>
      ${aheadBehind?.hasRemote ? `<span class="git-sync-status">${aheadBehind.ahead === 0 && aheadBehind.behind === 0 ? '✓' : ''}</span>` : '<span class="git-no-remote">no remote</span>'}
    </div>
  `;

  document.getElementById('git-btn-pull')?.addEventListener('click', handlePull);
  document.getElementById('git-btn-push')?.addEventListener('click', handlePush);
  document.getElementById('git-btn-fetch')?.addEventListener('click', handleFetch);
}

function buildBranchTree(branches) {
  const tree = { _branches: [] };
  for (const branch of branches) {
    const parts = branch.split('/');
    if (parts.length === 1) {
      tree._branches.push(branch);
    } else {
      let node = tree;
      for (let i = 0; i < parts.length - 1; i++) {
        const prefix = parts[i];
        if (!node[prefix]) node[prefix] = { _branches: [] };
        node = node[prefix];
      }
      node._branches.push(branch);
    }
  }
  return tree;
}

function renderBranchTreeNode(node, type, depth) {
  let html = '';
  const indent = depth * 14;

  // Render sub-folders first
  const folders = Object.keys(node).filter(k => k !== '_branches').sort();
  for (const folder of folders) {
    const subNode = node[folder];
    const count = countBranchesInNode(subNode);
    html += `<div class="git-branch-folder">
      <div class="git-branch-folder-header" style="padding-left:${8 + indent}px">
        <span class="git-branch-folder-chevron">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10l5 5 5-5z"/></svg>
        </span>
        <span class="git-branch-folder-name">${escapeHtml(folder)}/</span>
        <span class="git-branch-folder-count">${count}</span>
      </div>
      <div class="git-branch-folder-children">
        ${renderBranchTreeNode(subNode, type, depth + 1)}
      </div>
    </div>`;
  }

  // Render branches
  for (const branch of (node._branches || [])) {
    const isCurrent = branch === currentBranch;
    const shortName = branch.includes('/') ? branch.split('/').pop() : branch;
    const isLocal = type === 'local';

    html += `<div class="git-branch-item ${isCurrent ? 'current' : ''} ${!isLocal ? 'remote' : ''}" data-branch="${escapeAttr(branch)}" data-type="${type}" style="padding-left:${8 + indent}px">
      <span class="git-branch-name">${isCurrent ? '<span class="git-branch-dot">●</span> ' : ''}${escapeHtml(shortName)}</span>
      <div class="git-branch-actions">
        ${!isCurrent && isLocal ? `<button class="git-branch-action-btn checkout" title="Checkout"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></button>` : ''}
        ${!isCurrent && isLocal ? `<button class="git-branch-action-btn merge" title="${t('gitTab.mergeBranch')}"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M17 20.41L18.41 19 15 15.59 13.59 17 17 20.41zM7.5 8H11v5.59L5.59 19 7 20.41l6-6V8h3.5L12 3.5 7.5 8z"/></svg></button>` : ''}
        ${!isCurrent && isLocal ? `<button class="git-branch-action-btn rebase" title="${t('gitTab.rebaseBranch')}"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M8 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM4 6a4 4 0 1 1 8 0 4 4 0 0 1-8 0zm12 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm-4 2a4 4 0 1 1 8 0 4 4 0 0 1-8 0zM8 10v4h2v-4H8zm8-6V8h2V4h-2zm0 8v2h2v-2h-2z"/></svg></button>` : ''}
        ${isLocal ? `<button class="git-branch-action-btn rename" title="${t('gitTab.renameBranch')}"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>` : ''}
        ${!isCurrent && isLocal ? `<button class="git-branch-action-btn delete" title="${t('common.delete')}"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg></button>` : ''}
        ${!isLocal ? `<button class="git-branch-action-btn checkout" title="Checkout"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg></button>` : ''}
        ${!isLocal ? `<button class="git-branch-action-btn delete-remote" title="${t('gitTab.deleteRemoteBranch')}"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg></button>` : ''}
      </div>
    </div>`;
  }

  return html;
}

function countBranchesInNode(node) {
  let count = (node._branches || []).length;
  for (const key of Object.keys(node)) {
    if (key !== '_branches') count += countBranchesInNode(node[key]);
  }
  return count;
}

function renderBranches() {
  const container = document.getElementById('git-branches-list');
  if (!container || !branchesData) {
    if (container) container.innerHTML = '';
    return;
  }

  // Branch search filter
  const searchContainer = document.getElementById('git-branch-search');
  if (searchContainer && !searchContainer.dataset.initialized) {
    searchContainer.dataset.initialized = 'true';
    searchContainer.innerHTML = `
      <div class="git-branch-search-box">
        <svg class="git-branch-search-icon" viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
        <input type="text" class="git-branch-search-input" id="git-branch-search-input" placeholder="${escapeAttr(t('gitTab.searchBranches'))}" autocomplete="off" spellcheck="false">
      </div>
    `;
    const input = searchContainer.querySelector('#git-branch-search-input');
    let debounceTimer;
    input?.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        branchSearchQuery = input.value.trim().toLowerCase();
        renderBranches();
      }, 150);
    });
  }

  // Restore search input value
  const searchInput = document.getElementById('git-branch-search-input');
  if (searchInput && searchInput.value !== branchSearchQuery) {
    searchInput.value = branchSearchQuery;
  }

  // Filter branches by search query
  const filterBranches = (branches) => {
    if (!branchSearchQuery) return branches;
    return branches.filter(b => b.toLowerCase().includes(branchSearchQuery));
  };

  let html = '';
  const filteredLocal = filterBranches(branchesData.local || []);
  const filteredRemote = filterBranches(branchesData.remote || []);

  // Local branches
  if (filteredLocal.length > 0) {
    html += `<div class="git-branch-group-label">${t('gitTab.localBranches')}</div>`;
    const localTree = buildBranchTree(filteredLocal);
    html += renderBranchTreeNode(localTree, 'local', 0);
  }

  // Remote branches
  if (filteredRemote.length > 0) {
    html += `<div class="git-branch-group-label">${t('gitTab.remoteBranches')}</div>`;
    const remoteTree = buildBranchTree(filteredRemote);
    html += renderBranchTreeNode(remoteTree, 'remote', 0);
  }

  if (branchSearchQuery && filteredLocal.length === 0 && filteredRemote.length === 0) {
    html = `<div class="git-sidebar-empty">${t('git.noBranchesFound')}</div>`;
  }

  container.innerHTML = html;

  // Delegated click handler for branches
  container.onclick = (e) => {
    const header = e.target.closest('.git-branch-folder-header');
    if (header) {
      e.stopPropagation();
      const chevron = header.querySelector('.git-branch-folder-chevron');
      const children = header.nextElementSibling;
      if (chevron && children) {
        chevron.classList.toggle('collapsed');
        children.classList.toggle('collapsed');
      }
      return;
    }
    const btn = e.target.closest('.git-branch-action-btn');
    if (btn) {
      e.stopPropagation();
      const branch = btn.closest('.git-branch-item').dataset.branch;
      if (btn.classList.contains('checkout')) handleCheckout(branch);
      else if (btn.classList.contains('merge')) handleMerge(branch);
      else if (btn.classList.contains('rebase')) handleRebase(branch);
      else if (btn.classList.contains('rename')) handleRenameBranch(branch);
      else if (btn.classList.contains('delete')) handleDeleteBranch(branch);
      else if (btn.classList.contains('delete-remote')) handleDeleteRemoteBranch(branch);
    }
  };

  // New branch button
  document.getElementById('git-btn-new-branch')?.addEventListener('click', handleCreateBranch);
}

// ========== WORKTREES ==========

function renderWorktrees() {
  const container = document.getElementById('git-worktrees-list');
  if (!container) return;

  // Wire header buttons
  document.getElementById('git-btn-new-worktree')?.removeEventListener('click', handleCreateWorktree);
  document.getElementById('git-btn-new-worktree')?.addEventListener('click', handleCreateWorktree);
  document.getElementById('git-btn-prune-worktrees')?.removeEventListener('click', handlePruneWorktrees);
  document.getElementById('git-btn-prune-worktrees')?.addEventListener('click', handlePruneWorktrees);

  if (!worktreesData || worktreesData.length === 0) {
    container.innerHTML = `<div class="git-sidebar-empty">${t('gitTab.noWorktrees')}</div>`;
    return;
  }

  let html = '';
  for (const wt of worktreesData) {
    const isMain = wt.isMain;
    const isCurrent = wt.path.replace(/\\/g, '/') === selectedProject?.path?.replace(/\\/g, '/');
    const shortPath = wt.path.replace(/\\/g, '/').split('/').slice(-2).join('/');
    const branchName = wt.detached ? `(${wt.head?.substring(0, 7)})` : (wt.branch || 'unknown');
    const lockTitle = wt.lockReason
      ? `${t('gitTab.worktreeLocked')}: ${wt.lockReason}`
      : t('gitTab.worktreeLocked');
    const lockIcon = wt.locked ? `<span class="git-wt-lock" title="${escapeAttr(lockTitle)}">&#128274;</span>` : '';

    html += `<div class="git-worktree-item ${isCurrent ? 'current' : ''} ${isMain ? 'main' : ''}" data-wt-path="${escapeAttr(wt.path)}" data-wt-branch="${escapeAttr(wt.branch || '')}">
      <div class="git-worktree-info">
        <span class="git-worktree-branch">${isMain ? '&#9679;' : '&#9675;'} ${escapeHtml(branchName)}${lockIcon}</span>
        <span class="git-worktree-path">${escapeHtml(shortPath)}</span>
      </div>
      <div class="git-worktree-actions">
        ${!isCurrent ? `<button class="git-wt-btn open" title="${escapeAttr(t('gitTab.openWorktree'))}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 19H5V5h7V3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>
        </button>` : ''}
        ${!isMain && !isCurrent && wt.branch ? `<button class="git-wt-btn merge" title="${escapeAttr(t('gitTab.mergeWorktreeBranch'))}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M17 20.41L18.41 19 15 15.59 13.59 17 17 20.41zM7.5 8H11v5.59L5.59 19 7 20.41l6-6V8h3.5L12 3.5 7.5 8z"/></svg>
        </button>` : ''}
        ${!isMain && !wt.locked ? `<button class="git-wt-btn lock" title="${escapeAttr(t('gitTab.lockWorktree'))}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>
        </button>` : ''}
        ${!isMain && wt.locked ? `<button class="git-wt-btn unlock" title="${escapeAttr(t('gitTab.unlockWorktree'))}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/></svg>
        </button>` : ''}
        ${!isMain ? `<button class="git-wt-btn remove" title="${escapeAttr(t('gitTab.removeWorktree'))}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
        </button>` : ''}
      </div>
    </div>`;
  }

  container.innerHTML = html;

  // Delegated click handler
  container.onclick = (e) => {
    const btn = e.target.closest('.git-wt-btn');
    const item = e.target.closest('.git-worktree-item');
    if (!item) return;
    const wtPath = item.dataset.wtPath;
    const wtBranch = item.dataset.wtBranch;

    if (btn) {
      if (btn.classList.contains('open')) handleOpenWorktreeAsProject(wtPath);
      else if (btn.classList.contains('merge')) handleMerge(wtBranch);
      else if (btn.classList.contains('lock')) handleLockWorktree(wtPath);
      else if (btn.classList.contains('unlock')) handleUnlockWorktree(wtPath);
      else if (btn.classList.contains('remove')) handleRemoveWorktree(wtPath);
    } else {
      // Click on worktree item itself — quick switch to project
      handleQuickSwitchWorktree(wtPath);
    }
  };
}

async function refreshWorktrees() {
  if (!selectedProject) return;
  try {
    const wtResult = await api.git.worktreeList({ projectPath: selectedProject.path });
    worktreesData = (wtResult?.success && wtResult.worktrees?.length > 1) ? wtResult.worktrees : [];
  } catch (_) {
    worktreesData = [];
  }
  renderWorktrees();
}

async function handleCreateWorktree() {
  if (!selectedProject || !branchesData) return;

  // Get currently checked out branches to filter them out
  const checkedOutBranches = worktreesData
    .filter(wt => wt.branch)
    .map(wt => wt.branch);

  const availableBranches = (branchesData.local || [])
    .filter(b => !checkedOutBranches.includes(b));

  // A remote project's worktree lives on its host: the field holds a POSIX path
  // there (shown without the URI), turned back into a URI on that host when
  // submitted. The local folder picker has nothing to offer for it.
  const remote = isRemoteProject(selectedProject) ? remotePathLib.parse(selectedProject.path) : null;
  const repoName = remote ? remotePathLib.basename(remote.path) : selectedProject.path.replace(/\\/g, '/').split('/').pop();
  const parentDir = remote ? remotePathLib.dirname(remote.path) : window.electron_nodeModules.path.dirname(selectedProject.path);
  const defaultPath = remote
    ? `${parentDir === '/' ? '' : parentDir}/${repoName}-`
    : (parentDir + '/' + repoName + '-').replace(/\\/g, '/');

  const modalBody = `
    <div class="git-wt-create-form">
      <div class="git-wt-create-mode">
        <label class="git-wt-radio">
          <input type="radio" name="wt-mode" value="existing" checked>
          ${escapeHtml(t('gitTab.existingBranch'))}
        </label>
        <label class="git-wt-radio">
          <input type="radio" name="wt-mode" value="new">
          ${escapeHtml(t('gitTab.worktreeNewBranch'))}
        </label>
      </div>
      <div class="git-wt-field" id="wt-existing-field">
        <label>${escapeHtml(t('gitTab.branches'))}</label>
        <select id="wt-branch-select" class="input">
          ${availableBranches.map(b => `<option value="${escapeAttr(b)}">${escapeHtml(b)}</option>`).join('')}
        </select>
        ${availableBranches.length === 0 ? `<p class="git-wt-hint">${escapeHtml(t('gitTab.noAvailableBranches'))}</p>` : ''}
      </div>
      <div class="git-wt-field" id="wt-new-field" style="display:none">
        <label>${escapeHtml(t('gitTab.newBranchName'))}</label>
        <input type="text" id="wt-new-branch-name" class="input" placeholder="feature/my-branch">
        <label>${escapeHtml(t('gitTab.startPoint'))}</label>
        <select id="wt-start-point" class="input">
          <option value="">HEAD</option>
          ${(branchesData.local || []).map(b => `<option value="${escapeAttr(b)}">${escapeHtml(b)}</option>`).join('')}
        </select>
      </div>
      <div class="git-wt-field">
        <label>${escapeHtml(t('gitTab.worktreePath'))}</label>
        <div class="git-wt-path-row">
          <input type="text" id="wt-path-input" class="input" value="${escapeAttr(defaultPath)}">
          <button class="git-wt-browse-btn" id="wt-browse-btn">${escapeHtml(t('common.browse'))}</button>
        </div>
      </div>
    </div>
  `;

  const modal = createModal({
    id: 'create-worktree-modal',
    title: t('gitTab.createWorktree'),
    content: modalBody,
    size: 'medium',
    buttons: [
      {
        label: t('common.cancel'),
        action: 'cancel',
        onClick: (m) => closeModal(m)
      },
      {
        label: t('gitTab.createWorktree'),
        action: 'confirm',
        primary: true,
        onClick: async (m) => {
          const mode = m.querySelector('input[name="wt-mode"]:checked')?.value;
          const wtPath = m.querySelector('#wt-path-input')?.value?.trim();

          if (!wtPath) {
            showToast(t('gitTab.pathRequired'), 'error');
            return;
          }

          let worktreePath = wtPath;
          if (remote) {
            let uri;
            try { uri = wtPath.startsWith('/') ? remotePathLib.format(remote.profileId, wtPath) : null; } catch (_) { uri = null; }
            if (!uri) {
              showToast(t('ssh.git.worktreePathInvalid'), 'error');
              return;
            }
            worktreePath = uri;
          }
          let params = { projectPath: selectedProject.path, worktreePath };

          if (mode === 'existing') {
            const branch = m.querySelector('#wt-branch-select')?.value;
            if (!branch) {
              showToast(t('gitTab.noAvailableBranches'), 'error');
              return;
            }
            params.branch = branch;
          } else {
            const newBranch = m.querySelector('#wt-new-branch-name')?.value?.trim();
            if (!newBranch) {
              showToast(t('gitTab.branchNameRequired'), 'error');
              return;
            }
            params.newBranch = newBranch;
            const startPoint = m.querySelector('#wt-start-point')?.value;
            if (startPoint) params.startPoint = startPoint;
          }

          closeModal(m);

          await withLock(async () => {
            const result = await api.git.worktreeCreate(params);
            if (result.success) {
              showToast(t('gitTab.worktreeCreated'), 'success');
              await refreshWorktrees();
            } else {
              showToast(friendlyGitError(result.error), 'error');
            }
          });
        }
      }
    ]
  });

  showModal(modal);

  // Wire mode toggle
  modal.querySelectorAll('input[name="wt-mode"]').forEach(radio => {
    radio.onchange = () => {
      const isNew = radio.value === 'new' && radio.checked;
      modal.querySelector('#wt-existing-field').style.display = isNew ? 'none' : '';
      modal.querySelector('#wt-new-field').style.display = isNew ? '' : 'none';

      // Update suggested path
      const pathInput = modal.querySelector('#wt-path-input');
      if (pathInput) {
        if (isNew) {
          const branchName = modal.querySelector('#wt-new-branch-name')?.value || '';
          pathInput.value = defaultPath + branchName.replace(/\//g, '-');
        } else {
          const branch = modal.querySelector('#wt-branch-select')?.value || '';
          pathInput.value = defaultPath + branch.replace(/\//g, '-');
        }
      }
    };
  });

  // Auto-update path on branch select change
  const branchSelect = modal.querySelector('#wt-branch-select');
  if (branchSelect) {
    branchSelect.onchange = () => {
      const pathInput = modal.querySelector('#wt-path-input');
      if (pathInput) pathInput.value = defaultPath + branchSelect.value.replace(/\//g, '-');
    };
    // Trigger initial path
    if (branchSelect.value) {
      const pathInput = modal.querySelector('#wt-path-input');
      if (pathInput) pathInput.value = defaultPath + branchSelect.value.replace(/\//g, '-');
    }
  }

  // Auto-update path on new branch name input
  const newBranchInput = modal.querySelector('#wt-new-branch-name');
  if (newBranchInput) {
    newBranchInput.oninput = () => {
      const mode = modal.querySelector('input[name="wt-mode"]:checked')?.value;
      if (mode === 'new') {
        const pathInput = modal.querySelector('#wt-path-input');
        if (pathInput) pathInput.value = defaultPath + newBranchInput.value.replace(/\//g, '-');
      }
    };
  }

  // Browse button: a local folder picker, meaningless for a path on a host.
  if (remote) {
    const browseBtn = modal.querySelector('#wt-browse-btn');
    if (browseBtn) browseBtn.hidden = true;
    const pathInput = modal.querySelector('#wt-path-input');
    if (pathInput) pathInput.title = t('ssh.git.worktreePathOnHost', { host: require('../state/remoteHosts.state').getProjectHost(selectedProject)?.hostLabel || t('ssh.unknownHost') });
  }
  modal.querySelector('#wt-browse-btn')?.addEventListener('click', async () => {
    const result = await api.dialog.selectFolder();
    if (result) {
      modal.querySelector('#wt-path-input').value = result;
    }
  });
}

function handleQuickSwitchWorktree(wtPath) {
  const { addProject, setOpenedProjectId } = require('../state');
  const normalizedPath = wtPath.replace(/\\/g, '/');

  // Find existing project matching this worktree path
  const projects = projectsState.get().projects;
  let existing = projects.find(p => p.path?.replace(/\\/g, '/') === normalizedPath);

  if (!existing) {
    // Not yet a project — add it first
    const name = normalizedPath.split('/').pop();
    const wt = worktreesData.find(w => w.path === wtPath);
    // A remote worktree becomes a remote project on the same host, carrying
    // the parent's host label for machines that lack the profile.
    const remoteTree = remotePathLib.tryParse(wtPath);
    existing = addProject({
      name,
      path: wtPath,
      type: 'standalone',
      isWorktree: true,
      parentRepoProjectId: selectedProjectId,
      worktreeBranch: wt?.branch || null,
      ...(remoteTree ? { remote: { profileId: remoteTree.profileId, path: remoteTree.path, hostLabel: selectedProject?.remote?.hostLabel || '' } } : {})
    });
  }

  if (existing?.id) {
    setOpenedProjectId(existing.id);
  }
}

async function handleOpenWorktreeAsProject(wtPath) {
  handleQuickSwitchWorktree(wtPath);
  showToast(t('gitTab.worktreeOpened'), 'success');
}

async function handleLockWorktree(wtPath) {
  await withLock(async () => {
    const result = await api.git.worktreeLock({ projectPath: selectedProject.path, worktreePath: wtPath });
    if (result.success) {
      showToast(t('gitTab.worktreeLocked'), 'success');
      await refreshWorktrees();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleUnlockWorktree(wtPath) {
  await withLock(async () => {
    const result = await api.git.worktreeUnlock({ projectPath: selectedProject.path, worktreePath: wtPath });
    if (result.success) {
      showToast(t('gitTab.worktreeUnlocked'), 'success');
      await refreshWorktrees();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

/**
 * Why git just refused to remove a worktree, when the answer is "pass --force".
 *
 * The two refusals are not interchangeable: uncommitted changes need one
 * --force, a lock needs two (`remove -f -f`), and the lock is often git's own -
 * `worktree add` holds one with reason "initializing" while it works, and an
 * interrupted add never releases it.
 * @param {string} error - stderr from git worktree remove
 * @returns {{ kind: 'locked'|'dirty', reason: string }|null}
 */
function worktreeRemoveBlocker(error) {
  if (!error) return null;
  if (/locked working tree|worktree is locked/i.test(error)) {
    const match = error.match(/lock reason:\s*([^\r\n]+)/i);
    return { kind: 'locked', reason: match ? match[1].trim() : '' };
  }
  if (/contains modified or untracked files|is dirty|not empty/i.test(error)) {
    return { kind: 'dirty', reason: '' };
  }
  return null;
}

async function handleRemoveWorktree(wtPath) {
  const confirmed = await showConfirm({
    title: t('gitTab.removeWorktree'),
    message: t('gitTab.confirmRemoveWorktree'),
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;

  await withLock(async () => {
    let result = await api.git.worktreeRemove({ projectPath: selectedProject.path, worktreePath: wtPath });
    const blocker = result.success ? null : worktreeRemoveBlocker(result.error);
    if (blocker) {
      const locked = blocker.kind === 'locked';
      const message = !locked
        ? t('gitTab.confirmForceRemoveWorktree')
        : blocker.reason
          ? t('gitTab.confirmForceRemoveLockedWorktreeReason', { reason: blocker.reason })
          : t('gitTab.confirmForceRemoveLockedWorktree');
      const forceConfirmed = await showConfirm({
        title: t('gitTab.forceRemoveWorktree'),
        message,
        confirmLabel: t('gitTab.forceRemove'),
        danger: true
      });
      if (!forceConfirmed) return;
      result = await api.git.worktreeRemove({
        projectPath: selectedProject.path,
        worktreePath: wtPath,
        force: true,
        overrideLock: locked
      });
    }
    if (result.success) {
      showToast(t('gitTab.worktreeRemoved'), 'success');
      await refreshWorktrees();
    } else if (result.error) {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handlePruneWorktrees() {
  await withLock(async () => {
    const result = await api.git.worktreePrune({ projectPath: selectedProject.path });
    if (result.success) {
      showToast(t('gitTab.worktreesPruned'), 'success');
      await refreshWorktrees();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

// ========== TAGS ==========

function renderTags() {
  const container = document.getElementById('git-tags-list');
  if (!container) return;

  // Tag create button in header
  const tagHeader = container.closest('.git-sidebar-section')?.querySelector('.git-sidebar-header');
  if (tagHeader && !tagHeader.querySelector('.git-tag-create-btn')) {
    const createBtn = document.createElement('button');
    createBtn.className = 'git-tag-create-btn';
    createBtn.title = t('gitTab.createTag');
    createBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>';
    createBtn.onclick = handleCreateTag;
    tagHeader.appendChild(createBtn);
  }

  if (!tagsData || tagsData.length === 0) {
    container.innerHTML = `<div class="git-sidebar-empty">${t('gitTab.noTags')}</div>`;
    return;
  }

  let html = '';
  for (const tag of tagsData) {
    const dateStr = tag.date ? new Date(tag.date).toLocaleDateString() : '';
    html += `<div class="git-tag-item" data-tag="${escapeAttr(tag.name)}">
      <div class="git-tag-info">
        <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M21.41 11.58l-9-9C12.05 2.22 11.55 2 11 2H4c-1.1 0-2 .9-2 2v7c0 .55.22 1.05.59 1.42l9 9c.36.36.86.58 1.41.58.55 0 1.05-.22 1.41-.59l7-7c.37-.36.59-.86.59-1.41 0-.55-.23-1.06-.59-1.42zM5.5 7C4.67 7 4 6.33 4 5.5S4.67 4 5.5 4 7 4.67 7 5.5 6.33 7 5.5 7z"/></svg>
        <span class="git-tag-name">${escapeHtml(tag.name)}</span>
        ${dateStr ? `<span class="git-tag-date">${dateStr}</span>` : ''}
      </div>
      <div class="git-tag-actions">
        <button class="git-tag-btn push" title="${t('gitTab.pushTag')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M12 21V9"/><path d="M7 14l5-5 5 5"/></svg>
        </button>
        <button class="git-tag-btn delete" title="${t('common.delete')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
        </button>
      </div>
    </div>`;
  }

  container.innerHTML = html;

  container.onclick = (e) => {
    const btn = e.target.closest('.git-tag-btn');
    if (!btn) return;
    const tag = btn.closest('.git-tag-item').dataset.tag;
    if (btn.classList.contains('push')) handlePushTag(tag);
    else if (btn.classList.contains('delete')) handleDeleteTag(tag);
  };
}

// ========== STASHES ==========

function renderStashes() {
  const container = document.getElementById('git-stashes-list');
  if (!container) return;

  // Stash save button in header
  const stashHeader = container.closest('.git-sidebar-section')?.querySelector('.git-sidebar-section-title');
  if (stashHeader && !stashHeader.querySelector('.git-stash-save-btn')) {
    const saveBtn = document.createElement('button');
    saveBtn.className = 'git-stash-save-btn';
    saveBtn.title = t('gitTab.stashSave');
    saveBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>';
    saveBtn.onclick = handleStashSave;
    stashHeader.appendChild(saveBtn);
  }

  if (!stashesData || stashesData.length === 0) {
    container.innerHTML = `<div class="git-sidebar-empty">${t('gitTab.noStashes')}</div>`;
    return;
  }

  let html = '';
  for (const stash of stashesData) {
    html += `<div class="git-stash-item" data-ref="${escapeAttr(stash.ref)}">
      <div class="git-stash-info">
        <span class="git-stash-ref">${escapeHtml(stash.ref)}</span>
        <span class="git-stash-msg">${escapeHtml(stash.message)}</span>
        <span class="git-stash-date">${escapeHtml(stash.date)}</span>
      </div>
      <div class="git-stash-actions">
        <button class="git-stash-btn apply" title="${t('gitTab.applyStash')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
        </button>
        <button class="git-stash-btn drop" title="${t('gitTab.dropStash')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
        </button>
      </div>
    </div>`;
  }

  container.innerHTML = html;

  // Delegated click handler for stashes
  container.onclick = (e) => {
    const btn = e.target.closest('.git-stash-btn');
    if (!btn) return;
    const ref = btn.closest('.git-stash-item').dataset.ref;
    if (btn.classList.contains('apply')) handleStashApply(ref);
    else if (btn.classList.contains('drop')) handleStashDrop(ref);
  };
}

function renderRemotes() {
  const container = document.getElementById('git-remotes-list');
  if (!container) return;

  // Add remote button in header
  const sectionHeader = container.closest('.git-sidebar-section')?.querySelector('.git-sidebar-header h3');
  if (sectionHeader && !sectionHeader.querySelector('.git-remote-add-btn')) {
    const addBtn = document.createElement('button');
    addBtn.className = 'git-remote-add-btn';
    addBtn.title = t('gitTab.addRemote');
    addBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>';
    addBtn.onclick = async () => {
      const name = prompt(t('gitTab.remoteName'));
      if (!name || !name.trim()) return;
      const url = prompt(t('gitTab.remoteUrl'));
      if (!url || !url.trim()) return;
      const result = await api.git.remoteAdd({ projectPath: selectedProject.path, name: name.trim(), url: url.trim() });
      if (result?.success) {
        showToast(t('gitTab.remoteAdded', { name: name.trim() }), 'success');
        const remotesRes = await api.git.remotes({ projectPath: selectedProject.path });
        remotesData = remotesRes?.remotes || [];
        renderRemotes();
      } else {
        showToast(friendlyGitError(result?.error), 'error');
      }
    };
    sectionHeader.appendChild(addBtn);
  }

  if (!remotesData || remotesData.length === 0) {
    container.innerHTML = `<div class="git-sidebar-empty">${t('gitTab.noRemotes')}</div>`;
    return;
  }

  let html = '';
  for (const remote of remotesData) {
    html += `<div class="git-remote-item" data-name="${escapeAttr(remote.name)}">
      <div class="git-remote-info">
        <span class="git-remote-name">${escapeHtml(remote.name)}</span>
        <span class="git-remote-url" title="${escapeAttr(remote.fetchUrl)}">${escapeHtml(remote.fetchUrl)}</span>
      </div>
      <div class="git-remote-actions">
        <button class="git-remote-btn remove" title="${t('gitTab.removeRemote')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
        </button>
      </div>
    </div>`;
  }
  container.innerHTML = html;

  // Delegated click handler for remotes
  container.onclick = async (e) => {
    const btn = e.target.closest('.git-remote-btn.remove');
    if (!btn) return;
    const name = btn.closest('.git-remote-item').dataset.name;
    if (!confirm(t('gitTab.confirmRemoveRemote', { name }))) return;
    const result = await api.git.remoteRemove({ projectPath: selectedProject.path, name });
    if (result?.success) {
      showToast(t('gitTab.remoteRemoved', { name }), 'success');
      const remotesRes = await api.git.remotes({ projectPath: selectedProject.path });
      remotesData = remotesRes?.remotes || [];
      renderRemotes();
    } else {
      showToast(friendlyGitError(result?.error), 'error');
    }
  };
}

function renderSubTabContent() {
  const content = document.getElementById('git-sub-content');
  if (!content || !selectedProject) return;

  // Merge conflict banner
  let bannerHtml = '';
  if (mergeInProgress) {
    const conflictCount = conflictFiles.length;
    const canContinue = conflictCount === 0;
    bannerHtml = `<div class="git-merge-banner">
      <div class="git-merge-banner-content">
        <svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>
        <span class="git-merge-banner-text">
          <strong>${t('gitTab.mergeInProgress')}</strong> — ${t('gitTab.conflictsDetected').replace('{count}', conflictCount)}
        </span>
      </div>
      <div class="git-merge-banner-actions">
        <button class="git-merge-btn abort" id="git-merge-abort-btn">${t('gitTab.abortMerge')}</button>
        <button class="git-merge-btn continue ${canContinue ? '' : 'disabled'}" id="git-merge-continue-btn" ${canContinue ? '' : 'disabled'}>${t('gitTab.continueMerge')}</button>
      </div>
    </div>`;
  } else if (rebaseInProgress) {
    bannerHtml = `<div class="git-merge-banner git-rebase-banner">
      <div class="git-merge-banner-content">
        <svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg>
        <span class="git-merge-banner-text">
          <strong>${t('gitTab.rebaseInProgress')}</strong> — ${t('gitTab.rebaseResolveHint')}
        </span>
      </div>
      <div class="git-merge-banner-actions">
        <button class="git-merge-btn abort" id="git-rebase-abort-btn">${t('gitTab.abortRebase')}</button>
        <button class="git-merge-btn continue" id="git-rebase-continue-btn">${t('gitTab.continueRebase')}</button>
      </div>
    </div>`;
  }

  // Render the content with optional banner
  let innerHtml = '';
  const tempDiv = document.createElement('div');

  switch (currentSubTab) {
    case 'changes': renderChanges(tempDiv); break;
    case 'history': renderHistory(tempDiv); break;
    case 'pullrequests': renderPullRequests(tempDiv); break;
    case 'issues': renderIssues(tempDiv); break;
  }

  content.innerHTML = bannerHtml + tempDiv.innerHTML;

  // Re-bind events based on sub-tab
  switch (currentSubTab) {
    case 'changes': {
      const slot = content.querySelector('[data-git-not-a-repo-slot]');
      if (slot) mountNotARepoState(slot);
      content.querySelector('[data-git-install]')?.addEventListener('click', openGitDownload);
      bindChangesEvents(content);
      break;
    }
    case 'history': bindHistoryEvents(content); break;
    case 'pullrequests': bindPullRequestEvents(content); break;
    case 'issues': bindIssuesEvents(content); break;
  }

  // Bind merge banner buttons
  if (mergeInProgress) {
    document.getElementById('git-merge-abort-btn')?.addEventListener('click', handleMergeAbort);
    document.getElementById('git-merge-continue-btn')?.addEventListener('click', handleMergeContinue);
  }

  // Bind rebase banner buttons
  if (rebaseInProgress) {
    document.getElementById('git-rebase-abort-btn')?.addEventListener('click', handleRebaseAbort);
    document.getElementById('git-rebase-continue-btn')?.addEventListener('click', handleRebaseContinue);
  }
}

// ========== CHANGES SUB-TAB ==========

function renderChanges(container) {
  if (!changesData || !changesData.success) {
    const unavailable = gitUnavailableMessage(changesData);
    // renderSubTabContent copies this container's markup, which drops any
    // listener bound here: the init block goes in a slot it mounts afterwards,
    // and the Install Git button is bound there too.
    if (!unavailable && isPlainNotARepo(changesData)) {
      container.innerHTML = '<div class="git-not-a-repo-slot" data-git-not-a-repo-slot></div>';
      return;
    }
    container.innerHTML = unavailable
      ? gitUnavailableStateHtml(unavailable, changesData?.unavailableReason)
      : `<div class="git-empty-state"><p>${t('gitTab.notGitRepo')}</p></div>`;
    return;
  }

  const files = changesData.files || [];
  const staged = files.filter(f => f.staged);
  const unstaged = files.filter(f => !f.staged && f.status !== '?');
  const untracked = files.filter(f => f.status === '?');

  if (files.length === 0) {
    container.innerHTML = `<div class="git-empty-state git-clean-state">
      <svg viewBox="0 0 24 24" fill="currentColor" width="32" height="32"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
      <p>${t('gitTab.noChanges')}</p>
    </div>`;
    return;
  }

  let html = '<div class="git-changes-container">';

  // Conflict files section (when merge in progress)
  if (mergeInProgress && conflictFiles.length > 0) {
    html += `<div class="git-file-section git-conflict-section">
      <div class="git-file-section-header">
        <span class="git-file-section-title git-conflict-title">${t('gitTab.conflictsDetected').replace('{count}', conflictFiles.length)}</span>
      </div>
      <div class="git-file-list">
        ${conflictFiles.map(f => {
          const name = fileBasename(f);
          const dir = fileDir(f);
          return `<div class="git-file-item git-conflict-file" data-path="${escapeAttr(f)}">
            <div class="git-file-info">
              <span class="git-status-badge conflict">C</span>
              <span class="git-file-name">${escapeHtml(name)}</span>
              ${dir ? `<span class="git-file-dir">${escapeHtml(dir)}</span>` : ''}
            </div>
            <div class="git-file-actions git-conflict-actions">
              <button class="git-file-btn resolve-ours-btn" title="${t('gitTab.resolveOurs')}">
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                <span>${t('gitTab.ours')}</span>
              </button>
              <button class="git-file-btn resolve-theirs-btn" title="${t('gitTab.resolveTheirs')}">
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                <span>${t('gitTab.theirs')}</span>
              </button>
              <button class="git-file-btn diff-btn" title="${t('gitTab.viewDiff')}">
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 19H5V5h7V3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>
              </button>
              <button class="git-file-btn open-editor-btn" title="${t('gitTab.openInEditor')}">
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
              </button>
              <button class="git-file-btn resolve-btn" title="${t('gitTab.markResolved')}">
                <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
              </button>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>`;
  }

  // Staged section
  html += `<div class="git-file-section">
    <div class="git-file-section-header">
      <span class="git-file-section-title">${t('gitTab.stagedFiles')} (${staged.length})</span>
      ${staged.length > 0 ? `<button class="git-section-btn" id="git-unstage-all">${t('gitTab.unstageAll')}</button>` : ''}
    </div>
    <div class="git-file-list">
      ${staged.length === 0 ? '<div class="git-file-empty">No staged files</div>' : staged.map(f => renderFileItem(f, true)).join('')}
    </div>
  </div>`;

  // Unstaged section
  html += `<div class="git-file-section">
    <div class="git-file-section-header">
      <span class="git-file-section-title">${t('gitTab.unstagedFiles')} (${unstaged.length})</span>
      ${unstaged.length > 0 ? `<button class="git-section-btn" id="git-stage-all-unstaged">${t('gitTab.stageAll')}</button>` : ''}
    </div>
    <div class="git-file-list">
      ${unstaged.length === 0 ? '<div class="git-file-empty">No unstaged changes</div>' : unstaged.map(f => renderFileItem(f, false)).join('')}
    </div>
  </div>`;

  // Untracked section
  if (untracked.length > 0) {
    html += `<div class="git-file-section">
      <div class="git-file-section-header">
        <span class="git-file-section-title">${t('gitTab.untrackedFiles')} (${untracked.length})</span>
        <button class="git-section-btn" id="git-stage-all-untracked">${t('gitTab.stageAll')}</button>
      </div>
      <div class="git-file-list">
        ${untracked.map(f => renderFileItem(f, false)).join('')}
      </div>
    </div>`;
  }

  // Commit form
  html += `<div class="git-commit-form">
    <div class="git-commit-form-header">
      <span>${t('gitTab.commitMessage')}</span>
      <button class="git-generate-btn" id="git-tab-generate-msg">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M12 2L15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2z"/></svg>
        ${t('gitTab.generateMsg')}
      </button>
    </div>
    <textarea class="git-commit-textarea" id="git-tab-commit-msg" placeholder="${t('gitTab.commitMessage')}" rows="3"></textarea>
    <div class="git-commit-form-actions">
      <button class="git-commit-btn" id="git-tab-commit-btn" ${staged.length === 0 ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
        ${t('gitTab.commit')} (${staged.length})
      </button>
    </div>
  </div>`;

  html += '</div>';
  container.innerHTML = html;
}

function renderFileItem(file, isStaged) {
  const dir = fileDir(file.path);
  const name = fileBasename(file.path);
  const diffInfo = file.additions || file.deletions ?
    `<span class="git-file-diff"><span class="git-diff-add">+${file.additions}</span><span class="git-diff-del">-${file.deletions}</span></span>` : '';

  return `<div class="git-file-item" data-path="${escapeAttr(file.path)}" data-staged="${isStaged}">
    <div class="git-file-info">
      ${getStatusIcon(file.status)}
      <span class="git-file-name">${escapeHtml(name)}</span>
      ${dir ? `<span class="git-file-dir">${escapeHtml(dir)}</span>` : ''}
      ${diffInfo}
    </div>
    <div class="git-file-actions">
      <button class="git-file-btn diff-btn" title="${t('gitTab.viewDiff')}">
        <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 19H5V5h7V3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>
      </button>
      ${isStaged
        ? `<button class="git-file-btn unstage-btn" title="${t('gitTab.unstageSelected')}">
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 13H5v-2h14v2z"/></svg>
          </button>`
        : `<button class="git-file-btn stage-btn" title="${t('gitTab.stageSelected')}">
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
          </button>`
      }
    </div>
  </div>`;
}

function bindChangesEvents(container) {
  // Delegated click handler for all changes actions
  container.onclick = (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    e.stopPropagation();

    const fileItem = btn.closest('.git-file-item');

    // File action buttons
    if (btn.classList.contains('stage-btn') && fileItem) {
      handleStageFiles([fileItem.dataset.path]);
    } else if (btn.classList.contains('unstage-btn') && fileItem) {
      handleUnstageFiles([fileItem.dataset.path]);
    } else if (btn.classList.contains('diff-btn') && fileItem) {
      handleViewDiff(fileItem.dataset.path, fileItem.dataset.staged === 'true');
    } else if (btn.classList.contains('open-editor-btn') && fileItem) {
      // A remote project's files are joined with POSIX rules onto its URI, and
      // the capability table decides whether an editor can open them.
      if (isRemoteProject(selectedProject)) {
        // The VS Code family opens it on the host over Remote-SSH; any other
        // editor is refused with the reason.
        const editor = require('../state/settings.state').getSetting('editor') || 'code';
        if (require('../ui/components/RemoteHostBadge').refuseForRemote(selectedProject, 'openInEditor', { editor })) return;
        require('../utils/editor').openInEditor(remotePathLib.join(selectedProject.path, fileItem.dataset.path), { editor });
        return;
      }
      const fullPath = window.electron_nodeModules.path.join(selectedProject.path, fileItem.dataset.path);
      require('../utils/editor').openInEditor(fullPath);
    } else if (btn.classList.contains('resolve-btn') && fileItem) {
      handleMarkResolved(fileItem.dataset.path);
    } else if (btn.classList.contains('resolve-ours-btn') && fileItem) {
      handleResolveConflict(fileItem.dataset.path, 'ours');
    } else if (btn.classList.contains('resolve-theirs-btn') && fileItem) {
      handleResolveConflict(fileItem.dataset.path, 'theirs');
    }

    // Bulk actions
    if (btn.id === 'git-unstage-all') {
      const staged = (changesData?.files || []).filter(f => f.staged).map(f => f.path);
      if (staged.length > 0) handleUnstageFiles(staged);
    } else if (btn.id === 'git-stage-all-unstaged') {
      const unstaged = (changesData?.files || []).filter(f => !f.staged && f.status !== '?').map(f => f.path);
      if (unstaged.length > 0) handleStageFiles(unstaged);
    } else if (btn.id === 'git-stage-all-untracked') {
      const untracked = (changesData?.files || []).filter(f => f.status === '?').map(f => f.path);
      if (untracked.length > 0) handleStageFiles(untracked);
    } else if (btn.id === 'git-tab-commit-btn') {
      handleCommit();
    } else if (btn.id === 'git-tab-generate-msg') {
      handleGenerateMessage();
    }
  };
}

// ========== HISTORY SUB-TAB ==========

const GRAPH_COLORS = [
  '#06b6d4', // cyan
  '#22c55e', // green
  '#a855f7', // purple
  '#ec4899', // pink
  '#f59e0b', // amber
  '#3b82f6', // blue
  '#ef4444', // red
  '#14b8a6', // teal
  '#f97316', // orange
  '#8b5cf6', // violet
];

const LANE_W = 14;
const ROW_H = 34;
const MAX_LANES = 8;
let historyScrollObserver = null;
let historyLoadingMore = false;
let historyHasMore = true;

/**
 * Graph lane algorithm - tracks which lanes are active across rows.
 * Each lane holds a commit hash that is "expected" to appear in a future row.
 * When a commit appears, it occupies its expected lane and sets up its parents.
 * Capped at MAX_LANES to prevent visual explosion with --all.
 */
function computeGraphLanes(commits) {
  const activeLanes = []; // array of hashes or null
  const result = [];

  for (let idx = 0; idx < commits.length; idx++) {
    const commit = commits[idx];
    const { fullHash, parents } = commit;

    // Find which lane this commit was expected in
    let lane = activeLanes.indexOf(fullHash);
    if (lane === -1) {
      // New branch head - find first empty slot or append (respecting max)
      lane = activeLanes.indexOf(null);
      if (lane === -1) {
        if (activeLanes.length < MAX_LANES) {
          lane = activeLanes.length;
          activeLanes.push(null);
        } else {
          // Over max lanes - reuse lane 0 as fallback
          lane = 0;
        }
      }
    }

    // Snapshot lanes before modification to draw correct pass-through lines
    const lanesBefore = activeLanes.slice();

    // Determine where each parent will go
    const parentLanes = [];
    const isMerge = parents.length > 1;

    if (parents.length === 0) {
      // Root commit - lane dies
      activeLanes[lane] = null;
    } else {
      // First parent inherits current lane
      activeLanes[lane] = parents[0];
      parentLanes.push(lane);

      // Additional parents (merge sources)
      for (let p = 1; p < parents.length; p++) {
        const ph = parents[p];
        let pl = activeLanes.indexOf(ph);
        if (pl === -1) {
          // Try to find an empty slot or append (respecting max)
          pl = activeLanes.indexOf(null);
          if (pl === -1 && activeLanes.length < MAX_LANES) {
            pl = activeLanes.length;
            activeLanes.push(null);
          }
          if (pl !== -1) {
            activeLanes[pl] = ph;
          }
        }
        if (pl !== -1) {
          parentLanes.push(pl);
        }
      }
    }

    // Check for lane convergence: if a hash appears in multiple lanes after
    // first parent assignment, collapse duplicates
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === null) continue;
      const first = activeLanes.indexOf(activeLanes[i]);
      if (first !== i) {
        activeLanes[i] = null;
      }
    }

    // Trim trailing null lanes to keep graph compact
    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop();
    }

    const totalLanes = Math.max(activeLanes.length, lane + 1);

    result.push({
      commit,
      lane,
      isMerge,
      parentLanes,
      lanesBefore,
      lanesAfter: activeLanes.slice(),
      totalLanes
    });
  }

  return result;
}

/**
 * Render one SVG cell for a commit row (IntelliJ-style).
 * Smooth S-curves for merges/forks. Straight verticals for pass-through.
 * Uses lanesBefore/lanesAfter to ensure perfect continuity between rows.
 */
function renderGraphSvg(row, maxLanes, isFirst, isLast) {
  const w = Math.max(maxLanes * LANE_W + 6, 24);
  const cy = ROW_H / 2;
  const laneX = (i) => i * LANE_W + LANE_W / 2 + 2;
  const cx = laneX(row.lane);
  const nodeColor = GRAPH_COLORS[row.lane % GRAPH_COLORS.length];

  let svg = '';

  // Collect all lane indices appearing in before or after
  const allLaneIndices = new Set();
  row.lanesBefore.forEach((h, i) => { if (h !== null) allLaneIndices.add(i); });
  row.lanesAfter.forEach((h, i) => { if (h !== null) allLaneIndices.add(i); });
  allLaneIndices.add(row.lane);

  for (const i of allLaneIndices) {
    if (i === row.lane) continue;
    const color = GRAPH_COLORS[i % GRAPH_COLORS.length];
    const x = laneX(i);
    const existsBefore = i < row.lanesBefore.length && row.lanesBefore[i] !== null;
    const existsAfter = i < row.lanesAfter.length && row.lanesAfter[i] !== null;
    const isMergeSource = row.parentLanes.includes(i) && i !== row.lane;

    if (isMergeSource) {
      // This lane is a merge parent of the current commit
      if (existsBefore && existsAfter) {
        // Lane passes through AND is a merge source - vertical + branch-off curve
        svg += `<line x1="${x}" y1="0" x2="${x}" y2="${ROW_H}" stroke="${color}" stroke-width="2"/>`;
        // Small curve branching from the vertical to the commit node
        svg += `<path d="M${x},${cy - 6} C${x},${cy} ${cx},${cy - 4} ${cx},${cy}" stroke="${color}" stroke-width="2" fill="none"/>`;
      } else if (existsBefore) {
        // Lane ends by merging - smooth S-curve from top to commit node
        svg += `<path d="M${x},0 C${x},${cy * 0.7} ${cx},${cy * 0.3} ${cx},${cy}" stroke="${color}" stroke-width="2" fill="none"/>`;
      } else {
        // Merge source with no top connection - just curve to node
        svg += `<path d="M${x},${cy} L${cx},${cy}" stroke="${color}" stroke-width="2" fill="none"/>`;
      }
    } else if (existsBefore && existsAfter) {
      // Simple pass-through - straight vertical
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="${ROW_H}" stroke="${color}" stroke-width="2"/>`;
    } else if (existsBefore && !existsAfter) {
      // Lane converges/ends - smooth S-curve from top into commit node
      svg += `<path d="M${x},0 C${x},${cy * 0.7} ${cx},${cy * 0.3} ${cx},${cy}" stroke="${color}" stroke-width="2" fill="none"/>`;
    } else if (!existsBefore && existsAfter) {
      // New lane forks out - smooth S-curve from commit node to bottom
      const half = ROW_H - cy;
      svg += `<path d="M${cx},${cy} C${cx},${cy + half * 0.3} ${x},${cy + half * 0.7} ${x},${ROW_H}" stroke="${nodeColor}" stroke-width="2" fill="none"/>`;
    }
  }

  // Commit's own lane - vertical lines above/below the node
  const ownBefore = row.lane < row.lanesBefore.length && row.lanesBefore[row.lane] !== null;
  const ownAfter = row.lane < row.lanesAfter.length && row.lanesAfter[row.lane] !== null;

  if (!isFirst && ownBefore) {
    svg += `<line x1="${cx}" y1="0" x2="${cx}" y2="${cy}" stroke="${nodeColor}" stroke-width="2"/>`;
  }
  if (!isLast && ownAfter) {
    svg += `<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${ROW_H}" stroke="${nodeColor}" stroke-width="2"/>`;
  }

  // Commit node circle - drawn last to be on top
  const r = row.isMerge ? 5 : 4;
  svg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${nodeColor}" stroke="var(--bg-primary)" stroke-width="2"/>`;

  return `<svg class="git-graph-svg" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`;
}

function renderDecorations(decorationsRaw) {
  if (!decorationsRaw || !decorationsRaw.trim()) return '';
  const refs = decorationsRaw.split(',').map(r => r.trim()).filter(Boolean);
  let html = '<span class="git-decorations">';
  for (const ref of refs) {
    if (ref.startsWith('HEAD -> ')) {
      const branch = ref.replace('HEAD -> ', '');
      html += `<span class="git-deco git-deco-head">${escapeHtml(branch)}</span>`;
    } else if (ref.startsWith('tag: ')) {
      const tag = ref.replace('tag: ', '');
      html += `<span class="git-deco git-deco-tag">${escapeHtml(tag)}</span>`;
    } else if (ref.startsWith('origin/') || ref.includes('/')) {
      html += `<span class="git-deco git-deco-remote">${escapeHtml(ref)}</span>`;
    } else if (ref === 'HEAD') {
      continue; // skip bare HEAD
    } else {
      html += `<span class="git-deco git-deco-branch">${escapeHtml(ref)}</span>`;
    }
  }
  html += '</span>';
  return html;
}

function buildHistoryToolbar(commits) {
  const authors = [...new Set(commits.map(c => c.author))].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const localBranches = branchesData?.local || [];
  const remoteBranches = (branchesData?.remote || []).map(b => 'origin/' + b);

  let html = '<div class="git-history-toolbar">';

  // Branch filter - custom styled
  html += '<div class="git-filter-group">';
  html += `<svg class="git-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`;
  html += `<select class="git-history-select" id="git-history-branch-filter">`;
  // Current branch (default) - shown when not filtering by a specific branch or --all
  const currentSelected = !historyAllBranches && !historyBranchFilter ? 'selected' : '';
  html += `<option value="" ${currentSelected}>● ${escapeHtml(currentBranch || 'HEAD')}</option>`;
  html += `<option value="__all__" ${historyAllBranches ? 'selected' : ''}>${t('gitTab.allBranches')}</option>`;
  if (localBranches.length > 0) {
    html += `<optgroup label="${t('gitTab.localBranches')}">`;
    for (const b of localBranches) {
      if (b === currentBranch) continue; // already shown as default option
      const selected = !historyAllBranches && historyBranchFilter === b ? 'selected' : '';
      html += `<option value="${escapeAttr(b)}" ${selected}>${escapeHtml(b)}</option>`;
    }
    html += '</optgroup>';
  }
  if (remoteBranches.length > 0) {
    html += `<optgroup label="${t('gitTab.remoteBranches')}">`;
    for (const b of remoteBranches) {
      const selected = !historyAllBranches && historyBranchFilter === b ? 'selected' : '';
      html += `<option value="${escapeAttr(b)}" ${selected}>${escapeHtml(b)}</option>`;
    }
    html += '</optgroup>';
  }
  html += '</select></div>';

  // Author filter
  if (authors.length > 1) {
    html += '<div class="git-filter-group">';
    html += `<svg class="git-filter-icon" viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z"/></svg>`;
    html += `<select class="git-history-select" id="git-history-author-filter">`;
    html += `<option value="">${t('gitTab.allAuthors')} (${authors.length})</option>`;
    for (const a of authors) {
      const count = commits.filter(c => c.author === a).length;
      const selected = historyAuthorFilter === a ? 'selected' : '';
      html += `<option value="${escapeAttr(a)}" ${selected}>${escapeHtml(a)} (${count})</option>`;
    }
    html += '</select></div>';
  }

  // File filter
  html += '<div class="git-filter-group">';
  html += `<svg class="git-filter-icon" viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/></svg>`;
  html += `<input type="text" class="git-history-file-filter" id="git-history-file-filter" placeholder="${t('gitTab.filterByFile')}" value="${escapeAttr(historyFileFilter)}">`;
  html += '</div>';

  // Search filter (--grep / -S)
  html += '<div class="git-filter-group git-filter-search">';
  html += `<svg class="git-filter-icon" viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>`;
  html += `<input type="text" class="git-history-search-input" id="git-history-search" placeholder="${t('gitTab.searchHistory')}" value="${escapeAttr(historySearchQuery)}">`;
  html += '</div>';

  // Commit count indicator
  html += `<span class="git-history-count">${commits.length} commits</span>`;

  html += '</div>';
  return html;
}

function renderHistory(container) {
  if (!historyData || historyData.length === 0) {
    container.innerHTML = `<div class="git-empty-state"><p>${t('gitTab.noCommits')}</p></div>`;
    return;
  }

  // Apply author filter client-side
  const filtered = historyAuthorFilter
    ? historyData.filter(c => c.author === historyAuthorFilter)
    : historyData;

  const graphRows = computeGraphLanes(filtered);
  const maxLanes = graphRows.reduce((max, r) => Math.max(max, r.totalLanes), 1);

  let html = '<div class="git-history-container" id="git-history-scroll-container">';
  html += buildHistoryToolbar(historyData);
  html += '<div class="git-history-list">';

  for (let i = 0; i < graphRows.length; i++) {
    const row = graphRows[i];
    const commit = row.commit;
    const isFirst = i === 0;
    const isLast = i === graphRows.length - 1;
    const svgHtml = renderGraphSvg(row, maxLanes, isFirst, isLast);
    const decoHtml = renderDecorations(commit.decorations);

    html += `<div class="git-commit-item" data-hash="${escapeAttr(commit.fullHash)}">
      ${svgHtml}
      <div class="git-commit-main">
        <span class="git-commit-hash">${escapeHtml(commit.hash)}</span>
        ${decoHtml}
        <span class="git-commit-message">${escapeHtml(commit.message)}</span>
      </div>
      <div class="git-commit-meta">
        <span class="git-commit-author">${escapeHtml(commit.author)}</span>
        <span class="git-commit-date">${escapeHtml(commit.date)}</span>
      </div>
      <div class="git-commit-actions">
        <button class="git-commit-action-btn detail" title="${t('gitTab.detail')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>
        </button>
        <button class="git-commit-action-btn cherry-pick" title="${t('gitTab.cherryPick')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M17 20.41L18.41 19 15 15.59 13.59 17 17 20.41zM7.5 8H11v5.59L5.59 19 7 20.41l6-6V8h3.5L12 3.5 7.5 8z"/></svg>
        </button>
        <button class="git-commit-action-btn revert" title="${t('gitTab.revert')}">
          <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>
        </button>
      </div>
    </div>`;
  }

  html += '</div>';

  // Infinite scroll sentinel
  if (historyHasMore) {
    html += '<div class="git-history-sentinel" id="git-history-sentinel"><div class="git-history-loading-more"><div class="spinner-small"></div></div></div>';
  }

  html += '</div>';
  container.innerHTML = html;
}

function bindHistoryEvents(container) {
  // Delegated click handler for history actions
  container.onclick = (e) => {
    const btn = e.target.closest('.git-commit-action-btn');
    if (btn) {
      const hash = btn.closest('.git-commit-item').dataset.hash;
      if (btn.classList.contains('detail')) handleCommitDetail(hash);
      else if (btn.classList.contains('cherry-pick')) handleCherryPick(hash);
      else if (btn.classList.contains('revert')) handleRevert(hash);
      return;
    }
  };

  // Branch filter
  const branchSelect = container.querySelector('#git-history-branch-filter');
  if (branchSelect) {
    branchSelect.onchange = async () => {
      const val = branchSelect.value;
      if (val === '__all__') {
        historyBranchFilter = '';
        historyAllBranches = true;
      } else {
        historyBranchFilter = val;
        historyAllBranches = false;
      }
      historyPage = 0;
      historyHasMore = true;
      historyData = await api.git.commitHistory({
        projectPath: selectedProject.path,
        skip: 0,
        limit: 50,
        branch: historyBranchFilter,
        allBranches: historyAllBranches
      });
      if (historyData.length < 50) historyHasMore = false;
      renderSubTabContent();
    };
  }

  // Author filter (client-side only)
  const authorSelect = container.querySelector('#git-history-author-filter');
  if (authorSelect) {
    authorSelect.onchange = () => {
      historyAuthorFilter = authorSelect.value;
      renderSubTabContent();
    };
  }

  // File filter
  const fileFilter = container.querySelector('#git-history-file-filter');
  if (fileFilter) {
    let filterTimeout;
    fileFilter.oninput = () => {
      clearTimeout(filterTimeout);
      filterTimeout = setTimeout(async () => {
        historyFileFilter = fileFilter.value.trim();
        historyPage = 0;
        historyHasMore = true;
        if (historyFileFilter) {
          const fileHistResult = await api.git.fileHistory({
            projectPath: selectedProject.path,
            filePath: historyFileFilter,
            limit: 50
          });
          historyData = fileHistResult?.commits || [];
        } else {
          historyData = await api.git.commitHistory({
            projectPath: selectedProject.path,
            skip: 0,
            limit: 50,
            branch: historyBranchFilter,
            allBranches: historyAllBranches
          });
        }
        if (historyData.length < 50) historyHasMore = false;
        renderSubTabContent();
      }, 500);
    };
  }

  // History search (--grep / -S)
  const searchInput = container.querySelector('#git-history-search');
  if (searchInput) {
    let searchTimeout;
    searchInput.oninput = () => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(async () => {
        historySearchQuery = searchInput.value.trim();
        historyPage = 0;
        historyHasMore = true;
        if (historySearchQuery) {
          // Use server-side search with --grep and -S
          const results = await api.git.searchHistory({
            projectPath: selectedProject.path,
            grep: historySearchQuery,
            skip: 0,
            limit: 50,
            branch: historyBranchFilter,
            allBranches: historyAllBranches
          });
          historyData = Array.isArray(results) ? results : [];
        } else {
          historyData = await api.git.commitHistory({
            projectPath: selectedProject.path,
            skip: 0,
            limit: 50,
            branch: historyBranchFilter,
            allBranches: historyAllBranches
          });
        }
        if (historyData.length < 50) historyHasMore = false;
        renderSubTabContent();
      }, 500);
    };
  }

  // Infinite scroll with IntersectionObserver
  setupHistoryInfiniteScroll();
}

function setupHistoryInfiniteScroll() {
  // Cleanup previous observer
  if (historyScrollObserver) {
    historyScrollObserver.disconnect();
    historyScrollObserver = null;
  }

  const sentinel = document.getElementById('git-history-sentinel');
  if (!sentinel || !historyHasMore) return;

  // Find the scrollable parent (git-sub-content or the main content area)
  const scrollParent = sentinel.closest('.git-sub-content') || sentinel.closest('#git-sub-content') || sentinel.closest('.git-history-container')?.parentElement;

  historyScrollObserver = new IntersectionObserver(async (entries) => {
    const entry = entries[0];
    if (!entry.isIntersecting || historyLoadingMore || !historyHasMore) return;

    historyLoadingMore = true;
    sentinel.style.display = '';

    historyPage++;
    const more = await api.git.commitHistory({
      projectPath: selectedProject.path,
      skip: historyPage * 50,
      limit: 50,
      branch: historyBranchFilter,
      allBranches: historyAllBranches
    });

    if (more && more.length > 0) {
      historyData = historyData.concat(more);
      if (more.length < 50) historyHasMore = false;
      // Re-render the whole list to recompute graph lanes properly
      renderSubTabContent();
    } else {
      historyHasMore = false;
      sentinel.style.display = 'none';
    }

    historyLoadingMore = false;
  }, { threshold: 0.1 });

  historyScrollObserver.observe(sentinel);
}

// ========== PULL REQUESTS SUB-TAB ==========

function renderPullRequests(container) {
  if (!remoteUrl) {
    container.innerHTML = `<div class="git-empty-state"><p>${t('git.noRemote')}</p></div>`;
    return;
  }
  const signIn = githubConnectNoticeHtml(prsData, 'prs');
  if (signIn) {
    container.innerHTML = `<div class="git-pr-container">${signIn}</div>`;
    return;
  }

  let html = '<div class="git-pr-container">';

  // Create PR form
  html += `<div class="git-pr-form">
    <h3>${t('gitTab.createPR')}</h3>
    <div class="git-pr-field">
      <label>${t('gitTab.prTitle')}</label>
      <input type="text" id="git-pr-title" class="git-pr-input" placeholder="Feature: ...">
    </div>
    <div class="git-pr-field">
      <label>${t('gitTab.prBody')}</label>
      <textarea id="git-pr-body" class="git-pr-textarea" rows="3" placeholder="Description..."></textarea>
    </div>
    <div class="git-pr-field-row">
      <div class="git-pr-field">
        <label>${t('gitTab.baseBranch')}</label>
        <select id="git-pr-base" class="git-pr-select">
          ${(branchesData?.local || []).map(b => `<option value="${escapeAttr(b)}" ${b === 'main' || b === 'master' ? 'selected' : ''}>${escapeHtml(b)}</option>`).join('')}
        </select>
      </div>
      <div class="git-pr-field">
        <label>${t('gitTab.headBranch')}</label>
        <select id="git-pr-head" class="git-pr-select">
          ${(branchesData?.local || []).map(b => `<option value="${escapeAttr(b)}" ${b === currentBranch ? 'selected' : ''}>${escapeHtml(b)}</option>`).join('')}
        </select>
      </div>
    </div>
    <button class="git-pr-create-btn" id="git-pr-create-btn">
      <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
      ${t('gitTab.createPR')}
    </button>
  </div>`;

  // PR list
  html += '<div class="git-pr-list">';
  if (prsData?.pullRequests?.length > 0) {
    for (const pr of prsData.pullRequests) {
      const stateClass = pr.state === 'merged' ? 'merged' : pr.state === 'open' ? 'open' : 'closed';
      const stateLabel = pr.draft ? t('gitTab.draftPR') : t(`gitTab.${stateClass}PR`);
      html += `<div class="git-pr-item ${stateClass}" data-url="${escapeAttr(pr.url)}" data-number="${pr.number}">
        <div class="git-pr-item-main">
          <span class="git-pr-state ${stateClass}">${stateLabel}</span>
          <span class="git-pr-number">#${pr.number}</span>
          <span class="git-pr-title-text">${escapeHtml(pr.title)}</span>
        </div>
        <div class="git-pr-item-meta">
          <span class="git-pr-author">${escapeHtml(pr.author || '')}</span>
          <span class="git-pr-updated">${new Date(pr.updatedAt).toLocaleDateString()}</span>
          ${pr.labels?.length > 0 ? pr.labels.map(l => { const c = sanitizeColor('#' + l.color) || '#888'; return `<span class="git-pr-label" style="background:${c}20;color:${c};border-color:${c}40">${escapeHtml(l.name)}</span>`; }).join('') : ''}
        </div>
        <div class="git-pr-item-actions">
          ${pr.state === 'open' ? `<button class="git-pr-reviews-btn" data-number="${pr.number}" title="${t('gitTab.reviews') || 'Reviews'}">
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M20 2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/></svg>
            ${t('gitTab.reviews') || 'Reviews'}
          </button>` : ''}
          ${pr.state === 'open' && !pr.draft ? `<button class="git-pr-merge-btn" data-number="${pr.number}" title="${t('gitTab.mergePR')}">
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M17 20.41L18.41 19 15 15.59 13.59 17 17 20.41zM7.5 8H11v5.59L5.59 19 7 20.41l6-6V8h3.5L12 3.5 7.5 8z"/></svg>
            ${t('gitTab.mergePR')}
          </button>` : ''}
          <button class="git-pr-open-btn" title="${t('gitTab.openInBrowser')}">
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M19 19H5V5h7V3H5a2 2 0 00-2 2v14a2 2 0 002 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/></svg>
          </button>
        </div>
      </div>`;
    }
  } else {
    html += `<div class="git-empty-state"><p>${t('gitTab.noPullRequests')}</p></div>`;
  }

  // Load more button
  if (prsData?.pullRequests?.length >= 5) {
    html += `<button class="git-load-more-btn" id="git-pr-load-more">${t('gitTab.loadMore')}</button>`;
  }

  html += '</div></div>';

  container.innerHTML = html;
}

function bindPullRequestEvents(container) {
  container.onclick = (e) => {
    const connectBtn = e.target.closest('[data-action="connect-github"]');
    if (connectBtn) {
      handleConnectGitHub(connectBtn);
      return;
    }
    if (e.target.closest('#git-pr-create-btn')) {
      handleCreatePR();
      return;
    }
    if (e.target.closest('.git-pr-reviews-btn')) {
      const number = e.target.closest('.git-pr-reviews-btn').dataset.number;
      showPRReviewModal(parseInt(number));
      return;
    }
    if (e.target.closest('.git-pr-merge-btn')) {
      const number = e.target.closest('.git-pr-merge-btn').dataset.number;
      handleMergePR(parseInt(number));
      return;
    }
    if (e.target.closest('.git-pr-open-btn')) {
      const item = e.target.closest('.git-pr-item');
      if (item?.dataset.url) api.dialog.openExternal(item.dataset.url);
      return;
    }
    if (e.target.closest('#git-pr-load-more')) {
      handleLoadMorePRs();
      return;
    }
    // Clicking the PR row (not a button) opens in browser
    const item = e.target.closest('.git-pr-item');
    if (item && item.dataset.url && !e.target.closest('button')) {
      api.dialog.openExternal(item.dataset.url);
    }
  };
}

// ========== PR REVIEW MODAL ==========

async function showPRReviewModal(pullNumber) {
  if (!remoteUrl) return;

  const modal = createModal({
    title: `${t('gitTab.reviews') || 'Reviews'} - PR #${pullNumber}`,
    size: 'medium',
    content: `
      <div class="git-review-container">
        <div class="git-review-list" id="git-review-list">
          <div class="git-empty-state"><div class="loading-spinner"></div></div>
        </div>
        <div class="git-review-form">
          <textarea id="git-review-body" class="git-pr-textarea" rows="3" placeholder="${t('gitTab.reviewBody') || 'Review comment...'}"></textarea>
          <div class="git-review-actions">
            <button class="git-review-btn comment" id="git-review-comment">${t('gitTab.reviewComment') || 'Comment'}</button>
            <button class="git-review-btn approve" id="git-review-approve">${t('gitTab.reviewApprove') || 'Approve'}</button>
            <button class="git-review-btn request-changes" id="git-review-request-changes">${t('gitTab.reviewRequestChanges') || 'Request Changes'}</button>
          </div>
        </div>
      </div>
    `
  });

  showModal(modal);

  // Load reviews
  try {
    const [reviewsResult, commentsResult] = await Promise.all([
      api.github.prReviews({ remoteUrl, pullNumber }),
      api.github.prComments({ remoteUrl, pullNumber })
    ]);

    const listEl = document.getElementById('git-review-list');
    if (!listEl) return;

    const reviews = reviewsResult?.reviews || [];
    const comments = commentsResult?.comments || [];

    if (reviews.length === 0 && comments.length === 0) {
      listEl.innerHTML = `<div class="git-empty-state"><p>${t('gitTab.noReviews') || 'No reviews yet'}</p></div>`;
    } else {
      let html = '';
      for (const review of reviews) {
        const stateClass = review.state.toLowerCase();
        const stateLabel = t(`gitTab.reviewState${review.state}`) || review.state;
        html += `<div class="git-review-item ${stateClass}">
          <div class="git-review-item-header">
            <strong>${escapeHtml(review.user || 'Unknown')}</strong>
            <span class="git-review-state ${stateClass}">${stateLabel}</span>
            <span class="git-review-date">${review.submittedAt ? new Date(review.submittedAt).toLocaleDateString() : ''}</span>
          </div>
          ${review.body ? `<div class="git-review-body">${escapeHtml(review.body)}</div>` : ''}
        </div>`;
      }
      if (comments.length > 0) {
        html += `<div class="git-review-comments-header">${t('gitTab.reviewComments') || 'Inline comments'} (${comments.length})</div>`;
        for (const c of comments.slice(0, 20)) {
          html += `<div class="git-review-comment">
            <div class="git-review-comment-header">
              <strong>${escapeHtml(c.user || 'Unknown')}</strong>
              ${c.path ? `<code class="git-review-comment-path">${escapeHtml(c.path)}${c.line ? `:${c.line}` : ''}</code>` : ''}
            </div>
            <div class="git-review-body">${escapeHtml(c.body || '')}</div>
          </div>`;
        }
      }
      listEl.innerHTML = html;
    }
  } catch (e) {
    const listEl = document.getElementById('git-review-list');
    if (listEl) listEl.innerHTML = `<div class="git-empty-state"><p>${e.message}</p></div>`;
  }

  // Review action handlers
  const submitReview = async (event) => {
    const body = document.getElementById('git-review-body')?.value?.trim() || '';
    if (event !== 'COMMENT' && event !== 'APPROVE' && !body) {
      showToast(t('gitTab.reviewBodyRequired') || 'A comment is required for this review type', 'warning');
      return;
    }
    try {
      const result = await api.github.createPRReview({ remoteUrl, pullNumber, reviewEvent: event, body });
      if (result.success) {
        closeModal(modal);
        showToast(t('gitTab.reviewSubmitted') || 'Review submitted', 'success');
      } else if (githubAuthFailure(result)) {
        closeModal(modal);
      } else {
        showToast(result.error || 'Review failed', 'error');
      }
    } catch (e) {
      showToast(e.message, 'error');
    }
  };

  document.getElementById('git-review-comment')?.addEventListener('click', () => submitReview('COMMENT'));
  document.getElementById('git-review-approve')?.addEventListener('click', () => submitReview('APPROVE'));
  document.getElementById('git-review-request-changes')?.addEventListener('click', () => submitReview('REQUEST_CHANGES'));
}

// ========== OPERATION HANDLERS ==========

async function handleStageFiles(files) {
  await withLock(async () => {
    const result = await api.git.stageFiles({ projectPath: selectedProject.path, files });
    if (result.success) {
      await refreshChanges();
      renderSubTabContent();
      renderSidebar();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleUnstageFiles(files) {
  await withLock(async () => {
    const result = await api.git.unstageFiles({ projectPath: selectedProject.path, files });
    if (result.success) {
      await refreshChanges();
      renderSubTabContent();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleCommit() {
  const msgEl = document.getElementById('git-tab-commit-msg');
  const message = msgEl?.value?.trim();
  if (!message) {
    showToast(t('gitTab.commitMessageRequired'), 'error');
    return;
  }

  await withLock(async () => {
    const result = await api.git.commit({ projectPath: selectedProject.path, message });
    if (result.success) {
      showToast(t('gitTab.commitCreated'), 'success');
      if (msgEl) msgEl.value = '';
      await refreshChanges();
      historyData = await api.git.commitHistory({ projectPath: selectedProject.path, skip: 0, limit: 50, branch: historyBranchFilter, allBranches: historyAllBranches });
      historyPage = 0;
      historyHasMore = historyData.length >= 50;
      renderSubTabContent();
      renderSidebar();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleGenerateMessage() {
  if (!selectedProject || !changesData?.files) return;
  const btn = document.getElementById('git-tab-generate-msg');
  if (btn) btn.disabled = true;

  try {
    const result = await api.git.generateCommitMessage({
      projectPath: selectedProject.path,
      files: changesData.files,
      // The main process treats an absent useAi as `true`, so omitting it here
      // silently overrode the user's "AI commit messages" setting.
      useAi: getSetting('aiCommitMessages') !== false
    });
    if (result.success && result.message) {
      const msgEl = document.getElementById('git-tab-commit-msg');
      if (msgEl) msgEl.value = result.message;

      // Surface the origin of the message: a timeout or auth failure silently falls
      // back to the heuristic generator, which must not pass for AI-written text.
      const isAi = result.source === 'ai';
      const sourceLabel = isAi ? t('gitChanges.sourceAi') : t('gitChanges.sourceHeuristic');
      showToast(t('gitChanges.generated', { source: sourceLabel }), isAi ? 'success' : 'warning');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderDiffWithLineNumbers(diff) {
  const lines = diff.split('\n');
  let oldLine = 0, newLine = 0;
  const rows = [];

  for (const line of lines) {
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++')) continue;

    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)/);
      if (m) oldLine = parseInt(m[1], 10);
      const m2 = line.match(/\+(\d+)/);
      if (m2) newLine = parseInt(m2[1], 10);
      rows.push(`<div class="diff-row diff-hunk"><span class="diff-ln"></span><span class="diff-ln"></span><span class="diff-gutter"></span><span class="diff-text">${escapeHtml(line)}</span></div>`);
      continue;
    }

    if (line.startsWith('+')) {
      rows.push(`<div class="diff-row diff-add"><span class="diff-ln"></span><span class="diff-ln">${newLine}</span><span class="diff-gutter">+</span><span class="diff-text">${escapeHtml(line.slice(1))}</span></div>`);
      newLine++;
    } else if (line.startsWith('-')) {
      rows.push(`<div class="diff-row diff-del"><span class="diff-ln">${oldLine}</span><span class="diff-ln"></span><span class="diff-gutter">-</span><span class="diff-text">${escapeHtml(line.slice(1))}</span></div>`);
      oldLine++;
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      rows.push(`<div class="diff-row diff-ctx"><span class="diff-ln">${oldLine}</span><span class="diff-ln">${newLine}</span><span class="diff-gutter"></span><span class="diff-text">${escapeHtml(text)}</span></div>`);
      oldLine++;
      newLine++;
    }
  }

  return `<div class="diff-table">${rows.join('')}</div>`;
}

function renderDiffSideBySide(diff) {
  const lines = diff.split('\n');
  let oldLine = 0, newLine = 0;
  const rows = [];

  // Collect hunks: group consecutive -/+ lines for pairing
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++')) { i++; continue; }

    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)/);
      if (m) oldLine = parseInt(m[1], 10);
      const m2 = line.match(/\+(\d+)/);
      if (m2) newLine = parseInt(m2[1], 10);
      rows.push(`<div class="diff-sbs-row diff-hunk"><div class="diff-sbs-left"><span class="diff-ln"></span><span class="diff-text">${escapeHtml(line)}</span></div><div class="diff-sbs-right"><span class="diff-ln"></span><span class="diff-text"></span></div></div>`);
      i++;
      continue;
    }

    // Collect a block of - and + lines to pair them
    const delLines = [];
    const addLines = [];
    while (i < lines.length && lines[i].startsWith('-')) { delLines.push(lines[i].slice(1)); i++; }
    while (i < lines.length && lines[i].startsWith('+')) { addLines.push(lines[i].slice(1)); i++; }

    if (delLines.length > 0 || addLines.length > 0) {
      const maxLen = Math.max(delLines.length, addLines.length);
      for (let j = 0; j < maxLen; j++) {
        const leftText = j < delLines.length ? escapeHtml(delLines[j]) : '';
        const leftLn = j < delLines.length ? oldLine + j : '';
        const leftCls = j < delLines.length ? 'diff-del' : '';
        const rightText = j < addLines.length ? escapeHtml(addLines[j]) : '';
        const rightLn = j < addLines.length ? newLine + j : '';
        const rightCls = j < addLines.length ? 'diff-add' : '';
        rows.push(`<div class="diff-sbs-row"><div class="diff-sbs-left ${leftCls}"><span class="diff-ln">${leftLn}</span><span class="diff-text">${leftText}</span></div><div class="diff-sbs-right ${rightCls}"><span class="diff-ln">${rightLn}</span><span class="diff-text">${rightText}</span></div></div>`);
      }
      oldLine += delLines.length;
      newLine += addLines.length;
      continue;
    }

    // Context line
    if (line !== undefined) {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      rows.push(`<div class="diff-sbs-row diff-ctx"><div class="diff-sbs-left"><span class="diff-ln">${oldLine}</span><span class="diff-text">${escapeHtml(text)}</span></div><div class="diff-sbs-right"><span class="diff-ln">${newLine}</span><span class="diff-text">${escapeHtml(text)}</span></div></div>`);
      oldLine++;
      newLine++;
    }
    i++;
  }

  return `<div class="diff-sbs-table">${rows.join('')}</div>`;
}

function renderDiffContent(diff) {
  return diffMode === 'sidebyside' ? renderDiffSideBySide(diff) : renderDiffWithLineNumbers(diff);
}

async function handleViewDiff(filePath, staged) {
  const payload = await api.git.fileDiff({ projectPath: selectedProject.path, filePath, staged });
  // A failed diff used to arrive as null and render as "no diff available",
  // i.e. exactly like an unchanged file.
  const { failed, text: diff, message } = readDiffPayload(payload);

  const toggleHtml = diff ? `<div class="diff-mode-toggle">
    <button class="diff-mode-btn ${diffMode === 'unified' ? 'active' : ''}" data-mode="unified">${t('gitTab.diffUnified')}</button>
    <button class="diff-mode-btn ${diffMode === 'sidebyside' ? 'active' : ''}" data-mode="sidebyside">${t('gitTab.diffSideBySide')}</button>
  </div>` : '';

  const content = failed
    ? diffErrorHtml(message)
    : !diff
      ? `<p style="color:var(--text-secondary);padding:16px">${t('gitTab.noDiffAvailable')}</p>`
      : `${toggleHtml}<div class="git-diff-view" id="git-diff-content">${renderDiffContent(diff)}</div>`;

  const modal = createModal({
    id: 'git-diff-modal',
    title: filePath,
    content,
    size: 'large'
  });
  showModal(modal);

  // Bind toggle buttons
  if (diff) {
    modal.querySelectorAll('.diff-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        diffMode = btn.dataset.mode;
        modal.querySelectorAll('.diff-mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === diffMode));
        const diffContainer = modal.querySelector('#git-diff-content');
        if (diffContainer) diffContainer.innerHTML = renderDiffContent(diff);
      });
    });
  }
}

async function handleCommitDetail(hash) {
  const [detailPayload, fileDiffs] = await Promise.all([
    api.git.commitDetail({ projectPath: selectedProject.path, commitHash: hash }),
    api.git.commitFileDiffs({ projectPath: selectedProject.path, commitHash: hash })
  ]);
  const { failed, text: detail, message } = readDiffPayload(detailPayload);

  const content = failed
    ? diffErrorHtml(message)
    : detail
      ? `<div class="git-diff-view">${renderDiffWithLineNumbers(detail)}</div>`
      : `<p style="color:var(--text-secondary);padding:16px">${t('gitTab.noDiffAvailable')}</p>`;

  // Build per-file diff section
  let filesHtml = '';
  if (fileDiffs?.success && fileDiffs.files?.length > 0) {
    filesHtml = `<div class="git-commit-files-header">${t('gitTab.changedFiles')} (${fileDiffs.files.length})</div>`;
    filesHtml += '<div class="git-commit-files-list">';
    for (const f of fileDiffs.files) {
      filesHtml += `<div class="git-commit-file-item" data-file="${escapeAttr(f.path)}" data-hash="${escapeAttr(hash)}">
        <span class="git-commit-file-name">${escapeHtml(f.path)}</span>
        <span class="git-commit-file-stats">
          ${f.additions > 0 ? `<span class="diff-stat-add">+${f.additions}</span>` : ''}
          ${f.deletions > 0 ? `<span class="diff-stat-del">-${f.deletions}</span>` : ''}
        </span>
        <svg class="git-commit-file-expand" viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M7 10l5 5 5-5z"/></svg>
      </div>
      <div class="git-commit-file-diff" id="git-file-diff-${escapeAttr(f.path.replace(/[^a-zA-Z0-9]/g, '_'))}" style="display:none"></div>`;
    }
    filesHtml += '</div>';
  }

  const fullContent = `${filesHtml}<div class="git-diff-view"><pre class="git-diff-content">${escapeHtml(detail)}</pre></div>`;

  const modal = createModal({
    id: 'git-commit-detail-modal',
    title: `${t('ui.commit')} ${hash.substring(0, 7)}`,
    content: fullContent,
    size: 'large'
  });
  showModal(modal);

  // Bind per-file expand
  modal.querySelectorAll('.git-commit-file-item').forEach(item => {
    item.onclick = async () => {
      const filePath = item.dataset.file;
      const commitHash = item.dataset.hash;
      const diffContainer = item.nextElementSibling;
      if (!diffContainer) return;

      if (diffContainer.style.display === 'none') {
        diffContainer.style.display = 'block';
        item.querySelector('.git-commit-file-expand')?.classList.add('expanded');
        if (!diffContainer.dataset.loaded) {
          diffContainer.innerHTML = '<div class="spinner-small" style="margin:8px auto"></div>';
          const diff = await api.git.commitFileDiff({ projectPath: selectedProject.path, commitHash, filePath });
          if (diff?.success && diff.diff) {
            const lines = diff.diff.split('\n').map(line => {
              const cls = line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : line.startsWith('@@') ? 'diff-hunk' : '';
              return `<div class="diff-line ${cls}">${escapeHtml(line)}</div>`;
            }).join('');
            diffContainer.innerHTML = `<pre class="git-diff-content">${lines}</pre>`;
          } else {
            diffContainer.innerHTML = `<p style="color:var(--text-secondary);padding:8px">${t('gitTab.noDiffAvailable')}</p>`;
          }
          diffContainer.dataset.loaded = 'true';
        }
      } else {
        diffContainer.style.display = 'none';
        item.querySelector('.git-commit-file-expand')?.classList.remove('expanded');
      }
    };
  });
}

async function handleCherryPick(hash) {
  const confirmed = await showConfirm({
    title: t('gitTab.cherryPickTitle'),
    message: t('gitTab.confirmCherryPick', { hash: hash.substring(0, 7) })
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.cherryPick({ projectPath: selectedProject.path, commitHash: hash });
    if (result.success) {
      showToast(t('gitTab.cherryPickSuccess'), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleRevert(hash) {
  const confirmed = await showConfirm({
    title: t('gitTab.revertTitle'),
    message: t('gitTab.confirmRevert', { hash: hash.substring(0, 7) }),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.revert({ projectPath: selectedProject.path, commitHash: hash });
    if (result.success) {
      showToast(t('gitTab.revertSuccess'), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleLoadMore() {
  if (!selectedProject || historyLoadingMore) return;
  historyLoadingMore = true;
  historyPage++;
  const more = await api.git.commitHistory({
    projectPath: selectedProject.path,
    skip: historyPage * 50,
    limit: 50,
    branch: historyBranchFilter,
    allBranches: historyAllBranches
  });
  if (more && more.length > 0) {
    historyData = historyData.concat(more);
    if (more.length < 50) historyHasMore = false;
    renderSubTabContent();
  } else {
    historyHasMore = false;
  }
  historyLoadingMore = false;
}

function setButtonLoading(btnId, loading, label) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  if (loading) {
    btn.classList.add('loading');
    btn.disabled = true;
    btn.dataset.originalHtml = btn.innerHTML;
    btn.innerHTML = `<svg class="spin-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4m0 12v4m-7.07-3.93l2.83-2.83m8.48-8.48l2.83-2.83M2 12h4m12 0h4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83"/></svg> ${escapeHtml(label)}`;
  } else {
    btn.classList.remove('loading');
    btn.disabled = false;
    if (btn.dataset.originalHtml) { btn.innerHTML = btn.dataset.originalHtml; delete btn.dataset.originalHtml; }
  }
}

async function handlePull() {
  await withLock(async () => {
    setButtonLoading('git-btn-pull', true, t('git.pulling'));
    try {
      const result = await api.git.pull({ projectPath: selectedProject.path });
      if (result.success) {
        const isUpToDate = result.output && result.output.includes('Already up to date');
        if (isUpToDate) {
          showToast(t('git.pullUpToDate'), 'info');
        } else {
          const s = result.stats;
          const details = s && s.filesChanged
            ? ` (${s.filesChanged} file${s.filesChanged > 1 ? 's' : ''}, +${s.insertions || 0} -${s.deletions || 0})`
            : '';
          showToast(t('git.pullSuccess') + details, 'success');
        }
      } else if (result.hasConflicts) {
        showToast(t('gitTab.mergeInProgress'), 'warning');
      } else {
        showToast(friendlyGitError(result.error), 'error');
      }
      await loadAllData(selectedProject);
      renderGitTab();
    } finally {
      setButtonLoading('git-btn-pull', false);
    }
  });
}

async function handlePush() {
  await withLock(async () => {
    setButtonLoading('git-btn-push', true, t('git.pushing'));
    try {
      const result = await api.git.push({ projectPath: selectedProject.path });
      if (result.success) {
        showToast(t('git.pushSuccess'), 'success');
        await loadAllData(selectedProject);
        renderGitTab();
      } else {
        showToast(friendlyGitError(result.error), 'error');
      }
    } finally {
      setButtonLoading('git-btn-push', false);
    }
  });
}

async function handleFetch() {
  await withLock(async () => {
    setButtonLoading('git-btn-fetch', true, t('gitTab.fetchingMessage'));
    try {
      const result = await api.git.fetch({ projectPath: selectedProject.path });
      if (result?.success) {
        const info = await api.git.infoFull(selectedProject.path);
        aheadBehind = info?.aheadBehind || aheadBehind;
        branchesData = info?.branches || branchesData;
        renderQuickActions();
        renderBranches();
        showToast(t('gitTab.fetchComplete'), 'success');
      } else {
        showToast(result?.error || t('common.errorOccurred'), 'error');
      }
    } finally {
      setButtonLoading('git-btn-fetch', false);
    }
  });
}

async function handleCheckout(branch) {
  await withLock(async () => {
    const result = await api.git.checkout({ projectPath: selectedProject.path, branch });
    if (result.success) {
      showToast(result.output || t('gitTab.switchedTo', { name: branch }), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleCreateBranch() {
  const name = await showGitInputModal({ title: t('gitTab.createBranch'), placeholder: 'feature/my-branch' });
  if (!name || !name.trim()) return;
  await withLock(async () => {
    const result = await api.git.createBranch({ projectPath: selectedProject.path, branch: name.trim() });
    if (result.success) {
      showToast(result.output || t('gitTab.branchCreatedMsg', { name }), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleDeleteBranch(branch) {
  // Fetch orphan commit count before confirming
  let orphanCount = 0;
  try {
    orphanCount = await api.git.branchOrphanCommits({ projectPath: selectedProject.path, branch });
  } catch (_) {}

  const orphanWarning = orphanCount > 0
    ? `\n\n${t('gitTab.orphanCommitWarning', { count: orphanCount })}`
    : '';

  const confirmed = await showConfirm({
    title: t('gitTab.deleteBranch').replace('{name}', branch),
    message: t('gitTab.confirmDeleteBranch') + orphanWarning,
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.deleteBranch({ projectPath: selectedProject.path, branch });
    if (result.success) {
      showToast(t('git.branchDeletedMsg', { name: branch }), 'success');
      await refreshBranches();
      renderBranches();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleMerge(branch) {
  const confirmed = await showConfirm({
    title: t('gitTab.mergeTitle'),
    message: t('gitTab.mergeConfirmMessage', { source: branch, target: currentBranch })
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.merge({ projectPath: selectedProject.path, branch });
    if (result.success) {
      showToast(result.output || t('gitTab.mergeSuccess'), 'success');
    } else if (result.hasConflicts) {
      showToast(t('gitTab.mergeInProgress'), 'warning');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
    await loadAllData(selectedProject);
    renderGitTab();
  });
}

async function handleMergeAbort() {
  const confirmed = await showConfirm({
    title: t('gitTab.abortMerge'),
    message: t('gitTab.confirmAbortMerge'),
    confirmLabel: t('gitTab.abortMerge'),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.mergeAbort({ projectPath: selectedProject.path });
    if (result.success) {
      showToast(t('gitTab.mergeAbortedSuccess'), 'success');
      mergeInProgress = false;
      conflictFiles = [];
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleMergeContinue() {
  await withLock(async () => {
    const result = await api.git.mergeContinue({ projectPath: selectedProject.path });
    if (result.success) {
      showToast(t('gitTab.mergeCompletedSuccess'), 'success');
      mergeInProgress = false;
      conflictFiles = [];
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleMarkResolved(filePath) {
  await withLock(async () => {
    const result = await api.git.stageFiles({ projectPath: selectedProject.path, files: [filePath] });
    if (result.success) {
      showToast(`${fileBasename(filePath)} ${t('gitTab.markResolved').toLowerCase()}`, 'success');
      await refreshChanges();
      renderSubTabContent();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleResolveConflict(filePath, strategy) {
  await withLock(async () => {
    const result = await api.git.resolveConflict({ projectPath: selectedProject.path, filePath, strategy });
    if (result.success) {
      const label = strategy === 'ours' ? t('gitTab.ours') : t('gitTab.theirs');
      showToast(`${fileBasename(filePath)} — ${t('gitTab.resolvedWith', { strategy: label })}`, 'success');
      await refreshChanges();
      renderSubTabContent();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleStashSave() {
  if (!selectedProject) return;
  const message = await showGitInputModal({ title: t('gitTab.stashSave'), placeholder: t('gitTab.stashMessage') });
  if (message === null) return; // Cancelled
  await withLock(async () => {
    const result = await api.git.stashSave({ projectPath: selectedProject.path, message: message || '' });
    if (result.success) {
      showToast(t('gitTab.stashSave'), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleStashApply(ref) {
  await withLock(async () => {
    const result = await api.git.stashApply({ projectPath: selectedProject.path, stashRef: ref });
    if (result.success) {
      showToast(t('gitTab.stashAppliedSuccess'), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleStashDrop(ref) {
  const confirmed = await showConfirm({
    title: t('gitTab.dropStash'),
    message: t('gitTab.confirmDropStash').replace('{ref}', ref),
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.stashDrop({ projectPath: selectedProject.path, stashRef: ref });
    if (result.success) {
      showToast(t('gitTab.stashDroppedSuccess'), 'success');
      const info = await api.git.infoFull(selectedProject.path);
      stashesData = info?.stashes || [];
      renderStashes();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleCreatePR() {
  const title = document.getElementById('git-pr-title')?.value?.trim();
  const body = document.getElementById('git-pr-body')?.value?.trim() || '';
  const base = document.getElementById('git-pr-base')?.value;
  const head = document.getElementById('git-pr-head')?.value;

  if (!title) {
    showToast(t('gitTab.prTitleRequired'), 'error');
    return;
  }

  await withLock(async () => {
    const result = await api.github.createPR({ remoteUrl, title, body, head, base });
    if (result.success) {
      showToast(t('gitTab.prCreated', { number: result.pr.number }), 'success');
      if (result.pr.url) api.dialog.openExternal(result.pr.url);
      // Refresh PRs
      prPage = 1;
      prsData = await api.github.pullRequests({ remoteUrl });
      renderSubTabContent();
    } else if (!githubAuthFailure(result)) {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

// ========== ISSUES SUB-TAB ==========

function renderIssues(container) {
  if (!remoteUrl) {
    container.innerHTML = `<div class="git-empty-state"><p>${t('git.noRemote')}</p></div>`;
    return;
  }
  const signIn = githubConnectNoticeHtml(issuesData, 'issues');
  if (signIn) {
    container.innerHTML = `<div class="git-issues-container">${signIn}</div>`;
    return;
  }

  let html = '<div class="git-issues-container">';

  // Create issue form
  html += `<div class="git-pr-form">
    <h3>${t('gitTab.createIssue')}</h3>
    <div class="git-pr-field">
      <label>${t('gitTab.issueTitle')}</label>
      <input type="text" id="git-issue-title" class="git-pr-input" placeholder="${t('gitTab.issueTitlePlaceholder')}">
    </div>
    <div class="git-pr-field">
      <label>${t('gitTab.issueBody')}</label>
      <textarea id="git-issue-body" class="git-pr-textarea" rows="3" placeholder="${t('gitTab.issueBodyPlaceholder')}"></textarea>
    </div>
    <button class="git-pr-create-btn" id="git-issue-create-btn">
      <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
      ${t('gitTab.createIssue')}
    </button>
  </div>`;

  // State filter
  html += `<div class="git-issues-filter">
    <select class="git-history-select" id="git-issues-state-filter">
      <option value="open" ${issuesState === 'open' ? 'selected' : ''}>${t('gitTab.openIssues')}</option>
      <option value="closed" ${issuesState === 'closed' ? 'selected' : ''}>${t('gitTab.closedIssues')}</option>
      <option value="all" ${issuesState === 'all' ? 'selected' : ''}>${t('gitTab.allIssues')}</option>
    </select>
  </div>`;

  // Issues list
  html += '<div class="git-issues-list">';
  if (issuesData?.issues?.length > 0) {
    for (const issue of issuesData.issues) {
      const stateClass = issue.state === 'open' ? 'open' : 'closed';
      html += `<div class="git-issue-item ${stateClass}" data-url="${escapeAttr(issue.url)}" data-number="${issue.number}">
        <div class="git-issue-item-main">
          <span class="git-issue-state ${stateClass}">
            ${issue.state === 'open'
              ? '<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>'
            }
          </span>
          <span class="git-issue-number">#${issue.number}</span>
          <span class="git-issue-title-text">${escapeHtml(issue.title)}</span>
          ${issue.comments > 0 ? `<span class="git-issue-comments"><svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg> ${issue.comments}</span>` : ''}
        </div>
        <div class="git-issue-item-meta">
          <span class="git-issue-author">${escapeHtml(issue.author || '')}</span>
          <span class="git-issue-date">${new Date(issue.updatedAt).toLocaleDateString()}</span>
          ${issue.labels?.length > 0 ? issue.labels.map(l => { const c = sanitizeColor('#' + l.color) || '#888'; return `<span class="git-pr-label" style="background:${c}20;color:${c};border-color:${c}40">${escapeHtml(l.name)}</span>`; }).join('') : ''}
        </div>
        <div class="git-issue-item-actions">
          ${issue.state === 'open' ? `<button class="git-issue-close-btn" data-number="${issue.number}" title="${t('gitTab.closeIssue')}">${t('gitTab.closeIssue')}</button>` : ''}
        </div>
      </div>`;
    }
  } else {
    html += `<div class="git-empty-state"><p>${t('gitTab.noIssues')}</p></div>`;
  }

  // Load more
  if (issuesData?.issues?.length >= 10) {
    html += `<button class="git-load-more-btn" id="git-issues-load-more">${t('gitTab.loadMore')}</button>`;
  }

  html += '</div></div>';
  container.innerHTML = html;
}

function bindIssuesEvents(container) {
  container.onclick = (e) => {
    const connectBtn = e.target.closest('[data-action="connect-github"]');
    if (connectBtn) {
      handleConnectGitHub(connectBtn);
      return;
    }
    if (e.target.closest('#git-issue-create-btn')) {
      handleCreateIssue();
      return;
    }
    if (e.target.closest('.git-issue-close-btn')) {
      const number = parseInt(e.target.closest('.git-issue-close-btn').dataset.number);
      handleCloseIssue(number);
      return;
    }
    if (e.target.closest('#git-issues-load-more')) {
      handleLoadMoreIssues();
      return;
    }
    const item = e.target.closest('.git-issue-item');
    if (item && item.dataset.url && !e.target.closest('button')) {
      api.dialog.openExternal(item.dataset.url);
    }
  };

  // State filter
  const stateFilter = container.querySelector('#git-issues-state-filter');
  if (stateFilter) {
    stateFilter.onchange = async () => {
      issuesState = stateFilter.value;
      issuesPage = 1;
      issuesData = await api.github.issues({ remoteUrl, state: issuesState });
      renderSubTabContent();
    };
  }
}

// ========== NEW GIT HANDLERS ==========

async function handleRebase(branch) {
  const confirmed = await showConfirm({
    title: t('gitTab.rebaseTitle'),
    message: t('gitTab.rebaseConfirmMessage', { source: branch, target: currentBranch })
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.rebase({ projectPath: selectedProject.path, branch });
    if (result.success) {
      showToast(t('gitTab.rebaseSuccess'), 'success');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
    await loadAllData(selectedProject);
    renderGitTab();
  });
}

async function handleRebaseAbort() {
  await withLock(async () => {
    const result = await api.git.rebaseAbort({ projectPath: selectedProject.path });
    if (result.success) {
      rebaseInProgress = false;
      showToast(t('gitTab.rebaseAbortedSuccess'), 'success');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
    await loadAllData(selectedProject);
    renderGitTab();
  });
}

async function handleRebaseContinue() {
  await withLock(async () => {
    const result = await api.git.rebaseContinue({ projectPath: selectedProject.path });
    if (result.success) {
      rebaseInProgress = false;
      showToast(t('gitTab.rebaseCompletedSuccess'), 'success');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
    await loadAllData(selectedProject);
    renderGitTab();
  });
}

async function handleRenameBranch(branch) {
  const newName = prompt(t('gitTab.renameBranchPrompt', { name: branch }));
  if (!newName || !newName.trim() || newName.trim() === branch) return;
  await withLock(async () => {
    const result = await api.git.renameBranch({ projectPath: selectedProject.path, oldName: branch, newName: newName.trim() });
    if (result.success) {
      showToast(t('gitTab.branchRenamed', { oldName: branch, newName: newName.trim() }), 'success');
      await loadAllData(selectedProject);
      renderGitTab();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleDeleteRemoteBranch(branch) {
  const confirmed = await showConfirm({
    title: t('gitTab.deleteRemoteBranch'),
    message: t('gitTab.confirmDeleteRemoteBranch', { name: branch }),
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.deleteRemoteBranch({ projectPath: selectedProject.path, branch });
    if (result.success) {
      showToast(t('gitTab.remoteBranchDeleted', { name: branch }), 'success');
      await refreshBranches();
      renderBranches();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleMergePR(pullNumber) {
  const confirmed = await showConfirm({
    title: t('gitTab.mergePR'),
    message: t('gitTab.confirmMergePR', { number: pullNumber })
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.github.mergePR({ remoteUrl, pullNumber, mergeMethod: 'merge' });
    if (result.success) {
      showToast(t('gitTab.prMerged', { number: pullNumber }), 'success');
      prPage = 1;
      prsData = await api.github.pullRequests({ remoteUrl });
      renderSubTabContent();
    } else if (!githubAuthFailure(result)) {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleLoadMorePRs() {
  prPage++;
  const more = await api.github.pullRequests({ remoteUrl, page: prPage });
  if (more?.pullRequests?.length > 0) {
    prsData.pullRequests = [...(prsData.pullRequests || []), ...more.pullRequests];
    renderSubTabContent();
  }
}

async function handleCreateIssue() {
  const title = document.getElementById('git-issue-title')?.value?.trim();
  const body = document.getElementById('git-issue-body')?.value?.trim() || '';

  if (!title) {
    showToast(t('gitTab.issueTitleRequired'), 'error');
    return;
  }

  await withLock(async () => {
    const result = await api.github.createIssue({ remoteUrl, title, body });
    if (result.success) {
      showToast(t('gitTab.issueCreated', { number: result.issue.number }), 'success');
      if (result.issue.url) api.dialog.openExternal(result.issue.url);
      issuesPage = 1;
      issuesData = await api.github.issues({ remoteUrl, state: issuesState });
      renderSubTabContent();
    } else if (!githubAuthFailure(result)) {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleCloseIssue(issueNumber) {
  const confirmed = await showConfirm({
    title: t('gitTab.closeIssue'),
    message: t('gitTab.confirmCloseIssue', { number: issueNumber })
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.github.closeIssue({ remoteUrl, issueNumber });
    if (result.success) {
      showToast(t('gitTab.issueClosed', { number: issueNumber }), 'success');
      issuesData = await api.github.issues({ remoteUrl, state: issuesState });
      renderSubTabContent();
    } else if (!githubAuthFailure(result)) {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleLoadMoreIssues() {
  issuesPage++;
  const more = await api.github.issues({ remoteUrl, page: issuesPage, state: issuesState });
  if (more?.issues?.length > 0) {
    issuesData.issues = [...(issuesData.issues || []), ...more.issues];
    renderSubTabContent();
  }
}

async function handleCreateTag() {
  const name = prompt(t('gitTab.tagNamePrompt'));
  if (!name || !name.trim()) return;
  const message = prompt(t('gitTab.tagMessagePrompt'));

  await withLock(async () => {
    const result = await api.git.tagCreate({ projectPath: selectedProject.path, name: name.trim(), message: message || '' });
    if (result.success) {
      showToast(t('gitTab.tagCreated', { name: name.trim() }), 'success');
      const tagsRes = await api.git.tagList({ projectPath: selectedProject.path });
      if (tagsRes?.success) tagsData = tagsRes.tags || [];
      renderTags();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleDeleteTag(tagName) {
  const confirmed = await showConfirm({
    title: t('gitTab.deleteTag'),
    message: t('gitTab.confirmDeleteTag', { name: tagName }),
    confirmLabel: t('common.delete'),
    danger: true
  });
  if (!confirmed) return;
  await withLock(async () => {
    const result = await api.git.tagDelete({ projectPath: selectedProject.path, name: tagName });
    if (result.success) {
      showToast(t('gitTab.tagDeleted', { name: tagName }), 'success');
      const tagsRes = await api.git.tagList({ projectPath: selectedProject.path });
      if (tagsRes?.success) tagsData = tagsRes.tags || [];
      renderTags();
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handlePushTag(tagName) {
  await withLock(async () => {
    const result = await api.git.tagPush({ projectPath: selectedProject.path, name: tagName });
    if (result.success) {
      showToast(t('gitTab.tagPushed', { name: tagName }), 'success');
    } else {
      showToast(friendlyGitError(result.error), 'error');
    }
  });
}

async function handleBlame(filePath) {
  const lines = await api.git.blame({ projectPath: selectedProject.path, filePath });

  const modalOverlay = document.getElementById('modal-overlay');
  const modalTitle = document.getElementById('modal-title');
  const modalBody = document.getElementById('modal-body');
  const modalFooter = document.getElementById('modal-footer');

  if (modalTitle) modalTitle.textContent = `${t('gitTab.blame')}: ${filePath}`;
  if (modalBody) {
    if (!lines?.success || !lines.lines?.length) {
      modalBody.innerHTML = `<p style="color:var(--text-secondary);padding:16px">${t('gitTab.noBlameData')}</p>`;
    } else {
      let html = '<div class="git-blame-view"><table class="git-blame-table">';
      for (const line of lines.lines) {
        const date = line.timestamp ? new Date(line.timestamp * 1000).toLocaleDateString() : '';
        html += `<tr class="git-blame-line">
          <td class="git-blame-hash">${escapeHtml(line.hash.substring(0, 7))}</td>
          <td class="git-blame-author">${escapeHtml(line.author)}</td>
          <td class="git-blame-date">${date}</td>
          <td class="git-blame-linenum">${line.line}</td>
          <td class="git-blame-content"><pre>${escapeHtml(line.content)}</pre></td>
        </tr>`;
      }
      html += '</table></div>';
      modalBody.innerHTML = html;
    }
  }
  if (modalFooter) modalFooter.style.display = 'none';
  if (modalOverlay) modalOverlay.classList.add('active');
}

// ========== TOAST HELPER ==========
function showToast(message, type = 'info') {
  const name = selectedProject?.name
    ? (selectedProject.nestedRepoName ? `${selectedProject.name}/${selectedProject.nestedRepoName}` : selectedProject.name)
    : '';
  const prefix = name ? `${name} — ` : '';
  const hasPrefix = name && message.startsWith(name + ' — ');
  Toast.showToast({ message: hasPrefix ? message : prefix + message, type, duration: 4000 });
}

// ========== INIT & EXPORT ==========

let _unsubscribeNestedRepos = null;

let _unsubscribeGitHubAuth = null;

function initGitTab() {
  // GitHub connected from another view: the PR and issue lists here are stale.
  if (!_unsubscribeGitHubAuth) {
    _unsubscribeGitHubAuth = onGitHubAuthChanged(() => {
      if (!githubConnecting) reloadGitHubData().catch(() => {});
    });
  }
  // Another surface (the Changes panel) picked a repository of this project.
  if (!_unsubscribeNestedRepos) {
    _unsubscribeNestedRepos = nestedRepos.onSelectionChange((projectId, repoPath) => {
      if (!document.getElementById('tab-git')?.classList.contains('active')) return;
      if (projectId === selectedProjectId && selectedProject?.path !== repoPath) selectProjectById(projectId);
    });
  }
  // Sub-tab navigation
  // Delegated sub-tab navigation
  const subTabContainer = document.querySelector('.git-sub-tabs');
  if (subTabContainer) {
    subTabContainer.onclick = (e) => {
      const tab = e.target.closest('.git-sub-tab');
      if (!tab) return;
      currentSubTab = tab.dataset.subtab;
      subTabContainer.querySelectorAll('.git-sub-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      renderSubTabContent();
    };
  }
}

module.exports = {
  initGitTab,
  githubConnectNoticeHtml,
  githubAuthFailure,
  selectProject: selectProjectById,
  renderGitTab,
  warnIfGitMissing,
  gitUnavailableStateHtml
};
