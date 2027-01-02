/**
 * Capture Window Manager
 * A region of the screen, drawn by the user, as an image for a chat.
 *
 * Every display is frozen first, then covered by an overlay showing its own
 * frozen image, so a menu or a tooltip that closes on the first click is still
 * there to be selected. The image only ever leaves this process once the user
 * drew a rectangle (or asked for the whole screen) in that overlay: the
 * renderer can ask for a capture, it cannot take one.
 */

const { BrowserWindow, clipboard, desktopCapturer, ipcMain, nativeImage, screen, systemPreferences } = require('electron');
const path = require('path');
const { getMainWindow, showMainWindow } = require('./MainWindow');
const { isNativeWayland } = require('./NotificationWindow');
const { cropRect } = require('../../shared/capture-rect');

/** What a chat takes per image (renderer/utils/attachments.js), with some room. */
const MAX_BYTES = 4.5 * 1024 * 1024;
/** Past this, a side is only more bytes: the model reads images well below it. */
const MAX_SIDE = 2560;
/** An overlay that has not drawn itself by then is not coming. */
const READY_TIMEOUT_MS = 8000;
/** How long the compositor gets to take the app's own window off the screen. */
const HIDE_SETTLE_MS = 180;

/** The capture under way: `{ overlays: Map<webContentsId, {win, image}>, hint, accent, finish }`. */
let active = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The image as a chat can take it: PNG, or a JPEG when that would be too heavy. */
function encode(image) {
  const { width, height } = image.getSize();
  const side = Math.max(width, height);
  const sized = side > MAX_SIDE
    ? image.resize(width >= height ? { width: MAX_SIDE, quality: 'best' } : { height: MAX_SIDE, quality: 'best' })
    : image;
  const png = sized.toPNG();
  const heavy = png.length > MAX_BYTES;
  return {
    base64: (heavy ? sized.toJPEG(88) : png).toString('base64'),
    mediaType: heavy ? 'image/jpeg' : 'image/png',
    ...sized.getSize(),
  };
}

/** Each display with its frozen image, at its own physical size. */
async function freezeDisplays(displays) {
  const frozen = [];
  const bySize = new Map();
  for (const display of displays) {
    const width = Math.round(display.bounds.width * display.scaleFactor);
    const height = Math.round(display.bounds.height * display.scaleFactor);
    const key = `${width}x${height}`;
    // One thumbnail size applies to every source of a call, so displays of
    // different sizes need a call each, or one of them comes back rescaled.
    if (!bySize.has(key)) {
      bySize.set(key, await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } }));
    }
    const sources = bySize.get(key);
    const source = sources.find((s) => s.display_id === String(display.id))
      || (sources.length === displays.length ? sources[displays.indexOf(display)] : null);
    if (source && !source.thumbnail.isEmpty()) frozen.push({ display, image: source.thumbnail });
  }
  return frozen;
}

function openOverlay({ display, image }) {
  const win = new BrowserWindow({
    ...display.bounds,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, '..', 'preload-capture.js')
    }
  });
  // Over a fullscreen app and its taskbar, on whichever desktop is showing
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // A window created for a display of another scale is sized with the first one's
  win.setBounds(display.bounds);
  const htmlPath = path.join(__dirname, '..', '..', '..', 'capture.html');
  require('../utils/rendererSecurity').guardWindow(win, htmlPath);
  const id = win.webContents.id;
  active.overlays.set(id, { win, image });
  win.on('closed', () => active?.finish({ status: 'cancelled' }));
  win.loadFile(htmlPath);
}

/**
 * Let the user draw a region of any screen.
 * @param {Object} [opts]
 * @param {boolean} [opts.hideMain] - take the app's own window out of the picture first
 * @param {string} [opts.hint] - shown on the overlay
 * @param {string} [opts.accent] - a CSS colour
 * @returns {Promise<{status: 'ok', base64: string, mediaType: string, width: number, height: number}
 *   | {status: 'cancelled'|'busy'} | {status: 'error', code: 'unsupported'|'permission'|'failed'}>}
 */
