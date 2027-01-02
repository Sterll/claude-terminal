/**
 * Away IPC: whether the user is away from this computer, and their switch
 * (services/AwayService.js).
 */

'use strict';

const { ipcMain } = require('electron');
const away = require('../services/AwayService');

function registerAwayHandlers() {
  ipcMain.handle('away-get', () => away.get());
  ipcMain.handle('away-set', (_e, on) => away.set(on === true));
}

module.exports = { registerAwayHandlers };
