/**
 * Sessions that live on claude.ai/code, in this app's session lists.
 *
 * Two places show them: the "claude.ai" tab of the resume-session dialog
 * (sessions of the project's own repository, continued in that project), and
 * Connectivity → claude.ai (every session, grouped by repository, with the
 * local project each one can continue in, or a way to clone it).
 *
 * They are kept apart from the local list on purpose, and drawn differently
 * (cloud icon, info hue): a local session resumes as it is, while a cloud one
 * is first brought over by `claude --teleport`, which checks out its branch
 * and refuses a working tree with uncommitted changes. The user should know
 * which of the two a click starts.
 *
 * The listing comes from ClaudeCloudSessionsService through
 * `api.claude.cloudSessions`; everything here is markup and event wiring, and
 * never throws at its caller: a list that cannot be read is a message in the
 * tab, not a broken dialog.
 */

'use strict';

const { escapeHtml } = require('../../../utils');
const { t } = require('../../../i18n');
const { formatRelativeTime, truncateText } = require('./sessionCards');

const CLOUD_SVG_DEFS = `<svg style="display:none" xmlns="http://www.w3.org/2000/svg">
  <symbol id="sc-cloud" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></symbol>
  <symbol id="sc-external" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></symbol>
  <symbol id="sc-branch" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></symbol>
  <symbol id="sc-clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></symbol>
  <symbol id="sc-download" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></symbol>
  <symbol id="sc-monitor" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></symbol>
  <symbol id="sc-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></symbol>
</svg>`;

/**
 * The listing, never a rejection.
 *
 * @param {Object} api - window.electron_api
 * @param {{ accountId?: string|null, projectPaths?: string[], force?: boolean }} [params]
 * @returns {Promise<{ ok: boolean, sessions?: Object[], reason?: string, repos: Object<string, string[]> }>}
 */
async function loadCloudSessions(api, { accountId = null, projectPaths = [], force = false } = {}) {
  try {
    const res = await api?.claude?.cloudSessions?.({ accountId, projectPaths, force });
    if (res && typeof res === 'object') {
      const links = res.links && typeof res.links === 'object' ? res.links : {};
      // A session already brought over carries its local copy, so a click
      // resumes that copy instead of teleporting a second one.
      const sessions = Array.isArray(res.sessions) ? res.sessions.map(s => ({ ...s, local: links[s.id] || null })) : res.sessions;
      return { repos: {}, ...res, links, sessions };
    }
  } catch (_) { /* reported below like any other unreadable answer */ }
  return { ok: false, reason: 'unavailable', repos: {}, links: {} };
}

/**
 * Split a listing for one project: the sessions of the repository it is a
 * checkout of, the sessions tied to no repository (which any project can
 * take), and how many others there are.
 *
 * A session started with `claude --cloud` from a local checkout is uploaded
 * as a git bundle and keeps no repository at all; the CLI teleports such a
 * session from any directory, so it is offered everywhere rather than nowhere.
 *
 * @param {Object} listing
 * @param {string} projectPath
 * @returns {{ mine: Object[], unbound: Object[], otherCount: number, hasRepo: boolean }}
 */
function sessionsForProject(listing, projectPath) {
  const slugs = new Set((listing?.repos && listing.repos[projectPath]) || []);
  const all = listing?.ok && Array.isArray(listing.sessions) ? listing.sessions : [];
  const mine = all.filter(s => s.repo && slugs.has(s.repo));
  const unbound = all.filter(s => !s.repo);
  return { mine, unbound, otherCount: all.length - mine.length - unbound.length, hasRepo: slugs.size > 0 };
}

/**
 * Every session grouped by repository, each group with the local projects it
 * can be continued in. Groups come newest first; sessions without a
 * repository come last, in a group of their own.
 *
 * @param {Object} listing
 * @param {Object[]} projects - projectsState's projects
 * @returns {Array<{ slug: string|null, repoUrl: string|null, sessions: Object[], projects: Object[] }>}
 */
function groupByRepo(listing, projects) {
  const all = listing?.ok && Array.isArray(listing.sessions) ? listing.sessions : [];
  const groups = new Map();
  for (const s of all) {
    const key = s.repo || '';
    if (!groups.has(key)) groups.set(key, { slug: s.repo || null, repoUrl: s.repoUrl || null, sessions: [], projects: [] });
    groups.get(key).sessions.push(s);
  }
  const repos = listing?.repos || {};
  for (const g of groups.values()) {
    // No repository: any project can take these (see sessionsForProject).
    g.projects = g.slug
      ? (projects || []).filter(p => p && p.path && (repos[p.path] || []).includes(g.slug))
      : (projects || []).filter(p => p && p.path);
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.slug !== !b.slug) return a.slug ? -1 : 1;
    return (Date.parse(b.sessions[0]?.lastActivityAt) || 0) - (Date.parse(a.sessions[0]?.lastActivityAt) || 0);
  });
}

