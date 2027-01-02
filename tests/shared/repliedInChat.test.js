const { REPLIED_IN_CHAT, isRepliedInChat, repliedInput, repliedInChat } = require('../../src/shared/replied-in-chat');
const { toolOutcome } = require('../../src/shared/tool-outcome');

const questions = [{ question: 'A?' }, { question: 'B?' }];

test('only the questions left open are marked, and read back from the result', () => {
  const input = repliedInput(questions, { 'A?': 'yes' });
  expect(input).toEqual({ questions, answers: { 'A?': 'yes' }, annotations: { 'B?': { unanswered: 'replied_in_chat' } } });
  expect(repliedInChat(input)).toEqual(['B?']);
});

test('a card answered in full is an ordinary answer', () => {
  const input = repliedInput(questions, { 'A?': 'yes', 'B?': 'no' });
  expect(input).toEqual({ questions, answers: { 'A?': 'yes', 'B?': 'no' } });
  expect(repliedInChat(input)).toEqual([]);
});

test('notes and skipped questions are not replies', () => {
  for (const output of [null, {}, { annotations: null }, { annotations: { 'A?': { notes: 'x' }, 'B?': { unanswered: 'skipped' }, 'C?': null } }]) expect(repliedInChat(output)).toEqual([]);
});

test('the refusal of the other cards is recognised, and is no failure', () => {
  expect(isRepliedInChat(REPLIED_IN_CHAT)).toBe(true);
  expect(isRepliedInChat(`Error: ${REPLIED_IN_CHAT}`)).toBe(true);
  expect(isRepliedInChat('The user cannot do it. Do not wait for it')).toBe(false);
  expect(toolOutcome(true, REPLIED_IN_CHAT)).toBe('done');
});
