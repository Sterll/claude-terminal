/**
 * Chat IPC Handlers
 * Bridges renderer chat UI with ChatService (Claude Agent SDK)
 */

const { ipcMain, BrowserWindow } = require('electron');
const chatService = require('../services/ChatService');
const modelCatalog = require('../services/ModelCatalogService');
const modelAccess = require('../services/ModelAccessService');
const { sendFeaturePing } = require('../services/TelemetryService');
const { isRemotePath } = require('../../shared/remote-path');
const { prepareRemoteChat } = require('../utils/sshClaudeSpawn');
const { permitted } = require('../utils/rendererSecurity');
const { apiReachable } = require('../utils/apiReachable');

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function registerChatHandlers() {
  // Each window loads the catalog once, so a refresh that changes it (the first
  // session start after a CLI upgrade, typically) has to be pushed, or the chip
  // keeps naming the model the previous CLI advertised. Same shape as the
  // `chat-model-catalog` answer below, so the renderer applies both one way.
  modelCatalog.onChange(catalog => broadcast('chat-model-catalog-changed', { success: true, ...catalog }));

  // Start a new chat session (streaming input mode)
  ipcMain.handle('chat-start', async (_event, params) => {
    try {
      // A remote (ssh-remote://) project runs its CLI on the host. Main
      // resolves the URI itself (configured profile, registered project,
      // connected host, a `claude` on it): the renderer never names a host,
      // and the account overlay does not apply there.
      if (params && isRemotePath(params.cwd)) {
        const { remote: _ignored, accountId: _account, ...rest } = params;
        const remote = await prepareRemoteChat({ cwd: params.cwd, projectId: params.projectId || null });
        const sessionId = await chatService.startSession({ ...rest, accountId: null, remote });
        return {
          success: true,
          sessionId,
          remote: { host: remote.host, profileId: remote.profileId, warnings: remote.warnings.map(w => w.message) },
        };
      }
      // A launch context is main's to build; one sent by the renderer is dropped.
      const local = params && Object.prototype.hasOwnProperty.call(params, 'remote')
        ? (({ remote: _ignored, ...rest }) => rest)(params)
        : params;
      const sessionId = await chatService.startSession(local);
      return { success: true, sessionId };
    } catch (err) {
      if (err.name === 'AbortError') return { success: false, cancelled: true };
      console.error('[chat-start] Error:', err.message);
      return { success: false, error: err.message, ...(err.errorType ? { errorType: err.errorType } : {}) };
    }
  });

  // Send a follow-up message to existing session
  ipcMain.handle('chat-send', async (_event, { sessionId, text, images, documents, mentions, userMessageUuid }) => {
    try {
      sendFeaturePing('chat:message');
      chatService.sendMessage(sessionId, text, images, mentions, userMessageUuid, documents);
      return { success: true };
    } catch (err) {
      console.error('[chat-send] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Close a chat session
  ipcMain.on('chat-close', (_event, { sessionId, hibernate } = {}) => {
    chatService.closeSession(sessionId, { hibernate: hibernate === true });
  });

  // Permission response from renderer (allow/deny). Resolves to false when the
  // prompt is no longer pending (timed out, aborted, or answered elsewhere) so
  // the card can say so instead of showing an approval that went nowhere.
  ipcMain.handle('chat-permission-response', (_event, { requestId, result, images, afterMessage }) => {
    return chatService.resolvePermission(requestId, result, { images, afterMessage: afterMessage === true });
  });

  // Whether a tab has a pilot to report to (PilotGuard asks, the renderer knows)
  ipcMain.handle('chat-pilot-child-answer', (_event, { requestId, child } = {}) => {
    return chatService.resolveChildQuery(requestId, child);
  });

  // Whether a tab owes its pilot a word, where the renderer decides it: a
  // ticket handed out with its brief, the user taking the session over, the
  // pilot stopping, the tab changing topic (PilotGuard.setOwes)
  ipcMain.handle('chat-pilot-owes', (_event, { tabId, owes } = {}) => {
    chatService.notePilotOwes(tabId, owes);
  });

  // Interrupt current turn (stop button)
  ipcMain.on('chat-interrupt', (_event, { sessionId }) => {
    chatService.interrupt(sessionId);
  });

  // Elicitation response from renderer (MCP form / auth)
  ipcMain.on('chat-elicitation-response', (_event, { requestId, result }) => {
    chatService.resolveElicitation(requestId, result);
  });

  // Hot-reload skills from disk for live session(s) (SDK 0.3+)
  ipcMain.handle('chat-reload-skills', async (_event, { sessionId } = {}) => {
    try {
      const result = await chatService.reloadSkills(sessionId || null);
      return { success: true, ...result };
    } catch (err) {
      console.error('[chat-reload-skills] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Hot-reload plugins from disk for live session(s) (SDK 0.3+)
  ipcMain.handle('chat-reload-plugins', async (_event, { sessionId } = {}) => {
    try {
      const result = await chatService.reloadPlugins(sessionId || null);
      return { success: true, ...result };
    } catch (err) {
      console.error('[chat-reload-plugins] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Retry MCP servers in a live session (local /mcp command)
  ipcMain.handle('chat-reconnect-mcp', async (_event, { sessionId, filter } = {}) => {
    try {
      const result = await chatService.reconnectMcpServers(sessionId, filter || '');
      return { success: true, ...result };
    } catch (err) {
      console.error('[chat-reconnect-mcp] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Close the active SDK session before swapping the OAuth account on disk,
  // so the next chat-start picks up the new credentials cleanly.
  ipcMain.handle('chat-prepare-switch-account', async (_event, { sessionId }) => {
    try {
      const ctx = chatService.prepareSwitchAccount(sessionId);
      return { success: true, context: ctx };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // The summary an account switch carries, written on the new account
  // (ChatService.writeHandoffSummary). Never rejects: no summary means the
  // conversation moves with its full history.
  // The renderer names the folder the fork runs in: only a granted local
  // project folder is accepted, never an arbitrary path.
  ipcMain.handle('chat-handoff-summary', async (_event, { cwd, accountId = null, resumeSessionId, prompt } = {}) => {
    const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
    if (!nonEmpty(cwd) || !nonEmpty(resumeSessionId) || !nonEmpty(prompt)) {
      return { success: false, error: 'Invalid handoff summary request' };
    }
    if (!permitted(cwd)) return { success: false, error: 'Project folder is not authorized' };
    const summary = await chatService.writeHandoffSummary({ cwd, accountId, resumeSessionId, prompt });
    return summary ? { success: true, summary } : { success: false, error: 'No handoff summary' };
  });

  // Enable always-allow mode for a session
  ipcMain.on('chat-always-allow', (_event, { sessionId }) => {
    chatService.setAlwaysAllow(sessionId);
  });

  // Change model mid-session
  ipcMain.handle('chat-set-model', async (_event, { sessionId, model }) => {
    try {
      await chatService.setModel(sessionId, model);
      return { success: true };
    } catch (err) {
      console.error('[chat-set-model] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Two-tier model catalog for the chat picker. Never rejects: the picker has
  // to render something, so a failure downgrades to the static fallback rather
  // than leaving the menu empty.
  ipcMain.handle('chat-model-catalog', async (_event, { refresh = false } = {}) => {
    try {
      const catalog = await modelCatalog.getCatalog({ refresh });
      return { success: true, ...catalog };
    } catch (err) {
      console.error('[chat-model-catalog] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // The models one account may run, for the rows the CLI's menu never lists
  // (Mythos). `models: null` when that cannot be told, and the picker then
  // adds nothing.
  ipcMain.handle('chat-api-reachable', async () => ({ success: true, reachable: await apiReachable() }));

  ipcMain.handle('chat-model-access', async (_event, { accountId = null } = {}) => {
    try {
      return { success: true, models: await modelAccess.modelIdsFor(accountId) };
    } catch (err) {
      console.error('[chat-model-access] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Push in-flight foreground work to the background (Ctrl+B equivalent)
  ipcMain.handle('chat-background-work', async (_event, { sessionId, toolUseId } = {}) => {
    try {
      const backgrounded = await chatService.backgroundTasks(sessionId, toolUseId);
      return { success: true, backgrounded };
    } catch (err) {
      console.error('[chat-background-work] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Take back a message sent during a turn, as long as Claude has not read it
  ipcMain.handle('chat-withdraw-message', async (_event, { sessionId, uuid } = {}) => {
    try {
      return { success: true, withdrawn: await chatService.withdrawMessage(sessionId, uuid) };
    } catch (err) {
      console.error('[chat-withdraw-message] Error:', err.message);
      return { success: false, withdrawn: false, error: err.message };
    }
  });

  // Change effort level mid-session
  ipcMain.handle('chat-set-effort', async (_event, { sessionId, effort }) => {
    try {
      await chatService.setEffort(sessionId, effort);
      return { success: true };
    } catch (err) {
      console.error('[chat-set-effort] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Change permission mode mid-session (the footer's per-conversation picker)
  ipcMain.handle('chat-set-permission-mode', async (_event, { sessionId, mode }) => {
    try {
      await chatService.setPermissionMode(sessionId, mode);
      return { success: true };
    } catch (err) {
      console.error('[chat-set-permission-mode] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Generate a short tab name from the user's last messages (persistent haiku session)
  ipcMain.handle('chat-generate-tab-name', async (_event, { messages, currentTitle }) => {
    try {
      const name = await chatService.generateTabName(messages, currentTitle);
      return { success: true, name };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Background skill/agent generation via Agent SDK (fire-and-forget)
  ipcMain.handle('chat-generate-skill-agent', async (_event, params) => {
    try {
      const genId = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // Run generation in background, send result via IPC event
      chatService.generateSkillOrAgent({ ...params, genId })
        .then(result => {
          chatService._send('chat-generation-complete', { genId, result });
        })
        .catch(err => {
          chatService._send('chat-generation-complete', { genId, result: { success: false, type: params.type, error: err.message, genId } });
        });
      return { genId };
    } catch (err) {
      console.error('[chat-generate-skill-agent] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Analyze chat session for CLAUDE.md suggestions
  ipcMain.handle('chat-analyze-session', async (_event, { messages, projectPath }) => {
    try {
      return await chatService.analyzeSessionForClaudeMd(messages, projectPath);
    } catch (err) {
      console.error('[chat-analyze-session] Error:', err.message);
      return { suggestions: [], claudeMdExists: false };
    }
  });

  // Apply selected CLAUDE.md sections
  ipcMain.handle('claude-md-apply', async (_event, { projectPath, sections }) => {
    try {
      return chatService.applyClaudeMdSections(projectPath, sections);
    } catch (err) {
      console.error('[claude-md-apply] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Analyze a project freshly added to a workspace (auto-documentation + concept links)
  ipcMain.handle('workspace-analyze-project', async (_event, params) => {
    try {
      return await chatService.analyzeProjectForWorkspace(params || {});
    } catch (err) {
      console.error('[workspace-analyze-project] Error:', err.message);
      return { error: err.message };
    }
  });

  // Analyze chat session for workspace knowledge base enrichment
  ipcMain.handle('workspace-analyze-session', async (_event, { messages, workspace, existingDocs }) => {
    try {
      return await chatService.analyzeSessionForWorkspace(messages, workspace, existingDocs || []);
    } catch (err) {
      console.error('[workspace-analyze-session] Error:', err.message);
      return { suggestions: [] };
    }
  });

  // Cancel a background generation
  ipcMain.on('chat-cancel-generation', (_event, { genId }) => {
    chatService.cancelGeneration(genId);
  });

  // Rewind file changes to a specific user message checkpoint. `dryRun`
  // previews it; the whole RewindFilesResult is passed through, skipped
  // counts included, so the chat can say which files stay as they are.
  ipcMain.handle('chat-rewind-files', async (_event, { sessionId, userMessageId, dryRun = false }) => {
    try {
      if (!dryRun) sendFeaturePing('chat:rewind');
      const result = await chatService.rewindFiles(sessionId, userMessageId, { dryRun: dryRun === true });
      return { success: true, ...result };
    } catch (err) {
      console.error('[chat-rewind-files] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Stop a running background task (SDK 0.2.45+)
  ipcMain.handle('chat-stop-task', async (_event, { sessionId, taskId }) => {
    try {
      await chatService.stopTask(sessionId, taskId);
      return { success: true };
    } catch (err) {
      console.error('[chat-stop-task] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Get detailed context window usage breakdown (SDK 0.2.86+)
  ipcMain.handle('chat-get-context-usage', async (_event, { sessionId, detail = null }) => {
    try {
      const usage = await chatService.getContextUsage(sessionId, { detail });
      return { success: true, usage };
    } catch (err) {
      console.error('[chat-get-context-usage] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  // Enhance a user prompt via Haiku before sending
  ipcMain.handle('chat-enhance-prompt', async (_event, { text }) => {
    try {
      const enhanced = await chatService.enhancePrompt(text);
      return { success: true, enhanced, original: text };
    } catch (err) {
      console.error('[chat-enhance-prompt] Error:', err.message);
      return { success: false, enhanced: text, original: text };
    }
  });

}

module.exports = { registerChatHandlers };
