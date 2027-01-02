// The conversation as the phone draws it: from the history, then as it goes.
const { load } = require('./harness');

const { createTranscript } = load('js/transcript.js');
let talk;
beforeEach(() => { talk = createTranscript(); });
const shown = () => talk.blocks.map(block => (block.kind === 'tools' ? block.items.map(item => `${item.name}:${item.state}`) : block.kind === 'notice' ? `(${block.text || block.plain})` : `${block.kind}:${block.text}`));
const stream = event => talk.apply('chat-message', { message: { type: 'stream_event', event } });
const say = (text, id = 'm1') => { stream({ type: 'message_start', message: { id } }); stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }); stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }); };
const result = (more = {}) => talk.apply('chat-message', { message: { type: 'result', subtype: 'success', ...more } });

test('the history: prompts, answers, and what was done in between as one block', () => {
  talk.load({ messages: [
    { role: 'user', text: 'the whole file and: fix it', typedText: 'fix it', images: [{}, {}], documents: 1, uuid: 'u1' },
    { role: 'assistant', type: 'thinking', text: 'hm' },
    { role: 'assistant', type: 'tool_use', toolUseId: 'a', toolName: 'Read', toolInput: { file_path: 'x' } },
    { role: 'assistant', type: 'tool_use', toolUseId: 'b', toolName: 'Bash', toolInput: { command: 'ls' } },
    { role: 'tool_result', toolUseId: 'a', output: 'ok' }, { role: 'tool_result', toolUseId: 'b', output: 'no', isError: true },
    { role: 'assistant', type: 'text', text: 'Done.' },
  ] }, false);
  expect(shown()).toEqual(['user:fix it', ['Thought:done', 'Read:done', 'Bash:failed'], 'text:Done.']);
  expect(talk.blocks[0]).toMatchObject({ images: [{ index: 0 }, { index: 1 }], pdfs: 1 });
});

test('a conversation that went on from a summary says so, and keeps what was typed', () => {
  const seed = text => `${text}\n\n<context-handoff previous-session="s1" tokens="9" reason="idle">\nnote\n\n## Goal\n</context-handoff>`;
  talk.load({ messages: [
    { role: 'user', text: 'before', uuid: 'u1' }, { role: 'user', text: '<context-handoff-request tokens="9" />\nWrite it', uuid: 'u2' },
    { role: 'user', text: seed('go on'), uuid: 'u3' }, { role: 'user', text: '/compact Automatic compaction: this conversation sat idle, and', uuid: 'u4' }, { role: 'notice', icon: 'compact' },
  ] }, false);
  expect(shown()).toEqual(['user:before', '(chat.summing)', '(chat.resumed)', 'user:go on', '(chat.compacted)']);
  talk.sending({ text: 'later', uuid: 'u5' }); talk.apply('chat-user-message', { text: seed('later'), uuid: 'u5' });
  expect(shown().slice(-2)).toEqual(['(chat.resumed)', 'user:later']);
});

test('images a tool returned: here when they came with it, else asked for by their place', () => {
  const use = id => ({ role: 'assistant', type: 'tool_use', toolUseId: id, toolName: 'Read', toolInput: {} });
  talk.load({ messages: [use('a'), { role: 'tool_result', toolUseId: 'a', output: '', imageCount: 1 }, use('b')] }, true);
  const image = source => talk.apply('chat-message', { message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'x' }, { type: 'image', ...source }] }] } } });
  image({}); expect(talk.blocks[0].items.map(item => item.images)).toEqual([[{ index: 0 }], [{ index: 0 }]]);
  image({ source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }); expect(talk.blocks[0].items[1].images).toEqual([{ base64: 'AAAA', mediaType: 'image/png' }]);
});

test('a call without a result was cut short, unless the turn still runs', () => {
  const messages = [{ role: 'assistant', type: 'tool_use', toolUseId: 'a', toolName: 'Bash', toolInput: {} }];
  talk.load({ messages }, false); expect(shown()).toEqual([['Bash:stopped']]);
  talk.load({ messages }, true); expect(shown()).toEqual([['Bash:running']]);
  expect(talk.doing).toMatchObject({ key: 'chat.working', item: { name: 'Bash' } });
});

test('a streamed answer and the whole message that repeats it are one block', () => {
  talk.apply('chat-user-message', { text: 'hi', uuid: 'u1' });
  say('Hel'); expect(talk.blocks.at(-1)).toMatchObject({ text: 'Hel', live: true });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } });
  talk.apply('chat-message', { message: { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }] } } });
  result();
  expect(shown()).toEqual(['user:hi', 'text:Hello']);
  expect(talk.blocks.at(-1).live).toBe(false); expect(talk.running).toBe(false);
});

