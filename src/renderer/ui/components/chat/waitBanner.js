/**
 * A conversation's dated wait, above the composer (shared/session-wait.js).
 *
 * While it waits: until when, why, whether it will resume on its own (a
 * switch: the user decides that per wait, even for one the session set), and
 * Change / Lift. Once the date has come: the same line says so, and Resume
 * sends the prompt the wait was left with. A wait the app set because a usage
 * limit cut the turn off (chat/autoResume.js) says that instead of a date
 * someone chose, and is otherwise the same wait.
 *
 * Above it, a hold (terminal/sessionHold.js): which session put this one on
 * hold, since when and why, and Show to go to that session. Nothing to lift:
 * the hold ends when a message reaches the session, which is what the session
 * waits for, so writing to it is how the user lifts it.
 *
 * Below it, one row per job the conversation scheduled (shared/session-cron.js):
 * when it runs next, once or repeating, what it will send, and Delete. Nothing
 * to switch there: a job always sends its prompt by itself.
 *
 * A sibling of ChatView like chat/followupChips.js: reads the tab's `wait` and
 * `crons` (services/SessionWaits.js puts them there) and `onHold`, owns its
 * listeners and its destroy().
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const S = require('../../../../shared/session-wait');
const { CLOCK_ICON, HOURGLASS_ICON, REPEAT_ICON, waitDateLabel, openWaitDialog } = require('../terminal/sessionWait');
const H = require('../terminal/sessionHold');

/** "17:37" today, the date as well before that. */
function sinceLabel(at, now = Date.now()) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  if (date.toDateString() === new Date(now).toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  return waitDateLabel(at, { now });
}

/**
 * Bring a tab to the front, in its project: the project filter first, since
 * filtering re-activates the project's last tab when the active one is
 * filtered out (the same order as the Control Tower's "go to").
 */
function revealTab(id, td) {
  const TerminalManager = require('../TerminalManager');
  const projectId = td?.project?.id;
  if (projectId) {
    const { setSelectedProjectFilter, getProjectIndex } = require('../../../state/projects.state');
    const idx = getProjectIndex(projectId);
    if (idx >= 0) {
      setSelectedProjectFilter(idx);
      TerminalManager.filterByProject(idx);
    }
  }
  TerminalManager.setActiveTerminal(id);
}

/**
 * @param {Object} deps
 * @param {HTMLElement} deps.hostEl the banner's slot above the composer
 * @param {() => any} deps.getTerminalId
 */
