/** @jest-environment node */
jest.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => require('os').tmpdir() }, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle() {}, on() {} } }));
const server = require('../../src/main/services/RemoteServer');

const phone = () => ({ readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)); } });

test('a phone of the account is answered on its own line', async () => {
  const reply = phone();
  await server.handlePhoneMessage('phone-1', { type: 'ping' }, reply);
  expect(reply.sent).toEqual([expect.objectContaining({ type: 'pong' })]);
});

test('anything not on the list is out of reach from outside the network', async () => {
  const reply = phone();
  for (const type of ['webhook:trigger', 'auth:pin', 'constructor', '__proto__', undefined]) await server.handlePhoneMessage('phone-1', { type, data: { workflowId: 'x' } }, reply);
  await server.handlePhoneMessage('phone-1', null, reply);
  expect(reply.sent).toEqual([]);
});
