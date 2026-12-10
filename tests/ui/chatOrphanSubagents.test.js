/**
 * Frames from a subagent the chat view has no card for (chat/orphanSubagents.js):
 * which of them open a card, and what the card is called.
 */
const { isCardFrame, opensCard, describeOrphan } = require('../../src/renderer/ui/components/chat/orphanSubagents');

describe('orphan subagent frames', () => {
  it('claims the frame kinds a subagent card draws, and leaves the rest', () => {
    for (const type of ['stream_event', 'assistant', 'user', 'result']) expect(isCardFrame({ type })).toBe(true);
    for (const type of ['system', 'tool_progress']) expect(isCardFrame({ type })).toBe(false);
    expect(isCardFrame(null)).toBe(false);
  });

  it('opens a card only for a frame that shows something', () => {
    expect(opensCard({ type: 'assistant', message: { content: [] } })).toBe(true);
    expect(opensCard({ type: 'stream_event', event: { type: 'content_block_start' } })).toBe(true);
    expect(opensCard({ type: 'stream_event', event: { type: 'ping' } })).toBe(false);
    expect(opensCard({ type: 'stream_event' })).toBe(false);
    expect(opensCard({ type: 'user' })).toBe(false);
    expect(opensCard({ type: 'result' })).toBe(false);
    expect(opensCard(undefined)).toBe(false);
  });

  it('reads the agent and its task off the records, the first list first', () => {
    const persisted = [{ toolUseId: 'toolu_a', agentType: 'general-purpose', description: 'Implement ENG-101' }];
    const live = [{ toolUseId: 'toolu_a', description: 'live wording' }, { toolUseId: 'toolu_b', description: 'other' }];

    expect(describeOrphan('toolu_a', [persisted, live])).toEqual({ agentType: 'general-purpose', description: 'Implement ENG-101' });
    expect(describeOrphan('toolu_b', [persisted, live])).toEqual({ agentType: null, description: 'other' });
  });

  it('knows nothing of an agent no record mentions, and survives bad input', () => {
    expect(describeOrphan('toolu_x', [[{ toolUseId: 'toolu_a', description: 'd' }]])).toEqual({ agentType: null, description: '' });
    expect(describeOrphan('toolu_x', [null, [null, undefined]])).toEqual({ agentType: null, description: '' });
    expect(describeOrphan('toolu_x', undefined)).toEqual({ agentType: null, description: '' });
  });
});