function activityHtml(activity) {
  if (activity === 'running') {
    return `<span class="session-cloud-activity session-cloud-activity--running">${escapeHtml(t('cloudSessions.running'))}</span>`;
  }
  if (activity === 'waiting') {
    return `<span class="session-cloud-activity session-cloud-activity--waiting">${escapeHtml(t('cloudSessions.waiting'))}</span>`;
  }
  return '';
}

/**
 * One cloud session. `subtitle` says where a click takes it; `inert` cards
 * (nowhere to continue it yet) keep only the claude.ai link.
 *
 * @param {Object} s - a normalized session
 * @param {{ subtitle?: string, inert?: boolean }} [opts]
 */
function cloudCardHtml(s, { subtitle = '', inert = false } = {}) {
  const openTitle = t('cloudSessions.openOnWeb');
  const when = s.lastActivityAt ? formatRelativeTime(s.lastActivityAt) : '';
  const local = !!s.local;
  const clickTitle = t(local ? 'cloudSessions.resumeLocal' : 'cloudSessions.continueHere');
  const localBadge = local
    ? `<span class="session-cloud-local"><svg width="11" height="11"><use href="#sc-monitor"/></svg>${escapeHtml(t('cloudSessions.onThisComputer'))}</span>`
    : '';
  const arrow = local
    ? '<div class="session-card-arrow"><svg width="12" height="12"><use href="#sc-arrow"/></svg></div>'
    : '<div class="session-card-arrow session-card-arrow--cloud"><svg width="13" height="13"><use href="#sc-download"/></svg></div>';
  return `<div class="session-card session-card--cloud session-card--instant${local ? ' session-card--local-copy' : ''}${inert ? ' session-card--inert' : ''}" data-cloud-sid="${escapeHtml(s.id)}"${inert ? '' : ` role="button" tabindex="0" title="${escapeHtml(clickTitle)}"`}>
<div class="session-card-icon session-card-icon--cloud"><svg width="16" height="16"><use href="#sc-cloud"/></svg></div>
<div class="session-card-body">
<span class="session-card-title">${escapeHtml(truncateText(s.title, 80))}</span>
${subtitle ? `<span class="session-card-subtitle">${escapeHtml(subtitle)}</span>` : ''}
</div>
<div class="session-card-meta">
${localBadge}
${activityHtml(s.activity)}
${s.branch ? `<span class="session-meta-branch"><svg width="10" height="10"><use href="#sc-branch"/></svg>${escapeHtml(s.branch)}</span>` : ''}
${when ? `<span class="session-meta-item"><svg width="11" height="11"><use href="#sc-clock"/></svg>${escapeHtml(when)}</span>` : ''}
</div>
<button class="session-card-open-web" data-open-url="${escapeHtml(s.url)}" title="${escapeHtml(openTitle)}" aria-label="${escapeHtml(openTitle)}"><svg width="13" height="13"><use href="#sc-external"/></svg></button>
${inert ? '' : arrow}
</div>`;
}

/** Why the list is not there, and a way to try again. */
function failureHtml(reason) {
  const key = {
    signed_out: 'cloudSessions.signedOut',
    unauthorized: 'cloudSessions.unauthorized',
    network: 'cloudSessions.network',
  }[reason] || 'cloudSessions.unavailable';
  return `<div class="cloud-sessions-state">
<p>${escapeHtml(t(key))}</p>
<p class="cloud-sessions-hint">${escapeHtml(t('cloudSessions.terminalFallback'))}</p>
<button class="modal-btn" data-cloud-retry>${escapeHtml(t('cloudSessions.retry'))}</button>
</div>`;
}

function loadingHtml() {
  return `<div class="cloud-sessions-state cloud-sessions-state--loading"><p>${escapeHtml(t('cloudSessions.loading'))}</p></div>`;
}

/** The one-paragraph explanation both views start with. */
function introHtml() {
  return `<p class="cloud-sessions-intro">${escapeHtml(t('cloudSessions.intro'))}</p>`;
}

/**
 * Wire the clicks every cloud list shares: the claude.ai link and the retry
 * button. Returns the remover.
 */
