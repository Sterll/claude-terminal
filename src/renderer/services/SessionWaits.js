/**
 * Dated waits, renderer side (shared/session-wait.js).
 *
 * Main keeps the waits, keyed by conversation, and says when one comes due
 * (main/services/SessionWaitService.js). Here:
 *
 *   - each wait is put on the tabs of its conversation as `termData.wait`, so
 *     the tab's mark and the chat's banner read it like any other tab field.
 *     It is not saved with the tab: a restored tab gets it back from main, by
 *     its conversation id;
 *   - a wait that comes due brings its conversation back: reopened in a
 *     background tab if it was closed, then either its prompt is sent into it
 *     (`auto`) or it waits on the user, with a notification;
 *   - a due wait is settled once its conversation works again, whoever
 *     resumed it (the banner, the tab's menu, the user typing), or when the
 *     user closes its tab: a closed due tab was seen and set aside.
 *
 * A wait that came due while the app was closed is brought back once the
 * previous session's tabs are restored (`ready()`), not before: an earlier
 * pass would reopen a tab the restore is about to open too.
 *
 * The jobs a conversation scheduled (shared/session-cron.js) ride along: put on
 * its tabs as `termData.crons`, and a due one's prompt sent into the
 * conversation once its tab is idle, as the CLI fires its own only between
 * turns. A one-shot job whose tab was closed reopens it, like a wait; a
 * recurring one skips that run instead, so a loop the user closed does not keep
 * reopening its tab. Main is told each run that went in (`cronFired`), and
 * moves the job on.
 */

'use strict';

const { t } = require('../i18n');
const S = require('../../shared/session-wait');
const C = require('../../shared/session-cron');

const terminals = () => require('../state/terminals.state');
const projects = () => require('../state/projects.state');
const TM = () => require('../ui/components/TerminalManager');
const bridge = () => (typeof window !== 'undefined' ? window.electron_api?.sessionWait : null);

/** How long a reopened conversation gets to be ready for its prompt. */
const SEND_TIMEOUT_MS = 90 * 1000;
const SEND_POLL_MS = 1000;
/** How long a sent prompt gets to start a turn before it is sent again. */
const START_TIMEOUT_MS = 8 * 1000;
/** How long a job whose prompt could not be sent waits before it is tried again. */
const CRON_RETRY_MS = 30 * 1000;

let _waits = new Map();
let _wired = false;
let _unsubscribe = null;
let _ready = false;
let _notify = () => false;
/** Due waits being brought back, so a second "due" does not reopen twice. */
const _handling = new Set();
/**
 * Due waits already brought back in this launch, by `<id>|<at>`: once each.
 * The date, not `dueAt`: the list read at launch may show a wait past its date
 * before main's first check marks it, and the "due" that check sends next is
 * the same occurrence.
 */
const _broughtBack = new Set();
/** Conversations given their tab's name, once per name: a session's own wait and its jobs arrive without one. */
const _titled = new Set();
/** Due waits whose conversation was seen idle: its next turn settles them. */
const _armed = new Set();
/** Due waits that had a tab on the last pass: one that loses it was closed. */
let _dueWithTab = new Set();
/** Scheduled jobs, by id. */
let _crons = new Map();
/** Jobs whose prompt is being sent. */
const _cronSending = new Set();
/** Runs already sent (or skipped) in this launch, by `<id>|<dueAt>`: once each. */
const _cronDone = new Set();
/** Jobs that failed to send, and when to try again. */
const _cronRetryAt = new Map();

const isBusy = (td) => td?.status === 'working' || td?.status === 'loading';
const sessionIdOf = (td) => (typeof td?.claudeSessionId === 'string' && td.claudeSessionId && !td.claudeSessionId.startsWith('chat-') ? td.claudeSessionId : null);
const sameWait = (a, b) => (a || null) === (b || null)
  || (!!a && !!b && a.cliSessionId === b.cliSessionId && a.at === b.at && a.dueAt === b.dueAt && a.auto === b.auto
    && a.kind === b.kind && a.reason === b.reason && a.prompt === b.prompt && a.title === b.title);

