/**
 * Remote Control IPC Handlers
 */

const { ipcMain } = require('electron');
const remoteServer = require('../services/RemoteServer');
const { sendFeaturePing } = require('../services/TelemetryService');

function registerRemoteHandlers() {
  // Get current PIN (auto-generates if expired)
  ipcMain.handle('remote:get-pin', async () => {
    try {
      return { success: true, ...await remoteServer.getPin() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Force-generate a new PIN
  ipcMain.handle('remote:generate-pin', async () => {
    try {
      const pin = await remoteServer.generatePin();
      return { success: true, ...await remoteServer.getPin(), pin };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get server info (running status, port, local IPs)
  ipcMain.handle('remote:get-server-info', async () => {
    try {
      return { success: true, ...await remoteServer.getServerInfo() };
    } catch (err) {
      return { success: false, error: err.message, running: false };
    }
  });

  // Manually start the server (phones of the account do not need it)
  ipcMain.handle('remote:start-server', async () => {
    try {
      sendFeaturePing('remote:connect');
      await remoteServer._syncServerState();
      return { success: true, ...await remoteServer.getServerInfo() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Manually stop the server
  ipcMain.handle('remote:stop-server', () => {
    try {
      remoteServer.stop();
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // List connected clients with metadata
  ipcMain.handle('remote:get-clients', () => {
    try {
      return { success: true, clients: remoteServer.getConnectedClients() };
    } catch (err) {
      return { success: false, error: err.message, clients: [] };
    }
  });

  // Disconnect a specific client by short ID
  ipcMain.handle('remote:disconnect-client', (_e, { clientId }) => {
    try {
      if (!clientId || typeof clientId !== 'string') {
        return { success: false, error: 'Invalid client ID' };
      }
      const result = remoteServer.disconnectClient(clientId);
      return { success: result, error: result ? null : 'Client not found' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

}

module.exports = { registerRemoteHandlers };