function createWaitBanner({ hostEl, getTerminalId }) {
  const terminals = () => require('../../../state/terminals.state');
  const waits = () => require('../../../services/SessionWaits');
  let last = null;
  let destroyed = false;

  const td = () => {
    const id = getTerminalId();
    return id != null ? terminals().getTerminal(id) : null;
  };

  function html(wait) {
    const due = S.isDue(wait);
    const date = waitDateLabel(wait.at);
    const limit = wait.kind === 'limit';
    const head = due
      ? t(limit ? 'sessionWait.limitDue' : 'sessionWait.due', { date })
      : t(limit ? 'sessionWait.limitUntil' : 'sessionWait.until', { date });
    const by = wait.setBy === 'session' ? `<span class="chat-wait-by">${escapeHtml(t('sessionWait.setBySession'))}</span>` : '';
    const reason = wait.reason ? `<div class="chat-wait-reason">${escapeHtml(wait.reason)}</div>` : '';
    const actions = due
      ? `<button class="chat-wait-btn chat-wait-btn--primary" data-wait-action="resume">${escapeHtml(t('sessionWait.resume'))}</button>
         <button class="chat-wait-btn" data-wait-action="clear">${escapeHtml(t('sessionWait.clear'))}</button>`
      : `<label class="chat-wait-auto" title="${escapeHtml(t('sessionWait.dialogAutoHint'))}">
           <input type="checkbox" data-wait-action="auto"${wait.auto ? ' checked' : ''}>
           <span>${escapeHtml(t('sessionWait.autoToggle'))}</span>
         </label>
         <button class="chat-wait-btn" data-wait-action="edit">${escapeHtml(t('sessionWait.edit'))}</button>
         <button class="chat-wait-btn" data-wait-action="clear">${escapeHtml(t('sessionWait.clear'))}</button>`;
    return `<div class="chat-wait-card${due ? ' chat-wait-card--due' : ''}">
      <span class="chat-wait-icon">${HOURGLASS_ICON}</span>
      <div class="chat-wait-body">
        <div class="chat-wait-head">${escapeHtml(head)}${by}</div>
        ${reason}
      </div>
      <div class="chat-wait-actions">${actions}</div>
    </div>`;
  }

  function holdHtml(held, all) {
    const holder = H.holderOf(held, all);
    const name = H.holderName(held, all);
    const since = sinceLabel(held.at);
    const by = since ? `<span class="chat-wait-by">${escapeHtml(t('sessionHold.since', { time: since }))}</span>` : '';
    // The reason the sender gave; without one, what ends the hold.
    const line = held.reason || t('sessionHold.resumes');
    const open = holder
      ? `<div class="chat-wait-actions"><button class="chat-wait-btn" data-hold-action="open" title="${escapeHtml(t('sessionHold.openTitle', { name: name || '' }))}">${escapeHtml(t('sessionHold.open'))}</button></div>`
      : '';
    return `<div class="chat-wait-card chat-wait-card--hold" title="${escapeHtml(H.holdTitle(held, name))}">
      <span class="chat-wait-icon">${H.PAUSE_ICON}</span>
      <div class="chat-wait-body">
        <div class="chat-wait-head">${escapeHtml(H.holdHead(held, name))}${by}</div>
        <div class="chat-wait-reason">${escapeHtml(line)}</div>
      </div>
      ${open}
    </div>`;
  }

  function cronHtml(job) {
    const head = job.dueAt ? t('sessionCron.due') : t('sessionCron.next', { date: waitDateLabel(job.nextAt) });
    const kind = t(job.recurring ? 'sessionCron.repeats' : 'sessionCron.once');
    return `<div class="chat-wait-card chat-wait-card--cron">
      <span class="chat-wait-icon">${job.recurring ? REPEAT_ICON : CLOCK_ICON}</span>
      <div class="chat-wait-body">
        <div class="chat-wait-head">${escapeHtml(head)}<span class="chat-wait-by">${escapeHtml(kind)}<code class="chat-wait-cron">${escapeHtml(job.cron)}</code></span></div>
        <div class="chat-wait-reason" title="${escapeHtml(job.prompt)}">${escapeHtml(job.prompt)}</div>
      </div>
      <div class="chat-wait-actions">
        <button class="chat-wait-btn" data-cron-action="delete" data-cron-id="${escapeHtml(job.id)}">${escapeHtml(t('sessionCron.delete'))}</button>
      </div>
    </div>`;
  }

  function draw() {
    if (destroyed) return;
    const data = td();
    const wait = data?.wait || null;
    const held = data?.onHold || null;
    const crons = Array.isArray(data?.crons) ? data.crons : [];
    // The holder's name and whether its tab is still open are read live: a
    // renamed or closed holder changes the card without this tab changing.
    const all = held ? terminals().terminalsState.get().terminals : null;
    const key = (held ? `hold:${held.at}|${held.reason}|${H.holderName(held, all)}|${!!H.holderOf(held, all)}|` : '')
      + (wait ? `${wait.at}|${wait.kind || ''}|${wait.dueAt || ''}|${wait.auto}|${wait.reason}|${wait.setBy}|${S.isDue(wait)}` : '')
      + crons.map((j) => `#${j.id}|${j.nextAt}|${j.dueAt || ''}`).join('');
    if (key === last) return;
    last = key;
    hostEl.innerHTML = (held ? holdHtml(held, all) : '') + (wait ? html(wait) : '') + crons.map(cronHtml).join('');
    hostEl.hidden = !held && !wait && !crons.length;
  }

  async function onClick(e) {
    if (e.target.closest('[data-hold-action="open"]')) {
      const holder = H.holderOf(td()?.onHold, terminals().terminalsState.get().terminals);
      if (holder) revealTab(holder.id, holder.td);
      return;
    }
    const cronBtn = e.target.closest('[data-cron-action="delete"]');
    if (cronBtn) {
      cronBtn.disabled = true;
      const deleted = await waits().deleteCron(cronBtn.dataset.cronId);
      if (!deleted) cronBtn.disabled = false;
      return;
    }
    const el = e.target.closest('[data-wait-action]');
    if (!el || el.dataset.waitAction === 'auto') return;
    const id = getTerminalId();
    if (id == null) return;
    const action = el.dataset.waitAction;
    if (action === 'resume') {
      el.disabled = true;
      const sent = await waits().resumeNow(id);
      if (!sent) el.disabled = false;
    } else if (action === 'clear') {
      waits().clearFor(id);
    } else if (action === 'edit') {
      const data = td();
      if (data && window.electron_api?.sessionWait) {
        openWaitDialog(data, { api: window.electron_api.sessionWait, modal: require('../Modal') });
      }
    }
  }

  function onChange(e) {
    const el = e.target.closest('[data-wait-action="auto"]');
    const id = getTerminalId();
    if (el && id != null) waits().setAuto(id, el.checked);
  }

  hostEl.addEventListener('click', onClick);
  hostEl.addEventListener('change', onChange);
  const unsubscribe = terminals().terminalsState.subscribe(draw);
  // A date passing changes the banner without any tab changing: look again each minute.
  const timer = setInterval(draw, 60 * 1000);
  draw();

  return {
    draw,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearInterval(timer);
      unsubscribe?.();
      hostEl.removeEventListener('click', onClick);
      hostEl.removeEventListener('change', onChange);
    },
  };
}

module.exports = { createWaitBanner };
