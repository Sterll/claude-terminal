/**
 * Conversation search IPC: the search across every past conversation
 * (services/ConversationSearchService.js).
 *
 * The renderer names a project by its id, never a path: the worker looks the
 * project up in projects.json and works out its transcript directories itself.
 * Every handler answers; none throws into the renderer.
 */

'use strict';

const { ipcMain } = require('electron');
const conversationSearch = require('../services/ConversationSearchService');

function guard(fn) {
  return async (_e, args = {}) => {
    try {
      return { success: true, ...(await fn(args || {})) };
    } catch (err) {
      return { success: false, error: err && err.message ? err.message : String(err) };
    }
  };
}

function registerSearchHandlers() {
  ipcMain.handle('conversation-search:open', guard(() => conversationSearch.open()));
  ipcMain.handle('conversation-search:query', guard(({ query, projectId, days }) => conversationSearch.search({ query, projectId, days })));
}

module.exports = { registerSearchHandlers };
