/**
 * A tab's dated wait, as the tab bar shows it (shared/session-wait.js).
 *
 * The date said the user's way, the tooltip on the tab's dot, the tab menu's
 * rows, and the dialog that sets or changes a wait. Kept apart from
 * TerminalManager so the chat's banner and the tab say a wait in the same
 * words.
 */

'use strict';

const { t, getCurrentLanguage } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const S = require('../../../../shared/session-wait');

/** A job scheduled for a time (shared/session-cron.js), run once. */
const CLOCK_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
/**
 * A conversation on hold (shared/session-wait.js). Not the jobs' clock: a job
 * acts on its own at its time, a wait sits idle until someone resumes it.
 */
const HOURGLASS_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 2.5h14M5 21.5h14"/><path d="M7 2.5v3.7a2 2 0 0 0 .6 1.4L12 12l4.4-4.4a2 2 0 0 0 .6-1.4V2.5"/><path d="M7 21.5v-3.7a2 2 0 0 1 .6-1.4L12 12l4.4 4.4a2 2 0 0 1 .6 1.4v3.7"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l10-6.5z"/></svg>';
/** A job that repeats (shared/session-cron.js): two arrows chasing each other. */
const REPEAT_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/></svg>';
const LIFT_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

/** "Wed 16 Dec, 09:00" in the app's language; the year only when it is not this one. */
function waitDateLabel(at, { now = Date.now(), language = getCurrentLanguage() } = {}) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  try {
    return new Intl.DateTimeFormat(language || 'en', {
      weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }),
      hour: '2-digit', minute: '2-digit',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

/** One line for the tab's tooltip and the banner: when, and why. */
function waitTitle(wait, due = S.isDue(wait)) {
  if (!wait) return '';
  const date = waitDateLabel(wait.at);
  const limit = wait.kind === 'limit';
  const head = due
    ? t(limit ? 'sessionWait.limitDue' : 'sessionWait.due', { date })
    : t(limit ? 'sessionWait.limitUntil' : 'sessionWait.until', { date });
  return wait.reason ? `${head} · ${wait.reason}` : head;
}

/**
 * The tab's tooltip for the jobs its conversation scheduled (`td.crons`,
 * soonest first): when the next one runs, and how many there are.
 */
function cronTitle(crons) {
  if (!Array.isArray(crons) || !crons.length) return '';
  const next = crons[0];
  const head = next.dueAt
    ? t('sessionCron.due')
    : t('sessionCron.next', { date: waitDateLabel(next.nextAt) });
  return crons.length === 1 ? `${head} · ${next.prompt}` : t('sessionCron.tabTitleMany', { count: crons.length, next: head });
}

/** Whether a tab can be put on hold: a chat session that has a conversation to come back to. */
function canWait(td) {
  return td?.mode === 'chat' && typeof td.claudeSessionId === 'string' && !!td.claudeSessionId && !td.claudeSessionId.startsWith('chat-');
}

/**
 * The tab menu's rows for its wait.
 * @param {Object} td the tab
 * @param {{ onSet: () => void, onResume: () => void, onClear: () => void }} actions
 * @returns {Array<Object>} ContextMenu items, empty for a tab that cannot wait
 */
function waitMenuItems(td, { onSet, onResume, onClear }) {
  if (!canWait(td)) return [];
  if (!td.wait) return [{ label: t('sessionWait.menuSet'), icon: HOURGLASS_ICON, onClick: onSet }];
  return [
    { label: t('sessionWait.menuEdit'), icon: HOURGLASS_ICON, onClick: onSet },
    { label: t('sessionWait.menuResume'), icon: PLAY_ICON, onClick: onResume },
    { label: t('sessionWait.menuClear'), icon: LIFT_ICON, onClick: onClear },
  ];
}

/** Tomorrow at the default hour: where the date field starts for a new wait. */
function defaultUntil(now = Date.now()) {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(S.DEFAULT_HOUR, 0, 0, 0);
  return S.toLocalInput(d);
}

/**
 * Set or change a tab's wait.
 * @param {Object} td the tab
 * @param {Object} deps
 * @param {Object} deps.api window.electron_api.sessionWait
 * @param {Object} deps.modal { createModal, showModal, closeModal }
 * @returns {Promise<Object|null>} the wait as saved, or null when cancelled
 */
function openWaitDialog(td, { api, modal }) {
  const current = td.wait || null;
  const projectId = td.parentProjectId || td.project?.id || null;
  const content = `
    <form class="session-wait-form" autocomplete="off">
      <div class="form-group">
        <label for="session-wait-until">${escapeHtml(t('sessionWait.dialogDate'))}</label>
        <input type="datetime-local" id="session-wait-until" required value="${escapeHtml(current ? S.toLocalInput(current.at) : defaultUntil())}" min="${escapeHtml(S.toLocalInput(new Date()))}">
      </div>
      <div class="form-group">
        <label for="session-wait-reason">${escapeHtml(t('sessionWait.dialogReason'))}</label>
        <input type="text" id="session-wait-reason" maxlength="500" value="${escapeHtml(current?.reason || '')}" placeholder="${escapeHtml(t('sessionWait.dialogReasonPlaceholder'))}">
      </div>
      <div class="form-group">
        <label for="session-wait-prompt">${escapeHtml(t('sessionWait.dialogPrompt'))}</label>
        <textarea id="session-wait-prompt" rows="4" maxlength="4000" placeholder="${escapeHtml(t('sessionWait.dialogPromptPlaceholder'))}">${escapeHtml(current?.prompt || '')}</textarea>
      </div>
      <div class="form-group">
        <label class="checkbox-label"><input type="checkbox" id="session-wait-auto"${current?.auto ? ' checked' : ''}> ${escapeHtml(t('sessionWait.dialogAuto'))}</label>
        <p class="session-wait-hint">${escapeHtml(t('sessionWait.dialogAutoHint'))}</p>
      </div>
      <p class="session-wait-error" role="alert" hidden></p>
    </form>`;

  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const el = modal.createModal({
      id: 'session-wait-modal',
      title: t(current ? 'sessionWait.dialogEditTitle' : 'sessionWait.dialogTitle'),
      content,
      size: 'small',
      onClose: () => done(null),
      buttons: [
        { label: t('common.cancel'), action: 'cancel', onClick: (m) => { modal.closeModal(m); done(null); } },
        { label: t('sessionWait.save'), action: 'save', primary: true, onClick: (m) => save(m) },
      ],
    });
    const errorEl = el.querySelector('.session-wait-error');

    async function save(m) {
      const until = el.querySelector('#session-wait-until').value;
      const res = await api.set({
        cliSessionId: td.claudeSessionId,
        until,
        reason: el.querySelector('#session-wait-reason').value,
        prompt: el.querySelector('#session-wait-prompt').value,
        auto: el.querySelector('#session-wait-auto').checked,
        projectId,
        cwd: td.cwd || td.project?.path || null,
        title: td.name || '',
      }).catch((e) => ({ success: false, error: e?.message }));
      if (!res?.success) {
        const key = ['invalid', 'past', 'tooFar'].includes(res?.error) ? res.error : 'generic';
        errorEl.textContent = t(`sessionWait.error.${key}`);
        errorEl.hidden = false;
        return;
      }
      modal.closeModal(m);
      done(res.wait);
    }

    el.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      save(el);
    });
    modal.showModal(el);
  });
}

module.exports = { CLOCK_ICON, HOURGLASS_ICON, REPEAT_ICON, waitDateLabel, waitTitle, cronTitle, canWait, waitMenuItems, defaultUntil, openWaitDialog };