function wireCommon(container, { api, onRetry }) {
  const onClick = (e) => {
    const web = e.target.closest('.session-card-open-web');
    if (web) {
      e.stopPropagation();
      const url = web.dataset.openUrl;
      if (url && /^https:\/\/claude\.ai\//.test(url)) api?.dialog?.openExternal?.(url);
      return true;
    }
    if (e.target.closest('[data-cloud-retry]')) {
      onRetry?.();
      return true;
    }
    return false;
  };
  return onClick;
}

/**
 * Fill the resume dialog's claude.ai tab for one project.
 *
 * @param {HTMLElement} container
 * @param {Object} deps
 * @param {Object} deps.api
 * @param {Object} deps.project
 * @param {Promise<Object>} deps.listing - from loadCloudSessions, already started
 * @param {Function} deps.reload - () => Promise<Object>, a forced re-read
 * @param {Function} deps.onTeleport - (session) => void
 * @param {Function} [deps.onShowAll] - opens Connectivity → claude.ai
 * @param {Function} [deps.onDrawn] - (listing, mine) => void, after each draw,
 *   so the caller can show a count on its tab
 * @returns {Promise<Object>} the listing that was drawn
 */
async function mountProjectCloudSessions(container, { api, project, listing, reload, onTeleport, onShowAll, onDrawn }) {
  if (!container) return null;
  let current = null;

  const draw = (res) => {
    drawInner(res);
    try {
      const split = res.ok ? sessionsForProject(res, project.path) : null;
      onDrawn?.(res, split ? [...split.mine, ...split.unbound] : []);
    } catch (_) { /* a caller's badge is not worth the list */ }
  };

  const drawInner = (res) => {
    current = res;
    if (!res.ok) {
      container.innerHTML = CLOUD_SVG_DEFS + failureHtml(res.reason);
      return;
    }
    const { mine, unbound, otherCount, hasRepo } = sessionsForProject(res, project.path);
    const others = otherCount > 0 && onShowAll
      ? `<button class="cloud-sessions-more" data-cloud-show-all>${escapeHtml(t('cloudSessions.otherRepos', { count: otherCount }))}</button>`
      : '';
    const unboundHtml = unbound.length
      ? `<div class="cloud-sessions-subhead">${escapeHtml(t('cloudSessions.unboundHeader'))}</div><div class="cloud-sessions-list">${unbound.map(s => cloudCardHtml(s)).join('')}</div>`
      : '';
    // With sessions of no repository below, why this project has none of its
    // own is a side note, not the tab's empty state.
    const note = (text) => (unbound.length
      ? `<p class="cloud-sessions-hint cloud-sessions-note">${escapeHtml(text)}</p>`
      : `<div class="cloud-sessions-state"><p>${escapeHtml(text)}</p></div>`);
    let mineHtml;
    if (!hasRepo) {
      mineHtml = note(t('cloudSessions.noRepo'));
    } else if (!mine.length) {
      mineHtml = note(t('cloudSessions.emptyForRepo', { repo: res.repos[project.path][0] }));
    } else {
      mineHtml = `<div class="cloud-sessions-list">${mine.map(s => cloudCardHtml(s, { subtitle: s.repo })).join('')}</div>`;
    }
    container.innerHTML = `${CLOUD_SVG_DEFS}${mine.length || unbound.length ? introHtml() : ''}${mineHtml}${unboundHtml}${others}`;
  };

  const common = wireCommon(container, {
    api,
    onRetry: async () => {
      container.innerHTML = loadingHtml();
      draw(await reload());
    },
  });
  const activate = (e) => {
    const card = e.target.closest('.session-card--cloud:not(.session-card--inert)');
    if (!card) return;
    const session = current?.ok && current.sessions.find(s => s.id === card.dataset.cloudSid);
    if (session) onTeleport(session);
  };
  container.addEventListener('click', (e) => {
    if (common(e)) return;
    if (e.target.closest('[data-cloud-show-all]')) { onShowAll?.(); return; }
    activate(e);
  });
  container.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      if (e.target.closest('.session-card--cloud')) { e.preventDefault(); activate(e); }
    }
  });

  container.innerHTML = loadingHtml();
  draw(await listing);
  return current;
}

/**
 * Fill Connectivity → claude.ai's session list: every session, grouped by
 * repository.
 *
 * @param {HTMLElement} container
 * @param {Object} deps
 * @param {Object} deps.api
 * @param {Function} deps.getProjects - () => local projects
 * @param {Function} deps.onTeleport - (project, session) => void
 * @param {Function} deps.onClone - (group, session) => void
 * @returns {{ refresh: (force?: boolean) => Promise<void> }}
 */