/** @param {Object[]} list waits @param {Object[]} [cronList] jobs; left as they are when not given */
function setWaits(list, cronList) {
  _waits = new Map((Array.isArray(list) ? list : []).filter((w) => w?.cliSessionId).map((w) => [w.cliSessionId, w]));
  if (cronList !== undefined) {
    _crons = new Map((Array.isArray(cronList) ? cronList : []).filter((j) => j?.id).map((j) => [j.id, j]));
  }
  apply();
}

const cronsKey = (list) => (list || []).map((j) => `${j.id}|${j.nextAt}|${j.dueAt || ''}`).join(',');
const hasCrons = (sid) => [..._crons.values()].some((j) => j.cliSessionId === sid);

/** The open chat tab of a conversation, as [id, termData]: the only kind a prompt can be sent into. */
function findTab(cliSessionId) {
  for (const [id, td] of terminals().terminalsState.get().terminals) {
    if (td?.mode === 'chat' && sessionIdOf(td) === cliSessionId) return [id, td];
  }
  return null;
}

/** Put each wait and job on its tabs, follow a conversation's new id, settle what was resumed or closed, send what is due. */
function apply() {
  const api = bridge();
  const withTab = new Set();
  /** Each conversation's chat tab, for the jobs: the first one, as findTab. */
  const tabs = new Map();
  for (const [id, td] of terminals().terminalsState.get().terminals) {
    if (td?.mode !== 'chat') continue;
    const sid = sessionIdOf(td);
    // A conversation resumed under a new id keeps its wait, and its jobs.
    if (td.wait && sid && td.wait.cliSessionId !== sid && _waits.has(td.wait.cliSessionId) && !_waits.has(sid)) {
      api?.rekey(td.wait.cliSessionId, sid);
      continue;
    }
    const cronFrom = td.crons?.[0]?.cliSessionId;
    if (cronFrom && sid && cronFrom !== sid && hasCrons(cronFrom) && !hasCrons(sid)) {
      api?.rekey(cronFrom, sid);
      continue;
    }
    if (sid && !tabs.has(sid)) tabs.set(sid, [id, td]);
    const crons = sid ? C.cronsOf([..._crons.values()], sid) : [];
    if (cronsKey(crons) !== cronsKey(td.crons)) terminals().updateTerminal(id, { crons: crons.length ? crons : null });
    const wait = sid ? _waits.get(sid) || null : null;
    if (!sameWait(wait, td.wait)) terminals().updateTerminal(id, { wait });
    // The name the conversation comes back under if its tab is closed
    // meanwhile, by its wait or by a job: the tab's, as it is now.
    if (td.name && ((wait && wait.title !== td.name) || crons.some((j) => j.title !== td.name))) {
      const key = `${sid}|${td.name}`;
      if (!_titled.has(key)) {
        _titled.add(key);
        api?.update(sid, { title: td.name });
      }
    }
    if (!wait || !S.isDue(wait)) continue;
    withTab.add(wait.cliSessionId);
    // Only a turn settles it: a reopened tab passes through `loading` while
    // it reads its history, which resumes nothing.
    if (td.status === 'working') {
      if (_armed.has(wait.cliSessionId)) settle(wait.cliSessionId);
    } else if (!isBusy(td)) {
      _armed.add(wait.cliSessionId);
    }
  }
  for (const sid of _dueWithTab) {
    if (!withTab.has(sid) && _waits.has(sid) && !_handling.has(sid)) settle(sid);
  }
  _dueWithTab = withTab;
  sendDueCrons(tabs);
}

/** Send each due job whose conversation can take it now. */
function sendDueCrons(tabs) {
  const now = Date.now();
  for (const job of _crons.values()) {
    if (!job.dueAt || _cronSending.has(job.id) || _cronDone.has(`${job.id}|${job.dueAt}`)) continue;
    if ((_cronRetryAt.get(job.id) || 0) > now) continue;
    const tab = tabs.get(job.cliSessionId);
    if (tab) {
      const [termId, td] = tab;
      // Between turns only, as the CLI fires its own.
      if (!td.chatView || isBusy(td) || td.pendingPermission) continue;
      // Another session put this one on hold (terminal/sessionHold.js): a
      // job's prompt would lift the hold and act on what the holder asked to
      // leave alone. A one-shot job stays due until the hold ends; a
      // recurring one lets this run go, as for a closed conversation.
      if (td.onHold) {
        if (job.recurring) skipCron(job);
        continue;
      }
      fireCron(job, termId);
    } else if (_ready) {
      // No tab once the restore is over: closed. A one-shot job brings its
      // conversation back; a recurring one lets this run go.
      if (job.recurring) skipCron(job);
      else fireCron(job, null);
    }
  }
}

