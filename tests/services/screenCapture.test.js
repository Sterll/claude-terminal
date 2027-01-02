/** Where a screen capture ends up (src/renderer/services/ScreenCapture.js). */
const mockToast = jest.fn();
jest.mock('../../src/renderer/ui/components/Toast', () => ({ showToast: (...a) => mockToast(...a) }));

const terminals = require('../../src/renderer/state/terminals.state');
const { captureToChat } = require('../../src/renderer/services/ScreenCapture');

const OK = { status: 'ok', base64: 'AAAA', mediaType: 'image/png', width: 10, height: 10 };
let api;

beforeEach(() => {
  mockToast.mockClear();
  api = { region: jest.fn(async () => OK), copy: jest.fn(async () => ({ success: true })) };
  window.electron_api.capture = api;
  for (const id of [...terminals.terminalsState.get().terminals.keys()]) terminals.removeTerminal(id);
});

const chatTab = (id) => {
  const attachImage = jest.fn(() => true);
  terminals.addTerminal(id, { mode: 'chat', chatView: { attachImage } });
  return attachImage;
};

it('goes to the tab that asked, not the active one', async () => {
  const mine = chatTab(1);
  const active = chatTab(2);
  terminals.setActiveTerminalState?.(2);
  expect(await captureToChat({ targetId: 1, hideApp: true })).toBe('attached');
  expect(api.region).toHaveBeenCalledWith(expect.objectContaining({ hideMain: true }));
  expect(mine).toHaveBeenCalledWith(expect.objectContaining({ base64: 'AAAA', mediaType: 'image/png' }));
  expect(active).not.toHaveBeenCalled();
  expect(api.copy).not.toHaveBeenCalled();
});

it('goes to the clipboard when the tab takes no image, and says so', async () => {
  terminals.addTerminal(3, { mode: 'terminal' });
  expect(await captureToChat({ targetId: 3 })).toBe('copied');
  expect(api.copy).toHaveBeenCalledWith({ base64: 'AAAA' });
  expect(mockToast).toHaveBeenCalledTimes(1);
});

it('is silent when cancelled, and says why it failed otherwise', async () => {
  chatTab(1);
  api.region.mockResolvedValueOnce({ status: 'cancelled' });
  expect(await captureToChat({ targetId: 1 })).toBe('cancelled');
  expect(mockToast).not.toHaveBeenCalled();
  api.region.mockResolvedValueOnce({ status: 'error', code: 'permission' });
  expect(await captureToChat({ targetId: 1 })).toBe('failed');
  api.region.mockRejectedValueOnce(new Error('gone'));
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(await captureToChat({ targetId: 1 })).toBe('failed');
  error.mockRestore();
  expect(mockToast).toHaveBeenCalledTimes(2);
});
