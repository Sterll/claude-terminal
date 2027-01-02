/**
 * A region of the screen into the message being written.
 *
 * Main freezes the screens and lets the user draw the region
 * (main/windows/CaptureWindow.js); this decides where the picture goes: the
 * composer of the tab that asked, or of the active one for the global shortcut.
 * A tab that takes no image (a terminal, no tab at all) leaves it on the
 * clipboard, where `claude` in a terminal can paste it from, and says so.
 *
 * Attached, never sent: a picture needs the sentence that goes with it.
 */

'use strict';

const { t } = require('../i18n');

const terminals = () => require('../state/terminals.state');
const toast = (opts) => require('../ui/components/Toast').showToast(opts);

/** The chat view that can take an image, for a tab id. */
function composerOf(id) {
  const td = id != null ? terminals().getTerminal(id) : null;
  return td?.mode === 'chat' && typeof td.chatView?.attachImage === 'function' ? td.chatView : null;
}

/**
 * @param {Object} [opts]
 * @param {string|number|null} [opts.targetId] - the tab to attach to; the active one by default
 * @param {boolean} [opts.hideApp] - take the app's window out of the way first
 * @returns {Promise<'attached'|'copied'|'cancelled'|'failed'>}
 */
async function captureToChat({ targetId = null, hideApp = false } = {}) {
  const api = window.electron_api.capture;
  const id = targetId ?? terminals().getActiveTerminal();
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  let result;
  try {
    result = await api.region({ hideMain: hideApp, hint: t('capture.hint'), accent });
  } catch (e) {
    console.error('[Capture] failed:', e);
    result = { status: 'error', code: 'failed' };
  }
  if (result?.status === 'cancelled' || result?.status === 'busy') return 'cancelled';
  if (result?.status !== 'ok') {
    const key = { unsupported: 'capture.unsupported', permission: 'capture.permission' }[result?.code] || 'capture.failed';
    toast({ type: 'warning', message: t(key) });
    return 'failed';
  }
  const view = composerOf(id);
  if (view?.attachImage({ base64: result.base64, mediaType: result.mediaType, name: t('capture.name') })) return 'attached';
  const copied = await api.copy({ base64: result.base64 }).catch(() => null);
  if (!copied?.success) {
    toast({ type: 'warning', message: t('capture.failed') });
    return 'failed';
  }
  toast({ type: 'info', message: t('capture.copied') });
  return 'copied';
}

module.exports = { captureToChat };
