/**
 * ChatView Component
 * Professional developer-tool chat UI for Claude Agent SDK.
 * Handles streaming, permissions, questions, and tool calls.
 */

const { BaseComponent } = require('../../core/BaseComponent');
const { escapeHtml, highlight } = require('../../utils');
const { BackgroundTaskReconciler, RESUME_REASON_TIPS, resumeReasonOf, durationOf } = require('../../services/BackgroundTaskReconciler');
const { sanitizeColor } = require('../../utils/color');
const { copyText } = require('../../utils/clipboard');
const { openInEditor } = require('../../utils/editor');
const {
  getToolIcon,
  getToolDisplayInfo,
  formatToolName,
  renderToolCardHtml,
  renderToolResultHtml,
  renderBgTaskCard,
  bgTaskStore,
} = require('../../utils/toolRegistry');
const { t } = require('../../i18n');
const {
  classifyFile,
  shouldInlineText,
  formatBytes,
  acceptAttribute,
  MAX_IMAGE_BYTES,
  MAX_PDF_BYTES,
} = require('../../utils/attachments');
const { formatDuration: fmtDur } = require('../../utils/toolRegistry');
const { formatDuration: formatIdle } = require('../../utils/format');
const { heartbeat, skillsAgentsState, getProjectAccount } = require('../../state');
const { createTranscriptPruner } = require('./TranscriptPruner');
const { previewPanes, showSelectedPreview } = require('./chat/questionPreview');
const { createQuestionImages, imageFieldHtml, answerParts } = require('./chat/questionImages');
const { tagAnswer } = require('../../../shared/question-images');
const { ensureBgTaskSubscription, ensureWakeupTicker } = require('./chat/liveCards');
const { extractResultText, parseResultJson, parseCreatedTaskId } = require('./chat/resultParsing');
const { resolveImagePath, splitImageSources, linkImagePaths, imageGalleryHtml, imagesOfResult, isImageFile, urlSafePath, FROM_TRANSCRIPT } = require('./chat/toolImages');
const { createToolImageViewer } = require('./chat/toolImageViewer');
const { createReadImages } = require('./chat/readImages');
const { createSubagentTools } = require('./chat/subagentTools');
const { setToolStatus, syncGroupStatus } = require('./chat/toolStatus');
const { createApiRetry } = require('./chat/apiRetry');
const { toolOutcome } = require('../../../shared/tool-outcome');
const { cliNoticeText } = require('../../../shared/cli-notices');
const { parseCompactReport, buildCompactReport } = require('./chat/compactReport');
const { planRewind, rewindOutcome } = require('./chat/rewindReport');
const { isCardFrame: isSubagentCardFrame, opensCard: opensOrphanCard, describeOrphan } = require('./chat/orphanSubagents');
const { createContextSuggestions } = require('./chat/contextSuggestions');
const { createFollowupChips } = require('./chat/followupChips');
const { createWaitBanner } = require('./chat/waitBanner');
const { createDiffComments, projectRelative } = require('./chat/diffComments');
const { waitDateLabel } = require('./terminal/sessionWait');
const { createAutoResume, outageKind, RESUME_PROMPT: RESUME_TURN_PROMPT } = require('./chat/autoResume');
const { createPilotReports } = require('./chat/pilotReports');
const { makeHold } = require('./terminal/sessionHold');
const { createGitTab, ciStatusText } = require('./chat/gitTab');
const { createElapsedTimer } = require('./chat/elapsedTimer');
const { createVoiceButton } = require('./chat/voiceButton');
const { joinPrefix } = require('../../services/voice/transcript');
const { createLightbox } = require('./chat/lightbox');
const { createMediaReview, emptyReview } = require('./chat/mediaReview');
const { createCardMedia } = require('./chat/cardMedia');
const { mediaKind } = require('../../../shared/media-names');
const { attachExportMenu } = require('./chat/exportConversation');
const { createTranscriptSearch } = require('./chat/transcriptSearch');
const { createAttachmentTray } = require('./chat/attachmentTray');
const { createRemoteChat } = require('./chat/remoteSession');
const { createProjectMentions } = require('./chat/projectMentions');
const projectFs = require('../../utils/projectFs');
const { createTicketsTab } = require('./chat/ticketsTab');
const { createTicketsWiring } = require('./chat/ticketsWiring');
const { formatTokenCount, contextSummaryText, contextSummaryHtml, compactionLineText, compactionLineHtml, contextUsageRows } = require('./chat/contextUsage');
const { titleMessages, provisionalTitle } = require('./chat/tabTitle');
const { createContextHandoff, normalizeHandoffThreshold, autoCompactWindowFor, buildHandoffSeed, parseHandoffSeed, parseHandoffRequest } = require('./chat/contextHandoff');
const { parseMessages, parseAgentMessage, promptText: messagePromptText, messagesHtml } = require('./chat/sessionMessages');
const { parseReports, promptText: reportPromptText, reportsHtml } = require('./chat/relayedReports');
const { carryWorthOffering } = require('./accountSwitchCarry');
const { createIdleHibernation, hibernateDelayMs } = require('./chat/idleHibernation');
const { createWarmCompaction, planSend: planIdleSend, idleFor, isMainApiCall, isIdleCompactCommand, bypassesGuard, IDLE_COMPACT_COMMAND } = require('./chat/idleCompact');
const { createSessionBrief } = require('./chat/sessionBrief');
const { createSidePanel } = require('./chat/sidePanel');
const { createSideGit } = require('./chat/sideGit');
const { createSideTickets } = require('./chat/sideTickets');
const { createSupersededTracker } = require('./chat/superseded');
const { createQueuedMessages } = require('./chat/queuedMessages');
const { REPLIED_IN_CHAT, repliedInput } = require('../../../shared/replied-in-chat');

/** Paperclip, for the chip an attached file leaves in the composer. */
const ATTACHMENT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>';

const { getSetting, setSetting, isNotificationsEnabled, settingsState } = require('../../state/settings.state');
const { updateTerminal, getTerminal, logChatMessage, chatTextOf, seedChatMessages } = require('../../state/terminals.state');
const { isTextEntry } = require('../../utils/focusGuard');
const { saveTerminalSessions } = require('../../services/TerminalSessionService');

const { matchModel, resolveModelSelection, uncataloguedModelLabel, hasOneMContext, DEFAULT_ALIAS, modelFamily, modelTier, PREMIUM_EFFORT_LEVELS } = require('../../../shared/model-options');
const { PERMISSION_MODES, permissionModeInfo, modeFromSetting, settingFromMode } = require('../../../shared/permission-modes');
const { contextTokensFromMessage, contextTokensFromUsage, contextWindowFromResult } = require('../../../shared/context-usage');
const { resolveAutoCompactWindow, compactionFromContextUsage, compactionPoint } = require('../../../shared/auto-compact');
const { parseTerminalCommand } = require('../../../shared/terminal-commands');
const { isUserActionTool, cannotMessage, readUserActionResult } = require('../../../shared/user-action');
const { readAside } = require('../../../shared/away');
const { actionFromInput, settleActionCard, buildSettledActionCard, toggleActionSteps } = require('./chat/actionCard');
const { RESTORED_PREFIX, findShutdownQuestion, answerText: interruptedAnswerText, parseAnswerText, isRestoredRequest } = require('./chat/interruptedQuestion');
const { isCutReply, markReplyAborted } = require('./chat/abortedReply');
const ModelCatalog = require('../../services/ModelCatalogClient');
const Discovery = require('../../services/discovery');

// Catalog access is shared with the project-settings and parallel-run pickers
// (see ModelCatalogClient), so all three always agree on which models exist.
const loadModelCatalog = (api, opts) => ModelCatalog.load(api, opts);

const EFFORT_OPTIONS = [
  { id: 'low', label: 'Low', desc: t('chat.effortLow') },
  { id: 'medium', label: 'Medium', desc: t('chat.effortMedium') },
  { id: 'high', label: 'High', desc: t('chat.effortHigh') },
  { id: 'xhigh', label: 'XHigh', desc: t('chat.effortXhigh') },
  { id: 'max', label: 'Max', desc: t('chat.effortMax') },
];

// ── Markdown Renderer (delegated to MarkdownRenderer service) ──

const MarkdownRenderer = require('../../services/MarkdownRenderer');
const DiffRenderer = require('../../services/DiffRenderer');
const ArtifactService = require('../../services/ArtifactService');

function renderMarkdown(text) {
  return MarkdownRenderer.render(text);
}

/**
 * A user message another session wrote, drawn apart from the user's prompts:
 * a session's message (chat/sessionMessages.js), open under who sent it, or
 * the reports a topic's sessions sent their pilot (chat/relayedReports.js),
 * folded. Null for anything the user typed.
 * @param {string} text
 * @param {{ midTurn?: boolean }} [options] midTurn: it came in during a turn, the
 *   only way one of the session's own agents writes to it
 * @returns {string|null}
 */
function relayedHtml(text, { midTurn = false } = {}) {
  if (!text) return null;
  const deps = { escapeHtml, renderMarkdown, t };
  const messages = parseMessages(text) || (midTurn ? parseAgentMessage(text) : null);
  if (messages) return messagesHtml(messages, deps);
  const reports = parseReports(text);
  return reports ? reportsHtml(reports, deps) : null;
}

/** What a message cited, on its chip once the conversation is opened again. */
const CITED_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>';

/** What a user message asked, for naming its tab: without the frame another session's text comes in. */
function promptText(text) {
  return reportPromptText(messagePromptText(text));
}

function unescapeHtml(html) {
  return html.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'");
}

const { parseDroppedPathsPayload } = require('../../utils/dropPaths');

// Tool icons, name formatter & detail extractor come from ../utils/toolRegistry

// ── ChatView Class ──

class ChatView extends BaseComponent {
  constructor() {
    super(null);
    this._api = window.electron_api;
  }

  createChatView(wrapperEl, project, options = {}) {
    // A conversation of another computer (services/peers/peerApi.js): the same view
    // over another `api`. What the tab over there takes care of (sleep,
    // compaction, summaries, naming) and what reads this disk is left out here.
    const peer = options.peer || null;
    const api = peer ? peer.api : this._api;
  const { terminalId = null, resumeSessionId = null, forkSession = false, resumeSessionAt = null, resumeDropsTurn = null, skipPermissions = false, onTabRename = null, onStatusChange = null, onBackgroundChange = null, onModelChange = null, onSwitchTerminal = null, onSwitchProject = null, onForkSession = null, onRunInTerminal = null, initialPrompt = null, initialModel = null, initialEffort = null, initialImages = null, onSessionStart = null, onCliSessionId = null, systemPrompt = null, builtinSystemPrompt = null, draftPrompt = null, initialTickets = null, background: openedInBackground = false } = options;
  let sessionId = peer ? peer.sessionId : null;
  let destroyed = false;
  // Puts this tab's session to sleep once it has been idle long enough; see
  // chat/idleHibernation.js. Created further down, once what it reads exists.
  let idleHibernation = null;
  // Set when the session was put to sleep: the next start resumes it on the
  // account it was running on, and is not a new session to the workflows.
  let wakingFromHibernation = false;
  // Compacts the conversation before its prompt cache expires; see
  // chat/idleCompact.js. Created further down, with idleHibernation.
  let warmCompaction = null;
  // A compaction of an idle conversation in flight: what started it, and the
  // messages that wait for it to end.
  let idleCompaction = null;
  // An idle conversation moving to a new session on a summary: the account it
  // ran on, and the divider whose label gets the new session's size.
  let idleResume = null;
  const noteActivity = () => { idleHibernation?.touch(); };

  // All starts (first prompt, account switch, fork retry) share tab ownership.
  async function startChatSession(params) {
    if (destroyed) return null;
    // The tab's stable id: main gives a tab's session the hooks that make it
    // wait on the user through a tool (main/services/UserWaitGuard.js).
    const tabId = terminalId != null ? getTerminal(terminalId)?.tabId : null;
    if (tabId && !params.tabId) params = { ...params, tabId };
    const result = await api.chat.start(params);
    if (destroyed) {
      if (result.success) api.chat.close({ sessionId: result.sessionId || params.sessionId });
      return null;
    }
    if (result.cancelled) return null;
    return result;
  }
  // ── This tab's background-task history ──
  //
  // `sessionId` below is minted per ChatView, and the CLI's own uuid changes
  // under it too, so neither can name a history that is supposed to outlive a
  // reopened tab or a restart. `taskOwnerKey` is that name: every id this tab
  // uses is linked to it, and the registry files the tasks under it.
  //
  // A tab resuming on an id it already used reads its own history back. A fork
  // deliberately does not: the parent's work is not this conversation's.
  const tasksStore = require('../../state/backgroundTasks.state');
  let taskOwnerKey = (resumeSessionId && !forkSession && !peer)
    ? tasksStore.claimSession(tasksStore.resolveOwner(resumeSessionId) || resumeSessionId, resumeSessionId)
    : null;
  let isStreaming = false;
  let isAborting = false;
  // A model or effort pick made while a turn is running. The footer label
  // moves at once (it is this conversation's setting, and the user just set
  // it), but the SDK only hears about it once the turn is done.
  //
  // Each is `{ run, baseline }`: `baseline` is where the *session* actually is,
  // which is not the same as where the footer is once a pick has been parked.
  // A second pick before the first has been pushed must still describe itself
  // as coming from the model the SDK is running, or the transcript line names a
  // switch that never happened and a failed push reverts to a model that was
  // never applied.
  let pendingModelPush = null;
  let pendingEffortPush = null;
  // Messages the composer queued *behind* a parked pick. They cannot go to the
  // SDK yet: `api.chat.send` reaches the CLI's own queue immediately, so a
  // message handed over before the switch is a message the next turn runs under
  // the old model — which is the whole thing the deferral exists to prevent.
  // Drained by flushPendingSelection(), after the pushes and in type order.
  let pendingQueuedSends = [];
  let pendingResumeId = resumeSessionId || null;
  // The transcript this tab replayed, kept after `pendingResumeId` is cleared by
  // the first turn: an expanded tool card fetches its full output from that file,
  // and it is not the session the SDK goes on to write.
  const historySessionId = resumeSessionId || null;
  // Every session this transcript was written by, oldest first: a handoff
  // starts a new one under cards of the last.
  const transcriptSessions = new Set(historySessionId ? [historySessionId] : []);
  let pendingForkSession = forkSession || false;
  let pendingResumeAt = resumeSessionAt || null;
  // Prompt UUID of the turn a pending fork discards — arms the CLI fork guard.
  // Null when we cannot name that turn, which keeps the pre-0.3.226 behaviour.
  let pendingDropsTurn = resumeDropsTurn || null;
  let lastStartOpts = null; // cached so we can re-launch the SDK after an account switch
  let switchingAccount = false; // suppress error UI while we hot-swap credentials
  // An account switch carried by a handoff summary, while that summary is being
  // written: { accountId, resumeTurn, queued, via: 'session'|'elsewhere', held }
  let pendingSwitch = null;

  /**
   * The account this conversation runs on: the one its session was started
   * with, or the project's binding before there is a session.
   */
  function conversationAccountId() {
    return lastStartOpts ? (lastStartOpts.accountId ?? null) : getProjectAccount(project.id);
  }
  // The catalog as this tab's account sees it: the shared tiers plus the models
  // only that account may run (Mythos), which the CLI's menu never lists.
  const tabCatalog = () => ModelCatalog.catalogFor(conversationAccountId());
  const allCatalogModels = () => ModelCatalog.modelsFor(conversationAccountId());
  const loadTabCatalog = () => Promise.all([
    loadModelCatalog(api),
    ModelCatalog.loadAccess(api, conversationAccountId()),
  ]);
  // A limit refused the turn that was running, so a switch has to ask for that
  // turn back instead of resuming into a session that answers nothing. Cleared
  // as soon as a turn runs again, so a later switch from the account menu on an
  // idle tab stays a plain move.
  let turnCutByLimit = false;
  let tabNamePending = false; // avoid concurrent tab name requests
  let tabNameNext = null; // the message sent while one was running, titled after it
  let tabNameProvisional = null; // a title made of a prompt's first words, not a generated one
  // True when the tab carries a user-chosen name that auto naming must not touch
  const isTabNameLocked = () => {
    try { return !!(terminalId != null && getTerminal(terminalId)?.nameCustom); } catch { return false; }
  };

  /** What the user asked in a message, whatever frame it came in; '' when they did not write it. */
  function askedText(text) {
    if (parseHandoffRequest(text)) return '';
    return promptText(parseHandoffSeed(text)?.text ?? text);
  }

  /**
   * Title the tab after the conversation's last messages, `text` being the
   * newest (chat/tabTitle.js). A tab still carrying its project's name shows
   * the prompt's first words until the title is in; one that has a title keeps
   * it meanwhile. A name the user chose is locked: nothing moves, nothing is
   * asked. A message without text (an image alone) says nothing to title.
   */
  function refreshTabTitle(text) {
    if (!onTabRename || !text || text.startsWith('/') || getSetting('aiTabNaming') === false || isTabNameLocked()) return;
    const asked = askedText(text).trim();
    if (!asked) return;
    const tab = terminalId != null ? getTerminal(terminalId) : null;
    const { messages, restarted } = titleMessages(tab?.chatMessages, asked, askedText);
    const titled = !!tab?.name && tab.name !== project.name && !restarted;
    if (!titled) {
      tabNameProvisional = provisionalTitle(asked);
      onTabRename(tabNameProvisional);
    }
    if (tabNamePending) { tabNameNext = text; return; }
    tabNamePending = true;
    const currentTitle = titled && tab.name !== tabNameProvisional ? tab.name : null;
    api.chat.generateTabName({ messages, currentTitle }).then(res => {
      // Re-checked here: the user may have renamed the tab while Haiku answered.
      if (!destroyed && res?.success && res.name && !isTabNameLocked()) onTabRename(res.name);
    }).catch(() => {}).finally(() => {
      tabNamePending = false;
      const next = tabNameNext;
      tabNameNext = null;
      if (next && !destroyed) refreshTabTitle(next);
    });
  }
  let currentStreamEl = null;
  let currentStreamText = '';
  let currentThinkingEl = null;
  let currentThinkingText = '';
  let currentAssistantMsgEl = null; // tracks the current .chat-msg-assistant wrapper for UUID tagging
  let sdkSessionId = null; // real SDK session UUID (different from our internal sessionId)
  let model = '';
  // A stored 'default' predates this menu: the CLI's alias was pickable then,
  // and the per-project select offered it too. It names no model — it stood for
  // "whichever one the CLI favours" — so it now reads as no preference at all,
  // and resolves through the same path as an empty setting.
  const chosenId = (id) => (id && id !== DEFAULT_ALIAS ? id : '');
  // Resolved against the catalog in initModelSelector — at this point the
  // catalog may still be the fallback, so an unresolvable id must not be
  // rewritten yet or a persisted choice would be lost on a slow CLI.
  let selectedModel = chosenId(initialModel) || chosenId(getSetting('chatModel')) || '';
  // Where the model in play came from:
  //   'arg'     — the caller chose it (a fork, a per-project override)
  //   'setting' — inherited from the stored default for new conversations
  //   'pick'    — chosen from this tab's menu
  //   'none'    — nothing chosen; the model the CLI recommends is shown, by
  //               name, and nothing is written down
  // A pick is scoped to this conversation. The stored default only moves
  // through the menu's explicit "use for new conversations" row, and only an
  // inherited selection is ever written back (to adopt the catalog's own id).
  // That is what stops the last pick in one tab silently becoming the model of
  // every tab opened after it.
  let modelSource = chosenId(initialModel) ? 'arg' : (chosenId(getSetting('chatModel')) ? 'setting' : 'none');
  // Whether `selectedModel` is a choice someone made — a stored setting, or a
  // pick from the menu — rather than one the picker derived because nothing was
  // chosen. Only a real choice may be written back; see resolveModelSelection.
  let modelIsExplicit = modelSource !== 'none';
  let selectedEffort = initialEffort || getSetting('effortLevel') || 'high';
  // Permission mode, per conversation like the model. The stored
  // `executionMode` is only the default a new tab starts from; skipPermissions
  // (quick actions, per-project override) forces bypass.
  let selectedMode = peer?.mode ? peer.mode : skipPermissions ? 'bypassPermissions' : modeFromSetting(getSetting('executionMode'));
  // The notice above the composer for a premium model nobody chose in this
  // tab. It retires on the first prompt, on dismiss, and as soon as the model
  // stops being one the user would be surprised to pay extra for.
  let premiumNoticeDismissed = false;
  let hasSentPrompt = false;
  let inputTokens = 0; // drives the context gauge
  // The window the CLI reported for the model it ran (`modelUsage`), keyed by
  // that model so a switch falls back to the estimate until the next result.
  let reportedContextWindow = { model: '', tokens: 0 };
  // Where the CLI said it compacts (`getContextUsage()`), keyed by the session
  // and the model it was read for: the window is per model, and a new session
  // may have started on another compaction setting.
  let reportedCompaction = { sessionId: null, model: '', value: null };
  let compactionFetchBusy = false;
  const toolCards = new Map(); // content_block index -> element
  // Tool use id -> card, for a call whose message is over and whose result is
  // still to come. Block indices start again with the next message.
  const runningTools = new Map();
  // Calls turned down here or by a rule: their result reads like any failure
  const refusedCalls = new Set();
  const toolInputBuffers = new Map(); // content_block index -> accumulated JSON string
  const todoToolIndices = new Map(); // block index -> { kind: 'TaskCreate'|'TaskUpdate'|'TaskList'|'TaskGet'|'TodoWrite', toolUseId }
  // Agent call id -> { card, toolUseId }, kept while the session lives so late
  // frames find their card. Never keyed on the block index, which starts again
  // with each message: a later tool at an agent's place was taken for it, and
  // its card stayed empty and closed to clicks.
  const subagentCalls = new Map();
  const agentBlocks = new Map(); // block index -> the same info, while its input streams
  // Agent call id -> the same info, for a subagent whose frames arrive after
  // its subagentCalls entry is gone (chat/orphanSubagents.js). Not tied to a
  // turn, since a background agent is not.
  const orphanSubagents = new Map();
  const parallelToolIndices = new Map(); // block index -> { toolUseId } for parallel_start_run
  const parallelRunWidgets = new Map(); // runId -> { el, cleanup, toolUseId }
  const parallelPendingWidgets = new Map(); // toolUseId -> widget (before runId is bound)
  let blockIndex = 0;
  let currentMsgHasToolUse = false;
  let turnHadAssistantContent = false; // tracks if current turn displayed any streamed/assistant content
  let turnErrorShown = false; // an in-band error banner (assistant msg.error) is already on screen for this turn
  let turnFailed = false; // an error banner went up since the last turn started: the tab ends on `error`, not `idle`
  let todoWidgetEl = null; // persistent task list widget
  let todoAllDone = false; // tracks if all tasks are completed
  // ── Task tool accumulator (SDK 0.3+ TaskCreate / TaskUpdate / TaskList) ──
  const tasksMap = new Map(); // taskId -> { id, subject, description, activeForm, status, order }
  const pendingCreateByUseId = new Map(); // tool_use_id -> { subject, description, activeForm, order }
  const taskIdByUseId = new Map(); // tool_use_id -> real task id, once the result promoted it
  const pendingTaskUpdates = new Map(); // task id -> patch held until its create is promoted
  let taskOrderCounter = 0;
  let taskRenderSuspended = false; // batches the widget render during a history replay
  let slashCommands = []; // populated from system/init message
  let slashSelectedIndex = -1; // currently highlighted item in slash dropdown
  // Accumulates messages for CLAUDE.md analysis (role: 'user'|'assistant', content: string)
  const conversationHistory = [];
  const unsubscribers = [];

  // ── Session recap tracking (for chat-mode sessions) ──
  let recapToolCount = 0;
  const recapToolCounts = {}; // { toolName: count }
  const recapUserPrompts = []; // first 5 user prompts
  const recapSessionStartTime = Date.now();

  const mediaReview = createMediaReview();
  const lightbox = createLightbox({ onAnnotate: ({ url, name }) => annotate({ url, name: projectFs.isRemote(name) ? require('../../../shared/remote-path').toPosix(name) : name, kind: 'image' }) });

  // ── Build DOM ──

  wrapperEl.innerHTML = `
    <div class="chat-view">
      <div class="chat-tabbar" hidden>
        <button class="chat-tab active" data-tab="conversation">${escapeHtml(t('chat.tabConversation') || 'Conversation')}</button>
        <button class="chat-tab" data-tab="changes">
          <span class="chat-tab-label">${escapeHtml(t('chat.tabChanges') || 'Changes')}</span>
          <span class="chat-tab-badge" data-badge="changes" hidden>0</span>
        </button>
        <button class="chat-tab" data-tab="git" hidden>
          <span class="chat-tab-label">${escapeHtml(t('chat.tabGit') || 'Git')}</span>
          <span class="chat-tab-ci" role="img" hidden></span>
          <span class="chat-tab-badge attention" data-badge="git" hidden>0</span>
        </button>
        <button class="chat-tab" data-tab="tickets" hidden>
          <span class="chat-tab-label">${escapeHtml(t('chat.tabTickets') || 'Tickets')}</span>
          <span class="chat-tab-badge" data-badge="tickets" hidden>0</span>
        </button>
        <button class="chat-tab" data-tab="artifacts">
          <span class="chat-tab-label">${escapeHtml(t('chat.tabDocuments') || 'Documents')}</span>
          <span class="chat-tab-badge" data-badge="artifacts" hidden>0</span>
        </button>
      </div>
      <div class="chat-search" hidden>
        <svg class="chat-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input type="text" class="chat-search-input" placeholder="${escapeHtml(t('chat.searchPlaceholder') || 'Search in conversation...')}" spellcheck="false" />
        <span class="chat-search-count"></span>
        <button class="chat-search-prev" title="${escapeHtml(t('chat.searchPrevious') || 'Previous match')}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
        </button>
        <button class="chat-search-next" title="${escapeHtml(t('chat.searchNext') || 'Next match')}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <button class="chat-search-close" title="${escapeHtml(t('chat.searchClose') || 'Close')}">
          <svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg>
        </button>
      </div>
      <div class="chat-body">
        <div class="chat-messages">
          <div class="chat-welcome">
            <img class="chat-welcome-logo" src="assets/claude-mascot.svg" alt="" draggable="false" />
            <div class="chat-welcome-text">${escapeHtml(t('chat.welcomeMessage'))}</div>
          </div>
        </div>
        <!-- The session's side column: its brief on top, then its branches and
             its tickets, its background tasks last, beside the conversation
             rather than replacing it. Collapsed, it leaves a strip that still
             signals each of them (chat/sidePanel.js). -->
        <aside class="chat-side">
          <div class="chat-side-head">
            <span class="chat-side-title">${escapeHtml(t('chat.side.title'))}</span>
            <button class="chat-side-collapse" title="${escapeHtml(t('chat.side.collapse'))}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
            </button>
          </div>
          <div class="chat-side-scroll">
            <section class="chat-side-section chat-side-brief" data-section="brief">
              <div class="chat-side-section-head" role="button" tabindex="0">
                <svg class="chat-side-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg>
                <span class="chat-side-section-title">${escapeHtml(t('chat.side.brief'))}</span>
                <svg class="chat-side-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </div>
              <div class="chat-brief-body"></div>
            </section>
            <section class="chat-side-section chat-side-git" data-section="git" hidden>
              <div class="chat-side-section-head" role="button" tabindex="0">
                <svg class="chat-side-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-6 4-11.5 8.5"/></svg>
                <span class="chat-side-section-title">${escapeHtml(t('chat.side.branches'))}<span class="chat-side-count"></span></span>
                <svg class="chat-side-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </div>
              <div class="chat-side-git-body"></div>
            </section>
            <section class="chat-side-section chat-side-tickets" data-section="tickets" hidden>
              <div class="chat-side-section-head" role="button" tabindex="0">
                <svg class="chat-side-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2M13 17v2M13 11v2"/></svg>
                <span class="chat-side-section-title">${escapeHtml(t('chat.side.tickets'))}<span class="chat-side-count"></span></span>
                <svg class="chat-side-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </div>
              <div class="chat-side-tickets-body"></div>
            </section>
            <section class="chat-side-section chat-side-tasks" data-section="tasks" hidden>
              <div class="chat-side-section-head" role="button" tabindex="0">
                <svg class="chat-side-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 17l6-5-6-5M12 19h8"/></svg>
                <span class="chat-side-section-title">${escapeHtml(t('tasks.navTitle') || 'Background tasks')}</span>
                <svg class="chat-side-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
                <button class="chat-tasks-clear" title="${escapeHtml(t('tasks.clearFinished') || 'Clear finished tasks')}" hidden>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6"/></svg>
                </button>
              </div>
              <div class="chat-tasks-body"></div>
            </section>
          </div>
        </aside>
        <button class="chat-side-rail" title="${escapeHtml(t('chat.side.expand'))}">
          <svg class="chat-side-rail-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>
          <span class="chat-side-rail-sep" aria-hidden="true"></span>
          <span class="chat-side-rail-brief"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg></span>
          <span class="chat-side-rail-git" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-6 4-11.5 8.5"/></svg></span>
          <span class="chat-side-rail-tickets" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2M13 17v2M13 11v2"/></svg></span>
          <span class="chat-side-rail-tasks" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-5-6-5M12 19h8"/></svg></span>
        </button>
      </div>
      <div class="chat-changes-panel" hidden></div>
      <div class="session-git-panel" hidden></div>
      <div class="session-tickets-panel" hidden></div>
      <!-- Documents is itself a two-column screen: the list of what this
           conversation produced on the left, the preview of the selected one on
           the right. Both live inside the tab, so leaving the tab takes the
           preview with it. -->
      <div class="chat-artifacts-panel" hidden>
        <div class="chat-artifacts-side">
          <div class="chat-artifacts-summary"></div>
          <div class="chat-artifacts-list"></div>
        </div>
        <div class="chat-artifacts-resizer" role="separator" aria-orientation="vertical" tabindex="0"
             aria-label="${escapeHtml(t('artifacts.resizePane') || 'Resize artifact panel')}"></div>
        <div class="chat-artifact-view">
          <div class="chat-artifact-head"></div>
          <div class="chat-artifact-body"></div>
        </div>
      </div>
      <div class="chat-input-area">
        <div class="chat-mention-dropdown" style="display:none"></div>
        <div class="chat-slash-dropdown" style="display:none"></div>
        <!-- On a topic's pilot: what its sessions reported (chat/pilotReports.js). -->
        <div class="chat-pilot-reports" hidden></div>
        <!-- This conversation's dated wait (chat/waitBanner.js). -->
        <div class="chat-wait-banner" hidden></div>
        <div class="chat-followup-suggestions" style="display:none"></div>
        <div class="chat-image-preview" style="display:none"></div>
        <!-- Shown when a new tab inherits a premium model from the stored
             default: the one moment the cost can still be avoided. -->
        <div class="chat-model-notice" role="status" hidden>
          <svg class="chat-model-notice-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12L13 2z"/></svg>
          <span class="chat-model-notice-text"></span>
          <div class="chat-model-notice-actions">
            <button class="chat-model-notice-switch"></button>
            <button class="chat-model-notice-forget">${escapeHtml(t('chat.premiumNoticeForget'))}</button>
          </div>
          <button class="chat-model-notice-close" aria-label="${escapeHtml(t('common.close') || 'Close')}"><svg viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" fill="none"/></svg></button>
        </div>
        <div class="chat-input-wrapper">
          <button class="chat-attach-btn" title="${escapeHtml(t('chat.attachFile'))}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
          </button>
          <div class="chat-input" contenteditable="true" role="textbox" data-placeholder="${escapeHtml(t('chat.placeholder'))}" spellcheck="false"></div>
          <input type="file" class="chat-file-input" accept="${acceptAttribute()}" multiple style="display:none" />
          <div class="chat-input-actions">
            <!-- Ghost buttons first, the two filled ones (stop, send) last and
                 side by side, so the turn's controls never sit apart. -->
            <!-- A region of the screen into this message (services/ScreenCapture.js). -->
            <button class="chat-capture-btn" type="button" title="${escapeHtml(t('capture.button'))}" aria-label="${escapeHtml(t('capture.button'))}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M20 16v2a2 2 0 0 1-2 2h-2"/><path d="M8 20H6a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
            <!-- Voice dictation into this composer (chat/voiceButton.js). -->
            <button class="chat-voice-btn" type="button" aria-pressed="false" title="${escapeHtml(t('voice.buttonStart'))}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1"/><line x1="12" y1="18" x2="12" y2="22"/></svg>
            </button>
            <button class="chat-bg-btn" title="${escapeHtml(t('chat.runInBackground') || 'Run in background')}" style="display:none">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="13" height="13" rx="2"/><path d="M8 21h11a2 2 0 0 0 2-2V8"/>
              </svg>
            </button>
            <button class="chat-stop-btn" title="${t('common.stop')}" style="display:none">
              <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
            </button>
            <button class="chat-send-btn" title="${escapeHtml(t('chat.sendMessage'))}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22,2 15,22 11,13 2,9"/></svg>
            </button>
          </div>
        </div>
        <div class="chat-input-footer">
          <div class="chat-footer-left">
            <div class="chat-mode-selector">
              <button class="chat-mode-btn"><span class="chat-mode-label">Manual</span> <span class="chat-mode-arrow">&#9662;</span></button>
              <div class="chat-mode-dropdown" style="display:none"></div>
            </div>
            <span class="chat-status-dot"></span>
            <span class="chat-status-text">${escapeHtml(t('chat.ready'))}</span>
            <span class="chat-status-elapsed" title="${escapeHtml(t('chat.elapsedTitle') || 'Time spent on this turn')}" hidden></span>
            <button class="chat-search-btn" title="${escapeHtml(t('chat.searchConversation') || 'Search in conversation')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </button>
            <button class="chat-export-btn" title="${escapeHtml(t('chat.exportConversation') || 'Export conversation')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
            <button class="chat-remote-btn" title="${escapeHtml(t('claudeRemote.mirrorOff') || 'Mirror this conversation to claude.ai')}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>
            </button>
          </div>
          <div class="chat-footer-right">
            <!-- One pill for model + effort, so the footer reads "Opus 5 · High"
                 as a single fact. The family dot and the premium bolt follow
                 data attributes on .chat-view, set by syncModelTier. -->
            <div class="chat-model-chip">
              <div class="chat-model-selector">
                <button class="chat-model-btn"><span class="chat-model-dot" aria-hidden="true"></span><svg class="chat-model-bolt" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12L13 2z"/></svg><span class="chat-model-label">Sonnet</span> <span class="chat-model-arrow">&#9662;</span></button>
                <div class="chat-model-dropdown" style="display:none"></div>
              </div>
              <div class="chat-effort-selector">
                <button class="chat-effort-btn"><span class="chat-effort-label">High</span> <span class="chat-effort-arrow">&#9662;</span></button>
                <div class="chat-effort-dropdown" style="display:none"></div>
              </div>
            </div>
            <span class="chat-status-tokens" tabindex="0">
              <svg class="chat-ctx-ring" viewBox="0 0 20 20" aria-hidden="true">
                <circle class="chat-ctx-ring-track" cx="10" cy="10" r="7"/>
                <circle class="chat-ctx-ring-fill" cx="10" cy="10" r="7"/>
                <circle class="chat-ctx-ring-mark" cx="10" cy="10" r="7"/>
              </svg>
              <div class="chat-context-popover" hidden></div>
            </span>
          </div>
        </div>
      </div>
    </div>
  `;

  const chatView = wrapperEl.querySelector('.chat-view');
  if (peer) chatView.classList.add('peer');
  const messagesEl = chatView.querySelector('.chat-messages');
  const tabbarEl = chatView.querySelector('.chat-tabbar');
  const changesPanelEl = chatView.querySelector('.chat-changes-panel');
  // The composer belongs to the conversation: the other tabs (Changes, Git,
  // Tickets, Documents) are for reading, and a prompt box under them only
  // took room and suggested the message would be about what they show.
  const inputAreaEl = chatView.querySelector('.chat-input-area');
  let activeChatTab = 'conversation';
  const artifactsPanelEl = chatView.querySelector('.chat-artifacts-panel');
  const artifactsSideEl = chatView.querySelector('.chat-artifacts-side');
  const artifactsSummaryEl = chatView.querySelector('.chat-artifacts-summary');
  const artifactsListEl = chatView.querySelector('.chat-artifacts-list');
  const artifactViewEl = chatView.querySelector('.chat-artifact-view');
  const artifactHeadEl = chatView.querySelector('.chat-artifact-head');
  const artifactBodyEl = chatView.querySelector('.chat-artifact-body');
  const changesBadgeEl = chatView.querySelector('.chat-tab-badge[data-badge="changes"]');
  const gitPanelEl = chatView.querySelector('.session-git-panel');
  const gitTabBtn = chatView.querySelector('.chat-tab[data-tab="git"]');
  const gitTabCiEl = gitTabBtn.querySelector('.chat-tab-ci');
  const gitTabAttentionEl = gitTabBtn.querySelector('.chat-tab-badge[data-badge="git"]');
  // Where the session's branch stands (chat/gitTab.js). The tab appears once
  // the folder turns out to be a repository;
  // With the CLI's session id it reads the session's transcript and shows the
  // worktrees it actually used; a resumed tab has that id from the start.
  // Its pull requests' checks are the session's CI: a dot on the tab button
  // says where they stand without opening it, and a count beside it how many
  // of its pull requests and branches need the user.
  // The side column's sections are drawn from these tabs' callbacks, which can
  // only run once the column below exists.
  let sideReady = false;
  const gitTab = createGitTab({
    api,
    panelEl: gitPanelEl,
    getCwd: () => project.path,
    getSessionId: () => sdkSessionId || (resumeSessionId && !forkSession ? resumeSessionId : null),
    sessionStartedAt: recapSessionStartTime,
    onAvailable: () => {
      gitTabBtn.hidden = false;
      tabbarEl.hidden = false;
    },
    openGitScreen: () => document.querySelector('.nav-tab[data-tab="git"]')?.click(),
    showToast: (opts) => require('./Toast').showToast(opts),
    onCiStatus: (ci) => {
      gitTabCiEl.hidden = !ci;
      gitTabCiEl.className = `chat-tab-ci${ci ? ` ${ci.state}` : ''}`;
      const text = ciStatusText(ci);
      gitTabCiEl.setAttribute('aria-label', text);
      gitTabBtn.title = text;
    },
    onAttention: (count) => {
      gitTabAttentionEl.hidden = !count;
      gitTabAttentionEl.textContent = String(count);
      gitTabAttentionEl.title = t('chat.git.attention', { count });
    },
    isOnScreen: () => gitTabBtn.offsetParent !== null,
    // A failed check's log, as a draft in this conversation: the session that
    // wrote the code is the one with the context to fix it.
    fillComposer: (text) => {
      switchChatTab('conversation');
      if (inputAdapter.isEmpty()) {
        setInputText(text);
      } else {
        // After what is already there: setInputText would rewrite it as plain
        // text and drop its @mention chips.
        inputEl.appendChild(document.createTextNode(`\n\n${text}`));
        updatePlaceholderVisibility();
        placeCaretAtEnd();
        autoResize();
      }
      inputEl.focus();
    },
    // The branch name and the PR title may name tickets: detection suggests them.
    onSummary: (summary) => observeGitForTickets(summary),
    // The side column's Branches show the same read.
    onOverview: () => updateSideGit(),
  });
  // Not read until the chat is first on screen: tabs restored in the
  // background do not each read a transcript, git and GitHub at startup.
  if (!peer) gitTab.probeWhenOnScreen(chatView);

  // The tickets this session works on (chat/ticketsTab.js). Shown while a
  // tracker is connected, following connects and disconnects. Keyed by the CLI session id; a new tab has none yet,
  // so it starts provisional and moves when the CLI names the session.
  const ticketsPanelEl = chatView.querySelector('.session-tickets-panel');
  const ticketsTabBtn = chatView.querySelector('.chat-tab[data-tab="tickets"]');
  const ticketsTab = createTicketsTab({
    api,
    panelEl: ticketsPanelEl,
    tabBtn: ticketsTabBtn,
    badgeEl: ticketsTabBtn.querySelector('.chat-tab-badge'),
    // Provisional until the CLI names the session; only needs to be unique per tab.
    // A fork is a new session: it starts provisional too and copies its parent's links.
    initialKey: (!forkSession && resumeSessionId) || `tab:${terminalId ?? Math.random().toString(36).slice(2, 10)}`,
    parentKey: forkSession ? resumeSessionId : null,
    // A session per ticket, handed out from this one (services/TicketSessions.js).
    ticketSessions: terminalId != null ? require('../../services/TicketSessions').forTab(() => terminalId) : null,
    getProjectId: () => project?.id || null,
    onAvailable: () => {
      ticketsTabBtn.hidden = false;
      tabbarEl.hidden = false;
      updateSideTickets();
    },
    // The last tracker was disconnected in Settings: the tab goes, and a reader on it goes back to the conversation.
    onUnavailable: () => {
      ticketsTabBtn.hidden = true;
      if (activeChatTab === 'tickets') switchChatTab('conversation');
      updateSideTickets();
    },
    showToast: (opts) => require('./Toast').showToast(opts),
    buildRecap: () => ticketsWiring.buildRecap(),
    // The side column's Tickets show the same links and states.
    onChange: () => updateSideTickets(),
  });
  if (!peer) ticketsTab.probe();
  for (const ticket of Array.isArray(initialTickets) ? initialTickets : []) {
    ticketsTab.linkTicket(ticket, 'start');
  }

  // Suggestion cards, the Git tab's branch and PR title, the recap (chat/ticketsWiring.js).
  const ticketsWiring = createTicketsWiring({
    api,
    ticketsTab,
    getGitSummary: () => gitTab.getSummary(),
    getProject: () => project,
    getEditedFiles: () => [...sessionFileTally.keys()],
    showCard: (card) => {
      messagesEl.appendChild(card);
      scrollToBottom();
    },
    isStreaming: () => isStreaming,
  });
  function observeGitForTickets(summary) {
    ticketsWiring.observeGit(summary);
  }
  const artifactsBadgeEl = chatView.querySelector('.chat-tab-badge[data-badge="artifacts"]');
  const inputEl = chatView.querySelector('.chat-input');
  const sendBtn = chatView.querySelector('.chat-send-btn');
  const stopBtn = chatView.querySelector('.chat-stop-btn');
  const bgBtn = chatView.querySelector('.chat-bg-btn');
  const chatBodyEl = chatView.querySelector('.chat-body');
  const tasksSectionEl = chatView.querySelector('.chat-side-tasks');
  const tasksBodyEl = chatView.querySelector('.chat-tasks-body');
  const tasksClearEl = chatView.querySelector('.chat-tasks-clear');
  // Hidden behind another chat tab, another terminal tab or another project.
  const sideOnScreen = () => chatBodyEl.offsetParent !== null;
  // Off in the settings: no brief and nothing read for it. The column stays
  // for the tasks, and only once there are some (`.brief-off` in chat.css).
  const briefEnabled = () => !peer && getSetting('sessionBriefEnabled') !== false;
  const sidePanel = createSidePanel({
    sideEl: chatView.querySelector('.chat-side'),
    railEl: chatView.querySelector('.chat-side-rail'),
    onExpand: () => {
      renderTasks();
      updateSideGit();
      updateSideTickets();
    },
  });
  // The session's branches and tickets, beside the conversation. Neither reads
  // anything of its own: the Git tab's last read, the Tickets tab's links and
  // ticket states. A row opens its tab on that branch or ticket.
  const sideGitSectionEl = chatView.querySelector('.chat-side-git');
  const sideTicketsSectionEl = chatView.querySelector('.chat-side-tickets');
  const sideGit = createSideGit({
    bodyEl: chatView.querySelector('.chat-side-git-body'),
    onOpen: (key) => {
      switchChatTab('git');
      gitTab.reveal(key);
    },
    onOpenTab: () => switchChatTab('git'),
    openExternal: (url) => api.dialog.openExternal(url),
  });
  const sideTickets = createSideTickets({
    bodyEl: chatView.querySelector('.chat-side-tickets-body'),
    onOpen: (ref) => {
      switchChatTab('tickets');
      ticketsTab.reveal(ref);
    },
    onOpenTab: () => switchChatTab('tickets'),
    onLinkNew: () => {
      switchChatTab('tickets');
      ticketsTab.openSearch();
    },
    onAnswer: (ref, yes) => (yes ? ticketsTab.confirm([ref]) : ticketsTab.dismiss([ref])),
  });
  sideReady = true;
  const sessionBrief = createSessionBrief({
    api,
    bodyEl: chatView.querySelector('.chat-brief-body'),
    getSessionId: () => sdkSessionId || (resumeSessionId && !forkSession ? resumeSessionId : null),
    getProjectPath: () => project.path,
    getProjectName: () => project.name || '',
    // Read collapsed too: the strip's dot says when the brief is behind.
    isOnScreen: () => briefEnabled() && sideOnScreen(),
    onChange: ({ behind }) => sidePanel.setBriefBehind(behind),
  });
  sessionBrief.sync();
  // Back on screen (a tab, a chat tab or a project switched back): catch up.
  const sideScreenObserver = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      sessionBrief.onShown();
      updateSideGit();
      updateSideTickets();
    })
    : null;
  sideScreenObserver?.observe(chatBodyEl);
  // Followed live: turned back on, the brief catches up at once.
  const applyBriefSetting = () => {
    const off = !briefEnabled();
    if (chatView.classList.contains('brief-off') === off) return;
    chatView.classList.toggle('brief-off', off);
    if (!off) sessionBrief.onShown();
  };
  applyBriefSetting();
  unsubscribers.push(settingsState.subscribe(applyBriefSetting));

  /** The header and the strip always; the rows only while they are on the page. */
  function updateSideGit() {
    if (!sideReady) return;
    const overview = gitTab.getOverview();
    const { count, attention } = sideGit.stats(overview);
    sidePanel.setGit({ count, attention });
    chatView.classList.toggle('has-git', count > 0);
    sideGitSectionEl.hidden = count === 0;
    if (count && sidePanel.isOpen('git') && sideOnScreen()) sideGit.render(overview);
  }

  function updateSideTickets() {
    if (!sideReady) return;
    const available = ticketsTab.isAvailable();
    const links = ticketsTab.getLinks();
    const { count, suggested } = sideTickets.stats(links);
    sidePanel.setTickets({ available, count, suggested });
    chatView.classList.toggle('has-tickets', available);
    sideTicketsSectionEl.hidden = !available;
    if (!available || !sidePanel.isOpen('tickets') || !sideOnScreen()) return;
    sideTickets.render(links, ticketsTab.getIssue);
    // States not read yet, or older than the tab's 30 s: read now, redrawn through onChange.
    ticketsTab.loadIssues();
  }
  const statusDot = chatView.querySelector('.chat-status-dot');
  const statusTextEl = chatView.querySelector('.chat-status-text');
  const statusElapsedEl = chatView.querySelector('.chat-status-elapsed');
  const modelBtn = chatView.querySelector('.chat-model-btn');
  const modelLabel = chatView.querySelector('.chat-model-label');
  const modelDropdown = chatView.querySelector('.chat-model-dropdown');
  const effortBtn = chatView.querySelector('.chat-effort-btn');
  const effortLabel = chatView.querySelector('.chat-effort-label');
  const effortDropdown = chatView.querySelector('.chat-effort-dropdown');
  const modeBtn = chatView.querySelector('.chat-mode-btn');
  const modeLabel = chatView.querySelector('.chat-mode-label');
  const modeDropdown = chatView.querySelector('.chat-mode-dropdown');
  const modelNotice = chatView.querySelector('.chat-model-notice');
  const modelNoticeText = chatView.querySelector('.chat-model-notice-text');
  // Labelled per render: it names the model it switches to, which only the
  // resolved catalog knows.
  const modelNoticeSwitch = chatView.querySelector('.chat-model-notice-switch');
  const statusTokens = chatView.querySelector('.chat-status-tokens');
  const contextPopover = chatView.querySelector('.chat-context-popover');
  const slashDropdown = chatView.querySelector('.chat-slash-dropdown');
  const attachBtn = chatView.querySelector('.chat-attach-btn');
  const fileInput = chatView.querySelector('.chat-file-input');
  const imagePreview = chatView.querySelector('.chat-image-preview');
  const mentionDropdown = chatView.querySelector('.chat-mention-dropdown');
  const followupSuggestionsEl = chatView.querySelector('.chat-followup-suggestions');
  const exportBtn = chatView.querySelector('.chat-export-btn');
  const remoteBtn = chatView.querySelector('.chat-remote-btn');

  // ── Transcript search (Ctrl+F) ──

  const search = createTranscriptSearch({
    chatView, messagesEl, tabbarEl,
    getInputEl: () => inputEl,
    getPruner: () => transcriptPruner,
    getHistory: () => historyPager,
    onJump: () => { userHasScrolled = true; },
  });
  // A resumed conversation's older pages, for a passage further up than the first
  let historyPager = null;

  // Assigned once the scroll state exists (it needs userHasScrolled); only
  // user-triggered paths run before that, and they all guard with ?.
  let transcriptPruner = null;

  // What the CLI replaced (`supersedes`): the stream's entries learn their
  // message uuid from their frame, and the ones a later frame names go.
  const superseded = createSupersededTracker({ messagesEl, getPruner: () => transcriptPruner });

  // What is sent while Claude works: when it is read, and what can be done
  // about it until then.
  const queuedMessages = createQueuedMessages({
    messagesEl,
    getPruner: () => transcriptPruner,
    t,
    escapeHtml,
    canAct: !peer,
    backgroundWork: () => api.chat.backgroundWork({ sessionId }),
    stopTurn: () => stopTurn(),
    withdraw: async (uuid) => (await api.chat.withdrawMessage({ sessionId, uuid }))?.withdrawn === true,
    onWithdrawn: returnToComposer,
    // The turn before it is over, and the next one opens on this message:
    // working again from now, not from the first word of the reply.
    onRead: () => {
      if (isStreaming || switchingAccount) return;
      turnHadAssistantContent = false;
      turnErrorShown = false;
      setStreaming(true);
      appendThinkingIndicator();
    },
    onTooLate: () => require('./Toast').showToast({ message: t('chat.queuedTooLate'), type: 'info' }),
  });

  /** A message taken back before Claude read it, ahead of what is being typed. */
  function returnToComposer({ text = '', images = [], mentions = [] }) {
    const at = conversationHistory.findLastIndex(m => m.role === 'user' && m.content === text);
    if (at >= 0) conversationHistory.splice(at, 1);
    const draft = getInputText().trim();
    for (const mention of mentions) pendingMentions.push(mention);
    if (mentions.length) renderMentionChips();
    for (const image of images) if (image.base64) attachments.push(image);
    if (images.length) attachments.render();
    setInputText([text, draft].filter(Boolean).join('\n'));
    inputEl.focus();
  }

  /** Text and pictures for the message being written, after what it already holds. */
  function addToComposer({ text, images }) {
    for (const image of images) attachments.push(image);
    if (images.length) attachments.render();
    setInputText([getInputText().trim(), text].filter(Boolean).join('\n\n'));
    inputEl.focus();
  }

  // ── Export conversation ──

  attachExportMenu({ exportBtn, chatView, getHistory: () => conversationHistory });

  // ── Remote Control (claude.ai) for this one conversation ──
  //
  // Mirroring is decided per session, never globally: the settings switch only
  // says the feature may be used at all, and nothing leaves this machine until
  // the user asks for it in the tab they mean. Both entry points — this button
  // and the `/remote-control` input command — go through toggleRemoteControl.
  //
  // Whatever was said before the mirror is enabled is not backfilled: claude.ai
  // joins the conversation from that moment on.

  let remoteMirrored = false;

  function paintRemoteBtn(mirrored, error) {
    remoteMirrored = mirrored;
    if (!remoteBtn) return;
    remoteBtn.classList.toggle('active', mirrored);
    remoteBtn.classList.toggle('error', !!error && !mirrored);
    remoteBtn.title = error
      ? error
      : (mirrored
        ? (t('claudeRemote.mirrorOn') || 'Mirrored to claude.ai — click to stop')
        : (t('claudeRemote.mirrorOff') || 'Mirror this conversation to claude.ai'));
  }

  async function toggleRemoteControl(wantOn) {
    if (!sessionId) {
      appendSystemNotice(t('claudeRemote.noSession') || 'Send a message first, then Remote Control has a session to share.', 'command');
      return;
    }
    if (remoteBtn) remoteBtn.disabled = true;
    try {
      const res = wantOn
        ? await api.remoteControl?.enableSession?.(sessionId)
        : await api.remoteControl?.disableSession?.(sessionId);
      if (res?.success) {
        paintRemoteBtn(wantOn, null);
        appendSystemNotice(wantOn
          ? (t('claudeRemote.noticeOn') || 'This conversation is now on claude.ai, from here on.')
          : (t('claudeRemote.noticeOff') || 'This conversation is no longer shared with claude.ai.'), 'command');
      } else {
        paintRemoteBtn(false, res?.error || null);
        appendSystemNotice(res?.error || (t('claudeRemote.noticeFailed') || 'Could not reach claude.ai.'), 'command');
      }
    } finally {
      if (remoteBtn) remoteBtn.disabled = false;
    }
  }

  async function reconnectMcp(filter) {
    if (!sessionId) {
      appendSystemNotice(t('chat.mcpNoSession'), 'command');
      return;
    }
    appendSystemNotice(t('chat.mcpReconnecting'), 'command');
    const res = await api.chat.reconnectMcp({ sessionId, filter });
    if (!res?.success) {
      appendSystemNotice(res?.error || t('chat.mcpFailed'), 'command');
      return;
    }
    const up = res.results.filter(r => r.ok).map(r => r.name);
    const down = res.results.filter(r => !r.ok).map(r => r.name);
    if (up.length) appendSystemNotice(t('chat.mcpReconnected', { names: up.join(', ') }), 'command');
    if (down.length) appendSystemNotice(t('chat.mcpStillDown', { names: down.join(', ') }), 'command');
    if (!res.results.length) {
      const named = filter && filter.toLowerCase() !== 'all';
      appendSystemNotice(named ? t('chat.mcpNoMatch', { name: filter })
        : res.notConnected.length ? t('chat.mcpNothingLost', { count: res.notConnected.length })
          : t('chat.mcpAllConnected'), 'command');
    }
  }

  if (remoteBtn) {
    remoteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleRemoteControl(!remoteMirrored);
    });
  }

  // The mirror can also end without the user touching it — a dead transport, a
  // switched account, the master switch going off — so the button follows the
  // service rather than only its own last click.
  const unsubRemoteStatus = api.remoteControl?.onSessionStatus?.(({ sessionId: sid, mirrored, lastError }) => {
    if (!sid || sid !== sessionId) return;
    paintRemoteBtn(!!mirrored, lastError || null);
  });
  if (unsubRemoteStatus) unsubscribers.push(unsubRemoteStatus);

  // ── Attach interactive markdown block handlers (sort, collapse, preview, etc.) ──
  // Delegation is per-container and postProcess() does not set it up, so every
  // container that renders markdown needs its own call. The Documents preview
  // is a second such container: without this its Preview/Code toggle, viewport
  // buttons, copy buttons and external links are all inert.
  MarkdownRenderer.attachInteractivity(messagesEl);
  MarkdownRenderer.attachInteractivity(artifactBodyEl);

  // ── Mention state ──

  const pendingMentions = []; // Array of { type, label, icon, data }
  let mentionSelectedIndex = 0;
  let mentionMode = null; // null | 'types' | 'file' | 'projects' | 'tabs' | 'conversations'
  let mentionFileCache = null; // { files: [], timestamp, projectPath }
  const MENTION_FILE_CACHE_TTL = 5 * 60 * 1000;
  let conversationCache = null; // { sessions: [], timestamp, projectPath }
  const CONVERSATION_CACHE_TTL = 30 * 1000;

  // ── File attachments ──
  //
  // Built here rather than above because it reaches back for the mention
  // helpers: an attached file is a chip on the same rail as an @mention.
  const attachments = createAttachmentTray({
    chatView, inputEl, imagePreview,
    getProject: () => project,
    onAttachmentChip: (name, data) => addAttachmentChip(name, data),
    onMentionChip: (type, data) => addMentionChip(type, data),
    countPdfAttachments: () => countPdfAttachments(),
    countTextAttachments: () => countTextAttachments(),
    readsElsewhere: !!peer,
  });

  // ── Remote (SSH) project ──
  //
  // Its CLI runs on the host. The unit draws the host badge and what a remote
  // chat does without, holds the host while the tab is open, and resumes the
  // session once a lost connection comes back. Inert for a local project.
  const remoteChat = createRemoteChat({
    project,
    chatView,
    hosts: {
      getProjectHost: (p) => require('../../state/remoteHosts.state').getProjectHost(p),
      holdHost: (id) => require('../../state/remoteHosts.state').holdHost(id),
      connectHost: (id) => require('../../state/remoteHosts.state').connectHost(id),
      subscribe: (fn) => require('../../state/remoteHosts.state').remoteHostsState.subscribe(fn),
      nudge: () => api.ssh?.networkOnline?.(),
    },
    badge: {
      buildHostBadgeHtml: (p, opts) => require('./RemoteHostBadge').buildHostBadgeHtml(p, opts),
      onHostBadgeClick: (id) => require('./RemoteHostBadge').onHostBadgeClick(id),
      stateLabel: (state) => require('./RemoteHostBadge').stateLabel(state),
    },
    t,
    escapeHtml,
    onResume: (ctx) => resumeAfterConnectionLoss(ctx),
  });

  // ── Contenteditable helpers ──

  function getInputText() {
    let text = '';
    const walk = (nodes) => {
      for (const node of nodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          // Skip zero-width spaces used for cursor positioning
          const t = node.textContent.replace(/\u200B/g, '');
          text += t;
        } else if (node.nodeName === 'BR') {
          text += '\n';
        } else if (node.classList && node.classList.contains('chat-inline-chip')) {
          // Skip chip nodes - they're tracked in pendingMentions
        } else if (node.nodeName === 'DIV') {
          // Contenteditable wraps lines in <div> on Enter
          if (text.length > 0 && !text.endsWith('\n')) text += '\n';
          walk(node.childNodes);
        }
      }
    };
    walk(inputEl.childNodes);
    return text;
  }

  /**
   * Words dictated by voice (services/voice/VoiceDictation). At the caret when
   * the composer has focus, through execCommand so Ctrl+Z takes them back;
   * otherwise appended, since a take started from push-to-talk usually ends
   * while another app has the focus and execCommand needs it.
   */
  function insertDictatedText(text) {
    if (!text) return false;
    if (activeChatTab !== 'conversation') switchChatTab('conversation');
    const sel = window.getSelection();
    const caretInside = document.activeElement === inputEl && sel?.rangeCount && inputEl.contains(sel.anchorNode);
    if (caretInside) {
      const range = sel.getRangeAt(0).cloneRange();
      range.setStart(inputEl, 0);
      document.execCommand('insertText', false, joinPrefix(range.toString()) + text);
    } else {
      inputEl.appendChild(document.createTextNode(joinPrefix(getInputText()) + text));
      // Same path as typing: placeholder, mention sync, height.
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  }

  function setInputText(text) {
    inputEl.innerHTML = '';
    if (text) {
      inputEl.appendChild(document.createTextNode(text));
    }
    updatePlaceholderVisibility();
    placeCaretAtEnd();
    autoResize();
  }

  function autoResize() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 200) + 'px';
  }

  // Set while an agent sends through this tab's composer (tab_send): the
  // document has one selection, and moving it into this composer takes the
  // caret, and in Chromium the focus, out of the field the user is typing in.
  let keepUserSelection = false;

  function placeCaretAtEnd() {
    if (keepUserSelection) return;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(inputEl);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function placeCaretAfterNode(node) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function getTextBeforeCaret() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return '';
    const range = sel.getRangeAt(0);
    if (!inputEl.contains(range.startContainer)) return '';

    let text = '';
    const node = range.startContainer;

    if (node.nodeType === Node.TEXT_NODE) {
      // Collect text from this node up to cursor
      text = node.textContent.substring(0, range.startOffset);
      // Walk backwards through preceding siblings
      let prev = node.previousSibling;
      while (prev) {
        if (prev.nodeType === Node.TEXT_NODE) {
          text = prev.textContent + text;
        } else if (prev.nodeName === 'BR') {
          text = '\n' + text;
        }
        // Skip chip spans
        prev = prev.previousSibling;
      }
    } else if (node === inputEl) {
      for (let i = 0; i < range.startOffset; i++) {
        const child = inputEl.childNodes[i];
        if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
        else if (child.nodeName === 'BR') text += '\n';
      }
    }

    return text;
  }

  function insertChipAtCaret(chipEl) {
    const sel = window.getSelection();
    // The caret only counts inside the composer. A selection left in another
    // panel (text selected in Changes or Git, then a file added from the
    // explorer) used to receive the chip there, outside the composer.
    if (!sel.rangeCount || !inputEl.contains(sel.getRangeAt(0).startContainer)) {
      inputEl.appendChild(chipEl);
      const zwsp = document.createTextNode('\u200B');
      inputEl.appendChild(zwsp);
      placeCaretAfterNode(zwsp);
      autoResize();
      updatePlaceholderVisibility();
      return;
    }

    const range = sel.getRangeAt(0);
    range.collapse(true);

    // Insert chip then a zero-width space for cursor
    const zwsp = document.createTextNode('\u200B');
    range.insertNode(zwsp);
    range.insertNode(chipEl);

    // Place caret after the zero-width space
    const newRange = document.createRange();
    newRange.setStartAfter(zwsp);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);
    autoResize();
    updatePlaceholderVisibility();
  }

  function createInlineChipElement(chip, index) {
    const span = document.createElement('span');
    span.className = 'chat-inline-chip';
    span.contentEditable = 'false';
    span.dataset.mentionIndex = index;
    span.dataset.mentionType = chip.type;

    const chipColorRaw = (chip.type === 'project' && chip.data?.color) ? chip.data.color : '';
    const chipColor = sanitizeColor(chipColorRaw);
    if (chipColor) {
      span.classList.add('has-project-color');
      span.style.setProperty('--chip-color', chipColor);
    }

    // Clean display: @name for all types
    const isProject = chip.type === 'project';
    const displayName = isProject && chip.data?.name ? chip.data.name : (chip.label || `@${chip.type}`);
    // Strip leading @ if present in label - we add our own
    const cleanName = displayName.replace(/^@(project:|context:|file:|tab:|conversation:)?/, '');

    span.innerHTML = `<span class="chat-inline-chip-at">@</span><span class="chat-inline-chip-label">${escapeHtml(cleanName)}</span>`;

    return span;
  }

  function removeMentionInline(index) {
    pendingMentions.splice(index, 1);
    const chip = inputEl.querySelector(`.chat-inline-chip[data-mention-index="${index}"]`);
    if (chip) {
      const next = chip.nextSibling;
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === '\u200B') {
        next.remove();
      }
      chip.remove();
    }
    // Re-index remaining chips
    const chips = inputEl.querySelectorAll('.chat-inline-chip');
    chips.forEach((c, i) => {
      c.dataset.mentionIndex = i;
      const removeBtn = c.querySelector('.chat-inline-chip-remove');
      if (removeBtn) removeBtn.dataset.index = i;
    });
    autoResize();
    updatePlaceholderVisibility();
  }

  function clearInlineChips() {
    inputEl.querySelectorAll('.chat-inline-chip').forEach(chip => {
      const next = chip.nextSibling;
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === '\u200B') next.remove();
      chip.remove();
    });
  }

  function updatePlaceholderVisibility() {
    const hasText = getInputText().trim() !== '';
    const hasChips = inputEl.querySelectorAll('.chat-inline-chip').length > 0;
    inputEl.classList.toggle('has-content', hasText || hasChips);
  }

  function syncMentionsWithDOM() {
    const domChips = inputEl.querySelectorAll('.chat-inline-chip');
    const domIndices = new Set();
    domChips.forEach(c => domIndices.add(parseInt(c.dataset.mentionIndex)));
    // Remove pendingMentions entries whose chip was deleted from DOM
    if (domChips.length < pendingMentions.length) {
      // Rebuild: keep only mentions whose index still exists in DOM
      const kept = [];
      for (let i = 0; i < pendingMentions.length; i++) {
        if (domIndices.has(i)) kept.push(pendingMentions[i]);
      }
      pendingMentions.length = 0;
      kept.forEach(m => pendingMentions.push(m));
      // Re-index remaining chips
      domChips.forEach((c, i) => {
        c.dataset.mentionIndex = i;
      });
    }
  }

  // ── Input adapter for module-level helpers ──

  const inputAdapter = {
    getText: () => getInputText(),
    setText: (t) => setInputText(t),
    setPlaceholder: (p) => { inputEl.dataset.placeholder = p; },
    isEmpty: () => getInputText().trim() === '' && !inputEl.querySelector('.chat-inline-chip'),
    focus: () => inputEl.focus(),
    resize: () => autoResize(),
    onInput: (fn) => inputEl.addEventListener('input', fn),
  };

  // ── Model selector ──

  const MODEL_CHECK_SVG = '<svg class="chat-model-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';

  /**
   * Resolve the stored model against the catalog and paint the footer.
   *
   * Adopts the catalog row's own `value`, which is what upgrades a stored
   * 'claude-opus-5' to the CLI's 'opus[1m]' build — the label already said
   * "Opus (1M context)", so not adopting it left the footer claiming a context
   * window the request didn't ask for.
   *
   * With nothing stored, the CLI's recommendation stands in as the preference:
   * the menu no longer carries a "Default (recommended)" row, so this is what
   * puts a model *name* on the chip instead of a label that could stand for any
   * of them. It is resolved, never persisted — `modelIsExplicit` is what keeps
   * the two apart.
   *
   * Runs twice per session — once on the catalog we happen to hold, once after
   * the CLI answers — so it has to be safe to call on the fallback tier. That
   * is what `modelIsExplicit` guards: without it the derived first pass looked
   * like a preference to the second, and got saved as one.
   */
  function applyResolvedModel() {
    // A derived selection must not outrank the CLI's answer. The first pass
    // often runs on the offline fallback, which carries no recommendation and
    // resolves to a model of its own choosing; letting that feed the second
    // pass would leave the chip on it for the rest of the session, which is
    // exactly what the second pass exists to correct. Only a real choice — a
    // pick, a stored default, a per-project override — takes precedence.
    const chosen = modelIsExplicit ? selectedModel : '';
    const preferred = chosen
      || chosenId(initialModel)
      || chosenId(getSetting('chatModel'))
      || tabCatalog().recommended
      // Nothing better to show yet: keep what the last pass derived rather than
      // blanking the chip.
      || selectedModel
      || '';
    const resolved = resolveModelSelection(allCatalogModels(), preferred, modelIsExplicit);
    if (!resolved) return;
    selectedModel = resolved.value;
    modelLabel.textContent = resolved.label;
    // Only the inherited default is upgraded in place. A per-project override
    // or a fork arrives as `initialModel` and must not leak into the global
    // setting just because the catalog spells its id differently.
    if (resolved.persist && modelSource === 'setting') setSetting('chatModel', selectedModel);
    syncModelTier();
  }

  /**
   * Context window for the gauge.
   *
   * The `[1m]` build carries its own window, so the model decides — the
   * `enable1MContext` setting is a separate beta opt-in and can't be the only
   * input, or picking "Opus (1M context)" would still read "/200K".
   *
   * Once a turn has finished, the CLI's own figure overrides all of that: a
   * model can serve 1M under a plain id (Opus 5.5 does), which no id-based
   * guess sees.
   */
  function currentContextLimit() {
    if (reportedContextWindow.tokens > 0 && reportedContextWindow.model === model) {
      return reportedContextWindow.tokens;
    }
    const active = matchModel(allCatalogModels(), selectedModel);
    const oneM = hasOneMContext(selectedModel)
      || hasOneMContext(active?.value)
      || hasOneMContext(active?.resolvedModel)
      || getSetting('enable1MContext')
      // A window cannot hold more than it is: before the first result says
      // otherwise (a resumed transcript), 677k in hand means a 1M build.
      || inputTokens > 200000;
    return oneM ? 1000000 : 200000;
  }

  async function initModelSelector() {
    applyResolvedModel();
    await loadTabCatalog();
    applyResolvedModel();
    syncEffortVisibility();
  }

  // The menu is rebuilt on every open, the chip is not: a catalog main pushes
  // after the first load (a CLI upgrade surfacing on the first session start)
  // has to repaint it here, or it keeps the label the previous CLI gave.
  //
  // Re-deriving the selection is only allowed while nothing is running on it.
  // A live session was handed a concrete model at start and this handler never
  // talks to the SDK, so moving the chip or the effort here would leave the
  // footer naming something the running turn is not using — and would walk
  // straight past the parking a mid-turn pick goes through. The tab this push
  // exists for is the one that has *not* started yet: it resolved against the
  // fallback tier because the CLI had not answered when it opened, and it is
  // still free to correct itself.
  unsubscribers.push(ModelCatalog.subscribe(() => {
    if (sessionId) {
      // Repaint only. A newer catalog may describe the same model's effort
      // ladder differently, but which level is selected is the conversation's.
      syncEffortVisibility({ adjust: false });
    } else {
      applyResolvedModel();
      syncEffortVisibility();
    }
    // The stream's model, once known, names the chip; relabel it too.
    if (model) updateStatusInfo();
    if (modelDropdown.style.display !== 'none') buildModelDropdown();
  }));

  /**
   * @param {object} m Catalog row (SDK ModelInfo shape).
   * @param {number|null} index Position in the primary tier, or null for the
   *   legacy submenu — only the primary tier carries number shortcuts.
   */
  function renderModelRow(m, index) {
    const isActive = matchModel([m], selectedModel) !== null;
    const shortcut = index !== null && index < 9 ? String(index + 1) : '';
    const badge = isActive
      ? MODEL_CHECK_SVG
      : (shortcut ? `<span class="chat-model-shortcut">${shortcut}</span>` : '');
    return `
      <div class="chat-model-option${isActive ? ' active' : ''}" data-model="${escapeHtml(m.value)}">
        <div class="chat-model-option-info">
          <span class="chat-model-option-label">${escapeHtml(m.displayName)}${modelTier(m) === 'premium' ? `<span class="chat-model-option-badge">${escapeHtml(t('chat.premiumBadge'))}</span>` : ''}</span>
          ${index !== null && m.description ? `<span class="chat-model-option-desc">${escapeHtml(m.description)}</span>` : ''}
        </div>
        ${badge}
      </div>`;
  }

  function buildModelDropdown() {
    const legacy = tabCatalog().legacy || [];

    modelDropdown.innerHTML = `
      <div class="chat-model-group">
        ${tabCatalog().primary.map((m, i) => renderModelRow(m, i)).join('')}
      </div>
      ${legacy.length ? `
      <div class="chat-model-sep"></div>
      <div class="chat-model-more">
        <span class="chat-model-more-label">${escapeHtml(t('chat.moreModels') || 'More models')}</span>
        <span class="chat-model-more-arrow">&#8249;</span>
        <div class="chat-model-submenu">
          ${legacy.map(m => renderModelRow(m, null)).join('')}
        </div>
      </div>` : ''}
      <div class="chat-model-sep"></div>
      ${renderDefaultRow('chat-model-default', modelIsStoredDefault(), t('chat.modelIsDefault'), t('chat.modelSetDefault', { model: currentModelLabel() }))}`;
  }

  function closeModelDropdown() {
    modelDropdown.style.display = 'none';
    document.removeEventListener('keydown', onModelMenuKeydown, true);
  }

  /**
   * Number shortcuts address the primary tier only — the legacy submenu stays
   * out of the numbered flow so the digits keep meaning the same thing as the
   * catalog grows.
   */
  function onModelMenuKeydown(e) {
    if (modelDropdown.style.display === 'none') return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModelDropdown();
      return;
    }
    if (!/^[1-9]$/.test(e.key)) return;
    const target = tabCatalog().primary[Number(e.key) - 1];
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    selectModel(target.value).catch(err => console.warn('[ChatView] selectModel failed:', err));
  }

  function toggleModelDropdown() {
    if (modelBtn.disabled) return;
    if (modelDropdown.style.display !== 'none') {
      closeModelDropdown();
      return;
    }
    closeModeDropdown();
    effortDropdown.style.display = 'none';
    buildModelDropdown();
    modelDropdown.style.display = '';
    document.addEventListener('keydown', onModelMenuKeydown, true);
    // A cold first open renders the fallback tier; repaint in place once the
    // CLI answers so the user never has to close and reopen to see the truth.
    // The account's own models are asked here too: the tab may have moved to
    // another account since the selector was set up.
    loadTabCatalog().then(() => {
      if (modelDropdown.style.display === 'none') return;
      applyResolvedModel();
      syncEffortVisibility();
      buildModelDropdown();
    }).catch(() => {});
  }


  async function selectModel(modelId) {
    const models = allCatalogModels();
    const option = matchModel(models, modelId);
    if (!option) return;
    const previousId = selectedModel;
    const previousOption = matchModel(models, previousId);
    const previousExplicit = modelIsExplicit;
    const previousSource = modelSource;
    selectedModel = option.value;
    modelIsExplicit = true;
    // Scoped to this conversation: nothing is written to the stored default.
    modelSource = 'pick';
    modelLabel.textContent = option.displayName;
    closeModelDropdown();
    // Effort support is per model — switching to Haiku has to retire the
    // control, not leave a stale ladder behind.
    syncEffortVisibility();
    syncModelTier();

    // If session is active, change model mid-session via SDK.
    // `chat-set-model` never rejects — it resolves { success:false, error },
    // so the result has to be read or a failed switch stays invisible.
    if (!sessionId) return;

    // The pickers stay live during a turn, because the composer does: the
    // user can already queue the next message there, so choosing the model
    // and the effort it will run under has to be possible too. What must
    // not happen is the switch landing halfway through the answer being
    // streamed, so the SDK call waits for the turn to finish.
    //
    // Where the session actually is, which a parked pick has already moved the
    // footer away from. Changing your mind twice mid-turn must still describe
    // one switch, from what is running to what was picked last.
    const baseline = pendingModelPush ? pendingModelPush.baseline : {
      id: previousId,
      option: previousOption,
      explicit: previousExplicit,
      source: previousSource,
    };

    const push = async () => {
      let res;
      try {
        res = await api.chat.setModel({ sessionId, model: selectedModel });
      } catch (err) {
        res = { success: false, error: err?.message || String(err) };
      }
      if (res && res.success) {
        if (baseline.option && baseline.option.value !== option.value) {
          appendSystemNotice(t('chat.modelSwitched', { previous: baseline.option.displayName, model: option.displayName }), 'model');
        }
        return;
      }

      // Switch failed: the session is still running the model it was on before
      // this pick — and before any pick parked ahead of it, which never reached
      // the SDK either. Revert the footer to that, not to the one in between.
      if (baseline.option) {
        selectedModel = baseline.id;
        modelIsExplicit = baseline.explicit;
        modelSource = baseline.source;
        modelLabel.textContent = baseline.option.displayName;
        if (lastStartOpts) lastStartOpts.model = baseline.id;
        syncEffortVisibility();
        syncModelTier();
      }
      const Toast = require('./Toast');
      Toast.showToast({
        message: t('chat.modelSwitchFailed', {
          model: option.displayName,
          previous: baseline.option ? baseline.option.displayName : baseline.id,
          error: (res && res.error) || '',
        }),
        type: 'error',
      });
    };

    // An account-switch restart replays lastStartOpts against a *new* session,
    // where "parked until the turn ends" means nothing: the new session should
    // simply start on what the user chose. So this moves at pick time, and the
    // failure path above is what puts it back.
    if (lastStartOpts) lastStartOpts.model = selectedModel;

    if (isStreaming) {
      pendingModelPush = { run: push, baseline };
      syncPendingSelection();
      return;
    }
    await push();

  }

  modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleModelDropdown();
  });

  modelDropdown.addEventListener('click', (e) => {
    // Order matters: submenu rows sit inside .chat-model-more, so the option
    // test has to run first or picking a legacy model would just toggle the
    // submenu shut.
    const opt = e.target.closest('.chat-model-option');
    if (opt) {
      selectModel(opt.dataset.model).catch(err => console.warn('[ChatView] selectModel failed:', err));
      return;
    }
    const def = e.target.closest('.chat-model-default');
    if (def) {
      // Stays open: the row repaints with a check, which is the confirmation.
      e.stopPropagation();
      if (!def.classList.contains('current')) setModelAsDefault();
      return;
    }
    const more = e.target.closest('.chat-model-more');
    if (more) {
      e.stopPropagation();
      more.classList.toggle('open');
    }
  });

  // ── Effort selector ──

  function initEffortSelector() {
    const preferred = initialEffort || getSetting('effortLevel');
    const current = EFFORT_OPTIONS.find(e => e.id === preferred) || EFFORT_OPTIONS.find(e => e.id === 'high');
    effortLabel.textContent = current.label;
    selectedEffort = current.id;
    syncModelTier();
  }

  /**
   * Effort levels the selected model actually accepts.
   *
   * The catalog carries this per model: Haiku 4.5 has no effort control at all,
   * and `max` is not Opus-only — Sonnet 5 offers the full ladder. Falls back to
   * the full list when the catalog hasn't loaded yet, so the picker degrades to
   * "everything" rather than "nothing".
   */
  function availableEfforts() {
    const active = matchModel(allCatalogModels(), selectedModel);
    if (!active || active.supportsEffort === undefined) return EFFORT_OPTIONS;
    if (!active.supportsEffort) return [];
    const levels = active.supportedEffortLevels;
    if (!Array.isArray(levels) || levels.length === 0) return EFFORT_OPTIONS;
    return EFFORT_OPTIONS.filter(e => levels.includes(e.id));
  }

  /**
   * Hide the whole control on a model without effort support — Claude Desktop
   * drops the menu entirely for Haiku rather than showing a dead one.
   *
   * @param {{ adjust?: boolean }} [opts] - `adjust: false` shows or hides the
   *   control without touching which level is selected. Moving the selection is
   *   a change to the conversation, not a repaint, and there is one caller —
   *   the catalog push — that runs while a turn may be in flight.
   */
  function syncEffortVisibility({ adjust = true } = {}) {
    const efforts = availableEfforts();
    const supported = efforts.length > 0;
    effortBtn.parentElement.style.display = supported ? '' : 'none';
    if (!adjust) return;
    if (supported && !efforts.some(e => e.id === selectedEffort)) {
      // The stored level isn't on this model's ladder — fall back to its
      // default rather than sending a level the CLI will reject.
      const fallback = efforts.find(e => e.id === 'high') || efforts[0];
      selectedEffort = fallback.id;
      effortLabel.textContent = fallback.label;
      syncModelTier();
    }
  }

  function buildEffortDropdown() {
    effortDropdown.innerHTML = availableEfforts().map(e => {
      const isActive = e.id === selectedEffort;
      return `
      <div class="chat-effort-option${isActive ? ' active' : ''}" data-effort="${e.id}">
        <div class="chat-effort-option-info">
          <span class="chat-effort-option-label">${e.label}</span>
          <span class="chat-effort-option-desc">${e.desc}</span>
        </div>
        ${isActive ? '<svg class="chat-effort-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
      </div>`;
    }).join('') + `
      <div class="chat-model-sep"></div>
      ${renderDefaultRow('chat-effort-default', effortIsStoredDefault(), t('chat.effortIsDefault'), t('chat.effortSetDefault', { effort: currentEffortLabel() }))}`;
  }

  function toggleEffortDropdown() {
    if (effortBtn.disabled) return;
    const visible = effortDropdown.style.display !== 'none';
    if (visible) {
      effortDropdown.style.display = 'none';
    } else {
      closeModelDropdown();
      closeModeDropdown();
      buildEffortDropdown();
      effortDropdown.style.display = '';
    }
  }

  async function selectEffort(effortId) {
    const option = EFFORT_OPTIONS.find(e => e.id === effortId);
    if (!option) return;
    const previousId = selectedEffort;
    const previousOption = EFFORT_OPTIONS.find(e => e.id === previousId);
    selectedEffort = effortId;
    effortLabel.textContent = option.label;
    effortDropdown.style.display = 'none';
    // Scoped to this conversation, like the model: the stored default only
    // moves through the menu's "use for new conversations" row.
    syncModelTier();

    // If session is active, change effort mid-session via SDK.
    // `chat-set-effort` resolves { success:false, error } instead of rejecting.
    if (!sessionId) return;

    // The pickers stay live during a turn, because the composer does: the
    // user can already queue the next message there, so choosing the model
    // and the effort it will run under has to be possible too. What must
    // not happen is the switch landing halfway through the answer being
    // streamed, so the SDK call waits for the turn to finish.
    //
    // Where the session actually is; see the same capture in selectModel for
    // why a parked pick's baseline is inherited rather than recomputed.
    const baseline = pendingEffortPush ? pendingEffortPush.baseline : {
      id: previousId,
      option: previousOption,
    };

    const push = async () => {
      let res;
      try {
        res = await api.chat.setEffort({ sessionId, effort: effortId });
      } catch (err) {
        res = { success: false, error: err?.message || String(err) };
      }
      if (res && res.success) {
        if (baseline.option && baseline.id !== effortId) {
          appendSystemNotice(t('chat.effortSwitched', { previous: baseline.option.label, effort: option.label }), 'model');
        }
        return;
      }

      // Switch failed: revert the label to the live effort level.
      console.warn('[ChatView] setEffort failed:', res && res.error);
      if (baseline.option) {
        selectedEffort = baseline.id;
        effortLabel.textContent = baseline.option.label;
        if (lastStartOpts) lastStartOpts.effort = baseline.id;
        syncModelTier();
      }
      const Toast = require('./Toast');
      Toast.showToast({
        message: t('chat.effortSwitchFailed', {
          effort: option.label,
          previous: baseline.option ? baseline.option.label : baseline.id,
          error: (res && res.error) || '',
        }),
        type: 'error',
      });
    };

    // Moved at pick time, not on push success: a restart builds a new session,
    // which should start on what the user chose rather than replay what the
    // parked push has not delivered yet.
    if (lastStartOpts) lastStartOpts.effort = effortId;

    if (isStreaming) {
      pendingEffortPush = { run: push, baseline };
      syncPendingSelection();
      return;
    }
    await push();

  }

  effortBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleEffortDropdown();
  });

  effortDropdown.addEventListener('click', (e) => {
    const def = e.target.closest('.chat-effort-default');
    if (def) {
      e.stopPropagation();
      if (!def.classList.contains('current')) setEffortAsDefault();
      return;
    }
    const opt = e.target.closest('.chat-effort-option');
    if (opt) selectEffort(opt.dataset.effort).catch(err => console.warn('[ChatView] selectEffort failed:', err));
  });

  // Close dropdowns on outside click. Routed through the close helpers so each
  // menu's keydown listener is torn down with it — setting display directly
  // would leak a handler that swallows digit keys typed into the composer.
  function _closeDropdowns() {
    closeModelDropdown();
    closeModeDropdown();
    effortDropdown.style.display = 'none';
  }
  document.addEventListener('click', _closeDropdowns);

  // ── Session-scoped defaults ──
  //
  // A pick in any footer menu changes this conversation only. The stored
  // defaults (`chatModel`, `effortLevel`, `executionMode`) are what a new tab
  // starts from, and each menu ends with one explicit row to move them.

  const PIN_SVG = '<svg class="chat-default-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76V6h6v4.76l3 2.24v2H6v-2l3-2.24z"/><path d="M8 6h8"/></svg>';

  function showToast(message, type = 'info') {
    const Toast = require('./Toast');
    Toast.showToast({ message, type });
  }

  function renderDefaultRow(cls, isCurrent, currentText, setText) {
    return `
      <div class="${cls} chat-default-row${isCurrent ? ' current' : ''}" role="button" tabindex="0">
        <span class="chat-default-row-label">${escapeHtml(isCurrent ? currentText : setText)}</span>
        ${isCurrent ? MODEL_CHECK_SVG : PIN_SVG}
      </div>`;
  }

  function currentModelLabel() {
    const row = matchModel(allCatalogModels(), selectedModel);
    return row ? row.displayName : modelLabel.textContent;
  }

  function currentEffortLabel() {
    const opt = EFFORT_OPTIONS.find(e => e.id === selectedEffort);
    return opt ? opt.label : selectedEffort;
  }

  /** The model the CLI recommends, as a catalog row — null when it hasn't said. */
  function recommendedModelRow() {
    return matchModel(allCatalogModels(), tabCatalog().recommended);
  }

  /**
   * Where the premium notice's "switch" lands: the CLI's recommendation, or
   * failing that the first standard-tier row. Never `models[0]` — the menu
   * order leads with the premium family, so the escape from a costly model
   * would have been another one.
   */
  function standardModelRow() {
    return recommendedModelRow()
      || allCatalogModels().find(m => modelTier(m) === 'standard')
      || null;
  }

  /**
   * The model id a request should carry.
   *
   * A real choice always travels. A selection the picker merely derived travels
   * only when it came from the CLI's own recommendation: otherwise — a cold
   * launch, an unreachable CLI — the chip is showing a stand-in, and sending it
   * would start the session on a model nobody picked, off a list the CLI never
   * answered. `null` leaves that decision where it belongs.
   */
  function requestedModel() {
    if (modelIsExplicit) return selectedModel || null;
    const row = recommendedModelRow();
    return row && row.value === selectedModel ? selectedModel : null;
  }

  /**
   * Whether the model in play is already what new conversations start on.
   * Compared as catalog rows, so a stored 'claude-opus-5' and a selected
   * 'opus[1m]' count as the same pick.
   *
   * Nothing stored means nothing is pinned, whatever this tab happens to run:
   * the row then offers to pin it by name. That is the state the old "Default
   * (recommended)" entry hid — it showed as chosen while the setting was empty
   * and the CLI was free to move underneath it.
   */
  function modelIsStoredDefault() {
    const stored = getSetting('chatModel');
    if (!stored || !selectedModel) return false;
    const models = allCatalogModels();
    const storedRow = matchModel(models, stored);
    const liveRow = matchModel(models, selectedModel);
    if (storedRow && liveRow) return storedRow.value === liveRow.value;
    return stored === selectedModel;
  }

  function effortIsStoredDefault() {
    return (getSetting('effortLevel') || 'high') === selectedEffort;
  }

  function setModelAsDefault() {
    // Always a concrete id: pinning is the one place the choice stops moving
    // with the CLI. Clearing it back to "no preference" is the premium notice's
    // "forget" action, and setting a per-project override.
    setSetting('chatModel', selectedModel || null);
    buildModelDropdown();
    showToast(t('chat.defaultModelSaved', { model: currentModelLabel() }), 'success');
  }

  function setEffortAsDefault() {
    setSetting('effortLevel', selectedEffort);
    buildEffortDropdown();
    showToast(t('chat.defaultEffortSaved', { effort: currentEffortLabel() }), 'success');
  }

  // ── Model tier: what tells a costly model apart at a glance ──

  /**
   * Paint everything that tells the model apart at a glance: the family colour
   * on the chip, the premium treatment (chip, composer border, tab tag,
   * tooltip), the warning colour on a `max` effort, and the notice above the
   * composer for a premium model nobody chose in this tab.
   *
   * Driven by the selection, not by the stream: after a mid-session switch the
   * stream keeps naming the old model until the next turn answers, and a chip
   * that lagged the menu would be exactly the confusion this exists to remove.
   */
  function syncModelTier() {
    const row = matchModel(allCatalogModels(), selectedModel);
    const subject = row || selectedModel;
    const family = modelFamily(subject);
    const tier = modelTier(subject);
    const label = row ? row.displayName : (selectedModel || '');
    chatView.dataset.modelFamily = family || 'other';
    chatView.dataset.modelTier = tier;
    chatView.dataset.effortCost = PREMIUM_EFFORT_LEVELS.includes(selectedEffort) ? selectedEffort : '';
    // This owns the model chip's tooltip, including while a pick is parked —
    // syncPendingSelection() calls back here rather than writing it, so the
    // premium hint is restored on flush instead of being blanked for the life
    // of the tab (no turn-end path calls syncModelTier on its own).
    modelBtn.title = pendingModelPush
      ? t('chat.appliesNextTurn')
      : (tier === 'premium' ? t('chat.premiumModelHint', { model: label }) : label);
    if (onModelChange) onModelChange({ family, tier, label });
    syncPremiumNotice(tier, label);
  }

  function syncPremiumNotice(tier, label) {
    const show = tier === 'premium'
      && modelSource === 'setting'
      && !premiumNoticeDismissed
      && !hasSentPrompt;
    modelNotice.hidden = !show;
    if (!show) return;
    // "Switch to Default" named a menu row that no longer exists; the button
    // names the model it lands on instead, and stays hidden while the catalog
    // has nothing to name.
    const target = standardModelRow();
    modelNoticeSwitch.hidden = !target;
    if (target) modelNoticeSwitch.textContent = t('chat.premiumNoticeSwitch', { model: target.displayName });
    // The model name is the one thing to read: escape everything, then bold it.
    const safe = escapeHtml(t('chat.premiumNotice', { model: label, effort: currentEffortLabel() }));
    const safeLabel = escapeHtml(label);
    modelNoticeText.innerHTML = safeLabel && safe.includes(safeLabel)
      ? safe.replace(safeLabel, `<strong>${safeLabel}</strong>`)
      : safe;
  }

  async function switchToRecommendedModel() {
    const row = standardModelRow();
    if (row) await selectModel(row.value);
  }

  modelNotice.querySelector('.chat-model-notice-switch').addEventListener('click', () => {
    switchToRecommendedModel().catch(err => console.warn('[ChatView] switch to recommended failed:', err));
  });
  modelNotice.querySelector('.chat-model-notice-forget').addEventListener('click', () => {
    // Clearing the stored default is the one thing this notice can do for the
    // next tab; the switch takes care of this one.
    setSetting('chatModel', null);
    const row = standardModelRow();
    switchToRecommendedModel().catch(err => console.warn('[ChatView] switch to recommended failed:', err));
    if (row) showToast(t('chat.defaultModelSaved', { model: row.displayName }), 'success');
  });
  modelNotice.querySelector('.chat-model-notice-close').addEventListener('click', () => {
    premiumNoticeDismissed = true;
    syncModelTier();
  });

  // ── Permission mode selector ──
  //
  // Per conversation, as Desktop's picker is: the stored `executionMode` is
  // the default a new tab starts from, never a lock on the running one. Usable
  // mid-turn on purpose — switching to "accept edits" while prompts pile up is
  // the moment it is wanted most.

  function modeInfo(id) {
    const info = permissionModeInfo(id);
    return { id: info.id, label: t(info.labelKey), desc: t(info.descKey), danger: !!info.danger };
  }

  function initModeSelector() {
    modeLabel.textContent = modeInfo(selectedMode).label;
    syncModeState();
  }

  function syncModeState() {
    chatView.dataset.permissionMode = selectedMode;
    modeBtn.title = modeInfo(selectedMode).desc;
  }

  function modeIsStoredDefault() {
    return modeFromSetting(getSetting('executionMode')) === selectedMode;
  }

  function setModeAsDefault() {
    setSetting('executionMode', settingFromMode(selectedMode));
    // Legacy boolean read by the terminal CLI launch path
    // (--dangerously-skip-permissions), kept in sync as the Settings panel does.
    setSetting('skipPermissions', selectedMode === 'bypassPermissions');
    buildModeDropdown();
    showToast(t('chat.defaultModeSaved', { mode: modeInfo(selectedMode).label }), 'success');
  }

  function buildModeDropdown() {
    const rows = PERMISSION_MODES.map((m, i) => {
      const info = modeInfo(m.id);
      const isActive = m.id === selectedMode;
      const shortcut = info.danger ? '' : String(i + 1);
      const badge = isActive
        ? MODEL_CHECK_SVG
        : (shortcut ? `<span class="chat-model-shortcut">${shortcut}</span>` : '');
      return `${info.danger ? '<div class="chat-model-sep"></div>' : ''}
      <div class="chat-mode-option${isActive ? ' active' : ''}${info.danger ? ' danger' : ''}" data-mode="${escapeHtml(m.id)}">
        <div class="chat-model-option-info">
          <span class="chat-model-option-label">${escapeHtml(info.label)}</span>
          <span class="chat-model-option-desc">${escapeHtml(info.desc)}</span>
        </div>
        ${badge}
      </div>`;
    }).join('');
    modeDropdown.innerHTML = `
      <div class="chat-mode-title">${escapeHtml(t('chat.modeTitle'))}</div>
      ${rows}
      <div class="chat-model-sep"></div>
      ${renderDefaultRow('chat-mode-default', modeIsStoredDefault(), t('chat.modeIsDefault'), t('chat.modeSetDefault', { mode: modeInfo(selectedMode).label }))}`;
  }

  function closeModeDropdown() {
    modeDropdown.style.display = 'none';
    document.removeEventListener('keydown', onModeMenuKeydown, true);
  }

  // Digits address the numbered modes only; bypass stays off the keyboard.
  function onModeMenuKeydown(e) {
    if (modeDropdown.style.display === 'none') return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModeDropdown();
      return;
    }
    if (!/^[1-9]$/.test(e.key)) return;
    const target = PERMISSION_MODES.filter(m => !m.danger)[Number(e.key) - 1];
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    selectMode(target.id).catch(err => console.warn('[ChatView] selectMode failed:', err));
  }

  function toggleModeDropdown() {
    if (modeDropdown.style.display !== 'none') {
      closeModeDropdown();
      return;
    }
    closeModelDropdown();
    effortDropdown.style.display = 'none';
    buildModeDropdown();
    modeDropdown.style.display = '';
    document.addEventListener('keydown', onModeMenuKeydown, true);
  }

  async function selectMode(modeId) {
    const next = PERMISSION_MODES.find(m => m.id === modeId);
    if (!next) return;
    const previousId = selectedMode;
    selectedMode = next.id;
    modeLabel.textContent = modeInfo(next.id).label;
    closeModeDropdown();
    syncModeState();

    // Mid-session the SDK switches in place, and ChatService moves the
    // app-side auto-approval with it. `chat-set-permission-mode` resolves
    // { success:false, error } instead of rejecting.
    if (!sessionId) return;
    let res;
    try {
      res = await api.chat.setPermissionMode({ sessionId, mode: selectedMode });
    } catch (err) {
      res = { success: false, error: err?.message || String(err) };
    }
    if (res && res.success) {
      if (lastStartOpts) lastStartOpts.permissionMode = selectedMode;
      if (previousId !== selectedMode) {
        appendSystemNotice(t('chat.modeSwitched', { previous: modeInfo(previousId).label, mode: modeInfo(selectedMode).label }), 'model');
      }
      return;
    }

    // Switch failed: the session still runs the previous mode.
    console.warn('[ChatView] setPermissionMode failed:', res && res.error);
    selectedMode = previousId;
    modeLabel.textContent = modeInfo(previousId).label;
    syncModeState();
    showToast(t('chat.modeSwitchFailed', {
      mode: modeInfo(next.id).label,
      previous: modeInfo(previousId).label,
      error: (res && res.error) || '',
    }), 'error');
  }

  modeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleModeDropdown();
  });

  modeDropdown.addEventListener('click', (e) => {
    const def = e.target.closest('.chat-mode-default');
    if (def) {
      e.stopPropagation();
      if (!def.classList.contains('current')) setModeAsDefault();
      return;
    }
    const opt = e.target.closest('.chat-mode-option');
    if (opt) selectMode(opt.dataset.mode).catch(err => console.warn('[ChatView] selectMode failed:', err));
  });

  initModelSelector().catch(err => console.warn('[ChatView] initModelSelector failed:', err));
  initEffortSelector();
  initModeSelector();

  // ── Context suggestions (placeholder rotation before first message) ──
  // @git and @todos, read on the host for a remote project (and not at all
  // while it is away); the two project hints below follow the same rule.
  const projectMentions = createProjectMentions({
    api,
    getProjectHost: (p) => require('../../state/remoteHosts.state').getProjectHost(p),
  });

  const contextSuggestions = createContextSuggestions(api, project, inputAdapter, () => t('chat.placeholder'), () => projectMentions.mayRead(project));
  // Defer initial scan to let the component finish mounting
  contextSuggestions.setInitTimer(setTimeout(() => { if (project?.path) contextSuggestions.refresh(); }, 500));

  // ── Follow-up suggestion chips (shown after Claude responds) ──
  const followupChips = createFollowupChips(api, followupSuggestionsEl, inputAdapter, project, () => projectMentions.mayRead(project));
  // On hold until a date: until when, and Resume once it has come.
  const waitBanner = createWaitBanner({ hostEl: chatView.querySelector('.chat-wait-banner'), getTerminalId: () => terminalId });
  // A turn a usage limit or the network cut off, picked up again on its own.
  let limitOffer = null;
  const autoResume = createAutoResume({
    // Another computer's conversation is that computer's to resume, and a
    // remote host has its own way back (chat/remoteSession.js).
    enabled: () => !peer && !remoteChat.isRemote && terminalId != null
      && getSetting('chatAutoResume') !== false && lastStartOpts?.persistSession !== false,
    getConversationId: () => sdkSessionId || pendingResumeId || null,
    getContext: () => ({
      projectId: project?.id || null,
      cwd: lastStartOpts?.cwd || project?.path || null,
      title: getTerminal(terminalId)?.name || null,
    }),
    waits: api.sessionWait,
    getWait: () => (terminalId != null && getTerminal(terminalId)?.wait) || null,
    probe: async () => (await api.chat.apiReachable())?.reachable === true,
    resume: (prompt) => require('../../services/SessionWaits').sendWhenReady(terminalId, prompt),
    isIdle: () => !isStreaming && !sendLock && !switchingAccount && !pendingSwitch,
    beforeResume: () => limitOffer?.abort(),
    showPending: (kind, cancel) => {
      const el = buildSystemNotice(t(kind === 'network' ? 'chat.resumeWhenOnline' : 'chat.resumeWhenServed'), 'info');
      const btn = document.createElement('button');
      btn.className = 'chat-notice-action';
      btn.textContent = t('common.cancel');
      btn.addEventListener('click', cancel);
      el.appendChild(btn);
      messagesEl.appendChild(el);
      scrollToBottom();
      return el;
    },
  });
  // On a topic's pilot: what its sessions reported (services/PilotReports.js).
  const pilotReports = createPilotReports({
    hostEl: chatView.querySelector('.chat-pilot-reports'),
    getTerminalId: () => terminalId,
    revealPrompt: revealPendingCard,
  });

  /**
   * The open prompt (a question, a plan, a permission) of this conversation,
   * scrolled into view and flashed: what the held reports' "Answer it" leads
   * to. The pruner may hold it out of the DOM when it is far enough up.
   * @returns {boolean} whether it was found
   */
  function revealPendingCard(requestId) {
    const id = CSS.escape(requestId);
    const selector = `.chat-perm-card[data-request-id="${id}"], .chat-plan-card[data-request-id="${id}"], .chat-question-card[data-request-id="${id}"]`;
    let card = messagesEl.querySelector(selector);
    if (!card && (transcriptPruner?.prunedCount || transcriptPruner?.prunedBelowCount)) {
      transcriptPruner.mountAll();
      card = messagesEl.querySelector(selector);
    }
    if (!card) return false;
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.classList.remove('chat-reveal-flash');
    void card.offsetWidth;
    card.classList.add('chat-reveal-flash');
    card.addEventListener('animationend', () => card.classList.remove('chat-reveal-flash'), { once: true });
    return true;
  }

  // ── Turn elapsed time (the footer's wall clock) ──
  const elapsedTimer = createElapsedTimer(statusElapsedEl);
  const voiceButton = createVoiceButton({ buttonEl: chatView.querySelector('.chat-voice-btn'), terminalId });
  chatView.querySelector('.chat-capture-btn').addEventListener('click', () => {
    require('../../services/ScreenCapture').captureToChat({ targetId: terminalId, hideApp: true });
  });

  attachBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      attachments.addFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  // Paste: images from clipboard + strip HTML for text
  inputEl.addEventListener('paste', (e) => {
    const imageItems = Array.from(e.clipboardData.items).filter(i => i.type.startsWith('image/'));
    if (imageItems.length > 0) {
      e.preventDefault();
      const files = imageItems.map(i => i.getAsFile()).filter(Boolean);
      if (files.length) attachments.addFiles(files);
      return;
    }
    // Strip HTML formatting, insert as plain text
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain');
    if (text) document.execCommand('insertText', false, text);
  });

  // ── Input handling ──

  inputEl.addEventListener('input', () => {
    // Normalize empty state (browsers insert <br> when clearing contenteditable)
    if (inputEl.innerHTML === '<br>' || (inputEl.textContent.trim() === '' && !inputEl.querySelector('.chat-inline-chip'))) {
      inputEl.innerHTML = '';
    }
    // Sync pendingMentions with DOM - if user deleted a chip via selection+delete, remove from array
    syncMentionsWithDOM();
    updatePlaceholderVisibility();
    autoResize();
    const text = getInputText();
    if (text !== '') contextSuggestions.stop();
    // Slash commands take precedence (/ at start of line)
    if (text.startsWith('/')) {
      hideMentionDropdown();
      updateSlashDropdown();
    } else {
      hideSlashDropdown();
      updateMentionDropdown();
    }
  });

  // Track Shift key state independently to avoid e.shiftKey race condition on fast Shift+Enter
  let shiftHeld = false;
  const _onShiftBlur = () => { shiftHeld = false; };
  wrapperEl.addEventListener('keyup', (e) => { if (e.key === 'Shift') shiftHeld = false; }, true);
  window.addEventListener('blur', _onShiftBlur);
  // The Shift of a chord that moved focus out (a split shortcut, Ctrl+Shift+T)
  // is released elsewhere: without this, Enter would stay a newline here.
  wrapperEl.addEventListener('focusout', (e) => { if (!wrapperEl.contains(e.relatedTarget)) shiftHeld = false; });

  // Ctrl+Arrow to switch terminals/projects (capture phase to intercept before textarea)
  wrapperEl.addEventListener('keydown', (e) => {
    if (e.key === 'Shift') shiftHeld = true;
    if (e.ctrlKey && !e.shiftKey && !e.altKey) {
      if (e.key === 'ArrowLeft' && onSwitchTerminal) { e.preventDefault(); e.stopPropagation(); onSwitchTerminal('left'); return; }
      if (e.key === 'ArrowRight' && onSwitchTerminal) { e.preventDefault(); e.stopPropagation(); onSwitchTerminal('right'); return; }
      if (e.key === 'ArrowUp' && onSwitchProject) { e.preventDefault(); e.stopPropagation(); onSwitchProject('up'); return; }
      if (e.key === 'ArrowDown' && onSwitchProject) { e.preventDefault(); e.stopPropagation(); onSwitchProject('down'); return; }
    }
  }, true);

  inputEl.addEventListener('keydown', (e) => {
    // Mention dropdown navigation
    if (mentionDropdown.style.display !== 'none') {
      const items = mentionDropdown.querySelectorAll('.chat-mention-item');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        mentionSelectedIndex = Math.min(mentionSelectedIndex + 1, items.length - 1);
        highlightMentionItem(items);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        mentionSelectedIndex = Math.max(mentionSelectedIndex - 1, 0);
        highlightMentionItem(items);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionSelectedIndex >= 0 && items[mentionSelectedIndex]) {
        e.preventDefault();
        const item = items[mentionSelectedIndex];
        // Every picker mode carries its own onSelect, and the click path
        // (mousedown, below) has always gone straight through it. Keyboard
        // selection does the same, so Enter and Tab land exactly where a click
        // would. The fallback covers the type list itself, whose items have no
        // picker mode of their own.
        const cfg = Object.values(PICKER_CONFIGS).find(c => c.mode === mentionMode);
        if (cfg) cfg.onSelect(item);
        else selectMentionType(item.dataset.type);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideMentionDropdown();
        return;
      }
    }

    // Slash dropdown navigation
    if (slashDropdown.style.display !== 'none') {
      const items = slashDropdown.querySelectorAll('.chat-slash-item');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashSelectedIndex = Math.min(slashSelectedIndex + 1, items.length - 1);
        highlightSlashItem(items);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashSelectedIndex = Math.max(slashSelectedIndex - 1, 0);
        highlightSlashItem(items);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && slashSelectedIndex >= 0 && items[slashSelectedIndex]) {
        e.preventDefault();
        selectSlashCommand(items[slashSelectedIndex].dataset.command);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashDropdown();
        return;
      }
    }

    // Context suggestion — Tab to accept
    if (e.key === 'Tab' && mentionDropdown.style.display === 'none' && slashDropdown.style.display === 'none') {
      if (contextSuggestions.handleTab(e)) return;
      // Tab to focus follow-up suggestion chips (if visible and input empty or has text)
      if (followupSuggestionsEl.style.display !== 'none') {
        const firstChip = followupSuggestionsEl.querySelector('.chat-followup-chip');
        if (firstChip) {
          e.preventDefault();
          firstChip.focus();
          return;
        }
      }
    }

    // Backspace: delete inline chip if cursor is right after one
    if (e.key === 'Backspace') {
      const sel = window.getSelection();
      if (sel.rangeCount) {
        const range = sel.getRangeAt(0);
        if (range.collapsed) {
          const node = range.startContainer;
          const offset = range.startOffset;
          // Cursor at start of text node, previous sibling is a chip
          if (node.nodeType === Node.TEXT_NODE && offset === 0) {
            const prev = node.previousSibling;
            if (prev && prev.classList && prev.classList.contains('chat-inline-chip')) {
              e.preventDefault();
              removeMentionInline(parseInt(prev.dataset.mentionIndex));
              return;
            }
          }
          // Cursor is in inputEl (between children)
          if (node === inputEl && offset > 0) {
            let prev = inputEl.childNodes[offset - 1];
            // Skip zero-width space
            if (prev && prev.nodeType === Node.TEXT_NODE && prev.textContent === '\u200B') {
              prev.remove();
              prev = inputEl.childNodes[offset - 2];
            }
            if (prev && prev.classList && prev.classList.contains('chat-inline-chip')) {
              e.preventDefault();
              removeMentionInline(parseInt(prev.dataset.mentionIndex));
              return;
            }
          }
        }
      }
    }

    // Shift+Enter: insert line break
    if (e.key === 'Enter' && (shiftHeld || e.shiftKey || e.getModifierState('Shift'))) {
      e.preventDefault();
      document.execCommand('insertLineBreak');
      autoResize();
      return;
    }

    if (e.key === 'Enter' && !shiftHeld && !e.shiftKey && !e.getModifierState('Shift')) {
      e.preventDefault();
      handleSend();
    }
  });

  // ── Slash command autocomplete ──

  function updateSlashDropdown() {
    const text = getInputText();
    // Show only when text starts with / and cursor is still in the command part
    if (!text.startsWith('/') || text.includes(' ') || text.includes('\n')) {
      hideSlashDropdown();
      return;
    }
    const query = text.slice(1).toLowerCase();
    // Add user-invocable skills as slash commands
    const skills = (skillsAgentsState.get().skills || []).filter(s => s.userInvocable !== false);
    const skillCommands = skills.map(s => '/' + s.name.replace(/\s+/g, '-').toLowerCase());
    // Commands that work in Agent SDK environment
    const builtinDefaults = [
      // SDK built-in commands
      '/compact', '/clear', '/help', '/plan',
      // Bundled skills (sent as prompts to Claude)
      '/batch', '/simplify', '/debug', '/loop', '/claude-api',
      '/security-review', '/btw', '/review',
      // Claude Terminal own commands
      '/parallel-task', '/reload-plugins', '/remote-control', '/mcp',
    ];
    // Commands this app handles itself, in handleSend, without ever reaching
    // the CLI. The session's `slash_commands` cannot know about them, so they
    // have to be merged in explicitly — otherwise they are listed before a
    // session starts and vanish the moment one does, while still working.
    const localCommands = ['/parallel-task', '/reload-plugins', '/remote-control', '/mcp'];
    // Normalize to '/name' lowercase so SDK-provided commands (sometimes without leading '/')
    // match our '/name' skill/builtin entries and don't show up twice.
    const normKey = (c) => ('/' + String(c).replace(/^\//, '')).toLowerCase();
    const dedupe = (list) => {
      const seen = new Set();
      const out = [];
      for (const c of list) {
        const k = normKey(c);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(c);
      }
      return out;
    };
    const allDefaults = dedupe([...builtinDefaults, ...skillCommands]);
    // When session provides slash_commands, merge with skills; otherwise use full defaults
    const available = slashCommands.length > 0
      ? dedupe([...slashCommands, ...localCommands, ...skillCommands])
      : allDefaults;
    const filtered = available.filter(cmd => {
      const name = cmd.replace(/^\//, '').toLowerCase();
      return name.includes(query);
    });

    if (filtered.length === 0) {
      hideSlashDropdown();
      return;
    }

    const html = filtered.map((cmd, i) => {
      const name = cmd.startsWith('/') ? cmd : '/' + cmd;
      const desc = getSlashCommandDescription(name);
      return `<div class="chat-slash-item${i === slashSelectedIndex ? ' active' : ''}" data-command="${escapeHtml(name)}">
        <span class="chat-slash-name">${escapeHtml(name)}</span>
        <span class="chat-slash-desc">${escapeHtml(desc)}</span>
      </div>`;
    }).join('');
    slashDropdown.innerHTML = html;

    slashDropdown.style.display = '';
    // Clamp selected index
    if (slashSelectedIndex >= filtered.length) slashSelectedIndex = filtered.length - 1;

    // Click handler for items
    slashDropdown.querySelectorAll('.chat-slash-item').forEach(item => {
      item.addEventListener('mousedown', (e) => {
        e.preventDefault(); // prevent input blur
        selectSlashCommand(item.dataset.command);
      });
      item.addEventListener('mouseenter', () => {
        slashSelectedIndex = [...slashDropdown.querySelectorAll('.chat-slash-item')].indexOf(item);
        highlightSlashItem(slashDropdown.querySelectorAll('.chat-slash-item'));
      });
    });
  }

  function getSlashCommandDescription(cmd) {
    const descriptions = {
      // SDK built-in commands
      '/compact': t('chat.slashCompact'),
      '/clear': t('chat.slashClear'),
      '/help': t('chat.slashHelp'),
      '/plan': t('chat.slashPlan'),
      // Bundled skills (prompts sent to Claude)
      '/batch': t('chat.slashBatch'),
      '/simplify': t('chat.slashSimplify'),
      '/debug': t('chat.slashDebug'),
      '/loop': t('chat.slashLoop'),
      '/claude-api': t('chat.slashClaudeApi'),
      '/security-review': t('chat.slashSecurityReview'),
      '/btw': t('chat.slashBtw'),
      '/review': t('chat.slashReview'),
      // Claude Terminal commands
      '/parallel-task': t('chat.slashParallelTask'),
      '/reload-plugins': t('chat.slashReloadPlugins'),
      '/remote-control': t('chat.slashRemoteControl'),
      '/mcp': t('chat.slashMcp'),
    };
    if (descriptions[cmd]) return descriptions[cmd];
    // Check skills for description
    const cmdName = cmd.replace(/^\//, '').toLowerCase();
    const skills = skillsAgentsState.get().skills || [];
    const skill = skills.find(s => s.name.replace(/\s+/g, '-').toLowerCase() === cmdName);
    if (skill && skill.description) return skill.description;
    return '';
  }

  function highlightSlashItem(items) {
    items.forEach((item, i) => {
      item.classList.toggle('active', i === slashSelectedIndex);
    });
    // Scroll into view
    if (items[slashSelectedIndex]) {
      items[slashSelectedIndex].scrollIntoView({ block: 'nearest' });
    }
  }

  function selectSlashCommand(command) {
    setInputText(command);
    inputEl.focus();
    hideSlashDropdown();
  }

  function hideSlashDropdown() {
    slashDropdown.style.display = 'none';
    slashDropdown.innerHTML = '';
    slashSelectedIndex = 0;
  }

  inputEl.addEventListener('blur', () => {
    // Small delay to allow click on dropdown items
    setTimeout(() => { hideSlashDropdown(); hideMentionDropdown(); }, 150);
  });

  // ── Mention autocomplete ──

  const MENTION_TYPES = [
    { type: 'file', label: '@file', desc: t('chat.mentionFile'), icon: '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg>' },
    { type: 'git', label: '@git', desc: t('chat.mentionGit'), icon: '<svg viewBox="0 0 24 24"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 012 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>' },
    { type: 'terminal', label: '@terminal', desc: t('chat.mentionTerminal'), icon: '<svg viewBox="0 0 24 24"><polyline points="4,17 10,11 4,5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>' },
    { type: 'errors', label: '@errors', desc: t('chat.mentionErrors'), icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>' },
    { type: 'selection', label: '@selection', desc: t('chat.mentionSelection'), icon: '<svg viewBox="0 0 24 24"><path d="M5 3l14 9-14 9V3z"/></svg>' },
    { type: 'todos', label: '@todos', desc: t('chat.mentionTodos'), icon: '<svg viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22,4 12,14.01 9,11.01"/></svg>' },
    { type: 'project', label: '@project', desc: t('chat.mentionProject'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>' },
    { type: 'tab', label: '@tab', desc: t('chat.mentionTab'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 8h8l2-4h8"/><polyline points="7,13 10,16 7,19"/></svg>' },
    { type: 'conversation', label: '@conversation', desc: t('chat.mentionConversation'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>' },
    { type: 'context', label: '@context', desc: t('chat.mentionContext'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>' },
    { type: 'prompt', label: '@prompt', desc: t('chat.mentionPrompt'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>' },
    { type: 'ParallelTask', label: '@ParallelTask', desc: t('chat.mentionParallelTask'), icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>' },
  ];

  // ── Mention picker infrastructure ──

  /**
   * A remote project's files for the @file picker: one `git ls-files` (or
   * `find`) on its host, filtered like the local walk.
   */
  async function scanRemoteProjectFiles(projectUri) {
    const ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', 'vendor', '.cache', 'coverage', '.nuxt']);
    let listing;
    try {
      listing = await projectFs.listFiles(projectUri);
    } catch {
      return [];
    }
    const files = [];
    for (const rel of listing.files) {
      if (files.length >= 500) break;
      const segments = rel.split('/');
      if (segments.length > 7) continue;
      if (segments.some(seg => (seg.startsWith('.') && seg !== '.env') || ignoreDirs.has(seg))) continue;
      let fullPath;
      try { fullPath = projectFs.remotePathApi.join(projectUri, rel); } catch { continue; }
      files.push({ path: rel, fullPath, mtime: 0 });
    }
    return files;
  }

  async function scanProjectFiles(projectPath) {
    if (projectFs.isRemote(projectPath)) return scanRemoteProjectFiles(projectPath);
    const { fileExists, fsp } = require('../../utils/fs-async');
    const { path } = window.electron_nodeModules;
    const files = [];
    const ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', 'vendor', '.cache', 'coverage', '.nuxt']);

    async function scan(dir, depth) {
      if (depth > 6 || files.length >= 500) return;
      try {
        const entries = await fsp.readdir(dir);
        for (const entry of entries) {
          if (files.length >= 500) break;
          if (entry.startsWith('.') && entry !== '.env') continue;
          if (ignoreDirs.has(entry)) continue;
          const fullPath = path.join(dir, entry);
          try {
            const stat = await fsp.stat(fullPath);
            if (stat.isDirectory()) {
              await scan(fullPath, depth + 1);
            } else if (stat.isFile()) {
              files.push({ path: path.relative(projectPath, fullPath).replace(/\\/g, '/'), fullPath, mtime: stat.mtimeMs });
            }
          } catch (e) { /* skip inaccessible */ }
        }
      } catch (e) { /* skip inaccessible */ }
    }

    await scan(projectPath, 0);
    files.sort((a, b) => b.mtime - a.mtime);
    return files;
  }

  async function getFileCache() {
    const projectPath = project?.path;
    if (!projectPath) return [];
    if (mentionFileCache && mentionFileCache.projectPath === projectPath && Date.now() - mentionFileCache.timestamp < MENTION_FILE_CACHE_TTL) {
      return mentionFileCache.files;
    }
    const files = await scanProjectFiles(projectPath);
    mentionFileCache = { files, timestamp: Date.now(), projectPath };
    return files;
  }

  // Picker configs — each defines how a picker mode loads, filters, renders and selects items
  const PICKER_CONFIGS = {
    file: {
      mode: 'file',
      keyword: '@file',
      maxItems: 40,
      emptyText: () => t('chat.mentionNoFiles'),
      getData: () => getFileCache(),
      filter: (items, q) => items.filter(f => f.path.toLowerCase().includes(q)),
      renderItem: (item) => `
        <span class="chat-mention-item-icon"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/></svg></span>
        <span class="chat-mention-item-path">${escapeHtml(item.path)}</span>`,
      itemAttrs: (item) => `data-path="${escapeHtml(item.path)}" data-fullpath="${escapeHtml(item.fullPath)}"`,
      onSelect: (el) => {
        if (el.dataset.path) {
          removeAtTrigger();
          // Check if user typed a line range after the file path (e.g. @file src/app.ts:100-200)
          const beforeCursor = getTextBeforeCaret();
          const rangeMatch = beforeCursor.match(/:(\d+)(?:-(\d+))?\s*$/);
          const lineRange = rangeMatch ? { start: parseInt(rangeMatch[1]), end: rangeMatch[2] ? parseInt(rangeMatch[2]) : null } : null;
          addMentionChip('file', { path: el.dataset.path, fullPath: el.dataset.fullpath, lineRange });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
    projects: {
      mode: 'projects',
      keyword: '@project',
      maxItems: 40,
      emptyText: () => t('chat.mentionNoProjects'),
      getData: () => {
        const { projectsState } = require('../../state/projects.state');
        return projectsState.get().projects || [];
      },
      filter: (items, q) => items.filter(p => (p.name || '').toLowerCase().includes(q) || (p.path || '').toLowerCase().includes(q)),
      renderItem: (p) => {
        const pIcon = p.icon || null;
        const pColorRaw = p.color || null;
        const pColor = sanitizeColor(pColorRaw) || null;
        const iconHtml = pIcon
          ? `<span class="chat-mention-item-emoji"${pColor ? ` style="color:${pColor}"` : ''}>${escapeHtml(pIcon)}</span>`
          : `<span class="chat-mention-item-icon"${pColor ? ` style="color:${pColor}"` : ''}><svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/></svg></span>`;
        return `${iconHtml}
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(p.name || p.path || 'Unknown')}</span>
          <span class="chat-mention-item-desc">${escapeHtml(p.path || '')}</span>
        </div>`;
      },
      itemAttrs: (p) => `data-projectid="${escapeHtml(p.id)}" data-projectname="${escapeHtml(p.name || '')}" data-projectpath="${escapeHtml(p.path || '')}" data-projecticon="${escapeHtml(p.icon || '')}" data-projectcolor="${escapeHtml(p.color || '')}"`,
      onSelect: (el) => {
        if (el.dataset.projectid) {
          removeAtTrigger();
          addMentionChip('project', { id: el.dataset.projectid, name: el.dataset.projectname, path: el.dataset.projectpath, icon: el.dataset.projecticon || '', color: el.dataset.projectcolor || '' });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
    context: {
      mode: 'context',
      keyword: '@context',
      maxItems: 20,
      emptyText: () => t('chat.mentionNoContextPacks'),
      getData: () => {
        const ContextPromptService = require('../../services/ContextPromptService');
        return ContextPromptService.getContextPacks(project?.id);
      },
      filter: (items, q) => items.filter(p => (p.name || '').toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q)),
      renderItem: (pack) => `
        <span class="chat-mention-item-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg></span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(pack.name)}</span>
          <span class="chat-mention-item-desc">${escapeHtml(pack.description || '')}${pack.scope === 'project' ? ' <span class="chat-mention-badge">project</span>' : ''}</span>
        </div>
        <button class="chat-mention-preview-btn" data-previewid="${escapeHtml(pack.id)}" title="${escapeHtml(t('chat.previewContextPack') || 'Preview')}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>`,
      itemAttrs: (pack) => `data-packid="${escapeHtml(pack.id)}" data-packname="${escapeHtml(pack.name)}"`,
      onSelect: (el) => {
        // Ignore clicks on preview button
        if (el.dataset.previewid) return;
        if (el.dataset.packid) {
          removeAtTrigger();
          addMentionChip('context', { id: el.dataset.packid, name: el.dataset.packname });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
    prompt: {
      mode: 'prompt',
      keyword: '@prompt',
      maxItems: 20,
      emptyText: () => t('chat.mentionNoPrompts'),
      getData: () => {
        const ContextPromptService = require('../../services/ContextPromptService');
        return ContextPromptService.getPromptTemplates(project?.id);
      },
      filter: (items, q) => items.filter(p => (p.name || '').toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q)),
      renderItem: (tmpl) => `
        <span class="chat-mention-item-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14,2 14,8 20,8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(tmpl.name)}</span>
          <span class="chat-mention-item-desc">${escapeHtml(tmpl.description || '')}${tmpl.scope === 'project' ? ' <span class="chat-mention-badge">project</span>' : ''}</span>
        </div>`,
      itemAttrs: (tmpl) => `data-promptid="${escapeHtml(tmpl.id)}" data-promptname="${escapeHtml(tmpl.name)}"`,
      onSelect: async (el) => {
        if (el.dataset.promptid) {
          const ContextPromptService = require('../../services/ContextPromptService');
          removeAtTrigger();
          hideMentionDropdown();
          const resolvedText = await ContextPromptService.resolvePromptTemplate(el.dataset.promptid, project);
          // Insert resolved text at cursor position
          document.execCommand('insertText', false, resolvedText);
          autoResize();
          inputEl.focus();
        }
      },
    },
    tabs: {
      mode: 'tabs',
      keyword: '@tab',
      maxItems: 20,
      emptyText: () => t('chat.mentionNoTabs'),
      getData: () => {
        const { getTerminals, getActiveTerminal } = require('../../state');
        const terminals = getTerminals();
        const activeId = getActiveTerminal();
        const items = [];
        terminals.forEach((term, id) => {
          if (id === activeId) return;
          const projName = term.project?.name || term.project?.path || '';
          items.push({ id, name: term.name || `Terminal ${id}`, projectName: projName, status: term.status || 'ready', mode: term.mode || 'terminal', isBasic: !!term.isBasic });
        });
        return items;
      },
      filter: (items, q) => items.filter(t => (t.name || '').toLowerCase().includes(q) || (t.projectName || '').toLowerCase().includes(q)),
      renderItem: (tab) => {
        const statusDot = tab.status === 'working' ? '🟢' : tab.status === 'loading' ? '🟡' : '⚪';
        const modeLabel = tab.mode === 'chat' ? 'Chat' : tab.isBasic ? 'Terminal' : 'Claude';
        return `
        <span class="chat-mention-item-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 8h8l2-4h8"/><polyline points="7,13 10,16 7,19"/></svg></span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${statusDot} ${escapeHtml(tab.name)}</span>
          <span class="chat-mention-item-desc">${escapeHtml(tab.projectName)} · ${modeLabel}</span>
        </div>`;
      },
      itemAttrs: (tab) => `data-terminalid="${tab.id}" data-terminalname="${escapeHtml(tab.name)}"`,
      onSelect: (el) => {
        if (el.dataset.terminalid) {
          removeAtTrigger();
          addMentionChip('tab', { terminalId: parseInt(el.dataset.terminalid) || el.dataset.terminalid, name: el.dataset.terminalname });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
    conversations: {
      mode: 'conversations',
      keyword: '@conversation',
      maxItems: 20,
      emptyText: () => conversationCache?._loading ? (t('chat.mentionConversationsLoading') || 'Loading...') : t('chat.mentionNoConversations'),
      getData: () => {
        if (conversationCache && conversationCache.projectPath === project?.path && !conversationCache._loading) {
          return conversationCache.sessions || [];
        }
        return [];
      },
      filter: (items, q) => items.filter(s => (s.firstPrompt || '').toLowerCase().includes(q) || (s.summary || '').toLowerCase().includes(q)),
      renderItem: (session) => {
        const date = session.modified ? new Date(session.modified) : null;
        const dateStr = date ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
        const prompt = session.firstPrompt || session.summary || session.sessionId?.slice(0, 8) || '?';
        const truncated = prompt.length > 80 ? prompt.slice(0, 80) + '…' : prompt;
        return `
        <span class="chat-mention-item-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg></span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(truncated)}</span>
          <span class="chat-mention-item-desc">${escapeHtml(dateStr)}${session.messageCount ? ` · ${session.messageCount} msgs` : ''}${session.gitBranch ? ` · ${escapeHtml(session.gitBranch)}` : ''}</span>
        </div>`;
      },
      itemAttrs: (session) => `data-sessionid="${escapeHtml(session.sessionId)}" data-sessionname="${escapeHtml((session.firstPrompt || session.summary || '').slice(0, 60))}"`,
      onSelect: (el) => {
        if (el.dataset.sessionid) {
          removeAtTrigger();
          addMentionChip('conversation', { sessionId: el.dataset.sessionid, firstPrompt: el.dataset.sessionname, projectPath: project?.path });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
    workspace: {
      mode: 'workspace',
      keyword: '@workspace',
      maxItems: 20,
      emptyText: () => t('workspace.noWorkspaces') || 'No workspaces',
      getData: () => {
        const wsState = require('../../state/workspace.state');
        return wsState.workspaceState.get().workspaces || [];
      },
      filter: (items, q) => items.filter(w => (w.name || '').toLowerCase().includes(q) || (w.description || '').toLowerCase().includes(q)),
      renderItem: (w) => {
        const projCount = w.projectIds?.length || 0;
        return `
        <span class="chat-mention-item-emoji"${w.color ? ` style="color:${w.color}"` : ''}>${w.icon || '📦'}</span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(w.name)}</span>
          <span class="chat-mention-item-desc">${projCount} project(s)</span>
        </div>`;
      },
      itemAttrs: (w) => `data-workspaceid="${escapeHtml(w.id)}" data-workspacename="${escapeHtml(w.name)}"`,
      onSelect: (el) => {
        if (el.dataset.workspaceid) {
          removeAtTrigger();
          addMentionChip('workspace', { id: el.dataset.workspaceid, name: el.dataset.workspacename });
          hideMentionDropdown();
          inputEl.focus();
        }
      },
    },
  };

  // Map mention type names to their picker config key
  const PICKER_TYPE_MAP = { file: 'file', project: 'projects', context: 'context', prompt: 'prompt', tab: 'tabs', conversation: 'conversations', workspace: 'workspace' };

  // ── Pluggable sources via MentionSourceRegistry ──
  // Sources registered elsewhere (kanban, workflow, parallel, session, skill, workspaceDoc, ...)
  // are injected into MENTION_TYPES and PICKER_CONFIGS so the rest of the dropdown
  // logic treats them exactly like the built-in ones.
  (() => {
    try {
      const registry = require('../../services/MentionSourceRegistry');
      const _sourceItemCache = new Map(); // source.id -> last getData() array, keyed for onSelect lookup

      for (const source of registry.forSurface('mention')) {
        // Skip if already hardcoded (prevents double-injection for pre-existing mentions)
        if (MENTION_TYPES.some(m => m.type === source.id)) continue;

        MENTION_TYPES.push({
          type: source.id,
          label: source.keyword,
          desc: source.label(),
          icon: source.icon,
        });

        PICKER_CONFIGS[source.id] = {
          mode: source.id,
          keyword: source.keyword,
          maxItems: 40,
          // A source may say why it is empty (no tracker connected for @tickets).
          emptyText: () => source.emptyText?.() || t('chat.mentionNoResults') || 'No results',
          getData: async () => {
            const data = await Promise.resolve(source.getData({ project, query: '' })).catch(() => []);
            _sourceItemCache.set(source.id, data);
            return data;
          },
          filter: (items, q) => {
            const decorated = items.map(i => ({ ...i, render: () => source.render(i) }));
            return registry.defaultFilter(decorated, q);
          },
          renderItem: (item) => {
            const v = source.render(item);
            const iconHtml = v.emoji
              ? `<span class="chat-mention-item-emoji"${v.color ? ` style="color:${v.color}"` : ''}>${escapeHtml(v.emoji)}</span>`
              : `<span class="chat-mention-item-icon"${v.color ? ` style="color:${v.color}"` : ''}>${v.icon || source.icon}</span>`;
            const badge = v.badge ? ` <span class="chat-mention-badge">${escapeHtml(v.badge)}</span>` : '';
            return `${iconHtml}
              <div class="chat-mention-item-info">
                <span class="chat-mention-item-name">${escapeHtml(v.label)}${badge}</span>
                <span class="chat-mention-item-desc">${escapeHtml(v.sublabel || '')}</span>
              </div>`;
          },
          itemAttrs: (item) => `data-sourceid="${escapeHtml(source.id)}" data-itemid="${escapeHtml(String(item.id))}"`,
          onSelect: (el) => {
            const cache = _sourceItemCache.get(source.id) || [];
            const item = cache.find(i => String(i.id) === el.dataset.itemid);
            if (!item) return;
            removeAtTrigger();
            source.onSelect(item, 'mention', {
              addMentionChip,
              closeDropdown: hideMentionDropdown,
              insertText: (text) => document.execCommand('insertText', false, text),
            });
            inputEl.focus();
          },
        };

        // Mention type -> picker config key (self-mapping for source-based entries)
        PICKER_TYPE_MAP[source.id] = source.id;
      }
    } catch (err) {
      console.warn('[ChatView] MentionSourceRegistry injection failed:', err);
    }
  })();

  /**
   * Generic picker dropdown renderer — used by all picker modes
   */
  async function renderPickerDropdown(cfg, query) {
    const items = await cfg.getData();
    const q = query.trim().toLowerCase();
    const filtered = q ? cfg.filter(items, q) : items;
    const shown = filtered.slice(0, cfg.maxItems);

    if (shown.length === 0) {
      mentionDropdown.innerHTML = `<div class="chat-mention-item chat-mention-empty"><span class="chat-mention-item-desc">${escapeHtml(cfg.emptyText())}</span></div>`;
      mentionDropdown.style.display = '';
      return;
    }

    mentionMode = cfg.mode;
    if (mentionSelectedIndex >= shown.length) mentionSelectedIndex = shown.length - 1;

    mentionDropdown.innerHTML = shown.map((item, i) =>
      `<div class="chat-mention-item${i === mentionSelectedIndex ? ' active' : ''}" ${cfg.itemAttrs(item)}>${cfg.renderItem(item)}</div>`
    ).join('');

    mentionDropdown.style.display = '';

    mentionDropdown.querySelectorAll('.chat-mention-item').forEach((el, idx) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        cfg.onSelect(el);
      });
      el.addEventListener('mouseenter', () => {
        mentionSelectedIndex = idx;
        highlightMentionItem(mentionDropdown.querySelectorAll('.chat-mention-item'));
      });
    });
    // Context pack preview buttons
    mentionDropdown.querySelectorAll('.chat-mention-preview-btn').forEach(btn => {
      btn.addEventListener('mousedown', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const packId = btn.dataset.previewid;
        if (!packId) return;
        try {
          const ContextPromptService = require('../../services/ContextPromptService');
          const { content, stats } = await ContextPromptService.previewContextPack(packId, project?.path);
          const { showModal } = require('./Modal');
          showModal({
            title: `${t('chat.previewContextPack') || 'Context Pack Preview'} (${stats.files} files, ${stats.lines} lines, ${Math.round(stats.chars / 1024)}KB)`,
            content: `<pre style="max-height:400px;overflow:auto;font-size:12px;white-space:pre-wrap;word-break:break-all;background:var(--bg-primary);padding:12px;border-radius:var(--radius-sm)">${escapeHtml(content)}</pre>`,
            size: 'large'
          });
        } catch (err) {
          console.error('[ChatView] Preview failed:', err);
        }
      });
    });
  }

  // ── Mention dropdown logic ──

  function updateMentionDropdown() {
    // What @ offers is on this computer; the conversation is not.
    if (peer) return;
    const beforeCursor = getTextBeforeCaret();
    const text = getInputText();

    // Check if we're in a picker mode
    for (const cfg of Object.values(PICKER_CONFIGS)) {
      if (mentionMode === cfg.mode) {
        const re = new RegExp(cfg.keyword.replace('$', '\\$') + '\\s+(.*)$', 'i');
        const match = beforeCursor.match(re);
        if (match) {
          renderPickerDropdown(cfg, match[1]);
        } else if (!beforeCursor.match(new RegExp(cfg.keyword.replace('$', '\\$'), 'i'))) {
          hideMentionDropdown();
        }
        return;
      }
    }

    // Detect @ trigger to show type menu
    const atMatch = beforeCursor.match(/@(\w*)$/);
    if (!atMatch) {
      hideMentionDropdown();
      return;
    }

    const query = atMatch[1].toLowerCase();
    // The app's own errors and the editor selection are local, whatever the
    // project; a remote chat cannot use them (the `localMentions` row).
    const REMOTE_EXCLUDED_MENTIONS = ['errors', 'selection'];
    const localMentionsOk = !remoteChat.isRemote
      && require('../../../shared/remote-capabilities').can(project, 'localMentions').ok;
    const availableMentions = !localMentionsOk ? MENTION_TYPES.filter(m => !REMOTE_EXCLUDED_MENTIONS.includes(m.type)) : MENTION_TYPES;
    // On the keyword as typed too: `@doc` is the workspaceDoc source, and the
    // query is lowercased while `ParallelTask` is not.
    const filtered = availableMentions.filter(m => m.type.toLowerCase().includes(query) || String(m.label || '').toLowerCase().startsWith('@' + query));
    if (filtered.length === 0) {
      hideMentionDropdown();
      return;
    }

    mentionMode = 'types';
    if (mentionSelectedIndex >= filtered.length) mentionSelectedIndex = filtered.length - 1;

    mentionDropdown.innerHTML = filtered.map((item, i) => `
      <div class="chat-mention-item${i === mentionSelectedIndex ? ' active' : ''}" data-type="${item.type}">
        <span class="chat-mention-item-icon">${item.icon}</span>
        <div class="chat-mention-item-info">
          <span class="chat-mention-item-name">${escapeHtml(item.label)}</span>
          <span class="chat-mention-item-desc">${escapeHtml(item.desc)}</span>
        </div>
      </div>
    `).join('');

    mentionDropdown.style.display = '';

    mentionDropdown.querySelectorAll('.chat-mention-item').forEach((el, idx) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectMentionType(el.dataset.type);
      });
      el.addEventListener('mouseenter', () => {
        mentionSelectedIndex = idx;
        highlightMentionItem(mentionDropdown.querySelectorAll('.chat-mention-item'));
      });
    });
  }

  function highlightMentionItem(items) {
    items.forEach((item, i) => item.classList.toggle('active', i === mentionSelectedIndex));
    if (items[mentionSelectedIndex]) items[mentionSelectedIndex].scrollIntoView({ block: 'nearest' });
  }

  function hideMentionDropdown() {
    mentionDropdown.style.display = 'none';
    mentionDropdown.innerHTML = '';
    mentionSelectedIndex = 0;
    mentionMode = null;
  }

  function removeAtTrigger() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const node = range.startContainer;
    if (node.nodeType !== Node.TEXT_NODE) return;

    const offset = range.startOffset;
    const text = node.textContent;
    const before = text.substring(0, offset);
    const after = text.substring(offset);
    const cleaned = before.replace(/@\w*(?:\s+\S*)?$/, '');
    node.textContent = cleaned + after;

    const newRange = document.createRange();
    newRange.setStart(node, cleaned.length);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);
  }

  function selectMentionType(type) {
    // @ParallelTask — navigate to Parallel Task Manager tab
    if (type === 'ParallelTask') {
      removeAtTrigger();
      hideMentionDropdown();
      inputEl.focus();
      const parallelTab = document.querySelector('.nav-tab[data-tab="tasks"]');
      if (parallelTab) parallelTab.click();
      return;
    }

    // If this type has a picker, switch to picker mode
    const pickerKey = PICKER_TYPE_MAP[type];
    if (pickerKey) {
      const cfg = PICKER_CONFIGS[pickerKey];
      removeAtTrigger();
      document.execCommand('insertText', false, cfg.keyword + ' ');
      mentionMode = cfg.mode;
      renderPickerDropdown(cfg, '');
      inputEl.focus();
      // Async data loading for conversation picker
      if (type === 'conversation' && project?.path) {
        const projectPath = project.path;
        const isFresh = conversationCache && conversationCache.projectPath === projectPath && !conversationCache._loading && Date.now() - conversationCache.timestamp < CONVERSATION_CACHE_TTL;
        if (!isFresh) {
          conversationCache = { sessions: [], timestamp: 0, projectPath, _loading: true };
          renderPickerDropdown(cfg, '');
          api.claude.sessions(projectPath).then(sessions => {
            conversationCache = { sessions: sessions || [], timestamp: Date.now(), projectPath, _loading: false };
            if (mentionMode === 'conversations') renderPickerDropdown(cfg, '');
          }).catch(() => {
            conversationCache = { sessions: [], timestamp: Date.now(), projectPath, _loading: false };
            if (mentionMode === 'conversations') renderPickerDropdown(cfg, '');
          });
        }
      }
      return;
    }

    // Direct mention types — add chip immediately
    removeAtTrigger();
    addMentionChip(type);
    hideMentionDropdown();
    inputEl.focus();
  }

  // ── Mention chips ──

  function getMentionIcon(type) {
    const found = MENTION_TYPES.find(m => m.type === type);
    return found ? found.icon : '';
  }

  function addMentionChip(type, data = null) {
    let label;
    if (type === 'file') {
      label = `@${data.path}`;
      if (data.lineRange) {
        label += `:${data.lineRange.start}${data.lineRange.end ? '-' + data.lineRange.end : ''}`;
      }
    }
    else if (type === 'project' && data?.name) label = `@project:${data.name}`;
    else if (type === 'context' && data?.name) label = `@context:${data.name}`;
    else if (type === 'tab' && data?.name) label = `@tab:${data.name}`;
    else if (type === 'conversation' && data?.firstPrompt) label = `@conversation:${data.firstPrompt.slice(0, 40)}${data.firstPrompt.length > 40 ? '…' : ''}`;
    else if (typeof data?.chipLabel === 'string') label = data.chipLabel;
    else label = `@${type}`;
    let icon = getMentionIcon(type);
    // Use project emoji if available
    if (type === 'project' && data?.icon) {
      icon = data.icon;
    }
    const index = pendingMentions.length;
    pendingMentions.push({ type, label, icon, data });
    // Insert inline chip at cursor position
    const chipEl = createInlineChipElement(pendingMentions[index], index);
    insertChipAtCaret(chipEl);
  }

  /**
   * An attached file, shown as a chip in the composer.
   *
   * Attachments are mentions with a different provenance: the user picked a
   * file instead of typing `@`. Reusing the channel means the chip, its
   * removal, the send-time snapshot and the tag in the transcript all work
   * already — only the resolution step below needs to know the difference.
   */
  function addAttachmentChip(name, data) {
    const index = pendingMentions.length;
    pendingMentions.push({
      type: 'attachment',
      label: name,
      icon: ATTACHMENT_ICON,
      data,
    });
    insertChipAtCaret(createInlineChipElement(pendingMentions[index], index));
  }

  function countPdfAttachments() {
    return pendingMentions.filter(m => m.type === 'attachment' && m.data?.kind === 'pdf').length;
  }

  function countTextAttachments() {
    return pendingMentions.filter(m => m.type === 'attachment' && m.data?.kind === 'text').length;
  }

  function renderMentionChips() {
    // Legacy: clear all inline chips (used during send)
    clearInlineChips();
    updatePlaceholderVisibility();
  }

  // ── Resolve mentions to text content ──

  async function resolveMentions(mentions) {
    const { fs } = window.electron_nodeModules;
    const resolved = [];

    for (const mention of mentions) {
      let content = '';

      switch (mention.type) {
        // An attached file. PDFs are skipped here: they leave as a base64
        // `document` block, collected straight from pendingMentions at send
        // time, and inlining their bytes as text would be gibberish.
        case 'attachment': {
          const { kind, name, path: filePath, content, size } = mention.data || {};
          // Already read, on the computer it was attached on (sendFromPeer)
          if (kind === 'resolved') { resolved.push({ label: name, content }); continue; }
          if (kind === 'pdf') continue;
          if (kind === 'path') {
            resolved.push({
              label: name,
              content: `Attached file: ${filePath}\n\n`
                + `(${formatBytes(size)} — too large to inline. `
                + `Read it from that path if you need its contents.)`,
            });
            continue;
          }
          resolved.push({
            label: name,
            content: `Attached file: ${filePath || name}\n\n${content ?? ''}`,
          });
          continue;
        }

        case 'file': {
          try {
            // A remote project's file is read on its host, over ssh.fs.
            const raw = projectFs.isRemote(mention.data.fullPath)
              ? await projectFs.remoteFsPromises.readFile(mention.data.fullPath, 'utf8')
              : await fs.promises.readFile(mention.data.fullPath, 'utf8');
            const lines = raw.split('\n');
            const range = mention.data.lineRange;
            if (range) {
              const start = Math.max(1, range.start);
              const end = range.end ? Math.min(lines.length, range.end) : Math.min(lines.length, start + 499);
              const slice = lines.slice(start - 1, end);
              content = `File: ${mention.data.path} (lines ${start}-${end} of ${lines.length})\n\n${slice.map((l, i) => `${start + i}: ${l}`).join('\n')}`;
            } else if (lines.length > 500) {
              content = `File: ${mention.data.path} (showing first 500 of ${lines.length} lines)\n\n${lines.slice(0, 500).join('\n')}`;
            } else {
              content = `File: ${mention.data.path}\n\n${raw}`;
            }
          } catch (e) {
            content = `[Error reading file: ${mention.data.path}]`;
          }
          break;
        }

        // A remote project's changes and TODOs are read on its host, and fail
        // closed while it is not connected (chat/projectMentions).
        case 'git': {
          content = await projectMentions.resolveGit(project);
          break;
        }

        case 'terminal': {
          const lines = extractTerminalLines(200);
          content = lines.length > 0 ? `Terminal Output (last ${lines.length} lines):\n\n${lines.join('\n')}` : '[No active terminal or empty output]';
          break;
        }

        case 'errors': {
          const allLines = extractTerminalLines(500);
          const errorPattern = /error|exception|failed|ERR!|panic|FATAL|Traceback|at\s+\S+\s+\(/i;
          const errorLines = allLines.filter(l => errorPattern.test(l));
          content = errorLines.length > 0 ? `Error Lines (${errorLines.length} found):\n\n${errorLines.slice(0, 100).join('\n')}` : '[No errors detected in terminal output]';
          break;
        }

        case 'selection': {
          const sel = window.getSelection()?.toString();
          if (sel && sel.trim()) {
            const truncated = sel.length > 10000 ? sel.slice(0, 10000) + '\n\n(Truncated to 10,000 characters)' : sel;
            content = `Selected Text:\n\n${truncated}`;
          } else {
            content = '[No text currently selected]';
          }
          break;
        }

        case 'todos': {
          content = await projectMentions.resolveTodos(project);
          break;
        }

        case 'context': {
          try {
            const ContextPromptService = require('../../services/ContextPromptService');
            content = await ContextPromptService.resolveContextPack(mention.data.id, project?.path);
          } catch (e) {
            content = `[Error resolving context pack: ${mention.data.name}]`;
          }
          break;
        }

        case 'project': {
          // Use selected project data if available, otherwise fall back to current project
          const targetName = mention.data?.name || project.name || 'Unknown';
          const targetPath = mention.data?.path || project.path;
          // A remote project is read on its host and named by its path there.
          const remoteTarget = projectFs.isRemote(targetPath);
          const shownPath = remoteTarget ? require('../../../shared/remote-path').toPosix(targetPath) : targetPath;
          try {
            const parts = [`Project: ${targetName}`, `Path: ${shownPath}`];
            // Git info
            const [branch, status, stats] = await Promise.all([
              api.git.currentBranch({ projectPath: targetPath }).catch(() => null),
              api.git.statusDetailed({ projectPath: targetPath }).catch(() => null),
              api.project.stats(targetPath).catch(() => null),
            ]);
            if (branch) parts.push(`Git Branch: ${branch}`);
            if (status?.success && status.files?.length > 0) {
              parts.push(`Git Status: ${status.files.length} changed files`);
              const summary = status.files.slice(0, 15).map(f => `  ${f.status} ${f.path}`).join('\n');
              parts.push(summary);
            } else {
              parts.push('Git Status: clean');
            }
            if (stats) {
              parts.push(`Stats: ${stats.files} files, ${stats.lines.toLocaleString()} lines of code`);
              if (stats.byExtension) {
                const top = Object.entries(stats.byExtension)
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 8)
                  .map(([ext, lines]) => `  ${ext}: ${lines.toLocaleString()} lines`);
                parts.push('Top Languages:\n' + top.join('\n'));
              }
            }
            const fs = remoteTarget ? { promises: projectFs.remoteFsPromises } : window.electron_nodeModules.fs;
            const pathModule = remoteTarget ? projectFs.remotePathApi : window.electron_nodeModules.path;

            // Try to read CLAUDE.md from the target project
            const claudeMdPath = pathModule.join(targetPath, 'CLAUDE.md');
            try {
              const claudeMd = await fs.promises.readFile(claudeMdPath, 'utf8');
              if (claudeMd.trim()) {
                const truncated = claudeMd.length > 3000 ? claudeMd.slice(0, 3000) + '\n\n(Truncated)' : claudeMd;
                parts.push(`\nCLAUDE.md:\n${truncated}`);
              }
            } catch (_) { /* no CLAUDE.md */ }

            // Try to read README.md
            const readmePath = pathModule.join(targetPath, 'README.md');
            try {
              const readme = await fs.promises.readFile(readmePath, 'utf8');
              if (readme.trim()) {
                const truncated = readme.length > 3000 ? readme.slice(0, 3000) + '\n\n(Truncated)' : readme;
                parts.push(`\nREADME.md:\n${truncated}`);
              }
            } catch (_) { /* no README.md */ }

            // Build file tree (depth 3, ignoring common non-essential dirs)
            const IGNORED_DIRS = new Set([
              'node_modules', '.git', 'dist', 'build', '.next', '__pycache__',
              'vendor', '.cache', 'coverage', '.nuxt', '.output', '.turbo',
              'target', '.svelte-kit', '.parcel-cache', 'out', '.vscode',
            ]);
            async function buildTree(dir, prefix, depth) {
              if (depth <= 0) return '';
              let entries;
              try {
                entries = await fs.promises.readdir(dir, { withFileTypes: true });
              } catch (_) { return ''; }
              // Sort: directories first, then files, alphabetical
              const dirs = [];
              const files = [];
              for (const e of entries) {
                if (e.name.startsWith('.') && depth === 3) continue; // skip dotfiles at root level only for cleanliness
                if (e.isDirectory()) {
                  if (!IGNORED_DIRS.has(e.name)) dirs.push(e);
                } else {
                  files.push(e);
                }
              }
              dirs.sort((a, b) => a.name.localeCompare(b.name));
              files.sort((a, b) => a.name.localeCompare(b.name));
              const all = [...dirs, ...files];
              if (all.length === 0) return '';
              const lines = [];
              for (let i = 0; i < all.length; i++) {
                const entry = all[i];
                const isLast = i === all.length - 1;
                const connector = isLast ? '└── ' : '├── ';
                const childPrefix = isLast ? '    ' : '│   ';
                if (entry.isDirectory()) {
                  lines.push(`${prefix}${connector}${entry.name}/`);
                  const subtree = await buildTree(pathModule.join(dir, entry.name), prefix + childPrefix, depth - 1);
                  if (subtree) lines.push(subtree);
                } else {
                  lines.push(`${prefix}${connector}${entry.name}`);
                }
              }
              return lines.join('\n');
            }
            try {
              const tree = await buildTree(targetPath, '', 3);
              if (tree) {
                parts.push(`\nFile Tree:\n${tree}`);
              }
            } catch (_) { /* tree build error */ }

            content = parts.join('\n');
          } catch (e) {
            content = `Project: ${targetName}\nPath: ${targetPath}\n[Error fetching details: ${e.message}]`;
          }
          break;
        }

        case 'tab': {
          const tabName = mention.data?.name || 'Unknown';
          const termId = mention.data?.terminalId;
          if (termId == null) {
            content = `[Tab "${tabName}" not found]`;
            break;
          }
          const lines = extractTerminalLines(300, termId);
          content = lines.length > 0
            ? `Tab "${tabName}" Output (last ${lines.length} lines):\n\n${lines.join('\n')}`
            : `[Tab "${tabName}" has no output]`;
          break;
        }

        case 'conversation': {
          const sessionId = mention.data?.sessionId;
          const sessionName = mention.data?.firstPrompt || 'Unknown';
          const sessionProjectPath = mention.data?.projectPath || project?.path;
          if (!sessionId || !sessionProjectPath) {
            content = `[Conversation not found]`;
            break;
          }
          try {
            const replay = await api.claude.sessionReplay({ projectPath: sessionProjectPath, sessionId, max_steps: 100 });
            if (!replay?.steps?.length) {
              content = `[Conversation "${sessionName}" is empty]`;
              break;
            }
            const parts = [`Conversation: "${sessionName}"`];
            if (replay.summary) {
              parts.push(`Steps: ${replay.summary.totalSteps || 0}, Est. tokens: ${(replay.summary.totalEstimatedTokens || 0).toLocaleString()}`);
              if (replay.summary.toolBreakdown) {
                const tools = Object.entries(replay.summary.toolBreakdown).map(([k, v]) => `${k}(${v})`).join(', ');
                parts.push(`Tools used: ${tools}`);
              }
            }
            parts.push('');
            for (const step of replay.steps) {
              if (step.type === 'prompt') {
                const txt = step.text?.length > 500 ? step.text.slice(0, 500) + '…' : step.text;
                parts.push(`[User] ${txt}`);
              } else if (step.type === 'response') {
                const txt = step.text?.length > 1000 ? step.text.slice(0, 1000) + '…' : step.text;
                parts.push(`[Claude] ${txt}`);
              } else if (step.type === 'tool') {
                parts.push(`[Tool: ${step.toolName}]${step.filePath ? ` ${step.filePath}` : ''}`);
              }
            }
            content = parts.join('\n');
            if (content.length > 30000) content = content.slice(0, 30000) + '\n\n[Truncated at 30,000 chars]';
          } catch (e) {
            content = `[Error loading conversation "${sessionName}": ${e.message}]`;
          }
          break;
        }

        case 'workspace': {
          try {
            const { path: wsPath } = window.electron_nodeModules;
            const wsState = require('../../state/workspace.state');
            const ws = wsState.getWorkspace(mention.data.id);
            if (!ws) { content = `[Workspace "${mention.data.name}" not found]`; break; }

            const parts = [`# Workspace: ${ws.name}`];
            if (ws.description) parts.push(ws.description);
            parts.push('');

            // List projects
            const { projectsState: pState } = require('../../state/projects.state');
            const allProjects = pState.get().projects;
            const wsProjects = (ws.projectIds || []).map(id => allProjects.find(p => p.id === id)).filter(Boolean);
            parts.push(`## Projects (${wsProjects.length})`);
            for (const p of wsProjects) {
              parts.push(`- ${p.name || wsPath.basename(p.path)} (${p.path})`);
            }
            parts.push('');

            // Load and include docs
            const { workspacesDir } = require('../../utils/paths');
            const docsIndexPath = wsPath.join(workspacesDir, ws.id, 'docs-index.json');
            try {
              const indexRaw = await fs.promises.readFile(docsIndexPath, 'utf8');
              const docsIndex = JSON.parse(indexRaw);
              if (docsIndex.docs?.length > 0) {
                parts.push(`## Knowledge Base (${docsIndex.docs.length} documents)`);
                for (const doc of docsIndex.docs) {
                  const docPath = wsPath.join(workspacesDir, ws.id, 'docs', doc.filename);
                  try {
                    const docContent = await fs.promises.readFile(docPath, 'utf8');
                    const truncated = docContent.length > 5000 ? docContent.slice(0, 5000) + '\n\n[Truncated]' : docContent;
                    parts.push(`### ${doc.title}\n${truncated}\n`);
                  } catch { parts.push(`### ${doc.title}\n[Error reading document]\n`); }
                }
              }
            } catch { /* no docs index */ }

            // Include links
            const linksPath = wsPath.join(workspacesDir, ws.id, 'links.json');
            try {
              const linksRaw = await fs.promises.readFile(linksPath, 'utf8');
              const linksData = JSON.parse(linksRaw);
              if (linksData.links?.length > 0) {
                parts.push(`## Concept Links`);
                for (const link of linksData.links) {
                  parts.push(`- ${link.sourceId} --[${link.label}]--> ${link.targetId}${link.description ? ': ' + link.description : ''}`);
                }
              }
            } catch { /* no links */ }

            content = parts.join('\n');
            if (content.length > 50000) content = content.slice(0, 50000) + '\n\n[Content truncated at 50,000 characters]';
          } catch (e) {
            content = `[Error resolving workspace: ${e.message}]`;
          }
          break;
        }
        default: {
          // A MentionSourceRegistry source may compute its chip's content.
          try {
            const source = require('../../services/MentionSourceRegistry').get(mention.type);
            if (source?.resolve) {
              content = await source.resolve(mention.data, {
                project,
                linkTicket: (ticket, how) => ticketsTab.linkTicket(ticket, how),
              });
            }
          } catch (e) {
            content = `[Error resolving ${mention.label}: ${e.message}]`;
          }
        }
      }

      resolved.push({ label: mention.label, content });
    }

    return resolved;
  }

  function extractTerminalLinesFrom(termData, maxLines) {
    try {
      if (!termData?.terminal?.buffer?.active) return [];
      const buf = termData.terminal.buffer.active;
      const totalLines = buf.baseY + buf.cursorY;
      const startLine = Math.max(0, totalLines - maxLines);
      const lines = [];
      for (let i = startLine; i <= totalLines; i++) {
        const row = buf.getLine(i);
        if (row) {
          const text = row.translateToString(true).trim();
          if (text) lines.push(text);
        }
      }
      return lines;
    } catch (e) {
      return [];
    }
  }

  function extractTerminalLines(maxLines, targetTerminalId) {
    try {
      const { getActiveTerminal, getTerminal, getTerminalsForProject } = require('../../state');
      const { getProjectIndex } = require('../../state');

      let termData = null;
      if (targetTerminalId != null) {
        termData = getTerminal(targetTerminalId);
      } else {
        const activeId = getActiveTerminal();
        if (activeId != null) {
          const t = getTerminal(activeId);
          if (t?.projectIndex === getProjectIndex(project?.id)) termData = t;
        }
        if (!termData) {
          const projectTerminals = getTerminalsForProject(getProjectIndex(project?.id));
          if (projectTerminals.length > 0) termData = getTerminal(projectTerminals[0].id);
        }
      }

      return extractTerminalLinesFrom(termData, maxLines);
    } catch (e) {
      return [];
    }
  }

  sendBtn.addEventListener('click', handleSend);
  function stopTurn() {
    if (!sessionId) return;
    isAborting = true;
    api.chat.interrupt({ sessionId });
  }
  stopBtn.addEventListener('click', stopTurn);

  // Unlike stop, this does not end the turn: each blocking tool returns a
  // "running in the background" result, the conversation carries on, and the
  // work reappears in the background tasks panel.
  bgBtn.addEventListener('click', async () => {
    if (!sessionId) return;
    bgBtn.disabled = true;
    let res;
    try {
      res = await api.chat.backgroundWork({ sessionId });
    } catch (err) {
      res = { success: false, error: err?.message || String(err) };
    }
    if (res?.success) return;
    // Re-enable so a failure isn't a dead end — backgrounding can be disabled
    // for the session entirely, in which case nothing was ever going to move.
    bgBtn.disabled = false;
    const Toast = require('./Toast');
    Toast.showToast({
      message: t('chat.backgroundWorkFailed', { error: (res && res.error) || '' }),
      type: 'error',
    });
  });


  // ── Delegated click handlers ──

  const toolImages = createToolImageViewer({
    root: messagesEl,
    holders: '.sa-tool-result, .chat-tool-card',
    lightbox,
    urlOf: path => imageUrl(path),
    async loadImage(which) {
      const res = await fromTranscript(session => api.chat.loadToolImage({ projectPath: project.path, sessionId: session, ...which }));
      return res?.success ? res.image : null;
    },
  });

  /** The image and video files among some names, where this session left them. */
  async function locateMedia(names) {
    if (peer || !project.path) return [];
    let paths;
    if (projectFs.isRemote(project.path)) {
      paths = Object.fromEntries(names.map(name => [name, resolveImagePath(/[\\/]/.test(name) ? name : `./${name}`, imageBase())]));
    } else {
      const res = await api.chat.findMedia({ projectPath: project.path, sessionId: [...transcriptSessions].pop(), names }).catch(() => null);
      paths = res?.files || {};
    }
    const files = await Promise.all(names.filter(name => paths[name])
      .map(name => imageUrl(paths[name]).then(url => ({ name, url }), () => null)));
    return destroyed ? [] : files.filter(Boolean);
  }

  const cardMedia = createCardMedia({
    locate: locateMedia,
    review: mediaReview,
    onDrawn(card) {
      if (userHasScrolled || card.offsetHeight <= messagesEl.clientHeight) { scrollToBottom(); return; }
      // Too tall to show whole: from the question, not from its button. At once,
      // since the end of the chat is followed again from the first scroll near it.
      userHasScrolled = true;
      card.scrollIntoView({ block: 'start' });
    },
  });

  /** Notes on a file that no card asks about: they wait here, then go to the composer. */
  const openReviews = new Map();

  function annotate({ url, name, kind }) {
    const key = name || url;
    if (!openReviews.has(key)) openReviews.set(key, emptyReview());
    mediaReview.open({
      url, name, kind,
      state: openReviews.get(key),
      submitLabel: t('chat.mediaToMessage'),
      onSubmit(notes) {
        openReviews.delete(key);
        if (activeChatTab !== 'conversation') switchChatTab('conversation');
        addToComposer(notes);
      },
    });
  }

  /** A file named in a reply. */
  async function openNamedMedia(name) {
    const [file] = await locateMedia([name]);
    if (destroyed) return;
    if (!file) require('./Toast').showToast({ message: `${t('chat.fileNotFound')}: ${name}`, type: 'warning' });
    else if (mediaKind(name) === 'video') annotate({ ...file, kind: 'video' });
    else lightbox.open([file.url], 0, [name]);
  }

  const readImages = createReadImages({
    root: messagesEl,
    enabled: () => getSetting('chatOpenReadImages') === true,
    open: (card, images) => toggleToolCard(card, images, { follow: false }),
    openGroup: group => setToolGroupOpen(group, true),
  });

  // A row is a button, so the keyboard opens it too.
  messagesEl.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('sa-tool') && subagentTools.handleToggle(e.target)) e.preventDefault();
  });

  messagesEl.addEventListener('click', (e) => {
    // Note: copy, collapse, line-toggle, sort, preview buttons are handled by MarkdownRenderer.attachInteractivity()

    // Rewind and fork are delegated rather than bound per message, so a prose
    // turn owns no listener of its own and the pruner may hold it as markup
    // once it is far off screen. Everything they need is on the dataset, which
    // is what survives being rebuilt from `outerHTML`.
    const rewindBtn = e.target.closest('.chat-msg-rewind-btn');
    if (rewindBtn) {
      e.stopPropagation();
      const uuid = rewindBtn.closest('[data-user-message-uuid]')?.dataset.userMessageUuid;
      if (uuid) handleRewindFiles(uuid, rewindBtn);
      return;
    }

    const forkBtn = e.target.closest('.chat-msg-fork-btn');
    if (forkBtn) {
      e.stopPropagation();
      const host = forkBtn.closest('[data-message-uuid]');
      const uuid = host?.dataset.messageUuid;
      // `dropsTurn` names the turn the fork discards and arms the CLI guard;
      // absent means fork off the tail, which must stay `undefined` rather
      // than become an empty string.
      if (uuid) forkFromMessage(uuid, host.dataset.forkDropsTurn || undefined);
      return;
    }

    // Same reason, and it sits on the same entries: a user message carrying an
    // "Enhanced" badge is marked serializable like every other prose turn, so a
    // listener bound to the badge itself would be dropped on the first rebuild
    // and the original prompt would become unreachable for good.
    const enhancedBadge = e.target.closest('.chat-msg-enhanced-badge');
    if (enhancedBadge) {
      e.stopPropagation();
      const original = enhancedBadge.closest('.chat-msg')?.querySelector('.chat-msg-original');
      if (original) original.style.display = original.style.display === 'none' ? '' : 'none';
      return;
    }

    // Stop button on background task cards (SDK 0.2.45+ stopTask)
    const stopTaskBtn = e.target.closest('.chat-bgtask-stop-btn');
    if (stopTaskBtn && !stopTaskBtn.disabled) {
      e.stopPropagation();
      const taskId = stopTaskBtn.dataset.stopTaskId;
      if (taskId && sessionId) {
        stopTaskBtn.disabled = true;
        stopTaskBtn.classList.add('pending');
        api.chat.stopTask({ sessionId, taskId })
          .then((res) => {
            if (!res?.success) {
              stopTaskBtn.disabled = false;
              stopTaskBtn.classList.remove('pending');
            }
          })
          .catch(() => {
            stopTaskBtn.disabled = false;
            stopTaskBtn.classList.remove('pending');
          });
      }
      return;
    }

    // Copy buttons inside specialized tool cards
    const copyBtn = e.target.closest('.chat-copy-btn');
    if (copyBtn) {
      e.stopPropagation();
      const b64 = copyBtn.dataset.copyB64 || '';
      let text = '';
      try { text = b64 ? decodeURIComponent(escape(window.atob(b64))) : ''; } catch (_) { text = ''; }
      if (text) {
        copyText(text).then((ok) => {
          if (!ok) return;
          copyBtn.classList.add('copied');
          setTimeout(() => copyBtn.classList.remove('copied'), 1200);
        });
      }
      return;
    }

    const thinkingHeader = e.target.closest('.chat-thinking-header');
    if (thinkingHeader) {
      thinkingHeader.parentElement.classList.toggle('expanded');
      return;
    }

    // Question card handlers MUST be checked before .chat-perm-btn
    const optionBtn = e.target.closest('.chat-question-option');
    if (optionBtn) {
      // Each question is single or multiple choice on its own, and keeps its
      // own selection: a card's other questions are left as they are.
      const group = optionBtn.closest('.chat-question-group');
      const questions = JSON.parse(optionBtn.closest('.chat-question-card')?.dataset.questions || '[]');
      if (questions[group?.dataset.step]?.multiSelect) {
        optionBtn.classList.toggle('selected');
      } else {
        group?.querySelectorAll('.chat-question-option').forEach(b => b.classList.remove('selected'));
        optionBtn.classList.add('selected');
      }
      showSelectedPreview(group);
      return;
    }

    const submitBtn = e.target.closest('.chat-question-submit');
    if (submitBtn) {
      const card = submitBtn.closest('.chat-question-card');
      if (submitBtn.dataset.action === 'next') {
        handleQuestionNext(card);
      } else {
        handleQuestionSubmit(card);
      }
      return;
    }

    // Parallel suggest card: accept / decline buttons
    const parallelActionBtn = e.target.closest('[data-parallel-action]');
    if (parallelActionBtn) {
      const action = parallelActionBtn.dataset.parallelAction;
      const goal = parallelActionBtn.dataset.parallelGoal || '';
      const card = parallelActionBtn.closest('.cps-card');
      if (card) card.classList.add('cps-acted');
      if (action === 'accept' && goal) {
        setInputText('/parallel-task ' + goal);
        handleSend();
      } else if (action === 'decline' && goal) {
        setInputText(goal);
        handleSend();
      }
      return;
    }

    const planBtn = e.target.closest('.chat-plan-btn');
    if (planBtn) {
      handlePlanClick(planBtn);
      return;
    }

    const permBtn = e.target.closest('.chat-perm-btn');
    if (permBtn) {
      handlePermissionClick(permBtn);
      return;
    }

    // Open file in built-in viewer
    const openFileBtn = e.target.closest('.chat-open-file-btn');
    if (openFileBtn) {
      e.stopPropagation();
      const filePath = openFileBtn.dataset.filePath;
      if (filePath) {
        const { openFileTab } = require('./TerminalManager');
        openFileTab(filePath);
      }
      return;
    }

    // Image lightbox — checked before the tool card / group toggles below,
    // because these images live *inside* an expandable tool card: matching the
    // card first meant clicking the preview collapsed the card instead of
    // enlarging the image.
    const clickedImage = e.target.closest('.chat-msg-image');
    if (clickedImage) {
      e.stopPropagation();
      const container = clickedImage.closest('.chat-msg-images');
      if (container) {
        const allImages = Array.from(container.querySelectorAll('.chat-msg-image'));
        const srcs = allImages.map(img => img.src);
        const index = allImages.indexOf(clickedImage);
        lightbox.open(srcs, Math.max(0, index));
      } else {
        lightbox.open([clickedImage.src], 0);
      }
      return;
    }

    // Same for the images of a message or of a tool's output, and the paths to one
    if (toolImages.handleClick(e) || subagentTools.handleToggle(e.target)) {
      e.stopPropagation();
      return;
    }

    const mediaLink = e.target.closest('.chat-media-link');
    if (mediaLink && !peer) {
      openNamedMedia(mediaLink.textContent);
      return;
    }

    // Tool group toggle
    const groupHeader = e.target.closest('.chat-tool-group-header');
    if (groupHeader && !e.target.closest('.chat-tool-card')) {
      const group = groupHeader.closest('.chat-tool-group');
      if (group) setToolGroupOpen(group, !group.classList.contains('open'));
      return;
    }

    // An answered action card shows its steps on demand
    const actionSummary = e.target.closest('.chat-action-card.settled > .chat-action-summary');
    if (actionSummary) {
      toggleActionSteps(actionSummary.parentElement);
      return;
    }

    // A task's row opens the call it runs for
    const taskCard = e.target.closest('.chat-task-card[data-call-id]');
    if (taskCard && !e.target.closest('.chat-task-stop')) {
      openTaskCall(taskCard.dataset.callId);
      return;
    }

    // Expandable tool cards
    const toolCard = e.target.closest('.chat-tool-card.expandable');
    if (toolCard) {
      toggleToolCard(toolCard);
      return;
    }
  });


  // ── Send message ──

  let sendLock = false;

  // Messages handed over from outside (sendMessage: tab_send, terminal_send_command,
  // a dated wait that resumes) while the previous send still holds the lock,
  // which spans its awaits (opening the session, enhancing the prompt).
  // handleSend drops a send that finds the lock taken, and the caller was told
  // it went: two messages reaching a tab together lost the second. They wait
  // here and go in order once the lock is free.
  const lockedSends = [];

  // The hold the message being handed over carries (sendMessage's `hold`:
  // another session putting this one on hold), read by handleSend where the
  // message goes out. Set only for the span of that synchronous call.
  let outsideHold = null;
  // Whether the message handleSend takes came from outside the composer (an
  // agent's tab_send, a brief, a dated wait coming back): what the user types
  // is theirs, the rest is not. Set for the same span.
  let sendingFromOutside = false;
  // The uuid a message typed on another computer already carries there, so that
  // both screens know it is the same one. Set for the same span.
  let outsideUuid = null;

  /**
   * A message is going out to the session: it puts it on hold, or it is the
   * message a held session waited for, from the session that held it or from
   * the user typing here (terminal/sessionHold.js). Either way the tab says so
   * from now.
   */
  function applyHold(hold) {
    if (terminalId == null) return;
    const td = getTerminal(terminalId);
    if (!td || (!hold && !td.onHold)) return;
    try {
      updateTerminal(terminalId, { onHold: hold ? makeHold(hold) : null });
      saveTerminalSessions();
    } catch (_) { /* the tab is gone */ }
  }

  function releaseSendLock() {
    sendLock = false;
    if (lockedSends.length) queueMicrotask(drainLockedSends);
  }

  function drainLockedSends() {
    if (destroyed) { lockedSends.length = 0; return; }
    if (sendLock || !lockedSends.length) return;
    const next = lockedSends.shift();
    if (next.asTyped) sendAsTyped(next.text, next);
    else sendFromOutside(next.text, next.images, next.mentions, next.background, next.hold);
    // handleSend takes the lock before its first await. A message it answers
    // without taking it (a local command such as /mcp, an empty text) is
    // followed by no release, so go on to the next one here.
    if (!sendLock && lockedSends.length) queueMicrotask(drainLockedSends);
  }

  function sendFromOutside(text, images, mentions, inBackground, hold = null) {
    for (const img of images) {
      attachments.push({ base64: img.base64, mediaType: img.mediaType, name: img.name || 'visual', dataUrl: '' });
    }
    for (const m of mentions) {
      pendingMentions.push(m);
    }
    keepUserSelection = inBackground;
    outsideHold = hold || null;
    sendingFromOutside = true;
    try {
      setInputText(text);
      handleSend();
    } finally {
      keepUserSelection = false;
      outsideHold = null;
      sendingFromOutside = false;
    }
  }

  // ── A question the app's quit cut off (chat/interruptedQuestion.js) ──

  /**
   * The app quit under this turn and nothing was said since: a button on that
   * line picks it up. Only offered, where a limit or the network resumes alone:
   * closing the app is something the user did.
   */
  function offerCutTurn(msgs) {
    const last = (msgs || []).filter((m) => m && m.role !== 'notice').pop();
    if (terminalId == null || last?.role !== 'user' || !last.interruptedByShutdown) return;
    const line = [...messagesEl.querySelectorAll('[data-cut-by-quit]')].pop();
    if (!line) return;
    const btn = document.createElement('button');
    btn.className = 'chat-notice-action';
    btn.textContent = t('chat.resumeCutTurn');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const sent = await require('../../services/SessionWaits').sendWhenReady(terminalId, RESUME_TURN_PROMPT);
      if (sent) btn.remove();
      else btn.disabled = false;
    });
    line.appendChild(btn);
  }

  /**
   * Ask it again if the transcript ends on it: the card the user left, and the
   * tab waiting on them as it did before the quit (`pendingPermission`, which
   * the tab, the topic, the board and a pilot's held reports all read).
   */
  function restoreShutdownQuestion(msgs) {
    // A fork, from an earlier point or of the whole session (the question is
    // the parent's, still asked there), or a message that already went out
    if (destroyed || forkSession || resumeSessionAt || (sessionId && !peer) || peer?.running) return;
    const found = findShutdownQuestion(msgs);
    if (!found) { offerCutTurn(msgs); return; }
    const requestId = RESTORED_PREFIX + found.toolUseId;
    appendQuestionCard({ requestId, input: { questions: found.questions }, restored: true });
    if (terminalId != null) {
      let summary = '';
      try {
        const snippet = JSON.stringify({ questions: found.questions });
        summary = snippet.length > 120 ? snippet.slice(0, 117) + '...' : snippet;
      } catch (_) {}
      try {
        updateTerminal(terminalId, { pendingPermission: { requestId, tool: 'AskUserQuestion', summary, since: Date.now(), restored: true } });
      } catch (_) {}
    }
    setStatus('waiting', t('chat.waitingForInput') || 'Waiting for input...');
  }

  /** The tab no longer waits on a restored question. */
  function settleRestoredQuestion() {
    if (terminalId == null) return;
    if (isRestoredRequest(getTerminal(terminalId)?.pendingPermission?.requestId)) _clearTerminalPendingPermission();
  }

  /**
   * Whatever else reaches the session moves the conversation past the
   * question, as an answer typed in the composer does: its card goes.
   */
  function dropRestoredQuestion() {
    const cards = messagesEl.querySelectorAll('.chat-question-card.restored:not(.resolved)');
    if (!cards.length) return;
    for (const card of cards) card.remove();
    settleRestoredQuestion();
  }

  /**
   * Something the user wrote elsewhere than in this composer (an answer on a
   * restored card, a message from their other computer), through handleSend like anything they type, without
   * taking what they had started in the composer: the draft, its mention
   * chips and its images are set aside for the send and put back after it.
   * handleSend reads and clears the composer before its first await.
   */
  function sendAsTyped(text, { images = [], mentions = [], uuid = null } = {}) {
    if (sendLock || lockedSends.length) {
      lockedSends.push({ text, images, mentions, uuid, asTyped: true });
      return;
    }
    const draftNodes = Array.from(inputEl.childNodes);
    const draftMentions = pendingMentions.splice(0);
    const draftImages = attachments.take();
    for (const img of images) attachments.push(img);
    for (const m of mentions) pendingMentions.push(m);
    outsideUuid = uuid;
    // The user may be typing elsewhere on this computer.
    keepUserSelection = !!uuid;
    try {
      setInputText(text);
      handleSend();
    } finally {
      outsideUuid = null;
      keepUserSelection = false;
      inputEl.replaceChildren(...draftNodes);
      for (const m of draftMentions) pendingMentions.push(m);
      for (const img of draftImages) attachments.push(img);
      if (draftImages.length) attachments.render();
      updatePlaceholderVisibility();
      autoResize();
    }
  }

  let _forceParallelTask = false;

  /**
   * Open the tab's session on its first message: a new conversation, or the
   * one this tab resumes (restored, put to sleep, forked). Also the way an idle
   * conversation opens its new session on a summary, or resumes a sleeping one
   * to compact it (chat/idleCompact.js).
   *
   * @param {{prompt: string, images?: Object[], documents?: Object[], mentions?: Object[], userMessageUuid?: string|null}} msg
   * @returns {Promise<Object|null>} the start result, null when the view went away
   */
  async function openSession(msg) {
    // Past a context handoff, the new session opens on the summary
    const handoffSeed = contextHandoff.takeSeed();
    // Assign sessionId BEFORE await to prevent race condition:
    // _processStream fires events immediately, but await returns later.
    sessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // The registry files tasks under whichever id the CLI reports, so the
    // handle has to be linked before the first task can arrive under it.
    taskOwnerKey = tasksStore.claimSession(taskOwnerKey || sessionId, sessionId);
    if (onSessionStart) onSessionStart(sessionId);
    // Model and effort selectors stay interactive during the session
    // Changes are applied mid-session via SDK setModel/setMaxThinkingTokens
    const startOpts = {
      cwd: project.path,
      projectId: project.id,
      // Only an explicit binding is sent: unbound projects run against the
      // machine-wide login, which is what keeps `claude /login` capturable.
      // A session woken from sleep goes back to the account it ran on,
      // which an account switch may have moved away from the binding.
      // A summary carried over by an account switch opens on the account
      // the switch moved to, whatever the binding says by now.
      accountId: handoffSeed && handoffSeed.accountId !== undefined
        ? handoffSeed.accountId
        : (wakingFromHibernation ? conversationAccountId() : getProjectAccount(project.id)),
      prompt: msg.prompt || '',
      // Per conversation: the footer's mode picker owns it. skipPermissions
      // (quick actions, per-project override) seeded it with
      // bypass; the stored executionMode seeded everything else.
      permissionMode: selectedMode,
      sessionId,
      images: msg.images || [],
      documents: msg.documents || [],
      mentions: msg.mentions || [],
      model: requestedModel(),
      effort: selectedEffort,
      enable1MContext: getSetting('enable1MContext') || false,
      maxTurns: getSetting('maxTurns') || null,
      autoCompactWindow: handoffCompactWindow(),
      persistSession: !getSetting('ephemeralChats'),
      userMessageUuid: msg.userMessageUuid || null,
    };
    // Persona: optional name + custom instructions appended to claude_code preset
    const personaName = getSetting('personaName');
    const personaInstructions = getSetting('personaInstructions');
    if (personaName || personaInstructions) {
      const parts = [];
      if (personaName) parts.push(`The user's name is ${personaName}.`);
      if (personaInstructions) parts.push(personaInstructions);
      startOpts.systemPrompt = { type: 'preset', preset: 'claude_code', append: parts.join('\n\n') };
    }
    // Built-in prompt (global/project-type): appends to claude_code preset, keeps CLAUDE.md
    if (builtinSystemPrompt) {
      const existingAppend = startOpts.systemPrompt?.append || '';
      startOpts.systemPrompt = {
        ...builtinSystemPrompt,
        append: existingAppend ? existingAppend + '\n\n' + (builtinSystemPrompt.append || '') : (builtinSystemPrompt.append || '')
      };
    }
    // User-defined system prompt: merged into append, skips project/local CLAUDE.md
    if (systemPrompt) {
      const userText = typeof systemPrompt === 'string' ? systemPrompt : (systemPrompt.text || '');
      if (startOpts.systemPrompt) {
        startOpts.systemPrompt = {
          ...startOpts.systemPrompt,
          append: (startOpts.systemPrompt.append ? startOpts.systemPrompt.append + '\n\n' : '') + userText
        };
      } else {
        startOpts.systemPrompt = systemPrompt;
      }
      // Keep 'user' to load ~/.claude.json MCP config, but skip project/local CLAUDE.md
      startOpts.settingSources = ['user'];
    }

    if (pendingResumeId) {
      startOpts.resumeSessionId = pendingResumeId;
      if (pendingForkSession) {
        startOpts.forkSession = true;
      }
      if (pendingResumeAt) {
        startOpts.resumeSessionAt = pendingResumeAt;
        // Arm the CLI-side fork guard when we know which turn we mean to drop,
        // so a fork that would also discard a queued prompt is refused instead
        // of silently losing it. A refusal is handled by onForkRejected below.
        if (pendingDropsTurn) {
          startOpts.resumeDropsTurn = pendingDropsTurn;
        }
      }
      pendingResumeId = null;
      pendingForkSession = false;
      pendingResumeAt = null;
      pendingDropsTurn = null;
    }
    if (handoffSeed) startOpts.prompt = buildHandoffSeed({ ...handoffSeed, text: startOpts.prompt });
    // Stash for potential account-switch restart (preserve cwd/model/effort/etc.)
    lastStartOpts = { ...startOpts };
    const waking = wakingFromHibernation;
    wakingFromHibernation = false;
    const result = await startChatSession(waking ? { ...startOpts, hibernated: true } : startOpts);
    if (!result) return null;
    if (!result.success) {
      sessionId = null;
      // Still the same conversation: the next message tries to resume it
      // again rather than opening a blank one.
      if (startOpts.resumeSessionId && !startOpts.forkSession) {
        pendingResumeId = startOpts.resumeSessionId;
        wakingFromHibernation = waking;
      }
      contextHandoff.restoreSeed(handoffSeed);
      appendError(result.error || t('chat.errorOccurred'));
      setStreaming(false);
      // A remote host that is not reachable yet: the opening turn goes
      // out on its own once it is
      if (result.errorType === 'connection_lost') remoteChat.onConnectionLost({ turnWasRunning: false });
    } else if (result.remote) {
      remoteChat.showWarnings(result.remote.warnings);
    }
    return result;
  }

  async function handleSend() {
    if (destroyed) return;
    const text = getInputText().trim();
    const hasImages = attachments.count() > 0;
    const hasMentions = pendingMentions.length > 0;
    if ((!text && !hasImages && !hasMentions) || sendLock) return;
    noteActivity();

    // /remote-control interception: a local command, never sent to the CLI.
    //
    // The CLI has no such slash command — `claude remote-control` is a shell
    // subcommand for its own REPL — so typing it in this app used to reach the
    // CLI and come back "not available in this environment". It is handled here
    // instead, doing exactly what the footer button does.
    // From another computer, every command goes as typed: the tab over there
    // takes the ones it knows.
    if (!peer && (text === '/remote-control' || text.startsWith('/remote-control '))) {
      const arg = text.replace(/^\/remote-control\s*/, '').trim().toLowerCase();
      setInputText('');
      const wantOn = arg === 'on' ? true : arg === 'off' ? false : !remoteMirrored;
      await toggleRemoteControl(wantOn);
      return;
    }

    // /mcp interception: retry MCP servers in this session.
    //
    // The CLI's own /mcp refuses to reconnect anything under the SDK ("Reconnect,
    // enable, and disable aren't available in this session"), yet the CLI sends
    // the user there whenever a connector needs authorization, and it never
    // retries a server on its own. A connector re-authorized mid-conversation
    // therefore stayed down until the tab was closed and reopened. The CLI's
    // `reconnect` verb is accepted too, since that is the syntax it suggests.
    if (!peer && (text === '/mcp' || text.startsWith('/mcp '))) {
      setInputText('');
      await reconnectMcp(text.replace(/^\/mcp\s*/, '').replace(/^reconnect\b\s*/i, ''));
      return;
    }

    // Commands the CLI only runs in its interactive UI (/design-login, /login...)
    // answer "isn't available in this environment" here, so they open in a
    // Claude terminal of their own, on the account this conversation runs on.
    const terminalCommand = !hasImages && !hasMentions ? parseTerminalCommand(text) : null;
    if (terminalCommand && onRunInTerminal) {
      setInputText('');
      const command = `/${terminalCommand.name}`;
      if (!terminalCommand.valid) {
        appendSystemNotice(t('chat.terminalCommandUnsafeArgs', { command }), 'command');
        return;
      }
      const opened = await onRunInTerminal({ command: text, accountId: conversationAccountId() });
      if (destroyed) return;
      appendSystemNotice(
        opened
          ? t('chat.terminalCommandOpened', { command })
          : t('chat.terminalCommandFailed', { command }),
        'command'
      );
      return;
    }

    // /parallel-task interception: strip prefix, set force flag
    if (!peer && (text === '/parallel-task' || text.startsWith('/parallel-task '))) {
      const taskDesc = text.replace(/^\/parallel-task\s*/, '').trim();
      if (!taskDesc) {
        appendSystemNotice(t('parallel.chatWidget.noTaskDescription') || 'Please provide a task description: /parallel-task <description>');
        setInputText('');
        return;
      }
      setInputText(taskDesc);
      _forceParallelTask = true;
    }

    sendLock = true;
    // A turn is about to run: nothing left to pick up on its own
    autoResume.cancel();
    // Past every early return: this message reaches the session. Before the
    // first await, while outsideHold still belongs to it.
    applyHold(outsideHold);
    // Work from the topic's pilot, or the user taking the session over:
    // whether it owes its pilot a word when its turn ends (services/PilotReports.js).
    if (terminalId != null) require('../../services/PilotReports').noteMessage(terminalId, text, { fromOutside: sendingFromOutside });
    // A question the quit cut off is behind this message now
    dropRestoredQuestion();
    // What it is told, for an agent reading this tab (tab_read_output).
    if (terminalId != null) logChatMessage(terminalId, { role: 'user', content: text });
    // The first prompt is the moment the premium notice has done its job.
    if (!hasSentPrompt) {
      hasSentPrompt = true;
      modelNotice.hidden = true;
    }
    // Track user prompt for session recap (first 5 prompts)
    if (text && recapUserPrompts.length < 5) recapUserPrompts.push(text);
    if (project?.id) heartbeat(project.id, 'chat');
    api.telemetry?.sendFeature?.({ feature: 'chat:message', metadata: {} });

    // Reset scroll detection when user sends a message
    resetScrollDetection();

    // The card this message is written instead of using. Not one that came up
    // as Enter was pressed, nor for what another session sent.
    const replyingTo = sendingFromOutside || peer || text.startsWith('/')
      ? []
      : openCards().filter(card => Date.now() - Number(card.dataset.shownAt || 0) > CARD_SEEN_MS);

    // Snapshot images and mentions, then clear pending
    const images = hasImages ? attachments.take() : [];
    const mentions = hasMentions ? pendingMentions.splice(0) : [];
    renderMentionChips();
    hideMentionDropdown();

    // Remove completed todo widget on new prompt
    if (todoWidgetEl && todoAllDone) {
      todoWidgetEl.classList.add('collapsing');
      const el = todoWidgetEl;
      todoWidgetEl = null;
      todoAllDone = false;
      setTimeout(() => el.remove(), 300);
    }

    // Clear follow-up chips when user sends a new message
    followupChips.clear();

    // Prompt enhancement via Haiku (opt-in), for what the user types: what
    // another session sent goes as written, in the frame that says who it is from.
    let enhancedText = text;
    let wasEnhanced = false;
    if (text && !peer && getSetting('enhancePrompts') && !text.startsWith('/') && !parseMessages(text) && !parseReports(text) && !parseAnswerText(text)) {
      try {
        const enhanceNotice = appendSystemNotice(t('settings.enhancingPrompt') || 'Enhancing prompt...', 'command');
        const res = await api.chat.enhancePrompt({ text });
        if (destroyed) return;
        // Remove the notice
        const noticeEl = messagesEl.querySelector('.chat-system-notice:last-of-type');
        if (noticeEl) noticeEl.remove();
        if (res?.success && res.enhanced && res.enhanced !== text) {
          enhancedText = res.enhanced;
          wasEnhanced = true;
        }
      } catch (_) { /* fallback to original */ }
    }

    if (destroyed) return;

    // Read before this send marks the tab as streaming: whether the message
    // would wake a conversation whose prompt cache has expired.
    const idlePlan = idleSendPlan(text);
    const isQueued = isStreaming && sessionId ? (pendingModelPush || pendingEffortPush ? 'parked' : true) : false;
    const userMsgUuid = outsideUuid || crypto.randomUUID();
    appendUserMessage(enhancedText, images, mentions, isQueued, wasEnhanced ? text : null, userMsgUuid);
    if (enhancedText) conversationHistory.push({ role: 'user', content: enhancedText });
    inputEl.innerHTML = '';
    updatePlaceholderVisibility();
    inputEl.style.height = 'auto';

    if (!isStreaming) {
      turnHadAssistantContent = false;
      turnErrorShown = false;
      setStreaming(true);
      appendThinkingIndicator();
    }

    // Resolve mentions to text content
    const resolvedMentions = mentions.length > 0 ? await resolveMentions(mentions) : [];
    if (destroyed) return;
    // What the user typed may name a ticket. After the mentions, so a ticket
    // cited with @tickets is already linked and not suggested again.
    if (text && api.issueLinks?.observeText) api.issueLinks.observeText(ticketsTab.getKey(), text, 'prompt').catch(() => {});
    // A prompt sent again and again is an automation waiting to happen.
    if (text) Discovery.report('prompt:sent', { text, source: 'chat' });

    // Prepare images payload (without dataUrl to reduce IPC size)
    const imagesPayload = images.map(({ base64, mediaType }) => ({ base64, mediaType }));

    // Attached PDFs leave as base64 `document` blocks rather than as text.
    const documentsPayload = mentions
      .filter(m => m.type === 'attachment' && m.data?.kind === 'pdf')
      .map(m => ({ base64: m.data.base64, mediaType: 'application/pdf', name: m.data.name }));

    // The session is writing its handoff summary: this message belongs to the
    // session that comes next, and opens it once the summary is in.
    if (contextHandoff.isSummarizing()) {
      contextHandoff.hold({ text: enhancedText, images: imagesPayload, documents: documentsPayload, mentions: resolvedMentions, userMessageUuid: userMsgUuid });
      releaseSendLock();
      return;
    }

    // An idle conversation is being compacted: the message goes out once
    // that is over, to the compacted session.
    if (idleCompaction) {
      idleCompaction.held.push({ text: enhancedText, images: imagesPayload, documents: documentsPayload, mentions: resolvedMentions, userMessageUuid: userMsgUuid });
      sendLock = false;
      return;
    }

    // Its prompt cache has expired (chat/idleCompact.js): rather than re-read
    // the whole history at twice the input price, the conversation goes on
    // from a summary, or is compacted first when it cannot be replaced.
    if (idlePlan.action !== 'send') {
      const held = { text: enhancedText, images: imagesPayload, documents: documentsPayload, mentions: resolvedMentions, userMessageUuid: userMsgUuid };
      if (idlePlan.action === 'summary') resumeOnSummary(held, idlePlan);
      else runIdleCompaction({ kind: 'cold', idleMs: idlePlan.idleMs, tokens: idlePlan.tokens, held: [held] });
      sendLock = false;
      return;
    }

    try {
      if (!sessionId) {
        let prompt = enhancedText || '';
        // Force parallel task: prepend instruction to prompt
        if (_forceParallelTask) {
          const forceInstr = 'IMPORTANT: You MUST use the parallel_start_run MCP tool to decompose and execute the following task in parallel sub-tasks. Do NOT execute it sequentially. Analyze the task, identify independent sub-tasks, and start a parallel run immediately.\n\n';
          prompt = forceInstr + prompt;
          _forceParallelTask = false;
        }
        const opened = await openSession({ prompt, images: imagesPayload, documents: documentsPayload, mentions: resolvedMentions, userMessageUuid: userMsgUuid });
        if (!opened) return;
      } else {
        // Force parallel task: prepend instruction to message in existing session
        let sendText = enhancedText;
        if (_forceParallelTask) {
          const forceInstr = 'IMPORTANT: You MUST use the parallel_start_run MCP tool to decompose and execute the following task in parallel sub-tasks. Do NOT execute it sequentially.\n\n';
          sendText = forceInstr + sendText;
          _forceParallelTask = false;
        }
        const dispatch = () => api.chat.send({ sessionId, text: sendText, images: imagesPayload, documents: documentsPayload, mentions: resolvedMentions, userMessageUuid: userMsgUuid });

        // `api.chat.send` reaches the CLI's own queue right away, so handing a
        // message over while a switch is still parked is handing it over to run
        // under the model the user has just moved away from. Park it behind the
        // switch instead; flushPendingSelection() drains both, in order.
        if (pendingModelPush || pendingEffortPush) {
          pendingQueuedSends.push(dispatch);
          // With no turn running there is no turn end coming to drain this —
          // which is also how a pick survives one of the early
          // `turnEnded: false` stops above. Flush it now.
          if (!isStreaming) flushPendingSelection();
          // Claude ends the turn on the card, and the message opens the next
          settleByChat(replyingTo);
        } else {
          const result = await dispatch();
          if (destroyed) return;
          if (!result.success) {
            appendError(result.error || t('chat.errorOccurred'));
            if (!isStreaming) setStreaming(false);
          } else {
            settleByChat(replyingTo);
          }
        }
      }
    } catch (err) {
      if (destroyed) return;
      appendError(err.message);
      if (!isStreaming) setStreaming(false);
    } finally {
      releaseSendLock();
    }

    if (destroyed) return;

    refreshTabTitle(text);
  }

  // ── Permission handling ──

  // Centralized respond helper: forwards to the SDK and clears the
  // `pendingPermission` marker on the terminal entry so MCP `tab_status`
  // and `tab_wait` reflect the resolution. Resolves to false when the main
  // process had nothing pending under that id any more (timed out, aborted,
  // or answered from another surface), so the caller can say so on the card.
  async function _respondPermission(payload) {
    _clearTerminalPendingPermission();
    try {
      const accepted = await api.chat.respondPermission(payload);
      return accepted !== false;
    } catch (_) {
      return false;
    }
  }

  /** How long a card has to have been there for a message to be a reply to it. */
  const CARD_SEEN_MS = 1200;

  /** The cards that ask the user something in their own words: not a tool's permission. */
  function openCards() {
    return [...messagesEl.querySelectorAll('.chat-question-card:not(.resolved):not(.restored), .chat-plan-card:not(.resolved), .chat-action-card:not(.resolved)')];
  }

  /** What the composer is for, while Claude works or waits on a card. */
  function syncComposerHint() {
    if (openCards().length) inputEl.dataset.placeholder = t('chat.cardPlaceholder');
    else if (isStreaming) inputEl.dataset.placeholder = t('chat.queuePlaceholder');
  }

  /**
   * The user wrote in the composer instead of using the card: it closes, and
   * the message just sent is the reply (shared/replied-in-chat.js). What they
   * had already chosen on it goes too.
   */
  function settleByChat(cards) {
    for (const card of cards) {
      if (card.classList.contains('resolved')) continue;
      const { requestId } = card.dataset;
      _clearPermTimers(requestId);
      const images = attachedImages(card);
      let result = { behavior: 'deny', message: REPLIED_IN_CHAT };
      if (card.classList.contains('chat-question-card')) {
        const questions = JSON.parse(card.dataset.questions || '[]');
        const answers = JSON.parse(card.dataset.collectedAnswers || '{}');
        const group = card.querySelector('.chat-question-group.active');
        const chosen = group?.querySelector('.chat-question-option.selected') || group?.querySelector('.chat-question-custom-input')?.value.trim() || images.length || cardMedia.notesOf(group);
        const current = chosen ? collectCurrentAnswer(card) : null;
        if (current) answers[current.question] = current.answer;
        result = { behavior: 'allow', updatedInput: repliedInput(questions, answers) };
        card.innerHTML = resolvedQuestionHtml(answers, images, questions.map(q => q.question).filter(q => !Object.hasOwn(answers, q)));
      } else if (card.classList.contains('chat-action-card')) {
        let input = {};
        try { input = JSON.parse(card.dataset.toolInput || '{}'); } catch (_) { /* drawn from our own JSON */ }
        settleActionCard(card, { ...actionFromInput(input), outcome: 'replied' }, renderMarkdown);
      } else {
        card.classList.add('rejected');
        card.querySelectorAll('.chat-plan-actions, .chat-plan-feedback').forEach(row => row.remove());
      }
      card.classList.add('resolved');
      _respondPermission({ requestId, result, afterMessage: true, ...imagesPayload(images) }).then((accepted) => {
        if (destroyed) return;
        if (!accepted) { markCardStale(card); return; }
        setStatus('thinking', t('chat.thinking'));
      });
    }
  }

  function _clearTerminalPendingPermission() {
    // Every card settled goes through here
    queueMicrotask(() => { if (!destroyed) syncComposerHint(); });
    if (!terminalId) return;
    try { updateTerminal(terminalId, { pendingPermission: null }); } catch (_) {}
  }

  // A prompt this card was showing is settled, and not by this card: it expired,
  // the turn was interrupted, or another surface (Control Tower, remote PWA,
  // MCP) answered first. Freeze the card and say which, instead of leaving live
  // buttons — or an approval that went nowhere.
  function markCardStale(card, reason = 'expired') {
    if (!card) return;
    _clearPermTimers(card.dataset.requestId);
    card.classList.remove('allowed', 'denied', 'approved', 'rejected');
    card.classList.add('resolved', 'stale');
    card.querySelectorAll('button').forEach(b => {
      b.disabled = true;
      b.classList.add('disabled');
      b.classList.remove('chosen');
    });
    const header = card.querySelector('.chat-perm-header, .chat-plan-header, .chat-question-header');
    if (!header) return;
    let label = card.querySelector('.chat-perm-timer');
    if (!label) {
      label = document.createElement('span');
      label.className = 'chat-perm-timer';
      header.appendChild(label);
    }
    label.classList.add('stale');
    label.textContent = reason === 'answered'
      ? (t('chat.permissionAnsweredElsewhere') || 'Answered elsewhere')
      : reason === 'aborted'
        ? (t('chat.interrupted') || 'Interrupted')
        : (t('chat.permissionExpired') || 'Expired: no answer within 5 minutes');
  }

  function handlePermissionClick(btn) {
    const card = btn.closest('.chat-perm-card');
    if (!card || card.classList.contains('resolved')) return;
    const requestId = card.dataset.requestId;
    const action = btn.dataset.action;

    // Clear permission reminder timers
    _clearPermTimers(requestId);

    // Deny → show feedback input first
    if (action === 'deny') {
      const feedbackRow = card.querySelector('.chat-perm-feedback');
      if (feedbackRow && feedbackRow.style.display === 'none') {
        btn.classList.add('chosen');
        // Not the send button the feedback row is about to show: disabled, it
        // could only be reached with Enter.
        card.querySelectorAll('.chat-perm-btn:not(.deny):not(.deny-send)').forEach(b => {
          b.disabled = true;
          b.classList.add('disabled');
        });
        feedbackRow.style.display = '';
        feedbackRow.querySelector('.chat-perm-feedback-input')?.focus();
        return;
      }
    }

    whenImagesRead(card, () => answerPermissionCard(card, btn));
  }

  function answerPermissionCard(card, btn) {
    const requestId = card.dataset.requestId;
    const action = btn.dataset.action;
    const images = attachedImages(card);

    card.querySelectorAll('.chat-perm-btn').forEach(b => {
      b.disabled = true;
      b.classList.add('disabled');
    });

    let result;
    let bypassSession = false;
    // An action card stays in the conversation once answered, with the answer
    // (chat/actionCard.js): what to draw once main has taken it.
    const actionCard = card.classList.contains('chat-action-card');
    let settled = null;
    if (action === 'allow' || action === 'always-allow') {
      btn.classList.add('chosen');
      card.classList.add('resolved', 'allowed');
      const inputData = JSON.parse(card.dataset.toolInput || '{}');
      // An action card hands the user's note to the tool with the call.
      const note = card.querySelector('.chat-action-note')?.value?.trim();
      if (note || images.length) inputData.note = tagAnswer(note, 0, images.length);
      if (actionCard) settled = { outcome: 'done', note: note || '', images };
      result = { behavior: 'allow', updatedInput: inputData };
      if (action === 'always-allow') {
        // Use SDK suggestions for granular permissions (e.g. acceptEdits).
        // Without any, allow this one tool for the rest of the session. This
        // used to switch the whole session to bypassPermissions, so approving
        // one tool silently turned off every later prompt, for every tool.
        // That stays available, but only as an explicit opt-in
        // (`alwaysAllowBypassesSession`), and then it goes through
        // selectMode() so the footer and the transcript say so.
        const suggestions = JSON.parse(card.dataset.suggestions || '[]');
        const toolName = card.dataset.toolName;
        bypassSession = getSetting('alwaysAllowBypassesSession') === true;
        if (bypassSession) {
          result.updatedPermissions = [{
            type: 'setMode',
            mode: 'bypassPermissions',
            destination: 'session'
          }];
        } else if (suggestions.length > 0) {
          result.updatedPermissions = suggestions;
        } else if (toolName) {
          result.updatedPermissions = [{
            type: 'addRules',
            rules: [{ toolName }],
            behavior: 'allow',
            destination: 'session'
          }];
        }
      }
    } else {
      // deny or deny-send: include feedback message if provided
      const feedbackInput = card.querySelector('.chat-perm-feedback-input');
      const feedback = feedbackInput?.value?.trim();
      const reason = tagAnswer(feedback, 0, images.length);
      // What the model reads back, so in English like the rest of the protocol.
      const message = actionCard
        ? cannotMessage(reason)
        : reason || 'User denied this action';
      if (actionCard) settled = { outcome: 'cannot', note: feedback || '', images };
      card.querySelector('.chat-perm-btn.deny')?.classList.add('chosen');
      card.classList.add('resolved', 'denied');
      if (card.dataset.callId) refusedCalls.add(card.dataset.callId);
      result = { behavior: 'deny', message };
    }

    _respondPermission({ requestId, result, ...imagesPayload(images) }).then((accepted) => {
      if (!accepted) { markCardStale(card); return; }

      // The setMode above switches the SDK at once; selectMode() moves the
      // footer and ChatService's app-side auto-approval with it.
      if (bypassSession && selectedMode !== 'bypassPermissions') selectMode('bypassPermissions');

      // Reset status — SDK will continue processing
      setStatus('thinking', t('chat.thinking'));

      if (settled) {
        let input = {};
        try { input = JSON.parse(card.dataset.toolInput || '{}'); } catch (_) { /* drawn from our own JSON */ }
        settleActionCard(card, { ...actionFromInput(input), ...settled }, renderMarkdown);
        return;
      }

      // Collapse card after resolution
      setTimeout(() => {
        card.style.maxHeight = card.scrollHeight + 'px';
        requestAnimationFrame(() => {
          card.classList.add('collapsing');
          card.style.maxHeight = '0';
        });
      }, 400);
    });
  }

  // ── Plan handling ──

  function handlePlanClick(btn) {
    const card = btn.closest('.chat-plan-card');
    if (!card || card.classList.contains('resolved')) return;
    const requestId = card.dataset.requestId;
    const action = btn.dataset.action;

    // Clear permission reminder timers
    _clearPermTimers(requestId);

    // Deny → show feedback input first
    if (action === 'deny') {
      const feedbackRow = card.querySelector('.chat-plan-feedback');
      if (feedbackRow && feedbackRow.style.display === 'none') {
        btn.classList.add('chosen');
        card.querySelectorAll('.chat-plan-btn:not(.reject):not(.deny-send)').forEach(b => {
          b.disabled = true;
          b.classList.add('disabled');
        });
        feedbackRow.style.display = '';
        feedbackRow.querySelector('.chat-plan-feedback-input')?.focus();
        return;
      }
    }

    whenImagesRead(card, () => answerPlanCard(card, btn));
  }

  function answerPlanCard(card, btn) {
    const requestId = card.dataset.requestId;
    const action = btn.dataset.action;
    const images = attachedImages(card);

    card.querySelectorAll('.chat-plan-btn').forEach(b => {
      b.disabled = true;
      b.classList.add('disabled');
    });

    let result;
    if (action === 'allow') {
      btn.classList.add('chosen');
      card.classList.add('resolved', 'approved');
      const inputData = JSON.parse(card.dataset.toolInput || '{}');
      result = { behavior: 'allow', updatedInput: inputData };
    } else {
      // deny or deny-send: include feedback if provided
      const feedbackInput = card.querySelector('.chat-plan-feedback-input');
      const message = tagAnswer(feedbackInput?.value?.trim(), 0, images.length) || 'User rejected the plan';
      card.querySelector('.chat-plan-btn.reject')?.classList.add('chosen');
      card.classList.add('resolved', 'rejected');
      result = { behavior: 'deny', message };
    }

    _respondPermission({ requestId, result, ...imagesPayload(images) }).then((accepted) => {
      if (!accepted) { markCardStale(card); return; }

      // Reset status - SDK will continue processing
      setStatus('thinking', t('chat.thinking'));

      // Collapse: if ExitPlanMode with plan content, keep plan visible, only hide buttons
      const isExitPlan = card.dataset.toolName === 'ExitPlanMode' && card.querySelector('.chat-plan-content');
      if (isExitPlan) {
        setTimeout(() => {
          const actions = card.querySelector('.chat-plan-actions');
          const feedback = card.querySelector('.chat-plan-feedback');
          for (const row of [actions, feedback]) {
            if (!row) continue;
            row.style.maxHeight = row.scrollHeight + 'px';
            row.style.overflow = 'hidden';
            row.style.transition = 'max-height 0.35s ease, opacity 0.3s, padding 0.35s';
            requestAnimationFrame(() => {
              row.style.maxHeight = '0';
              row.style.opacity = '0';
              row.style.padding = '0 16px';
            });
          }
        }, 600);
      } else {
        setTimeout(() => {
          card.style.maxHeight = card.scrollHeight + 'px';
          requestAnimationFrame(() => {
            card.classList.add('collapsing');
            card.style.maxHeight = '0';
          });
        }, 600);
      }
    });
  }

  // ── Tool card expansion ──

  // Full tool outputs pulled back from the transcript, one per card. Kept off
  // the DOM on purpose: a single result reaches megabytes, and a dataset entry
  // would park all of it in an HTML attribute for the rest of the session.
  // Keyed by the card element, so it goes away when the card does.
  const fullToolOutputs = new WeakMap();

  /**
   * The complete output of a replayed tool card, fetched once.
   *
   * Replay only carries a 2 KB preview of each result — the rest never crossed
   * IPC — so a resumed conversation had no way to show what a tool actually
   * printed. This reads it back out of the session file the tab replayed.
   *
   * @param {HTMLElement} card
   * @returns {Promise<string|null>} - null when there is nothing more to fetch
   * @throws when the result could not be read back
   */
  async function fetchFullToolOutput(card) {
    if (fullToolOutputs.has(card)) return fullToolOutputs.get(card);
    const toolUseId = card.dataset.toolUseId;
    if (!toolUseId || !historySessionId || !api.chat?.loadToolOutput) return null;

    const res = await api.chat.loadToolOutput({
      projectPath: project.path,
      sessionId: historySessionId,
      toolUseId
    });
    if (!res?.success || typeof res.output !== 'string') {
      throw new Error(res?.error || 'tool output unavailable');
    }
    fullToolOutputs.set(card, res.output);
    // `truncated` here means the result was larger than the main process is
    // willing to send at once — the card stays marked so it keeps saying so.
    if (!res.truncated) delete card.dataset.toolOutputTruncated;
    return res.output;
  }

  // Images a tool returned that no local file holds: the ones of a remote or
  // peer conversation, and those the CLI did not save. By card, off the DOM,
  // for the same reason as fullToolOutputs.
  const toolResultImages = new WeakMap();

  /** Where relative image paths of a tool's output start; null on a peer, whose paths are not ours. */
  function imageBase() {
    if (peer || !project.path) return null;
    return projectFs.isRemote(project.path) ? require('../../../shared/remote-path').tryParse(project.path)?.path || null : project.path;
  }

  /** The URL of an image on the machine this conversation runs on. Rejects when its host does not give it. */
  async function imageUrl(path) {
    const file = await projectFs.mediaPath(projectFs.toProjectUri(path, project));
    return projectFs.fileUrl(urlSafePath(file), { fresh: true });
  }

  /** Asks each session this transcript was written by, the latest first, until one has it. */
  async function fromTranscript(ask) {
    let res = null;
    for (const session of [...transcriptSessions].reverse()) {
      res = await ask(session).catch(() => null);
      if (res?.success) break;
    }
    return res;
  }

  const subagentTools = createSubagentTools({
    icon: getToolIcon,
    label: formatToolName,
    detail: getToolDisplayInfo,
    format: formatToolContent,
    loadOutput: which => fromTranscript(session => api.chat.loadToolOutput({ projectPath: project.path, sessionId: session, ...which })),
    loadHistory: agentCallId => fromTranscript(session => api.chat.loadSubagentHistory({ projectPath: project.path, sessionId: session, agentCallId })),
  });

  /**
   * A tool's output as the card shows it: its text, image paths opening on
   * click, then the images it returned.
   * @param {string} output
   * @param {string[]} [images] data: URLs, when they are at hand
   * @param {number} [maxLines]
   */
  function toolOutputHtml(output, images = [], maxLines = Infinity) {
    const base = imageBase();
    const { text, sources } = splitImageSources(output);
    const local = base && !projectFs.isRemote(project.path);
    const gallery = images.length ? images.map((src, i) => ({ src, path: sources[i] })) : sources.map(path => {
      const file = local && resolveImagePath(path, base);
      return { path, src: file ? projectFs.fileUrl(urlSafePath(file), { fresh: true }) : FROM_TRANSCRIPT };
    });
    const lines = text.split('\n');
    const shown = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
    const more = lines.length > maxLines ? `\n… (${lines.length - maxLines} more lines)` : '';
    const body = base ? linkImagePaths(shown, base) : escapeHtml(shown);
    return (text.trim() || !gallery.length ? `<div class="chat-tool-output"><pre>${body}${more}</pre></div>` : '')
      + imageGalleryHtml(gallery);
  }

  /** A one-line notice above an expanded tool card's content. */
  function toolOutputNotice(text, modifier = '') {
    return `<div class="chat-tool-output-notice${modifier}">${escapeHtml(text)}</div>`;
  }

  /**
   * @param {string[]} [images] of a result that just came
   * @param {{ follow?: boolean }} [options] `follow: false` for a card the user
   *   did not click: one opened up in the history is not a new message below
   */
  async function toggleToolCard(card, images, { follow = true } = {}) {
    const existing = card.querySelector('.chat-tool-content');
    if (existing) {
      card.classList.toggle('expanded');
      return;
    }

    const inputStr = card.dataset.toolInput;
    if (!inputStr) return;
    // A second click while the full output is on its way must not ask again
    if (card.dataset.toolOutputState === 'loading') return;

    try {
      const toolInput = JSON.parse(inputStr);
      const toolName = card.dataset.toolName || card.querySelector('.chat-tool-name')?.textContent || '';
      const contentEl = document.createElement('div');
      contentEl.className = 'chat-tool-content';
      card.appendChild(contentEl);
      card.classList.add('expanded');

      let output = fullToolOutputs.has(card) ? fullToolOutputs.get(card) : (card.dataset.toolOutput || '');
      let notice = '';

      if (card.dataset.toolOutputTruncated === '1' && !fullToolOutputs.has(card)) {
        card.dataset.toolOutputState = 'loading';
        contentEl.innerHTML = `<div class="chat-tool-output-loading"><span class="chat-tool-spinner"></span><span>${escapeHtml(t('chat.toolOutputLoading') || 'Loading full output…')}</span></div>`;
        if (follow) scrollToBottom();
        try {
          const full = await fetchFullToolOutput(card);
          if (full !== null) output = full;
        } catch {
          // The preview is still worth showing — say what is missing and why,
          // rather than replacing a usable card with an error.
          notice = toolOutputNotice(t('chat.toolOutputFailed') || 'Could not load the full output — showing the stored preview.', ' error');
        } finally {
          delete card.dataset.toolOutputState;
        }
        if (!notice && card.dataset.toolOutputTruncated === '1') {
          notice = toolOutputNotice(t('chat.toolOutputClipped') || 'Output too large to display in full.');
        }
        // The card is gone (a re-render, a closed tab) — nothing to fill in
        if (!contentEl.isConnected) return;
      }

      contentEl.innerHTML = notice + await formatToolContent(toolName, toolInput, output, {
        images: images?.length ? images : toolResultImages.get(card),
        done: !!card.querySelector('.chat-tool-status.complete'),
        outcome: card.dataset.toolDone,
      });
      if (follow) scrollToBottom();
    } catch (e) { /* ignore */ }
  }

  /**
   * Find the real line number of a string in a file
   */
  async function getLineOffset(filePath, searchStr) {
    if (peer) return 1;
    try {
      // A remote chat's tool paths are on its host: read them there.
      const remoteFile = projectFs.toProjectUri(filePath, project);
      const content = projectFs.isRemote(remoteFile)
        ? await projectFs.remoteFsPromises.readFile(remoteFile, 'utf8')
        : await window.electron_nodeModules.fs.promises.readFile(filePath, 'utf8');
      const idx = content.indexOf(searchStr);
      if (idx === -1) return 1;
      return content.substring(0, idx).split('\n').length;
    } catch {
      return 1;
    }
  }

  function renderDiffLines(oldStr, newStr, startLine) {
    const oldLines = oldStr.split('\n');
    const newLines = newStr.split('\n');
    const start = startLine || 1;
    let html = '';

    for (let i = 0; i < oldLines.length; i++) {
      html += `<div class="diff-line diff-del"><span class="diff-ln">${start + i}</span><span class="diff-sign">-</span><span class="diff-text">${escapeHtml(oldLines[i])}</span></div>`;
    }
    for (let i = 0; i < newLines.length; i++) {
      html += `<div class="diff-line diff-add"><span class="diff-ln">${start + i}</span><span class="diff-sign">+</span><span class="diff-text">${escapeHtml(newLines[i])}</span></div>`;
    }
    return html;
  }

  function renderFileLines(content, prefix, startLine) {
    const lines = content.split('\n');
    const start = startLine || 1;
    return lines.map((line, i) =>
      `<div class="diff-line${prefix === '+' ? ' diff-add' : ''}"><span class="diff-ln">${start + i}</span><span class="diff-sign">${prefix || ' '}</span><span class="diff-text">${escapeHtml(line)}</span></div>`
    ).join('');
  }

  function _openFileBtn(filePath) {
    if (!filePath || peer) return '';
    // A remote chat's path opens the file on its host.
    const escaped = escapeHtml(projectFs.toProjectUri(filePath, project)).replace(/"/g, '&quot;');
    return `<button class="chat-open-file-btn" data-file-path="${escaped}" title="${t('chat.openFile') || 'Open file'}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg></button>`;
  }

  /**
   * @param {{ images?: string[], done?: boolean }} [result] the images at hand, and whether the call answered
   */
  async function formatToolContent(toolName, input, output, { images = [], done = false, outcome = 'done' } = {}) {
    const name = (toolName || '').toLowerCase();
    // These show their input or their file, neither of which says that the
    // call did not go through, or why.
    const reason = output && ['failed', 'refused', 'stopped'].includes(outcome) && ['write', 'edit', 'read'].includes(name)
      ? `<div class="chat-tool-output-notice failed">${escapeHtml(output.replace(/<\/?tool_use_error>/g, '').trim())}</div>`
      : '';
    if (reason && name === 'read') return `<div class="chat-tool-content-path">${escapeHtml(input.file_path || '')}</div>${reason}`;
    // What a Read returned, rather than its file: rewritten since, that would
    // be another image than the one Claude saw. The file stands in until the
    // call answers, and when the transcript does not have the image.
    const readImageHtml = (file) => {
      const src = images[0] || (done || !file ? FROM_TRANSCRIPT : file);
      return imageGalleryHtml([{ src, fallback: file, alt: input.file_path }]);
    };

    if (name === 'write') {
      const path = input.file_path || '';
      const content = input.content || '';
      return `<div class="chat-tool-content-path">${escapeHtml(path)}</div>${reason}
        <div class="chat-diff-viewer">${renderFileLines(content, '+', 1)}</div>`;
    }

    if (name === 'edit') {
      const path = input.file_path || '';
      const oldStr = input.old_string || '';
      const newStr = input.new_string || '';
      const startLine = path ? await getLineOffset(path, oldStr) : 1;
      return `<div class="chat-tool-content-path">${escapeHtml(path)}</div>${reason}
        <div class="chat-diff-viewer">${renderDiffLines(oldStr, newStr, startLine)}</div>`;
    }

    if (name === 'bash') {
      if (output) return toolOutputHtml(output, images, 30);
      return `<div class="chat-tool-output"><pre class="chat-tool-output-empty">${escapeHtml('(no output)')}</pre></div>`;
    }

    if (name === 'read') {
      const path = input.file_path || '';
      const offset = input.offset || 1;
      const limit = input.limit || '';
      const rangeInfo = limit ? `lines ${offset}–${offset + parseInt(limit, 10) - 1}` : (offset > 1 ? `from line ${offset}` : '');

      const ext = path.split('.').pop().toLowerCase();
      const isImage = isImageFile(path);
      const BINARY_EXTS = new Set(['pdf', 'zip', 'gz', 'tar', 'rar', '7z', 'exe', 'dll', 'so', 'dylib', 'bin', 'dat', 'db', 'sqlite', 'wasm', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'ogg', 'ttf', 'otf', 'woff', 'woff2']);

      const remoteReadPath = projectFs.toProjectUri(path, project);
      // The other computer's path may well exist here too, as another file.
      if (peer && (isImage || !output)) return `<div class="chat-tool-content-path">${escapeHtml(path)}</div>${isImage ? readImageHtml() : ''}`;
      if (isImage && projectFs.isRemote(remoteReadPath)) {
        // Never a file:// URL of a host path, which would name a local file:
        // the image is downloaded into the remote-cache first.
        let localImage = null;
        if (!done) {
          try { localImage = await projectFs.mediaPath(remoteReadPath); } catch { /* too large or host away */ }
        }
        const file = localImage && projectFs.fileUrl(urlSafePath(localImage), { fresh: true });
        return `<div class="chat-tool-content-path">${escapeHtml(path)} ${_openFileBtn(path)}</div>
          ${readImageHtml(file)}`;
      }

      if (isImage) {
        // Fresh URL: a Read of a file rewritten since an earlier Read must
        // show the new bytes, not Blink's cached decode of the same URL.
        const fileUrl = projectFs.fileUrl(urlSafePath(path), { fresh: true });
        return `<div class="chat-tool-content-path">${escapeHtml(path)} ${_openFileBtn(path)}</div>
          ${readImageHtml(fileUrl)}`;
      }

      if (BINARY_EXTS.has(ext)) {
        return `<div class="chat-tool-content-path">${escapeHtml(path)} <span class="chat-tool-content-meta">(${t('chat.binaryFile')})</span> ${_openFileBtn(path)}</div>`;
      }

      let effectiveOutput = output;
      // If no output stored (live streaming), read file directly
      if (!effectiveOutput && path) {
        try {
          const { fs } = window.electron_nodeModules;
          const raw = projectFs.isRemote(remoteReadPath)
            ? await projectFs.remoteFsPromises.readFile(remoteReadPath, 'utf8')
            : await fs.promises.readFile(path, 'utf8');
          const allLines = raw.split('\n');
          const start = Math.max(0, (parseInt(offset, 10) || 1) - 1);
          const end = limit ? start + parseInt(limit, 10) : allLines.length;
          effectiveOutput = allLines.slice(start, end)
            .map((l, i) => `${String(start + i + 1).padStart(6)}→${l}`)
            .join('\n');
        } catch { /* file not readable, ignore */ }
      }

      if (effectiveOutput) {
        const catFormat = /^\s*(\d+)→(.*)$/;
        const parsed = effectiveOutput.split('\n').map((line, i) => {
          const m = line.match(catFormat);
          return m ? { num: parseInt(m[1], 10), content: m[2] } : { num: (parseInt(offset, 10) || 1) + i, content: line };
        });
        const maxLines = 80;
        const truncated = parsed.length > maxLines;
        const display = parsed.slice(0, maxLines);
        const plainText = display.map(l => l.content).join('\n');
        const highlightedText = highlight(plainText, ext);
        const highlightedLines = highlightedText.split('\n');
        const linesHtml = display.map((l, i) =>
          `<div class="diff-line"><span class="diff-ln">${l.num}</span><span class="diff-sign"> </span><span class="diff-text">${highlightedLines[i] ?? ''}</span></div>`
        ).join('');
        return `<div class="chat-tool-content-path">${escapeHtml(path)}${rangeInfo ? ` <span class="chat-tool-content-meta">(${rangeInfo})</span>` : ''} <span class="chat-tool-content-meta">${parsed.length} lines</span> ${_openFileBtn(path)}</div>
          <div class="chat-diff-viewer">${linesHtml}${truncated ? `<div class="diff-line diff-truncated"><span class="diff-ln"></span><span class="diff-sign"> </span><span class="diff-text">… (${parsed.length - maxLines} more lines)</span></div>` : ''}</div>`;
      }
      return `<div class="chat-tool-content-path">${escapeHtml(path)}${rangeInfo ? ` <span class="chat-tool-content-meta">(${rangeInfo})</span>` : ''} ${_openFileBtn(path)}</div>`;
    }

    if (name === 'glob' || name === 'grep') {
      if (output) return toolOutputHtml(output, images, 30);
      return `<div class="chat-tool-content-path">${escapeHtml(input.file_path || input.pattern || input.path || '')}</div>`;
    }

    // Generic: show output if available, otherwise show input JSON
    if (output || images.length) return toolOutputHtml(output, images);
    return `<div class="chat-diff-viewer">${renderFileLines(JSON.stringify(input, null, 2), '', 1)}</div>`;
  }

  /**
   * The collapsed body of an answered question card: one row per Q&A pair. The
   * transcript records the same `{ question: answer }` map the live card
   * collects, so a replayed card is the card the user left behind.
   *
   * @param {Record<string, string|string[]>} answers
   * @param {Array<{base64: string, mediaType: string}>} [images] attached to them
   * @param {string[]} [replied] the questions answered in the chat instead
   * @returns {string}
   */
  function resolvedQuestionHtml(answers, images = [], replied = []) {
    const pairsHtml = Object.entries(answers).map(([question, answer]) => {
      const { text, imagesHtml } = answerParts(answer, images);
      return `<div class="chat-qa-pair${text.includes('\n') ? ' long' : ''}">
        <span class="chat-qa-question">${escapeHtml(question)}</span>
        ${text ? `<span class="chat-qa-answer">${escapeHtml(text)}</span>` : ''}
      </div>${imagesHtml}`;
    }).join('') + replied.map(question => `<div class="chat-qa-pair">
        <span class="chat-qa-question">${escapeHtml(question)}</span>
        <span class="chat-qa-answer in-chat">${escapeHtml(t('chat.repliedInChat'))}</span>
      </div>`).join('');
    return `
      <div class="chat-question-header resolved">
        <div class="chat-perm-icon">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
        </div>
        <span>${escapeHtml(t('chat.questionAnswered') || 'Answered')}</span>
      </div>
      <div class="chat-qa-summary">${pairsHtml}</div>
    `;
  }

  /** Questions the user turned down, or that a stop left open. */
  function unansweredQuestionHtml(questions) {
    return `
      <div class="chat-question-header resolved">
        <span>${escapeHtml(t('chat.questionUnanswered'))}</span>
      </div>
      <div class="chat-qa-summary">${questions.map(question => `<div class="chat-qa-pair"><span class="chat-qa-question">${escapeHtml(question)}</span></div>`).join('')}</div>
    `;
  }

  /** The images attached in each card waiting for an answer (chat/questionImages.js). */
  const questionImages = new WeakMap();

  function takeImages(card, groups, activeGroup) {
    questionImages.set(card, createQuestionImages({
      card,
      groups: [...groups],
      activeGroup,
      onDrop: () => chatView.classList.remove('chat-dragover'),
    }));
  }

  /** Every image of a card, whichever of its fields it was attached in. */
  const attachedImages = (card) => questionImages.get(card)?.all() || [];

  /** The field a permission, action or plan card is being answered in, if any. */
  const openReplyField = (card) => [...card.querySelectorAll('.chat-reply-field')]
    .filter((field) => !field.parentElement.style.display).pop();

  /** What goes with the answer over IPC: nothing at all without images. */
  const imagesPayload = (images) => (images.length
    ? { images: images.map(({ base64, mediaType }) => ({ base64, mediaType })) }
    : {});

  /**
   * Run a card's button once the images just pasted have been read.
   * A second press meanwhile does nothing.
   */
  function whenImagesRead(card, action) {
    const reading = questionImages.get(card)?.ready();
    if (!reading) { action(card); return; }
    if (card.dataset.readingImages) return;
    card.dataset.readingImages = '1';
    reading.then(() => {
      delete card.dataset.readingImages;
      // Settled from another surface in the meantime
      if (!destroyed && !card.classList.contains('resolved')) action(card);
    });
  }

  /**
   * Collect the answer from the currently visible question group
   */
  function collectCurrentAnswer(card) {
    const questions = JSON.parse(card.dataset.questions || '[]');
    const step = parseInt(card.dataset.currentStep, 10);
    const group = card.querySelector(`.chat-question-group[data-step="${step}"]`);
    if (!group || !questions[step]) return null;

    const q = questions[step];
    const selected = group.querySelectorAll('.chat-question-option.selected');
    const customInput = group.querySelector('.chat-question-custom-input');
    const attached = questionImages.get(card);
    const count = attached?.count(step) || 0;
    const notes = cardMedia.notesOf(group);

    let answer = '';
    if (customInput && customInput.value.trim()) {
      answer = customInput.value.trim();
    } else if (selected.length > 0) {
      answer = Array.from(selected).map(s => s.dataset.label).join(', ');
    } else if (!count && !notes) {
      answer = q.options[0]?.label || '';
    }
    // Images and notes alone are an answer: nothing was picked in the user's name
    answer = [answer, notes].filter(Boolean).join('\n\n');
    return { question: q.question, answer: count ? tagAnswer(answer, attached.countBefore(step), count) : answer };
  }

  /**
   * Advance to the next question in a multi-step question card
   */
  function handleQuestionNext(card) {
    if (card) whenImagesRead(card, showNextQuestion);
  }

  function showNextQuestion(card) {
    const questions = JSON.parse(card.dataset.questions || '[]');
    const currentStep = parseInt(card.dataset.currentStep, 10);
    const totalSteps = questions.length;
    const collected = JSON.parse(card.dataset.collectedAnswers || '{}');

    // Save current answer
    const result = collectCurrentAnswer(card);
    if (result) collected[result.question] = result.answer;
    card.dataset.collectedAnswers = JSON.stringify(collected);

    // Transition: hide current, show next
    const currentGroup = card.querySelector(`.chat-question-group[data-step="${currentStep}"]`);
    const nextStep = currentStep + 1;
    const nextGroup = card.querySelector(`.chat-question-group[data-step="${nextStep}"]`);

    if (currentGroup) currentGroup.classList.remove('active');
    if (nextGroup) nextGroup.classList.add('active');

    card.dataset.currentStep = String(nextStep);

    // Update step counter
    const stepEl = card.querySelector('.chat-question-step');
    if (stepEl) stepEl.textContent = `${nextStep + 1} / ${totalSteps}`;

    // Update button for last step
    const btn = card.querySelector('.chat-question-submit');
    if (nextStep >= totalSteps - 1) {
      btn.dataset.action = 'submit';
      btn.textContent = t('chat.submit') || 'Submit';
    }

    scrollToBottom();
  }

  function handleQuestionSubmit(card) {
    if (card) whenImagesRead(card, submitQuestionCard);
  }

  function submitQuestionCard(card) {
    const requestId = card.dataset.requestId;
    const questionsData = JSON.parse(card.dataset.questions || '[]');
    const answers = JSON.parse(card.dataset.collectedAnswers || '{}');

    // Collect the current (last) question's answer
    const result = collectCurrentAnswer(card);
    if (result) answers[result.question] = result.answer;
    const images = attachedImages(card);

    // A question the app's quit cut off: its tool call is over, so the answer
    // goes out as a message, drawn as the answered card in the card's place.
    if (isRestoredRequest(requestId)) {
      card.remove();
      settleRestoredQuestion();
      sendAsTyped(interruptedAnswerText(answers), { images });
      return;
    }

    // Collapse card into compact answered summary showing each Q&A pair
    card.classList.add('resolved');
    card.innerHTML = resolvedQuestionHtml(answers, images);

    _respondPermission({
      requestId,
      result: {
        behavior: 'allow',
        updatedInput: { questions: questionsData, answers }
      },
      ...imagesPayload(images)
    }).then((accepted) => {
      if (!accepted) { markCardStale(card); return; }
      // Reset status — SDK will continue processing
      setStatus('thinking', t('chat.thinking'));
    });
  }

  // ── DOM helpers ──

  function appendUserMessage(text, images = [], mentions = [], queued = false, originalText = null, uuid = null) {
    const welcome = messagesEl.querySelector('.chat-welcome');
    if (welcome) welcome.remove();
    // The answer to a question the app's quit cut off: the card it answers.
    // Never a message another session sent, whatever it quotes.
    const answered = !parseMessages(text) && !parseReports(text) && parseAnswerText(text);
    if (answered) {
      const card = document.createElement('div');
      card.className = 'chat-question-card resolved';
      card.dataset.serializable = '1';
      card.innerHTML = resolvedQuestionHtml(answered, images);
      messagesEl.appendChild(card);
      scrollToBottom();
      return;
    }
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-user';
    el.dataset.serializable = '1';
    if (queued) el.classList.add('queued');
    if (uuid) el.dataset.userMessageUuid = uuid;
    let html = '';
    if (originalText) {
      html += `<span class="chat-msg-enhanced-badge" title="${escapeHtml(originalText)}">${escapeHtml(t('settings.promptEnhanced') || 'Enhanced')}</span>`;
    }
    if (mentions.length > 0) {
      html += `<div class="chat-msg-mentions">${mentions.map(m => {
        const tagColorRaw = (m.type === 'project' && m.data?.color) ? m.data.color : '';
        const tagColor = sanitizeColor(tagColorRaw);
        const tagStyle = tagColor ? ` style="--chip-color: ${tagColor}"` : '';
        return `<span class="chat-msg-mention-tag${tagColor ? ' has-project-color' : ''}"${tagStyle}>${m.icon}<span>${escapeHtml(m.label)}</span></span>`;
      }).join('')}</div>`;
    }
    if (images.length > 0) {
      html += `<div class="chat-msg-images">${images.map(img =>
        `<img src="${img.dataUrl}" alt="${escapeHtml(img.name || 'image')}" class="chat-msg-image" />`
      ).join('')}</div>`;
    }
    if (originalText) {
      html += `<div class="chat-msg-original" style="display:none"><div class="chat-msg-original-label">${escapeHtml(t('settings.originalPrompt') || 'Original prompt')}</div><div class="chat-msg-content">${renderMarkdown(originalText)}</div></div>`;
    }
    // What another session sent this one, drawn apart from the user's prompts
    // (relayedHtml): a message, or a report to its pilot.
    const fromSession = relayedHtml(text);
    if (fromSession) {
      el.classList.add('relayed');
      html += fromSession;
    } else if (text) {
      html += `<div class="chat-msg-content">${renderMarkdown(text)}</div>`;
    }
    if (queued) {
      html += queuedMessages.lineHtml({ parked: queued === 'parked' });
      queuedMessages.track(uuid, { text: originalText || text, images: Array.isArray(images) ? images : [], mentions });
    }
    el.innerHTML = html;
    // The badge's click is delegated on messagesEl, not bound here: this entry
    // is marked serializable, so a listener on the badge would not survive the
    // pruner rebuilding it from `outerHTML`.
    // Add rewind button for live sessions (undo file changes from this point)
    if (uuid && sessionId && !queued) {
      const rewindBtn = document.createElement('button');
      rewindBtn.className = 'chat-msg-rewind-btn';
      rewindBtn.title = t('chat.rewindFiles') || 'Rewind files to here';
      rewindBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>';
      el.appendChild(rewindBtn);
    }
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  /**
   * Codes the CLI describes better than we can.
   *
   * One code covers several walls — `rate_limit` is the 429 for a five-hour
   * limit, a weekly limit and a spend cap alike — and only the CLI's own
   * sentence says which one was hit and when it lifts: "You've hit your
   * individual spend limit · run /usage-credits to ask your admin for a higher
   * limit · your session limit resets 3:10pm". Our phrasing for that code
   * ("wait a moment before sending another message") is advice that does
   * nothing for a spend cap, and it hid the reset time and the way out.
   */
  const CLI_WORDED_ERROR_CODES = ['rate_limit', 'billing_error', 'account_on_hold'];

  /**
   * The sentence shown for an API failure code. The transcript records the same
   * codes as the live stream, so a resumed conversation reads exactly like the
   * turn did — with the CLI's own wording kept for codes we have no phrasing
   * for, and for the ones it words better.
   *
   * @param {string} code - `rate_limit`, `server_error`, ...
   * @param {string} [recorded] - What the CLI said
   * @returns {string}
   */
  function errorTextForCode(code, recorded = '') {
    const errorMessages = {
      rate_limit: t('chat.errorRateLimit'),
      billing_error: t('chat.errorBilling'),
      // A remote CLI runs on its host's own login: "run claude in a
      // terminal" would send the user to a local one, which logs in here.
      authentication_failed: remoteChat.isRemote
        ? t('ssh.chat.errorAuth', { host: remoteChat.hostLabel() })
        : t('chat.errorAuth'),
      invalid_request: t('chat.errorInvalidRequest'),
      max_output_tokens: t('chat.errorMaxTokens'),
      server_error: t('chat.errorServer'),
      overloaded: t('chat.errorServer'),
    };
    const said = (recorded || '').trim();
    if (said && CLI_WORDED_ERROR_CODES.includes(code)) return said;
    return errorMessages[code] || said || t('chat.errorOccurred');
  }

  /**
   * @param {string} text
   * @param {{label: string, onClick: Function}} [action] - a way out offered
   *   next to the message, for failures the user can actually do something
   *   about
   * @returns {HTMLElement}
   */
  function appendError(text, action = null) {
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-error';
    el.innerHTML = `<div class="chat-error-content">${escapeHtml(text)}</div>`;
    if (action) attachErrorAction(el, action);
    messagesEl.appendChild(el);
    scrollToBottom();
    // Every banner is a failure the user has to see, and the transcript is
    // only on screen while this tab is. Mid-turn the flag waits for the turn
    // to end; outside one (a send refused before it started) it shows now.
    turnFailed = true;
    if (!isStreaming) setStatus('error', t('chat.statusError'));
    return el;
  }

  /** @param {HTMLElement} el @param {{label: string, onClick: Function}} action */
  function attachErrorAction(el, action) {
    const btn = document.createElement('button');
    btn.className = 'chat-error-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      Promise.resolve(action.onClick()).finally(() => { btn.disabled = false; });
    });
    el.appendChild(btn);
  }

  /**
   * The limit banner, with its way out.
   *
   * A limit reaches the transcript twice: the CLI answers the turn with an
   * assistant message tagged `rate_limit`, whose own sentence we print because
   * it is the only thing naming which limit was hit and when it lifts, and the
   * main process then raises that same sentence again as an account limit so
   * the switch can be offered. Two identical walls were printed, the button
   * under the second. Reuse the line already sitting there when it says the
   * same thing and just give it the button.
   *
   * @param {string} text
   * @param {{label: string, onClick: Function}} action
   * @returns {HTMLElement}
   */
  function appendLimitError(text, action) {
    const last = messagesEl.lastElementChild;
    if (last
      && last.classList.contains('chat-msg-error')
      && !last.querySelector('.chat-error-action')
      && (last.querySelector('.chat-error-content')?.textContent || '').trim() === (text || '').trim()) {
      attachErrorAction(last, action);
      scrollToBottom();
      return last;
    }
    return appendError(text, action);
  }

  /**
   * One transcript line per (re)start naming what the session runs on. The
   * footer says the same, but the transcript is what gets read back later,
   * and what an export keeps. The CLI introduces itself again at every turn:
   * only the first time counts.
   */
  let introducedSession = null;
  function appendSessionModelNotice() {
    if (introducedSession === sessionId) return;
    introducedSession = sessionId;
    const models = allCatalogModels();
    const row = (model && matchModel(models, model)) || matchModel(models, selectedModel);
    const parts = [row ? row.displayName : (model || selectedModel || '')];
    if (availableEfforts().length) parts.push(t('chat.effortPart', { effort: currentEffortLabel() }));
    parts.push(t('chat.modePart', { mode: modeInfo(selectedMode).label }));
    appendSystemNotice(t('chat.sessionStarted', { details: parts.join(' · ') }), 'model');
  }

  function appendInterruptedMarker() {
    const marker = document.createElement('div');
    marker.className = 'chat-interrupted-marker';
    marker.innerHTML = `<span class="chat-interrupted-label">[${escapeHtml(t('chat.interrupted'))}]</span>`;
    messagesEl.appendChild(marker);
    scrollToBottom();
  }

  /** The notice element, built but not placed — replay inserts it into a fragment. */
  function buildSystemNotice(text, icon = 'info') {
    const icons = {
      info: '&#8505;',      // ℹ
      compact: '&#9879;',   // ⚗
      clear: '&#10227;',    // ↻
      command: '&#9889;',   // ⚡
      model: '&#10022;',    // ✦
      handoff: '&#8644;',   // ⇄
      warning: '&#9888;',   // ⚠
    };
    // /compact's output lists every hook it ran, each with its whole command
    // line: fold that under one summary line (live and replayed alike)
    if (icon === 'command') {
      const report = parseCompactReport(text);
      if (report) return buildCompactReport(report, { t, escapeHtml, icon: icons.command });
    }
    const el = document.createElement('div');
    el.className = icon === 'warning' ? 'chat-system-notice warning' : 'chat-system-notice';
    el.innerHTML = `<span class="chat-system-notice-icon">${icons[icon] || icons.info}</span><span class="chat-system-notice-text">${escapeHtml(text)}</span>`;
    return el;
  }

  function appendSystemNotice(text, icon = 'info') {
    messagesEl.appendChild(buildSystemNotice(text, icon));
    scrollToBottom();
  }

  function appendThinkingIndicator() {
    removeThinkingIndicator();
    const el = document.createElement('div');
    el.className = 'chat-thinking-indicator';
    el.innerHTML = `
      <img class="chat-thinking-logo" src="assets/claude-mascot.svg" alt="" draggable="false" />
      <span class="chat-thinking-label">${escapeHtml(t('chat.thinking'))}</span>
    `;
    messagesEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  function removeThinkingIndicator() {
    const indicator = messagesEl.querySelector('.chat-thinking-indicator');
    if (indicator) indicator.remove();
  }

  function appendCompactingIndicator() {
    removeCompactingIndicator();
    removeThinkingIndicator();
    const el = document.createElement('div');
    el.className = 'chat-compacting-indicator';
    el.innerHTML = `
      <span class="chat-compacting-icon">&#9879;</span>
      <span class="chat-compacting-label">${escapeHtml(t('chat.compacting') || 'Compacting conversation...')}</span>
    `;
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  function removeCompactingIndicator() {
    const indicator = messagesEl.querySelector('.chat-compacting-indicator');
    if (indicator) indicator.remove();
  }

  let _streamCache = null;

  function startStreamBlock() {
    removeThinkingIndicator();
    // Cancel any pending RAF from a previous block to avoid stale renders
    if (_streamRafId) { cancelAnimationFrame(_streamRafId); _streamRafId = null; }
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg-assistant';
    el.innerHTML = `<div class="chat-msg-content"><span class="chat-cursor"></span></div>`;
    messagesEl.appendChild(el);
    scrollToBottom();
    currentStreamEl = el.querySelector('.chat-msg-content');
    currentStreamText = '';
    _streamCache = MarkdownRenderer.createStreamCache();
    currentAssistantMsgEl = el;
    superseded.noteEntry('text', el);
    return el;
  }

  let _streamRafId = null;
  function appendStreamDelta(text) {
    currentStreamText += text;
    if (currentStreamEl && !_streamRafId) {
      _streamRafId = requestAnimationFrame(() => {
        _streamRafId = null;
        if (currentStreamEl) {
          // Use incremental rendering: only re-render the last block
          MarkdownRenderer.renderIncremental(currentStreamText, currentStreamEl, _streamCache);
          scrollToBottom();
        }
      });
    }
  }

  const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp']);
  const IMG_PATH_RE = /([A-Za-z]:[\\\/][^\s"'<>|?*\x00-\x1f\n\r]+|\/[^\s"'<>|?*\x00-\x1f\n\r]+)\.([a-zA-Z]{2,5})(?=[\s,;:!?)"'\]]|$)/g;

  function injectInlineImages(container) {
    if (peer) return;
    const text = container.textContent;
    const paths = [];
    const seen = new Set();
    IMG_PATH_RE.lastIndex = 0;
    let m;
    while ((m = IMG_PATH_RE.exec(text)) !== null) {
      const ext = m[2].toLowerCase();
      if (IMG_EXTS.has(ext)) {
        const fullPath = m[0].replace(/[.,;:!?]$/, '');
        if (!seen.has(fullPath)) { seen.add(fullPath); paths.push(fullPath); }
      }
    }
    if (paths.length === 0) return;
    const wrap = document.createElement('div');
    wrap.className = 'chat-inline-images';
    paths.forEach(p => {
      const fileUrl = projectFs.fileUrl(p.replace(/^\/\//, '/'), { fresh: true });
      const imgWrap = document.createElement('div');
      imgWrap.className = 'chat-inline-img-wrap';
      // No `onerror` here: the capturing 'error' listener on messagesEl owns
      // it, because a property does not survive the pruner's rebuild.
      imgWrap.innerHTML = `<img src="${escapeHtml(fileUrl)}" class="chat-inline-img" alt="${escapeHtml(p)}" loading="lazy">`;
      wrap.appendChild(imgWrap);
    });
    container.appendChild(wrap);
  }

  function finalizeStreamBlock() {
    // Cancel any pending incremental render RAF
    if (_streamRafId) { cancelAnimationFrame(_streamRafId); _streamRafId = null; }
    if (currentStreamEl && currentStreamText) {
      // Full re-render on finalization for consistency (no stable/active split)
      try {
        const rendered = renderMarkdown(currentStreamText);
        currentStreamEl.innerHTML = rendered;
      } catch (err) {
        console.error('[ChatView] Markdown render failed on finalize:', err.message);
        currentStreamEl.innerHTML = `<pre style="white-space:pre-wrap;word-break:break-word">${escapeHtml(currentStreamText)}</pre>`;
      }
      injectInlineImages(currentStreamEl);
      MarkdownRenderer.postProcess(currentStreamEl);
      // Finalization is the first moment the block is settled: harvesting any
      // earlier would capture a truncated ```html page mid-stream.
      harvestArtifacts(currentStreamEl);
    }
    if (currentStreamText) conversationHistory.push({ role: 'assistant', content: currentStreamText });
    // Marked here rather than at `startStreamBlock`: while it streams the block
    // is held in `currentStreamEl` and written to on every delta, and flattening
    // something still being written to would drop the rest of the answer.
    if (currentStreamEl) currentStreamEl.closest('.chat-msg')?.setAttribute('data-serializable', '1');
    currentStreamEl = null;
    currentStreamText = '';
    _streamCache = null;
  }

  function applyToolColor(el, toolName) {
    const colors = getSetting('agentColors') || {};
    let color = colors[toolName];
    // For MCP tools like "mcp__server__tool", match by server name prefix
    if (!color && toolName.startsWith('mcp__')) {
      const serverName = toolName.split('__')[1];
      color = colors[serverName];
    }
    if (color) {
      const r = parseInt(color.slice(1, 3), 16);
      const g = parseInt(color.slice(3, 5), 16);
      const b = parseInt(color.slice(5, 7), 16);
      el.style.setProperty('--accent-color', color);
      el.style.setProperty('--accent-color-rgb', `${r}, ${g}, ${b}`);
    }
  }

  // ── Tool group helpers ──

  function _makeToolCard(toolName, truncated) {
    const el = document.createElement('div');
    el.className = 'chat-tool-card';
    el.dataset.toolName = toolName;
    el.title = toolName;
    el.innerHTML = `
      <div class="chat-tool-icon">${getToolIcon(toolName)}</div>
      <div class="chat-tool-info">
        <span class="chat-tool-name">${formatToolName(toolName)}</span>
        <span class="chat-tool-detail">${truncated ? escapeHtml(truncated) : ''}</span>
      </div>
      <div class="chat-tool-status running"><div class="chat-tool-spinner"></div></div>
    `;
    applyToolColor(el, toolName);
    return el;
  }

  function _makeToolGroup(toolName) {
    const group = document.createElement('div');
    group.className = 'chat-tool-group';
    group.dataset.toolName = toolName;
    group.title = toolName;
    group.innerHTML = `
      <div class="chat-tool-group-header">
        <div class="chat-tool-icon">${getToolIcon(toolName)}</div>
        <div class="chat-tool-info">
          <span class="chat-tool-name">${formatToolName(toolName)}</span>
          <span class="chat-tool-group-badge">×2</span>
        </div>
        <div class="chat-tool-group-status running"><div class="chat-tool-spinner"></div></div>
        <div class="chat-tool-group-chevron">▸</div>
      </div>
      <div class="chat-tool-group-items"></div>
    `;
    applyToolColor(group, toolName);
    return group;
  }

  function setToolGroupOpen(group, open) {
    group.classList.toggle('open', open);
    const chevron = group.querySelector('.chat-tool-group-chevron');
    if (chevron) chevron.textContent = open ? '▾' : '▸';
  }

  function _updateGroupBadge(group) {
    const count = group.querySelector('.chat-tool-group-items').childElementCount;
    const badge = group.querySelector('.chat-tool-group-badge');
    if (badge) badge.textContent = `×${count}`;
  }

  function appendToolCard(toolName, detail) {
    const truncated = detail && detail.length > 80 ? '...' + detail.slice(-77) : (detail || '');
    const last = messagesEl.lastElementChild;
    // A message to another session is a message of its own, never one of "×3".
    const groupable = !/__tab_send$/.test(toolName || '');

    // Add to existing group for same tool
    if (groupable && last?.classList.contains('chat-tool-group') && last.dataset.toolName === toolName) {
      const card = _makeToolCard(toolName, truncated);
      last.querySelector('.chat-tool-group-items').appendChild(card);
      _updateGroupBadge(last);
      syncGroupStatus(last);
      scrollToBottom();
      return card;
    }

    // Convert previous lone card + new card into a group
    if (groupable && last?.classList.contains('chat-tool-card') &&
        !last.classList.contains('history') &&
        last.dataset.toolName === toolName) {
      const group = _makeToolGroup(toolName);
      const items = group.querySelector('.chat-tool-group-items');
      last.replaceWith(group);
      items.appendChild(last);
      readImages.keepShown(last);
      const card = _makeToolCard(toolName, truncated);
      items.appendChild(card);
      _updateGroupBadge(group);
      syncGroupStatus(group);
      scrollToBottom();
      return card;
    }

    // Normal lone card
    const el = _makeToolCard(toolName, truncated);
    messagesEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  /**
   * Gives a call's card its input: what it runs, and what a click opens. Told
   * twice, by the stream and by the full message, whichever comes first.
   */
  function fillToolCard(card, toolInput) {
    if (!card || !toolInput || card.dataset.toolInput) return;
    card.dataset.toolInput = JSON.stringify(toolInput);
    const name = card.dataset.toolName || card.querySelector('.chat-tool-name')?.textContent || '';
    recordFileChange(name, toolInput, card.dataset.toolUseId);
    // Custom card renderer (ScheduleWakeup, CronCreate, Worktree, Notification)
    const customHtml = renderToolCardHtml(name, toolInput);
    if (customHtml) {
      card.classList.add('chat-tool-card--custom');
      card.classList.remove('expandable');
      card.innerHTML = customHtml;
      if (name === 'ScheduleWakeup') ensureWakeupTicker();
      if (name === 'Monitor' || name === 'TaskOutput' || name === 'TaskStop') {
        ensureBgTaskSubscription();
        // Seed the store so the card shows "running" even before first result.
        const taskId = toolInput && (toolInput.task_id || toolInput.shell_id);
        if (taskId && !bgTaskStore.get(taskId)) bgTaskStore.update(taskId, {});
      }
    } else {
      card.classList.add('expandable');
      const info = getToolDisplayInfo(name, toolInput);
      const detailEl = card.querySelector('.chat-tool-detail');
      if (detailEl && info) {
        detailEl.textContent = info.length > 80 ? '...' + info.slice(-77) : info;
      }
    }
  }

  /** @param {'done'|'failed'|'refused'|'stopped'} [outcome] */
  function completeToolCard(el, outcome = 'done') {
    if (!el) return;
    // A custom card (CronCreate, ScheduleWakeup...) replaces its status pill
    // with its own markup: the group below reads this instead.
    el.dataset.toolDone = outcome;
    setToolStatus(el.querySelector('.chat-tool-status'), outcome);
    const group = el.closest('.chat-tool-group');
    if (group) syncGroupStatus(group);
  }

  /** Closes the cards no result came for, so none spins for good. */
  function settleToolCards(outcome) {
    for (const card of new Set([...toolCards.values(), ...runningTools.values()])) completeToolCard(card, outcome);
    toolCards.clear();
    runningTools.clear();
  }

  // ── Session changes tab (files modified during this session) ──
  // Only the tally lives here, so the tab badge can react the moment a tool
  // runs. The diffs come from the transcript: Claude Code writes the patch it
  // applied — exact hunks, exact line numbers — next to every edit, which beats
  // anything this component could reconstruct from old_string/new_string.
  const sessionFileTally = new Map(); // filePath -> { edits }
  // A subagent tool_use arrives twice, once streamed and once in the full
  // assistant message, so count it by id.
  const recordedToolUseIds = new Set();
  const editedBy = new Map(); // tool use id -> the file it was counted for

  // Artifacts this session produced. Session-scoped like the tally below, and
  // fed from the same recordFileChange() the tool stream already drives.
  const artifactRegistry = ArtifactService.createRegistry({
    project,
    getSessionId: () => sessionId,
    onChange: () => updateArtifactsTab(),
  });

  // Publishes waiting on their tool result, which is where the URL lives.
  // Keyed by tool_use_id; entries are consumed by resolveArtifactPublish.
  const pendingPublishes = new Map();

  /**
   * Read the file an `Artifact` call published and register it as an extract.
   * The tool takes a path and never inline content, so the content has to come
   * off disk here.
   */
  async function capturePublishedArtifact(input, url) {
    if (peer) return;
    const { fsp } = require('../../utils/fs-async');
    let source;
    try {
      // A remote chat published a file on its host; main only serves it from
      // inside the project (a temp file elsewhere is skipped like a gone one).
      const remoteFile = projectFs.toProjectUri(input.file_path, project);
      source = projectFs.isRemote(remoteFile)
        ? await projectFs.remoteFsPromises.readFile(remoteFile, 'utf8')
        : await fsp.readFile(input.file_path, 'utf8');
    } catch (e) {
      // Often a temp file that is already gone. Without content there is
      // nothing to preview, and a sourceless card would just be dead weight.
      console.warn('[ChatView] published artifact unreadable:', e.message);
      return;
    }
    artifactRegistry.add(ArtifactService.fromArtifactTool(input, source, url));
  }

  /** Pair a tool result with its pending publish and capture the artifact. */
  function resolveArtifactPublish(toolUseId, resultText) {
    const input = pendingPublishes.get(toolUseId);
    if (!input) return;
    pendingPublishes.delete(toolUseId);
    const parsed = parseResultJson(resultText || '');
    const url = parsed?.url || (String(resultText || '').match(/https?:\/\/\S+/) || [])[0] || null;
    capturePublishedArtifact(input, url);
  }

  function recordFileChange(toolName, input, toolUseId = null) {
    if (!input || !toolName) return;
    // A subagent tool_use arrives twice, once streamed and once in the full
    // assistant message — the id keeps publishes and tallies counted once.
    if (toolUseId) {
      if (recordedToolUseIds.has(toolUseId)) return;
      recordedToolUseIds.add(toolUseId);
    }

    // The `Artifact` tool publishes an .html/.md file to claude.ai. Unlike every
    // other extract this one is explicit, so it is captured from the tool call
    // rather than inferred from the transcript — and deferred until the result
    // arrives, both to pick up the published URL and to skip failed publishes.
    if (ArtifactService.isArtifactPublish(toolName, input)) {
      if (toolUseId) pendingPublishes.set(toolUseId, input);
      else capturePublishedArtifact(input, null);
      return;
    }

    // A `Write` authors a complete file, which is an artifact in its own right.
    // `Edit`/`MultiEdit` only amend an existing one — that is what the Changes
    // tab is for, and mirroring them here would just duplicate it.
    const fileArtifact = ArtifactService.fromFileTool(toolName, input);
    if (fileArtifact) artifactRegistry.add(fileArtifact);

    let path = null;
    switch (toolName) {
      case 'Write':
      case 'Edit':
      case 'MultiEdit':
        path = input.file_path || null;
        break;
      case 'NotebookEdit':
        path = input.notebook_path || input.file_path || null;
        break;
      default:
        return;
    }
    if (!path) return;
    const cur = sessionFileTally.get(path) || { edits: 0 };
    cur.edits += 1;
    sessionFileTally.set(path, cur);
    if (toolUseId) editedBy.set(toolUseId, path);
    // The transcript now has one more edit than we last read.
    liveChangesStale = true;
    updateChangesTab();
  }

  /**
   * An edit that went through is in the transcript only now: a panel on screen
   * while Claude works read it when the edit was asked for, a moment too early,
   * and kept showing the file without it. Left a beat for the CLI to write it.
   */
  const CHANGES_REREAD_MS = 300;
  let changesRereadTimer = null;
  function settleFileChange(toolUseId) {
    if (!editedBy.delete(toolUseId)) return;
    liveChangesStale = true;
    if (changesPanelEl.hidden) return;
    clearTimeout(changesRereadTimer);
    changesRereadTimer = setTimeout(updateChangesTab, CHANGES_REREAD_MS);
  }

  /** An edit that did not go through changed nothing: it was counted as it was asked for. */
  function forgetFileChange(toolUseId) {
    const path = editedBy.get(toolUseId);
    if (!path) return;
    editedBy.delete(toolUseId);
    const cur = sessionFileTally.get(path);
    if (cur && --cur.edits <= 0) sessionFileTally.delete(path);
    updateChangesTab();
  }

  /**
   * Badge only. Kept separate from updateChangesTab because the transcript read
   * refreshes the count, and repainting the panel from there would collapse a
   * diff the reader has open.
   */
  function _updateChangesBadge() {
    // The tally reveals the tab the instant a tool runs; the transcript count
    // supersedes it once read, so the badge and the panel agree.
    const count = liveFileCount == null
      ? sessionFileTally.size
      : Math.max(liveFileCount, sessionFileTally.size);
    if (count > 0 && tabbarEl.hidden) tabbarEl.hidden = false;
    if (changesBadgeEl) {
      changesBadgeEl.textContent = String(count);
      changesBadgeEl.hidden = count === 0;
    }
  }

  function updateChangesTab() {
    _updateChangesBadge();
    // Re-render live only while the panel shows this session — repainting it
    // under someone reading a past session would collapse their open diffs.
    if (!changesPanelEl.hidden) repaintChangesPanel();
  }

  function switchChatTab(tab) {
    activeChatTab = tab;
    tabbarEl.querySelectorAll('.chat-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    messagesEl.hidden = tab !== 'conversation';
    // Claude's task bar sits on the composer, so it goes with it.
    inputAreaEl.hidden = tab !== 'conversation';
    if (todoWidgetEl) todoWidgetEl.hidden = tab !== 'conversation';
    changesPanelEl.hidden = tab !== 'changes';
    gitPanelEl.hidden = tab !== 'git';
    ticketsPanelEl.hidden = tab !== 'tickets';
    artifactsPanelEl.hidden = tab !== 'artifacts';
    if (tab === 'git') gitTab.show();
    else gitTab.hide();
    if (tab === 'tickets') ticketsTab.show();
    else ticketsTab.hide();
    if (tab === 'changes') repaintChangesPanel();
    if (tab === 'artifacts') renderArtifactsPanel();
  }

  // ── This session's changes ──
  // Claude Code appends each edit's patch to the transcript as it runs, so this
  // panel is just "the transcript of the session I am in", re-read when the
  // tally says there is something new. Browsing *other* sessions belongs in the
  // Files screen, where a tree gives it somewhere to land.
  let changesSourceEntries = null; // Map<path, entry>
  let changesSourceLoading = false;
  let liveChangesStale = true;     // an edit landed since we last read the file
  // File count once the transcript has been read. The tally is only what we
  // watched go by, and replayed history is capped, so the two disagree on a
  // long resumed session — the transcript is the one to believe.
  let liveFileCount = null;
  let changesDiffMode = getSetting('filesDiffMode') === 'split' ? 'split' : 'unified';
  // Comments left on the diffs, sent as one message (chat/diffComments.js)
  const diffComments = createDiffComments({
    panelEl: changesPanelEl,
    shortPath: (path) => (remoteChat.isRemote ? require('../../../shared/remote-path').toPosix(path) : projectRelative(path, lastStartOpts?.cwd || project?.path)),
    send: (text) => {
      switchChatTab('conversation');
      sendAsTyped(text);
    },
  });

  function _changesEntries() {
    return changesSourceEntries || new Map();
  }

  /**
   * Re-read this session's transcript. `force` skips the staleness check.
   */
  async function _loadChangesFor({ force = false } = {}) {
    // sdkSessionId is the live truth once the SDK has started. Before that — a
    // resumed tab whose history is on screen but whose query has not begun —
    // the transcript we replayed is the one to read.
    const targetId = sdkSessionId || resumeSessionId;
    if (!targetId) {
      // No transcript to read yet (the SDK has not handed us a session id).
      // Clearing the flag matters: renderChangesPanel re-renders on the way
      // out, and a flag left set turns that into an endless render loop.
      changesSourceEntries = changesSourceEntries || new Map();
      liveChangesStale = false;
      return;
    }
    if (!force && !liveChangesStale && changesSourceEntries) return;

    changesSourceLoading = true;
    // Cleared up front, not on success: a read that fails must not leave the
    // panel asking for the same file on every repaint. The next edit re-arms it.
    liveChangesStale = false;
    try {
      const res = await api.claude.sessionChanges({ projectPath: project.path, sessionId: targetId });
      const files = (res && res.success ? res.files : []);
      liveFileCount = files.length;
      _updateChangesBadge();
      changesSourceEntries = new Map(files.map(f => [f.path, f]));
    } catch {
      if (!changesSourceEntries) changesSourceEntries = new Map();
    } finally {
      changesSourceLoading = false;
    }
  }

  /**
   * Redraw the panel without taking anything from its reader: the diffs they
   * opened, where they were, and the comment they are typing. Claude editing
   * another file used to close every diff under them.
   */
  function repaintChangesPanel() {
    const expanded = [...changesPanelEl.querySelectorAll('.chat-change-item.expanded')]
      .map(el => [el.dataset.path, el.dataset.diffMode]);
    const top = changesPanelEl.scrollTop;
    const typing = diffComments.focused();
    renderChangesPanel();
    for (const [path, mode] of expanded) {
      const el = changesPanelEl.querySelector(`.chat-change-item[data-path="${CSS.escape(path)}"]`);
      if (el) toggleFileDiff(el, mode);
    }
    changesPanelEl.scrollTop = top;
    diffComments.refocus(typing);
  }

  function renderChangesPanel() {
    // Entering the tab after an edit landed: re-read the transcript, then
    // repaint. The tally already moved the badge, so this is never a blocker.
    if (liveChangesStale && !changesSourceLoading) {
      _loadChangesFor().then(() => {
        if (!changesPanelEl.hidden) repaintChangesPanel();
      });
    }

    if (changesSourceLoading && !changesSourceEntries) {
      changesPanelEl.innerHTML = `<div class="chat-changes-empty">${escapeHtml(t('common.loading') || 'Loading...')}</div>`;
      return;
    }

    const files = [...(_changesEntries().entries())];
    if (!files.length) {
      changesPanelEl.innerHTML = `<div class="chat-changes-empty">${escapeHtml(t('chat.noChangesYet') || 'No files modified yet.')}</div>`;
      return;
    }
    files.sort((a, b) => (b[1].additions + b[1].deletions) - (a[1].additions + a[1].deletions));
    let totalAdd = 0, totalDel = 0;
    const rows = files.map(([path, s]) => {
      totalAdd += s.additions; totalDel += s.deletions;
      const base = path.split(/[\\/]/).pop();
      const dir = path.slice(0, path.length - base.length);
      return `
        <div class="chat-change-item" data-path="${escapeHtml(path)}">
          <div class="chat-change-row" role="button" tabindex="0" title="${escapeHtml(path)}">
            <svg class="chat-change-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>
            <div class="chat-change-file">
              <span class="chat-change-base">${escapeHtml(base)}</span>
              <span class="chat-change-dir">${escapeHtml(dir)}</span>
            </div>
            <div class="chat-change-stats">
              ${s.edits > 1 ? `<span class="chat-change-edits">${s.edits}×</span>` : ''}
              <span class="chat-change-add">+${s.additions}</span>
              <span class="chat-change-del">-${s.deletions}</span>
              <button class="chat-change-current" title="${escapeHtml(t('chat.diffVsCurrent') || 'Compare with the file on disk')}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 1-9 9 9 9 0 0 1-7.35-3.82"/><path d="M3 12a9 9 0 0 1 9-9 9 9 0 0 1 7.35 3.82"/><polyline points="21 3 19.35 6.82 15.5 6"/><polyline points="3 21 4.65 17.18 8.5 18"/></svg>
              </button>
              <button class="chat-change-open" title="${escapeHtml(t('chat.openFile') || 'Open file')}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
              </button>
            </div>
          </div>
          <div class="chat-change-diff" hidden></div>
        </div>`;
    }).join('');
    const fileLabel = files.length > 1
      ? (t('chat.filesChanged') || 'files changed')
      : (t('chat.fileChanged') || 'file changed');
    changesPanelEl.innerHTML = `
      <div class="chat-changes-summary">
        <span class="chat-changes-count">${files.length} ${escapeHtml(fileLabel)}</span>
        <span class="chat-changes-totals">
          <span class="chat-change-add">+${totalAdd}</span>
          <span class="chat-change-del">-${totalDel}</span>
          <button class="chat-changes-split" title="${escapeHtml(t('files.toggleSplit'))}">
            ${changesDiffMode === 'split'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="1"/><line x1="12" y1="4" x2="12" y2="20"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="1"/><line x1="3" y1="12" x2="21" y2="12"/></svg>'}
          </button>
        </span>
      </div>
      <div class="chat-changes-hint">${escapeHtml(t('chat.reviewHint'))}</div>
      <div class="chat-changes-list">${rows}</div>
    `;
    diffComments.drawBar();
  }

  tabbarEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.chat-tab');
    if (btn) switchChatTab(btn.dataset.tab);
  });

  /**
   * Expand or collapse a file's diff. The rows are built on expand and dropped
   * on collapse: a session can touch dozens of files, and keeping every diff
   * mounted is exactly the kind of DOM weight that slows the transcript down.
   */
  async function toggleFileDiff(item, mode = 'session') {
    const path = item.dataset.path;
    const diffEl = item.querySelector('.chat-change-diff');
    if (!path || !diffEl) return;

    // Clicking the same view again collapses; switching view re-renders.
    if (item.classList.contains('expanded') && item.dataset.diffMode === mode) {
      item.classList.remove('expanded');
      delete item.dataset.diffMode;
      diffEl.hidden = true;
      diffEl.innerHTML = '';
      return;
    }

    const entry = _changesEntries().get(path);
    if (!entry) return;
    item.classList.add('expanded');
    item.dataset.diffMode = mode;
    diffEl.hidden = false;

    if (mode === 'current') {
      diffEl.innerHTML = `<div class="chat-change-note">${escapeHtml(t('common.loading') || 'Loading...')}</div>`;
      const html = await _buildCurrentDiffHtml(path);
      if (item.classList.contains('expanded') && item.dataset.diffMode === mode) {
        diffEl.innerHTML = html;
        diffComments.paint(diffEl, path, mode);
      }
      return;
    }
    // The session diff needs no I/O: the patch came with the transcript.
    diffEl.innerHTML = DiffRenderer.renderPatch(entry.hunks, { filePath: path, mode: changesDiffMode, comments: true });
    diffComments.paint(diffEl, path, mode);
  }

  /**
   * The file's uncommitted diff, as git sees it right now. The session hunks
   * say what the agent wrote at the time; this says what survived — an edit
   * since reverted or overwritten shows up nowhere here.
   */
  async function _buildCurrentDiffHtml(filePath) {
    let diff;
    try {
      diff = await api.git.fileDiff({ projectPath: project.path, filePath });
    } catch (e) {
      diff = { error: true, message: e.message };
    }
    if (!diff || diff.error) {
      const msg = (diff && diff.message) || t('chat.noDiffAvailable') || 'No diff available.';
      return `<div class="chat-change-note">${escapeHtml(msg)}</div>`;
    }
    if (typeof diff !== 'string' || !diff.trim()) {
      return `<div class="chat-change-note">${escapeHtml(t('chat.diffNoCurrentChanges') || 'No uncommitted changes for this file.')}</div>`;
    }
    // Reshape git's textual output into the same hunks DiffRenderer draws, so
    // both readings of a file look alike.
    return DiffRenderer.renderPatch(_parseUnifiedDiff(diff), { filePath, mode: changesDiffMode, comments: true });
  }

  /** Textual unified diff -> structuredPatch-shaped hunks. */
  function _parseUnifiedDiff(diff) {
    const hunks = [];
    let current = null;
    for (const line of diff.split('\n')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (header) {
        current = {
          oldStart: Number(header[1]), oldLines: Number(header[2] ?? 1),
          newStart: Number(header[3]), newLines: Number(header[4] ?? 1),
          lines: [],
        };
        hunks.push(current);
        continue;
      }
      if (!current) continue; // file headers before the first hunk
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      if (line[0] === '+' || line[0] === '-' || line[0] === ' ') current.lines.push(line);
    }
    return hunks;
  }

  changesPanelEl.addEventListener('click', (e) => {
    if (e.target.closest('.chat-changes-split')) {
      changesDiffMode = changesDiffMode === 'split' ? 'unified' : 'split';
      setSetting('filesDiffMode', changesDiffMode);
      repaintChangesPanel();
      return;
    }
    if (diffComments.onClick(e)) return;

    const item = e.target.closest('.chat-change-item');
    if (!item || !item.dataset.path) return;
    if (e.target.closest('.chat-change-open')) {
      openInEditor(item.dataset.path);
      return;
    }
    if (e.target.closest('.chat-change-current')) {
      toggleFileDiff(item, 'current');
      return;
    }
    // The file's own line only: a click in the diff selects text in it
    if (e.target.closest('.chat-change-row')) toggleFileDiff(item);
  });
  changesPanelEl.addEventListener('input', (e) => diffComments.onInput(e));

  changesPanelEl.addEventListener('keydown', (e) => {
    if (diffComments.onKeydown(e)) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.chat-change-row');
    if (!row) return;
    e.preventDefault();
    toggleFileDiff(row.closest('.chat-change-item'));
  });

  // ── Documents tab ──
  //
  // The self-contained things Claude produced in THIS conversation: an HTML
  // page, an SVG, a diagram, a long code block, a file it wrote. Detected by
  // scanning the rendered markdown (see ArtifactService), so the tab
  // repopulates itself for free when a session is resumed and the transcript is
  // replayed.
  //
  // Named "Documents" and not "Artifacts" on purpose: `Artifact` is a distinct
  // Agent SDK tool that publishes an .html/.md file to claude.ai and hands back
  // a shareable URL. Those are remote and explicit; these are local and
  // inferred, and conflating the two in the UI would be misleading.

  /**
   * Pull artifacts out of freshly rendered nodes.
   *
   * Only ever called on settled content — never mid-stream, where a half-written
   * ```html block would be captured as a truncated page.
   *
   * Deferred to idle time. Scanning a replayed transcript costs a few hundred
   * milliseconds of string building, and none of it is visible until the user
   * opens the Documents tab, so it has no business sitting on the path that
   * paints the conversation. Detached nodes still scan fine, so the transcript
   * pruner running first is harmless.
   */
  const _harvestQueue = [];
  let _harvestScheduled = false;

  function harvestArtifacts(nodes) {
    if (!nodes) return;
    _harvestQueue.push({ nodes, messageIndex: messagesEl.children.length });
    if (_harvestScheduled) return;
    _harvestScheduled = true;
    const run = () => {
      _harvestScheduled = false;
      const queued = _harvestQueue.splice(0, _harvestQueue.length);
      for (const item of queued) {
        try {
          artifactRegistry.add(ArtifactService.detect(item.nodes, { messageIndex: item.messageIndex }));
        } catch (e) {
          // Harvesting is an enhancement; it must never break the transcript.
          console.warn('[ChatView] artifact harvest failed:', e.message);
        }
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
    else setTimeout(run, 0);
  }

  function updateArtifactsTab() {
    const count = artifactRegistry.size;
    if (count > 0 && tabbarEl.hidden) tabbarEl.hidden = false;
    if (artifactsBadgeEl) {
      artifactsBadgeEl.textContent = String(count);
      artifactsBadgeEl.hidden = count === 0;
    }
    if (!artifactsPanelEl.hidden) renderArtifactsPanel();
  }

  const ARTIFACT_KIND_LABEL = {
    published: 'Published', html: 'HTML', svg: 'SVG', mermaid: 'Diagram', code: 'Code', file: 'File',
  };

  /** Left column: one row per extract, newest first. */
  function renderArtifactsPanel() {
    const artifacts = artifactRegistry.list().reverse();

    if (!artifacts.length) {
      artifactsSummaryEl.innerHTML = '';
      artifactsListEl.innerHTML = `<div class="chat-artifacts-empty">${escapeHtml(t('artifacts.emptySession') || 'No documents produced in this conversation yet.')}</div>`;
      renderArtifactPlaceholder();
      return;
    }

    const openId = artifactViewEl.dataset.artifactId || '';
    artifactsListEl.innerHTML = artifacts.map((a) => {
      const kindLabel = ARTIFACT_KIND_LABEL[a.kind] || a.kind;
      const lines = a.lines || a.source.split('\n').length;
      // A published artifact brought its own emoji and subtitle from the
      // Artifact tool; nothing else has either.
      const thumb = a.favicon
        ? `<span class="chat-artifact-favicon">${escapeHtml(a.favicon)}</span>`
        : artifactGlyph(a.kind);
      const sub = a.description
        ? `<span class="chat-artifact-card-desc">${escapeHtml(a.description)}</span>`
        : '';
      return `
        <button class="chat-artifact-card${a.id === openId ? ' active' : ''}" data-artifact-id="${escapeHtml(a.id)}" title="${escapeHtml(a.title)}">
          <span class="chat-artifact-thumb" data-kind="${escapeHtml(a.kind)}">${thumb}</span>
          <span class="chat-artifact-card-text">
            <span class="chat-artifact-card-title">${escapeHtml(a.title)}</span>
            ${sub}
            <span class="chat-artifact-card-meta">
              <span class="chat-artifact-kind">${escapeHtml(kindLabel)}</span>
              <span class="chat-artifact-dot">•</span>
              <span>${lines} ${escapeHtml(t('artifacts.lines') || 'lines')}</span>
            </span>
          </span>
        </button>`;
    }).join('');

    const label = artifacts.length > 1
      ? (t('artifacts.documentsPlural') || 'documents')
      : (t('artifacts.documentsSingular') || 'document');
    artifactsSummaryEl.innerHTML = `<span class="chat-artifacts-count">${artifacts.length} ${escapeHtml(label)}</span>`;

    // Opening the tab with nothing selected should still show something useful,
    // so preview the newest extract rather than an empty right column.
    if (!openId) openArtifact(artifacts[0].id);
  }

  function renderArtifactPlaceholder() {
    artifactHeadEl.innerHTML = '';
    artifactBodyEl.innerHTML = `<div class="chat-artifacts-empty">${escapeHtml(t('artifacts.selectPrompt') || 'Select an artifact to preview it.')}</div>`;
    artifactBodyEl.classList.remove('chat-artifact-doc');
  }

  function artifactGlyph(kind) {
    switch (kind) {
      case 'html':
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 9h20"/></svg>';
      case 'svg':
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 010 18a15 15 0 010-18"/></svg>';
      case 'mermaid':
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="5" rx="1"/><rect x="14" y="16" width="7" height="5" rx="1"/><path d="M6.5 8v6a2 2 0 002 2h5.5"/></svg>';
      case 'file':
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>';
      default:
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';
    }
  }

  // ── Artifact split-pane ──

  /**
   * Fence an artifact back into markdown and let the normal renderer display it.
   *
   * This is what keeps the viewer small: the HTML preview (with its viewport
   * toolbar), the Mermaid lazy render, the SVG sanitizer and the syntax
   * highlighter all already exist as markdown blocks. Re-rendering also
   * re-registers the ct-preview:// document, which matters because those are
   * held in a bounded LRU (src/main/ipc/preview.ipc.js) — reusing the iframe
   * from the transcript would eventually show a blank page.
   */
  function artifactAsMarkdown(artifact) {
    const langByKind = { html: 'html', svg: 'svg', mermaid: 'mermaid' };
    let lang = langByKind[artifact.kind] || artifact.lang || '';
    if (artifact.kind === 'file') lang = guessLangFromPath(artifact.title);
    // A fence has to be longer than the longest backtick run in the body.
    const longestRun = (artifact.source.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    return `${fence}${lang}\n${artifact.source}\n${fence}`;
  }

  const LANG_BY_EXT = {
    js: 'javascript', jsx: 'jsx', ts: 'typescript', tsx: 'tsx', py: 'python',
    rs: 'rust', go: 'go', java: 'java', rb: 'ruby', php: 'php', cs: 'csharp',
    cpp: 'cpp', c: 'c', lua: 'lua', sql: 'sql', sh: 'bash', json: 'json',
    yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml', css: 'css',
    scss: 'scss', md: 'markdown', html: 'html', svg: 'svg',
  };

  function guessLangFromPath(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    return LANG_BY_EXT[ext] || '';
  }

  function openArtifact(id) {
    const artifact = artifactRegistry.get(id);
    if (!artifact) return;
    artifactViewEl.dataset.artifactId = id;
    renderArtifactPane(artifact);
    // Move the selection ring without re-rendering the list, which would
    // recurse: renderArtifactsPanel() auto-opens the newest when nothing is
    // selected, and that would call back into here.
    for (const card of artifactsListEl.querySelectorAll('.chat-artifact-card')) {
      card.classList.toggle('active', card.dataset.artifactId === id);
    }
  }


  function renderArtifactPane(artifact) {
    const kindLabel = ARTIFACT_KIND_LABEL[artifact.kind] || artifact.kind;
    const canOpenInEditor = artifact.kind === 'file' && artifact.path;
    artifactHeadEl.innerHTML = `
      <div class="chat-artifact-title-row">
        <span class="chat-artifact-kind-badge" data-kind="${escapeHtml(artifact.kind)}">${escapeHtml(kindLabel)}</span>
        <span class="chat-artifact-title" title="${escapeHtml(artifact.title)}">${escapeHtml(artifact.title)}</span>
      </div>
      <div class="chat-artifact-actions">
        <button class="chat-artifact-action" data-action="copy">${escapeHtml(t('common.copy') || 'Copy')}</button>
        <button class="chat-artifact-action" data-action="save">${escapeHtml(t('artifacts.saveAs') || 'Save as...')}</button>
        ${canOpenInEditor ? `<button class="chat-artifact-action" data-action="edit">${escapeHtml(t('artifacts.openInEditor') || 'Open in editor')}</button>` : ''}
        ${artifact.url ? `<button class="chat-artifact-action" data-action="open-url">${escapeHtml(t('artifacts.openPublished') || 'Open published page')}</button>` : ''}
        ${artifact.node?.isConnected ? `<button class="chat-artifact-action" data-action="reveal">${escapeHtml(t('artifacts.jumpToMessage') || 'Go to message')}</button>` : ''}
      </div>
    `;

    // A published Markdown page IS a document — render it as one rather than
    // fencing it into a code block showing its own syntax. Everything else goes
    // through a fence so the renderer picks the right block for it.
    const isMarkdownDoc = artifact.kind === 'published' && artifact.lang === 'markdown';
    artifactBodyEl.innerHTML = renderMarkdown(isMarkdownDoc ? artifact.source : artifactAsMarkdown(artifact));
    artifactBodyEl.classList.toggle('chat-artifact-doc', isMarkdownDoc);
    MarkdownRenderer.postProcess(artifactBodyEl);
  }

  artifactsPanelEl.addEventListener('click', (e) => {
    const card = e.target.closest('.chat-artifact-card');
    if (card?.dataset.artifactId) openArtifact(card.dataset.artifactId);
  });

  artifactHeadEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('.chat-artifact-action');
    if (!btn) return;
    const artifact = artifactRegistry.get(artifactViewEl.dataset.artifactId);
    if (!artifact) return;

    switch (btn.dataset.action) {
      case 'copy':
        if (await copyText(artifact.source)) {
          require('./Toast').showToast({ message: t('common.copied') || 'Copied', type: 'success' });
        } else {
          console.warn('[ChatView] artifact copy failed');
        }
        break;
      case 'save': {
        const filePath = await api.dialog.saveFileDialog({
          title: t('artifacts.saveAs') || 'Save as...',
          defaultPath: artifact.title,
        });
        if (!filePath) break;
        const { fsp } = require('../../utils/fs-async');
        try {
          await fsp.writeFile(filePath, artifact.source, 'utf8');
          require('./Toast').showToast({ message: t('artifacts.saved') || 'Artifact saved', type: 'success' });
        } catch (err) {
          require('./Toast').showToast({ message: err.message, type: 'error' });
        }
        break;
      }
      case 'edit':
        openInEditor(artifact.path);
        break;
      case 'open-url':
        if (artifact.url) api.dialog.openExternal(artifact.url);
        break;
      case 'reveal': {
        // The transcript pruner detaches old messages, so the node can be alive
        // but unmounted. Scrolling to it would silently do nothing.
        if (!artifact.node?.isConnected) break;
        switchChatTab('conversation');
        artifact.node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        artifact.node.classList.add('chat-artifact-flash');
        setTimeout(() => artifact.node.classList.remove('chat-artifact-flash'), 1200);
        break;
      }
      default:
        break;
    }
  });

  // Drag the divider between the conversation and the artifact pane.
  // Drag the divider between the list and the preview.
  const ARTIFACT_LIST_MIN = 200;
  const ARTIFACT_VIEW_MIN = 280;
  (function setupArtifactResizer() {
    const handle = chatView.querySelector('.chat-artifacts-resizer');
    if (!handle) return;
    let startX = 0;
    let startWidth = 0;

    function onMove(e) {
      // The list is on the left, so dragging right widens it.
      const width = startWidth + (e.clientX - startX);
      const max = Math.max(ARTIFACT_LIST_MIN, artifactsPanelEl.clientWidth - ARTIFACT_VIEW_MIN);
      artifactsSideEl.style.width = `${Math.min(max, Math.max(ARTIFACT_LIST_MIN, width))}px`;
    }

    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.classList.remove('resizing-h');
    }

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      startX = e.clientX;
      startWidth = artifactsSideEl.getBoundingClientRect().width;
      document.body.classList.add('resizing-h');
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  })();

  // ── Subagent (Task tool) card ──

  function appendSubagentCard() {
    const el = document.createElement('div');
    el.className = 'chat-subagent-card';
    el.innerHTML = `
      <div class="chat-subagent-header">
        <div class="chat-subagent-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/>
            <path d="M6 21V9a9 9 0 0 0 9 9"/>
          </svg>
        </div>
        <div class="chat-subagent-info">
          <span class="chat-subagent-type">${escapeHtml(t('chat.subagentLaunching') || 'Launching agent...')}</span>
          <span class="chat-subagent-desc"></span>
        </div>
        <span class="chat-subagent-activity"></span>
        <div class="chat-subagent-status running"><div class="chat-tool-spinner"></div></div>
        <svg class="chat-subagent-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
      </div>
      <div class="chat-subagent-summary" hidden></div>
      <div class="chat-subagent-body"></div>
    `;

    // Click header to expand/collapse body
    el.querySelector('.chat-subagent-header').addEventListener('click', () => {
      if (el.classList.toggle('expanded')) subagentTools.fill(el);
    });

    messagesEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  /**
   * What a subagent card is called. A fork (`subagent_type: "fork"`, on by
   * default in SDK sessions since CLI 2.1.302) is no specialised agent but a
   * copy of this conversation, on its model and effort, so it is said as such
   * rather than shown as the bare word.
   */
  function subagentLabel(input) {
    if (input?.name) return input.name;
    if (input?.subagent_type === 'fork') return t('chat.subagentFork') || 'Fork of this conversation';
    return input?.subagent_type || 'agent';
  }

  function updateSubagentCard(el, input) {
    if (!el || !input) return;
    const typeEl = el.querySelector('.chat-subagent-type');
    const name = subagentLabel(input);
    const desc = input.description || '';
    if (typeEl) typeEl.textContent = name;
    const descEl = el.querySelector('.chat-subagent-desc');
    if (descEl && desc) descEl.textContent = desc;
  }

  function completeSubagentCard(el, stats = null, outcome = 'done') {
    if (!el) return;
    // Closed already, by its own frames or its result: a sweep has nothing to
    // say about how it ended, only a result that says it failed does.
    if (!el.classList.contains('done') || outcome === 'failed' || outcome === 'refused') {
      setToolStatus(el.querySelector('.chat-subagent-status'), outcome);
    }
    el.classList.add('done');
    // Mark all remaining mini-tools as over
    el.querySelectorAll('.sa-tool-status:not(.complete)').forEach(s => setToolStatus(s, outcome === 'done' ? 'done' : 'stopped'));
    // Clear live activity text
    const activityEl = el.querySelector('.chat-subagent-activity');
    if (activityEl) activityEl.textContent = '';
    // Render stats footer (Agent tool result: totalToolUseCount, totalDurationMs,
    // totalTokens, plus worktreeBranch / modelsUsed from SDK 0.3.226+)
    if (stats && !el.querySelector('.chat-subagent-stats')) {
      const parts = [];
      if (typeof stats.totalToolUseCount === 'number') {
        parts.push(`<span class="sa-stat"><span class="sa-stat-num">${stats.totalToolUseCount}</span> tool${stats.totalToolUseCount === 1 ? '' : 's'}</span>`);
      }
      if (typeof stats.totalDurationMs === 'number') {
        const secs = Math.round(stats.totalDurationMs / 1000);
        parts.push(`<span class="sa-stat"><span class="sa-stat-num">${escapeHtml(fmtDur(secs))}</span></span>`);
      }
      if (typeof stats.totalTokens === 'number') {
        const k = stats.totalTokens >= 1000 ? (stats.totalTokens / 1000).toFixed(1) + 'k' : String(stats.totalTokens);
        parts.push(`<span class="sa-stat"><span class="sa-stat-num">${escapeHtml(k)}</span> tokens</span>`);
      }
      // The agent ran isolated in its own git worktree — surface the branch so the
      // user knows where the work landed without digging through the transcript.
      if (stats.worktreeBranch) {
        parts.push(`<span class="sa-stat sa-stat-branch" title="${escapeHtml(stats.worktreePath || '')}"><span class="sa-stat-num">${escapeHtml(String(stats.worktreeBranch))}</span></span>`);
      }
      // More than one entry means the model was swapped mid-run (e.g. a fallback
      // after an overload), which explains an unexpected change in output quality.
      if (Array.isArray(stats.modelsUsed) && stats.modelsUsed.length > 1) {
        parts.push(`<span class="sa-stat sa-stat-swap" title="${escapeHtml(stats.modelsUsed.join(' → '))}">${escapeHtml(t('chat.subagentModelSwap') || 'model switched')}</span>`);
      }
      if (parts.length) {
        const footer = document.createElement('div');
        footer.className = 'chat-subagent-stats';
        footer.innerHTML = parts.join('');
        el.appendChild(footer);
      }
    }
  }

  /** Why an agent did not run, under its line: its card has no output to open. */
  function noteSubagentFailure(card, output) {
    const said = String(output || '').replace(/<\/?tool_use_error>/g, '').trim();
    if (!said || card.querySelector('.chat-subagent-error')) return;
    const el = document.createElement('div');
    el.className = 'chat-subagent-error';
    el.textContent = said.length > 600 ? `${said.slice(0, 600)}…` : said;
    card.querySelector('.chat-subagent-header').after(el);
  }

  /**
   * A subagent runs in a window of its own, which the main gauge deliberately
   * ignores (contextTokensFromMessage skips its frames). Its card says how full
   * that window is, read off each of its API calls the same way, so a subagent
   * heading for its own compaction is visible before it gets there.
   */
  function noteSubagentContext(info, message) {
    if (message.type !== 'assistant') return;
    const tokens = contextTokensFromUsage(message.message?.usage);
    if (!(tokens > 0) || tokens === info.contextTokens) return;
    info.contextTokens = tokens;
    let el = info.card.querySelector('.chat-subagent-context');
    if (!el) {
      el = document.createElement('span');
      el.className = 'chat-subagent-context';
      info.card.querySelector('.chat-subagent-activity')?.after(el);
    }
    if (!el.isConnected) return;
    el.textContent = formatTokenCount(tokens);
    el.title = t('chat.subagentContext', { tokens: tokens.toLocaleString() });
  }

  /**
   * Find the subagent info by parent_tool_use_id
   */
  function findSubagentByParentId(parentToolUseId) {
    for (const info of subagentCalls.values()) {
      if (info.toolUseId === parentToolUseId) return info;
    }
    return orphanSubagents.get(parentToolUseId) || null;
  }

  /** What routing a subagent's frames into `card` needs. */
  function subagentInfo(card, toolUseId) {
    if (toolUseId) card.dataset.agentCallId = toolUseId;
    return {
      card, toolUseId,
      bodyEl: card.querySelector('.chat-subagent-body'),
      activityEl: card.querySelector('.chat-subagent-activity'),
      summaryEl: card.querySelector('.chat-subagent-summary'),
      subTools: new Map(), subBuffers: new Map(), subBlockIndex: 0,
      textEl: null, textBuffer: ''
    };
  }

  /**
   * A card for a subagent whose own is no longer known: a background agent
   * past the turn that launched it, or one launched before the tab was
   * restored (chat/orphanSubagents.js). Named from the background-task
   * records, the persisted ones first since they survive a restart.
   */
  function adoptOrphanSubagent(toolUseId) {
    const card = appendSubagentCard();
    const { agentType, description } = describeOrphan(toolUseId, [tasksStore.listTasks(), bgTaskStore.all()]);
    updateSubagentCard(card, { subagent_type: agentType || t('chat.subagentBackground'), description });
    const info = subagentInfo(card, toolUseId);
    orphanSubagents.set(toolUseId, info);
    return info;
  }

  /** Close every adopted card, for a turn or session that ended badly. */
  function settleOrphanSubagents(outcome = 'done') {
    for (const [, info] of orphanSubagents) completeSubagentCard(info.card, null, outcome);
    orphanSubagents.clear();
  }

  /**
   * Apply a task_progress / task_started / task_notification system message to
   * a subagent card (SDK 0.2.45+ events + 0.2.72+ summary field).
   */
  function applySubagentProgress(info, message) {
    if (!info || info.completed) return;
    if (message.description) {
      const descEl = info.card.querySelector('.chat-subagent-desc');
      if (descEl) descEl.textContent = message.description;
    }
    if (message.last_tool_name && info.activityEl) {
      info.activityEl.textContent = `${message.last_tool_name}...`;
    }
    if (message.summary && info.summaryEl) {
      info.summaryEl.hidden = false;
      info.summaryEl.textContent = message.summary;
    }
    scrollToBottom();
  }

  // ── Parallel Run Widget (inline live status) ──────────────────────────────

  function _createParallelWidget(goal, toolUseId) {
    const { parallelTaskState, getRunById, initParallelListeners } = require('../../state/parallelTask.state');
    initParallelListeners();

    const el = document.createElement('div');
    el.className = 'chat-parallel-widget';
    el.dataset.phase = 'waiting';

    let _runId = null;
    let _unsubscribe = null;
    let _destroyed = false;

    // SVG icons
    const PHASE_ICONS = {
      decomposing: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>',
      reviewing: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
      'creating-worktrees': '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>',
      running: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
      done: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>',
      merged: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 009 9"/></svg>',
      failed: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
      cancelled: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
    };

    const TASK_STATUS_ICONS = {
      pending: '<span class="cpw-task-dot pending"></span>',
      creating: '<span class="cpw-task-dot creating"></span>',
      running: '<div class="chat-tool-spinner" style="width:12px;height:12px"></div>',
      done: '<svg width="12" height="12" viewBox="0 0 24 24" fill="var(--success)" stroke="none"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
      failed: '<svg width="12" height="12" viewBox="0 0 24 24" fill="var(--danger)" stroke="none"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
      cancelled: '<svg width="12" height="12" viewBox="0 0 24 24" fill="var(--text-muted)" stroke="none"><path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z"/></svg>',
    };

    function _phaseLabel(phase) {
      const labels = {
        decomposing: t('parallel.chatWidget.phaseDecomposing') || 'Analyzing...',
        reviewing: t('parallel.chatWidget.phaseReviewing') || 'Waiting for review',
        'creating-worktrees': t('parallel.chatWidget.phaseCreating') || 'Setting up...',
        running: t('parallel.chatWidget.phaseRunning') || 'Running',
        done: t('parallel.chatWidget.phaseDone') || 'Completed',
        merged: t('parallel.chatWidget.phaseMerged') || 'Merged',
        failed: t('parallel.chatWidget.phaseFailed') || 'Failed',
        cancelled: t('parallel.chatWidget.phaseCancelled') || 'Cancelled',
        merging: t('parallel.chatWidget.phaseMerging') || 'Merging...',
      };
      return labels[phase] || phase;
    }

    // Initial waiting state
    el.innerHTML = `
      <div class="cpw-header">
        <div class="cpw-icon">${PHASE_ICONS.decomposing}</div>
        <div class="cpw-title">
          <span class="cpw-goal">${escapeHtml(goal)}</span>
          <span class="cpw-phase">${escapeHtml(t('parallel.chatWidget.starting') || 'Starting parallel run...')}</span>
        </div>
        <div class="cpw-status"><div class="chat-tool-spinner"></div></div>
      </div>
      <div class="cpw-progress-wrap" style="display:none"><div class="cpw-progress-bar"></div></div>
      <div class="cpw-body"></div>
      <div class="cpw-actions"></div>
    `;

    function _bindToRun() {
      _unsubscribe = parallelTaskState.subscribe(() => {
        if (_destroyed) return;
        if (!_runId) {
          const runs = parallelTaskState.get().runs;
          const match = runs.find(r => r.goal === goal && !parallelRunWidgets.has(r.id));
          if (match) {
            _runId = match.id;
            el.dataset.runId = match.id;
            parallelRunWidgets.set(match.id, { el, cleanup: _destroy, toolUseId });
            parallelPendingWidgets.delete(toolUseId);
            _updateFromRun(match);
          }
        } else {
          const run = getRunById(_runId);
          if (run) _updateFromRun(run);
        }
      });

      // Check existing runs immediately (handles race: IPC before widget)
      const runs = parallelTaskState.get().runs;
      const existing = runs.find(r => r.goal === goal && !parallelRunWidgets.has(r.id));
      if (existing) {
        _runId = existing.id;
        el.dataset.runId = existing.id;
        parallelRunWidgets.set(existing.id, { el, cleanup: _destroy, toolUseId });
        parallelPendingWidgets.delete(toolUseId);
        _updateFromRun(existing);
      }
    }

    function _setError(message) {
      if (_destroyed) return;
      el.dataset.phase = 'failed';
      const iconEl = el.querySelector('.cpw-icon');
      const phaseEl = el.querySelector('.cpw-phase');
      const statusEl = el.querySelector('.cpw-status');
      const bodyEl = el.querySelector('.cpw-body');
      const actionsEl = el.querySelector('.cpw-actions');
      if (iconEl) iconEl.innerHTML = PHASE_ICONS.failed;
      if (phaseEl) phaseEl.textContent = t('parallel.chatWidget.phaseFailed') || 'Failed';
      if (statusEl) statusEl.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="var(--danger)"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
      if (bodyEl && message) {
        bodyEl.innerHTML = `<div class="cpw-error">${escapeHtml(message)}</div>`;
      }
      if (actionsEl) actionsEl.innerHTML = '';
      if (_unsubscribe) { _unsubscribe(); _unsubscribe = null; }
      parallelPendingWidgets.delete(toolUseId);
    }

    function _updateFromRun(run) {
      el.dataset.phase = run.phase || 'waiting';

      const iconEl = el.querySelector('.cpw-icon');
      const phaseEl = el.querySelector('.cpw-phase');
      const statusEl = el.querySelector('.cpw-status');
      if (iconEl) iconEl.innerHTML = PHASE_ICONS[run.phase] || PHASE_ICONS.decomposing;
      if (phaseEl) phaseEl.textContent = _phaseLabel(run.phase);

      const isActive = ['decomposing', 'reviewing', 'creating-worktrees', 'running', 'merging'].includes(run.phase);
      if (statusEl) {
        if (isActive) {
          statusEl.innerHTML = '<div class="chat-tool-spinner"></div>';
        } else if (run.phase === 'done' || run.phase === 'merged') {
          statusEl.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="var(--success)"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
        } else {
          statusEl.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="var(--danger)"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
        }
      }

      if (run.featureName) {
        const goalEl = el.querySelector('.cpw-goal');
        if (goalEl && !goalEl.dataset.updated) {
          goalEl.dataset.updated = '1';
          goalEl.textContent = run.featureName + ' - ' + goal;
        }
      }

      _updateProgress(run);
      _updateTaskList(run);
      _updateActions(run);
    }

    function _updateProgress(run) {
      const wrap = el.querySelector('.cpw-progress-wrap');
      const bar = el.querySelector('.cpw-progress-bar');
      if (!wrap || !bar) return;

      const tasks = run.tasks || [];
      if (tasks.length === 0 || ['decomposing', 'reviewing'].includes(run.phase)) {
        wrap.style.display = 'none';
        return;
      }
      wrap.style.display = '';
      const done = tasks.filter(tk => tk.status === 'done').length;
      const failed = tasks.filter(tk => tk.status === 'failed').length;
      const pct = tasks.length > 0 ? ((done + failed) / tasks.length) * 100 : 0;
      bar.style.width = pct + '%';
      bar.className = 'cpw-progress-bar' + (failed > 0 ? ' has-failures' : '');
    }

    function _updateTaskList(run) {
      const body = el.querySelector('.cpw-body');
      if (!body) return;

      const tasks = run.tasks || [];
      if (tasks.length === 0) { body.innerHTML = ''; return; }

      for (const task of tasks) {
        let taskEl = body.querySelector(`[data-task-id="${task.id}"]`);
        if (!taskEl) {
          taskEl = document.createElement('div');
          taskEl.className = 'cpw-task';
          taskEl.dataset.taskId = task.id;
          taskEl.innerHTML = '<span class="cpw-task-status"></span><span class="cpw-task-title"></span><span class="cpw-task-branch"></span><pre class="cpw-task-output"></pre>';
          body.appendChild(taskEl);
        }

        const statusSpan = taskEl.querySelector('.cpw-task-status');
        if (statusSpan) statusSpan.innerHTML = TASK_STATUS_ICONS[task.status] || TASK_STATUS_ICONS.pending;

        const titleSpan = taskEl.querySelector('.cpw-task-title');
        if (titleSpan && titleSpan.textContent !== (task.title || task.id)) titleSpan.textContent = task.title || task.id;

        const branchSpan = taskEl.querySelector('.cpw-task-branch');
        if (branchSpan) {
          if (task.branch) {
            branchSpan.textContent = task.branch.replace(/^parallel\/[^/]+\//, '');
            branchSpan.style.display = '';
          } else {
            branchSpan.style.display = 'none';
          }
        }

        const outputPre = taskEl.querySelector('.cpw-task-output');
        if (outputPre) {
          if (task.status === 'running' && task.output) {
            const lines = task.output.trim().split('\n');
            outputPre.textContent = lines.slice(-3).join('\n');
            outputPre.style.display = '';
          } else {
            outputPre.style.display = 'none';
          }
        }

        taskEl.className = 'cpw-task' + (task.status ? ` status-${task.status}` : '');
      }
    }

    function _updateActions(run) {
      const actionsEl = el.querySelector('.cpw-actions');
      if (!actionsEl) return;

      const btns = [];
      btns.push(`<button class="cpw-btn cpw-btn-view" data-action="view">${escapeHtml(t('parallel.chatWidget.viewInPanel') || 'View in Tasks')}</button>`);

      if (['decomposing', 'reviewing', 'creating-worktrees', 'running'].includes(run.phase)) {
        btns.push(`<button class="cpw-btn cpw-btn-cancel" data-action="cancel">${escapeHtml(t('parallel.chatWidget.cancelRun') || 'Cancel')}</button>`);
      }
      if (run.phase === 'done') {
        const doneTasks = (run.tasks || []).filter(tk => tk.status === 'done');
        if (doneTasks.length > 0) {
          btns.push(`<button class="cpw-btn cpw-btn-merge" data-action="merge">${escapeHtml(t('parallel.chatWidget.mergeRun') || 'Merge')}</button>`);
        }
      }

      const newHtml = btns.join('');
      if (actionsEl.innerHTML !== newHtml) actionsEl.innerHTML = newHtml;
    }

    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !_runId) return;
      const action = btn.dataset.action;
      if (action === 'view') {
        const tab = document.querySelector('.nav-tab[data-tab="tasks"]');
        if (tab) tab.click();
      } else if (action === 'cancel') {
        window.electron_api?.parallel?.cancelRun({ runId: _runId });
      } else if (action === 'merge') {
        window.electron_api?.parallel?.mergeRun({ runId: _runId });
      }
    });

    function _destroy() {
      _destroyed = true;
      if (_unsubscribe) { _unsubscribe(); _unsubscribe = null; }
      if (_runId) parallelRunWidgets.delete(_runId);
      parallelPendingWidgets.delete(toolUseId);
    }

    _bindToRun();
    return { el, cleanup: _destroy, toolUseId, setError: _setError };
  }

  /**
   * Route a message from a subagent to the appropriate handler
   */
  function handleSubagentMessage(info, message) {
    // Ignore late messages for already-completed subagents. A background agent
    // is one from its launch on: opened, its card reads them from its transcript.
    if (info.completed) {
      if (opensOrphanCard(message)) info.card.dataset.missedFrames = '1';
      return;
    }

    if (message.type === 'stream_event' && message.event) {
      handleSubagentStreamEvent(info, message.event);
      return;
    }
    if (message.type === 'assistant') {
      handleSubagentAssistant(info, message);
      return;
    }
    // User messages inside a subagent carry tool_result blocks for the
    // subagent's own sub-tools — mark the matching mini-tool complete.
    if (message.type === 'user') {
      handleSubagentAssistant(info, message);
      return;
    }
    // Subagent finished — mark card as done individually
    if (message.type === 'result') {
      completeSubagentCard(info.card);
      // Mark as completed but keep in subagentCalls so late-arriving
      // messages with the same parent_tool_use_id are still routed here
      // (silently ignored) instead of leaking into the main chat.
      // Cleanup happens on chat-done / chat-error.
      info.completed = true;
      return;
    }
  }

  /**
   * Handle stream events from a subagent (tool calls, text deltas)
   */
  function handleSubagentStreamEvent(info, event) {
    switch (event.type) {
      case 'message_start':
        info.subBlockIndex = 0;
        break;

      case 'content_block_start': {
        const block = event.content_block;
        if (!block) break;
        const blockIdx = event.index ?? info.subBlockIndex;

        if (block.type === 'text') {
          // SDK 0.2.119+ forwards subagent text deltas; render them inside the body.
          const textEl = document.createElement('div');
          textEl.className = 'sa-text';
          info.bodyEl.appendChild(textEl);
          info.textEl = textEl;
          info.textBuffer = '';
          info.subBuffers.set(blockIdx, '__text__');
          if (info.subTools.size === 0 && !info.card.classList.contains('expanded')) {
            info.card.classList.add('expanded');
          }
        } else if (block.type === 'tool_use' && subagentTools.shown(block.name)) {
          const mini = subagentTools.createRow({ name: block.name, toolUseId: block.id });
          info.bodyEl.appendChild(mini);
          info.subTools.set(blockIdx, mini);
          info.subBuffers.set(blockIdx, '');

          // Update live activity in header
          info.activityEl.textContent = `${block.name}...`;

          // Auto-expand on first tool
          if (info.subTools.size === 1) {
            info.card.classList.add('expanded');
          }
        }
        info.subBlockIndex++;
        break;
      }

      case 'content_block_delta': {
        const delta = event.delta;
        if (!delta) break;

        if (delta.type === 'input_json_delta') {
          const idx = event.index ?? (info.subBlockIndex - 1);
          const buf = info.subBuffers.get(idx);
          if (buf !== undefined && buf !== '__text__') {
            info.subBuffers.set(idx, buf + (delta.partial_json || ''));
          }
        } else if (delta.type === 'text_delta' && info.textEl) {
          info.textBuffer += delta.text || '';
          info.textEl.textContent = info.textBuffer;
          info.activityEl.textContent = t('chat.subagentThinking') || 'Thinking...';
        }
        break;
      }

      case 'content_block_stop': {
        const stopIdx = event.index ?? (info.subBlockIndex - 1);
        const jsonStr = info.subBuffers.get(stopIdx);
        const mini = info.subTools.get(stopIdx);

        if (jsonStr === '__text__') {
          // Text block ended — keep the textEl, reset pointer so the next text
          // block creates a new paragraph instead of appending to the previous.
          info.textEl = null;
          info.textBuffer = '';
          info.subBuffers.delete(stopIdx);
          break;
        }

        if (mini) {
          if (jsonStr) {
            info.subBuffers.delete(stopIdx);
            try {
              const toolInput = JSON.parse(jsonStr);
              const name = mini.dataset.toolName || mini.querySelector('.sa-tool-name')?.textContent || '';
              recordFileChange(name, toolInput, mini.dataset.toolUseId);
              subagentTools.setInput(mini, toolInput);
            } catch (e) { /* partial JSON */ }
          }
        }
        break;
      }
    }
    scrollToBottom();
  }

  /**
   * Handle full assistant message from a subagent
   */
  function handleSubagentAssistant(info, msg) {
    const content = msg.message?.content;
    if (!content) return;

    for (const block of content) {
      if (block.type === 'tool_use' && subagentTools.shown(block.name)) {
        recordFileChange(block.name, block.input, block.id);
        info.activityEl.textContent = `${block.name}...`;

        // Check if we already have a mini card for this tool_use_id
        let found = false;
        if (block.id) {
          for (const [, mini] of info.subTools) {
            if (mini.dataset.toolUseId === block.id) {
              found = true;
              if (block.input && !mini.classList.contains('expandable')) subagentTools.setInput(mini, block.input);
              break;
            }
          }
        }

        if (!found) {
          const mini = subagentTools.createRow({ name: block.name, toolUseId: block.id, input: block.input || {} });
          info.bodyEl.appendChild(mini);
          // Track by a unique key
          const key = block.id || `assistant-${info.subTools.size}`;
          info.subTools.set(key, mini);
        }
      }

      // tool_result → mark the matching mini-tool as complete
      if (block.type === 'tool_result' && block.tool_use_id) {
        let matchedMini = null;
        for (const [, mini] of info.subTools) {
          if (mini.dataset.toolUseId === block.tool_use_id) {
            matchedMini = mini;
            break;
          }
        }
        // Fallback: find in DOM
        if (!matchedMini) {
          matchedMini = info.bodyEl.querySelector(`.sa-tool[data-tool-use-id="${CSS.escape(block.tool_use_id)}"]`);
        }
        if (matchedMini) subagentTools.settle(matchedMini, block);
        if (block.is_error) forgetFileChange(block.tool_use_id);
        else settleFileChange(block.tool_use_id);
      }
    }
    scrollToBottom();
  }

  // ── Todo list widget (anchored above input bar) ──

  let todoExpanded = false;

  function todoText(todo) {
    return todo.content || todo.subject || todo.text || todo.title || todo.description || todo.activeForm || '';
  }

  // ── Task tool helpers (SDK 0.3+) ───────────────────────────────────────
  function getOrderedTasks() {
    return Array.from(tasksMap.values()).sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  function applyTaskCreate(input, toolUseId) {
    if (!input || !input.subject) return;
    // Every TaskCreate is seen twice — once from the stream (content_block_stop) and
    // once from the full assistant message. Keying off the tool_use_id (or the real id
    // it was promoted to) makes the second pass an update, not a duplicate row with a
    // second slot in the ordering.
    const key = taskIdByUseId.get(toolUseId) || toolUseId;
    const existing = tasksMap.get(key);
    const order = existing ? existing.order : ++taskOrderCounter;
    if (!taskIdByUseId.has(toolUseId)) {
      pendingCreateByUseId.set(toolUseId, {
        subject: input.subject,
        description: input.description || '',
        activeForm: input.activeForm || '',
        order,
      });
    }
    // Optimistic render with temp id (tool_use_id) so the widget updates immediately;
    // it'll be replaced with the real task id when the tool_result arrives.
    tasksMap.set(key, {
      id: key,
      subject: input.subject,
      description: input.description || '',
      activeForm: input.activeForm || '',
      status: existing?.status || 'pending',
      order,
      _temp: key === toolUseId,
    });
    renderTasksWidget();
  }

  function applyTaskUpdate(input) {
    if (!input || input.taskId == null) return;
    const id = String(input.taskId);
    const task = tasksMap.get(id);
    if (!task) {
      // The matching create hasn't been promoted to its real id yet (its tool_result is
      // still in flight, or arrived in a shape we couldn't read). Hold the patch and
      // replay it on promotion — dropping it is what left the bar stuck at 0/N.
      pendingTaskUpdates.set(id, { ...(pendingTaskUpdates.get(id) || {}), ...input });
      return;
    }
    if (input.subject != null) task.subject = input.subject;
    if (input.description != null) task.description = input.description;
    if (input.activeForm != null) task.activeForm = input.activeForm;
    if (input.status != null) {
      if (input.status === 'deleted') {
        tasksMap.delete(id);
      } else {
        task.status = input.status;
      }
    }
    renderTasksWidget();
  }

  function promoteTaskCreateResult(toolUseId, taskId) {
    if (!toolUseId || !taskId) return;
    const id = String(taskId);
    const pending = pendingCreateByUseId.get(toolUseId);
    pendingCreateByUseId.delete(toolUseId);
    taskIdByUseId.set(toolUseId, id);
    // Move from temp tool_use_id key to real task id key
    const existing = tasksMap.get(toolUseId);
    if (existing) {
      tasksMap.delete(toolUseId);
      tasksMap.set(id, { ...existing, id, _temp: false });
    } else if (pending) {
      tasksMap.set(id, {
        id,
        subject: pending.subject,
        description: pending.description,
        activeForm: pending.activeForm,
        status: 'pending',
        order: pending.order,
      });
    }
    const held = pendingTaskUpdates.get(id);
    if (held) {
      pendingTaskUpdates.delete(id);
      applyTaskUpdate(held); // renders
      return;
    }
    renderTasksWidget();
  }

  function renderTasksWidget() {
    if (taskRenderSuspended) return;
    const tasks = getOrderedTasks();
    if (!tasks.length) {
      // Every task deleted — drop the bar rather than leave the last count standing
      if (todoWidgetEl) {
        todoWidgetEl.remove();
        todoWidgetEl = null;
        todoAllDone = false;
      }
      return;
    }

    const completed = tasks.filter(td => td.status === 'completed').length;
    const active = tasks.find(td => td.status === 'in_progress');
    const total = tasks.length;
    const pct = Math.round((completed / total) * 100);
    const allDone = completed === total;
    todoAllDone = allDone;

    // Build items HTML
    const itemsHtml = tasks.map((todo, i) => {
      const s = todo.status;
      const checkIcon = s === 'completed'
        ? `<svg class="td-icon td-done" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`
        : s === 'in_progress'
          ? `<div class="td-icon td-active"><div class="td-spin"></div></div>`
          : `<div class="td-icon td-pending"></div>`;
      const text = s === 'in_progress' && todo.activeForm ? todo.activeForm : todoText(todo);
      return `<div class="td-row td-${s}" style="--d:${i}">${checkIcon}<span class="td-label">${escapeHtml(text)}</span></div>`;
    }).join('');

    // Active task text for collapsed bar
    const activeText = active
      ? (active.activeForm || todoText(active))
      : allDone ? (t('chat.todoAllDone') || 'All done') : '';

    const html = `
      <button class="td-bar" aria-expanded="${todoExpanded}">
        <span class="td-count">${completed}<span class="td-count-sep">/</span>${total}</span>
        <div class="td-track"><div class="td-fill${allDone ? ' td-fill-done' : ''}" style="width:${pct}%" data-pct="${pct}"></div></div>
        <span class="td-bar-text">${escapeHtml(activeText)}</span>
        <svg class="td-chevron" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <div class="td-body">${itemsHtml}</div>
    `;

    if (!todoWidgetEl) {
      todoWidgetEl = document.createElement('div');
      todoWidgetEl.className = 'chat-todo';
      todoWidgetEl.hidden = activeChatTab !== 'conversation';
      if (todoExpanded) todoWidgetEl.classList.add('open');
      // Insert before the input area (anchored above it)
      const inputArea = chatView.querySelector('.chat-input-area');
      chatView.insertBefore(todoWidgetEl, inputArea);

      todoWidgetEl.addEventListener('click', (e) => {
        if (e.target.closest('.td-bar')) {
          todoExpanded = !todoExpanded;
          todoWidgetEl.classList.toggle('open', todoExpanded);
          todoWidgetEl.querySelector('.td-bar')?.setAttribute('aria-expanded', String(todoExpanded));
        }
      });
    }
    todoWidgetEl.innerHTML = html;
    // Preserve expanded state
    if (todoExpanded) todoWidgetEl.classList.add('open');
  }

  // Back-compat: TodoWrite (deprecated) ships a full snapshot of todos on every call.
  // Convert into the new tasksMap by clearing and re-inserting with synthetic ids.
  function updateTodoWidget(todos) {
    if (!Array.isArray(todos) || !todos.length) return;
    tasksMap.clear();
    pendingCreateByUseId.clear();
    taskIdByUseId.clear();
    pendingTaskUpdates.clear();
    todos.forEach((todo, i) => {
      const id = `todo-${i}`;
      tasksMap.set(id, {
        id,
        subject: todoText(todo),
        description: '',
        activeForm: todo.activeForm || '',
        status: todo.status || 'pending',
        order: i + 1,
      });
    });
    taskOrderCounter = Math.max(taskOrderCounter, todos.length);
    renderTasksWidget();
  }

  /**
   * Replay the Task tools of a resumed session so the bar opens on the plan the
   * conversation left off at, instead of staying blank until the next TaskCreate.
   * The history carries each create's result text, so ids promote exactly as live.
   * @param {Array} messages One page of history, oldest first.
   */
  function hydrateTasksFromHistory(messages) {
    taskRenderSuspended = true;
    try {
      for (const msg of messages) {
        if (msg.role === 'assistant' && msg.type === 'tool_use') {
          if (msg.toolName === 'TodoWrite' && msg.toolInput?.todos) {
            updateTodoWidget(msg.toolInput.todos);
          } else if (msg.toolName === 'TaskCreate' && msg.toolInput) {
            applyTaskCreate(msg.toolInput, msg.toolUseId);
          } else if (msg.toolName === 'TaskUpdate' && msg.toolInput) {
            applyTaskUpdate(msg.toolInput);
          }
        } else if (msg.role === 'tool_result' && pendingCreateByUseId.has(msg.toolUseId)) {
          const taskId = parseCreatedTaskId(msg.output || '');
          if (taskId) promoteTaskCreateResult(msg.toolUseId, taskId);
        }
      }
    } finally {
      taskRenderSuspended = false;
    }
    renderTasksWidget();
  }

  function appendThinkingBlock(text) {
    const el = document.createElement('div');
    el.className = 'chat-thinking';
    el.innerHTML = `
      <div class="chat-thinking-header">
        <svg viewBox="0 0 24 24" fill="currentColor" class="chat-thinking-chevron"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>
        <span>${escapeHtml(t('chat.thinking'))}</span>
      </div>
      <div class="chat-thinking-content">${renderMarkdown(text)}</div>
    `;
    messagesEl.appendChild(el);
    scrollToBottom();
    return el;
  }

  async function appendPermissionCard(data) {
    const { requestId, toolName, input, decisionReason, suggestions, displayName, description, matchedAskRule } = data;

    // Check if it's AskUserQuestion
    if (toolName === 'AskUserQuestion') {
      appendQuestionCard(data);
      return;
    }

    // Plan mode handling
    if (toolName === 'ExitPlanMode' || toolName === 'EnterPlanMode') {
      appendPlanCard(data);
      return;
    }

    if (isUserActionTool(toolName)) {
      appendUserActionCard(data);
      return;
    }

    const detail = getToolDisplayInfo(toolName, input);
    const el = document.createElement('div');
    el.className = 'chat-perm-card';
    el.dataset.requestId = requestId;
    if (data.toolUseID) el.dataset.callId = data.toolUseID;
    el.dataset.toolName = toolName;
    el.dataset.toolInput = JSON.stringify(input || {});
    el.dataset.suggestions = JSON.stringify(suggestions || []);

    const allowText = t('chat.allow') || 'Allow';
    const alwaysAllowText = t('chat.alwaysAllow') || 'Always Allow';
    const denyText = t('chat.deny') || 'Deny';

    // A `permissions.ask` rule the user wrote forced this prompt (SDK 0.3.226+).
    // "Always Allow" would write a rule that overrides their own, so drop it and
    // show which rule fired instead. Rule text is producer-authored — escape it.
    const ruleForced = !!matchedAskRule;
    if (ruleForced) el.classList.add('rule-forced');
    const ruleLabel = ruleForced
      ? [matchedAskRule.ruleContent || matchedAskRule.toolName, matchedAskRule.source]
        .filter(Boolean).join(' · ')
      : '';

    el.innerHTML = `
      <div class="chat-perm-header">
        <div class="chat-perm-icon">${getToolIcon(toolName)}</div>
        <span class="chat-perm-title">${escapeHtml(t('chat.permissionRequired') || 'Permission Required')}</span>
        ${ruleForced ? `<span class="chat-perm-rule-badge" title="${escapeHtml(ruleLabel)}">${escapeHtml(t('chat.permissionAskRule') || 'ask rule')}</span>` : ''}
      </div>
      <div class="chat-perm-body">
        <div class="chat-perm-tool-row">
          <span class="chat-perm-tool-name" title="${escapeHtml(toolName)}">${escapeHtml(displayName || '') || formatToolName(toolName)}</span>
          ${detail ? `<code class="chat-perm-tool-detail">${escapeHtml(detail.length > 100 ? '...' + detail.slice(-97) : detail)}</code>` : ''}
        </div>
        ${description ? `<p class="chat-perm-description">${escapeHtml(description)}</p>` : ''}
        ${decisionReason ? `<p class="chat-perm-reason">${escapeHtml(decisionReason)}</p>` : ''}
        ${ruleForced ? `<p class="chat-perm-rule-source">${escapeHtml(t('chat.permissionAskRuleHint') || 'Your own ask rule requires a decision here')}${ruleLabel ? ` — <code>${escapeHtml(ruleLabel)}</code>` : ''}</p>` : ''}
      </div>
      <div class="chat-perm-actions">
        <button class="chat-perm-btn allow" data-action="allow">${escapeHtml(allowText)}</button>
        ${ruleForced ? '' : `<button class="chat-perm-btn always-allow" data-action="always-allow">${escapeHtml(alwaysAllowText)}</button>`}
        <button class="chat-perm-btn deny" data-action="deny">${escapeHtml(denyText)}</button>
      </div>
      <div class="chat-perm-feedback" style="display:none">
        <div class="chat-reply-field">${imageFieldHtml('chat-perm-feedback-input', t('chat.denyFeedbackPlaceholder') || 'Explain why (optional)...')}</div>
        <button class="chat-perm-btn deny-send" data-action="deny-send">${escapeHtml(t('chat.sendFeedback') || 'Deny with feedback')}</button>
      </div>
    `;
    messagesEl.appendChild(el);
    takeImages(el, el.querySelectorAll('.chat-reply-field'), () => openReplyField(el));
    el.querySelector('.chat-perm-feedback-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handlePermissionClick(el.querySelector('[data-action="deny-send"]'));
      }
    });
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }

  // ── User action card ──
  // Something only the user can do (shared/user-action.js). A permission card
  // underneath, so it waits and reminds like one: "Done" allows the call with
  // the user's note, "I can't" refuses it with their reason. Unlike one, it
  // stays once answered, folded onto the answer (chat/actionCard.js), and it
  // has no tool card: it is the call's only trace in the conversation.
  //
  // Calls by tool_use id: the input the stream gave (for a card to draw from a
  // result nothing prompted), and whether this view drew a card for it.
  const userActionToolIndices = new Map(); // stream block index -> tool_use id
  const userActionInputs = new Map();      // tool_use id -> input
  const userActionCardsDrawn = new Set();  // tool_use ids

  function appendUserActionCard(data) {
    const { requestId, toolName, input, toolUseID } = data;
    const el = document.createElement('div');
    el.className = 'chat-perm-card chat-action-card';
    el.dataset.requestId = requestId;
    if (toolUseID) {
      el.dataset.toolUseId = toolUseID;
      userActionCardsDrawn.add(toolUseID);
    }
    el.dataset.toolName = toolName;
    el.dataset.toolInput = JSON.stringify(input || {});
    el.dataset.suggestions = '[]';

    const title = typeof input?.title === 'string' ? input.title.trim() : '';
    const steps = typeof input?.instructions === 'string' ? input.instructions.trim() : '';
    el.innerHTML = `
      <div class="chat-perm-header">
        <div class="chat-perm-icon">${getToolIcon(toolName)}</div>
        <span class="chat-perm-title">${escapeHtml(t('chat.userActionTitle'))}</span>
      </div>
      <div class="chat-perm-body">
        ${title ? `<p class="chat-action-name">${escapeHtml(title)}</p>` : ''}
        ${steps ? `<div class="chat-action-steps chat-msg-content">${renderMarkdown(steps)}</div>` : ''}
        <div class="chat-reply-field">${imageFieldHtml('chat-action-note', t('chat.userActionNotePlaceholder'))}</div>
      </div>
      <div class="chat-perm-actions">
        <button class="chat-perm-btn allow" data-action="allow">${escapeHtml(t('chat.userActionDone'))}</button>
        <button class="chat-perm-btn deny" data-action="deny">${escapeHtml(t('chat.userActionCannot'))}</button>
      </div>
      <div class="chat-perm-feedback" style="display:none">
        <div class="chat-reply-field">${imageFieldHtml('chat-perm-feedback-input', t('chat.userActionCannotPlaceholder'))}</div>
        <button class="chat-perm-btn deny-send" data-action="deny-send">${escapeHtml(t('chat.userActionCannotSend'))}</button>
      </div>
    `;
    messagesEl.appendChild(el);
    takeImages(el, el.querySelectorAll('.chat-reply-field'), () => openReplyField(el));
    el.querySelector('.chat-action-note')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handlePermissionClick(el.querySelector('[data-action="allow"]'));
      }
    });
    el.querySelector('.chat-perm-feedback-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handlePermissionClick(el.querySelector('[data-action="deny-send"]'));
      }
    });
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }

  // ── MCP elicitation card (form / auth URL) ──
  // An MCP server can request structured input. We render a form from the
  // provided JSON schema and return an ElicitResult { action, content }.
  function appendElicitationCard(data) {
    const { requestId, serverName, message, mode, url, requestedSchema, title } = data;
    const el = document.createElement('div');
    el.className = 'chat-elicit-card';
    el.dataset.requestId = requestId;

    const respond = (result) => {
      if (el.classList.contains('resolved')) return;
      el.classList.add('resolved');
      el.querySelectorAll('input, textarea, select, button').forEach(n => { n.disabled = true; });
      try { api.chat.respondElicitation({ requestId, result }); } catch (_) {}
      setStatus('thinking', t('chat.thinking') || 'Thinking...');
    };

    const headerTitle = escapeHtml(title || t('chat.elicitationTitle') || 'Input requested');
    const serverLabel = serverName ? `<span class="chat-elicit-server">${escapeHtml(serverName)}</span>` : '';

    if (mode === 'url') {
      el.innerHTML = `
        <div class="chat-elicit-header">
          <span class="chat-elicit-title">${headerTitle}</span>${serverLabel}
        </div>
        <div class="chat-elicit-body">
          ${message ? `<p class="chat-elicit-message">${escapeHtml(message)}</p>` : ''}
          ${url ? `<a href="#" class="chat-elicit-link" data-url="${escapeHtml(url)}">${escapeHtml(url)}</a>` : ''}
        </div>
        <div class="chat-elicit-actions">
          <button class="chat-perm-btn allow" data-action="accept">${escapeHtml(t('chat.elicitationOpen') || 'Continue')}</button>
          <button class="chat-perm-btn deny" data-action="cancel">${escapeHtml(t('chat.cancel') || 'Cancel')}</button>
        </div>`;
      el.querySelector('.chat-elicit-link')?.addEventListener('click', (e) => {
        e.preventDefault();
        try { api.dialog?.openExternal?.(url); } catch (_) {}
      });
    } else {
      const props = (requestedSchema && requestedSchema.properties) || {};
      const required = Array.isArray(requestedSchema?.required) ? requestedSchema.required : [];
      const fieldsHtml = Object.entries(props).map(([key, spec]) => {
        const label = escapeHtml(spec?.title || key);
        const desc = spec?.description ? `<span class="chat-elicit-field-desc">${escapeHtml(spec.description)}</span>` : '';
        const req = required.includes(key) ? ' required' : '';
        const type = spec?.type;
        let field;
        if (type === 'boolean') {
          field = `<input type="checkbox" class="chat-elicit-input" data-key="${escapeHtml(key)}" data-type="boolean" />`;
        } else if (Array.isArray(spec?.enum)) {
          const opts = spec.enum.map(v => `<option value="${escapeHtml(String(v))}">${escapeHtml(String(v))}</option>`).join('');
          field = `<select class="chat-elicit-input" data-key="${escapeHtml(key)}" data-type="string"${req}>${opts}</select>`;
        } else if (type === 'number' || type === 'integer') {
          field = `<input type="number" class="chat-elicit-input" data-key="${escapeHtml(key)}" data-type="number"${req} />`;
        } else {
          field = `<input type="text" class="chat-elicit-input" data-key="${escapeHtml(key)}" data-type="string"${req} />`;
        }
        return `<label class="chat-elicit-field"><span class="chat-elicit-field-label">${label}</span>${desc}${field}</label>`;
      }).join('');

      el.innerHTML = `
        <div class="chat-elicit-header">
          <span class="chat-elicit-title">${headerTitle}</span>${serverLabel}
        </div>
        <div class="chat-elicit-body">
          ${message ? `<p class="chat-elicit-message">${escapeHtml(message)}</p>` : ''}
          <div class="chat-elicit-fields">${fieldsHtml}</div>
        </div>
        <div class="chat-elicit-actions">
          <button class="chat-perm-btn allow" data-action="accept">${escapeHtml(t('chat.elicitationSubmit') || 'Submit')}</button>
          <button class="chat-perm-btn deny" data-action="decline">${escapeHtml(t('chat.elicitationDecline') || 'Decline')}</button>
        </div>`;

      el.querySelector('[data-action="accept"]')?.addEventListener('click', () => {
        const content = {};
        el.querySelectorAll('.chat-elicit-input').forEach(inp => {
          const key = inp.dataset.key;
          const dtype = inp.dataset.type;
          if (dtype === 'boolean') content[key] = inp.checked;
          else if (dtype === 'number') { const n = parseFloat(inp.value); if (!isNaN(n)) content[key] = n; }
          else if (inp.value !== '') content[key] = inp.value;
        });
        respond({ action: 'accept', content });
      });
      el.querySelector('[data-action="decline"]')?.addEventListener('click', () => respond({ action: 'decline' }));
    }

    el.querySelector('[data-action="cancel"]')?.addEventListener('click', () => respond({ action: 'cancel' }));
    messagesEl.appendChild(el);
    requestAnimationFrame(() => el.scrollIntoView({ behavior: 'smooth', block: 'end' }));
  }

  function appendQuestionCard(data) {
    const { requestId, input } = data;
    const questions = input?.questions || [];
    const totalSteps = questions.length;
    // Asked again after the app's quit cut it off (chat/interruptedQuestion.js)
    const restored = data.restored === true;

    const el = document.createElement('div');
    el.className = restored ? 'chat-question-card restored' : 'chat-question-card';
    el.dataset.requestId = requestId;
    el.dataset.questions = JSON.stringify(questions);
    el.dataset.currentStep = '0';
    el.dataset.collectedAnswers = '{}';

    let questionsHtml = '';
    questions.forEach((q, i) => {
      const optionsHtml = (q.options || []).map(opt =>
        `<button class="chat-question-option" data-label="${escapeHtml(opt.label)}">
          <span class="chat-qo-label">${escapeHtml(opt.label)}</span>
          <span class="chat-qo-desc">${escapeHtml(opt.description || '')}</span>
        </button>`
      ).join('');

      const previewHtml = previewPanes(q.options, renderMarkdown);

      questionsHtml += `
        <div class="chat-question-group${i === 0 ? ' active' : ''}${previewHtml ? ' has-preview' : ''}" data-step="${i}">
          <p class="chat-question-text">${escapeHtml(q.question)}</p>
          <div class="chat-question-split">
            <div class="chat-question-options">${optionsHtml}</div>
            ${previewHtml}
          </div>
          <div class="chat-question-custom">
            ${imageFieldHtml('chat-question-custom-input', t('chat.otherPlaceholder') || 'Or type your own answer...')}
          </div>
        </div>
      `;
    });

    const isOnlyOne = totalSteps <= 1;
    const btnText = isOnlyOne
      ? escapeHtml(t('chat.submit') || 'Submit')
      : escapeHtml(t('chat.next') || 'Next');

    el.innerHTML = `
      <div class="chat-question-header">
        <div class="chat-perm-icon">${getToolIcon('AskUserQuestion')}</div>
        <span>${escapeHtml(restored ? t('chat.questionInterrupted') : (t('chat.questionFromClaude') || 'Claude has a question'))}</span>
        ${totalSteps > 1 ? `<span class="chat-question-step">1 / ${totalSteps}</span>` : ''}
      </div>
      <div class="chat-question-body">
        ${questionsHtml}
      </div>
      <div class="chat-question-actions">
        <button class="chat-question-submit" data-action="${isOnlyOne ? 'submit' : 'next'}">${btnText}</button>
      </div>
    `;
    messagesEl.appendChild(el);
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });

    const groups = [...el.querySelectorAll('.chat-question-group')];
    takeImages(el, groups, () => el.querySelector('.chat-question-group.active'));
    cardMedia.attach(el, groups, questions, questionImages.get(el));

    // Enter key on custom inputs advances or submits
    el.querySelectorAll('.chat-question-custom-input').forEach(inp => {
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const btn = el.querySelector('.chat-question-submit');
          if (btn.dataset.action === 'next') {
            handleQuestionNext(el);
          } else {
            handleQuestionSubmit(el);
          }
        }
      });
    });
  }

  function appendPlanCard(data) {
    const { requestId, toolName, input } = data;
    const isExit = toolName === 'ExitPlanMode';
    const el = document.createElement('div');
    el.className = 'chat-plan-card';
    el.dataset.requestId = requestId;
    el.dataset.toolName = toolName;
    el.dataset.toolInput = JSON.stringify(input || {});

    const icon = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM9 13h6v2H9v-2zm6 4H9v2h6v-2zm-2-8h2v2h-2V9z"/></svg>';

    if (isExit) {
      // The SDK injects plan content into input.plan (read from ~/.claude/plans/<slug>.md)
      const planMarkdown = input?.plan || '';
      const planContent = planMarkdown ? renderMarkdown(planMarkdown) : '';

      const planPreview = planContent
        ? `<div class="chat-plan-content"><div class="chat-plan-content-inner">${planContent}</div></div>`
        : '';

      if (planContent) el.classList.add('has-plan-content');

      el.innerHTML = `
        <div class="chat-plan-header">
          <div class="chat-plan-icon">${icon}</div>
          <span>${escapeHtml(t('chat.planReady') || 'Plan ready for review')}</span>
        </div>
        ${planPreview}
        <div class="chat-plan-actions">
          <button class="chat-plan-btn approve" data-action="allow">${escapeHtml(t('chat.approvePlan') || 'Approve plan')}</button>
          <button class="chat-plan-btn reject" data-action="deny">${escapeHtml(t('chat.rejectPlan') || 'Reject plan')}</button>
        </div>
        <div class="chat-plan-feedback" style="display:none">
          <div class="chat-reply-field">${imageFieldHtml('chat-plan-feedback-input', t('chat.denyFeedbackPlaceholder') || 'Explain why (optional)...')}</div>
          <button class="chat-plan-btn deny-send" data-action="deny-send">${escapeHtml(t('chat.sendFeedback') || 'Reject with feedback')}</button>
        </div>
      `;
    } else {
      el.innerHTML = `
        <div class="chat-plan-header">
          <div class="chat-plan-icon">${icon}</div>
          <span>${escapeHtml(t('chat.enteringPlanMode') || 'Claude wants to plan before implementing')}</span>
        </div>
        <div class="chat-plan-actions">
          <button class="chat-plan-btn approve" data-action="allow">${escapeHtml(t('chat.allow') || 'Allow')}</button>
          <button class="chat-plan-btn reject" data-action="deny">${escapeHtml(t('chat.deny') || 'Deny')}</button>
        </div>
        <div class="chat-plan-feedback" style="display:none">
          <div class="chat-reply-field">${imageFieldHtml('chat-plan-feedback-input', t('chat.denyFeedbackPlaceholder') || 'Explain why (optional)...')}</div>
          <button class="chat-plan-btn deny-send" data-action="deny-send">${escapeHtml(t('chat.sendFeedback') || 'Reject with feedback')}</button>
        </div>
      `;
    }

    messagesEl.appendChild(el);
    takeImages(el, el.querySelectorAll('.chat-reply-field'), () => openReplyField(el));
    // Feedback input: Enter to send
    el.querySelector('.chat-plan-feedback-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handlePlanClick(el.querySelector('[data-action="deny-send"]'));
      }
    });
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  }

  // ── State management ──

  /**
   * Mark the chip as holding a choice that has not reached the SDK yet, so the
   * footer does not read as though the running turn already switched.
   */
  function syncPendingSelection() {
    const modelPending = !!pendingModelPush;
    const effortPending = !!pendingEffortPush;
    // The chip is shared, so its border answers to either.
    chatView.classList.toggle('selection-pending', modelPending || effortPending);
    // The labels are not: a parked effort pick says nothing about the model
    // name beside it, which has not moved.
    modelLabel.classList.toggle('selection-pending', modelPending);
    effortLabel.classList.toggle('selection-pending', effortPending);
    // syncModelTier owns modelBtn.title and reads pendingModelPush itself.
    syncModelTier();
    effortBtn.title = effortPending ? t('chat.appliesNextTurn') : '';
  }

  /**
   * Hand the SDK what was picked mid-turn, now that the turn is over, and only
   * then release the messages the composer queued behind it.
   */
  async function flushPendingSelection() {
    const model = pendingModelPush;
    const effort = pendingEffortPush;
    const sends = pendingQueuedSends;
    pendingModelPush = null;
    pendingEffortPush = null;
    pendingQueuedSends = [];
    syncPendingSelection();
    try {
      if (model) await model.run();
      if (effort) await effort.run();
    } catch (err) {
      console.warn('[ChatView] deferred model/effort switch failed:', err?.message || err);
    }
    // In the order they were typed, and sent even if the switch above failed:
    // losing what the user wrote is worse than running it on the model the
    // session is still on, which is what a failed switch leaves in place.
    for (const dispatch of sends) {
      if (destroyed) return;
      try {
        const res = await dispatch();
        if (destroyed) return;
        if (res && !res.success) appendError(res.error || t('chat.errorOccurred'));
      } catch (err) {
        if (!destroyed) appendError(err?.message || String(err));
      }
    }
  }

  /**
   * @param {boolean} streaming
   * @param {{ turnEnded?: boolean }} [opts] - `turnEnded: false` for the sites
   *   that lower the spinner while the SDK may still be mid-turn (a compact
   *   boundary, a tool-less `message_stop` that the `result` has yet to
   *   confirm). Those must not release a parked model/effort switch, which
   *   would then land in the middle of the answer being streamed.
   */
  function setStreaming(streaming, { turnEnded = true } = {}) {
    isStreaming = streaming;
    noteActivity();
    stopBtn.style.display = streaming ? '' : 'none';
    // Only meaningful while something is actually in the foreground.
    bgBtn.style.display = streaming ? '' : 'none';
    if (!streaming) bgBtn.disabled = false;
    chatView.classList.toggle('streaming', streaming);

    // The model and effort pickers used to be disabled for the whole turn.
    // That left the footer with two dead controls next to a composer that
    // happily queues the next message, and the permission-mode picker beside
    // them stayed live the whole time. They are enabled now; a pick made
    // mid-turn is held and pushed to the SDK when the turn ends.
    if (!streaming && turnEnded) {
      queuedMessages.onTurnEnd();
      flushPendingSelection();
      ticketsWiring.flushCards();
    }

    if (streaming) {
      turnFailed = false;
      elapsedTimer.start();
      syncComposerHint();
      setStatus('thinking', t('chat.thinking'));
    } else {
      // Leave the total on screen: the turn's duration is the answer the user
      // was counting for, and the next send clears it.
      elapsedTimer.stop();
      // Refresh contextual suggestions (placeholder rotation) after streaming ends
      contextSuggestions.setPostStreamTimer(setTimeout(() => contextSuggestions.refresh(), 300));
      // Flush SDK prompt suggestions accumulated during the turn
      if (getSetting('enableFollowupSuggestions') !== false) {
        followupChips.flush();
      }
      if (turnFailed) setStatus('error', t('chat.statusError'));
      else setStatus('idle', t('chat.ready') || 'Ready');
      // Back to the composer, unless the user is typing somewhere else: a
      // turn an agent started over tab_send ends whenever it ends.
      const typingIn = document.activeElement;
      if (!isTextEntry(typingIn) || wrapperEl.contains(typingIn)) inputEl.focus();
    }
  }

  function setStatus(state, text) {
    statusDot.className = `chat-status-dot ${state}`;
    statusTextEl.textContent = text || '';

    // Propagate to terminal tab status (blip, project list counter). Not for
    // the compaction an idle tab runs on its own: that turn leaves no result to
    // read, and going working then ready would mark the tab unread and count
    // it as the user's move.
    if (onStatusChange && idleCompaction?.kind !== 'warm') {
      switch (state) {
        case 'idle':
          onStatusChange('ready');
          break;
        case 'waiting':
          onStatusChange('working', 'waiting');
          break;
        case 'error': // ready for the next message, but the last one failed
          onStatusChange('ready', 'error');
          break;
        case 'working':
          onStatusChange('working', 'tool_calling');
          break;
        default: // thinking, responding
          onStatusChange('working', 'thinking');
          break;
      }
    }
  }

  function updateStatusInfo() {
    // Update model selector label from stream-detected model
    if (model) {
      // The stream reports the wire id the CLI actually served, which may be a
      // resolved alias — matchModel is what maps it back to a catalog row.
      const match = matchModel(allCatalogModels(), model);
      if (match) modelLabel.textContent = match.displayName;
      else modelLabel.textContent = uncataloguedModelLabel(model);
    }
    setContextGauge(inputTokens, currentContextLimit());
  }

  /**
   * Paint context usage as a filling ring.
   *
   * The exact figures moved to the hover overlay: a ratio is something you read
   * at a glance, and "4 / 1000K tokens" spent a footer slot on a number nobody
   * reads digit by digit.
   *
   * Only `--ctx-used` crosses over to CSS; the geometry that turns it into an
   * arc stays there, so an empty ring is the stylesheet's default and shows
   * from the first frame rather than waiting on the first result message.
   *
   * No `title`: the native tooltip takes about a second to appear and cannot be
   * styled. `aria-label` carries the same text for assistive tech without it.
   */
  function setContextGauge(used, limit) {
    const ratio = limit > 0 ? Math.max(0, Math.min(used / limit, 1)) : 0;
    statusTokens.style.setProperty('--ctx-used', String(ratio));
    // Pressure, not decoration: past three quarters a compaction is close, and
    // that is worth seeing without opening the breakdown.
    statusTokens.classList.toggle('warn', ratio >= 0.75 && ratio < 0.9);
    statusTokens.classList.toggle('danger', ratio >= 0.9);
    if (ratio > 0) Discovery.report('context:usage', { ratio, used, limit });
    // A tick on the ring where the CLI compacts on its own, when that is known
    // and falls inside the window: since CLI 2.1.334 most 1M models compact
    // near 400K, and a ring that reads 40% when the conversation compacts
    // looks broken without it.
    const point = compactionPointFor(limit);
    const marked = !!point && point.ratio > 0 && point.ratio < 1;
    statusTokens.classList.toggle('has-compact-mark', marked);
    if (marked) statusTokens.style.setProperty('--ctx-compact', String(point.ratio));
    else statusTokens.style.removeProperty('--ctx-compact');
    const compactText = compactionLineText(point);
    statusTokens.setAttribute(
      'aria-label',
      `${t('chat.contextWindowUsage') || 'Context window'}: ${contextSummaryText(used, limit)}`
        + (compactText ? `. ${compactText}` : '')
    );
  }

  /**
   * Where the CLI compacts this conversation, for the gauge (see
   * `compactionPoint` in shared/auto-compact.js): the CLI's own figure when
   * it has given one for this session and model, else the window this app
   * hands it (the handoff's, or the chat setting's), else nothing, since
   * only the CLI knows where its default lands for a model.
   */
  function compactionPointFor(limit) {
    const reported = reportedCompaction.sessionId === sessionId && reportedCompaction.model === model
      ? reportedCompaction.value
      : null;
    const configuredWindow = resolveAutoCompactWindow({
      handoffWindow: handoffCompactWindow(),
      setting: getSetting('chatAutoCompactWindow'),
    });
    return compactionPoint({ reported, configuredWindow, limit });
  }

  /** Keep what a `getContextUsage()` answer says about compaction, if anything. */
  function noteCompaction(usage) {
    const value = compactionFromContextUsage(usage);
    if (value) reportedCompaction = { sessionId, model, value };
  }

  /**
   * Ask the session where it compacts, at the end of a turn. The summary form
   * answers from the last response without the per-category token counts, so
   * this costs no API call. Asked again each turn rather than once: the CLI's
   * default may move as the conversation grows.
   */
  function refreshCompactionFromSession() {
    const getContextUsage = api?.chat?.getContextUsage;
    if (!sessionId || compactionFetchBusy || typeof getContextUsage !== 'function') return;
    compactionFetchBusy = true;
    const askedFor = sessionId;
    Promise.resolve()
      .then(() => getContextUsage({ sessionId: askedFor, detail: 'summary' }))
      .then(result => {
        if (destroyed || askedFor !== sessionId || !result?.success || !result.usage) return;
        noteCompaction(result.usage);
        updateStatusInfo();
      })
      .catch(() => {})
      .finally(() => { compactionFetchBusy = false; });
  }

  /** "371.3k", "1M", "820" — the compact shape the overlay reads in. */
  // ── Context usage overlay ───────────────────────────────────────────────
  //
  // Replaces the native `title`, which the OS holds back for about a second and
  // renders in its own chrome. This one paints on mouseenter from state already
  // in hand — no timer, no round trip — and the per-category breakdown
  // (SDK 0.2.86+) fills in underneath when a live session can supply it.
  let contextUsageBusy = false;

  function renderContextBreakdown(usage) {
    const rows = contextUsageRows(usage);
    if (!rows.length) return;
    const summed = rows.reduce((a, r) => a + r.tokens, 0);
    const total = Number(usage.totalTokens) || Number(usage.total) || summed;
    // The window the ring is drawn against stays the model's, so the overlay
    // cannot disagree with what sits behind it. The CLI's own `rawMaxTokens` is
    // the autocompact window, which is a different question.
    const limit = currentContextLimit();
    noteCompaction(usage);

    contextPopover.innerHTML = contextSummaryHtml(total, limit) + rows.map(row => {
      const pct = summed > 0 ? Math.min(100, (row.tokens / summed) * 100) : 0;
      return `
        <div class="ccp-row">
          <span class="ccp-label">${escapeHtml(row.name)}</span>
          <div class="ccp-bar"><div class="ccp-fill" style="width:${pct.toFixed(1)}%"></div></div>
          <span class="ccp-value">${escapeHtml(formatTokenCount(row.tokens))}</span>
        </div>`;
    }).join('') + compactionLineHtml(compactionPointFor(limit));

    // The CLI counted the window itself — that beats the last turn's usage, and
    // the ring should not keep showing a figure the overlay just corrected.
    if (total > 0) {
      inputTokens = total;
      setContextGauge(total, limit);
    }
  }

  /**
   * Show the overlay immediately, then enrich it.
   *
   * The summary is never left waiting on the fetch: a failed or absent
   * breakdown just means the overlay stays as it opened, which is still the
   * number the user came for.
   */
  function showContextOverlay() {
    const limit = currentContextLimit();
    contextPopover.innerHTML = contextSummaryHtml(inputTokens, limit) + compactionLineHtml(compactionPointFor(limit));
    contextPopover.hidden = false;
    if (!sessionId || contextUsageBusy) return;
    contextUsageBusy = true;
    api.chat.getContextUsage({ sessionId })
      .then(result => {
        // The pointer may have left while this was in flight.
        if (!contextPopover.hidden && result?.success && result.usage) {
          renderContextBreakdown(result.usage);
        }
      })
      .catch(() => {})
      .finally(() => { contextUsageBusy = false; });
  }

  /**
   * Ask the session for its own count of the window where the stream carries
   * no figure of its own: a compact boundary without `post_tokens`. A frame
   * that lands while the request is in flight describes a later state and
   * wins — the ring only moves if nothing else has moved it meanwhile.
   */
  function refreshContextGaugeFromSession() {
    if (!sessionId) return;
    const before = inputTokens;
    api.chat.getContextUsage({ sessionId })
      .then(result => {
        const total = Number(result?.usage?.totalTokens);
        if (!result?.success || !(total > 0) || inputTokens !== before) return;
        inputTokens = total;
        updateStatusInfo();
      })
      .catch(() => {});
  }

  function hideContextBreakdown() {
    contextPopover.hidden = true;
  }

  statusTokens.addEventListener('mouseenter', showContextOverlay);
  statusTokens.addEventListener('mouseleave', hideContextBreakdown);
  statusTokens.addEventListener('focus', showContextOverlay);
  statusTokens.addEventListener('blur', hideContextBreakdown);

  // ── Context handoff ─────────────────────────────────────────────────────
  //
  // Past the threshold set in the chat settings, the session writes a handoff
  // summary as one more turn, then the tab moves on to a new session that opens
  // on it (chat/contextHandoff.js). The old session is left whole on disk; the
  // tab keeps it on screen above a divider.
  function handoffThreshold() {
    if (peer || !getSetting('contextHandoffEnabled')) return 0;
    return normalizeHandoffThreshold(getSetting('contextHandoffThreshold'));
  }

  /** The CLI's compaction window while the handoff is on, null otherwise. */
  function handoffCompactWindow() {
    const threshold = handoffThreshold();
    return threshold > 0 ? autoCompactWindowFor(threshold) : null;
  }

  /**
   * Nothing may be cut off or left behind by closing the session: no turn
   * running, no message waiting in the CLI's queue or behind a parked switch,
   * no background task still working for it.
   */
  function canHandOff() {
    if (destroyed || !sessionId || !sdkSessionId) return false;
    if (isStreaming || switchingAccount || pendingQueuedSends.length) return false;
    if (messagesEl.querySelector('.chat-msg-user.queued')) return false;
    const owned = taskOwnerKey ? tasksStore.listTasksForOwner(taskOwnerKey) : [];
    return !owned.some(task => task.status === 'running');
  }

  /**
   * The line between the two sessions. Live, the summary sits right above it as
   * the old session's last answer; a replayed transcript of the new session
   * has nothing above, so it carries the summary itself, folded.
   */
  function buildHandoffDivider(seed, { withSummary = false } = {}) {
    const el = document.createElement('div');
    el.className = 'chat-handoff-divider';
    el.dataset.serializable = '1';
    const label = seed.reason === 'idle'
      ? t('chat.idleResumeDivider', { tokens: formatTokenCount(seed.tokens || 0) })
      : t('chat.handoffDivider', { tokens: formatTokenCount(seed.tokens || 0) });
    let html = `<div class="chat-handoff-line"><span class="chat-handoff-label">${escapeHtml(label)}</span></div>`;
    if (withSummary && seed.summary) {
      html += `<details class="chat-handoff-summary"><summary>${escapeHtml(t('chat.handoffSummary'))}</summary>`
        + `<div class="chat-msg-content">${renderMarkdown(seed.summary)}</div></details>`;
    }
    el.innerHTML = html;
    return el;
  }

  /**
   * Open the new session on messages typed while the summary was being written,
   * the way an account switch restarts a tab: same start options, no resume.
   */
  async function startHandedOffSession(seed, held) {
    if (destroyed || !held.length || !lastStartOpts) return;
    const [first, ...rest] = held;
    sessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    taskOwnerKey = tasksStore.claimSession(taskOwnerKey || sessionId, sessionId);
    if (onSessionStart) onSessionStart(sessionId);
    const startOpts = {
      ...lastStartOpts,
      sessionId,
      prompt: buildHandoffSeed({ ...seed, text: first.text }),
      images: first.images || [],
      documents: first.documents || [],
      mentions: first.mentions || [],
      userMessageUuid: first.userMessageUuid || null,
      model: requestedModel(),
      effort: selectedEffort,
      permissionMode: selectedMode,
      autoCompactWindow: handoffCompactWindow(),
      resumeSessionId: null,
      forkSession: false,
      resumeSessionAt: null,
      resumeDropsTurn: null,
    };
    lastStartOpts = { ...startOpts };
    turnHadAssistantContent = false;
    turnErrorShown = false;
    setStreaming(true);
    appendThinkingIndicator();
    const res = await startChatSession(startOpts);
    if (!res) return;
    if (!res.success) {
      sessionId = null;
      contextHandoff.restoreSeed(seed);
      appendError(res.error || t('chat.errorOccurred'));
      setStreaming(false);
      return;
    }
    if (res.remote) remoteChat.showWarnings(res.remote.warnings);
    for (const m of rest) {
      const sent = await api.chat.send({
        sessionId,
        text: m.text,
        images: m.images || [],
        documents: m.documents || [],
        mentions: m.mentions || [],
        userMessageUuid: m.userMessageUuid || null,
      });
      if (destroyed) return;
      if (!sent.success) appendError(sent.error || t('chat.errorOccurred'));
    }
  }

  const contextHandoff = createContextHandoff({
    getThreshold: handoffThreshold,
    getUsedTokens: () => inputTokens,
    canStart: canHandOff,
    getCliSessionId: () => sdkSessionId,
    sendRequest: (text) => api.chat.send({
      sessionId,
      text,
      images: [],
      documents: [],
      mentions: [],
      userMessageUuid: crypto.randomUUID(),
    }),
    onSummarizing({ tokens, threshold, reason }) {
      appendSystemNotice(reason === 'account'
        ? t('accounts.switchSummaryWriting', { tokens: formatTokenCount(tokens) })
        : reason === 'idle'
          ? t('chat.idleSummaryWriting', { idle: formatIdle(idleResume?.idleMs || 0), tokens: formatTokenCount(tokens) })
          : t('chat.handoffStarting', {
            tokens: formatTokenCount(tokens),
            threshold: formatTokenCount(threshold),
          }), 'handoff');
      turnHadAssistantContent = false;
      turnErrorShown = false;
      setStreaming(true);
      appendThinkingIndicator();
      setStatus('thinking', t('chat.handoffSummarizing'));
    },
    onReady(seed, held) {
      // Forget the old session before closing it, so its last events (the
      // interrupted `done` a close sends) find no tab to land in. A summary
      // written elsewhere comes after the switch has closed it already.
      const previous = sessionId;
      sessionId = null;
      sdkSessionId = null;
      sessionBrief.sync();
      if (previous) api.chat.close({ sessionId: previous });
      // A mirror to claude.ai belonged to that session and ended with it
      if (remoteMirrored) paintRemoteBtn(false, null);
      // The new session starts from nothing but the summary; its first frame
      // reports what that comes to.
      inputTokens = 0;
      updateStatusInfo();
      // The new session's turn draws its own spinner, under the divider
      if (seed.reason === 'idle') removeThinkingIndicator();
      // Written elsewhere, the summary is on screen nowhere else
      const divider = buildHandoffDivider(seed, { withSummary: !!seed.elsewhere });
      messagesEl.appendChild(divider);
      scrollToBottom();
      if (seed.reason === 'idle') {
        openIdleResume(seed, held, divider);
        return;
      }
      if (seed.reason === 'account' && pendingSwitch) {
        openSwitchedSession(seed, held);
        return;
      }
      if (held.length) startHandedOffSession(contextHandoff.takeSeed(), held);
    },
    async onFailed(held, { reason } = {}) {
      removeThinkingIndicator();
      if (isStreaming) setStreaming(false);
      if (reason === 'account' && pendingSwitch) {
        await switchSummaryFailed(held);
        return;
      }
      if (reason === 'idle') {
        // The conversation was left as it was: it takes the message with its
        // whole history, as it would have without the summary.
        idleResume = null;
        appendSystemNotice(t('chat.idleSummaryFailed'), 'handoff');
        await sendHeld(held);
        return;
      }
      appendSystemNotice(t('chat.handoffFailed'), 'handoff');
      // The old session is still there: what was typed meanwhile goes to it.
      for (const m of held) {
        if (destroyed || !sessionId) return;
        const sent = await api.chat.send({ sessionId, ...m });
        if (destroyed) return;
        if (!sent.success) appendError(sent.error || t('chat.errorOccurred'));
      }
    },
  });

  // ── Idle compaction ──────────────────────────────────────────────────────
  //
  // A conversation that sits idle loses its prompt cache after an hour, and its
  // next message then re-reads the whole history at twice the input price
  // (chat/idleCompact.js). Before that, it is compacted on a cache that is
  // still warm; after that, the message that would wake it waits for a summary
  // or a compaction. Both leave a line in the conversation with the size before
  // and after.

  function idleCompactEnabled() {
    return !peer && getSetting('idleCompactEnabled') !== false;
  }

  function hasRunningTasks() {
    return !!taskOwnerKey && tasksStore.listTasksForOwner(taskOwnerKey).some(task => task.status === 'running');
  }

  /** A sleeping or restored conversation this tab resumes as it is (not a fork). */
  function asleepAndResumable() {
    return !sessionId && !!pendingResumeId && !pendingForkSession && !pendingResumeAt;
  }

  /**
   * What the message about to be sent needs first: nothing, a summary, or a
   * compaction. Read before the send marks the tab as streaming.
   *
   * @param {string} text - what was typed
   * @returns {{action: 'send'|'compact'|'summary', idleMs: number, tokens: number}}
   */
  function idleSendPlan(text) {
    const now = Date.now();
    const lastApiAt = warmCompaction?.lastApiAt || 0;
    const live = !!(sessionId && sdkSessionId);
    const action = bypassesGuard(text) ? 'send' : planIdleSend({
      enabled: idleCompactEnabled(),
      tokens: inputTokens,
      lastApiAt,
      now,
      resumable: live || asleepAndResumable(),
      midTurn: isStreaming || isAborting || switchingAccount || !!pendingSwitch || !!idleCompaction
        || contextHandoff.isSummarizing() || pendingQueuedSends.length > 0
        || !!messagesEl.querySelector(UNANSWERED_CARDS),
      liveTasks: live && hasRunningTasks(),
      // A forked resume reads the transcript on this machine
      canSummarize: !remoteChat.isRemote && lastStartOpts?.persistSession !== false,
    });
    return { action, idleMs: idleFor(lastApiAt, now), tokens: inputTokens };
  }

  /**
   * The cache is cold and nothing runs in the session: Haiku summarizes it from
   * outside, with no prompt cache (ChatService.writeHandoffSummary), and the
   * message opens a new session on that summary (contextHandoff's onReady).
   * The old session is left whole on disk, and stays the conversation's until
   * the summary is in.
   */
  function resumeOnSummary(message, { idleMs, tokens }) {
    const previousSessionId = sdkSessionId || pendingResumeId;
    const accountId = conversationAccountId();
    idleResume = { accountId, idleMs, tokens };
    contextHandoff.summarizeElsewhere({
      reason: 'idle',
      tokens,
      previousSessionId,
      write: async (prompt) => {
        const res = await api.chat.handoffSummary({
          cwd: lastStartOpts?.cwd || project.path,
          accountId: accountId ?? null,
          resumeSessionId: previousSessionId,
          prompt,
        });
        return res?.success ? res.summary : null;
      },
    });
    contextHandoff.hold(message);
  }

  /** The summary is in: the held messages open the new session on it. */
  function openIdleResume(seed, held, divider) {
    // The new session replaces the old one rather than resuming it
    pendingResumeId = null;
    pendingForkSession = false;
    pendingResumeAt = null;
    pendingDropsTurn = null;
    wakingFromHibernation = false;
    seed.accountId = idleResume?.accountId ?? null;
    idleResume = { ...(idleResume || {}), divider, before: seed.tokens || 0 };
    if (held.length) sendHeld(held);
  }

  /**
   * The new session's first measure of its window: the divider says what the
   * conversation came down to.
   */
  function noteIdleResumeSize(tokens) {
    if (!idleResume?.divider || !(tokens > 0)) return;
    const label = idleResume.divider.querySelector('.chat-handoff-label');
    if (label) {
      label.textContent = t('chat.idleResumeDividerAfter', {
        before: formatTokenCount(idleResume.before),
        after: formatTokenCount(tokens),
      });
    }
    idleResume = null;
  }

  /**
   * Send messages that waited on a summary or a compaction: the first opens a
   * session when there is none (a new one on the summary, or the sleeping one
   * resumed), the rest follow it.
   */
  async function sendHeld(held) {
    if (destroyed || !held?.length) return;
    const [first, ...rest] = held;
    turnHadAssistantContent = false;
    turnErrorShown = false;
    if (!isStreaming) setStreaming(true);
    appendThinkingIndicator();
    if (!sessionId) {
      const opened = await openSession({ prompt: first.text, images: first.images, documents: first.documents, mentions: first.mentions, userMessageUuid: first.userMessageUuid });
      if (!opened?.success) {
        idleResume = null;
        return;
      }
    } else {
      const sent = await api.chat.send({ sessionId, ...first });
      if (destroyed) return;
      if (!sent.success) appendError(sent.error || t('chat.errorOccurred'));
    }
    for (const m of rest) {
      if (destroyed || !sessionId) return;
      const sent = await api.chat.send({ sessionId, ...m });
      if (destroyed) return;
      if (!sent.success) appendError(sent.error || t('chat.errorOccurred'));
    }
  }

  /**
   * Run the CLI's own /compact on this conversation, which keeps its session
   * and its background tasks: before the cache expires (`warm`), or after it
   * when the session cannot be replaced (`cold`). A sleeping tab is resumed
   * for it, which still reads the cache (measured), and goes back to sleep.
   *
   * @param {{kind: 'warm'|'cold', idleMs: number, tokens: number, held?: Object[]}} run
   * @returns {Promise<void>} settles once the compaction is over
   */
  function runIdleCompaction({ kind, idleMs, tokens, held = [] }) {
    if (destroyed || idleCompaction) return Promise.resolve();
    return new Promise((resolve) => {
      idleCompaction = { kind, idleMs, tokens, held, wasAsleep: !sessionId, compacted: false, resolve };
      // Resumed only to compact: not a session starting, to the workflows
      if (kind === 'warm' && !sessionId) wakingFromHibernation = true;
      turnHadAssistantContent = false;
      turnErrorShown = false;
      setStreaming(true);
      appendThinkingIndicator();
      const request = sessionId
        ? api.chat.send({ sessionId, text: IDLE_COMPACT_COMMAND, images: [], documents: [], mentions: [], userMessageUuid: crypto.randomUUID() })
        : openSession({ prompt: IDLE_COMPACT_COMMAND });
      Promise.resolve(request)
        .then((res) => { if (!res?.success) finishIdleCompaction(); })
        .catch(() => finishIdleCompaction());
    });
  }

  /** The compaction's boundary: the line in the conversation, before and after. */
  function noteIdleCompacted(message) {
    if (!idleCompaction) return false;
    // A turn that only compacts carries no assistant message, which is where
    // the tab otherwise learns its CLI id: a resumed session would not know it
    // could go back to sleep.
    if (message.session_id && !sdkSessionId) {
      sdkSessionId = message.session_id;
      transcriptSessions.add(sdkSessionId);
    }
    const meta = message.compact_metadata || {};
    const before = Number(meta.pre_tokens) || idleCompaction.tokens;
    const after = contextTokensFromMessage(message);
    idleCompaction.compacted = true;
    appendSystemNotice(t(idleCompaction.kind === 'warm' ? 'chat.idleCompacted' : 'chat.idleCompactedCold', {
      idle: formatIdle(idleCompaction.idleMs),
      before: formatTokenCount(before),
      after: after > 0 ? formatTokenCount(after) : '?',
    }), 'compact');
    return true;
  }

  /**
   * The tab is going away mid-compaction. Its stream listeners go with it, so
   * nothing would ever call finishIdleCompaction(), and the promise the warm
   * timer handed to the shared limiter would hold its slot forever: three tabs
   * closed like that and no tab is compacted again until a restart. Settle it
   * here, quietly: no line, nothing sent, the view is being torn down.
   */
  function abandonIdleCompaction() {
    const run = idleCompaction;
    if (!run) return;
    idleCompaction = null;
    run.resolve();
  }

  /** The compaction turn is over, done or not: what waited on it goes out. */
  function finishIdleCompaction() {
    const run = idleCompaction;
    if (!run) return;
    idleCompaction = null;
    if (!run.compacted) appendSystemNotice(t(run.held.length ? 'chat.idleCompactFailedSend' : 'chat.idleCompactFailed'), 'compact');
    run.resolve();
    if (destroyed) return;
    if (run.held.length) {
      sendHeld(run.held);
      return;
    }
    // Woken only for this: back to sleep, unless the user came to it meanwhile
    if (run.wasAsleep && sessionId && !isStreaming && !sendLock && !isActiveTab()) hibernateSession();
  }

  // ── Idle sleep ──
  //
  // Closes the session of a tab left idle and puts the tab back in the state a
  // restored tab is in: the conversation stays on screen, and the next message
  // resumes it with `--resume`. Nothing on screen says so.

  const UNANSWERED_CARDS = '.chat-perm-card:not(.resolved), .chat-question-card:not(.resolved), .chat-plan-card:not(.resolved)';

  function isActiveTab() {
    // A view not owned by a terminal tab cannot say whether it is shown, so it
    // counts as open and never sleeps.
    if (terminalId == null) return true;
    // A pane of the split view on screen is open too, focused or not.
    if (wrapperEl.classList.contains('split-pane') && wrapperEl.parentElement?.classList.contains('is-split')) return true;
    try {
      const { getActiveTerminal } = require('../../state');
      return getActiveTerminal() === terminalId;
    } catch { return true; }
  }

  function hibernateSession() {
    if (destroyed || !sessionId || !sdkSessionId) return;
    // Forget the session before closing it, as the handoff does, so its last
    // events find no tab to land in.
    const previous = sessionId;
    sessionId = null;
    pendingResumeId = sdkSessionId;
    pendingForkSession = false;
    pendingResumeAt = null;
    pendingDropsTurn = null;
    wakingFromHibernation = true;
    api.chat.close({ sessionId: previous, hibernate: true });
  }

  idleHibernation = createIdleHibernation({
    getDelayMs: () => hibernateDelayMs(getSetting('chatHibernateMinutes')),
    getState: () => ({
      hasSession: !!sessionId,
      // Without its id, or with a transcript never written to disk
      // (ephemeral chats), the conversation could not be picked up again.
      resumable: !!sdkSessionId && lastStartOpts?.persistSession !== false,
      active: isActiveTab(),
      busy: isStreaming || isAborting || sendLock || switchingAccount
        || !!remoteChat.isConnectionLost?.(),
      waitingOnUser: !!messagesEl.querySelector(UNANSWERED_CARDS)
        || !!(terminalId != null && getTerminal(terminalId)?.pendingPermission),
      queued: !!(pendingModelPush || pendingEffortPush || pendingQueuedSends.length),
      handoff: contextHandoff.isSummarizing(),
      runningTasks: tasksStore.listTasksForOwner(taskOwnerKey).some(task => task.status === 'running'),
      shared: remoteMirrored,
    }),
    hibernate: hibernateSession,
  });

  warmCompaction = createWarmCompaction({
    getState: () => ({
      enabled: idleCompactEnabled(),
      tokens: inputTokens,
      // A live session, or a sleeping one this machine can resume as it is
      resumable: !!(sessionId && sdkSessionId)
        || (asleepAndResumable() && !remoteChat.isRemote && lastStartOpts?.persistSession !== false),
      busy: isStreaming || isAborting || sendLock || switchingAccount || !!pendingSwitch || !!idleCompaction
        || !!remoteChat.isConnectionLost?.()
        // Its account would refuse the compaction too
        || autoResume.isLimited(),
      waitingOnUser: !!messagesEl.querySelector(UNANSWERED_CARDS)
        || !!(terminalId != null && getTerminal(terminalId)?.pendingPermission),
      queued: !!(pendingModelPush || pendingEffortPush || pendingQueuedSends.length)
        || !!messagesEl.querySelector('.chat-msg-user.queued'),
      handoff: contextHandoff.isSummarizing() || contextHandoff.phase === 'ready',
    }),
    compact: ({ idleMs, tokens }) => runIdleCompaction({ kind: 'warm', idleMs, tokens }),
  });

  let userHasScrolled = false;
  let hasNewMessages = false;
  let lastScrollHeight = 0, lastViewportHeight = 0;
  // Where the app itself last put the view while keeping it still
  let placedTop = null;
  const notePlaced = () => { placedTop = messagesEl.scrollTop; };
  // Set by the resume path: pulls in older history as the user scrolls up
  let onNearHistoryTop = null;

  // Create scroll-to-bottom button
  const scrollButton = document.createElement('button');
  scrollButton.className = 'chat-scroll-to-bottom';
  scrollButton.style.display = 'none';
  scrollButton.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="6 9 12 15 18 9"/>
    </svg>
  `;
  scrollButton.title = 'New messages below';
  chatView.appendChild(scrollButton);

  scrollButton.addEventListener('click', () => {
    userHasScrolled = false;
    hasNewMessages = false;
    scrollButton.classList.remove('has-new-messages');
    scrollButton.style.display = 'none';
    // Whatever streamed in while the reader was scrolled up is detached below;
    // without this the jump lands on the pruner's marker, not on the newest turn.
    transcriptPruner?.drainBelow();
    messagesEl.scrollTop = messagesEl.scrollHeight;
  });

  // Detect when user manually scrolls
  messagesEl.addEventListener('scroll', () => {
    if (!messagesEl.clientHeight) return; // Hidden restored tabs have no scroll geometry.
    const isAtBottom = messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 50;
    const layoutChanged = messagesEl.scrollHeight !== lastScrollHeight || messagesEl.clientHeight !== lastViewportHeight;
    // A reveal, image/diagram load or resize is not an instruction to stop
    // following the tail. Only a scroll in the same layout changes that intent.
    // Nor is a position the app wrote: the pruner takes out at the top what the
    // stream adds at the bottom, and cards of one size leave the height unchanged.
    const placedByApp = placedTop !== null && Math.abs(messagesEl.scrollTop - placedTop) < 2;
    if (!placedByApp) placedTop = null;
    if (isAtBottom) userHasScrolled = false;
    else if (!layoutChanged && !placedByApp) userHasScrolled = true;
    lastScrollHeight = messagesEl.scrollHeight;
    lastViewportHeight = messagesEl.clientHeight;
    if (!userHasScrolled && (layoutChanged || !isAtBottom)) scrollToBottom();

    if (!layoutChanged || userHasScrolled || isAtBottom) {
      if (onNearHistoryTop) onNearHistoryTop();
      transcriptPruner?.onScroll();
    }

    if (isAtBottom) {
      userHasScrolled = false;
      hasNewMessages = false;
      scrollButton.classList.remove('has-new-messages');
      scrollButton.style.display = 'none';
    }
  });

  let _scrollRafId = null;
  function scrollToBottom() {
    if (!userHasScrolled) {
      if (!_scrollRafId) {
        _scrollRafId = requestAnimationFrame(() => {
          _scrollRafId = null;
          if (userHasScrolled || !messagesEl.clientHeight) return;
          transcriptPruner?.drainBelow();
          lastScrollHeight = messagesEl.scrollHeight;
          lastViewportHeight = messagesEl.clientHeight;
          messagesEl.scrollTop = messagesEl.scrollHeight;
        });
      }
    } else {
      hasNewMessages = true;
      scrollButton.classList.add('has-new-messages');
      scrollButton.style.display = '';
    }
  }

  // Follow late markdown layout and tabs restored while hidden. Observe direct
  // message boxes, since the scroller's own height does not grow with its content.
  const scrollResizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (!userHasScrolled) scrollToBottom();
  }) : null;
  scrollResizeObserver?.observe(messagesEl);
  for (const child of messagesEl.children) scrollResizeObserver?.observe(child);
  const scrollChildrenObserver = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) if (node.nodeType === 1) scrollResizeObserver?.unobserve(node);
      for (const node of record.addedNodes) if (node.nodeType === 1) scrollResizeObserver?.observe(node);
    }
  });
  scrollChildrenObserver.observe(messagesEl, { childList: true });
  // Upward wheel intent wins even if an asynchronous layout lands in this frame.
  messagesEl.addEventListener('wheel', event => {
    if (event.deltaY < 0 && messagesEl.scrollHeight > messagesEl.clientHeight) userHasScrolled = true;
  }, { passive: true });

  // Reset scroll detection when user sends a new message
  function resetScrollDetection() {
    userHasScrolled = false;
    scrollToBottom();
  }

  // Keep the mounted transcript bounded — interaction latency (tab reveal,
  // typing, selection) scales with mounted element count, not visible content.
  transcriptPruner = createTranscriptPruner({
    messagesEl,
    isPinnedToBottom: () => !userHasScrolled,
    translate: t,
    // An allowlist, not a denylist: an entry is held as markup only where this
    // file has vouched that nothing in it depends on a listener bound to that
    // element or on a reference kept here. A card type added later is not
    // serialized until someone says so, which is the safe direction to fail.
    canSerialize: (el) => el.dataset?.serializable === '1',
    onPlaced: notePlaced,
  });
  transcriptPruner.observe();
  const apiRetry = createApiRetry({ messagesEl, onShow: (text) => { removeThinkingIndicator(); setStatus('thinking', text); scrollToBottom(); } });

  // ── IPC: SDK Messages ──

  const unsubMessage = api.chat.onMessage(({ sessionId: sid, message }) => {
    if (sid !== sessionId) return;
    noteActivity();
    queuedMessages.onFrame(message);
    if (message.type === 'command_lifecycle') return;
    // Any frame of a reply or a result says the API answered
    if (message.type !== 'system') apiRetry.clear();
    // The main loop's calls are what keep its prompt cache alive
    if (isMainApiCall(message)) {
      warmCompaction?.noteApiCall();
      autoResume.onAnswered();
    }

    // Route subagent messages to their card (messages with parent_tool_use_id)
    const parentId = message.parent_tool_use_id;
    if (parentId) {
      let subInfo = findSubagentByParentId(parentId);
      if (!subInfo && opensOrphanCard(message)) subInfo = adoptOrphanSubagent(parentId);
      if (subInfo) {
        noteSubagentContext(subInfo, message);
        handleSubagentMessage(subInfo, message);
        return;
      }
      // A subagent's own frame with no card to go to is still not the main
      // thread's: drawing it there is what hid an open question.
      if (isSubagentCardFrame(message)) return;
    }

    // Stream events (partial messages)
    if (message.type === 'stream_event' && message.event) {
      handleStreamEvent(message.event);
      return;
    }

    // System messages
    if (message.type === 'system') {
      // A refusal fallback's end-of-turn notice names what it retracted again
      superseded.onFrame(message);
      if (message.subtype === 'init') {
        // Clear initializing indicator (runtime resolved, SDK ready)
        if (_initSecondaryTimer) { clearTimeout(_initSecondaryTimer); _initSecondaryTimer = null; }
        const initIndicator = messagesEl.querySelector('.chat-initializing-indicator');
        if (initIndicator) initIndicator.remove();
        model = message.model || '';
        updateStatusInfo();
        appendSessionModelNotice();
        // Capture available slash commands for autocomplete
        if (message.slash_commands && Array.isArray(message.slash_commands)) {
          slashCommands = message.slash_commands;
        }
      } else if (message.subtype === 'api_retry') {
        apiRetry.show(message);
      } else if (message.subtype === 'permission_denied') {
        // Its result follows, and says why on the call's own card
        if (message.tool_use_id) refusedCalls.add(message.tool_use_id);
      } else if (message.subtype === 'session_writes_lost') {
        appendSystemNotice(t('chat.writesLost'), 'warning');
      } else if (cliNoticeText(message)) {
        appendSystemNotice(cliNoticeText(message), 'warning');
      } else if (message.subtype === 'status' && message.status === 'compacting') {
        removeThinkingIndicator();
        appendCompactingIndicator();
        setStatus('thinking', t('chat.compacting') || 'Compacting...');
      } else if (message.subtype === 'compact_boundary') {
        removeCompactingIndicator();
        removeThinkingIndicator();
        // An idle conversation's compaction says why, and what it came down to
        if (!noteIdleCompacted(message)) {
          const preTokens = message.compact_metadata?.pre_tokens;
          const notice = preTokens
            ? t('chat.compacted', { tokens: preTokens.toLocaleString() }) || `Conversation compacted (${preTokens.toLocaleString()} tokens before)`
            : t('chat.compactedSimple') || 'Conversation compacted';
          appendSystemNotice(notice, 'compact');
        }
        // The window just emptied; without this the ring stays full until the
        // next turn's first frame reports the new prefix. The boundary says
        // what survived on CLIs new enough to report it. An older one says
        // nothing, and a manual /compact ends the turn, so no frame would come
        // along to bring the ring down — ask the session for its count instead.
        const postTokens = contextTokensFromMessage(message);
        if (postTokens > 0) {
          inputTokens = postTokens;
          updateStatusInfo();
        } else {
          refreshContextGaugeFromSession();
        }
        // The boundary lowers the spinner, but the SDK is not necessarily done:
        // an auto-compact happens mid-turn. Not a turn end for the purpose of
        // releasing a parked model/effort switch.
        setStreaming(false, { turnEnded: false });
      } else if (message.subtype === 'task_started') {
        const taskId = message.task_id;
        if (taskId) {
          bgTaskStore.update(taskId, {
            status: 'running',
            description: message.description || '',
            taskType: message.task_type || '',
            workflowName: message.workflow_name || '',
            prompt: message.prompt || '',
            toolUseId: message.tool_use_id || '',
            startedAt: Date.now(),
          });
        }
        // Also route to a matching subagent card (SDK 0.2.45+)
        const subInfo = message.tool_use_id ? findSubagentByParentId(message.tool_use_id) : null;
        if (subInfo) {
          applySubagentProgress(subInfo, message);
        }
      } else if (message.subtype === 'task_progress') {
        const taskId = message.task_id;
        if (taskId) {
          const patch = { status: 'running' };
          if (message.description) patch.description = message.description;
          if (message.last_tool_name) patch.lastToolName = message.last_tool_name;
          if (message.summary) patch.summary = message.summary;
          if (message.usage) patch.usage = message.usage;
          if (message.tool_use_id) patch.toolUseId = message.tool_use_id;
          bgTaskStore.update(taskId, patch);
        }
        const subInfo = message.tool_use_id ? findSubagentByParentId(message.tool_use_id) : null;
        if (subInfo) {
          applySubagentProgress(subInfo, message);
        }
      } else if (message.subtype === 'task_notification') {
        const taskId = message.task_id;
        if (taskId) {
          bgTaskStore.update(taskId, {
            status: message.status || 'completed',
            summary: message.summary || '',
            outputFile: message.output_file || '',
            usage: message.usage || undefined,
            toolUseId: message.tool_use_id || undefined,
            endedAt: Date.now(),
            durationMs: durationOf(message) ?? undefined,
            resumeReason: resumeReasonOf(message) || undefined,
          });
        }
        const subInfo = message.tool_use_id ? findSubagentByParentId(message.tool_use_id) : null;
        if (subInfo) {
          applySubagentProgress(subInfo, message);
        }
        // An adopted card has no Agent result to close it: this is its end.
        const orphan = message.tool_use_id ? orphanSubagents.get(message.tool_use_id) : null;
        if (orphan && !orphan.completed) {
          completeSubagentCard(orphan.card);
          orphan.completed = true;
        }
      } else if (message.subtype === 'task_updated') {
        const taskId = message.task_id;
        const patch = message.patch || {};
        if (taskId) {
          const mapped = {};
          if (patch.status) mapped.status = patch.status;
          if (patch.description) mapped.description = patch.description;
          if (patch.end_time) mapped.endedAt = patch.end_time;
          if (patch.error) mapped.error = patch.error;
          if (typeof patch.is_backgrounded === 'boolean') mapped.isBackgrounded = patch.is_backgrounded;
          if (Object.keys(mapped).length) bgTaskStore.update(taskId, mapped);
        }
      }
      return;
    }

    // Tool progress ticks — update elapsed time for background tasks.
    if (message.type === 'tool_progress') {
      const taskId = message.task_id;
      if (taskId) {
        const patch = { elapsedSeconds: message.elapsed_time_seconds };
        if (message.tool_name) patch.lastToolName = message.tool_name;
        bgTaskStore.update(taskId, patch);
      }
      return;
    }

    // Full assistant message (backup for non-streaming or tool use detection)
    if (message.type === 'assistant') {
      // One API call's input side is the window occupancy at that moment; the
      // result message's usage is the turn's total over every call it made, so
      // reading the gauge off the result made a tool-heavy turn stack several
      // ~300K prefixes into "1.1M / 1M (109%)". Streamed frames of one call
      // repeat that call's usage — the compare keeps the repaint to one.
      const frameTokens = contextTokensFromMessage(message);
      if (frameTokens > 0 && frameTokens !== inputTokens) {
        inputTokens = frameTokens;
        updateStatusInfo();
      }
      // A conversation that moved to a new session on a summary: its first
      // frame is what the conversation came down to
      if (idleResume?.divider && frameTokens > 0) noteIdleResumeSize(frameTokens);
      handleAssistantMessage(message);
      // After the draw: the frame claims what it drew, then takes back what
      // it replaces (`supersedes`)
      superseded.onFrame(message);
      logAnswer(message, frameTokens);
      return;
    }

    // User messages carry tool_result blocks after a tool runs — reuse the
    // same block walker (handleAssistantMessage inspects msg.message.content).
    if (message.type === 'user') {
      handleAssistantMessage(message);
      superseded.onFrame(message);
      return;
    }

    // Result — update stats. Also detect SDK errors.
    if (message.type === 'result') {
      superseded.onFrame(message);
      // Whatever stopped the turn stopped its calls
      settleToolCards('stopped');
      // No gauge update here: `message.usage` is the turn's total across every
      // API call it made, not what occupies the window. The assistant frames
      // above carry that.
      if (message.model) model = message.model;
      const reportedWindow = contextWindowFromResult(message, model);
      if (reportedWindow > 0) reportedContextWindow = { model, tokens: reportedWindow };
      updateStatusInfo();
      refreshCompactionFromSession();

      // Handle SDK errors (error_during_execution, error_max_turns, etc.)
      if (message.is_error || (message.subtype && message.subtype !== 'success')) {
        removeThinkingIndicator();
        finalizeStreamBlock();
        if (!isAborting) {
          let errorMsg;
          if (message.subtype === 'error_max_turns') {
            // num_turns is what the run actually reached, so it is the cap that
            // was applied. The setting is only read when the session starts —
            // editing it mid-session would otherwise report a limit that was
            // never in force.
            errorMsg = t('chat.errorMaxTurns', { count: message.num_turns || getSetting('maxTurns') || '?' });
          } else if (message.subtype === 'error_max_budget_usd') {
            errorMsg = t('chat.errorMaxBudget', { cost: message.total_cost_usd?.toFixed(2) || '?' });
          } else if (message.subtype === 'error_during_execution') {
            const errors = message.errors || [];
            // Stopped from another screen (a phone, another computer): the
            // CLI only leaves a line for its own developers.
            const internal = errors.length > 0 && errors.every(err => String(err).startsWith('[ede_diagnostic]'));
            if (internal) { if (!messagesEl.lastElementChild?.querySelector('.chat-msg-aborted')) appendInterruptedMarker(); }
            else errorMsg = errors.length ? errors.join('\n') : t('chat.errorExecution');
          } else {
            const errors = message.errors || [];
            if (errors.length) {
              errorMsg = errors.join('\n');
            } else if (message.subtype === 'success') {
              // In-band API failure (e.g. 529 Overloaded): the result keeps
              // subtype 'success' with is_error set — never echo that subtype
              // as the error text, and skip the banner entirely when the
              // assistant-level error for this turn is already on screen.
              errorMsg = turnErrorShown ? null
                : (message.api_error_status >= 500 ? t('chat.errorServer') : t('chat.errorOccurred'));
            } else {
              errorMsg = message.subtype || t('chat.errorOccurred');
            }
          }
          if (errorMsg) appendError(errorMsg);
          if (!turnErrorShown && message.api_error_status >= 500) autoResume.onOutage('server');
        }
        isAborting = false;
        setStreaming(false);
      } else {
        // Successful result (e.g. slash commands like /usage, /compact, /clear)
        // Finalize any pending UI state
        removeThinkingIndicator();
        finalizeStreamBlock();
        // Display result text only for slash commands (no streamed content was shown)
        if (message.result && typeof message.result === 'string' && !turnHadAssistantContent) {
          appendSystemNotice(message.result, 'command');
        }
        setStreaming(false);
      }
      // After the turn's own UI has settled: the summary is on screen before
      // the divider goes under it.
      if (!contextHandoff.onTurnResult(message) && !message.is_error && (!message.subtype || message.subtype === 'success')) {
        contextHandoff.afterTurn();
      }
      // An idle conversation's compaction ended with this turn
      if (idleCompaction) finishIdleCompaction();
      return;
    }
  });
  unsubscribers.push(unsubMessage);

  // Subscribe to skills state changes to refresh slash dropdown when skills load
  const unsubSkills = skillsAgentsState.subscribe((state) => {
    if (state.skills && getInputText().startsWith('/')) {
      updateSlashDropdown();
    }
  });
  unsubscribers.push(unsubSkills);

  // IPC: Native SDK prompt suggestions (piggybacked on the stream, nearly free)
  const unsubPromptSuggestion = api.chat.onPromptSuggestion(({ sessionId: sid, suggestion }) => {
    if (sid !== sessionId) return;
    followupChips.addSuggestion(suggestion);
  });
  unsubscribers.push(unsubPromptSuggestion);

  // Throttled output activity tracker (max 1 call/sec)
  function trackOutputActivity() {
    if (!project?.id) return;
    heartbeat(project.id, 'chat');
  }

  function handleStreamEvent(event) {
    switch (event.type) {
      case 'message_start':
        if (!isStreaming) setStreaming(true);
        setStatus('thinking', t('chat.thinking'));
        // A turn is running again, so there is no cut-off turn left to ask for.
        turnCutByLimit = false;
        blockIndex = 0;
        currentMsgHasToolUse = false;
        turnHadAssistantContent = false;
        turnErrorShown = false;
        // Update model from stream (reflects mid-session model changes)
        if (event.message?.model) {
          model = event.message.model;
          updateStatusInfo();
        }
        queuedMessages.onReplyStart();
        break;

      case 'content_block_start': {
        const block = event.content_block;
        if (!block) break;
        if (block.type === 'text') {
          startStreamBlock();
          setStatus('responding', t('chat.streaming') || 'Writing...');
        } else if (block.type === 'tool_use') {
          finalizeStreamBlock();
          currentMsgHasToolUse = true;
          // Track for session recap
          recapToolCount++;
          recapToolCounts[block.name] = (recapToolCounts[block.name] || 0) + 1;
          const blockIdx = event.index ?? blockIndex;
          // Whatever an earlier message left at this place is not this call's
          for (const claims of [todoToolIndices, agentBlocks, parallelToolIndices, userActionToolIndices]) claims.delete(blockIdx);
          // TodoWrite/Task*, Task (subagent), parallel_start_run & AskUserQuestion get special UI — no generic tool card
          if (block.name === 'TodoWrite' || block.name === 'TaskCreate' || block.name === 'TaskUpdate' || block.name === 'TaskList' || block.name === 'TaskGet') {
            todoToolIndices.set(blockIdx, { kind: block.name, toolUseId: block.id });
          } else if (block.name === 'Task' || block.name === 'Agent') {
            const info = subagentInfo(appendSubagentCard(), block.id);
            agentBlocks.set(blockIdx, info);
            subagentCalls.set(block.id || info, info);
            superseded.noteEntry('tool', info.card, block.id);
            setStatus('working', t('chat.subagentRunning') || 'Agent running...');
          } else if (block.name === 'mcp__claude-terminal__parallel_start_run') {
            parallelToolIndices.set(blockIdx, { toolUseId: block.id });
            setStatus('working', t('parallel.chatWidget.starting') || 'Starting parallel run...');
          } else if (isUserActionTool(block.name)) {
            // Its card comes with the prompt, and stays as the call's record
            userActionToolIndices.set(blockIdx, block.id);
          } else if (block.name !== 'AskUserQuestion') {
            const card = appendToolCard(block.name, '');
            card.dataset.toolUseId = block.id || `fallback-${blockIdx}`;
            toolCards.set(blockIdx, card);
            superseded.noteEntry('tool', card, block.id);
          }
          toolInputBuffers.set(blockIdx, '');
          if (block.name !== 'Task' && block.name !== 'Agent') setStatus('working', `${block.name}...`);
        } else if (block.type === 'thinking') {
          currentThinkingText = '';
          currentThinkingEl = null;
        }
        blockIndex++;
        break;
      }

      case 'content_block_delta': {
        const delta = event.delta;
        if (!delta) break;
        if (delta.type === 'text_delta') {
          removeThinkingIndicator();
          if (!currentStreamEl) startStreamBlock();
          appendStreamDelta(delta.text);
          turnHadAssistantContent = true;
          trackOutputActivity();
        } else if (delta.type === 'thinking_delta') {
          currentThinkingText += delta.thinking;
        } else if (delta.type === 'input_json_delta') {
          const idx = event.index ?? (blockIndex - 1);
          const buf = toolInputBuffers.get(idx);
          if (buf !== undefined) {
            toolInputBuffers.set(idx, buf + (delta.partial_json || ''));
          }
        }
        break;
      }

      case 'content_block_stop': {
        // Finalize text block
        if (currentStreamEl) {
          finalizeStreamBlock();
        }
        // Finalize thinking block
        if (currentThinkingText) {
          superseded.noteEntry('thinking', appendThinkingBlock(currentThinkingText));
          currentThinkingText = '';
        }
        // Finalize tool input — parse accumulated JSON and store on card
        const stopIdx = event.index ?? (blockIndex - 1);
        const jsonStr = toolInputBuffers.get(stopIdx);
        if (jsonStr) {
          toolInputBuffers.delete(stopIdx);
          try {
            const toolInput = JSON.parse(jsonStr);

            // TodoWrite / Task* → update the persistent task widget (accumulate by id)
            const taskMeta = todoToolIndices.get(stopIdx);
            if (taskMeta) {
              todoToolIndices.delete(stopIdx);
              if (taskMeta.kind === 'TodoWrite' && toolInput.todos) {
                updateTodoWidget(toolInput.todos);
              } else if (taskMeta.kind === 'TaskCreate') {
                applyTaskCreate(toolInput, taskMeta.toolUseId);
              } else if (taskMeta.kind === 'TaskUpdate') {
                applyTaskUpdate(toolInput);
              }
              // TaskList / TaskGet are read-only — no widget change here
              break;
            }

            const actionUseId = userActionToolIndices.get(stopIdx);
            if (actionUseId) {
              userActionToolIndices.delete(stopIdx);
              userActionInputs.set(actionUseId, toolInput);
              break;
            }

            // Task (subagent) → update subagent card with name/description
            const taskInfo = agentBlocks.get(stopIdx);
            if (taskInfo) {
              agentBlocks.delete(stopIdx);
              updateSubagentCard(taskInfo.card, toolInput);
              setStatus('working', `${toolInput.name || toolInput.subagent_type ? subagentLabel(toolInput) : 'Agent'}...`);
              break;
            }

            // parallel_start_run → render live widget inline
            const parallelInfo = parallelToolIndices.get(stopIdx);
            if (parallelInfo) {
              parallelToolIndices.delete(stopIdx);
              const goal = toolInput.goal || '';
              const { initParallelListeners } = require('../../state/parallelTask.state');
              initParallelListeners();
              const widget = _createParallelWidget(goal, parallelInfo.toolUseId);
              parallelPendingWidgets.set(parallelInfo.toolUseId, widget);
              messagesEl.appendChild(widget.el);
              scrollToBottom();
              break;
            }

            fillToolCard(toolCards.get(stopIdx), toolInput);
          } catch (e) { /* partial JSON, ignore */ }
        }
        break;
      }

      // 'message_delta' carries stop_reason and a running usage count. The
      // footer no longer shows a token total, and the context gauge reads the
      // authoritative figure off the result message, so there is nothing to do
      // with it here.

      case 'message_stop':
        removeThinkingIndicator();
        finalizeStreamBlock();
        // The message that asks for the tools is over, not the tools: each card
        // stays at work until its own result.
        for (const [, card] of toolCards) runningTools.set(card.dataset.toolUseId, card);
        toolCards.clear();
        if (!currentMsgHasToolUse) {
          // A reply without tools ends the turn: a card still at work missed
          // its result, and would spin for good.
          settleToolCards('done');
          // Turn is complete (no tool use) — reset streaming
          // The `result` message is what confirms the turn; until then a
          // parked model/effort switch stays parked.
          setStreaming(false, { turnEnded: false });
          // Don't complete subagent cards here — they have their own lifecycle
          // via parent_tool_use_id messages and will be completed when their
          // individual 'result' message arrives or on chat-done/chat-error
        }
        break;
    }
  }

  /**
   * First user prompt strictly after `fromIdx` in a replayed history, by UUID.
   * That prompt opens the turn a fork at `fromIdx` would discard.
   * @returns {string|null} null when nothing follows, or the entry predates uuid capture
   */
  function findNextUserUuid(messages, fromIdx) {
    for (let i = fromIdx + 1; i < messages.length; i++) {
      if (messages[i]?.role === 'user' && !messages[i].midTurn) return messages[i].uuid || null;
    }
    return null;
  }

  /**
   * Fork the conversation at `messageUuid`, discarding everything after it.
   * @param {string} messageUuid - chain UUID to keep (an assistant message)
   * @param {string|null} dropsTurnUuid - prompt UUID of the turn being discarded.
   *   When known, it arms the CLI fork guard so the resume is refused rather than
   *   silently dropping a queued prompt that the UI never showed. Omitted for a
   *   fork off the newest message, where nothing follows to discard.
   */
  function forkFromMessage(messageUuid, dropsTurnUuid = null) {
    // Use the real SDK session UUID, not our internal sessionId
    const realSid = sdkSessionId || pendingResumeId;
    if (!realSid || !onForkSession) return;
    onForkSession({
      resumeSessionId: realSid,
      resumeSessionAt: messageUuid,
      resumeDropsTurn: dropsTurnUuid || null,
      model: requestedModel(),
      effort: selectedEffort,
      skipPermissions,
    });
  }

  async function handleRewindFiles(userMessageUuid, btnEl) {
    if (!sessionId) return;
    btnEl.disabled = true;
    btnEl.classList.add('loading');
    const Toast = require('./Toast');
    try {
      // Preview first: a rewind that will leave files as they are (a failed
      // backup) asks before acting, and a refused one says the CLI's reason
      const preview = await api.chat.rewindFiles({ sessionId, userMessageId: userMessageUuid, dryRun: true });
      const plan = planRewind(preview, t);
      if (plan.action === 'refuse') {
        Toast.showToast({ message: plan.message, type: plan.type });
        return;
      }
      if (plan.action === 'confirm') {
        const { showConfirm } = require('./Modal');
        const confirmed = await showConfirm({ title: plan.title, message: plan.message, confirmLabel: plan.confirmLabel });
        if (!confirmed) return;
      }

      const result = await api.chat.rewindFiles({ sessionId, userMessageId: userMessageUuid });
      const outcome = rewindOutcome(result, t);
      const toastOpts = { message: outcome.toast, type: outcome.type };
      if (outcome.type === 'success') toastOpts.duration = 5000;
      Toast.showToast(toastOpts);
      if (outcome.notice) appendSystemNotice(outcome.notice, 'command');
    } catch (err) {
      Toast.showToast({
        message: err.message || t('chat.rewindError') || 'Failed to rewind files',
        type: 'error'
      });
    } finally {
      btnEl.disabled = false;
      btnEl.classList.remove('loading');
    }
  }

  // Walk a content array and process each tool_result block. Shared between
  // assistant messages (rare) and user messages (standard — SDK emits tool
  // results as user messages with content containing tool_result blocks).
  function handleToolResultBlocks(content) {
    for (const block of content) {
      if (block && block.type === 'tool_result') {
        processToolResultBlock(block);
      }
    }
  }

  /**
   * How a request_user_action call ended, from its result. A card answered
   * here already shows it, from the click. One answered from another surface
   * (Control Tower, the remote app, an MCP client) or cut short was only marked
   * stale: the result is the first word on how it ended. A call that never
   * prompted here gets its card now, so it is not missing from the conversation.
   */
  function settleUserActionFromResult(block) {
    const toolUseId = block.tool_use_id;
    const input = userActionInputs.get(toolUseId);
    userActionInputs.delete(toolUseId);
    let card = null;
    try {
      card = messagesEl.querySelector(`.chat-action-card[data-tool-use-id="${CSS.escape(toolUseId)}"]`);
    } catch (_) { /* no CSS.escape: treated as not on screen */ }
    if (card?.classList.contains('settled')) return;
    const output = extractResultText(block);
    const aside = readAside(output);
    if (aside && !card) { appendSystemNotice(t('away.putAside', { what: aside }), 'info'); return; }
    if (card) {
      let cardInput = input;
      if (!cardInput) {
        try { cardInput = JSON.parse(card.dataset.toolInput || '{}'); } catch (_) { cardInput = {}; }
      }
      _clearPermTimers(card.dataset.requestId);
      settleActionCard(card, { ...actionFromInput(cardInput), ...readUserActionResult(output) }, renderMarkdown);
      return;
    }
    // Drawn here, then pruned out of the mounted transcript: it comes back as
    // it was left rather than twice.
    if (userActionCardsDrawn.has(toolUseId) || !input) return;
    messagesEl.appendChild(buildSettledActionCard(input, output, renderMarkdown));
    scrollToBottom();
  }

  /** How a call ended, a refusal given here included whatever its words. */
  function outcomeOf(block, output) {
    const outcome = toolOutcome(block.is_error, output);
    return outcome === 'failed' && refusedCalls.has(block.tool_use_id) ? 'refused' : outcome;
  }

  function processToolResultBlock(block) {
    // Any tool may have committed, pushed or edited: the Git tab re-reads soon.
    gitTab.markStale();

    if (block.tool_use_id && (userActionInputs.has(block.tool_use_id) || userActionCardsDrawn.has(block.tool_use_id))) {
      settleUserActionFromResult(block);
      return;
    }
    // Artifact publish — the result is where the claude.ai URL comes from.
    // Runs before the early returns below so it is never skipped.
    if (block.tool_use_id && pendingPublishes.has(block.tool_use_id)) {
      const raw = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
      // A failed publish produced nothing worth listing; drop it.
      if (block.is_error) pendingPublishes.delete(block.tool_use_id);
      else resolveArtifactPublish(block.tool_use_id, raw);
    }

    // TaskCreate result — promote pending temp id to real task id
    if (block.tool_use_id && pendingCreateByUseId.has(block.tool_use_id)) {
      const raw = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
      const taskId = parseCreatedTaskId(raw);
      if (taskId) promoteTaskCreateResult(block.tool_use_id, taskId);
      return;
    }

    // Parallel run widget — skip tool_result (widget handles display via state)
    for (const [, w] of parallelRunWidgets) {
      if (w.toolUseId === block.tool_use_id) return;
    }

    // Pending parallel widget (no run bound yet) — surface MCP errors so
    // the widget doesn't stay stuck on "Starting parallel run..."
    const pending = block.tool_use_id ? parallelPendingWidgets.get(block.tool_use_id) : null;
    if (pending) {
      const rawText = typeof block.content === 'string' ? block.content
        : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
      const isError = block.is_error === true
        || (Array.isArray(block.content) && block.content.some(b => b && b.is_error))
        || /^(error|missing required|no project path)/i.test(rawText.trim());
      if (isError) {
        pending.setError?.(rawText.trim() || 'Failed to start parallel run');
        return;
      }
      // Successful result without a state update yet — let state subscription handle it
      return;
    }

    // Subagent cards — mark completed but keep for late message routing
    for (const info of subagentCalls.values()) {
      if (info.toolUseId === block.tool_use_id) {
        const raw = typeof block.content === 'string' ? block.content
          : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
        const stats = parseResultJson(raw);
        const outcome = outcomeOf(block, raw);
        completeSubagentCard(info.card, stats, outcome);
        if (outcome !== 'done') noteSubagentFailure(info.card, raw);
        info.completed = true;
        break;
      }
    }

    // Regular tool cards — find via in-memory map or DOM query
    let matchedCard = null;
    let matchedIdx = null;
    for (const [idx, card] of toolCards) {
      if (card.dataset.toolUseId === block.tool_use_id) { matchedCard = card; matchedIdx = idx; break; }
    }
    if (!matchedCard) matchedCard = runningTools.get(block.tool_use_id) || null;
    if (!matchedCard && block.tool_use_id) {
      try {
        matchedCard = messagesEl.querySelector(`.chat-tool-card[data-tool-use-id="${CSS.escape(block.tool_use_id)}"]`);
      } catch (e) {
        console.warn('[ChatView] CSS.escape selector failed:', e);
      }
    }
    if (!matchedCard) {
      // A question never has a card of its own: put aside, it leaves this line.
      const aside = block.is_error ? readAside(extractResultText(block)) : null;
      if (aside) { appendSystemNotice(t('away.putAside', { what: aside }), 'info'); return; }
      console.warn('[ChatView] tool_result unmatched, tool_use_id:', block.tool_use_id, 'toolCards size:', toolCards.size);
      return;
    }

    const output = typeof block.content === 'string' ? block.content
      : Array.isArray(block.content) ? block.content.map(b => b.text || '').join('\n') : '';
    if (output) matchedCard.dataset.toolOutput = output;

    const bgName = matchedCard.dataset.toolName;
    const outcome = outcomeOf(block, output);
    if (outcome !== 'done') forgetFileChange(block.tool_use_id);
    else settleFileChange(block.tool_use_id);
    completeToolCard(matchedCard, outcome);

    const resultImages = imagesOfResult(block.content);
    // Here, a Read shows the file itself and the CLI names the file of the rest.
    const onDisk = !peer && !projectFs.isRemote(project.path)
      && (bgName === 'Read' || splitImageSources(output).sources.length >= resultImages.length);
    if (resultImages.length && !onDisk) toolResultImages.set(matchedCard, resultImages);
    // Opened while the tool ran, the card shows its input, or for a Read the
    // file as it was, maybe not written yet: the result takes its place.
    const openContent = matchedCard.querySelector('.chat-tool-content');
    if (openContent && (output || resultImages.length) && (outcome !== 'done' || !['Write', 'Edit'].includes(bgName))) {
      openContent.remove();
      if (matchedCard.classList.contains('expanded')) toggleToolCard(matchedCard, resultImages);
    } else if (!openContent) {
      readImages.show(matchedCard, resultImages);
    }

    // Bash with run_in_background: seed bgTaskStore with command + backgroundTaskId
    if (bgName === 'Bash') {
      let bashInput = {};
      try { bashInput = JSON.parse(matchedCard.dataset.toolInput || '{}'); } catch (_) { /* ignore */ }
      if (bashInput.run_in_background) {
        const parsed = parseResultJson(output);
        const bgTaskId = parsed && (parsed.backgroundTaskId || parsed.background_task_id || parsed.taskId);
        if (bgTaskId) {
          bgTaskStore.update(bgTaskId, {
            command: bashInput.command || '',
            status: 'running',
          });
          ensureBgTaskSubscription();
        }
      }
    }

    // Result-enriched renderers (CronList etc.). An error is not theirs to
    // read, except for a message to another tab, which says it was not sent.
    if (bgName && (outcome === 'done' || /__tab_send$/.test(bgName))) {
      let inputForResult = {};
      try { inputForResult = JSON.parse(matchedCard.dataset.toolInput || '{}'); } catch (_) { /* ignore */ }
      const parsedForResult = parseResultJson(output);
      const resultHtml = renderToolResultHtml(bgName, parsedForResult || output, inputForResult);
      if (resultHtml) {
        matchedCard.classList.add('chat-tool-card--custom');
        matchedCard.classList.remove('expandable');
        matchedCard.innerHTML = resultHtml;
      }
    }

    // A custom card has no mark and no output to open: its reason goes under it.
    if (outcome !== 'done' && !matchedCard.querySelector('.chat-tool-status, .chat-relayed-report') && output) {
      const said = document.createElement('div');
      said.className = 'chat-tool-output-notice failed';
      said.textContent = output.replace(/<\/?tool_use_error>/g, '').trim();
      matchedCard.appendChild(said);
    }

    if (outcome === 'done' && (bgName === 'Monitor' || bgName === 'TaskOutput' || bgName === 'TaskStop')) {
      let toolInput = {};
      try { toolInput = JSON.parse(matchedCard.dataset.toolInput || '{}'); } catch (_) { /* ignore */ }
      const taskId = toolInput.task_id || toolInput.shell_id;
      if (taskId) {
        const parsed = parseResultJson(output);
        const patch = {};
        if (bgName === 'TaskStop') {
          patch.status = 'stopped';
          patch.stoppedAt = Date.now();
          if (parsed && parsed.command) patch.command = parsed.command;
          if (parsed && parsed.task_type) patch.taskType = parsed.task_type;
        } else if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
          // Monitor / TaskOutput — structured object, pull known fields
          if (typeof parsed.stdout === 'string' && parsed.stdout) patch.output = parsed.stdout;
          else if (typeof parsed.output === 'string' && parsed.output) patch.output = parsed.output;
          else if (typeof parsed.text === 'string' && parsed.text) patch.output = parsed.text;
          else if (typeof parsed.stderr === 'string' && parsed.stderr) patch.output = parsed.stderr;
          else if (output) patch.output = output; // fallback: raw text
          if (parsed.command && !bgTaskStore.get(taskId)?.command) patch.command = parsed.command;
          if (parsed.completed === true || parsed.done === true || parsed.status === 'completed') {
            patch.status = 'done';
          }
          if (parsed.status === 'stopped' || parsed.stopped === true) {
            patch.status = 'stopped';
            patch.stoppedAt = patch.stoppedAt || Date.now();
          }
        } else if (output) {
          patch.output = output;
        }
        bgTaskStore.update(taskId, patch);
      }
    }

    // Again for a card just redrawn by its result
    completeToolCard(matchedCard, outcome);
    if (matchedIdx !== null) toolCards.delete(matchedIdx);
    runningTools.delete(block.tool_use_id);
  }

  /**
   * The main thread's words, for an agent reading this tab (tab_read_output).
   * The CLI sends one frame per content block, so a frame is logged once, by
   * its message id and text; a subagent's frames are its card's, not the tab's.
   */
  let lastLoggedFrame = null;
  function logAnswer(message, tokens) {
    if (terminalId == null || message.parent_tool_use_id) return;
    const text = chatTextOf(message);
    const key = `${message.message?.id || ''}|${text}`;
    if (!text || key === lastLoggedFrame) return;
    lastLoggedFrame = key;
    logChatMessage(terminalId, { role: 'assistant', content: text, ...(tokens > 0 ? { tokensUsed: tokens } : {}) });
  }

  /**
   * Learn the CLI's own id of this conversation from one of its frames: a
   * refused turn's too, since a limit can hit the first message of a tab and the
   * transcript is already there to resume.
   */
  function captureCliSession(msg) {
    // Capture real SDK session UUID (needed for fork/resume)
    if (msg.session_id && msg.session_id !== sdkSessionId) {
      sdkSessionId = msg.session_id;
      transcriptSessions.add(sdkSessionId);
      sessionBrief.sync();
      // The session's ticket links follow it to its real id.
      ticketsTab.onSessionId(msg.session_id);
      // Its transcript now has a name: the Git tab can say where it worked.
      gitTab.markStale();
      // The CLI's id is what a restored tab resumes on, so it has to name this
      // tab's task history too — that is the link the next run reads.
      taskOwnerKey = tasksStore.claimSession(taskOwnerKey || msg.session_id, msg.session_id);
    }
    // The tab persists the CLI's id, which is what a restart resumes. Checked on
    // every message rather than only when the id changes: a resume reports the
    // id the view already knew, so a tab that lost it on the way would never
    // get it back. Covers /clear too, whose new id lands here. The tab is told
    // which id it held, so a name filed under ChatService's handle can follow.
    const tabSessionId = terminalId ? getTerminal(terminalId)?.claudeSessionId : undefined;
    if (msg.session_id && terminalId && tabSessionId !== msg.session_id) {
      updateTerminal(terminalId, { claudeSessionId: msg.session_id });
      saveTerminalSessions();
      if (onCliSessionId) onCliSessionId(msg.session_id, tabSessionId || null);
    }
  }

  function handleAssistantMessage(msg) {
    // User messages carry tool_result blocks only — skip assistant-specific
    // logic (fork button, text fallback) and jump straight to the block walker.
    if (msg.type === 'user') {
      const content = msg.message?.content;
      if (!Array.isArray(content)) return;
      handleToolResultBlocks(content);
      return;
    }

    // SDK-level errors on the assistant message (rate_limit, billing_error, etc.)
    if (msg.error) {
      captureCliSession(msg);
      // The CLI puts the failure in the message body, and for a limit that
      // body is the only thing that names which limit and when it resets.
      const content = msg.message?.content;
      const recorded = Array.isArray(content)
        ? content.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n')
        : '';
      const text = errorTextForCode(msg.error, recorded);
      removeThinkingIndicator();
      // Noted so a refused attempt's banner goes with it (chat/superseded.js)
      superseded.noteEntry('error', appendError(text, msg.error === 'authentication_failed' ? reconnectErrorAction() : null));
      turnErrorShown = true;
      setStreaming(false);
      if (!msg.parent_tool_use_id) autoResume.onOutage(outageKind(msg.error, recorded));
      return;
    }

    const content = msg.message?.content;
    if (!content) return;

    captureCliSession(msg);

    // Store message UUID on the assistant DOM element (used for fork)
    if (msg.uuid) {
      const target = currentAssistantMsgEl
        || messagesEl.querySelector('.chat-msg-assistant:last-child');
      if (target) {
        target.dataset.messageUuid = msg.uuid;
        // Add fork button if not already present
        if (!target.querySelector('.chat-msg-fork-btn')) {
          const forkBtn = document.createElement('button');
          forkBtn.className = 'chat-msg-fork-btn';
          forkBtn.title = t('chat.forkSession') || 'Fork from here';
          forkBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/><path d="M6 9a9 9 0 0 0 9 9"/></svg>';
          target.appendChild(forkBtn);
        }
      }
    }

    // If assistant sends text, collapse any question cards answered externally (e.g. from CT)
    if (content.some(b => b.type === 'text')) {
      collapseExternallyAnsweredQuestionCards();
    }

    // Fallback: render text blocks that weren't displayed by streaming.
    // Normally text is rendered via stream events, but if streaming missed them
    // (e.g., timing issues, non-streaming SDK mode), render here as safety net.
    // The element showing the last text block, for a reply cut off mid-text
    let lastTextEl = null;
    for (const block of content) {
      if (block.type === 'text' && block.text && !currentStreamEl) {
        // Check if this text was already rendered (by checking last assistant msg content)
        const lastAssistant = messagesEl.querySelector('.chat-msg-assistant:last-child .chat-msg-content');
        const lastText = lastAssistant?.textContent?.trim() || '';
        const blockText = block.text.trim().slice(0, 100);
        if (lastText && lastText.startsWith(blockText.slice(0, 50))) {
          lastTextEl = lastAssistant.closest('.chat-msg-assistant');
        } else {
          const el = document.createElement('div');
          lastTextEl = el;
          el.className = 'chat-msg chat-msg-assistant';
          el.dataset.serializable = '1';
          el.innerHTML = `<div class="chat-msg-content">${renderMarkdown(block.text)}</div>`;
          injectInlineImages(el.querySelector('.chat-msg-content'));
          MarkdownRenderer.postProcess(el.querySelector('.chat-msg-content'));
          harvestArtifacts(el.querySelector('.chat-msg-content'));
          messagesEl.appendChild(el);
          superseded.noteEntry('text', el);
          conversationHistory.push({ role: 'assistant', content: block.text });
          turnHadAssistantContent = true;
          scrollToBottom();
        }
      }
    }

    // A reply an interrupt or a broken stream cut off (SDK `aborted`): without
    // a mark it reads as complete even when it ends mid-word. While it was
    // streaming, the bubble it streamed into is the one to mark.
    if (isCutReply(msg)) {
      markReplyAborted(lastTextEl || currentAssistantMsgEl, { t, escapeHtml });
    }

    let hasToolUse = false;
    for (const block of content) {
      if (block.type === 'tool_use') {
        // TodoWrite / Task* — update widget instead of tool card
        if (block.name === 'TodoWrite' && block.input?.todos) {
          updateTodoWidget(block.input.todos);
          continue;
        }
        if (block.name === 'TaskCreate' && block.input) {
          applyTaskCreate(block.input, block.id);
          continue;
        }
        if (block.name === 'TaskUpdate' && block.input) {
          applyTaskUpdate(block.input);
          continue;
        }
        if (block.name === 'TaskList' || block.name === 'TaskGet') {
          continue;
        }
        if (isUserActionTool(block.name) && block.id && block.input) {
          userActionInputs.set(block.id, block.input);
        }
        // Task (subagent) — update subagent card from assistant message
        if ((block.name === 'Task' || block.name === 'Agent') && block.input) {
          for (const info of subagentCalls.values()) {
            if (info.toolUseId === block.id) {
              updateSubagentCard(info.card, block.input);
              break;
            }
          }
          hasToolUse = true;
          continue;
        }
        fillToolCard([...toolCards.values()].find(card => card.dataset.toolUseId === block.id) || runningTools.get(block.id), block.input);
        hasToolUse = true;
      }
      // tool_result → delegate to shared helper (also used for msg.type === 'user')
      if (block.type === 'tool_result') {
        processToolResultBlock(block);
      }
    }

    if (hasToolUse) {
      setStatus('working', t('chat.toolRunning') || 'Running tools...');
    }

    if (msg.message?.model) {
      model = msg.message.model;
      updateStatusInfo();
    }
  }

  /**
   * Collapse question cards that were answered externally (e.g. from Control Tower).
   * Called when a new assistant text message arrives — meaning the SDK already
   * received the answer and continued, so we just need to update the UI.
   */
  function collapseExternallyAnsweredQuestionCards() {
    // Fallback: if a question card was answered from CT (ct-question-answered event already
    // collapsed it with the real answer), this handles any remaining unresolved cards
    // e.g. from a race condition or non-CT source.
    messagesEl.querySelectorAll('.chat-question-card:not(.resolved)').forEach(card => {
      card.classList.add('resolved');
      card.innerHTML = `
        <div class="chat-question-header resolved">
          <div class="chat-perm-icon">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
          </div>
          <span>${escapeHtml(t('chat.questionAnswered') || 'Answered')}</span>
        </div>
      `;
    });
  }

  /**
   * Mark all unresolved permission/question cards as failed
   */
  function resolveAllPendingCards() {
    // The turn is over, so no prompt of it is still open. Main rejects them
    // without telling the renderer (ChatService._rejectPendingPermissions),
    // and the tab's flag holds as long as this field does (TerminalManager).
    // Before the status moves, which is what reads it.
    _clearTerminalPendingPermission();
    messagesEl.querySelectorAll('.chat-perm-card:not(.resolved), .chat-question-card:not(.resolved), .chat-plan-card:not(.resolved)').forEach(card => {
      card.classList.add('resolved');
      card.querySelectorAll('button').forEach(b => b.disabled = true);
      // Clear permission timers for resolved cards
      if (card.dataset.requestId) _clearPermTimers(card.dataset.requestId);
    });
  }

  // ── IPC: Error ──

  const unsubError = api.chat.onError(({ sessionId: sid, error, errorType }) => {
    if (sid !== sessionId) return;
    // A remote session that lost its host: picked up again once it is back
    const turnWasRunning = isStreaming;
    apiRetry.clear();
    if (errorType === 'connection_lost') remoteChat.onConnectionLost({ turnWasRunning });
    removeThinkingIndicator();
    finalizeStreamBlock();
    resolveAllPendingCards();
    // Complete all pending tool/subagent cards so spinners don't stay stuck
    settleToolCards('stopped');
    for (const info of subagentCalls.values()) {
      completeSubagentCard(info.card, null, 'stopped');
    }
    subagentCalls.clear();
    settleOrphanSubagents('stopped');
    // The dedicated chat-account-limit handler will surface the switch modal
    // and replay the turn — suppress the generic error banner in that case.
    if (!isAborting && !switchingAccount && errorType !== 'usage_limit') {
      if (errorType === 'auth') appendError(t('chat.errorAuth'), reconnectErrorAction());
      else {
        appendError(error);
        // A remote session has its own way back once its host answers
        if (turnWasRunning && errorType !== 'connection_lost') autoResume.onOutage(outageKind('', error));
      }
    }
    isAborting = false;
    setStreaming(false);
    if (contextHandoff.isSummarizing()) contextHandoff.onAborted();
    if (idleCompaction) finishIdleCompaction();
  });
  unsubscribers.push(unsubError);

  // ── Account switching (a limit was hit, or the account menu asked for it) ──

  /**
   * Re-launch this tab under `newId`, without the guard.
   *
   * The account is resolved when the CLI is spawned, so nothing short of a
   * restart moves a live tab: the process that ran out of budget keeps the
   * credentials it started with, and every retry hits the same wall.
   *
   * @param {string} newId - the account to run as
   * @param {boolean} resumeTurn - whether a turn was cut off mid-flight
   * @param {Object} [opts]
   * @param {boolean} [opts.reconnected] - the same account signed back in
   *   rather than another one, which the notice says instead of "switched"
   * @param {'full'|'summary'} [opts.carry] - what the conversation takes along:
   *   its whole history, or a summary the new account writes (moveOnSummary)
   * @param {Object[]} [opts.held] - messages typed during an earlier attempt,
   *   to send on the new session
   * @returns {Promise<boolean>} whether the tab is now on `newId`
   */
  async function restartOnAccount(newId, resumeTurn, { reconnected = false, carry = 'full', held = [] } = {}) {
    if (destroyed) return false;
    // Decided before the close below, while the tab still knows its size
    const onSummary = carry === 'summary' && !reconnected && canCarryOnSummary();
    const tokens = inputTokens;
    // Tell main to close the SDK process so the new credentials take effect
    const prep = await api.chat.prepareSwitchAccount({ sessionId });
    if (destroyed) return false;
    if (!prep.success) {
      appendError(prep.error || 'Failed to prepare session for account switch.');
      return false;
    }
    // Re-launch the same session with the new account
    if (!lastStartOpts) {
      appendSystemNotice(reconnected
        ? t('accounts.reconnectedSend')
        : (t('accounts.switched') || 'Account switched. Send a message to continue.'), 'info');
      sessionId = null;
      return true;
    }
    // `resume` only accepts the CLI's own session UUID. Our `sessionId` is an
    // app-local `chat-…` handle the CLI has never heard of: handing it over
    // makes the CLI refuse the resume outright, and the tab carries on with an
    // empty context while the whole transcript is still on screen.
    // Before the SDK's init message there is nothing to resume but the id this
    // tab was opened on.
    const realSid = sdkSessionId || resumeSessionId;
    // The binding is read at spawn time, so the restart has to carry the new
    // account explicitly — lastStartOpts still holds the one that ran out. A
    // fork's truncation point goes too: it names a message of the session
    // being resumed, not of the fork that came out of it.
    //
    // Three different things can need sending, and only one of them applies
    // at a time.
    //
    // Messages the CLI never wrote down. The offer leaves the composer
    // usable, so a follow-up can be sent while it is on screen and still be
    // waiting when the switch aborts the process. Main hands those back — and
    // only those: anything the CLI acknowledged is in the transcript the
    // resume brings back, so replaying it would post it twice.
    //
    // The opening turn, when there is no session to resume at all. A limit
    // refused before the SDK's init message means no session file was ever
    // written, so that turn exists nowhere but the bubble on screen.
    //
    // Otherwise, a request to carry on. A resume answers nothing by itself:
    // the CLI comes back up on a transcript whose last turn was refused and
    // then waits for a prompt. That is what "Resuming…" used to sit on top of
    // — a thinking indicator over a session doing nothing, until the user
    // typed "continue" by hand. Only when a turn really was cut off: a switch
    // asked for from the account menu on an idle tab has nothing to resume.
    //
    // Their uuids ride along so the bubbles already on screen stay matched to
    // the messages that finally get recorded.
    //
    // Never the app's own idle compaction, which a limit can cut off mid-way:
    // it was housekeeping for the session being left, and replayed first it
    // opens the new one as a /compact, with a summary seed appended to it
    // becoming that command's arguments.
    let queued = [...(prep.context?.pendingUserMessages || []), ...held]
      .filter(m => !isIdleCompactCommand(m.text));
    if (onSummary && realSid) {
      const moved = await moveOnSummary(newId, realSid, tokens, resumeTurn, queued);
      if (destroyed || moved.ok) return !destroyed;
      // No summary: the full history it is, with what was typed meanwhile
      queued = moved.queued;
    }
    const replayOpeningTurn = !realSid && queued.length === 0;
    const first = queued[0] || (replayOpeningTurn ? lastStartOpts : null);
    const continueTurn = !first && Boolean(realSid) && resumeTurn;
    const restartOpts = {
      ...lastStartOpts,
      accountId: newId ?? null,
      prompt: first?.prompt ?? first?.text ?? (continueTurn ? RESUME_TURN_PROMPT : ''),
      images: first?.images || [],
      mentions: first?.mentions || [],
      userMessageUuid: first?.userMessageUuid || null,
      forkSession: false,
      resumeSessionAt: null,
      resumeDropsTurn: null,
      resumeSessionId: realSid || null,
    };
    // A restart with nothing to send comes up idle, waiting for the user to
    // type — so nothing should be spinning at it.
    const replayed = Boolean(
      (restartOpts.prompt || '').trim() || restartOpts.images.length || restartOpts.mentions.length
    );
    const notice = reconnected && !queued.length
      ? (continueTurn
        ? t('accounts.reconnectedResumed')
        : replayed ? t('accounts.reconnectedResent') : t('accounts.reconnectedSend'))
      : queued.length
      ? (t('accounts.switchedQueuedResent') || 'Account switched. Your last message never reached the previous account, so it is being sent again.')
      : continueTurn
        ? (t('accounts.switchedResumed') || 'Account switched. Picking the interrupted turn back up.')
        : realSid
          ? (t('accounts.switched') || 'Account switched. Send a message to continue.')
          : replayed
            ? (t('accounts.switchedResent') || 'Account switched. The previous conversation was never saved, so your message is being sent again on the new account.')
            : (t('accounts.switchedNoResume') || 'Account switched. The previous conversation could not be resumed — continuing without its context.');
    appendSystemNotice(notice, 'info');
    // Only wait on a turn the SDK will actually run: with nothing to send the
    // spinner would sit there for the life of the tab.
    if (replayed) {
      setStreaming(true);
      appendThinkingIndicator();
    }
    turnCutByLimit = false;
    const res = await startChatSession(restartOpts);
    if (!res) return false;
    if (!res.success) {
      appendError(res.error || t('chat.errorOccurred'));
      setStreaming(false);
      return false;
    }
    // The session runs on `newId` from here, and everything that relaunches it
    // later (a retry, the next switch, a command handed to a terminal) starts
    // from lastStartOpts.
    lastStartOpts = { ...lastStartOpts, accountId: newId ?? null };
    // A restart carries one prompt. Anything else that was still queued
    // goes back on the new session in the order it was typed, rather than
    // being dropped for being second.
    for (const m of queued.slice(1)) {
      const sent = await api.chat.send({
        sessionId,
        text: m.text,
        images: m.images || [],
        mentions: m.mentions || [],
        userMessageUuid: m.userMessageUuid || null,
      });
      if (destroyed) return false;
      if (!sent.success) appendError(sent.error || t('chat.errorOccurred'));
    }
    return true;
  }

  /**
   * Move this tab to `accountId`, one switch at a time.
   *
   * @param {string} accountId
   * @param {Object} [opts]
   * @param {boolean} [opts.resumeTurn] - ask the model to carry on after the
   *   restart; defaults to whether a limit cut the last turn short.
   * @returns {Promise<boolean>}
   */
  /**
   * Restart a remote session after its connection came back, the way an
   * account switch restarts one: same tab, same app-local handle, `resume`
   * with the CLI's own session id. A turn the drop cut off is asked for
   * again; an idle tab just comes back. A session that never started (the
   * host was away for the opening turn) sends that turn now.
   *
   * @param {{turnWasRunning: boolean}} ctx
   * @returns {Promise<boolean>} whether the session is running again
   */
  async function resumeAfterConnectionLoss({ turnWasRunning }) {
    if (destroyed || !lastStartOpts) return false;
    const realSid = sdkSessionId || resumeSessionId;
    const restartOpts = realSid
      ? {
        ...lastStartOpts,
        prompt: turnWasRunning ? RESUME_TURN_PROMPT : '',
        images: [],
        documents: [],
        mentions: [],
        userMessageUuid: null,
        forkSession: false,
        resumeSessionAt: null,
        resumeDropsTurn: null,
        resumeSessionId: realSid,
      }
      : { ...lastStartOpts };
    const replayed = Boolean((restartOpts.prompt || '').trim() || (restartOpts.images || []).length || (restartOpts.mentions || []).length);
    appendSystemNotice(realSid
      ? t('ssh.chat.resumed', { host: remoteChat.hostLabel() })
      : t('ssh.chat.resent', { host: remoteChat.hostLabel() }), 'info');
    // The handle the restart runs under: events for it must reach this tab
    sessionId = restartOpts.sessionId || sessionId;
    if (replayed) {
      setStreaming(true);
      appendThinkingIndicator();
    }
    const res = await startChatSession(restartOpts);
    if (!res) return false;
    if (!res.success) {
      if (res.errorType !== 'connection_lost') appendError(res.error || t('chat.errorOccurred'));
      setStreaming(false);
      return false;
    }
    if (res.remote) remoteChat.showWarnings(res.remote.warnings);
    return true;
  }

  /**
   * Whether this conversation can move to another account on a summary
   * rather than with its whole history (components/accountSwitchCarry.js).
   * It needs a transcript on this machine to summarize, and enough context for
   * the full reload to cost something.
   */
  function canCarryOnSummary() {
    if (destroyed || remoteChat.isRemote) return false;
    if (!(sdkSessionId || resumeSessionId) || lastStartOpts?.persistSession === false) return false;
    return carryWorthOffering(inputTokens);
  }

  /**
   * Move to `accountId` on a summary the new account writes: the old account
   * has no budget left to write it (a limit), or its session is mid-turn.
   *
   * A forked resume of the session runs on the new account with a light model
   * and no prompt cache (ChatService.writeHandoffSummary), which costs a
   * fraction of the full reload it replaces. Main has already closed the old
   * session; what is typed meanwhile is held for the new one.
   *
   * @returns {Promise<{ok: boolean, queued: Object[]}>} `ok` once the new
   *   session is open or waits on the next message; otherwise the messages
   *   the full-history fallback has to send
   */
  async function moveOnSummary(accountId, cliSessionId, tokens, resumeTurn, queued) {
    const handle = sessionId;
    // Its last events are over: the done the close sends would find no tab
    settleCutTurn();
    sessionId = null;
    pendingSwitch = { accountId: accountId ?? null, resumeTurn, queued, via: 'elsewhere', held: [] };
    const ok = await contextHandoff.summarizeElsewhere({
      tokens,
      previousSessionId: cliSessionId,
      interrupted: resumeTurn,
      write: async (prompt) => {
        const res = await api.chat.handoffSummary({
          cwd: lastStartOpts?.cwd || project.path,
          accountId: accountId ?? null,
          resumeSessionId: cliSessionId,
          prompt,
        });
        return res?.success ? res.summary : null;
      },
    });
    if (ok) return { ok: true, queued: [] };
    const held = pendingSwitch?.held || [];
    pendingSwitch = null;
    if (destroyed) return { ok: false, queued };
    sessionId = handle;
    return { ok: false, queued: [...queued, ...held] };
  }

  /**
   * The summary of a switch is in: the tab now runs on the new account, from
   * that summary. A turn the limit cut off, or messages still waiting, open
   * the new session at once; otherwise it opens on the next message.
   */
  function openSwitchedSession(seed, held) {
    const target = pendingSwitch;
    pendingSwitch = null;
    seed.accountId = target.accountId;
    lastStartOpts = { ...lastStartOpts, accountId: target.accountId };
    turnCutByLimit = false;
    const opening = [...(target.queued || []), ...held];
    if (!opening.length && target.resumeTurn) opening.push({ text: RESUME_TURN_PROMPT });
    appendSystemNotice(opening.length ? t('accounts.switchedOnSummaryResumed') : t('accounts.switchedOnSummary'), 'info');
    if (opening.length) {
      // A summary written in this session ended its turn already; one written
      // elsewhere still has the tab spinning.
      removeThinkingIndicator();
      startHandedOffSession(contextHandoff.takeSeed(), opening);
    } else if (seed.elsewhere) {
      removeThinkingIndicator();
      if (isStreaming) setStreaming(false);
    }
  }

  /**
   * No summary came back. Written by this session, the new account is asked
   * for one instead (moveOnSummary); written there, restartOnAccount carries on
   * with the full history itself.
   */
  async function switchSummaryFailed(held) {
    const target = pendingSwitch;
    if (target.via === 'elsewhere') {
      target.held = held;
      appendSystemNotice(t('accounts.switchSummaryFailed'), 'handoff');
      return;
    }
    pendingSwitch = null;
    // The summary request is not a turn to pick back up
    turnCutByLimit = false;
    await switchAccountAndRestart(target.accountId, { resumeTurn: false, carry: 'summary', inSession: false, held });
  }

  /**
   * @param {string|null} accountId
   * @param {Object} [opts]
   * @param {boolean} [opts.resumeTurn] - defaults to whether a limit cut the
   *   last turn short
   * @param {boolean} [opts.reconnected]
   * @param {'full'|'summary'} [opts.carry] - what the conversation takes along
   * @param {boolean} [opts.inSession] - whether this session may write the
   *   summary itself; off once it tried and failed
   * @param {Object[]} [opts.held] - messages to send on the new session
   * @returns {Promise<boolean>}
   */
  async function switchAccountAndRestart(accountId, { resumeTurn = turnCutByLimit, reconnected = false, carry = 'full', inSession = true, held = [] } = {}) {
    // `null` is a target of its own — the project following the default account
    // rather than pinning one — so only an absent argument is refused.
    if (destroyed || accountId === undefined || switchingAccount || pendingSwitch) return false;
    // The cheapest summary is the one this session writes while its account
    // can still answer: the whole history is in that account's cache. The
    // session goes on until the summary is in (contextHandoff's onReady).
    if (carry === 'summary' && inSession && !reconnected && !resumeTurn && canCarryOnSummary()) {
      pendingSwitch = { accountId: accountId ?? null, resumeTurn: false, queued: held, via: 'session' };
      if (contextHandoff.startNow()) return true;
      pendingSwitch = null;
    }
    switchingAccount = true;
    try {
      return await restartOnAccount(accountId, resumeTurn, { reconnected, carry, held });
    } finally {
      switchingAccount = false;
    }
  }

  /**
   * The way out of a refused login: sign the conversation's account back in
   * from here, then bring the tab back up on it, picking the refused turn up
   * again. The CLI that was refused holds the dead credentials it started
   * with, so the restart is what makes the new login count.
   *
   * Local sessions only: a remote CLI runs on its host's own login.
   *
   * @returns {{label: string, onClick: Function}|null}
   */
  function reconnectErrorAction() {
    if (remoteChat.isRemote || peer) return null;
    return {
      label: t('chat.reconnectAccount'),
      onClick: async () => {
        const accountId = conversationAccountId();
        const { reconnectForConversation } = require('./AccountLoginModal');
        const account = await reconnectForConversation({ accountId, projectId: project.id });
        if (!account || destroyed) return;
        await switchAccountAndRestart(accountId ?? null, { resumeTurn: true, reconnected: true });
      }
    };
  }

  /**
   * Put the switch offer on screen and act on the answer.
   *
   * The flag goes up before the modal, not after it: while the offer is open
   * the stream is still ending under it, and the error banner and the
   * interrupted marker both have to stay off.
   *
   * @param {{error: string, activeAccountId: string|null, projectId: string|null}} ctx
   * @returns {Promise<boolean>} whether an account was picked and applied
   */
  async function offerAccountSwitch(ctx) {
    if (destroyed || switchingAccount) return false;
    switchingAccount = true;
    try {
      const { showAccountSwitchModal } = require('./AccountSwitchModal');
      // The modal re-binds this project rather than swapping a global account:
      // a limit hit here is no reason to move every other tab.
      const limitedProject = ctx.projectId
        ? require('../../state').getProject(ctx.projectId)
        : null;
      const picked = await showAccountSwitchModal({
        reason: ctx.error || t('accounts.limitReached') || 'Usage limit reached on the active account.',
        activeAccountId: ctx.activeAccountId,
        projectId: ctx.projectId || null,
        projectName: limitedProject?.name || '',
        // A limit scoped to one model only rules an account out for a
        // conversation on that model.
        model: selectedModel || null,
        // What moving costs, and whether a summary can stand in for it
        contextTokens: inputTokens,
        canSummarize: canCarryOnSummary(),
        autoResumeLabel: ctx.resumeAt ? waitDateLabel(ctx.resumeAt) : '',
        signal: (limitOffer = new AbortController()).signal,
      });
      if (destroyed || !picked) return false;
      return await restartOnAccount(picked.accountId, true, { carry: picked.carry });
    } finally {
      switchingAccount = false;
    }
  }

  // ── IPC: Usage / rate limit reached → propose account switch ──

  const unsubAccountLimit = api.chat.onAccountLimit(async ({ sessionId: sid, error, activeAccountId, projectId, resetsAt = null }) => {
    if (sid !== sessionId) return;
    // A limit only ever lands mid-turn, so whatever was running was cut short:
    // a switch from here — or from the account menu right after — has to ask
    // for that turn back rather than resume into silence.
    turnCutByLimit = true;
    // A switch already under way owns the tab. Without this, the limit the
    // outgoing account reports on its way out would put a second offer — and
    // then a second banner — on top of the one being acted on.
    //
    // Same while the old account writes a switch's summary: if the limit stops
    // it, the switch falls back to a summary written by the new account.
    if (switchingAccount || pendingSwitch) return;
    // Planned before the offer: nobody may be there to answer it.
    const resumeAt = await autoResume.onLimit({ resetsAt, error });
    if (destroyed || switchingAccount || pendingSwitch) return;
    const ctx = { error, activeAccountId, projectId, resumeAt };
    if (await offerAccountSwitch(ctx)) return;
    // Taken away because the limit lifted: the turn is on its way again
    if (limitOffer?.signal.aborted) return;
    // Closing the offer used to be a dead end: the banner said what went wrong
    // and the only way back to the switch was to spend another turn hitting
    // the same wall.
    appendLimitError(error || t('chat.errorOccurred'), {
      label: t('accounts.switchCta') || 'Switch account',
      onClick: () => offerAccountSwitch(ctx),
    });
  });
  unsubscribers.push(unsubAccountLimit);

  // ── IPC: Done ──

  /** A turn the switch closed: over, but not an interruption to mark. */
  function settleCutTurn() {
    isAborting = false;
    finalizeStreamBlock();
    resolveAllPendingCards();
    settleToolCards('stopped');
    for (const info of subagentCalls.values()) {
      completeSubagentCard(info.card, null, 'stopped');
    }
    subagentCalls.clear();
    settleOrphanSubagents('stopped');
  }

  const unsubDone = api.chat.onDone(({ sessionId: sid, interrupted }) => {
    if (sid !== sessionId) return;
    apiRetry.clear();
    // A limit reported in-band leaves the session alive, so the switch has to
    // close it — and that abort comes back as an interrupted `done` under the
    // same handle. It is our own doing, not a turn ending: the interrupted
    // marker must not be stamped across the transcript, and the spinner the
    // restart has just started must not be cleared. The turn's cards are a
    // different matter — they really are over, and leaving them spinning is
    // what the plain `return` used to do.
    if (switchingAccount) {
      settleCutTurn();
      return;
    }
    const wasInterrupted = interrupted || isAborting;
    isAborting = false;
    // Stopped while writing the summary: the tab stays on this session.
    if (contextHandoff.isSummarizing()) contextHandoff.onAborted();
    // The session ended under a compaction: what waited on it goes out anyway
    if (idleCompaction) finishIdleCompaction();
    removeThinkingIndicator();
    finalizeStreamBlock();
    resolveAllPendingCards();

    // Fix #4: Show interrupted marker if stream was interrupted
    if (wasInterrupted) appendInterruptedMarker();

    setStreaming(false);
    // Complete all tool cards
    const leftover = wasInterrupted ? 'stopped' : 'done';
    settleToolCards(leftover);
    // Complete all subagent cards
    for (const info of subagentCalls.values()) {
      completeSubagentCard(info.card, null, leftover);
    }
    subagentCalls.clear();
    // `chat-done` closes the stream, not a turn (a turn ends on its result):
    // no frame reaches an adopted card after it, so it would spin for good.
    settleOrphanSubagents(leftover);
    sessionBrief.onTurnEnd();
  });
  unsubscribers.push(unsubDone);

  // ── IPC: Idle (SDK ready for next message) ──

  // onIdle fires when SDK reads next message from queue (pullCount > 1).
  // In practice this fires BEFORE the response is rendered because the SDK's
  // input reader runs independently from the output stream. So we do NOT
  // reset streaming here — message_stop handles that.
  const unsubIdle = api.chat.onIdle(({ sessionId: sid }) => {
    if (sid !== sessionId) return;
    // Intentionally empty — streaming state managed by message_stop/done/error
  });
  unsubscribers.push(unsubIdle);

  // ── IPC: Remote user message (typed on the mobile PWA or on claude.ai) ──
  //
  // A prompt that did not go through this composer has no bubble yet: whoever
  // submitted it on our behalf (RemoteServer for the PWA, RemoteControlService
  // for claude.ai / the Claude app) says so here, with the uuid it was
  // submitted under so the bubble's rewind button lands on the right turn.

  const unsubRemoteMsg = api.remote.onUserMessage(({ sessionId: sid, text, images, uuid }) => {
    if (sid !== sessionId) return;
    appendUserMessage(text, images || [], [], isStreaming, null, uuid || null);
    // Logged like a message typed here: the title reads the log
    if (terminalId != null) logChatMessage(terminalId, { role: 'user', content: text });
    refreshTabTitle(text);
  });
  unsubscribers.push(unsubRemoteMsg);

  // ── IPC: Initializing (runtime resolution in progress) ──

  let _initSecondaryTimer = null;
  const unsubInitializing = api.chat.onInitializing(({ sessionId: sid }) => {
    if (sid !== sessionId) return;
    // Show initializing indicator in place of thinking indicator
    removeThinkingIndicator();
    const el = document.createElement('div');
    el.className = 'chat-thinking-indicator chat-initializing-indicator';
    el.innerHTML = `
      <img class="chat-thinking-logo" src="assets/claude-mascot.svg" alt="" draggable="false" />
      <span class="chat-thinking-label">${escapeHtml(t('chat.initializing'))}</span>
    `;
    messagesEl.appendChild(el);
    scrollToBottom();
    setStatus('thinking', t('chat.initializing'));
    // After 3s, show secondary message if still initializing
    _initSecondaryTimer = setTimeout(() => {
      const indicator = messagesEl.querySelector('.chat-initializing-indicator');
      if (indicator) {
        const label = indicator.querySelector('.chat-thinking-label');
        if (label) label.textContent = t('chat.initializingRuntime');
      }
    }, 3000);
  });
  unsubscribers.push(unsubInitializing);

  // ── IPC: Permission request ──

  let _permTimers = new Map(); // requestId -> { pulseTimer, notifTimer, counterId }
  const unsubPerm = api.chat.onPermissionRequest((data) => {
    if (data.sessionId !== sessionId) return;
    noteActivity();
    removeThinkingIndicator();
    appendPermissionCard(data);
    for (const card of openCards()) card.dataset.shownAt ||= String(Date.now());
    syncComposerHint();
    const userAction = isUserActionTool(data.toolName);

    // Track pending permission on the terminal entry so MCP `tab_status`
    // exposes it and `tab_wait` can resolve on `awaiting_permission`. Before
    // the status moves: the tab's flag reads it to tell an action from a
    // question.
    if (terminalId) {
      try {
        let summary = '';
        try {
          const snippet = JSON.stringify(data.input || {});
          summary = snippet.length > 120 ? snippet.slice(0, 117) + '...' : snippet;
        } catch (_) {}
        updateTerminal(terminalId, {
          pendingPermission: {
            requestId: data.requestId,
            tool: data.toolName,
            summary,
            since: Date.now(),
            // What the board says the session waits for (dashboard/moves.js).
            ...(userAction && typeof data.input?.title === 'string' ? { title: data.input.title.slice(0, 200) } : {}),
          },
        });
      } catch (_) {}
    }

    setStatus('waiting', userAction ? t('chat.waitingForAction') : (t('chat.waitingForInput') || 'Waiting for input...'));

    // Fix #2: Permission timeout reminders
    const requestId = data.requestId;
    const startTime = Date.now();

    // Counter update interval
    const _findPendingCard = (rid) =>
      messagesEl.querySelector(`.chat-perm-card[data-request-id="${CSS.escape(rid)}"]:not(.resolved)`)
      || messagesEl.querySelector(`.chat-plan-card[data-request-id="${CSS.escape(rid)}"]:not(.resolved)`);

    const counterId = setInterval(() => {
      const card = _findPendingCard(requestId);
      if (!card) { _clearPermTimers(requestId); return; }
      const elapsed = Math.round((Date.now() - startTime) / 1000);
      let counter = card.querySelector('.chat-perm-timer');
      if (!counter) {
        counter = document.createElement('span');
        counter.className = 'chat-perm-timer';
        const header = card.querySelector('.chat-perm-header, .chat-plan-header');
        if (header) header.appendChild(counter);
      }
      counter.textContent = t('chat.permissionWaitingSince', { seconds: elapsed });
    }, 1000);

    // After 30s, pulse the action buttons
    const pulseTimer = setTimeout(() => {
      const card = _findPendingCard(requestId);
      if (card) card.classList.add('perm-attention');
    }, 30000);

    // After 60s, send a system notification (respects user preference)
    const notifTimer = setTimeout(() => {
      if (!isNotificationsEnabled()) return;
      const card = _findPendingCard(requestId);
      if (card) {
        api.notification?.show?.(userAction
          ? { title: t('chat.userActionTitle'), body: t('chat.userActionNotification', { title: data.input?.title || '' }) }
          : { title: t('chat.permissionRequired'), body: t('chat.permissionNotification', { tool: data.toolName }) });
      }
    }, 60000);

    _permTimers.set(requestId, { pulseTimer, notifTimer, counterId });
  });
  unsubscribers.push(unsubPerm);

  // ── IPC: Permission settled without this card ──
  // The main process closed the prompt on its own (timeout, interrupted turn)
  // or another surface answered it (Control Tower, remote PWA, MCP). Freeze the
  // card so it cannot be answered twice, and stop its reminder timers.
  const unsubPermResolved = api.chat.onPermissionResolved((data) => {
    if (data.sessionId !== sessionId) return;
    const { requestId, reason } = data;
    _clearPermTimers(requestId);
    // Before the card lookup: on a long conversation the card may have been
    // pruned from the DOM, and the terminal entry would then keep a
    // `pendingPermission` nothing will ever clear — leaving the MCP's
    // `tab_status` / `tab_wait` waiting on a prompt that is already settled.
    _clearTerminalPendingPermission();
    let card = null;
    try {
      const id = CSS.escape(requestId);
      card = messagesEl.querySelector(
        `.chat-perm-card[data-request-id="${id}"], .chat-plan-card[data-request-id="${id}"], .chat-question-card[data-request-id="${id}"]`
      );
    } catch (_) {}
    if (!card || card.classList.contains('resolved')) return;
    // A question answered elsewhere comes with its answers: close the card onto
    // them, as when the user answers it here.
    if (reason === 'answered' && data.answers && card.classList.contains('chat-question-card')) {
      card.classList.add('resolved');
      card.innerHTML = resolvedQuestionHtml(data.answers, [], data.repliedInChat);
      setStatus('thinking', t('chat.thinking'));
      return;
    }
    markCardStale(card, reason);
    // The SDK carries on after a timeout or an answer; an interrupted turn ends
    // through chat-done, which sets its own status.
    if (reason !== 'aborted') setStatus('thinking', t('chat.thinking'));
  });
  unsubscribers.push(unsubPermResolved);

  // The CLI refused a guarded fork: the discarded range held more than the turn we
  // named — typically a prompt queued mid-turn that this view never rendered. The
  // refusal is deterministic, so retry once WITHOUT the guard rather than re-sending
  // the same request, and tell the user what the fork is about to drop.
  const unsubForkRejected = api.chat.onForkRejected(async ({ sessionId: sid, resumeSessionId: rsid, resumeSessionAt: rat }) => {
    if (destroyed || sid !== sessionId) return;
    removeThinkingIndicator();
    if (!rsid || !rat || !lastStartOpts) {
      setStreaming(false);
      appendError(t('chat.forkRejected') || 'Fork refused — resume the session instead');
      return;
    }
    // Retry in THIS tab rather than spawning another one: this view is already the
    // fork target, so a second tab would leave a dead one behind.
    appendSystemNotice(
      t('chat.forkGuardFallback') || 'This fork also discards a message queued mid-turn. Forking anyway.',
      'info'
    );
    const retryOpts = { ...lastStartOpts, resumeSessionId: rsid, resumeSessionAt: rat };
    delete retryOpts.resumeDropsTurn; // unarmed: the guard already told us what it drops
    setStreaming(true);
    appendThinkingIndicator();
    const res = await startChatSession(retryOpts);
    if (!res) return;
    if (!res.success) {
      appendError(res.error || t('chat.errorOccurred'));
      setStreaming(false);
    }
  });
  unsubscribers.push(unsubForkRejected);

  function _clearPermTimers(requestId) {
    const timers = _permTimers.get(requestId);
    if (timers) {
      clearTimeout(timers.pulseTimer);
      clearTimeout(timers.notifTimer);
      clearInterval(timers.counterId);
      _permTimers.delete(requestId);
    }
  }

  // ── Control Tower: question answered externally ──
  // When CT answers an AskUserQuestion, it dispatches this event so we can
  // collapse the card immediately with the real answer instead of a generic fallback.

  function _onCtQuestionAnswered({ detail }) {
    const { requestId, questions, answers } = detail || {};
    if (!requestId) return;
    let card;
    try {
      card = messagesEl.querySelector(`.chat-question-card[data-request-id="${CSS.escape(requestId)}"]`);
    } catch (e) {
      card = Array.from(messagesEl.querySelectorAll('.chat-question-card'))
        .find(c => c.dataset.requestId === requestId);
    }
    if (!card || card.classList.contains('resolved')) return;

    const pairsHtml = Object.entries(answers || {}).map(([q, a]) =>
      `<div class="chat-qa-pair">
        <span class="chat-qa-question">${escapeHtml(q)}</span>
        <span class="chat-qa-answer">${escapeHtml(a)}</span>
      </div>`
    ).join('') || (Array.isArray(questions) ? questions.map(q =>
      `<div class="chat-qa-pair">
        <span class="chat-qa-question">${escapeHtml(q.question || '')}</span>
      </div>`
    ).join('') : '');

    card.classList.add('resolved');
    card.innerHTML = `
      <div class="chat-question-header resolved">
        <div class="chat-perm-icon">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
        </div>
        <span>${escapeHtml(t('chat.questionAnswered') || 'Answered')}</span>
      </div>
      <div class="chat-qa-summary">${pairsHtml}</div>
    `;
  }
  document.addEventListener('ct-question-answered', _onCtQuestionAnswered);
  unsubscribers.push(() => document.removeEventListener('ct-question-answered', _onCtQuestionAnswered));

  // ── MCP elicitation requests ──
  const unsubElicit = api.chat.onElicitationRequest((data) => {
    if (data.sessionId !== sessionId) return;
    noteActivity();
    removeThinkingIndicator();
    appendElicitationCard(data);
    setStatus('waiting', t('chat.waitingForInput') || 'Waiting for input...');
  });
  unsubscribers.push(unsubElicit);


  // ── Background tasks (this tab only), the side column's lower section ──
  //
  // Reads the shared registry but shows only this tab's work: the section sits
  // next to the conversation that produced it, so anything from another tab
  // would just be noise here. Keyed on the owner rather than on the current
  // session id, so the history survives the ids rotating under it.

  const { backgroundTasksState, listTasksForOwner, getTask: getStoredTask } = tasksStore;

  let tasksTicker = null;

  function tabTasks() {
    return listTasksForOwner(taskOwnerKey);
  }

  // The CLI reports a shell task as `shell` from some feeds and `local_bash`
  // from others; both are a command line, drawn in monospace.
  function isShellTask(task) {
    return task.type === 'shell' || /bash|shell/i.test(task.type || '');
  }

  function taskTypeLabel(task) {
    if (task.type === 'subagent') return task.agentType || t('tasks.typeAgent') || 'Agent';
    if (isShellTask(task)) return t('tasks.typeShell') || 'Bash';
    if (task.type === 'workflow') return task.workflowName || t('tasks.typeWorkflow') || 'Workflow';
    if (task.type === 'monitor') return t('tasks.typeMonitor') || 'Monitor';
    return task.type || t('tasks.typeTask') || 'Task';
  }

  function taskTokens(usage) {
    const total = usage?.total_tokens ?? usage?.totalTokens;
    if (typeof total !== 'number') return '';
    return total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total);
  }

  const TASKS_FINISHED_PREVIEW = 6;
  let tasksShowAll = false;
  const TASK_STATUS_GLYPHS = {
    running: '<span class="chat-task-row-spinner"></span>',
    completed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    failed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7l10 10M17 7L7 17"/></svg>',
    stopped: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>',
    ended: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="3.5"/></svg>',
  };

  function renderTasks() {
    const tasks = tabTasks();
    const running = tasks.filter(task => task.status === 'running');

    sidePanel.setTasks({ count: tasks.length, running: running.length });
    chatView.classList.toggle('has-tasks', tasks.length > 0);
    // The section only earns its place once this tab has produced a task.
    tasksSectionEl.hidden = tasks.length === 0;
    // Nothing finished to forget, nothing to offer.
    tasksClearEl.hidden = tasks.length === running.length;
    // Durations are read off the clock, so something has to repaint them while
    // a task runs; nothing does once none is.
    if (running.length && !tasksTicker) {
      tasksTicker = setInterval(() => {
        if (!sidePanel.isCollapsed() && !sidePanel.isFolded('tasks') && sideOnScreen()) renderTasks();
      }, 1000);
    } else if (!running.length && tasksTicker) {
      clearInterval(tasksTicker);
      tasksTicker = null;
    }
    if (!tasks.length) return;

    const row = (task) => {
      const live = task.status === 'running';
      const end = live ? Date.now() : (task.endedAt || Date.now());
      // Seconds, which is what `fmtDur` counts in. The identically named
      // export from utils/format counts milliseconds and reads these as "0m".
      // A finished shell task carries its command's own run time, which the
      // clock here cannot know (it only starts at task_started).
      const ranMs = live ? null : durationOf(task);
      const secs = ranMs !== null
        ? Math.round(ranMs / 1000)
        : Math.max(0, Math.round((end - task.startedAt) / 1000));
      const tokens = taskTokens(task.usage);
      const desc = task.description || taskTypeLabel(task);
      const resumeTip = task.resumeReason && RESUME_REASON_TIPS[task.resumeReason];
      return `
        <div class="chat-task-row ${escapeHtml(task.status)}" data-task-id="${escapeHtml(task.taskId)}">
          <span class="chat-task-row-status" aria-hidden="true">${TASK_STATUS_GLYPHS[task.status] || TASK_STATUS_GLYPHS.ended}</span>
          <div class="chat-task-row-main">
            <div class="chat-task-row-desc${isShellTask(task) ? ' mono' : ''}" title="${escapeHtml(desc)}">${escapeHtml(desc)}</div>
            <div class="chat-task-row-meta">
              <span class="chat-task-row-type">${escapeHtml(taskTypeLabel(task))}</span>
              ${tokens ? `<span class="chat-task-row-tokens">${escapeHtml(tokens)}</span>` : ''}
              ${resumeTip ? `<span class="chat-task-row-resume" title="${escapeHtml(t(resumeTip))}">${escapeHtml(t('tasks.closedAtResume'))}</span>` : ''}
              <span class="chat-task-row-time">${escapeHtml(fmtDur(secs))}</span>
            </div>
          </div>
          ${live ? `<button class="chat-task-row-stop" data-task-id="${escapeHtml(task.taskId)}" title="${escapeHtml(t('chat.stopTask') || 'Stop task')}">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>
          </button>` : ''}
        </div>`;
    };

    // Running work first and only when there is some: an empty "Running 0"
    // group above thirty finished rows said nothing. The finished list keeps
    // its first few rows; the rest are one click away.
    const finished = tasks.filter(task => task.status !== 'running');
    const shownFinished = tasksShowAll ? finished : finished.slice(0, TASKS_FINISHED_PREVIEW);
    const hiddenCount = finished.length - shownFinished.length;
    const group = (title, count, rows) => `
      <div class="chat-tasks-group">
        <div class="chat-tasks-group-title">${escapeHtml(title)}<span class="chat-tasks-group-count">${count}</span></div>
        <div class="chat-tasks-list">${rows}</div>
      </div>`;
    tasksBodyEl.innerHTML = [
      running.length ? group(t('tasks.running') || 'Running', running.length, running.map(row).join('')) : '',
      finished.length ? group(t('tasks.finished') || 'Finished', finished.length, shownFinished.map(row).join('')) : '',
      hiddenCount > 0
        ? `<button class="chat-tasks-more">${escapeHtml(t('tasks.showMore', { count: hiddenCount }))}</button>`
        : (tasksShowAll && finished.length > TASKS_FINISHED_PREVIEW
          ? `<button class="chat-tasks-more">${escapeHtml(t('tasks.showLess'))}</button>` : ''),
    ].join('');
  }

  // Clearing forgets this tab's finished tasks only: another conversation's
  // history is not this section's to throw away, and running work is never
  // dropped. With nothing left, the section goes with the last row.
  tasksClearEl.addEventListener('click', () => {
    if (tasksStore.clearFinished(taskOwnerKey)) renderTasks();
  });
  /**
   * Where a task lives in the transcript.
   *
   * The tool block that spawned it is the right anchor for both states: while
   * the task runs it is the call, and once it settles the same block carries
   * the result. Falling back to the inline card covers tasks the CLI reported
   * without a tool_use id.
   *
   * @returns {HTMLElement|null}
   */
  function findTaskAnchor(task) {
    if (task.toolUseId) {
      try {
        const byTool = messagesEl.querySelector(`[data-tool-use-id="${CSS.escape(task.toolUseId)}"]`);
        if (byTool) return byTool;
      } catch (_) { /* an id CSS.escape cannot handle is not worth throwing over */ }
    }
    try {
      return messagesEl.querySelector(`.chat-task-card[data-task-id="${CSS.escape(task.taskId)}"]`);
    } catch (_) {
      return null;
    }
  }

  /** Opens the call a task's row stands for, or closes it again. */
  function openTaskCall(callId) {
    const id = CSS.escape(callId);
    const agent = messagesEl.querySelector(`.chat-subagent-card[data-agent-call-id="${id}"]`);
    if (agent) {
      agent.querySelector('.chat-subagent-header').click();
      return;
    }
    const card = messagesEl.querySelector(`.chat-tool-card.expandable[data-tool-use-id="${id}"]`);
    if (!card) return;
    const group = card.closest('.chat-tool-group');
    const hidden = group && !group.classList.contains('open');
    if (hidden) setToolGroupOpen(group, true);
    // Open inside a folded group, it only had to be shown
    if (!hidden || !card.classList.contains('expanded')) toggleToolCard(card, undefined, { follow: false });
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function revealTask(task) {
    const anchor = findTaskAnchor(task);
    if (!anchor) return false;
    // The transcript is virtualised in places, so ask for the block first and
    // flash it after the scroll has had a frame to land.
    anchor.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestAnimationFrame(() => {
      anchor.classList.add('chat-task-flash');
      setTimeout(() => anchor.classList.remove('chat-task-flash'), 1400);
    });
    return true;
  }

  tasksBodyEl.addEventListener('click', (e) => {
    if (e.target.closest('.chat-tasks-more')) {
      tasksShowAll = !tasksShowAll;
      renderTasks();
      return;
    }
    const stop = e.target.closest('.chat-task-row-stop');
    if (stop) {
      const task = getStoredTask(stop.dataset.taskId);
      if (!task?.sessionId) return;
      stop.disabled = true;
      try { api.chat.stopTask({ sessionId: task.sessionId, taskId: task.taskId }); }
      catch (_) { stop.disabled = false; }
      return;
    }

    const row = e.target.closest('.chat-task-row');
    if (!row) return;
    const task = getStoredTask(row.dataset.taskId);
    if (!task) return;
    // Nothing to jump to is worth saying: silence would read as a dead click.
    if (!revealTask(task)) row.classList.add('chat-task-row-noanchor');
    setTimeout(() => row.classList.remove('chat-task-row-noanchor'), 700);
  });

  // A collapsed column is not reopened for a task: the strip pulses instead.
  // The tab's dot (TerminalManager.setTerminalBackgroundTasks): a session
  // whose turn ended with work still running for it is not at rest.
  let reportedRunning = 0;
  function reportBackground() {
    const running = tabTasks().filter(task => task.status === 'running').length;
    if (running === reportedRunning) return;
    reportedRunning = running;
    try { onBackgroundChange?.(running); } catch (_) { /* the tab is gone */ }
  }
  unsubscribers.push(backgroundTasksState.subscribe(() => { renderTasks(); reportBackground(); }));
  renderTasks();
  reportBackground();
  unsubscribers.push(() => { if (tasksTicker) clearInterval(tasksTicker); tasksTicker = null; });

  // ── Background task lifecycle (live task list with stop button) ──
  //
  // Two feeds describe the same tasks. `chat-task-update` carries the
  // start/end bookends and is the only one that knows *how* a task ended.
  // `chat-background-tasks` carries the full live set on every membership
  // change and is authoritative about *whether* one is still running. A card is
  // normally settled by its bookend; the set is the backstop for a bookend that
  // never arrives, which would otherwise leave a spinner turning forever.

  function findTaskCard(taskId) {
    try {
      return messagesEl.querySelector(`.chat-task-card[data-task-id="${CSS.escape(taskId)}"]`);
    } catch (_) {
      return Array.from(messagesEl.querySelectorAll('.chat-task-card'))
        .find(c => c.dataset.taskId === taskId) || null;
    }
  }

  // Owns the "the set says it's gone but no bookend said how" backstop.
  const taskReconciler = new BackgroundTaskReconciler({
    onSettle: (taskId) => {
      const stale = findTaskCard(taskId);
      if (stale && stale.classList.contains('running')) settleTaskCard(stale, 'ended');
    },
  });

  /**
   * @param {HTMLElement} card
   * @param {'completed'|'failed'|'stopped'|'ended'} status `ended` is the
   *   backstop outcome: the task is gone from the live set, but no bookend said
   *   how it finished, so the card must not claim success.
   * @param {string|null} [resumeReason] set when a resumed process closed the
   *   task itself; the card says so, since "stopped" alone reads as if someone
   *   pressed Stop.
   */
  function settleTaskCard(card, status, resumeReason = null) {
    card.classList.remove('running', 'stopping');
    card.classList.add('done', status);
    if (resumeReason && !card.querySelector('.chat-task-resume-note')) {
      const note = document.createElement('span');
      note.className = 'chat-task-resume-note';
      note.textContent = t('tasks.closedAtResume');
      note.title = t(RESUME_REASON_TIPS[resumeReason]);
      card.querySelector('.chat-task-label')?.after(note);
    }
    const stopBtn = card.querySelector('.chat-task-stop');
    if (stopBtn) stopBtn.remove();
    const spinner = card.querySelector('.chat-task-spinner');
    if (spinner) {
      const glyph = status === 'completed' ? '✓'
        : status === 'stopped' ? '■'
        : status === 'ended' ? '·'
        : '✕';
      spinner.outerHTML = `<span class="chat-task-status-icon ${status}">${glyph}</span>`;
    }
  }

  const unsubTask = api.chat.onTaskUpdate((data) => {
    if (data.sessionId !== sessionId) return;
    if (data.skipTranscript) return; // ambient/housekeeping tasks stay hidden
    const taskId = data.taskId;
    if (!taskId) return;
    const card = findTaskCard(taskId);

    if (data.phase === 'started') {
      if (card) return;
      const el = document.createElement('div');
      el.className = 'chat-task-card running';
      el.dataset.taskId = taskId;
      if (data.toolUseId) el.dataset.callId = data.toolUseId;
      const label = escapeHtml(data.description || data.subagentType || data.workflowName || t('chat.backgroundTask') || 'Background task');
      el.innerHTML = `
        <div class="chat-task-spinner"></div>
        <span class="chat-task-label">${label}</span>
        <button class="chat-task-stop" title="${escapeHtml(t('chat.stopTask') || 'Stop task')}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>
        </button>`;
      el.querySelector('.chat-task-stop')?.addEventListener('click', () => {
        try { api.chat.stopTask({ sessionId, taskId }); } catch (_) {}
        el.classList.add('stopping');
      });
      messagesEl.appendChild(el);
      requestAnimationFrame(() => el.scrollIntoView({ behavior: 'smooth', block: 'end' }));
    } else if (data.phase === 'ended' && card) {
      // The bookend won the race — cancel the backstop and use its real status.
      // A bookend with a resume reason is the CLI closing a task it found
      // unfinished, which settles the card just as surely. With no card
      // (a task of a previous process) nothing is drawn: the registry settles
      // its row if it has one, and a card born now would be a duplicate of
      // the launch the transcript already shows.
      taskReconciler.cancel(taskId);
      settleTaskCard(card, data.status || 'completed', resumeReasonOf(data));
    }
  });
  unsubscribers.push(unsubTask);

  const unsubBgTasks = api.chat.onBackgroundTasks((data) => {
    if (data.sessionId !== sessionId) return;
    const live = (data.tasks || []).map(task => task.taskId).filter(Boolean);
    const running = Array.from(messagesEl.querySelectorAll('.chat-task-card.running'))
      .map(card => card.dataset.taskId)
      .filter(Boolean);
    taskReconciler.sync(live, running);
  });
  unsubscribers.push(unsubBgTasks);
  unsubscribers.push(() => taskReconciler.dispose());

  // If resuming, load and display conversation history
  if (pendingResumeId) {
    // Sessions can reach tens of thousands of messages. Only the tail is replayed;
    // the rest streams in page by page as the user scrolls back up.
    const HISTORY_PAGE = 400;
    // Start fetching before the user actually hits the top, so the older messages
    // are usually already in place by the time they get there.
    const HISTORY_PREFETCH_PX = 800;
    let historyLimit = HISTORY_PAGE;
    let historyTopEl = null;
    // Size of the window the main process returned last time. The paging maths runs
    // against the raw window, not against what survived the fork cut below — a cut
    // that trims anything would otherwise re-render its first messages as "older".
    let previousRawCount = 0;
    // First user prompt currently on screen. A prepended page ends right before it,
    // so it is the turn a fork off that page's last message would discard.
    let oldestUserUuid = null;
    let historyExhausted = false;
    let loadingEarlier = false;
    let historyDrawn;
    const loadingDone = async () => { while (loadingEarlier && !destroyed) await new Promise(r => setTimeout(r, 40)); };
    historyPager = {
      ready: new Promise(resolve => { historyDrawn = resolve; }),
      async older(pages) {
        await loadingDone();
        if (destroyed || historyExhausted || !historyTopEl) return false;
        loadEarlier(pages);
        await loadingDone();
        return !destroyed;
      },
    };

    /** UUID of the first user prompt in a window, for the fork guard. */
    function firstUserUuid(list) {
      for (const msg of list) {
        if (msg.role === 'user' && !msg.midTurn) return msg.uuid || null;
      }
      return null;
    }

    const welcomeEl = wrapperEl.querySelector('.chat-welcome');
    if (welcomeEl) {
      welcomeEl.querySelector('.chat-welcome-text').textContent = t('chat.loadingHistory') || 'Loading conversation...';
      welcomeEl.querySelector('.chat-welcome-logo').classList.add('loading-pulse');
    }

    function appendHistoryDivider() {
      // Nothing was resumed: the conversation goes on over there.
      if (peer) {
        userHasScrolled = false;
        if (peer.running) { setStreaming(true); appendThinkingIndicator(); }
        peer.onReady();
        scrollToBottom();
        return;
      }
      const dividerText = pendingForkSession
        ? (t('chat.forkedFrom') || 'Forked conversation')
        : (t('chat.conversationResumed') || 'Conversation resumed');
      const divider = document.createElement('div');
      divider.className = 'chat-history-divider';
      divider.innerHTML = `<span>${escapeHtml(dividerText)}</span>`;
      messagesEl.appendChild(divider);
      userHasScrolled = false;
      scrollToBottom();
    }

    /** Top-of-list marker: how much history is still on disk, and the load spinner. */
    function syncHistoryTop(result, shown) {
      if (!result?.truncated) {
        historyExhausted = true;
        if (historyTopEl) { historyTopEl.remove(); historyTopEl = null; }
        return;
      }
      if (!historyTopEl) {
        historyTopEl = document.createElement('div');
        historyTopEl.className = 'chat-history-top';
      }
      // `total` is null when the main process read the tail backwards, which is
      // the normal path: counting the rest of the file is exactly the work that
      // read exists to skip. The marker then says there is more, without a
      // number it would have to invent.
      const hidden = result.total == null ? null : Math.max(0, result.total - shown);
      historyTopEl.dataset.hidden = hidden == null ? '' : String(hidden);
      setHistoryTopIdle();
      messagesEl.prepend(historyTopEl);
    }

    function setHistoryTopIdle() {
      if (!historyTopEl) return;
      const hidden = historyTopEl.dataset.hidden;
      historyTopEl.classList.remove('loading');
      historyTopEl.textContent = hidden === ''
        ? (t('chat.olderMessagesUnknown') || 'Earlier messages')
        : t('chat.olderMessages', { count: Number(hidden) });
    }

    function setHistoryTopLoading() {
      if (!historyTopEl) return;
      historyTopEl.classList.add('loading');
      historyTopEl.innerHTML = `<span class="chat-tool-spinner"></span><span>${escapeHtml(t('chat.loadingHistory') || 'Loading conversation...')}</span>`;
    }

    /** Called on every scroll: pull the next page in once the top is in reach. */
    function maybeLoadEarlier() {
      if (loadingEarlier || historyExhausted || !historyTopEl || !messagesEl.clientHeight) return;
      // A revealed tab can still be at zero until its queued tail scroll runs.
      // While pinned, only prefetch if the tail itself is close to the top.
      if (!userHasScrolled && messagesEl.scrollHeight - messagesEl.clientHeight > HISTORY_PREFETCH_PX) return;
      if (messagesEl.scrollTop > HISTORY_PREFETCH_PX) return;
      // What is already read comes back first (its remount scrolls, which calls this again)
      if (transcriptPruner?.prunedCount) return;
      loadEarlier();
    }

    function loadEarlier(pages = 1) {
      loadingEarlier = true;
      setHistoryTopLoading();
      const nextLimit = historyLimit + HISTORY_PAGE * pages;
      fetchHistory(nextLimit).then(result => {
        if (destroyed) return;
        historyLimit = nextLimit;
        const msgs = result?.messages || [];
        // The window grows from the end, so the new messages are its prefix
        const older = msgs.slice(0, Math.max(0, msgs.length - previousRawCount));
        previousRawCount = msgs.length;
        if (older.length === 0) {
          loadingEarlier = false;
          syncHistoryTop({ ...result, truncated: false }, msgs.length);
          return;
        }
        // The page is older than everything already read, and is inserted in
        // batches before a node that has to stay mounted until the last one.
        transcriptPruner?.mountAbove();
        transcriptPruner?.suspend('history');
        // Prepending shifts the viewport — keep the reading position stable
        const anchor = historyTopEl.nextSibling;
        const beforeHeight = messagesEl.scrollHeight;
        const beforeTop = messagesEl.scrollTop;
        const nextUserUuid = oldestUserUuid;
        oldestUserUuid = firstUserUuid(older) || oldestUserUuid;
        renderHistoryMessages(older, {
          anchor,
          nextUserUuid,
          window: msgs,
          onComplete: () => {
            messagesEl.scrollTop = beforeTop + (messagesEl.scrollHeight - beforeHeight);
            notePlaced();
            syncHistoryTop(result, msgs.length);
            transcriptPruner?.resume('history');
            loadingEarlier = false;
            // Short page against a tall viewport: keep pulling until the top moves away
            maybeLoadEarlier();
          }
        });
      }).catch(() => {
        transcriptPruner?.resume('history');
        loadingEarlier = false;
        setHistoryTopIdle();
      });
    }

    function fetchHistory(limit) {
      return api.chat.loadHistory({
        projectPath: project.path,
        sessionId: pendingResumeId,
        limit,
        until: pendingResumeAt || undefined
      });
    }

    // Read now, before anything this view sends or receives is logged.
    const logEmptyAtOpen = terminalId != null && !getTerminal(terminalId)?.chatMessages?.length;
    fetchHistory(historyLimit).then(result => {
      if (destroyed) return;
      if (welcomeEl) welcomeEl.remove();

      const rawMsgs = (result?.success && result.messages) || [];
      previousRawCount = rawMsgs.length;

      // A resumed conversation has no live session to query until the user sends
      // something, so the gauge would sit empty on a transcript already holding
      // 200K. The transcript carries the figure — open on it.
      if (result?.contextTokens > 0) {
        inputTokens = result.contextTokens;
        updateStatusInfo();
      }
      // When the conversation last called the API: how long its prompt cache
      // has left, for the idle compaction
      if (result?.contextAt > 0) warmCompaction?.noteApiCall(result.contextAt);

      let msgs = rawMsgs;
      // Older main processes truncate client-side; harmless double safety for forks
      if (pendingResumeAt) {
        const cutIdx = msgs.findIndex(m => m.uuid === pendingResumeAt);
        if (cutIdx >= 0) msgs = msgs.slice(0, cutIdx + 1);
      }
      oldestUserUuid = firstUserUuid(msgs);
      // A restored tab's conversation so far, for an agent reading it: what
      // was said before the restart is in the transcript, not in memory. Only
      // when the log held nothing as this view opened: entries already there
      // came from an earlier view of the same tab, which seeded it. Anything
      // logged since (a tab_send that beat this fetch) is newer, so the
      // history goes in ahead of it. A user line holds every resolved mention
      // in full (a whole @project, a whole @file); `typedText` is what was
      // typed, the only part the live path logs.
      if (terminalId != null && logEmptyAtOpen) {
        seedChatMessages(terminalId, msgs
          .filter(m => m.role === 'user' || (m.role === 'assistant' && m.type === 'text'))
          .map(m => ({ role: m.role, content: m.role === 'user' && typeof m.typedText === 'string' ? m.typedText : m.text })), result?.contextAt);
      }

      if (msgs.length === 0) {
        appendHistoryDivider();
        return;
      }

      // Only this first page seeds the bar: later pages are prepended *older*
      // messages, whose creates and updates would land out of order.
      hydrateTasksFromHistory(msgs);

      renderHistoryMessages(msgs, {
        onComplete: () => {
          syncHistoryTop(result, msgs.length);
          appendHistoryDivider();
          restoreShutdownQuestion(msgs);
          // Arm the scroll-driven loader only once the initial replay is in place.
          // The double rAF lets appendHistoryDivider's scroll-to-bottom land first,
          // so the check below sees the real position (and only pulls another page
          // when the tail is too short to fill the viewport).
          onNearHistoryTop = maybeLoadEarlier;
          requestAnimationFrame(() => requestAnimationFrame(() => { maybeLoadEarlier(); historyDrawn(); }));
        }
      });
    }).catch((err) => {
      if (peer) { peer.onFailed(err); return; }
      if (welcomeEl) {
        welcomeEl.querySelector('.chat-welcome-text').textContent = t('chat.conversationResumed') || 'Conversation resumed — type a message to continue.';
        welcomeEl.querySelector('.chat-welcome-logo').classList.remove('loading-pulse');
      }
    });
  }

  /**
   * Render history messages from JSONL data into the chat UI.
   * Creates static (non-interactive) message elements.
   *
   * @param {Array} messages
   * @param {object} [options]
   * @param {Node} [options.anchor] - Insert before this node instead of appending
   *   (used when prepending older messages).
   * @param {string|null} [options.nextUserUuid] - Prompt that opens the turn following
   *   this page. `messages` is only one page of the session, so the last assistant
   *   messages have no user prompt after them *within the page* — without this the
   *   fork guard would read them as forks off the tail and stay unarmed.
   * @param {Array} [options.window] - Everything read so far, `messages` included: a call
   *   at the end of this page may have its result at the start of the next one.
   * @param {Function} [options.onComplete] - Called once every batch is in the DOM.
   */
  function renderHistoryMessages(messages, options = {}) {
    const { anchor = null, nextUserUuid = null, window: known = messages, onComplete = null } = options;

    // Build a map of tool_use_id -> tool_result output for enriching tool cards
    const toolResults = new Map();
    // Results the main process could only send a preview of, by tool_use id.
    // The card carries the real size so it can be fetched in full on expand.
    const clippedResults = new Map();
    const questionAnswers = new Map();
    const questionsInChat = new Map();
    const answerImages = new Map();
    const failedResults = new Set();
    // Questions the app's quit cut off and the user answered since, in a message
    const answeredLater = new Set();
    // The one it ends on comes back as a card to answer (restoreShutdownQuestion)
    const openQuestion = findShutdownQuestion(known)?.toolUseId;
    for (const msg of known) {
      if (msg.role === 'user') for (const question of Object.keys(parseAnswerText(msg.typedText ?? msg.text) || {})) answeredLater.add(question);
      if (msg.role === 'question_images') answerImages.set(msg.toolUseId, msg.images);
      if (msg.role === 'tool_result' && msg.toolUseId) {
        toolResults.set(msg.toolUseId, msg.output || '');
        if (msg.outputTruncated) clippedResults.set(msg.toolUseId, msg.outputLength || 0);
        if (msg.answers) questionAnswers.set(msg.toolUseId, msg.answers);
        if (msg.repliedInChat) questionsInChat.set(msg.toolUseId, msg.repliedInChat);
        if (msg.isError) failedResults.add(msg.toolUseId);
      }
    }
    // A call without a result was cut short, unless the other computer is still at it.
    const outcomeFor = (toolUseId) => (toolResults.has(toolUseId)
      ? toolOutcome(failedResults.has(toolUseId), toolResults.get(toolUseId))
      : peer?.running ? 'running' : 'stopped');

    // Time-sliced rendering: build DOM in a fragment and yield once the frame
    // budget is spent, so a long replay never freezes the UI.
    const BATCH_BUDGET_MS = 12;
    const MIN_BATCH = 20;
    let idx = 0;
    // The last compaction line drawn, for the idle compaction's command that
    // the CLI records right after it (see the idle-compact branch below)
    let lastCompactNotice = null;

    function renderBatch() {
      if (destroyed) return;
      const fragment = document.createDocumentFragment();
      const deadline = Date.now() + BATCH_BUDGET_MS;
      let end = Math.min(idx + MIN_BATCH, messages.length);

      for (; idx < end; idx++) {
        // Keep filling the frame budget once the minimum batch is done
        if (idx === end - 1 && end < messages.length && Date.now() < deadline) {
          end = Math.min(end + MIN_BATCH, messages.length);
        }
        const msg = messages[idx];
        if (msg.role === 'error') {
          // Same box the live turn showed: an API failure is not a reply
          const el = document.createElement('div');
          el.className = 'chat-msg chat-msg-error history';
          el.dataset.serializable = '1';
          el.innerHTML = `<div class="chat-error-content">${escapeHtml(errorTextForCode(msg.errorCode, msg.text || ''))}</div>`;
          fragment.appendChild(el);

        } else if (msg.role === 'notice') {
          const text = msg.icon === 'compact'
            ? (msg.preTokens > 0 && msg.postTokens > 0
              ? t('chat.compactedFromTo', { before: formatTokenCount(msg.preTokens), after: formatTokenCount(msg.postTokens) })
              : msg.preTokens > 0
                ? t('chat.compacted', { tokens: msg.preTokens.toLocaleString() })
                : (t('chat.compactedSimple') || 'Conversation compacted'))
            : (msg.text || '');
          if (!text) continue;
          const el = buildSystemNotice(text, msg.icon || 'info');
          el.classList.add('history');
          fragment.appendChild(el);
          if (msg.icon === 'compact') lastCompactNotice = { el, msg };

        } else if (msg.role === 'user' && isIdleCompactCommand(msg.text)) {
          // The compaction an idle conversation ran, which the user never
          // typed. The CLI writes its boundary first: that line says why too,
          // rather than a second line under it.
          const boundary = lastCompactNotice?.msg === messages[idx - 1] ? lastCompactNotice : null;
          if (boundary && boundary.msg.preTokens > 0 && boundary.msg.postTokens > 0) {
            boundary.el.querySelector('.chat-system-notice-text').textContent = t('chat.idleCompactReplayedFromTo', {
              before: formatTokenCount(boundary.msg.preTokens),
              after: formatTokenCount(boundary.msg.postTokens),
            });
          } else {
            const el = buildSystemNotice(t('chat.idleCompactReplayed'), 'compact');
            el.classList.add('history');
            fragment.appendChild(el);
          }

        } else if (msg.role === 'user' && msg.interruptedByShutdown) {
          // "[Request interrupted by user…]", written when the app quit under
          // the turn: the user stopped nothing
          const el = buildSystemNotice(t('chat.interruptedByShutdown'), 'info');
          el.dataset.cutByQuit = '1';
          el.classList.add('history');
          fragment.appendChild(el);

        } else if (msg.role === 'user' && parseHandoffRequest(msg.text)) {
          // The old session's last prompt, which the user never typed
          const { tokens, reason } = parseHandoffRequest(msg.text);
          const el = buildSystemNotice(t(reason === 'account' ? 'chat.handoffRequestedSwitch' : 'chat.handoffRequested', { tokens: formatTokenCount(tokens) }), 'handoff');
          el.classList.add('history');
          fragment.appendChild(el);

        } else if (msg.role === 'user') {
          // A session opened by a context handoff: the summary is drawn as the
          // divider it was, and the bubble keeps only what the user typed.
          // What was typed, not the files it cited, which come as chips
          const written = msg.typedText ?? msg.text;
          const handoff = parseHandoffSeed(written);
          if (handoff) {
            const divider = buildHandoffDivider(handoff, { withSummary: true });
            divider.classList.add('history');
            fragment.appendChild(divider);
            if (!handoff.text && !msg.images?.length && !msg.mentions?.length && !msg.documents) continue;
          }
          const shownText = handoff ? handoff.text : written;
          const fromSession = relayedHtml(shownText, { midTurn: msg.midTurn });
          // The answer to a question the quit cut off: the card it answered.
          // Read after the handoff seed, since an idle conversation's new
          // session opens on the answer followed by the summary (the divider
          // above), and after another session's message, which it never is.
          const answered = !fromSession && parseAnswerText(shownText);
          if (answered) {
            const card = document.createElement('div');
            card.className = 'chat-question-card resolved history';
            card.innerHTML = resolvedQuestionHtml(answered, msg.images);
            fragment.appendChild(card);
            continue;
          }
          const el = document.createElement('div');
          el.className = 'chat-msg chat-msg-user history';
          el.dataset.serializable = '1';
          if (msg.uuid) el.dataset.promptUuid = msg.uuid;
          const chips = [...(msg.mentions || [])];
          if (msg.documents) chips.push(msg.documents > 1 ? `${msg.documents} PDF` : 'PDF');
          let userHtml = chips.length
            ? `<div class="chat-msg-mentions">${chips.map(label => `<span class="chat-msg-mention-tag">${CITED_ICON}<span>${escapeHtml(label)}</span></span>`).join('')}</div>`
            : '';
          if (msg.images && msg.images.length > 0) {
            userHtml += `<div class="chat-msg-images">${msg.images.map(img => {
              const dataUrl = `data:${img.mediaType || 'image/png'};base64,${img.base64}`;
              return `<img src="${dataUrl}" alt="image" class="chat-msg-image" />`;
            }).join('')}</div>`;
          }
          if (fromSession) {
            el.classList.add('relayed');
            userHtml += fromSession;
          } else if (shownText) {
            userHtml += `<div class="chat-msg-content">${renderMarkdown(shownText)}</div>`;
          }
          el.innerHTML = userHtml;
          fragment.appendChild(el);

        } else if (msg.role === 'assistant' && msg.type === 'text') {
          const el = document.createElement('div');
          el.className = 'chat-msg chat-msg-assistant history';
          el.dataset.serializable = '1';
          el.innerHTML = `<div class="chat-msg-content">${renderMarkdown(msg.text)}</div>`;
          injectInlineImages(el);
          // Cut off by an interrupt or a broken stream (chat/abortedReply.js)
          if (msg.aborted) markReplyAborted(el, { t, escapeHtml });
          // Add fork button if message has a UUID (from session JSONL)
          if (msg.uuid && onForkSession) {
            el.dataset.messageUuid = msg.uuid;
            // The turn this fork would discard starts at the next user prompt.
            // Naming it arms the CLI guard; null (fork off the tail) leaves it unarmed.
            const dropsTurn = findNextUserUuid(messages, idx) || nextUserUuid;
            const forkBtn = document.createElement('button');
            forkBtn.className = 'chat-msg-fork-btn';
            forkBtn.title = t('chat.forkSession') || 'Fork from here';
            forkBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/><path d="M6 9a9 9 0 0 0 9 9"/></svg>';
            if (dropsTurn) el.dataset.forkDropsTurn = dropsTurn;
            el.appendChild(forkBtn);
          }
          fragment.appendChild(el);

        } else if (msg.role === 'assistant' && msg.type === 'thinking') {
          const el = document.createElement('div');
          el.className = 'chat-thinking history';
          el.innerHTML = `
            <div class="chat-thinking-header">
              <svg viewBox="0 0 24 24" fill="currentColor" class="chat-thinking-chevron"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>
              <span>${escapeHtml(t('chat.thinking'))}</span>
            </div>
            <div class="chat-thinking-content">${renderMarkdown(msg.text)}</div>
          `;
          fragment.appendChild(el);

        } else if (msg.role === 'assistant' && msg.type === 'tool_use') {
          if (msg.toolName === 'TodoWrite' || msg.toolName === 'TaskCreate' || msg.toolName === 'TaskUpdate' || msg.toolName === 'TaskList' || msg.toolName === 'TaskGet') continue;

          // A question or an action put aside while the user was away
          const aside = msg.toolName === 'AskUserQuestion' || isUserActionTool(msg.toolName) ? readAside(toolResults.get(msg.toolUseId)) : null;
          if (aside) {
            const el = buildSystemNotice(t('away.putAside', { what: aside }), 'info');
            el.classList.add('history');
            fragment.appendChild(el);
            continue;
          }

          // Same for an action the user was asked to take: it comes back as
          // the answered card, read from its result (chat/actionCard.js).
          if (isUserActionTool(msg.toolName)) {
            const el = buildSettledActionCard(msg.toolInput || {}, toolResults.get(msg.toolUseId), renderMarkdown, answerImages.get(msg.toolUseId));
            el.classList.add('history');
            fragment.appendChild(el);
            continue;
          }

          // A question was a card, never a tool card — and once answered it
          // collapsed into its summary, which is what the transcript holds.
          if (msg.toolName === 'AskUserQuestion') {
            const answers = questionAnswers.get(msg.toolUseId);
            const inChat = questionsInChat.get(msg.toolUseId);
            if (inChat || (answers && Object.keys(answers).length)) {
              const el = document.createElement('div');
              el.className = 'chat-question-card resolved history';
              el.innerHTML = resolvedQuestionHtml(answers || {}, answerImages.get(msg.toolUseId), inChat);
              fragment.appendChild(el);
            } else if (msg.toolUseId !== openQuestion && toolResults.has(msg.toolUseId) && ['refused', 'stopped'].includes(outcomeFor(msg.toolUseId))) {
              const asked = (Array.isArray(msg.toolInput?.questions) ? msg.toolInput.questions : [])
                .map(q => q?.question).filter(q => typeof q === 'string' && !answeredLater.has(q));
              if (asked.length) {
                const el = document.createElement('div');
                el.className = 'chat-question-card resolved unanswered history';
                el.innerHTML = unansweredQuestionHtml(asked);
                fragment.appendChild(el);
              }
            }
            continue;
          }

          if (msg.toolName === 'Task' || msg.toolName === 'Agent') {
            const input = msg.toolInput || {};
            const name = subagentLabel(input);
            const desc = input.description || '';
            const el = document.createElement('div');
            // `done`, not `completed`: the finished state is styled off `.done`
            // (added at the live path's completion), and no rule ever matched
            // `.completed` on this component. Replayed subagents were stuck in
            // the purple running state forever.
            el.className = 'chat-subagent-card done history';
            el.innerHTML = `
              <div class="chat-subagent-header">
                <div class="chat-subagent-icon">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/>
                    <path d="M6 21V9a9 9 0 0 0 9 9"/>
                  </svg>
                </div>
                <div class="chat-subagent-info">
                  <span class="chat-subagent-type">${escapeHtml(name)}</span>
                  <span class="chat-subagent-desc">${escapeHtml(desc)}</span>
                </div>
                <div class="chat-subagent-status complete">
                  <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
                </div>
                <svg class="chat-subagent-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
              </div>
              <div class="chat-subagent-body"></div>
            `;
            if (msg.toolUseId) el.dataset.agentCallId = msg.toolUseId;
            const outcome = outcomeFor(msg.toolUseId);
            setToolStatus(el.querySelector('.chat-subagent-status'), outcome);
            if (outcome === 'failed' || outcome === 'refused') noteSubagentFailure(el, toolResults.get(msg.toolUseId));
            el.querySelector('.chat-subagent-header').addEventListener('click', () => {
              if (el.classList.toggle('expanded')) subagentTools.fill(el);
            });
            fragment.appendChild(el);
            continue;
          }

          // A message this session sent another (tab_send): drawn as the
          // message it was, as it is live, named from the tool's answer since
          // the tab may have closed since.
          const sentHtml = /__tab_send$/.test(msg.toolName || '')
            ? renderToolResultHtml(msg.toolName, toolResults.get(msg.toolUseId) || '', msg.toolInput || {})
            : null;
          if (sentHtml) {
            const el = document.createElement('div');
            el.className = 'chat-tool-card chat-tool-card--custom history';
            el.dataset.toolName = msg.toolName;
            if (msg.toolUseId) el.dataset.toolUseId = msg.toolUseId;
            el.innerHTML = sentHtml;
            fragment.appendChild(el);
            continue;
          }

          const outcome = outcomeFor(msg.toolUseId);
          if (!failedResults.has(msg.toolUseId)) recordFileChange(msg.toolName, msg.toolInput || {}, msg.toolUseId);
          const detail = getToolDisplayInfo(msg.toolName, msg.toolInput || {});
          const el = document.createElement('div');
          el.className = 'chat-tool-card history';
          el.dataset.toolName = msg.toolName;
          el.title = msg.toolName;
          const truncated = detail && detail.length > 80 ? '...' + detail.slice(-77) : (detail || '');
          el.innerHTML = `
            <div class="chat-tool-icon">${getToolIcon(msg.toolName)}</div>
            <div class="chat-tool-info">
              <span class="chat-tool-name">${formatToolName(msg.toolName)}</span>
              <span class="chat-tool-detail">${truncated ? escapeHtml(truncated) : ''}</span>
            </div>
            <div class="chat-tool-status"></div>
          `;
          if (outcome !== 'running') el.dataset.toolDone = outcome;
          setToolStatus(el.querySelector('.chat-tool-status'), outcome);

          applyToolColor(el, msg.toolName);
          if (msg.toolUseId) el.dataset.toolUseId = msg.toolUseId;
          if (msg.toolInput) {
            el.dataset.toolInput = JSON.stringify(msg.toolInput);
            el.classList.add('expandable');
          }
          if (msg.toolUseId && toolResults.has(msg.toolUseId)) {
            el.dataset.toolOutput = toolResults.get(msg.toolUseId);
            if (clippedResults.has(msg.toolUseId)) {
              // Expanding the card fetches the rest from the transcript
              el.dataset.toolOutputTruncated = '1';
              el.dataset.toolOutputLength = String(clippedResults.get(msg.toolUseId));
              el.classList.add('expandable');
            }
            // History carries results too, so a replayed publish recovers its
            // URL exactly like a live one.
            resolveArtifactPublish(msg.toolUseId, toolResults.get(msg.toolUseId));
          }

          // Group consecutive same-tool cards in history
          const fragLast = fragment.lastElementChild;
          if (fragLast?.classList.contains('chat-tool-group') && fragLast.dataset.toolName === msg.toolName) {
            fragLast.querySelector('.chat-tool-group-items').appendChild(el);
            _updateGroupBadge(fragLast);
            syncGroupStatus(fragLast);
          } else if (fragLast?.classList.contains('chat-tool-card') &&
              fragLast.dataset.toolName === msg.toolName) {
            const group = _makeToolGroup(msg.toolName);
            fragLast.replaceWith(group);
            group.querySelector('.chat-tool-group-items').appendChild(fragLast);
            readImages.keepShown(fragLast);
            group.querySelector('.chat-tool-group-items').appendChild(el);
            _updateGroupBadge(group);
            syncGroupStatus(group);
          } else {
            fragment.appendChild(el);
          }
          readImages.showWhenSeen(el);
        }
      }

      // Scope post-processing to this batch: running it over the whole message
      // list once per batch made replay quadratic in the number of messages.
      const batchNodes = Array.from(fragment.children);
      if (anchor) messagesEl.insertBefore(fragment, anchor);
      else messagesEl.appendChild(fragment);
      MarkdownRenderer.postProcess(batchNodes);
      // Replaying history re-harvests every artifact it contains. Ids are
      // content hashes, so this repopulates the tab on session resume without
      // ever duplicating an entry.
      harvestArtifacts(batchNodes);

      if (idx < messages.length) {
        // Keep the view pinned to the newest content while the tail streams in
        if (!anchor) scrollToBottom();
        // Schedule next batch during idle time
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(() => renderBatch(), { timeout: 100 });
        } else {
          setTimeout(renderBatch, 0);
        }
      } else {
        if (!anchor) {
          userHasScrolled = false;
          scrollToBottom();
        }
        if (onComplete) onComplete();
      }
    }

    renderBatch();
  }

  // Focus input
  const initialSubmitTimer = setTimeout(() => {
    if (destroyed) return;
    // preventScroll: focusing the composer must not yank a restored tab's
    // transcript back down while the reader is still up in its history.
    // A tab an agent opened in the background takes nothing: the user is
    // still typing wherever they were.
    if (!openedInBackground) inputEl.focus({ preventScroll: true });
    // Auto-submit si un prompt initial est fourni (ex: depuis Remote Control)
    if (initialPrompt) {
      // Inject initial images if provided (from Remote Control camera)
      if (initialImages && initialImages.length) {
        for (const img of initialImages) {
          attachments.push({ base64: img.base64, mediaType: img.mediaType, name: 'remote-image', dataUrl: '' });
        }
      }
      keepUserSelection = openedInBackground;
      // Not typed in this composer: a brief from the session that opened the
      // tab, a ticket's brief, a prompt from Remote Control.
      sendingFromOutside = true;
      try {
        setInputText(initialPrompt);
        handleSend();
      } finally {
        keepUserSelection = false;
        sendingFromOutside = false;
      }
    } else if (draftPrompt) {
      // Prefilled, not sent: the user reads it and adds their own instructions.
      setInputText(draftPrompt);
    }
  }, 100);

  // ── Public API ──

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(initialSubmitTimer);
      clearTimeout(changesRereadTimer);
      // Emit session recap event before closing (chat-mode sessions only)
      if (recapToolCount >= 2 && project?.id) {
        try {
          const { getEventBus, EVENT_TYPES: ET } = require('../../events');
          getEventBus().emit(ET.SESSION_END, {
            reason: 'chat_close',
            toolCount: recapToolCount,
            toolCounts: recapToolCounts,
            prompts: recapUserPrompts,
            durationMs: Date.now() - recapSessionStartTime
          }, { projectId: project.id, projectPath: project.path || '', source: 'chat' });
        } catch (e) { /* events not ready */ }
      }
      idleHibernation?.destroy();
      warmCompaction?.destroy();
      abandonIdleCompaction();
      waitBanner.destroy();
      autoResume.destroy();
      pilotReports.destroy();
      if (sessionId) api.chat.close({ sessionId });
      remoteChat.destroy();
      // Persist whatever the debounce was still holding, before the view goes.
      artifactRegistry.flush();
      transcriptPruner?.destroy();
      superseded.destroy();
      queuedMessages.destroy();
      gitTab.destroy();
      sessionBrief.destroy();
      sidePanel.destroy();
      sideGit.destroy();
      sideTickets.destroy();
      sideScreenObserver?.disconnect();
      ticketsTab.destroy();
      ticketsWiring.destroy();
      scrollResizeObserver?.disconnect();
      scrollChildrenObserver.disconnect();
      contextSuggestions.reset();
      followupChips.clear();
      elapsedTimer.destroy();
      voiceButton.destroy();
      // Clear permission reminder timers
      for (const [id] of _permTimers) _clearPermTimers(id);
      if (_initSecondaryTimer) { clearTimeout(_initSecondaryTimer); _initSecondaryTimer = null; }
      // Trigger CLAUDE.md analysis if enabled and session had exchanges
      if (!peer && getSetting('autoClaudeMdUpdate') !== false && conversationHistory.length >= 2 && project?.path) {
        const { showClaudeMdSuggestionModal } = require('./ClaudeMdSuggestionModal');
        api.chat.analyzeSession({ messages: conversationHistory, projectPath: project.path })
          .then(({ suggestions, claudeMdExists }) => {
            if (suggestions && suggestions.length > 0) {
              showClaudeMdSuggestionModal(suggestions, claudeMdExists, project.path);
            }
          })
          .catch(err => console.warn('[ChatView] CLAUDE.md analysis error:', err.message));
      }
      // Trigger workspace KB auto-enrichment if project belongs to a workspace
      if (conversationHistory.length >= 4 && project?.id) {
        try {
          const { getWorkspacesForProject } = require('../../state/workspace.state');
          const Toast = require('./Toast');
          const projectWorkspaces = getWorkspacesForProject(project.id);
          if (projectWorkspaces.length > 0) {
            const ws = projectWorkspaces[0]; // use first workspace
            Toast.showToast({
              message: t('workspace.enrichToast', { name: ws.name }),
              type: 'info',
              duration: 8000,
              action: t('workspace.enrichAction'),
              onAction: () => {
                // Get existing docs summaries
                api.workspace.overview(ws.id).then(ov => {
                  const existingDocs = (ov.docs || []).map(d => ({ title: d.title, summary: d.summary || '' }));
                  return api.chat.analyzeSessionForWorkspace({
                    messages: conversationHistory,
                    workspace: { id: ws.id, name: ws.name, description: ws.description || '' },
                    existingDocs
                  });
                }).then(({ suggestions }) => {
                  if (!suggestions || suggestions.length === 0) {
                    Toast.showToast({ message: t('workspace.enrichNoSuggestions'), type: 'info' });
                    return;
                  }
                  // Apply each suggestion
                  const writes = suggestions.map(s =>
                    api.workspace.writeDoc({ workspaceId: ws.id, title: s.title, content: s.content })
                  );
                  return Promise.all(writes).then(() => {
                    const docTitles = suggestions.map(s => `${s.isUpdate ? '~' : '+'}${s.title}`).join(', ');
                    Toast.showToast({
                      message: t('workspace.enrichDone', { count: suggestions.length, name: ws.name, docs: docTitles }),
                      type: 'success',
                      duration: 8000,
                      action: t('workspace.enrichView'),
                      onAction: () => {
                        // Navigate to workspace panel
                        const wsTab = document.querySelector('[data-tab="workspaces"]');
                        if (wsTab) wsTab.click();
                      }
                    });
                  });
                }).catch(err => {
                  console.warn('[ChatView] Workspace enrichment error:', err.message);
                  Toast.showToast({ message: t('workspace.enrichError'), type: 'error' });
                });
              }
            });
          }
        } catch (e) {
          console.warn('[ChatView] Workspace enrichment check error:', e.message);
        }
      }
      for (const unsub of unsubscribers) {
        if (typeof unsub === 'function') unsub();
      }
      // Cancel pending RAF timers
      if (_streamRafId) { cancelAnimationFrame(_streamRafId); _streamRafId = null; }
      if (_scrollRafId) { cancelAnimationFrame(_scrollRafId); _scrollRafId = null; }
      // Clean up Maps and Sets to free memory
      toolCards.clear();
      runningTools.clear();
      toolInputBuffers.clear();
      todoToolIndices.clear();
      subagentCalls.clear();
      agentBlocks.clear();
      orphanSubagents.clear();
      tasksMap.clear();
      pendingCreateByUseId.clear();
      taskIdByUseId.clear();
      pendingTaskUpdates.clear();
      // Clean up parallel run widgets
      for (const [, w] of parallelRunWidgets) {
        if (typeof w.cleanup === 'function') w.cleanup();
      }
      parallelRunWidgets.clear();
      for (const [, w] of parallelPendingWidgets) {
        if (typeof w.cleanup === 'function') w.cleanup();
      }
      parallelPendingWidgets.clear();
      parallelToolIndices.clear();
      // Clean up image data
      attachments.clear();
      toolImages.destroy();
      readImages.destroy();
      lightbox.destroy();
      mediaReview.destroy();
      // Remove global listeners
      search.destroy();
      window.removeEventListener('blur', _onShiftBlur);
      document.removeEventListener('click', _closeDropdowns);
      // Release the 1 Hz presence ticker started by attachInteractivity(messagesEl);
      // its closure holds the transcript container, so it must go before we drop it.
      // Required directly: services/markdown/index.js only re-exports attachInteractivity.
      try {
        require('../../services/markdown/interactivity').detachInteractivity(messagesEl);
      } catch (e) {
        console.warn('[ChatView] detachInteractivity failed:', e?.message);
      }
      wrapperEl.innerHTML = '';
    },
    getSessionId() {
      return sessionId;
    },
    /**
     * Move this tab to another Claude account.
     *
     * The account menu re-binds the project, which only decides what the *next*
     * CLI is spawned with — a live tab keeps the credentials its process was
     * started with. This is what actually moves it.
     *
     * @param {string} accountId
     * @returns {Promise<boolean>}
     */
    /**
     * @param {string|null} accountId
     * @param {{carry?: 'full'|'summary'}} [opts] - what the conversation takes
     *   along (components/accountSwitchCarry.js)
     */
    switchAccount(accountId, { carry = 'full' } = {}) {
      return switchAccountAndRestart(accountId, { carry: carry === 'summary' ? 'summary' : 'full' });
    },
    /** Tokens in the context window now: what a move to another account re-reads. */
    getContextTokens() {
      return inputTokens;
    },
    /** Whether a move to another account can carry a summary instead. */
    canCarryOnSummary() {
      return canCarryOnSummary();
    },
    focus() {
      inputEl?.focus({ preventScroll: true });
      if (!userHasScrolled) scrollToBottom();
    },
    /** Go to a passage the search across conversations found (chat/transcriptSearch.js). */
    revealPassage(passage) {
      return destroyed ? Promise.resolve(false) : search.reveal(passage);
    },
    /** Dictated words for the composer (VoiceDictation). Never sends. */
    insertDictation(text) {
      if (destroyed) return false;
      return insertDictatedText(text);
    },
    /** Add a mention chip from outside the composer (the Notes screen's "Discuss in chat"). */
    addMention(type, data) {
      if (destroyed) return false;
      addMentionChip(type, data);
      inputEl?.focus({ preventScroll: true });
      return true;
    },
    /**
     * An image for the message being written (services/ScreenCapture.js). True
     * once it is this composer's business, a full tray included: that one says
     * so itself, and the picture is not looked for elsewhere.
     */
    attachImage(image) {
      if (destroyed) return false;
      if (activeChatTab !== 'conversation') switchChatTab('conversation');
      attachments.addReadyImage(image);
      inputEl.focus();
      return true;
    },
    /**
     * @param {{ background?: boolean, hold?: Object|null }} [opts] - `background`: sent by an agent
     *   (tab_send), so the user's focus and caret stay where they are. Only the
     *   synchronous part of handleSend can move the caret, hence the flag's span.
     *   `hold`: the message puts this session on hold (terminal/sessionHold.js).
     */
    sendMessage(text, images = [], mentions = [], { background: inBackground = false, hold = null } = {}) {
      // Behind the one in flight, and behind any already waiting: order holds.
      if (sendLock || lockedSends.length) {
        lockedSends.push({ text, images, mentions, background: inBackground, hold });
        return;
      }
      sendFromOutside(text, images, mentions, inBackground, hold);
    },
    /** What the user wrote on another of their computers (services/peers/peerHost.js). */
    sendFromPeer(text, { images = [], mentions = [], uuid = null } = {}) {
      if (activeChatTab !== 'conversation') switchChatTab('conversation');
      sendAsTyped(text, { images: images.map(img => ({ name: 'image', dataUrl: `data:${img.mediaType};base64,${img.base64}`, ...img })), mentions: mentions.map(m => ({ icon: ATTACHMENT_ICON, ...m })), uuid });
    },
    /** The composer's stop button. */
    interrupt: stopTurn,
    /** This conversation's own model, effort and permission mode. */
    getChoices() {
      return { model: selectedModel, effort: selectedEffort, mode: selectedMode };
    },
    /** Pick one, as from the footer. */
    choose(kind, value) {
      return { model: selectModel, effort: selectEffort, mode: selectMode }[kind]?.(value);
    },
    /** They changed over there: show it, ask nothing. */
    showChoices({ model: nextModel, effort, mode }) {
      const row = nextModel && matchModel(allCatalogModels(), nextModel);
      if (row) { selectedModel = row.value; modelIsExplicit = true; modelSource = 'pick'; modelLabel.textContent = row.displayName; }
      const level = EFFORT_OPTIONS.find(o => o.id === effort);
      if (level) { selectedEffort = level.id; effortLabel.textContent = level.label; }
      if (PERMISSION_MODES.some(m => m.id === mode)) { selectedMode = mode; modeLabel.textContent = modeInfo(mode).label; syncModeState(); }
      syncEffortVisibility();
      syncModelTier();
    },
    /** The text not sent yet, for a view that has to be drawn again. */
    getDraft() {
      return getInputText();
    },
    addMentionChip(type, data) {
      // From outside (a file added from the explorer): it lands in the composer,
      // which only the conversation shows.
      if (activeChatTab !== 'conversation') switchChatTab('conversation');
      addMentionChip(type, data);
      inputEl?.focus();
    }
  };
  }

  destroy() {
    super.destroy();
  }
}

// ── Singleton legacy bridge ──

let _instance = null;
function _getInstance() { if (!_instance) _instance = new ChatView(); return _instance; }

function createChatView(wrapperEl, project, options = {}) {
  return _getInstance().createChatView(wrapperEl, project, options);
}

module.exports = { ChatView, createChatView };
