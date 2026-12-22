/**
 * Archived sessions in the two session lists, the Sessions panel and the
 * sessions modal.
 *
 * Archiving is Claude Code's own: the mark lives beside the transcript
 * (`<sessionId>/archived.json`), written by the Agent SDK for a local project
 * and by main over the channel for a remote one, so the CLI's `/resume`
 * picker hides the same sessions this app hides. An archived session is kept
 * and stays resumable; sending a prompt in it takes it out of the archive.
 *
 * Both lists ask the listing for archived sessions too and hide them here, so
 * the toggle that shows them needs no second request. Whether they are shown
 * is one choice for both lists, for the run of the app: it is a way to find
 * one session again, not a preference worth a setting.
 */

const { escapeHtml } = require('../../../utils');
const { t } = require('../../../i18n');

let showArchived = false;

/** Whether archived sessions are on screen in the session lists. */
function isShowingArchived() {
  return showArchived;
}

function setShowingArchived(value) {
  showArchived = !!value;
}

function countArchived(sessions) {
  return (sessions || []).reduce((n, s) => n + (s && s.archived ? 1 : 0), 0);
}

/** The sessions a list draws: archived ones only while they are shown. */
function visibleSessions(sessions, show = showArchived) {
  const list = sessions || [];
  return show ? list : list.filter(s => !s.archived);
}

/**
 * The archive and unarchive glyphs, as sprite symbols named `<prefix>-archive`
 * and `<prefix>-unarchive`, for a list whose other icons share a prefix.
 * @param {string} prefix
 */
function archiveSymbols(prefix) {
  return `<symbol id="${prefix}-archive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></symbol>
  <symbol id="${prefix}-unarchive" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M12 18v-6"/><path d="m9 15 3-3 3 3"/></symbol>`;
}

/**
 * The card's archive or unarchive button.
 * @param {{sessionId: string, archived?: boolean}} session
 * @param {string} prefix - the sprite prefix of the list (`s` or `sm`)
 */
function archiveButtonHtml(session, prefix) {
  const archived = !!session.archived;
  const title = archived ? t('sessions.archive.unarchive') : t('sessions.archive.archive');
  return `<button class="session-card-archive" data-archive-sid="${escapeHtml(session.sessionId)}" data-archived="${archived ? '1' : '0'}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"><svg width="13" height="13"><use href="#${prefix}-${archived ? 'unarchive' : 'archive'}"/></svg></button>`;
}

/**
 * The toggle that shows or hides archived sessions. Nothing while there are
 * none to show, unless they are shown (so the user can turn it back off).
 * @param {number} count
 * @param {boolean} [shown]
 */
function archiveToggleHtml(count, shown = showArchived) {
  if (!count && !shown) return '';
  const label = shown ? t('sessions.archive.hide') : t('sessions.archive.show', { count });
  return `<button class="sessions-archived-toggle${shown ? ' active' : ''}" type="button" aria-pressed="${shown ? 'true' : 'false'}">${escapeHtml(label)}</button>`;
}

/** What the user is told when archiving or unarchiving failed. */
function archiveErrorMessage(result) {
  if (result && result.code === 'SESSION_NOT_FOUND') return t('sessions.archive.notFound');
  if (result && result.disconnected) return t('sessions.archive.disconnected', { host: result.host || t('ssh.unknownHost') });
  return (result && result.error) || t('sessions.archive.error');
}

/**
 * Archive or unarchive one session, and say how it went.
 * @param {object} opts
 * @param {object} opts.api - window.electron_api
 * @param {string} opts.projectPath
 * @param {string} opts.sessionId
 * @param {boolean} opts.archived - the state wanted
 * @param {Function} [opts.showToast]
 * @returns {Promise<boolean>} whether it happened
 */
async function setSessionArchived({ api, projectPath, sessionId, archived, showToast }) {
  let result;
  try {
    result = await api.claude.setSessionArchived({ projectPath, sessionId, archived: !!archived });
  } catch (err) {
    result = { success: false, error: err && err.message };
  }
  if (result && result.success) {
    showToast?.({ type: 'success', message: archived ? t('sessions.archive.archived') : t('sessions.archive.unarchived') });
    return true;
  }
  showToast?.({
    type: 'error',
    title: archived ? t('sessions.archive.archive') : t('sessions.archive.unarchive'),
    message: archiveErrorMessage(result),
  });
  return false;
}

module.exports = {
  isShowingArchived,
  setShowingArchived,
  countArchived,
  visibleSessions,
  archiveSymbols,
  archiveButtonHtml,
  archiveToggleHtml,
  archiveErrorMessage,
  setSessionArchived,
};
