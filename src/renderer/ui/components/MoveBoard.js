/**
 * The sessions board on the dashboard's Cockpit, and the count it puts on the
 * Dashboard tab and the dock.
 *
 * What goes in which column is services/dashboard/moves.js. Here is what it
 * needs from outside:
 *
 * - The tabs, read from the terminals state. The board redraws when they
 *   change, at most every 300 ms.
 * - Each session's pull requests (`git.sessionOverview`, the call the chat's
 *   Git tab makes). They are read while the board is on screen, one session
 *   at a time, at most once a minute per session: GitHub is behind that
 *   call, and a board nobody looks at has nothing to say. Leaving the
 *   Dashboard tab unmounts the board (DashboardService.cancelRender), and a
 *   hidden window pauses it until it is shown again. A session needs a
 *   CLI session id and a local folder to be read; the rest show their tab
 *   state alone.
 * - The count of cards waiting on the user, kept up to date from boot
 *   (startMoveBadges) whatever the screen. It knows the pull requests the
 *   board last read, and nothing about the ones it has not.
 */

'use strict';

const { t } = require('../../i18n');
const { escapeHtml } = require('../../utils');
const { formatDuration } = require('../../utils/format');
const { buildCards, moveCount } = require('../../services/dashboard/moves');
const { verdictText } = require('./chat/sessionPrs');
const { waitDateLabel } = require('./terminal/sessionWait');

const PR_TTL_MS = 60 * 1000;
const REDRAW_MS = 300;

/** sessionId -> { at, overview } */
const _overviews = new Map();

const overviewOf = (td) => (td?.claudeSessionId ? _overviews.get(td.claudeSessionId)?.overview || null : null);

function terminalsState() {
  return require('../../state/terminals.state').terminalsState;
}

/** The project a tab belongs to: a worktree tab belongs to its parent project. */
const projectOfTab = (td) => td?.parentProjectId || td?.project?.id || null;

/**
 * The board's cards: every session, or a project's alone (the project
 * dashboard's Cockpit). A topic spanning projects shows there with its
 * sessions in that project.
 */
function currentCards(projectId = null) {
  const all = terminalsState().get().terminals;
  const terminals = projectId ? new Map([...all].filter(([, td]) => projectOfTab(td) === projectId)) : all;
  return buildCards(terminals, overviewOf);
}

// ── Pull requests ────────────────────────────────────────────────────────────

/** The folder a session's git activity is read under; null for a remote one. */
function sessionPath(td) {
  const p = td.cwd || td.project?.path || null;
  return typeof p === 'string' && !p.includes('://') ? p : null;
}

/**
 * Read the overviews that are missing or older than PR_TTL_MS, one after the
 * other, calling `onRead` after each so the board fills in as they land.
 * @returns {Promise<number>} how many were read
 */
async function refreshOverviews(onRead = () => {}, { isLive = () => true, now = Date.now, only = null } = {}) {
  const api = window.electron_api;
  if (!api?.git?.sessionOverview) return 0;
  const due = [];
  for (const td of terminalsState().get().terminals.values()) {
    const sessionId = td.claudeSessionId;
    const projectPath = sessionPath(td);
    if (!sessionId || !projectPath || td.isBasic) continue;
    // A project's Cockpit reads that project's sessions only.
    if (only && !only(td)) continue;
    const cached = _overviews.get(sessionId);
    if (cached && now() - cached.at < PR_TTL_MS) continue;
    if (!due.some((d) => d.sessionId === sessionId)) due.push({ sessionId, projectPath });
  }
  let read = 0;
  for (const { sessionId, projectPath } of due) {
    if (!isLive()) break;
    try {
      const overview = await api.git.sessionOverview({ projectPath, sessionId });
      _overviews.set(sessionId, { at: now(), overview: overview || null });
      read++;
      onRead();
    } catch (e) {
      // Kept as read so a failing session is not asked again on every pass.
      _overviews.set(sessionId, { at: now(), overview: null });
    }
  }
  return read;
}

// ── Drawing ──────────────────────────────────────────────────────────────────

/** How long it has waited; nothing under a minute, where "0m" only adds noise. */
function age(since, now = Date.now()) {
  return since && now - since >= 60 * 1000 ? formatDuration(now - since) : '';
}

function reasonText(reason) {
  if (reason.kind === 'until') {
    const head = t('dashboard.moves.until', { date: waitDateLabel(reason.at) });
    return reason.reason ? `${head} · ${reason.reason}` : head;
  }
  if (reason.kind === 'session') {
    if (reason.reason === 'permission') return t('dashboard.moves.reason.permission', { tool: reason.tool || '?' });
    if (reason.reason === 'due' && reason.title) return t('dashboard.moves.reason.dueTitled', { title: reason.title });
    if (reason.reason === 'action' && reason.title) return t('dashboard.moves.reason.actionTitled', { title: reason.title });
    return t(`dashboard.moves.reason.${reason.reason}`);
  }
  const text = verdictText(reason.verdict);
  return reason.pr?.number ? `${text} · #${reason.pr.number}` : text;
}

