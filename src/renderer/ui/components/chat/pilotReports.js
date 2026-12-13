/**
 * The reports a pilot's sessions sent up (services/PilotReports.js), drawn
 * above the pilot's composer until the user deals with each: handed to
 * Claude here, or ignored. A report handed to the pilot while it waits on the
 * user stays here, held, until that prompt is answered, and says so.
 *
 * Above the composer rather than in the transcript: a report is something
 * to act on, not part of the conversation, and the transcript's pruner
 * (TranscriptPruner) may unmount anything far enough up it.
 *
 * Each card starts folded to one line: who reported, its title, and what
 * settles it in one click. Unfolded, the report reads first and what to do
 * with it comes after it. Several reports stacked over the composer would
 * otherwise eat the conversation's height.
 *
 * For the same reason the stack itself stays short. Held reports all wait on
 * the same thing and leave nothing to decide, so from two of them on they
 * share one line: how many, a way to the prompt they wait on, and a way to
 * drop them all, the cards themselves one click away. Past a few cards to act
 * on, only the newest show, under a line that unfolds the older ones.
 *
 * What a card offers is decided in one place (actionsFor) and done in one
 * place (ACTIONS), so another way to settle a report is one entry in each.
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');

/** Held reports from this many on share one line. */
const HELD_GROUP_MIN = 2;
/** Cards to act on shown before the older ones fold behind a line. */
const SHOWN = 3;

