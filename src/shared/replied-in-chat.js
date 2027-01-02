'use strict';

/**
 * A card answered in the chat: Claude asks something on a card, and the user
 * writes in the composer instead of using it.
 *
 * Their message used to wait behind the card, which only the card or a stop
 * could settle: over a month, 48 turns were stopped just to get past one. Now
 * the card closes and the message goes with its answer, which the CLI folds
 * into the same turn.
 *
 * A question has the CLI's own way of saying so, `unanswered:
 * 'replied_in_chat'` on each question left open: the model is told to go by
 * the user's message, and what was already chosen on the card still counts. An
 * action's or a plan's card has none, so it is refused with a sentence that
 * says the same.
 *
 * Shared by main (the history reader, the answer) and the renderer (the card).
 */

const UNANSWERED = 'replied_in_chat';

const REPLIED_IN_CHAT = 'The user replied in the chat instead of using this card. Their message follows this result: go by it. If you do not see it yet, end your turn now; it will start your next turn.';
const REPLIED = /^\s*(?:Error:\s*)?The user replied in the chat instead of using this card\./;

/** Whether a tool_result is that refusal. */
const isRepliedInChat = (text) => typeof text === 'string' && REPLIED.test(text);

/**
 * The answer to an AskUserQuestion call the user replied to in the chat.
 * @param {Array<{ question: string }>} questions
 * @param {Record<string, string>} answers what was chosen on the card before
 * @returns {{ questions: object[], answers: object, annotations?: object }}
 */
function repliedInput(questions, answers) {
  const open = questions.filter(q => !Object.hasOwn(answers, q.question));
  return {
    questions,
    answers,
    ...(open.length ? { annotations: Object.fromEntries(open.map(q => [q.question, { unanswered: UNANSWERED }])) } : {}),
  };
}

/**
 * The questions answered in the chat, from an AskUserQuestion answer or from
 * the result the transcript keeps of it.
 * @param {{ annotations?: object }|null|undefined} output
 * @returns {string[]}
 */
function repliedInChat(output) {
  const annotations = output?.annotations;
  if (!annotations || typeof annotations !== 'object') return [];
  return Object.keys(annotations).filter(question => annotations[question]?.unanswered === UNANSWERED);
}

module.exports = { REPLIED_IN_CHAT, isRepliedInChat, repliedInput, repliedInChat };
