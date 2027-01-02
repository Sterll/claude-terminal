/**
 * One spelling for a keyboard shortcut.
 *
 * A binding is stored as text the user can edit ("Ctrl+Shift+K") and matched
 * against a KeyboardEvent, so both sides are reduced to the same normal form:
 * lower case, modifiers first in a fixed order, and the arrow/space aliases
 * spelled the short way. Without the fixed modifier order "shift+ctrl+k" and
 * "ctrl+shift+k" are different strings for the same chord.
 */

function normalizeStoredKey(key) {
  if (!key) return '';
  return key
    .toLowerCase()
    .replace(/\s+/g, '')
    .split('+')
    .sort((a, b) => {
      const order = ['ctrl', 'alt', 'shift', 'meta'];
      const ai = order.indexOf(a);
      const bi = order.indexOf(b);
      if (ai !== -1 && bi !== -1) return ai - bi;
      if (ai !== -1) return -1;
      if (bi !== -1) return 1;
      return 0;
    })
    .join('+');
}

function eventToNormalizedKey(e) {
  const parts = [];
  if (e.ctrlKey) parts.push('ctrl');
  if (e.altKey) parts.push('alt');
  if (e.shiftKey) parts.push('shift');
  if (e.metaKey) parts.push('meta');
  let key = e.key.toLowerCase();
  if (key === ' ') key = 'space';
  if (key === 'arrowup') key = 'up';
  if (key === 'arrowdown') key = 'down';
  if (key === 'arrowleft') key = 'left';
  if (key === 'arrowright') key = 'right';
  if (!['ctrl', 'alt', 'shift', 'meta', 'control'].includes(key)) {
    parts.push(key);
  }
  return parts.join('+');
}

/**
 * The split-view shortcuts and their defaults. ShortcutsManager offers them for
 * rebinding like the other app shortcuts; the terminal key handler reads them
 * here so it can step aside for whatever the user bound them to. xterm answers
 * Ctrl+letter, Ctrl+Alt+letter and Alt+letter with control characters, so a
 * binding it did not let through would land in the shell as ^D or ESC ^S.
 */
const SPLIT_SHORTCUTS = {
  splitRight: 'Ctrl+Shift+D',
  splitDown: 'Ctrl+Shift+S',
};

/**
 * The "your turn" button's shortcut (terminal/yourTurn.js): the next session
 * waiting on the user. Not Ctrl+J: the Claude CLI takes it as a line feed in
 * its prompt, the way a newline is typed in a terminal.
 */
const NEXT_WAITING_SHORTCUT = 'Ctrl+Shift+J';

/**
 * The search across every conversation (ui/components/ConversationSearch.js).
 * With Shift, since Ctrl+F is the find bar of the conversation on screen.
 */
const CONVERSATION_SEARCH_SHORTCUT = 'Ctrl+Shift+F';

/** Every rebindable app shortcut a terminal has to step aside for, and its default. */
const PASSTHROUGH_SHORTCUTS = {
  ...SPLIT_SHORTCUTS,
  nextWaiting: NEXT_WAITING_SHORTCUT,
  searchConversations: CONVERSATION_SEARCH_SHORTCUT,
};

/**
 * Whether a key event is one of the app shortcuts a terminal lets through
 * (the split ones, the next waiting session, the search across
 * conversations), as currently bound.
 * @param {KeyboardEvent} e
 * @param {Object} [customShortcuts] - the `shortcuts` setting
 */
function isAppShortcut(e, customShortcuts) {
  if (!e || !e.key) return false;
  const custom = customShortcuts || {};
  const pressed = eventToNormalizedKey(e);
  return Object.keys(PASSTHROUGH_SHORTCUTS).some((id) => {
    const bound = normalizeStoredKey(custom[id] || PASSTHROUGH_SHORTCUTS[id]);
    return bound !== '' && bound === pressed;
  });
}

module.exports = { normalizeStoredKey, eventToNormalizedKey, SPLIT_SHORTCUTS, NEXT_WAITING_SHORTCUT, CONVERSATION_SEARCH_SHORTCUT, isAppShortcut };
