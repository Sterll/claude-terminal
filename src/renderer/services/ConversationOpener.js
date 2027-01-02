/**
 * From a result of the search across conversations to the conversation itself,
 * on the passage that was found.
 *
 * A conversation already open in a tab is brought forward, whatever kind of
 * tab it is in. Otherwise it is resumed in a chat tab, the only kind that can
 * show its history, which costs nothing until a message is sent. The chat then
 * finds the passage again with its own find bar (chat/transcriptSearch.js); a
 * terminal tab is only shown, since what it printed is not ours to search.
 *
 * A conversation can have run in a folder that is not a project here. It is
 * resumed once the user has added the folder, from the notice that says so:
 * opening a result never adds a project by itself.
 */

'use strict';

const { t } = require('../i18n');
const { terminalsState, getTerminal } = require('../state/terminals.state');
const { projectsState } = require('../state');

// As the sessions lists bound a generated label, so that one made of a whole
// prompt does not flood the tab bar. A name somebody chose passes untouched.
const MAX_TAB_NAME = 40;

/** The open tab of a conversation, a chat one first, or null. */
function openTabOf(sessionId) {
  let found = null;
  for (const [id, td] of terminalsState.get().terminals) {
    if (td?.claudeSessionId !== sessionId) continue;
    if (td.mode === 'chat') return id;
    if (found === null) found = id;
  }
  return found;
}

function tabNameOf({ title, titleLocked }) {
  if (!title) return null;
  return titleLocked || title.length <= MAX_TAB_NAME ? title : `${title.slice(0, MAX_TAB_NAME).trimEnd()}\u2026`;
}

const toast = (options) => require('../ui/components/Toast').showToast(options);

/**
 * @param {object} conversation a result of ConversationIndex.search
 * @param {{ uuid?: string, parts?: Array<{ text: string, hit: boolean }> }|null} excerpt the passage picked
 * @param {string} query
 * @returns {Promise<*>} the id of its tab, null when it could not be opened
 */
async function openFound(conversation, excerpt, query) {
  const TerminalManager = require('../ui/components/TerminalManager');
  let id = openTabOf(conversation.sessionId);
  if (id === null) {
    const project = projectsState.get().projects.find((p) => p.id === conversation.projectId);
    if (!project) {
      offerFolder(conversation, excerpt, query);
      return null;
    }
    id = await resume(TerminalManager, project, conversation);
  }
  if (id == null) return null;
  TerminalManager.revealTab(id);
  const chatView = getTerminal(id)?.chatView;
  if (chatView?.revealPassage) {
    chatView.revealPassage({ query, uuid: excerpt?.uuid || '', near: nearOf(excerpt) })
      .catch((err) => console.warn('[ConversationSearch] could not find the passage again:', err?.message));
  }
  return id;
}

function resume(TerminalManager, project, conversation) {
  const { getSetting } = require('../state/settings.state');
  return TerminalManager.resumeSession(project, conversation.sessionId, {
    mode: 'chat',
    skipPermissions: getSetting('skipPermissions') || false,
    name: tabNameOf(conversation),
    nameCustom: !!conversation.titleLocked,
    // The CLI resolves --resume against the folder it is started in
    cwd: conversation.cwd || null,
  });
}

/** Some of the passage's own words, around its first match, to recognise it by. */
function nearOf(excerpt) {
  const parts = (excerpt?.parts || []).filter((p) => p.text !== '\u2026');
  const at = parts.findIndex((p) => p.hit);
  if (at === -1) return '';
  return `${(parts[at - 1]?.text || '').slice(-30)}${parts[at].text}${(parts[at + 1]?.text || '').slice(0, 30)}`;
}

/** The conversation ran outside every project: say where, and offer to add it. */
function offerFolder(conversation, excerpt, query) {
  const folder = conversation.cwd || conversation.projectName || '';
  if (!folder || !conversation.folderExists) {
    toast({ type: 'warning', message: t('conversationSearch.folderGone', { folder: folder || '?' }) });
    return;
  }
  toast({
    type: 'info',
    message: t('conversationSearch.notProject', { folder }),
    duration: 12000,
    action: t('conversationSearch.addAndOpen'),
    onAction: () => {
      const { addProject } = require('../state/projects.state');
      const project = addProject({ name: conversation.projectName || folder, path: folder, type: 'standalone' });
      if (!project) return;
      require('../ui/components/ProjectList').render();
      openFound({ ...conversation, projectId: project.id }, excerpt, query)
        .catch((err) => console.error('[ConversationSearch] could not open the conversation:', err));
    },
  });
}

module.exports = { openFound, openTabOf, nearOf };
