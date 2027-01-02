/**
 * The titlebar's "I'm stepping away" switch (services/AwayService.js).
 *
 * While it is on, sessions keep their questions and carry on with the rest, so
 * the button turns into a label saying so, and for how long. It goes off on a
 * second click, or on its own once the user is back at the keyboard; either
 * way a toast says what waits for them and leads there ("Your turn").
 */

'use strict';

const { t } = require('../../i18n');
const { formatDuration } = require('../../utils/format');
const { waitingQueue } = require('./terminal/yourTurn');
const { showContextMenu } = require('./ContextMenu');

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 4h3a2 2 0 0 1 2 2v14"/><path d="M2 20h3M13 20h9"/><path d="M10 12v.01"/><path d="M13 4.6v16.2a1 1 0 0 1-1.2 1L5 20V5.6a2 2 0 0 1 1.5-2l4-1A2 2 0 0 1 13 4.6z"/></svg>';
/** Shorter than this, nothing is worth summing up. */
const WORTH_SAYING_MS = 60 * 1000;

let toggle = () => {};
/** For the command palette. */
const toggleAway = () => toggle();

/** What waits for the user on their return, or null when nothing does. */
function returnSummary(terminals) {
  const waiting = waitingQueue(terminals).length;
  const results = [...terminals.values()].filter((td) => td.attention === 'result').length;
  const said = [
    waiting && t(waiting > 1 ? 'away.waitingMany' : 'away.waitingOne', { count: waiting }),
    results && t(results > 1 ? 'away.resultsMany' : 'away.resultsOne', { count: results }),
  ].filter(Boolean);
  return said.length ? { waiting, text: said.join(' ') } : null;
}

/**
 * @param {object} deps
 * @param {HTMLElement} deps.anchor element the button is inserted before
 * @param {{ get: Function, set: Function, onChanged: Function }} deps.api
 * @param {() => Map} deps.getTerminals
 * @param {() => void} deps.nextWaiting open the session that has waited longest
 * @param {(opts: object) => void} deps.showToast
 * @param {object} deps.settingsState
 * @param {(key: string, value: any) => void} deps.setSetting
 */
function mountAwayButton({ anchor, api, getTerminals, nextWaiting, showToast, settingsState, setSetting }) {
  let state = { on: false, by: null, since: null };
  let clock = null;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'away-btn';
  btn.className = 'titlebar-ambience-btn titlebar-away-btn';
  btn.innerHTML = `${ICON}<span class="titlebar-away-label"></span>`;
  anchor.parentElement.insertBefore(btn, anchor);

  function paint() {
    const age = state.on ? Date.now() - state.since : 0;
    btn.classList.toggle('on', state.on);
    btn.setAttribute('aria-pressed', String(state.on));
    // The focus layout's caption, which the label replaces once on.
    if (state.on) delete btn.dataset.focusLabel;
    else btn.dataset.focusLabel = t('away.short');
    btn.querySelector('.titlebar-away-label').textContent = state.on ? [t('away.label'), age >= 60000 ? formatDuration(age) : ''].filter(Boolean).join(' · ') : '';
    const title = t(state.on ? (state.by === 'auto' ? 'away.onAuto' : 'away.on') : 'away.off');
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }

  function apply(next) {
    const back = state.on && !next.on;
    state = next;
    clearInterval(clock);
    clock = state.on ? setInterval(paint, 30 * 1000) : null;
    paint();
    if (!back || !(next.after >= WORTH_SAYING_MS)) return;
    const summary = returnSummary(getTerminals());
    if (!summary) return;
    showToast({
      type: 'info',
      title: t('away.back', { duration: formatDuration(next.after) }),
      message: summary.text,
      duration: 20000,
      ...(summary.waiting ? { action: t('away.show'), onAction: nextWaiting } : {}),
    });
  }

  toggle = () => api.set(!state.on);
  btn.addEventListener('click', toggle);
  btn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // A right-click reaching the document closes the menu it just opened.
    e.stopPropagation();
    const auto = settingsState.get().awayAuto === true;
    showContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [{ label: t(auto ? 'away.autoOff' : 'away.autoOn'), detail: t('away.autoDetail'), onClick: () => setSetting('awayAuto', !auto) }],
    });
  });

  paint();
  api.onChanged(apply);
  api.get().then((now) => { if (now?.on) apply(now); }).catch(() => { /* main answers once it is up */ });
  return btn;
}

module.exports = { mountAwayButton, toggleAway, returnSummary };
