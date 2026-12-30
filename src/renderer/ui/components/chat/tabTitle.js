/**
 * What a chat tab's automatic title is made from.
 *
 * A title used to come from the last message alone, so "ok go ahead" renamed
 * the tab after itself, and a message made only of an image asked for the title
 * of an empty string (tabs ended up called "Empty title"). It now comes from
 * the last few things the user asked, with the title the tab already carries,
 * and moves when the subject does.
 */

/** How many of the user's messages the title is drawn from, the new one included. */
const TITLE_MESSAGES = 5;

/** Commands that start a new conversation in the same tab. */
const NEW_CONVERSATION_RE = /^\/(?:clear|reset|new)(?:\s|$)/;

/**
 * The user's last messages, oldest first and ending on `asked`.
 *
 * @param {Array<{ role: string, content: string }>|undefined} log the tab's message log
 * @param {string} asked the message being sent, as plain text
 * @param {(text: string) => string} toPlainText what was asked, out of the frame it came in ('' to skip it)
 * @returns {{ messages: string[], restarted: boolean }} `restarted`: `asked` is
 *   the first message since a /clear, so the tab's title is about something else
 */
function titleMessages(log, asked, toPlainText = (text) => text) {
  const typed = (log || []).filter((m) => m.role === 'user').map((m) => m.content);
  const cleared = typed.findLastIndex((text) => NEW_CONVERSATION_RE.test(text));
  const previous = typed.slice(cleared + 1)
    .filter((text) => !text.startsWith('/'))
    .map((text) => toPlainText(text).trim())
    .filter(Boolean);
  // The message being sent is usually logged already, twice when a context
  // handoff held it and sent it again as the new session's first prompt
  while (previous[previous.length - 1] === asked) previous.pop();
  return {
    messages: [...previous.slice(1 - TITLE_MESSAGES), asked],
    restarted: cleared >= 0 && previous.length === 0,
  };
}

/** The first words of a message: a title to show until the generated one is in. */
function provisionalTitle(text) {
  const words = text.split(/\s+/).slice(0, 5).join(' ');
  return words.length > 30 ? words.slice(0, 28) + '...' : words;
}

module.exports = { TITLE_MESSAGES, titleMessages, provisionalTitle };
