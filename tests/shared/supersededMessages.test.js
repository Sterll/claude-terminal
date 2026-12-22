/**
 * Which messages a message takes back: `supersedes` on an assistant message
 * (SDK 0.3.355+), and `retracted_message_uuids` on the end-of-turn
 * `model_refusal_fallback` notice, read the same way by the live chat and the
 * history replay.
 */

const { supersededUuids } = require('../../src/shared/superseded-messages');

describe('supersededUuids', () => {
  test('an assistant message names what it replaces', () => {
    expect(supersededUuids({ type: 'assistant', uuid: 'b', supersedes: ['a1', 'a2'] })).toEqual(['a1', 'a2']);
  });

  test('a transcript line spelled the CLI way is read too', () => {
    expect(supersededUuids({ type: 'assistant', uuid: 'b', supersedesUuids: ['a1'] })).toEqual(['a1']);
    expect(supersededUuids({ message: { role: 'assistant' }, supersedes: ['a1'] })).toEqual(['a1']);
  });

  test('the refusal fallback notice names what it retracted', () => {
    const notice = { type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['a1', 'r1'] };
    expect(supersededUuids(notice)).toEqual(['a1', 'r1']);
    expect(supersededUuids({ type: 'system', subtype: 'model_refusal_fallback', retractedMessageUuids: ['a1'] })).toEqual(['a1']);
  });

  test('duplicates and anything that is not an uuid string are dropped', () => {
    const msg = { type: 'assistant', supersedes: ['a1', '', null, 7, 'a1'], supersedesUuids: ['a1', 'a2'] };
    expect(supersededUuids(msg)).toEqual(['a1', 'a2']);
  });

  test('nothing else takes anything back', () => {
    expect(supersededUuids(null)).toEqual([]);
    expect(supersededUuids({ type: 'assistant', uuid: 'b' })).toEqual([]);
    expect(supersededUuids({ type: 'assistant', supersedes: 'a1' })).toEqual([]);
    // Only the notice of a fallback, and only an assistant message's supersedes
    expect(supersededUuids({ type: 'user', supersedes: ['a1'] })).toEqual([]);
    expect(supersededUuids({ type: 'system', subtype: 'init', retracted_message_uuids: ['a1'] })).toEqual([]);
    expect(supersededUuids({ type: 'system', subtype: 'model_refusal_fallback', supersedes: ['a1'] })).toEqual([]);
  });

  test("a subagent's message never removes anything of the main transcript", () => {
    expect(supersededUuids({ type: 'assistant', parent_tool_use_id: 't1', supersedes: ['a1'] })).toEqual([]);
    expect(supersededUuids({ type: 'assistant', isSidechain: true, supersedes: ['a1'] })).toEqual([]);
  });
});
