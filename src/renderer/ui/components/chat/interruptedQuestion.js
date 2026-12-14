/**
 * A question the app's own quit cut off.
 *
 * Quitting Claude Terminal closes every chat session, and the CLI answers an
 * AskUserQuestion still waiting at that moment with a refusal ("The user
 * doesn't want to proceed…") followed by "[Request interrupted by user for
 * tool use]". Replayed, the question had no answers, so it drew nothing: the
 * conversation seemed to end on whatever came before, and a pilot whose
 * question a child session waited on looked idle while the child sat on hold.
 *
 * The CLI marks both lines `interruptedByShutdown`, which a Stop pressed by the
 * user never carries. A question so marked, with nothing after it but those
 * lines, comes back as a card to answer. The tool call is over, so the answer
 * goes out as an ordinary message that names the question it answers, framed
 * so the transcript can draw it as the answered card it stands for.
 */

'use strict';

/** The id a restored card answers under: no permission in main holds it. */
const RESTORED_PREFIX = 'restored:';

const OPEN = '<question-answers>';
const CLOSE = '</question-answers>';
const LEAD = 'Your question was cut off when Claude Terminal closed. The user answered it since:';

/**
 * The cut-off question the transcript ends on, or null.
 *
 * Walks back from the end over what the shutdown itself wrote (the refusal,
 * the interrupt line) and what says nothing (notices, thinking). The first
 * thing past that must be the question: a word from the model or the user
 * after it means the conversation went on without its answer.
 *
 * @param {Array<Object>} messages history messages, oldest first
 * @returns {{ toolUseId: string, questions: Array<Object> }|null}
 */
function findShutdownQuestion(messages) {
  if (!Array.isArray(messages)) return null;
  const results = new Map();
  for (const m of messages) {
    if (m?.role === 'tool_result' && m.toolUseId) results.set(m.toolUseId, m);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'tool_result' || m.role === 'notice') continue;
    if (m.role === 'assistant' && m.type === 'thinking') continue;
    if (m.role === 'user' && m.interruptedByShutdown) continue;
    if (m.role !== 'assistant' || m.type !== 'tool_use' || m.toolName !== 'AskUserQuestion') return null;
    const result = results.get(m.toolUseId);
    if (!result?.interruptedByShutdown) return null;
    if (result.answers && Object.keys(result.answers).length) return null;
    const questions = Array.isArray(m.toolInput?.questions) ? m.toolInput.questions.filter(q => q && typeof q.question === 'string') : [];
    if (!questions.length) return null;
    return { toolUseId: m.toolUseId, questions };
  }
  return null;
}

/**
 * The message that carries the answers. In English, like the rest of what the
 * app says to a session, and whole: an idle conversation may go on from a
 * summary, so the question travels with its answer.
 *
 * @param {Record<string, string>} answers question → answer, as the card collects them
 * @returns {string}
 */
function answerText(answers) {
  // `<` and `>` escaped: JSON.stringify leaves them as they are, so an answer
  // holding `</question-answers>` would close the frame early. JSON.parse
  // reads the escapes back to the same characters.
  const json = JSON.stringify(answers || {}, null, 2).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `${LEAD}\n${OPEN}\n${json}\n${CLOSE}`;
}

/**
 * The answers a message sent by answerText() carries, or null for any other.
 *
 * Only a message answerText() would write, character for character (trailing
 * whitespace aside), reads as one. Anything else holding the frame, a prompt
 * quoting it or another session's message, is what its author wrote and is
 * drawn as that: read loosely, it became an answered card in the user's name
 * that hid the rest of the text.
 *
 * @param {string} text
 * @returns {Record<string, string>|null}
 */
function parseAnswerText(text) {
  if (typeof text !== 'string') return null;
  const whole = text.trimEnd();
  const head = `${LEAD}\n${OPEN}\n`;
  const tail = `\n${CLOSE}`;
  if (!whole.startsWith(head) || !whole.endsWith(tail) || whole.length < head.length + tail.length) return null;
  let answers;
  try {
    answers = JSON.parse(whole.slice(head.length, whole.length - tail.length));
  } catch (_) {
    return null;
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const entries = Object.entries(answers);
  if (!entries.length || entries.some(([, a]) => typeof a !== 'string')) return null;
  return answerText(answers) === whole ? answers : null;
}

/** Whether a card's request id is one of these. */
function isRestoredRequest(requestId) {
  return typeof requestId === 'string' && requestId.startsWith(RESTORED_PREFIX);
}

module.exports = { RESTORED_PREFIX, findShutdownQuestion, answerText, parseAnswerText, isRestoredRequest };
