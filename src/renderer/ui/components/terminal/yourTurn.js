/**
 * "Your turn": the button at the end of the sessions bar that takes the user
 * to the next session waiting on them, wherever it is, and back to where
 * they started once none is left.
 *
 * Waiting means the blinking mark a topic's chip shows (topics.js
 * topicRowRank 0): a question, a plan, a permission, an action only the user
 * can do, reports a pilot holds, a CLI tab asking, a dated wait whose date
 * has come, or a turn that failed. A result nobody has read is not a wait: nothing is stuck on it.
 *
 * A session waiting outside the tabs on screen had no way to reach the user
 * but its project's badge and its topic's chip. This counts every session of
 * every topic and project, and its click opens the session
 * (TerminalManager.revealTab).
 *
 *   - A click, or the shortcut (Ctrl+Shift+J by default), opens the session
 *     that has waited longest. From a waiting session it opens the one after
 *     it, round to the first, so pressing again walks all of them.
 *   - The caret lists them: the session, why it waits, its topic and
 *     project, for how long.
 *   - The first jump remembers the tab it left. Once nothing else waits the
 *     button turns into a way back there, the same click and shortcut. The
 *     user is on that tour while they stay on a session the button opened
 *     (answered or not) or open a waiting one themselves. Anywhere else, the
 *     start tab included, the tour is over and the offer with it, as it is
 *     when the start tab closes: the next jump starts a tour from there.
 *
 * Everything is read from the terminals state, never from layout. The count
 * leaves out the session on screen: it says how many places the button can
 * still take the user to.
 */

'use strict';

const { normalizeTopic, topicRowRank, openReports } = require('./topics');
const { isUserActionTool } = require('../../../../shared/user-action');
const { formatDuration } = require('../../../utils/format');

const same = (a, b) => a != null && b != null && String(a) === String(b);

/** The key `id` is stored under: PTY tabs are numbers, dataset ids strings. */
function keyOf(terminals, id) {
  if (id == null || !terminals) return null;
  if (terminals.has(id)) return id;
  for (const k of terminals.keys()) if (same(k, id)) return k;
  return null;
}

/**
 * Why a session waits on the user, read the way its tab and its topic's chip
 * read it (topics.js topicRowRank 0), or null when it does not wait.
 * `since` is when the wait began, when the tab knows it.
 * @param {Object} td a tab's entry in the terminals state
 * @returns {{ reason: 'error'|'plan'|'question'|'report'|'action'|'permission'|'input'|'due', tool?: string|null, title?: string|null, since: number|null }|null}
 */
function waitOf(td) {
  if (topicRowRank(td) !== 0) return null;
  if (td.status === 'error' || td.attention === 'error') return { reason: 'error', since: null };
  const perm = td.pendingPermission;
  if (perm) {
    const reason = perm.tool === 'ExitPlanMode' ? 'plan'
      : perm.tool === 'AskUserQuestion' ? 'question'
        : isUserActionTool(perm.tool) ? 'action'
          : 'permission';
    return { reason, tool: perm.tool || null, since: perm.since || null };
  }
  // A pilot holding its sessions' reports (services/PilotReports.js).
  const reports = openReports(td);
  if (reports.length) return { reason: 'report', since: Math.min(...reports.map((r) => r.at || Date.now())) };
  // A CLI tab says it waits (a permission dialog, a question) without saying which.
  if (td.attention === 'input' || !td.wait) return { reason: 'input', since: null };
  return { reason: 'due', title: td.wait.reason || null, since: Date.parse(td.wait.at) || null };
}

/**
 * Every session waiting on the user, the one that has waited longest first.
 * A wait the tab does not date (an error, a CLI tab asking) goes after the
 * dated ones, in tab order.
 * @param {Map<string|number, Object>} terminals
 * @returns {Array<{ id: string|number, td: Object, move: Object }>}
 */
function waitingQueue(terminals) {
  const out = [];
  let i = 0;
  for (const [id, td] of terminals || []) {
    const move = waitOf(td);
    if (move) out.push({ id, td, move, i: i++ });
  }
  out.sort((a, b) => (a.move.since || Infinity) - (b.move.since || Infinity) || a.i - b.i);
  return out.map(({ id, td, move }) => ({ id, td, move }));
}

/**
 * What the list and the button's tooltip say a session waits for.
 * @param {{ reason: string, tool?: string|null, title?: string|null }} move
 * @param {(key: string, params?: Object) => string} t
 */