function skipCron(job) {
  _cronDone.add(`${job.id}|${job.dueAt}`);
  bridge()?.cronFired(job.id, job.dueAt);
}

function retryCronLater(job) {
  _cronRetryAt.set(job.id, Date.now() + CRON_RETRY_MS);
  // Nothing on the tabs may change meanwhile: look again on our own.
  setTimeout(apply, CRON_RETRY_MS + 50);
}

/** Send a due job's prompt into its conversation, reopened first when its tab is closed. */
async function fireCron(job, termId) {
  const once = `${job.id}|${job.dueAt}`;
  _cronSending.add(job.id);
  try {
    if (termId == null) {
      const project = projectOf(job);
      if (!project) {
        _cronDone.add(once);
        _notify('done', t('sessionCron.notifTitle', { name: job.title || t('sessionWait.untitled') }), t('sessionCron.notifNoProject'), null);
        // Its project is gone, so is any tab to run it in: said once, then dropped.
        await bridge()?.deleteCron(job.id);
        return;
      }
      termId = await TM().resumeSession(project, job.cliSessionId, {
        mode: 'chat', background: true, name: job.title || null, nameCustom: !!job.title, cwd: job.cwd || null,
      });
      if (termId == null || !terminals().getTerminal(termId)) {
        retryCronLater(job);
        return;
      }
    }
    if (await sendWhenReady(termId, job.prompt)) {
      _cronDone.add(once);
      _cronRetryAt.delete(job.id);
      await bridge()?.cronFired(job.id, job.dueAt);
    } else {
      retryCronLater(job);
    }
  } catch (e) {
    console.error('[SessionWaits] Could not send a scheduled job:', e);
    retryCronLater(job);
  } finally {
    _cronSending.delete(job.id);
  }
}

/** Delete a scheduled job, from the banner. */
async function deleteCron(id) {
  const res = await bridge()?.deleteCron(id);
  return !!res?.success;
}

function settle(cliSessionId) {
  _armed.delete(cliSessionId);
  bridge()?.clear(cliSessionId);
}

/** The project a wait's conversation ran in. */
function projectOf(wait) {
  const list = projects().projectsState.get().projects || [];
  return list.find((p) => p.id === wait.projectId)
    || list.find((p) => wait.cwd && p.path === wait.cwd)
    || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a prompt into a chat tab once it can take one, and make sure a turn
 * started from it: a message sent while the tab still loads its history is
 * dropped by the composer, silently.
 * @returns {Promise<boolean>}
 */
async function sendWhenReady(termId, text) {
  const deadline = Date.now() + SEND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const td = terminals().getTerminal(termId);
    if (!td) return false;
    if (td.chatView && !isBusy(td) && !td.pendingPermission) {
      const res = TM().sendToTab(td.tabId, text, { background: true });
      if (res?.ok) {
        const started = Date.now() + START_TIMEOUT_MS;
        // Sent from idle: any status but idle now is the turn starting
        // (`loading` while a resumed session's process spins up).
        while (Date.now() < started) {
          await sleep(250);
          if (isBusy(terminals().getTerminal(termId))) return true;
        }
      }
    }
    await sleep(SEND_POLL_MS);
  }
  return false;
}