test('a tool is there while its input is written, then with its result', () => {
  stream({ type: 'message_start', message: { id: 'm1' } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'Bash', input: {} } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } });
  stream({ type: 'content_block_stop', index: 0 });
  expect(talk.blocks[0].items[0]).toMatchObject({ state: 'running', input: { command: 'ls' } });
  talk.apply('chat-message', { message: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'x'.repeat(5000) }] }] } } });
  expect(talk.blocks[0].items[0]).toMatchObject({ state: 'done', cut: true, length: 5000 });
  talk.whole('t', 'all of it');
  expect(talk.blocks[0].items[0]).toMatchObject({ output: 'all of it', cut: false });
});

test('a message sent during a turn waits below it, and is drawn once', () => {
  talk.apply('chat-user-message', { text: 'one', uuid: 'u1' });
  say('Working');
  talk.sending({ text: 'two', uuid: 'u2' }); talk.status('u2', 'queued');
  stream({ type: 'message_start', message: { id: 'm2' } }); stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'More' } }); stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } });
  expect(shown()).toEqual(['user:one', 'text:Working', 'text:More.', 'user:two']);
  talk.apply('chat-user-message', { text: 'two', uuid: 'u2' });
  // Told late: it is the end of the turn before.
  talk.apply('chat-idle'); expect(talk.running).toBe(true);
  say('Second', 'm3');
  expect(shown()).toEqual(['user:one', 'text:Working', 'text:More.', 'user:two', 'text:Second']);
});

test('a message that did not leave stops looking like work', () => {
  talk.sending({ text: 'x', uuid: 'u1' }); expect(talk.running).toBe(true);
  talk.status('u1', 'failed'); expect(talk.running).toBe(false);
  expect(talk.blocks[0].status).toBe('failed');
});

test('stopped by the user is one line, not an error nor a prompt', () => {
  say('Half');
  result({ subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic] x'] });
  talk.apply('chat-message', { message: { type: 'result', subtype: 'error', is_error: true, errors: ['[ede_diagnostic] x'] } });
  expect(shown()).toEqual(['text:Half', '(chat.interrupted)']);
  talk.load({ messages: [{ role: 'user', text: '[Request interrupted by user for tool use]' }] }, false);
  expect(shown()).toEqual(['(chat.interrupted)']);
});

test('an error is said once', () => {
  say('Out of credit'); result({ is_error: true, result: 'Out of credit' });
  expect(shown()).toEqual(['text:Out of credit']);
  result({ is_error: true, result: 'Something else' });
  expect(shown().at(-1)).toBe('error:Something else');
});

test('requests come and go, and a dead session leaves none', () => {
  talk.apply('chat-permission-request', { requestId: 'r1', toolName: 'Bash' }); talk.apply('chat-permission-request', { requestId: 'r2', toolName: 'Edit' });
  expect(talk.asks.map(ask => ask.requestId)).toEqual(['r1', 'r2']);
  talk.apply('chat-permission-resolved', { requestId: 'r1' }); expect(talk.asks).toHaveLength(1);
  talk.apply('chat-done'); expect(talk.asks).toEqual([]);
});

test('what replaces an answer takes the old one away', () => {
  talk.apply('chat-message', { message: { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text: 'Refused' }, { type: 'tool_use', id: 't', name: 'Bash', input: {} }] } } });
  talk.apply('chat-message', { message: { type: 'assistant', uuid: 'a2', supersedes: ['a1'], message: { id: 'm2', content: [{ type: 'text', text: 'Better' }] } } });
  expect(shown()).toEqual(['text:Better']);
});

test('a message of another conversation names it, and its frame is not shown', () => {
  talk.load({ messages: [{ role: 'user', text: '<session-message from="Backend">\nready\n</session-message>' }] }, false);
  expect(talk.blocks[0]).toMatchObject({ text: 'ready', from: 'Backend' });
});

test('a subagent, an unknown event and a broken one change nothing', () => {
  talk.apply('chat-message', { message: { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'inner' }] } } });
  talk.apply('constructor', {}); talk.apply('chat-message', {});
  expect(talk.blocks).toEqual([]);
});

test('a message sent during a turn waits under it until Claude reads it, or goes when taken back', () => {
  const step = (uuid, state) => talk.apply('chat-message', { message: { type: 'command_lifecycle', command_uuid: uuid, state } });
  const status = uuid => talk.blocks.find(block => block.uuid === uuid)?.status;
  talk.apply('chat-user-message', { text: 'go', uuid: 'u1' }); step('u1', 'queued'); step('u1', 'started'); expect(status('u1')).toBe(null);
  say('Working');
  talk.apply('chat-user-message', { text: 'and this', uuid: 'u2' }); step('u2', 'queued');
  talk.apply('chat-user-message', { text: 'or that', uuid: 'u3' }); step('u3', 'queued');
  expect(status('u2')).toBe('queued');
  say('More', 'm2'); expect(shown()).toEqual(['user:go', 'text:Working', 'text:More', 'user:and this', 'user:or that']);
  step('u3', 'cancelled'); step('u2', 'started'); step('u1', 'cancelled');
  expect(shown()).toEqual(['user:go', 'text:Working', 'text:More', 'user:and this']); expect(status('u2')).toBe(null);
});