async function captureRegion({ hideMain = false, hint = '', accent = '' } = {}) {
  if (active) return { status: 'busy' };
  // A Wayland client can neither see the screen nor place a window over it.
  if (isNativeWayland()) return { status: 'error', code: 'unsupported' };
  if (process.platform === 'darwin' && ['denied', 'restricted'].includes(systemPreferences.getMediaAccessStatus('screen'))) {
    return { status: 'error', code: 'permission' };
  }

  let settle;
  const outcome = new Promise((resolve) => { settle = resolve; });
  active = {
    overlays: new Map(),
    hint: String(hint).slice(0, 200),
    accent: /^#[0-9a-f]{3,8}$/i.test(accent) ? accent : '',
    finish: (result) => settle(result),
  };

  const main = hideMain ? getMainWindow() : null;
  // Opacity where it exists: hiding the window would drop it from the taskbar
  // and give the focus to another app, for the time of a screenshot.
  const fade = process.platform !== 'linux';
  const wasVisible = !!main && !main.isDestroyed() && main.isVisible() && !main.isMinimized();
  let timer = null;
  try {
    if (wasVisible) {
      if (fade) main.setOpacity(0);
      else main.hide();
      await sleep(HIDE_SETTLE_MS);
    }
    const frozen = await freezeDisplays(screen.getAllDisplays());
    if (!frozen.length) return { status: 'error', code: process.platform === 'darwin' ? 'permission' : 'failed' };
    timer = setTimeout(() => {
      if (active && ![...active.overlays.values()].some((o) => o.shown)) active.finish({ status: 'error', code: 'failed' });
    }, READY_TIMEOUT_MS);
    frozen.forEach(openOverlay);
    const result = await outcome;
    if (result.status !== 'selected') return result;
    const rect = cropRect(result.rect, result.viewport, result.image.getSize());
    if (!rect) return { status: 'cancelled' };
    return { status: 'ok', ...encode(result.image.crop(rect)) };
  } catch (err) {
    console.error('[Capture] Could not capture the screen:', err.message);
    return { status: 'error', code: 'failed' };
  } finally {
    clearTimeout(timer);
    const { overlays } = active;
    active = null;
    for (const { win } of overlays.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    if (wasVisible && !main.isDestroyed()) {
      if (fade) main.setOpacity(1);
      else main.show();
      main.focus();
    }
  }
}

const overlayOf = (event) => active?.overlays.get(event.sender.id) || null;

function registerCaptureHandlers() {
  ipcMain.handle('capture-region', async (_event, opts = {}) => {
    const result = await captureRegion(opts || {});
    // The picture is for a message: bring the composer in front of the user.
    if (result.status === 'ok') showMainWindow();
    return result;
  });

  // For a tab that takes no image: on the clipboard rather than nowhere.
  ipcMain.handle('capture-copy', async (_event, { base64 } = {}) => {
    const image = nativeImage.createFromBuffer(Buffer.from(String(base64 || ''), 'base64'));
    if (image.isEmpty()) return { success: false };
    clipboard.writeImage(image);
    return { success: true };
  });

  ipcMain.handle('capture-overlay:frame', (event) => {
    const overlay = overlayOf(event);
    if (!overlay) return null;
    // Only looked at, so a light copy: the cut is made on the original.
    const jpeg = overlay.image.toJPEG(90).toString('base64');
    return { image: `data:image/jpeg;base64,${jpeg}`, hint: active.hint, accent: active.accent };
  });
  ipcMain.on('capture-overlay:ready', (event) => {
    const overlay = overlayOf(event);
    if (!overlay || overlay.win.isDestroyed()) return;
    overlay.shown = true;
    overlay.win.show();
    // The keyboard (Escape, Enter) goes to the display the pointer is on
    const pointer = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (screen.getDisplayMatching(overlay.win.getBounds()).id === pointer.id) overlay.win.focus();
  });
  ipcMain.on('capture-overlay:done', (event, selection) => {
    const overlay = overlayOf(event);
    if (overlay) active.finish({ status: 'selected', image: overlay.image, rect: selection?.rect || null, viewport: selection?.viewport });
  });
  ipcMain.on('capture-overlay:cancel', (event) => {
    if (overlayOf(event)) active.finish({ status: 'cancelled' });
  });
}

module.exports = { captureRegion, registerCaptureHandlers };