function reasonText(move, t) {
  if (move.reason === 'permission') return t('tabs.yourTurn.reason.permission', { tool: move.tool || '?' });
  if (move.reason === 'due' && move.title) return t('tabs.yourTurn.reason.dueTitled', { title: move.title });
  return t(`tabs.yourTurn.reason.${move.reason}`);
}

/** How long a session has waited, from a minute on. */
function waitAge(since, now = Date.now()) {
  return since && now - since >= 60 * 1000 ? formatDuration(now - since) : '';
}

/**
 * Where the button goes from the tab on screen: the session after it in the
 * queue, round to the first; the first when it does not wait.
 * @returns {Object|null} null when the tab on screen is the only one waiting
 */
function nextInQueue(queue, activeId) {
  if (!queue.length) return null;
  const i = queue.findIndex((q) => same(q.id, activeId));
  if (i < 0) return queue[0];
  return queue.length > 1 ? queue[(i + 1) % queue.length] : null;
}

const tabName = (td) => td?.name || td?.project?.name || '';

const BACK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';

/**
 * @param {Object} deps
 * @param {() => HTMLElement|null} deps.getRoot #your-turn
 * @param {() => Map<string|number, Object>} deps.getTerminals
 * @param {() => string|number|null} deps.getActiveId
 * @param {(fn: () => void) => (() => void)} deps.subscribe the terminals state's
 * @param {(id: string|number) => void} deps.reveal open a tab, whatever its project and topic
 * @param {(key: string, params?: Object) => string} deps.t
 * @param {() => string} deps.shortcut the binding, as the user set it
 * @param {(opts: { x: number, y: number, items: Array }) => void} deps.showMenu
 * @param {(move: Object) => string} [deps.reasonText] why a session waits; reasonText() by default
 * @param {(since: number|null) => string} [deps.age] how long; waitAge() by default
 */
