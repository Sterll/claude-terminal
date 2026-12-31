/**
 * A call's card says what it runs and opens on a click, whatever an earlier
 * message left at the same place: block indices start again with each message.
 */

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `card-in-${++uuidSeq}` },
  configurable: true,
});
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
if (!global.CSS) global.CSS = {};
if (!global.CSS.escape) global.CSS.escape = String;

const flush = () => new Promise(r => setTimeout(r, 0));
const listeners = {};
let wrapper, view;

beforeEach(async () => {
  jest.resetModules();
  window.electron_api = new Proxy({}, { get: (_t, ns) => new Proxy({}, {
    get: (_u, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        if (ns === 'chat') listeners[method] = args[0];
        return () => {};
      }
      return Promise.resolve({ success: true, messages: [] });
    },
  }) });
  document.body.innerHTML = '';
  wrapper = document.createElement('div');
  document.body.appendChild(wrapper);
  view = require('../../src/renderer/ui/components/ChatView')
    .createChatView(wrapper, { id: 'p1', name: 'Test', path: 'C:\\proj' }, {});
  await flush();
  view.sendMessage('go');
  await flush();
  await flush();
});

afterEach(() => {
  try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  view = null;
});

const card = (id) => wrapper.querySelector(`.chat-tool-card[data-tool-use-id="${id}"]`);
const detail = (id) => card(id).querySelector('.chat-tool-detail').textContent;
const emit = (message) => listeners.onMessage({ sessionId: view.getSessionId(), message });
const stream = (event) => emit({ type: 'stream_event', event });

function message(calls) {
  stream({ type: 'message_start', message: {} });
  calls.forEach(([id, name, input], index) => {
    stream({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } });
    stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: input ? JSON.stringify(input) : '' } });
    stream({ type: 'content_block_stop', index });
  });
  stream({ type: 'message_stop' });
}

const answer = (id, content) => emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });

test('a tool at the place of an earlier subagent keeps its card, and the agent its name', async () => {
  message([
    ['ag1', 'Agent', { description: 'Look around', subagent_type: 'Explore' }],
    ['ag2', 'Agent', { description: 'Read the docs', subagent_type: 'Plan' }],
  ]);
  answer('ag1', 'ok');
  answer('ag2', 'ok');
  message([['b1', 'Bash', { command: 'npm test', description: 'Run the tests' }], ['r1', 'Read', { file_path: 'C:\\proj\\a.txt' }]]);
  answer('b1', '12 passed');

  expect(detail('b1')).toBe('npm test');
  expect(detail('r1')).toBe('C:\\proj\\a.txt');
  expect([...wrapper.querySelectorAll('.chat-subagent-desc')].map(el => el.textContent)).toEqual(['Look around', 'Read the docs']);
  card('b1').click();
  await flush();
  expect(card('b1').querySelector('.chat-tool-content').textContent).toContain('12 passed');
});

test('a second agent at the same place does not take the first one\'s frames', () => {
  message([['ag1', 'Agent', { description: 'First' }]]);
  message([['ag2', 'Agent', { description: 'Second' }]]);
  emit({ type: 'assistant', parent_tool_use_id: 'ag1', message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'ls' } }] } });
  expect(wrapper.querySelectorAll('.chat-subagent-card')).toHaveLength(2);
});

test('a task tool without input does not swallow the next call at its place', () => {
  message([['tl', 'TaskList', null]]);
  message([['b1', 'Bash', { command: 'git status' }]]);
  expect(detail('b1')).toBe('git status');
});

test('a call whose input the stream did not carry gets it from the full message', async () => {
  message([['m1', 'mcp__rbx__studio_list', null], ['m2', 'mcp__rbx__see', null]]);
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'm1', name: 'mcp__rbx__studio_list', input: {} },
    { type: 'tool_use', id: 'm2', name: 'mcp__rbx__see', input: { studio_id: '8e08732e-220f-4f07-a6b6-d220c7b631f9', capture_id: 'w1' } },
  ] } });
  answer('m1', 'one studio');
  expect(detail('m2')).toBe('w1');
  card('m1').click();
  await flush();
  expect(card('m1').querySelector('.chat-tool-content').textContent).toContain('one studio');
});

test('a task\'s row opens the call it runs for, folded in a group or not', async () => {
  message([['b1', 'Bash', { command: 'sleep 5' }], ['b2', 'Bash', { command: 'sleep 6' }]]);
  listeners.onTaskUpdate({ sessionId: view.getSessionId(), phase: 'started', taskId: 't2', toolUseId: 'b2', description: 'sleep 6' });
  answer('b2', 'slept');
  wrapper.querySelector('.chat-task-card .chat-task-label').click();
  await flush();
  expect(wrapper.querySelector('.chat-tool-group').classList.contains('open')).toBe(true);
  expect(card('b2').querySelector('.chat-tool-content').textContent).toContain('slept');
  wrapper.querySelector('.chat-task-card .chat-task-label').click();
  expect(card('b2').classList.contains('expanded')).toBe(false);
});
