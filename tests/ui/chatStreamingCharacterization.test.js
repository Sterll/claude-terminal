/**
 * Characterization — interrupting a turn, and the compaction indicator.
 *
 * Two lifecycles that are only ever exercised by hand today, and both of which
 * a split of ChatView.js would have to carry across intact:
 *
 *  - Stop mid-turn. The click sets a local `isAborting` flag and asks main to
 *    interrupt; the marker is stamped when the *reply* comes back, not when the
 *    button is pressed. Anything that reorders those two ends up with either no
 *    marker or a marker on a turn that finished normally.
 *
 *  - Compaction. `status/compacting` puts an indicator up, `compact_boundary`
 *    takes it down and leaves a system notice in its place. The indicator is a
 *    perpetual-animation element, so one left behind is a spinner that never
 *    stops — the exact class of bug IdleAnimationPauser exists to bound.
 *
 * No fake timers and no wall-clock assertions: every transition below is driven
 * by a message, which is how the component actually receives them.
 */

/** api mock: `on*` captures its callback, everything else records and succeeds. */
function makeApiMock(listeners, calls) {
  const ns = (namespace) => new Proxy({}, {
    get: (_t, method) => (...args) => {
      if (typeof method === 'string' && method.startsWith('on')) {
        listeners[method] = args[0];
        return () => {};
      }
      calls.push({ namespace, method, args });
      return Promise.resolve({ success: true, messages: [] });
    }
  });
  return new Proxy({}, { get: (_t, namespace) => ns(namespace) });
}

