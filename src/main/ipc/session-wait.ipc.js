/**
 * Session waits IPC: conversations put on hold until a date
 * (services/SessionWaitService.js, shared/session-wait.js).
 *
 * The renderer sets one from a tab's menu, changes or lifts it, and settles a
 * due one once the conversation is back. A session sets its own through the
 * MCP tool, in main (services/SessionWaitGuard.js), not through here. Every
 * handler answers; none throws into the renderer.
 */

'use strict';

const { ipcMain } = require('electron');
const sessionWaits = require('../services/SessionWaitService');

function guard(fn) {
  return async (_e, args = {}) => {
    try {
      return await fn(args || {});
    } catch (err) {
      return { success: false, error: err && err.message ? err.message : String(err) };
    }
  };
}

function registerSessionWaitHandlers() {
  ipcMain.handle('session-wait:list', guard(async () => ({ success: true, waits: await sessionWaits.list() })));
  ipcMain.handle('session-wait:set', guard((args) => sessionWaits.set({ ...args, setBy: 'user' })));
  ipcMain.handle('session-wait:update', guard(({ cliSessionId, patch }) => sessionWaits.update(cliSessionId, patch || {})));
  ipcMain.handle('session-wait:clear', guard(({ cliSessionId }) => sessionWaits.clear(cliSessionId)));
  ipcMain.handle('session-wait:rekey', guard(({ from, to }) => sessionWaits.rekey(from, to)));
}

module.exports = { registerSessionWaitHandlers };