function createYourTurn(deps) {
  const { getRoot, getTerminals, getActiveId, subscribe, reveal, t, shortcut, showMenu } = deps;
  const reasonOf = deps.reasonText || ((move) => reasonText(move, t));
  const age = deps.age || waitAge;
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);

  /** The tab the first jump left, while the user is on a tour of the waits. */
  let origin = null;
  /** The session the tour is on: the last one the button opened, or a waiting one the user opened. */
  let tourTab = null;
  /** A jump not landed yet: revealTab may pass through another tab on its way. */
  let landing = null;
  let frame = null;
  let bound = null;

  function endTour() { origin = null; tourTab = null; landing = null; }

  /**
   * Whether the user is still on the tour, read from the tab on screen; ends
   * it when they are not. Waits for a jump to land before judging, so a tab
   * passed through on the way does not end the tour it is part of.
   */
  function settle(terminals, active, queue) {
    if (origin == null) return;
    if (keyOf(terminals, origin) == null) { endTour(); return; }
    if (landing != null) {
      if (keyOf(terminals, landing) != null && !same(landing, active)) return;
      landing = null;
    }
    if (same(origin, active)) { endTour(); return; }
    if (same(active, tourTab)) return;
    if (queue.some((q) => same(q.id, active))) { tourTab = active; return; }
    endTour();
  }

  function go(id) {
    const terminals = getTerminals();
    const active = getActiveId();
    if (origin == null && keyOf(terminals, active) != null && !same(active, id)) origin = keyOf(terminals, active);
    tourTab = id;
    landing = id;
    reveal(id);
    schedule();
  }

  function goBack() {
    const back = keyOf(getTerminals(), origin);
    endTour();
    if (back != null && !same(back, getActiveId())) reveal(back);
    schedule();
    return back != null;
  }

  /**
   * The button's click and the shortcut: the next waiting session, or back
   * to the start once none is left.
   * @returns {boolean} whether it went anywhere
   */
  function next() {
    const terminals = getTerminals();
    const active = getActiveId();
    const queue = waitingQueue(terminals);
    landing = null;
    settle(terminals, active, queue);
    const target = nextInQueue(queue, active);
    if (target) { go(target.id); return true; }
    if (origin != null) return goBack();
    return false;
  }

  function where(td) {
    const topic = normalizeTopic(td?.topic);
    const project = td?.project?.name || '';
    return [topic?.name, project].filter(Boolean).join(' · ');
  }

  function openMenu(anchor) {
    const terminals = getTerminals();
    const active = getActiveId();
    const queue = waitingQueue(terminals);
    landing = null;
    settle(terminals, active, queue);
    const others = queue.filter((q) => !same(q.id, active));
    const items = [];
    if (others.length) {
      items.push({ header: t('tabs.yourTurn.menuTitle', { count: others.length }) });
      for (const q of others) {
        const reason = reasonOf(q.move);
        items.push({
          icon: `<span class="topic-state-waiting${q.move.reason === 'error' ? ' error' : ''}"></span>`,
          label: tabName(q.td) || t('tabs.yourTurn.unnamed'),
          detail: [reason, where(q.td)].filter(Boolean).join(' · '),
          shortcut: age(q.move.since) || undefined,
          onClick: () => go(q.id),
        });
      }
    }
    const back = keyOf(terminals, origin);
    if (back != null && !same(back, active)) {
      if (items.length) items.push({ separator: true });
      items.push({ icon: BACK_ICON, label: t('tabs.yourTurn.backTo', { name: tabName(terminals.get(back)) || t('tabs.yourTurn.unnamed') }), onClick: goBack });
    }
    if (!items.length) return;
    const r = anchor.getBoundingClientRect();
    showMenu({ x: r.left, y: r.bottom + 4, items });
  }

  /** Built once, in the element index.html provides; the focus layout moves it into its header. */
  function bind(root) {
    if (bound === root) return;
    bound = root;
    root.innerHTML = `
      <button type="button" class="your-turn-main">
        <span class="your-turn-icon"></span><span class="your-turn-label"></span><span class="your-turn-count"></span>
      </button>
      <button type="button" class="your-turn-more" aria-haspopup="menu">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
      </button>`;
    root.querySelector('.your-turn-main').addEventListener('click', (e) => { e.stopPropagation(); next(); });
    const more = root.querySelector('.your-turn-more');
    more.addEventListener('click', (e) => { e.stopPropagation(); openMenu(root); });
    root.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); openMenu(root); });
  }

  const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };

  function render() {
    const root = getRoot();
    if (!root) return;
    bind(root);
    const terminals = getTerminals();
    const active = getActiveId();
    const queue = waitingQueue(terminals);
    settle(terminals, active, queue);
    const others = queue.filter((q) => !same(q.id, active));
    const start = keyOf(terminals, origin);
    const back = others.length || same(start, active) ? null : start;
    const mode = others.length ? 'next' : back != null ? 'back' : null;

    if (root.hidden !== !mode) root.hidden = !mode;
    if (!mode) return;
    if (root.dataset.mode !== mode) root.dataset.mode = mode;
    root.classList.toggle('has-error', mode === 'next' && others.some((q) => q.move.reason === 'error'));

    const main = root.querySelector('.your-turn-main');
    const icon = main.querySelector('.your-turn-icon');
    const keys = shortcut();
    let title;
    if (mode === 'next') {
      const target = nextInQueue(queue, active);
      const reason = reasonOf(target.move);
      title = t('tabs.yourTurn.next', { name: tabName(target.td) || t('tabs.yourTurn.unnamed'), reason });
      if (icon.dataset.kind !== 'next') { icon.dataset.kind = 'next'; icon.innerHTML = '<span class="topic-state-waiting"></span>'; }
      setText(main.querySelector('.your-turn-label'), t('tabs.yourTurn.label'));
      setText(main.querySelector('.your-turn-count'), String(others.length));
    } else {
      const name = tabName(terminals.get(back)) || t('tabs.yourTurn.unnamed');
      title = t('tabs.yourTurn.back', { name });
      if (icon.dataset.kind !== 'back') { icon.dataset.kind = 'back'; icon.innerHTML = BACK_ICON; }
      setText(main.querySelector('.your-turn-label'), name);
      setText(main.querySelector('.your-turn-count'), '');
    }
    const full = keys ? `${title} (${keys})` : title;
    setAttr(main, 'title', full);
    setAttr(main, 'aria-label', full);
    const more = root.querySelector('.your-turn-more');
    const list = t('tabs.yourTurn.list');
    setAttr(more, 'title', list);
    setAttr(more, 'aria-label', list);
  }

  function schedule() {
    if (frame != null) return;
    frame = raf(() => { frame = null; render(); });
  }

  const unsubscribe = subscribe(schedule);
  schedule();

  return {
    next,
    refresh: schedule,
    /** For the tests: the tab a tour started from. */
    get origin() { return origin; },
    destroy() {
      unsubscribe?.();
      bound = null;
    },
  };
}

module.exports = { createYourTurn, waitingQueue, nextInQueue, waitOf, reasonText, waitAge };
