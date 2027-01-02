/**
 * A region of the screen as an image (src/main/windows/CaptureWindow.js): what
 * the overlay may see and send, which display is cut, and the app's own window
 * coming back whatever happens.
 */
const handlers = {};
const listeners = {};
const mockWindows = [];
const mockState = { displays: [], sources: [], wayland: false, access: 'granted', main: null, clipboard: [] };

const mockImage = (width, height, tag) => ({
  tag,
  isEmpty: () => width === 0,
  getSize: () => ({ width, height }),
  toPNG: () => Buffer.from(`png:${tag}:${width}x${height}`),
  toJPEG: () => Buffer.from(`jpeg:${tag}`),
  crop: (r) => mockImage(r.width, r.height, `${tag}@${r.x},${r.y}`),
  resize: ({ width: w, height: h }) => (w ? mockImage(w, Math.round((height * w) / width), `${tag}-small`) : mockImage(Math.round((width * h) / height), h, `${tag}-small`)),
});

jest.mock('electron', () => {
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.events = {};
      this.destroyed = false;
      this.webContents = { id: 100 + mockWindows.length };
      this.show = jest.fn();
      this.focus = jest.fn();
      this.setAlwaysOnTop = jest.fn();
      this.setVisibleOnAllWorkspaces = jest.fn();
      this.setBounds = jest.fn();
      this.loadFile = jest.fn();
      mockWindows.push(this);
    }
    on(name, fn) { this.events[name] = fn; }
    getBounds() { return { x: this.opts.x, y: this.opts.y, width: this.opts.width, height: this.opts.height }; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.events.closed?.(); }
  }
  return {
    BrowserWindow,
    clipboard: { writeImage: (img) => mockState.clipboard.push(img) },
    desktopCapturer: { getSources: jest.fn(async () => mockState.sources) },
    ipcMain: { handle: (c, fn) => { handlers[c] = fn; }, on: (c, fn) => { listeners[c] = fn; } },
    nativeImage: { createFromBuffer: (b) => ({ isEmpty: () => b.length === 0, bytes: b.length }) },
    screen: {
      getAllDisplays: () => mockState.displays,
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => mockState.displays[0],
      getDisplayMatching: (b) => mockState.displays.find((d) => d.bounds.x === b.x),
    },
    systemPreferences: { getMediaAccessStatus: () => mockState.access },
  };
});
jest.mock('../../src/main/windows/MainWindow', () => ({ getMainWindow: () => mockState.main, showMainWindow: jest.fn() }));
jest.mock('../../src/main/windows/NotificationWindow', () => ({ isNativeWayland: () => mockState.wayland }));
jest.mock('../../src/main/utils/rendererSecurity', () => ({ guardWindow: jest.fn() }));

const { registerCaptureHandlers } = require('../../src/main/windows/CaptureWindow');
const { desktopCapturer } = require('electron');
const { showMainWindow } = require('../../src/main/windows/MainWindow');
registerCaptureHandlers();