// What a report is, at a glance: the icon on its left and the few words
// after the session's name. The full sentence stays as the line's tooltip.
const KIND = {
  report: { icon: '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>' },
  done: { icon: '<path d="m5 12 5 5 9-10"/>' },
  // Ready, not landed: an hourglass, since it waits on the pilot.
  ready: { icon: '<path d="M6 3h12"/><path d="M6 21h12"/><path d="M7 3c0 5 10 7 10 9s-10 4-10 9"/><path d="M17 3c0 5-10 7-10 9s10 4 10 9"/>' },
  question: { icon: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.3 2.4c-.5.2-.8.7-.8 1.2v.4"/><path d="M12 16.5v.5"/>' },
};
const kindOf = (r) => (KIND[r.kind] ? r.kind : 'report');

const CHEVRON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

/**
 * What a card offers, in the order its buttons read, the first one filled.
 * A held report is already handed to Claude: all that is left is to drop it.
 * @param {Object} r a report
 * @returns {Array<{ act: string, label: string, primary?: boolean }>}
 */
function actionsFor(r) {
  if (r.held) return [{ act: 'dismiss', label: t('pilotReports.dismiss') }];
  const own = r.kind === 'done' || r.kind === 'ready';
  return [
    { act: 'send', label: t(own ? 'pilotReports.nextStep' : 'pilotReports.sendToPilot'), primary: true },
    { act: 'dismiss', label: t('pilotReports.dismiss') },
  ];
}

/**
 * @param {{ hostEl: HTMLElement, getTerminalId: () => any, revealPrompt?: (requestId: string) => boolean }} deps
 *   revealPrompt: brings the pilot's open prompt into view (ChatView), for the
 *   held reports' "Answer it".
 */
function createPilotReports({ hostEl, getTerminalId, revealPrompt = null }) {
  const { terminalsState, getTerminal } = require('../../../state/terminals.state');
  const Reports = require('../../../services/PilotReports');
  let lastKey = null;
  let destroyed = false;
  // The cards the user unfolded, kept across redraws: the tabs' state
  // redraws the list often, and a card must not fold back under the reader.
  const open = new Set();
  // The held reports' line unfolded, and the older cards to act on shown.
  let heldOpen = false;
  let showAll = false;

  const reports = () => {
    const id = getTerminalId();
    return id != null ? Reports.reportsOf(id) : [];
  };

  const toast = (opts) => {
    try { require('../Toast').showToast(opts); } catch (e) { /* no toast host */ }
  };

  /** How each action settles a report: the card's buttons, by `data-act`. */
  const ACTIONS = {
    send: (id, reportId) => Reports.sendToPilot(id, reportId),
    dismiss: (id, reportId) => Reports.remove(id, reportId),
  };

  // The prompt the pilot waits on, when there is one to go to.
  const pendingRequestId = () => {
    const id = getTerminalId();
    return (id != null && getTerminal(id)?.pendingPermission?.requestId) || null;
  };

  const toggleHtml = (act, isOpen) => {
    const label = escapeHtml(t(isOpen ? 'pilotReports.less' : 'pilotReports.more'));
    return `<button type="button" class="pilot-report-toggle" data-act="${act}" aria-expanded="${isOpen}" aria-label="${label}" title="${label}">${CHEVRON}</button>`;
  };
  const buttonHtml = ({ act, label, primary }) => `<button type="button" class="pilot-report-btn${primary ? ' primary' : ''}" data-act="${act}">${escapeHtml(label)}</button>`;

  /**
   * @param {Object} r
   * @param {{ inGroup?: boolean }} [opts] inGroup: drawn under the held
   *   reports' line, which already says they wait.
   */
  function cardHtml(r, { inGroup = false } = {}) {
    const kind = kindOf(r);
    const from = r.from?.name || '';
    // Held: already handed to Claude here, it goes once the open prompt is
    // answered (services/PilotReports.js).
    const held = !!r.held;
    const heldLine = held && !inGroup ? `<div class="pilot-report-held">${escapeHtml(t('pilotReports.held'))}</div>` : '';
    const actions = actionsFor(r);
    const isOpen = open.has(r.id);

    // Folded, the line keeps what settles the report in one click: the
    // first action, after the held line when it waits.
    const quick = heldLine + buttonHtml(actions[0]);

    // Unfolded, the report reads first, then every action.
    const proof = [
      r.prs?.length ? r.prs.join(' ') : '',
      r.proof || '',
    ].filter(Boolean);
    const body = isOpen
      ? `<div class="pilot-report-body">
          ${r.details ? `<div class="pilot-report-details">${escapeHtml(r.details)}</div>` : ''}
          ${proof.map((line) => `<div class="pilot-report-proof">${escapeHtml(line)}</div>`).join('')}
          ${heldLine}
          <div class="pilot-report-foot">
            <div class="pilot-report-actions">${actions.map(buttonHtml).join('')}</div>
          </div>
        </div>`
      : '';

    // The summary unfolds the card on a click as a convenience; the chevron
    // is the control, the one a keyboard reaches.
    return `<div class="pilot-report" data-kind="${kind}" data-id="${escapeHtml(r.id)}"${held ? ' data-held="true"' : ''} data-open="${isOpen}">
      <div class="pilot-report-line">
        <div class="pilot-report-summary" data-act="toggle">
          <span class="pilot-report-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${KIND[kind].icon}</svg></span>
          <span class="pilot-report-head" title="${escapeHtml(t(`pilotReports.head.${kind}`, { session: from }))}"><strong>${escapeHtml(from)}</strong> · ${escapeHtml(t(`pilotReports.from.${kind}`))}</span>
          ${r.title ? `<span class="pilot-report-title">${escapeHtml(r.title)}</span>` : ''}
        </div>
        ${isOpen ? '' : `<div class="pilot-report-quick">${quick}</div>`}
        ${toggleHtml('toggle', isOpen)}
      </div>
      ${body}
    </div>`;
  }

  /**
   * The held reports on one line: how many, the way to the prompt they wait
   * on, and a way to drop them all. Unfolded, their cards under it.
   */
  function heldGroupHtml(held, requestId) {
    const answer = requestId && revealPrompt
      ? `<button type="button" class="pilot-report-btn primary" data-act="reveal-prompt">${escapeHtml(t('pilotReports.answerIt'))}</button>`
      : '';
    const dismissAll = `<button type="button" class="pilot-report-btn" data-act="dismiss-held">${escapeHtml(t('pilotReports.dismissAll'))}</button>`;
    return `<div class="pilot-report pilot-report-group" data-kind="held" data-open="${heldOpen}">
      <div class="pilot-report-line">
        <div class="pilot-report-summary" data-act="toggle-held">
          <span class="pilot-report-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 9v6"/><path d="M14 9v6"/></svg></span>
          <span class="pilot-report-head" title="${escapeHtml(t('pilotReports.held'))}">${escapeHtml(t('pilotReports.heldGroup', { count: held.length }))}</span>
        </div>
        <div class="pilot-report-quick">${answer}${dismissAll}</div>
        ${toggleHtml('toggle-held', heldOpen)}
      </div>
      ${heldOpen ? `<div class="pilot-report-group-list">${held.map((r) => cardHtml(r, { inGroup: true })).join('')}</div>` : ''}
    </div>`;
  }

  function stackHtml(list, requestId) {
    const held = list.filter((r) => r.held);
    const live = list.filter((r) => !r.held);
    let html = held.length >= HELD_GROUP_MIN ? heldGroupHtml(held, requestId) : held.map((r) => cardHtml(r)).join('');
    // A line that would hide a single card saves nothing.
    if (live.length > SHOWN + 1) {
      const hidden = live.length - SHOWN;
      html += showAll
        ? `<button type="button" class="pilot-report-others" data-act="others" aria-expanded="true">${escapeHtml(t('pilotReports.less'))}</button>`
        : `<button type="button" class="pilot-report-others" data-act="others" aria-expanded="false">${escapeHtml(t('pilotReports.others', { count: hidden }))}</button>`;
      // The newest stay in view, nearest the composer; the older fold above them.
      html += (showAll ? live : live.slice(-SHOWN)).map((r) => cardHtml(r)).join('');
    } else {
      html += live.map((r) => cardHtml(r)).join('');
    }
    return html;
  }

  function draw() {
    if (destroyed) return;
    const list = reports();
    // The tabs' state changes all the time; the cards only when this does.
    const key = JSON.stringify([
      list.map((r) => r.id + (r.held ? ':held' : '')),
      list.map((r) => open.has(r.id)),
      heldOpen, showAll, pendingRequestId(),
    ]);
    if (key === lastKey) return;
    lastKey = key;
    // A report gone takes its unfolding with it.
    for (const id of open) if (!list.some((r) => r.id === id)) open.delete(id);
    if (!list.some((r) => r.held)) heldOpen = false;
    if (list.filter((r) => !r.held).length <= SHOWN + 1) showAll = false;
    hostEl.hidden = !list.length;
    hostEl.innerHTML = stackHtml(list, pendingRequestId());
  }

  // After a redraw replaced it, the focus goes back to the control clicked.
  const refocus = (selector) => hostEl.querySelector(selector)?.focus();

  function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    // The stack's own controls: the held reports' line and the older cards.
    if (act === 'toggle-held') {
      heldOpen = !heldOpen;
      draw();
      if (btn.classList.contains('pilot-report-toggle')) refocus('.pilot-report-group > .pilot-report-line > .pilot-report-toggle');
      return;
    }
    if (act === 'others') {
      showAll = !showAll;
      draw();
      refocus('.pilot-report-others');
      return;
    }
    if (act === 'reveal-prompt') {
      const requestId = pendingRequestId();
      if (requestId) revealPrompt?.(requestId);
      return;
    }
    const id = getTerminalId();
    if (id == null) return;
    if (act === 'dismiss-held') {
      for (const r of reports().filter((x) => x.held)) Reports.remove(id, r.id);
      return;
    }
    const card = btn.closest('.pilot-report');
    const reportId = card?.dataset.id;
    if (!reportId) return;
    if (act === 'toggle') {
      if (!open.delete(reportId)) open.add(reportId);
      draw();
      // The redraw replaced the chevron: give the focus back to the new one.
      if (btn.classList.contains('pilot-report-toggle')) {
        [...hostEl.querySelectorAll('.pilot-report')].find((c) => c.dataset.id === reportId)?.querySelector('.pilot-report-toggle')?.focus();
      }
      return;
    }
    const run = ACTIONS[act];
    if (!run) return;
    try {
      run(id, reportId);
    } catch (err) {
      toast({ type: 'error', message: t('pilotReports.failed', { error: err.message }) });
    }
  }

  hostEl.addEventListener('click', onClick);
  const unsubscribe = terminalsState.subscribe(draw);
  draw();

  return {
    destroy() {
      destroyed = true;
      unsubscribe();
      hostEl.removeEventListener('click', onClick);
    },
  };
}

module.exports = { createPilotReports, actionsFor };