function reasonHtml(reason, now) {
  const tone = reason.kind === 'until' ? 'muted'
    : reason.kind === 'session' ? (reason.reason === 'error' ? 'danger' : 'accent')
      : (reason.verdict.group === 'action' ? 'danger' : reason.verdict.group === 'ready' ? 'success' : 'muted');
  const when = reason.kind === 'session' ? age(reason.since, now) : '';
  const target = reason.kind === 'pr' && reason.pr?.url
    ? `data-url="${escapeHtml(reason.pr.url)}"`
    : `data-tab-id="${escapeHtml(String(reason.tabId))}"`;
  const who = (reason.kind === 'session' || reason.kind === 'until') && reason.tabName ? `<span class="move-reason-tab">${escapeHtml(reason.tabName)}</span>` : '';
  return `<button type="button" class="move-reason" data-tone="${tone}" ${target}>
    <span class="move-reason-dot"></span><span class="move-reason-text">${escapeHtml(reasonText(reason))}</span>${who}${when ? `<span class="move-reason-age">${escapeHtml(when)}</span>` : ''}
  </button>`;
}

function cardHtml(card, now) {
  const head = card.topic
    ? `<span class="topic-chip" data-topic-color="${escapeHtml(card.topic.color || '')}">${escapeHtml(card.title)}</span>`
    : `<span class="move-card-title">${escapeHtml(card.title)}</span>`;
  const projects = card.projects.length ? `<span class="move-card-projects">${escapeHtml(card.projects.join(' · '))}</span>` : '';
  let body;
  if (card.column === 'you') {
    body = card.reasons.slice(0, 3).map((r) => reasonHtml(r, now)).join('')
      + (card.reasons.length > 3 ? `<div class="move-card-more">${escapeHtml(t('dashboard.moves.more', { count: card.reasons.length - 3 }))}</div>` : '');
  } else if (card.column === 'working') {
    body = `<div class="move-card-line"><span class="move-working-dots"></span>${escapeHtml(t('dashboard.moves.working', { count: card.working }))}</div>`;
  } else if (card.column === 'others') {
    body = card.waiting.slice(0, 2).map((r) => reasonHtml(r, now)).join('');
  } else {
    // Resting with every pull request merged: what is left is closing the topic.
    body = `<div class="move-card-line">${escapeHtml(card.allMerged ? t('dashboard.moves.allMerged') : t('dashboard.moves.sessions', { count: card.sessions }))}</div>`
      + (card.allMerged && card.topic ? `<button type="button" class="move-card-close" data-topic-id="${escapeHtml(card.topic.id)}">${escapeHtml(t('topics.closeTitle'))}</button>` : '');
  }
  return `<div class="move-card" data-column="${card.column}" data-tab-id="${escapeHtml(String(card.tabIds[0]))}" tabindex="0" role="button">
    <div class="move-card-head">${head}${projects}</div>
    ${body}
  </div>`;
}

function boardHtml(cards, now = Date.now()) {
  const columns = [
    ['you', t('dashboard.moves.col.you'), t('dashboard.moves.empty.you')],
    ['working', t('dashboard.moves.col.working'), ''],
    ['others', t('dashboard.moves.col.others'), ''],
    ['resting', t('dashboard.moves.col.resting'), ''],
  ];
  const count = moveCount(cards);
  return `
    <div class="move-board-head">
      <h3>${escapeHtml(t('dashboard.moves.title'))}</h3>
      <span class="dash-muted">${escapeHtml(count ? t('dashboard.moves.count', { count }) : t('dashboard.moves.none'))}</span>
    </div>
    <div class="move-board-cols">
      ${columns.map(([id, label, empty]) => {
        const list = cards.filter((c) => c.column === id);
        return `<div class="move-col" data-column="${id}">
          <div class="move-col-head"><span class="move-col-dot"></span>${escapeHtml(label)}<span class="move-col-count">${list.length}</span></div>
          ${list.length ? list.map((c) => cardHtml(c, now)).join('') : (empty ? `<div class="move-col-empty">${escapeHtml(empty)}</div>` : '')}
        </div>`;
      }).join('')}
    </div>`;
}

// ── Mount ────────────────────────────────────────────────────────────────────

let _current = null;

/** The window is minimised or behind another one: nobody can see the board. */
const windowHidden = () => typeof document !== 'undefined' && document.hidden === true;

/**
 * Draw the board into `host` and keep it current until the host leaves the
 * page, another board is mounted or unmount() is called (the Dashboard tab
 * being left). Hidden while there is no Claude session.
 *
 * While the window is hidden it reads and redraws nothing, and catches up
 * (a redraw, then the pull requests past their minute) once it is shown.
 * @returns {() => void} dispose
 */
