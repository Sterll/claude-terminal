/**
 * Dashboard briefing
 *
 * The blocks that open the dashboard: what this week cost and took, what to
 * pick up, what is waiting, and how the last two weeks went. The page used to
 * open on code statistics and contributor lists, numbers that rarely change
 * and never ask anything of the reader; those now sit folded at the bottom.
 *
 * Everything here is built from data the app already collects: git status,
 * GitHub runs and pull requests, time tracking, the Claude transcripts (for
 * sessions and cost) and the TODO scan. Builders are pure and return markup;
 * the async loaders cache per project so the several paints of one dashboard
 * render do not each go back to main.
 */

'use strict';

const { t, getCurrentLanguage } = require('../../i18n');
const { escapeHtml } = require('../../utils');
const { formatDuration } = require('../../utils/format');
const { connectButtonHtml } = require('../../ui/components/GitHubConnectModal');

const api = window.electron_api;

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_DAYS = 14;
const LOAD_TTL = 30 * 1000;
const TODO_TTL = 5 * 60 * 1000;
// The TODO scan stops at this many matches, so a full count reads "50+".
const TODO_SCAN_CAP = 50;

// ── Dates ───────────────────────────────────────────────────────────────────

function startOfDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Monday 00:00 of the week holding `now`, local time. */
function weekStart(now = Date.now()) {
  const d = new Date(startOfDay(now));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The last `count` local days, oldest first, as YYYY-MM-DD keys. */
function lastDays(count, now = Date.now()) {
  const out = [];
  const d = new Date(startOfDay(now));
  d.setDate(d.getDate() - (count - 1));
  for (let i = 0; i < count; i++) {
    out.push(dayKey(d.getTime()));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function agoLabel(ms, now = Date.now()) {
  const mins = Math.floor((now - ms) / 60000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor((startOfDay(now) - startOfDay(ms)) / DAY_MS);
  if (mins < 1) return t('dashboard.sessionRecaps.ago.justNow');
  if (mins < 60) return t('dashboard.sessionRecaps.ago.minutes', { n: mins });
  if (days === 0) return t('dashboard.sessionRecaps.ago.hours', { n: hours });
  if (days === 1) return t('dashboard.sessionRecaps.ago.yesterday');
  return t('dashboard.sessionRecaps.ago.days', { n: days });
}

// ── Formatting ──────────────────────────────────────────────────────────────

function locale() {
  try {
    return getCurrentLanguage() || undefined;
  } catch {
    return undefined;
  }
}

function formatUsd(value) {
  const n = Number(value) || 0;
  return new Intl.NumberFormat(locale(), {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    maximumFractionDigits: n >= 100 ? 0 : 2,
  }).format(n);
}

// ── Derived figures ─────────────────────────────────────────────────────────

/**
 * Tracked time since `from`. Recorded sessions are clipped to the window; the
 * session running right now is not recorded yet, so it is recovered from
 * `today`, which counts it.
 *
 * @param {Array<{startTime: string, endTime: string}>} sessions
 * @param {{ today: number }} times - getProjectTimes() result
 */
function timeSince(sessions, times, from, now = Date.now()) {
  const clip = (start) => (sessions || []).reduce((sum, s) => {
    const a = Math.max(new Date(s.startTime).getTime(), start);
    const b = Math.min(new Date(s.endTime).getTime(), now);
    return b > a ? sum + (b - a) : sum;
  }, 0);
  const running = Math.max(0, (times?.today || 0) - clip(startOfDay(now)));
  return clip(from) + running;
}

function commitTime(commit) {
  const ms = new Date(commit?.isoDate || commit?.date).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function commitsSince(commits, from) {
  if (!Array.isArray(commits)) return null;
  return commits.filter(c => (commitTime(c) ?? -1) >= from).length;
}

function commitsByDay(commits) {
  const out = {};
  for (const c of commits || []) {
    const ms = commitTime(c);
    if (ms === null) continue;
    const key = dayKey(ms);
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

/** State of the latest CI run: 'success' | 'failure' | 'running' | null. */
function ciState(workflowRuns) {
  const run = workflowRuns?.runs?.[0];
  if (!run) return null;
  if (run.status === 'in_progress' || run.status === 'queued') return 'running';
  if (run.conclusion === 'success') return 'success';
  if (run.conclusion === 'failure') return 'failure';
  return null;
}

/**
 * Whether GitHub could not be asked for this project's CI and pull requests:
 * not connected, or the saved login refused. Null when it answered, or when
 * the project is not on GitHub at all.
 * @returns {{ expired: boolean }|null}
 */
function githubSignIn(workflowRuns, pullRequests) {
  const missing = [workflowRuns, pullRequests].filter(r => r && !r.notGitHub && r.authenticated === false);
  if (!missing.length) return null;
  return { expired: missing.some(r => r.expired) };
}

function openPullRequests(pullRequests) {
  return (pullRequests?.pullRequests || []).filter(pr => pr.state === 'open');
}

/**
 * What is waiting on this project, most pressing first.
 *
 * Each row carries the glyph for what it *is* rather than one glyph per tone:
 * three rows drawn as three identical warning triangles say less than an arrow
 * up, a pencil and a failing check.
 *
 * @returns {Array<{ tone: string, icon: string, text: string, url?: string }>}
 */
function todoItems({ gitInfo = {}, workflowRuns, pullRequests, conflicts = [], todoCount = null }) {
  const items = [];
  if (conflicts.length) {
    items.push({ tone: 'danger', icon: 'branch', text: t('dashboard.brief.todo.conflicts', { count: conflicts.length }) });
  }
  // Without GitHub the CI and pull request lines below say nothing, which
  // reads as "all clear": say what is missing instead, with the way to fix it.
  const signIn = githubSignIn(workflowRuns, pullRequests);
  if (signIn) {
    items.push({
      tone: 'warning',
      icon: 'github',
      text: t(signIn.expired ? 'dashboard.brief.todo.githubExpired' : 'dashboard.brief.todo.githubConnect'),
      connectGitHub: true,
      expired: signIn.expired,
    });
  }
  const run = workflowRuns?.runs?.[0];
  const ci = ciState(workflowRuns);
  if (ci === 'failure') items.push({ tone: 'danger', icon: 'warn', text: t('dashboard.brief.todo.ciFailed', { name: run.name || 'CI' }), url: run.url || run.html_url });
  else if (ci === 'running') items.push({ tone: 'info', icon: 'ci', text: t('dashboard.brief.todo.ciRunning', { name: run.name || 'CI' }), url: run.url || run.html_url });

  const files = gitInfo.files || {};
  const changed = (files.staged?.length || 0) + (files.unstaged?.length || 0) + (files.untracked?.length || 0);
  if (changed) items.push({ tone: 'warning', icon: 'edit', text: t('dashboard.filesChanged', { count: changed }) });

  const ab = gitInfo.aheadBehind || {};
  if (ab.hasRemote && !ab.notTracking) {
    if (ab.ahead > 0) items.push({ tone: 'info', icon: 'up', text: t('dashboard.brief.todo.unpushed', { count: ab.ahead }) });
    if (ab.behind > 0) items.push({ tone: 'info', icon: 'down', text: t('dashboard.brief.todo.behind', { count: ab.behind }) });
  }

  const prs = openPullRequests(pullRequests);
  if (prs.length) items.push({ tone: 'purple', icon: 'branch', text: t('dashboard.openPrs', { count: prs.length }), url: prs[0].url || prs[0].html_url });

  if (todoCount) {
    items.push({ tone: 'muted', icon: 'code', text: t('dashboard.brief.todo.todos', { count: todoCount >= TODO_SCAN_CAP ? `${TODO_SCAN_CAP}+` : todoCount }) });
  }
  return items;
}

// ── Icons ───────────────────────────────────────────────────────────────────
//
// 24x24 single-glyph markup, drawn at 14px in a fixed slot. Static strings
// from this file only: `icon()` interpolates its argument into markup, so it
// must never be reached by a project name, a branch, a ticket or a host.

const ICONS = {
  cost: '<path d="M11.8 10.9c-2.27-.59-3-1.2-3-2.15 0-1.09 1.01-1.85 2.7-1.85 1.78 0 2.44.85 2.5 2.1h2.21c-.07-1.72-1.12-3.3-3.21-3.81V3h-3v2.16c-1.94.42-3.5 1.68-3.5 3.61 0 2.31 1.91 3.46 4.7 4.13 2.5.6 3 1.48 3 2.41 0 .69-.49 1.79-2.7 1.79-2.06 0-2.87-.92-2.98-2.1h-2.2c.12 2.19 1.76 3.42 3.68 3.83V21h3v-2.15c1.95-.37 3.5-1.5 3.5-3.55 0-2.84-2.43-3.81-4.7-4.4z"/>',
  time: '<path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/>',
  commit: '<path d="M12 7c-2.42 0-4.44 1.72-4.9 4H2v2h5.1c.46 2.28 2.48 4 4.9 4s4.44-1.72 4.9-4H22v-2h-5.1c-.46-2.28-2.48-4-4.9-4zm0 8c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3z"/>',
  ci: '<path d="M12 2a10 10 0 100 20 10 10 0 000-20zm-1.1 14.6l-4-4L8.3 11l2.6 2.6 4.8-4.9 1.4 1.4-6.2 6.5z"/>',
  projects: '<path d="M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z"/>',
  resume: '<path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/>',
  attention: '<path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5S10.5 3.17 10.5 4v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/>',
  activity: '<path d="M5 9.2h3V19H5zm5.6-4.2h2.8v14h-2.8zm5.6 8H19v6h-2.8z"/>',
  stats: '<path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM9 17H7v-7h2v7zm4 0h-2V7h2v10zm4 0h-2v-4h2v4z"/>',
  check: '<path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>',
  alert: '<path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/>',
  warn: '<path d="M12 2a10 10 0 100 20 10 10 0 000-20zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>',
  edit: '<path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 000-1.41l-2.34-2.34a.996.996 0 00-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>',
  up: '<path d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z"/>',
  down: '<path d="M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8 8-8z"/>',
  branch: '<path d="M6 2a3 3 0 0 0-3 3c0 1.28.81 2.38 1.94 2.81A4 4 0 0 0 9 12H6a3 3 0 0 0 0 6 3 3 0 0 0 2.94-2.41A4 4 0 0 0 13 12v-1.17A3 3 0 0 0 15 8a3 3 0 0 0-3-3 3 3 0 0 0-2.24 1.01A4 4 0 0 0 6 2z"/>',
  code: '<path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/>',
  github: '<path d="M12 2C6.48 2 2 6.48 2 12c0 4.42 2.87 8.17 6.84 9.5.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.56-1.11-4.56-4.95 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.02a9.6 9.6 0 015 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.38.2 2.4.1 2.65.64.7 1.03 1.59 1.03 2.68 0 3.85-2.34 4.7-4.57 4.95.36.31.68.92.68 1.85v2.74c0 .26.18.58.69.48A9.98 9.98 0 0022 12c0-5.52-4.48-10-10-10z"/>',
  external: '<path d="M19 19H5V5h7V3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/>',
  dot: '<circle cx="12" cy="12" r="5"/>',
  wait: '<path d="M6 2v6h.01L6 8.01 10 12l-4 4 .01.01H6V22h12v-5.99h-.01L18 16l-4-4 4-3.99-.01-.01H18V2H6zm10 14.5V20H8v-3.5l4-4 4 4zm-4-5l-4-4V4h8v3.5l-4 4z"/>',
};

/** @param {keyof ICONS} name */
function icon(name) {
  const glyph = ICONS[name];
  return glyph ? `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${glyph}</svg>` : '';
}

// ── Builders ────────────────────────────────────────────────────────────────

/**
 * The head every block on the page shares: an icon that lights up with the
 * block, a sentence-case title, how many rows are under it, and whatever the
 * block puts on the right. Same shape as the chat's side column.
 *
 * @param {{ icon?: string, title: string, count?: number|string|null, trailing?: string }} o
 *   `trailing` is markup the caller owns and must have escaped itself.
 */
function sectionHeadHtml({ icon: iconName = null, title, count = null, trailing = '' }) {
  const countHtml = count === null || count === undefined || count === 0
    ? ''
    : `<span class="dash-head-count">${escapeHtml(String(count))}</span>`;
  return `
    <div class="dash-head">
      ${iconName ? `<span class="dash-head-icon">${icon(iconName)}</span>` : ''}
      <h3 class="dash-head-title">${escapeHtml(title)}</h3>
      ${countHtml}
      ${trailing ? `<div class="dash-head-trailing">${trailing}</div>` : ''}
    </div>`;
}

/**
 * @param {Array<{ key?: string, value: string, label: string, tone?: string, pending?: boolean,
 *   title?: string, icon?: string, spark?: number[], delta?: { text: string, tone: string, title?: string } }>} cards
 *   `title` is a tooltip, for a figure that is withheld and says why.
 *   `delta` is a change against an earlier span, under the label.
 */
function buildMetricsHtml(cards) {
  return `
    <div class="dash-metrics">
      ${cards.map(c => `
        <div class="dash-metric${c.tone ? ` tone-${c.tone}` : ''}"${c.key ? ` data-metric="${c.key}"` : ''}${c.title ? ` title="${escapeHtml(c.title)}"` : ''}>
          ${c.icon ? `<span class="dash-metric-icon">${icon(c.icon)}</span>` : ''}
          <div class="dash-metric-body">
            <div class="dash-metric-value${c.pending ? ' pending' : ''}">${escapeHtml(c.value)}</div>
            <div class="dash-metric-label">${escapeHtml(c.label)}</div>
            ${c.delta ? `<div class="dash-metric-delta tone-${c.delta.tone}"${c.delta.title ? ` title="${escapeHtml(c.delta.title)}"` : ''}>${escapeHtml(c.delta.text)}</div>` : ''}
          </div>
          ${Array.isArray(c.spark) && c.spark.some(v => v > 0) ? sparklineHtml(c.spark, 'dash-metric-spark') : ''}
        </div>`).join('')}
    </div>`;
}

function ciMetric(workflowRuns, pullRequests) {
  // "No CI" and "0 open PRs" would be guesses: GitHub was not asked.
  if (githubSignIn(workflowRuns, pullRequests)) {
    return { key: 'ci', value: '-', label: t('dashboard.brief.ci.notConnected') };
  }
  const ci = ciState(workflowRuns);
  const prs = openPullRequests(pullRequests).length;
  const value = ci === 'success' ? t('dashboard.brief.ci.success')
    : ci === 'failure' ? t('dashboard.brief.ci.failure')
      : ci === 'running' ? t('dashboard.brief.ci.running')
        : t('dashboard.brief.ci.none');
  const tone = ci === 'success' ? 'success' : ci === 'failure' ? 'danger' : ci === 'running' ? 'info' : null;
  return { key: 'ci', icon: 'ci', value, label: t('dashboard.openPrs', { count: prs }), tone };
}

/**
 * @param {string} slot - the `data-dash` key `replaceSlot` repaints on
 * @param {{ icon?: string, count?: number|string|null, trailing?: string }} [head]
 */
function cardHtml(slot, title, body, extraClass = '', head = {}) {
  return `
    <section class="dash-card${extraClass ? ` ${extraClass}` : ''}" data-dash="${slot}">
      ${sectionHeadHtml({ ...head, title })}
      <div class="dash-card-body">${body}</div>
    </section>`;
}

function buildTodoHtml(items, { withProject = false } = {}) {
  if (!items.length) {
    return `<div class="dash-empty-line"><span class="dash-row-icon tone-success">${icon('check')}</span>${escapeHtml(t('dashboard.brief.todo.empty'))}</div>`;
  }
  return `
    <ul class="dash-todo-list">
      ${items.map(item => `
        <li class="dash-todo-item tone-${item.tone}${item.url || item.projectIndex !== undefined ? ' clickable' : ''}"
            ${item.url ? `data-url="${escapeHtml(item.url)}"` : ''}
            ${item.projectIndex !== undefined ? `data-project-index="${item.projectIndex}"` : ''}>
          <span class="dash-row-icon">${icon(item.icon || 'dot')}</span>
          ${withProject && item.project ? `<span class="dash-todo-project">${escapeHtml(item.project)}</span>` : ''}
          <span class="dash-todo-text">${escapeHtml(item.text)}</span>
          ${item.connectGitHub ? connectButtonHtml({ expired: !!item.expired, className: 'btn-sm btn-secondary dash-todo-action' }) : ''}
          ${item.url ? `<span class="dash-row-go">${icon('external')}</span>` : ''}
        </li>`).join('')}
    </ul>`;
}

/** Sessions from `claude.sessions`, newest first. */
function sessionTitle(s) {
  return s.customTitle || s.aiTitle || s.title || s.summary || s.firstPrompt || t('timeline.untitledSession');
}

function buildResumeHtml(sessions, recap) {
  if (sessions === null) {
    return `<div class="dash-placeholder">${escapeHtml(t('common.loading'))}</div>`;
  }
  if (!sessions.length) {
    return `<div class="dash-empty-line">${escapeHtml(t('dashboard.brief.resume.empty'))}</div>`;
  }
  const rows = sessions.map((s, i) => {
    const meta = [agoLabel(new Date(s.modified).getTime())];
    if (s.messageCount) meta.push(t('timeline.messageCount', { count: s.messageCount }));
    return `
      <div class="dash-resume-row">
        <span class="dash-row-icon">${icon('resume')}</span>
        <div class="dash-resume-main">
          <div class="dash-resume-title">${escapeHtml(String(sessionTitle(s)).slice(0, 140))}</div>
          <div class="dash-resume-meta">
            <span>${escapeHtml(meta.join(' · '))}</span>
            ${s.gitBranch ? `<span class="dash-resume-branch">${icon('branch')}${escapeHtml(s.gitBranch)}</span>` : ''}
          </div>
        </div>
        <button class="dash-btn${i === 0 ? ' primary' : ''}" data-resume="${escapeHtml(s.sessionId)}">${escapeHtml(t('dashboard.brief.resume.button'))}</button>
      </div>`;
  }).join('');
  const recapHtml = recap?.summary
    ? `<div class="dash-recap"><span class="dash-recap-label">${escapeHtml(t('dashboard.brief.resume.lastRecap'))}</span>${escapeHtml(String(recap.summary).replace(/^•\s*/gm, '').split('\n').filter(Boolean).slice(0, 2).join(' · '))}</div>`
    : '';
  return rows + recapHtml;
}

/**
 * The two series the activity chart draws, for the card's head. The cost
 * series is left out when no day knows its cost (a remote project): a legend
 * for a series that is not drawn is a legend that lies.
 *
 * @param {Array<{ cost: number|null }>} days
 */
function activityLegendHtml(days) {
  const costKnown = days.some(d => d.cost !== null);
  return `
    <div class="dash-legend">
      ${costKnown ? `<span class="dash-legend-item tone-accent"><i></i>${escapeHtml(t('dashboard.brief.activity.cost'))}</span>` : ''}
      <span class="dash-legend-item tone-purple"><i></i>${escapeHtml(t('dashboard.brief.activity.commitsLegend'))}</span>
    </div>`;
}

/**
 * @param {Array<{ date: string, cost: number|null, commits: number }>} days
 */
function buildActivityHtml(days) {
  const maxCost = Math.max(...days.map(d => d.cost || 0), 0.01);
  const maxCommits = Math.max(...days.map(d => d.commits || 0), 1);
  const costKnown = days.some(d => d.cost !== null);
  const today = dayKey(Date.now());
  const bars = days.map(d => {
    const [y, m, dd] = d.date.split('-').map(Number);
    const date = new Date(y, m - 1, dd);
    const label = date.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    const parts = [label];
    if (d.cost !== null) parts.push(formatUsd(d.cost));
    parts.push(t('dashboard.brief.activity.commits', { count: d.commits }));
    const quiet = !d.commits && !(costKnown && d.cost);
    const classes = ['dash-day'];
    if (d.date === today) classes.push('is-today');
    if (weekend) classes.push('is-weekend');
    if (quiet) classes.push('is-quiet');
    return `
      <div class="${classes.join(' ')}" title="${escapeHtml(parts.join(' · '))}">
        <div class="dash-day-bars">
          ${costKnown ? `<div class="dash-day-cost" style="height:${((d.cost || 0) / maxCost) * 100}%"></div>` : ''}
          <div class="dash-day-commits" style="height:${(d.commits / maxCommits) * 100}%"></div>
        </div>
        <div class="dash-day-label">${escapeHtml(label)}</div>
      </div>`;
  }).join('');
  return `<div class="dash-days">${bars}</div>`;
}

function sparklineHtml(values, extraClass = '') {
  const max = Math.max(...values, 0.01);
  return `<div class="dash-spark${extraClass ? ` ${extraClass}` : ''}">${
    values.map(v => `<span style="height:${Math.max(v > 0 ? 8 : 0, (v / max) * 100)}%"></span>`).join('')}</div>`;
}

// ── Loaders (cached per key) ────────────────────────────────────────────────

const _cache = new Map(); // key -> { at, value, promise }

function cached(key, ttl, load) {
  const entry = _cache.get(key);
  const fresh = entry && 'value' in entry && Date.now() - entry.at < ttl;
  if (!fresh && !entry?.promise) {
    const promise = Promise.resolve()
      .then(load)
      .then(value => {
        _cache.set(key, { at: Date.now(), value });
        return value;
      })
      .catch(err => {
        console.warn(`[Dashboard] ${key} failed:`, err?.message || err);
        _cache.set(key, { at: Date.now(), value: entry?.value ?? null });
        return entry?.value ?? null;
      });
    _cache.set(key, { ...(entry || {}), promise });
  }
  const current = _cache.get(key);
  return {
    value: current && 'value' in current ? current.value : undefined,
    // A load is in flight: the caller should repaint when `ready` settles.
    pending: !!current?.promise && !fresh,
    ready: current?.promise || Promise.resolve(current?.value),
  };
}

function loadProjectCost(projectId) {
  return cached(`cost:${projectId}`, LOAD_TTL, async () => {
    if (!api.cost?.getReport) return null;
    const from = Math.min(weekStart(), startOfDay(Date.now()) - (ACTIVITY_DAYS - 1) * DAY_MS);
    const report = await api.cost.getReport({ from, projectId });
    const byDay = report?.byProject?.[0]?.byDay || {};
    const week = weekStart();
    let weekCost = 0;
    for (const [day, cost] of Object.entries(byDay)) {
      const [y, m, d] = day.split('-').map(Number);
      if (new Date(y, m - 1, d).getTime() >= week) weekCost += cost;
    }
    return { byDay, weekCost };
  });
}

function loadAllProjectsCost() {
  return cached('cost:all', LOAD_TTL, async () => {
    if (!api.cost?.getReport) return null;
    const from = Math.min(weekStart(), startOfDay(Date.now()) - 6 * DAY_MS);
    const report = await api.cost.getReport({ from });
    const week = weekStart();
    const byProject = {};
    let weekTotal = 0;
    for (const p of report?.byProject || []) {
      let weekCost = 0;
      for (const [day, cost] of Object.entries(p.byDay || {})) {
        const [y, m, d] = day.split('-').map(Number);
        if (new Date(y, m - 1, d).getTime() >= week) weekCost += cost;
      }
      weekTotal += weekCost;
      if (p.projectId) byProject[p.projectId] = { byDay: p.byDay || {}, weekCost };
    }
    return { byProject, weekTotal };
  });
}

function loadSessions(project, limit = 3) {
  return cached(`sessions:${project.path}`, LOAD_TTL, async () => {
    const list = await api.claude.sessions(project.path);
    return (Array.isArray(list) ? list : [])
      .filter(s => s?.sessionId && s.modified)
      .sort((a, b) => new Date(b.modified) - new Date(a.modified))
      .slice(0, limit);
  });
}

function loadTodoCount(project) {
  return cached(`todos:${project.path}`, TODO_TTL, async () => {
    if (!api.project?.scanTodos) return null;
    const todos = await api.project.scanTodos(project.path);
    return Array.isArray(todos) ? todos.length : null;
  });
}

function loadLatestRecap(projectId) {
  return cached(`recap:${projectId}`, LOAD_TTL, async () => {
    const { getRecaps } = require('../SessionRecapService');
    const recaps = await getRecaps(projectId);
    return recaps?.[0] || null;
  });
}

/** Test hook. */
function _resetCache() {
  _cache.clear();
}

module.exports = {
  DAY_MS,
  ACTIVITY_DAYS,
  startOfDay,
  weekStart,
  dayKey,
  lastDays,
  agoLabel,
  formatUsd,
  formatDuration,
  timeSince,
  commitsSince,
  commitsByDay,
  ciState,
  ciMetric,
  githubSignIn,
  openPullRequests,
  todoItems,
  icon,
  sectionHeadHtml,
  buildMetricsHtml,
  buildTodoHtml,
  buildResumeHtml,
  activityLegendHtml,
  buildActivityHtml,
  sparklineHtml,
  cardHtml,
  loadProjectCost,
  loadAllProjectsCost,
  loadSessions,
  loadTodoCount,
  loadLatestRecap,
  _resetCache,
};