let uuidSeq = 0;
Object.defineProperty(global, 'crypto', {
  value: { ...(global.crypto || {}), randomUUID: () => `stream-uuid-${++uuidSeq}` },
  configurable: true,
});

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('chat streaming lifecycle (characterization)', () => {
  let listeners, calls, wrapper, view, sessionId;

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)); };
  const emit = (message) => listeners.onMessage({ sessionId, message });
  const streamEvent = (event) => emit({ type: 'stream_event', event });

  const compacting = () => wrapper.querySelector('.chat-compacting-indicator');
  const marker = () => wrapper.querySelector('.chat-interrupted-marker');

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    window.electron_api = makeApiMock(listeners, calls);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' });
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
    expect(sessionId).toBeTruthy();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* teardown is best effort */ }
  });

  // ── Interrupt ──

  describe('interrupting a turn', () => {
    it('asks main to interrupt the session the tab is on', () => {
      wrapper.querySelector('.chat-stop-btn').click();

      const interrupts = calls.filter(c => c.namespace === 'chat' && c.method === 'interrupt');
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0].args[0]).toEqual({ sessionId });
    });

    it('stamps the marker only once the turn actually reports back', () => {
      wrapper.querySelector('.chat-stop-btn').click();
      // The request is in flight; the transcript says nothing yet.
      expect(marker()).toBeNull();

      listeners.onDone({ sessionId, interrupted: true });

      expect(marker()).toBeTruthy();
    });

    it('treats a locally-aborted turn as interrupted even when done says otherwise', () => {
      // `interrupted || isAborting` — main does not always echo the flag back,
      // so the local intent is what carries the marker.
      wrapper.querySelector('.chat-stop-btn').click();
      listeners.onDone({ sessionId, interrupted: false });

      expect(marker()).toBeTruthy();
    });

    it('leaves no marker on a turn that ended by itself', () => {
      listeners.onDone({ sessionId, interrupted: false });

      expect(marker()).toBeNull();
    });

    it('closes the running tool cards when the turn is cut short', () => {
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_0', name: 'Bash' } });
      streamEvent({ type: 'content_block_stop', index: 0 });
      const status = wrapper.querySelector('.chat-tool-card .chat-tool-status');
      expect(status.classList.contains('running')).toBe(true);

      wrapper.querySelector('.chat-stop-btn').click();
      listeners.onDone({ sessionId, interrupted: true });

      // Not left spinning: an unresolved card is indistinguishable from a hung one.
      expect(status.classList.contains('running')).toBe(false);
      expect(status.classList.contains('complete')).toBe(true);
    });

    it('clears the abort flag, so the next turn is not marked too', () => {
      wrapper.querySelector('.chat-stop-btn').click();
      listeners.onDone({ sessionId, interrupted: true });
      expect(wrapper.querySelectorAll('.chat-interrupted-marker')).toHaveLength(1);

      listeners.onDone({ sessionId, interrupted: false });

      expect(wrapper.querySelectorAll('.chat-interrupted-marker')).toHaveLength(1);
    });

    it('does nothing for a done addressed to another session', () => {
      wrapper.querySelector('.chat-stop-btn').click();
      listeners.onDone({ sessionId: 'someone-else', interrupted: true });

      expect(marker()).toBeNull();
    });
  });

  // ── Compaction ──

  describe('the compaction indicator', () => {
    const startCompacting = () => emit({ type: 'system', subtype: 'status', status: 'compacting' });
    const boundary = (meta) => emit({ type: 'system', subtype: 'compact_boundary', compact_metadata: meta });

    it('goes up when the CLI says it is compacting', () => {
      startCompacting();

      expect(compacting()).toBeTruthy();
      expect(compacting().querySelector('.chat-compacting-label')).toBeTruthy();
    });

    it('never stacks two indicators', () => {
      startCompacting();
      startCompacting();

      expect(wrapper.querySelectorAll('.chat-compacting-indicator')).toHaveLength(1);
    });

    it('comes down at the boundary and leaves a notice behind', () => {
      startCompacting();
      boundary({ pre_tokens: 120000 });

      expect(compacting()).toBeNull();
      const notice = wrapper.querySelector('.chat-system-notice');
      expect(notice).toBeTruthy();
      // The pre-compaction figure is what makes the notice worth reading.
      expect(notice.textContent.replace(/[^0-9]/g, '')).toContain('120000');
    });

    it('still comes down when the boundary reports no figures', () => {
      // Older CLIs send a bare boundary; the indicator must not survive it.
      startCompacting();
      boundary(undefined);

      expect(compacting()).toBeNull();
      expect(wrapper.querySelector('.chat-system-notice')).toBeTruthy();
    });

    it('handles a boundary that arrives without a preceding compacting status', () => {
      boundary({ pre_tokens: 1000 });

      expect(compacting()).toBeNull();
      expect(wrapper.querySelector('.chat-system-notice')).toBeTruthy();
    });

    it('ignores compaction traffic for another session', () => {
      listeners.onMessage({ sessionId: 'someone-else', message: { type: 'system', subtype: 'status', status: 'compacting' } });

      expect(compacting()).toBeNull();
    });
  });

  // ── Liveness pings ──

  describe('liveness pings', () => {
    // CLI 2.1.285+: during a non-streaming fallback request, with partial
    // messages on, the CLI sends a `ping` stream event every 30 s. It says the
    // turn is alive and nothing else, so it must leave the transcript alone.
    const ping = (extra = {}) => emit({ type: 'stream_event', event: { type: 'ping' }, ...extra });
    const text = (s, index = 0) => streamEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: s } });

    it('adds nothing to the transcript and does not end the turn', () => {
      const before = wrapper.querySelector('.chat-messages').innerHTML;
      ping();
      ping();

      expect(wrapper.querySelector('.chat-messages').innerHTML).toBe(before);
      expect(wrapper.querySelector('.chat-stop-btn')).toBeTruthy();
    });

    it('does not split or cut a reply it lands in the middle of', () => {
      streamEvent({ type: 'message_start', message: {} });
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      text('Hel');
      ping();
      text('lo');
      streamEvent({ type: 'content_block_stop', index: 0 });

      const replies = [...wrapper.querySelectorAll('.chat-msg-assistant')].map(el => el.textContent.trim()).filter(Boolean);
      expect(replies).toEqual(['Hello']);
    });

    it("leaves a subagent's card alone too", () => {
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_agent', name: 'Agent' } });
      const card = wrapper.querySelector('.chat-subagent-card');
      const before = card.innerHTML;

      ping({ parent_tool_use_id: 'toolu_agent' });

      expect(card.innerHTML).toBe(before);
    });
  });

  // ── Fork subagents ──

  describe('fork subagents', () => {
    // Since CLI 2.1.302 forks are on by default in SDK sessions: an Agent call
    // with `subagent_type: "fork"` and no specialised agent behind it.
    const agentCall = (id, input, index = 0) => {
      streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'Agent' } });
      streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
      streamEvent({ type: 'content_block_stop', index });
      return [...wrapper.querySelectorAll('.chat-subagent-card')].pop();
    };

    it('is called a fork of the conversation, not the bare word', () => {
      const card = agentCall('toolu_fork', { subagent_type: 'fork', description: 'Check the tests', prompt: 'Run them' });

      expect(card.querySelector('.chat-subagent-type').textContent).toBe('Fork of this conversation');
      expect(card.querySelector('.chat-subagent-desc').textContent).toBe('Check the tests');
    });

    it('keeps the name it was given, and other agents keep their type', () => {
      expect(agentCall('toolu_a', { subagent_type: 'fork', name: 'checker', description: 'd', prompt: 'p' }, 0)
        .querySelector('.chat-subagent-type').textContent).toBe('checker');
      expect(agentCall('toolu_b', { subagent_type: 'Explore', description: 'd', prompt: 'p' }, 1)
        .querySelector('.chat-subagent-type').textContent).toBe('Explore');
    });

    it("routes the fork's own tool calls into its card, not the main transcript", () => {
      const card = agentCall('toolu_fork', { subagent_type: 'fork', description: 'd', prompt: 'p' });
      const mainToolCards = wrapper.querySelectorAll('.chat-tool-card').length;

      emit({
        type: 'stream_event', parent_tool_use_id: 'toolu_fork',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_sub', name: 'Read' } },
      });

      expect(card.querySelectorAll('.sa-tool')).toHaveLength(1);
      expect(wrapper.querySelectorAll('.chat-tool-card')).toHaveLength(mainToolCards);
    });
  });

  // ── Background agents past their turn ──

  describe('a subagent the view has no card for', () => {
    // A background agent keeps streaming after the turn that launched it has
    // ended, and that end drops its card's entry; a restored tab never had
    // one. Its frames used to be drawn as the session's own, below an open
    // question, pushing it out of view.
    const subFrame = (event, id = 'toolu_bg') => emit({ type: 'stream_event', parent_tool_use_id: id, event });
    const subTool = (toolId, name = 'Bash', id = 'toolu_bg') =>
      subFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolId, name } }, id);
    const cards = () => [...wrapper.querySelectorAll('.chat-subagent-card')];

    // The Agent call's result also goes looking for a plain tool card and
    // says so when it finds none; that is not what is under test here.
    beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => { console.warn.mockRestore(); });

    const launchAndEndTurn = () => {
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bg', name: 'Agent' } });
      streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ subagent_type: 'general-purpose', description: 'Fix the review', prompt: 'p', run_in_background: true }) } });
      streamEvent({ type: 'content_block_stop', index: 0 });
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Async agent launched successfully.' }] } });
      listeners.onDone({ sessionId, interrupted: false });
    };

    it('opens a card for it instead of drawing its tools in the transcript', () => {
      launchAndEndTurn();
      const mainToolCards = wrapper.querySelectorAll('.chat-tool-card').length;
      const before = cards().length;

      subTool('toolu_sub1');
      subTool('toolu_sub2', 'Read');

      expect(wrapper.querySelectorAll('.chat-tool-card')).toHaveLength(mainToolCards);
      expect(cards()).toHaveLength(before + 1);
      expect(cards().pop().querySelectorAll('.sa-tool')).toHaveLength(2);
    });

    it('keeps its text out of the main thread', () => {
      launchAndEndTurn();
      const replies = wrapper.querySelectorAll('.chat-msg-assistant').length;

      emit({ type: 'assistant', parent_tool_use_id: 'toolu_bg', message: { content: [{ type: 'text', text: 'Waiting for CI before the next step.' }] } });

      expect(wrapper.querySelectorAll('.chat-msg-assistant')).toHaveLength(replies);
      expect(wrapper.querySelector('.chat-messages').textContent).not.toMatch(/Waiting for CI/);
    });

    it('names it from the background-task records, which survive a restart', () => {
      require('../../src/renderer/state/backgroundTasks.state').taskStarted({
        taskId: 'task-1', sessionId, toolUseId: 'toolu_restored', subagentType: 'general-purpose', description: 'Implement ENG-101',
      });

      subTool('toolu_sub', 'Bash', 'toolu_restored');

      const card = cards().pop();
      expect(card.querySelector('.chat-subagent-type').textContent).toBe('general-purpose');
      expect(card.querySelector('.chat-subagent-desc').textContent).toBe('Implement ENG-101');
    });

    it('calls it a background agent when nothing is known of it', () => {
      subTool('toolu_sub', 'Bash', 'toolu_unknown');

      expect(cards().pop().querySelector('.chat-subagent-type').textContent).toBe('Background agent');
    });

    it('opens no card for a frame that shows nothing', () => {
      subFrame({ type: 'ping' }, 'toolu_quiet');
      emit({ type: 'user', parent_tool_use_id: 'toolu_quiet', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } });

      expect(cards()).toHaveLength(0);
      expect(wrapper.querySelectorAll('.chat-tool-card')).toHaveLength(0);
    });

    it('leaves the footer as it was: the session is not the one working', () => {
      listeners.onPermissionRequest({ sessionId, requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Q?', options: [{ label: 'A' }] }] } });
      const dot = wrapper.querySelector('.chat-status-dot').className;

      subTool('toolu_sub', 'Bash', 'toolu_unknown');

      expect(wrapper.querySelector('.chat-status-dot').className).toBe(dot);
      // The question is still the last thing the session itself said.
      const items = [...wrapper.querySelector('.chat-messages').children];
      const question = items.findIndex(el => el.classList.contains('chat-question-card'));
      expect(question).toBeGreaterThanOrEqual(0);
      expect(items.slice(question + 1).every(el => el.classList.contains('chat-subagent-card'))).toBe(true);
    });

    it('closes its card when the task says it ended, and stays closed', () => {
      subTool('toolu_sub', 'Bash', 'toolu_unknown');
      const card = cards().pop();

      emit({ type: 'system', subtype: 'task_notification', task_id: 'task-9', tool_use_id: 'toolu_unknown', status: 'completed', summary: 'done' });
      subTool('toolu_late', 'Bash', 'toolu_unknown');

      expect(card.classList.contains('done')).toBe(true);
      expect(card.querySelectorAll('.sa-tool')).toHaveLength(1);
      expect(cards()).toHaveLength(1);
    });

    it('is not closed by the end of a turn, since it is not the turn\'s', () => {
      subTool('toolu_sub', 'Bash', 'toolu_unknown');
      const card = cards().pop();

      // A turn ends on its result; the stream, and `chat-done`, go on.
      emit({ type: 'result', subtype: 'success', result: 'done' });
      subTool('toolu_sub2', 'Read', 'toolu_unknown');

      expect(card.classList.contains('done')).toBe(false);
      expect(card.querySelectorAll('.sa-tool')).toHaveLength(2);
    });

    it('is closed when the stream ends, since no frame can reach it after', () => {
      subTool('toolu_sub', 'Bash', 'toolu_unknown');
      const card = cards().pop();

      listeners.onDone({ sessionId, interrupted: false });

      expect(card.classList.contains('done')).toBe(true);
    });
  });
});