function mount(host, { projectId = null } = {}) {
  _current?.dispose();
  let disposed = false;
  let timer = null;
  let poll = null;

  const attached = () => !disposed && host.isConnected;
  const live = () => attached() && !windowHidden();
  const draw = () => {
    timer = null;
    if (!attached()) { dispose(); return; }
    if (!live()) return;
    const cards = currentCards(projectId);
    host.hidden = cards.length === 0;
    if (cards.length) host.innerHTML = boardHtml(cards);
    // The badges count every project, whatever this board shows.
    updateBadges(projectId ? currentCards() : cards);
  };
  // Nothing to schedule while hidden: the board redraws when it is shown.
  const schedule = () => { if (!timer && live()) timer = setTimeout(draw, REDRAW_MS); };

  host.classList.add('move-board');
  host.addEventListener('click', onClick);
  host.addEventListener('keydown', onKey);
  const unsubscribe = terminalsState().subscribe(schedule);
  const readPrs = () => refreshOverviews(schedule, { isLive: live, only: projectId ? (td) => projectOfTab(td) === projectId : null }).catch(() => {});
  poll = setInterval(() => { if (!attached()) dispose(); else if (live()) readPrs(); }, PR_TTL_MS);
  const onVisibility = () => {
    if (!attached()) { dispose(); return; }
    if (!live()) return;
    draw();
    readPrs();
  };
  document.addEventListener('visibilitychange', onVisibility);
  draw();
  if (live()) readPrs();

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    clearInterval(poll);
    unsubscribe?.();
    document.removeEventListener('visibilitychange', onVisibility);
    host.removeEventListener('click', onClick);
    host.removeEventListener('keydown', onKey);
    if (_current?.dispose === dispose) _current = null;
  }
  _current = { dispose, host };
  return dispose;
}

/**
 * Stop the board mounted under `container` (any board when none is given):
 * no more reads, redraws or timers. The Dashboard tab calls it when it is
 * left, since its content stays in the page, hidden, with the board in it;
 * the next visit renders the dashboard, which mounts a new board.
 * @returns {boolean} whether a board was stopped
 */
function unmount(container = null) {
  if (!_current) return false;
  if (container && !container.contains(_current.host)) return false;
  _current.dispose();
  return true;
}

function onClick(e) {
  const close = e.target.closest('.move-card-close');
  if (close) {
    e.stopPropagation();
    require('./TerminalManager').confirmCloseTopic(close.dataset.topicId);
    return;
  }
  const reason = e.target.closest('.move-reason');
  if (reason?.dataset.url) {
    e.stopPropagation();
    window.electron_api?.dialog?.openExternal?.(reason.dataset.url);
    return;
  }
  const target = reason || e.target.closest('.move-card');
  if (target?.dataset.tabId) reveal(target.dataset.tabId);
}

function onKey(e) {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('move-card')) {
    e.preventDefault();
    reveal(e.target.dataset.tabId);
  }
}

/** dataset ids are strings; PTY tab ids are numbers. */
function reveal(tabIdText) {
  for (const id of terminalsState().get().terminals.keys()) {
    if (String(id) === String(tabIdText)) {
      require('./TerminalManager').revealTab(id);
      return;
    }
  }
}

// ── Badges ───────────────────────────────────────────────────────────────────

let _lastBadge = null;

/** The count on the Dashboard tab and the dock: cards waiting on the user. */
function updateBadges(cards = currentCards()) {
  const count = moveCount(cards);
  if (count === _lastBadge) return count;
  _lastBadge = count;
  const tab = document.querySelector('.nav-tab[data-tab="dashboard"]');
  if (tab) {
    let badge = tab.querySelector('.nav-tab-badge');
    if (count && !badge) {
      badge = document.createElement('span');
      badge.className = 'nav-tab-badge';
      // What it counts is the Cockpit's: the click lands there, then opens the
      // dashboard as the tab's own click does.
      badge.addEventListener('click', () => require('../../services/DashboardService').focusCockpit());
      tab.appendChild(badge);
    }
    if (badge) {
      if (count) {
        badge.textContent = String(count);
        badge.title = t('dashboard.moves.count', { count });
      } else badge.remove();
    }
  }
  window.electron_api?.app?.setBadgeCount?.(count, count ? t('dashboard.moves.count', { count }) : '');
  return count;
}

let _badgeTimer = null;

/** Keep the badges current from boot, whatever the screen. */
function startMoveBadges() {
  updateBadges();
  return terminalsState().subscribe(() => {
    if (_badgeTimer) return;
    _badgeTimer = setTimeout(() => { _badgeTimer = null; updateBadges(); }, REDRAW_MS);
  });
}

function _reset() {
  _overviews.clear();
  _current?.dispose();
  _current = null;
  _lastBadge = null;
  clearTimeout(_badgeTimer);
  _badgeTimer = null;
}

module.exports = {
  mount,
  unmount,
  boardHtml,
  reasonText,
  age,
  reveal,
  refreshOverviews,
  overviewOf,
  updateBadges,
  startMoveBadges,
  PR_TTL_MS,
  _reset,
};