/** Bring a due wait's conversation back, and send its prompt when it resumes on its own. */
async function bringBack(wait) {
  const sid = wait?.cliSessionId;
  const once = `${sid}|${wait?.at}`;
  if (!sid || _handling.has(sid) || _broughtBack.has(once)) return;
  _handling.add(sid);
  _broughtBack.add(once);
  try {
    let found = findTab(sid);
    if (!found) {
      const project = projectOf(wait);
      if (!project) {
        _notify('done', t('sessionWait.notifDueTitle', { name: wait.title || t('sessionWait.untitled') }), t('sessionWait.notifNoProject'), null);
        // Said once: with its project gone there is no tab to lift it from, and
        // it would come back at every launch.
        settle(sid);
        return;
      }
      const termId = await TM().resumeSession(project, sid, {
        mode: 'chat', background: true, name: wait.title || null, nameCustom: !!wait.title, cwd: wait.cwd || null,
      });
      const td = termId != null ? terminals().getTerminal(termId) : null;
      found = td ? [termId, td] : null;
      if (!found) return;
    }
    const [termId, td] = found;
    const name = td.name || wait.title || t('sessionWait.untitled');
    const late = S.isLate(wait);
    if (wait.auto) {
      const sent = await sendWhenReady(termId, S.resumePromptOf(wait));
      if (sent) {
        settle(sid);
        _notify('done', t('sessionWait.notifResumedTitle', { name }), wait.reason || '', termId);
        return;
      }
    }
    // Asked to wait for the user, or the prompt could not be sent: the tab and
    // the banner say its date has come, and so does a notification.
    _notify('done', t('sessionWait.notifDueTitle', { name }),
      [wait.reason, late ? t('sessionWait.late') : ''].filter(Boolean).join(' · '), termId);
  } catch (e) {
    console.error('[SessionWaits] Could not bring a conversation back:', e);
  } finally {
    _handling.delete(sid);
  }
}

/**
 * Resume a waiting conversation now, from the banner or the tab's menu: its
 * prompt is sent, and its wait settled once the turn starts.
 * @returns {Promise<boolean>}
 */
async function resumeNow(termId) {
  const td = terminals().getTerminal(termId);
  const wait = td?.wait;
  if (!wait) return false;
  const sent = await sendWhenReady(termId, S.resumePromptOf(wait));
  if (sent) settle(wait.cliSessionId);
  return sent;
}

/** Lift a tab's wait. */
async function clearFor(termId) {
  const wait = terminals().getTerminal(termId)?.wait;
  if (!wait) return false;
  const res = await bridge()?.clear(wait.cliSessionId);
  return !!res?.success;
}

/** Whether a wait resumes on its own, changed from the banner. */
async function setAuto(termId, auto) {
  const wait = terminals().getTerminal(termId)?.wait;
  if (!wait) return false;
  const res = await bridge()?.update(wait.cliSessionId, { auto: !!auto });
  return !!res?.success;
}

/**
 * @param {Object} [deps]
 * @param {(type: string, title: string, body: string, terminalId: any) => boolean} [deps.notify]
 *   renderer.js's showNotification: respects the user's setting and stays quiet when the tab is on screen
 */
async function init({ notify } = {}) {
  if (typeof notify === 'function') _notify = notify;
  const api = bridge();
  if (_wired || !api?.list) return;
  _wired = true;
  api.onChanged?.((data) => setWaits(data?.waits, data?.crons));
  api.onDue?.((data) => {
    const wait = data?.wait;
    if (!wait?.cliSessionId) return;
    _waits.set(wait.cliSessionId, wait);
    apply();
    if (_ready) bringBack(wait);
  });
  api.onCronDue?.((data) => {
    const job = data?.job;
    if (!job?.id) return;
    _crons.set(job.id, job);
    apply();
  });
  _unsubscribe = terminals().terminalsState.subscribe(apply);
  try {
    const res = await api.list();
    if (res?.success) setWaits(res.waits, res.crons);
  } catch (e) {
    console.warn('[SessionWaits] Could not read the waits:', e?.message || e);
  }
  // The list may land after the restore finished.
  if (_ready) bringBackDue();
}

function bringBackDue() {
  for (const wait of _waits.values()) {
    if (S.isDue(wait)) bringBack(wait);
  }
}

/** The previous session's tabs are back: bring back what came due meanwhile. */
function ready() {
  if (_ready) return;
  _ready = true;
  apply();
  bringBackDue();
}

/** Every wait, soonest first. */
function list() {
  return [..._waits.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function _resetForTests() {
  _unsubscribe?.();
  _unsubscribe = null;
  _waits = new Map();
  _wired = false;
  _ready = false;
  _notify = () => false;
  _handling.clear();
  _broughtBack.clear();
  _titled.clear();
  _armed.clear();
  _dueWithTab = new Set();
  _crons = new Map();
  _cronSending.clear();
  _cronDone.clear();
  _cronRetryAt.clear();
}

module.exports = { init, ready, list, apply, bringBack, resumeNow, sendWhenReady, clearFor, setAuto, setWaits, deleteCron, _resetForTests };