const display = (id, x, width, height, scaleFactor = 1) => ({ id, scaleFactor, bounds: { x, y: 0, width, height } });
const source = (id, width, height) => ({ display_id: String(id), thumbnail: mockImage(width, height, `screen${id}`) });
const from = (win) => ({ sender: { id: win.webContents.id } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const overlaysUp = async (n) => { for (let i = 0; i < 400 && mockWindows.length < n; i++) await tick(); };

beforeEach(() => {
  mockWindows.length = 0;
  desktopCapturer.getSources.mockClear();
  showMainWindow.mockClear();
  Object.assign(mockState, {
    displays: [display(1, 0, 1280, 720, 1.5), display(2, 1280, 1920, 1080)],
    sources: [source(2, 1920, 1080), source(1, 1920, 1080)],
    wayland: false, access: 'granted', main: null, clipboard: [],
  });
});

describe('capturing a region', () => {
  it('cuts the display it was drawn on, at its own scale, and closes every overlay', async () => {
    const pending = handlers['capture-region']({}, { hint: 'Drag', accent: '#123456' });
    await overlaysUp(2);
    const [first, second] = mockWindows;
    expect(handlers['capture-overlay:frame'](from(first))).toEqual({
      image: `data:image/jpeg;base64,${Buffer.from('jpeg:screen1').toString('base64')}`, hint: 'Drag', accent: '#123456',
    });
    listeners['capture-overlay:ready'](from(first));
    listeners['capture-overlay:ready'](from(second));
    expect(first.focus).toHaveBeenCalled();
    expect(second.focus).not.toHaveBeenCalled();
    listeners['capture-overlay:done'](from(first), { rect: { x: 100, y: 50, width: 200, height: 100 }, viewport: { width: 1280, height: 720 } });
    const result = await pending;
    expect(result).toMatchObject({ status: 'ok', mediaType: 'image/png', width: 300, height: 150 });
    expect(Buffer.from(result.base64, 'base64').toString()).toBe('png:screen1@150,75:300x150');
    expect(mockWindows.every((w) => w.destroyed)).toBe(true);
    expect(showMainWindow).toHaveBeenCalledTimes(1);
  });

  it('gives an overlay nothing once the capture is over, nor to another window', async () => {
    const pending = handlers['capture-region']({}, {});
    await overlaysUp(2);
    expect(handlers['capture-overlay:frame']({ sender: { id: 9 } })).toBeNull();
    listeners['capture-overlay:done']({ sender: { id: 9 } }, { rect: null });
    listeners['capture-overlay:cancel'](from(mockWindows[1]));
    expect(await pending).toEqual({ status: 'cancelled' });
    expect(handlers['capture-overlay:frame'](from(mockWindows[0]))).toBeNull();
    expect(showMainWindow).not.toHaveBeenCalled();
  });

  it('refuses a second capture while one is up, and an accent that is not a colour', async () => {
    const pending = handlers['capture-region']({}, { accent: 'red;}body{' });
    await overlaysUp(2);
    expect(handlers['capture-overlay:frame'](from(mockWindows[0])).accent).toBe('');
    expect(await handlers['capture-region']({}, {})).toEqual({ status: 'busy' });
    listeners['capture-overlay:cancel'](from(mockWindows[0]));
    await pending;
  });

  it('asks once per display size, so none comes back rescaled', async () => {
    mockState.displays = [display(1, 0, 2560, 1440), display(2, 2560, 1920, 1080), display(3, 4480, 1920, 1080)];
    mockState.sources = [source(1, 2560, 1440), source(2, 1920, 1080), source(3, 1920, 1080)];
    const pending = handlers['capture-region']({}, {});
    await overlaysUp(3);
    expect(desktopCapturer.getSources.mock.calls.map(([o]) => o.thumbnailSize)).toEqual([{ width: 2560, height: 1440 }, { width: 1920, height: 1080 }]);
    listeners['capture-overlay:cancel'](from(mockWindows[2]));
    await pending;
  });

  it('shrinks a region larger than a message needs', async () => {
    mockState.displays = [display(1, 0, 3840, 2160)];
    mockState.sources = [source(1, 3840, 2160)];
    const pending = handlers['capture-region']({}, {});
    await overlaysUp(1);
    listeners['capture-overlay:done'](from(mockWindows[0]), { rect: null, viewport: { width: 3840, height: 2160 } });
    expect(await pending).toMatchObject({ status: 'ok', width: 2560, height: 1440 });
  });
});

describe('the app in the way', () => {
  const mainWindow = () => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, setOpacity: jest.fn(), hide: jest.fn(), show: jest.fn(), focus: jest.fn() });

  it('steps aside for the picture and comes back, even when the capture fails', async () => {
    mockState.main = mainWindow();
    desktopCapturer.getSources.mockRejectedValueOnce(new Error('no'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await handlers['capture-region']({}, { hideMain: true })).toEqual({ status: 'error', code: 'failed' });
    error.mockRestore();
    if (process.platform === 'linux') {
      expect(mockState.main.hide).toHaveBeenCalled();
      expect(mockState.main.show).toHaveBeenCalled();
    } else {
      expect(mockState.main.setOpacity.mock.calls).toEqual([[0], [1]]);
    }
    expect(mockState.main.focus).toHaveBeenCalled();
  });

  it('stays put for the shortcut', async () => {
    mockState.main = mainWindow();
    const pending = handlers['capture-region']({}, {});
    await overlaysUp(2);
    listeners['capture-overlay:cancel'](from(mockWindows[0]));
    await pending;
    expect(mockState.main.setOpacity).not.toHaveBeenCalled();
    expect(mockState.main.hide).not.toHaveBeenCalled();
  });
});

describe('where it cannot work', () => {
  it('says so instead of trying', async () => {
    mockState.wayland = true;
    expect(await handlers['capture-region']({}, {})).toEqual({ status: 'error', code: 'unsupported' });
    mockState.wayland = false;
    mockState.sources = [];
    expect(await handlers['capture-region']({}, {})).toMatchObject({ status: 'error' });
    expect(mockWindows).toHaveLength(0);
  });

  it('copies an image for a tab that takes none, and nothing that is not one', async () => {
    expect(await handlers['capture-copy']({}, { base64: Buffer.from('img').toString('base64') })).toEqual({ success: true });
    expect(await handlers['capture-copy']({}, {})).toEqual({ success: false });
    expect(mockState.clipboard).toHaveLength(1);
  });
});