function mountAllCloudSessions(container, { api, getProjects, onTeleport, onClone }) {
  let groups = [];
  let seq = 0;

  const findSession = (sid) => {
    for (const g of groups) {
      const s = g.sessions.find(x => x.id === sid);
      if (s) return { group: g, session: s };
    }
    return null;
  };

  const groupHtml = (g, gi) => {
    let target;
    if (!g.slug && !g.projects.length) {
      target = `<span class="cloud-group-target">${escapeHtml(t('cloudSessions.noRepoGroupHint'))}</span>`;
    } else if (g.projects.length === 1) {
      target = `<span class="cloud-group-target">${escapeHtml(t('cloudSessions.continuesIn', { project: g.projects[0].name }))}</span>`;
    } else if (g.projects.length > 1) {
      target = `<label class="cloud-group-target">${escapeHtml(t('cloudSessions.continueInLabel'))}
<select class="cloud-group-project" data-group="${gi}">${g.projects.map((p, i) => `<option value="${i}">${escapeHtml(p.name)}</option>`).join('')}</select></label>`;
    } else {
      target = `<button class="crp-row-btn cloud-group-clone" data-clone-group="${gi}">${escapeHtml(t('cloudSessions.cloneRepo'))}</button>`;
    }
    const inert = !g.slug && !g.projects.length;
    const subtitle = g.slug && !g.projects.length ? t('cloudSessions.cloneFirst') : '';
    return `<div class="cloud-group" data-group="${gi}">
<div class="cloud-group-head">
<span class="cloud-group-repo">${escapeHtml(g.slug || t('cloudSessions.noRepoGroup'))}</span>
<span class="session-group-count">${g.sessions.length}</span>
${target}
</div>
${g.sessions.map(s => cloudCardHtml(s, { subtitle, inert })).join('')}
</div>`;
  };

  const draw = (res) => {
    if (!res.ok) {
      container.innerHTML = CLOUD_SVG_DEFS + failureHtml(res.reason);
      return;
    }
    groups = groupByRepo(res, getProjects());
    if (!groups.length) {
      container.innerHTML = `<div class="crp-empty"><div>${escapeHtml(t('cloudSessions.emptyAll'))}</div></div>`;
      return;
    }
    const truncated = res.truncated ? `<p class="cloud-sessions-hint">${escapeHtml(t('cloudSessions.truncated'))}</p>` : '';
    container.innerHTML = `${CLOUD_SVG_DEFS}${introHtml()}${groups.map(groupHtml).join('')}${truncated}`;
  };

  const refresh = async (force = false) => {
    const mine = ++seq;
    container.innerHTML = loadingHtml();
    const projects = (getProjects() || []).filter(p => p && p.path);
    const res = await loadCloudSessions(api, { accountId: null, projectPaths: projects.map(p => p.path), force });
    if (mine !== seq) return;
    draw(res);
  };

  const common = wireCommon(container, { api, onRetry: () => refresh(true) });
  const targetProject = (g) => {
    if (!g.projects.length) return null;
    const gi = groups.indexOf(g);
    const select = container.querySelector(`select.cloud-group-project[data-group="${gi}"]`);
    const idx = select ? Number(select.value) : 0;
    return g.projects[idx] || g.projects[0];
  };
  const activate = (card) => {
    const found = findSession(card.dataset.cloudSid);
    if (!found) return;
    const project = targetProject(found.group);
    // Already brought over: the caller resumes the copy where it was made.
    if (project || found.session.local) onTeleport(project, found.session);
    else if (found.group.slug) onClone(found.group, found.session);
  };
  container.addEventListener('click', (e) => {
    if (common(e)) return;
    const clone = e.target.closest('[data-clone-group]');
    if (clone) {
      const g = groups[Number(clone.dataset.cloneGroup)];
      if (g) onClone(g, null);
      return;
    }
    if (e.target.closest('select, label')) return;
    const card = e.target.closest('.session-card--cloud:not(.session-card--inert)');
    if (card) activate(card);
  });
  container.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('session-card--cloud')) {
      e.preventDefault();
      if (!e.target.classList.contains('session-card--inert')) activate(e.target);
    }
  });

  return { refresh };
}

module.exports = {
  CLOUD_SVG_DEFS,
  loadCloudSessions,
  sessionsForProject,
  groupByRepo,
  cloudCardHtml,
  mountProjectCloudSessions,
  mountAllCloudSessions,
};
