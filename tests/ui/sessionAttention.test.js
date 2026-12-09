/**
 * A session that needs the user has to say so outside its own transcript.
 *
 * Two cases were invisible from anywhere but the tab itself. A session waiting
 * on a permission, question or plan only turned its 8px dot a slightly
 * different orange from "working". A turn that failed ended exactly like one
 * that succeeded: the error banner went into the transcript and the tab went
 * green. The `attention` flag on a tab is what the tab strip, the project list
 * and the project bar now draw from, and these are the rules that set and
 * clear it.
 */

jest.mock('../../src/renderer/services/TerminalSessionService', () => ({
  saveTerminalSessions: jest.fn(),
  loadTerminalSessions: jest.fn(),
}));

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
  value: { ...(global.crypto || {}), randomUUID: () => `attn-uuid-${++uuidSeq}` },
  configurable: true,
});

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};

describe('tab attention (TerminalManager)', () => {
  let manager, state, projectsState, rendered;

  const seedTab = (id, data = {}) => {
    state.addTerminal(id, {
      name: 'Tab',
      project: { id: 'p1', name: 'Test', path: '/tmp/test' },
      projectIndex: 0,
      mode: 'chat',
      status: 'ready',
      ...data,
    });
    const tab = document.createElement('div');
    tab.className = 'terminal-tab status-ready';
    tab.dataset.id = id;
    tab.innerHTML = '<span class="status-dot"></span><span class="tab-name">Tab</span>';
    document.getElementById('terminals-tabs').appendChild(tab);
    const wrapper = document.createElement('div');
    wrapper.className = 'terminal-wrapper';
    wrapper.dataset.id = id;
    document.getElementById('terminals-container').appendChild(wrapper);
    return tab;
  };

  const attention = (id) => state.getTerminal(id).attention || null;

  beforeEach(() => {
    jest.resetModules();
    window.electron_api = makeApiMock({}, []);
    document.body.innerHTML = `
      <div id="terminals-tabs"></div>
      <div id="terminals-container"></div>
      <div id="empty-terminals"></div>
      <div id="terminals-filter"><span id="filter-project-name"></span></div>
    `;
    state = require('../../src/renderer/state/terminals.state');
    ({ projectsState } = require('../../src/renderer/state/projects.state'));
    projectsState.set({ ...projectsState.get(), projects: [{ id: 'p1', name: 'Test', path: '/tmp/test' }] });
    const { TerminalManager } = require('../../src/renderer/ui/components/TerminalManager');
    manager = new TerminalManager();
    rendered = 0;
    manager._callbacks.onRenderProjects = () => { rendered++; };
  });

  afterEach(() => {
    try { state.clearAllTerminals(() => {}); } catch (_) { /* best effort */ }
  });

  it('flags a chat tab waiting on an answer, and draws it on the tab', () => {
    const tab = seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');
    manager._updateChatTerminalStatus('t1', 'working', 'waiting');

    expect(attention('t1')).toBe('input');
    expect(tab.classList.contains('attention-input')).toBe(true);
    expect(tab.querySelector('.status-dot').title).toBe('Waiting for your answer');
    // The project list re-renders off the change.
    expect(rendered).toBeGreaterThan(0);
  });

  it('drops the wait once the session carries on', () => {
    const tab = seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'working', 'waiting');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');

    expect(attention('t1')).toBeNull();
    expect(tab.classList.contains('attention-input')).toBe(false);
    expect(tab.querySelector('.status-dot').hasAttribute('title')).toBe(false);
  });

  it('keeps a failed turn ready for the next message, flagged as an error', () => {
    const tab = seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');
    manager._updateChatTerminalStatus('t1', 'ready', 'error');

    // `ready` is what MCP tab_wait reads as "the prompt is free".
    expect(state.getTerminal('t1').status).toBe('ready');
    expect(attention('t1')).toBe('error');
    expect(tab.classList.contains('attention-error')).toBe(true);
  });

  it('keeps the wait while the prompt is still open, whatever else streams in', () => {
    // A background agent's frames used to reach the tab as the session's own
    // work and take the mark away, while MCP tab_status, reading
    // pendingPermission, still said the session awaited a permission.
    const tab = seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'working', 'waiting');
    state.updateTerminal('t1', { pendingPermission: { requestId: 'r1', tool: 'AskUserQuestion' } });

    manager._updateChatTerminalStatus('t1', 'working', 'tool_calling');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');

    expect(attention('t1')).toBe('input');
    expect(tab.classList.contains('attention-input')).toBe(true);
  });

  it('drops the wait once the prompt is answered', () => {
    seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'working', 'waiting');
    state.updateTerminal('t1', { pendingPermission: { requestId: 'r1', tool: 'AskUserQuestion' } });
    state.updateTerminal('t1', { pendingPermission: null });

    manager._updateChatTerminalStatus('t1', 'working', 'thinking');

    expect(attention('t1')).toBeNull();
  });

  it('keeps the error through a plain ready, and drops it on the next turn', () => {
    seedTab('t1');
    manager._updateChatTerminalStatus('t1', 'ready', 'error');
    manager._updateChatTerminalStatus('t1', 'ready');
    expect(attention('t1')).toBe('error');

    manager._updateChatTerminalStatus('t1', 'working', 'thinking');
    expect(attention('t1')).toBeNull();
  });

  it('clears an error when the user opens the tab, but not a pending answer', () => {
    seedTab('t1');
    seedTab('t2');
    seedTab('t3');
    manager.setActiveTerminal('t1');
    manager._updateChatTerminalStatus('t2', 'ready', 'error');
    manager._updateChatTerminalStatus('t3', 'working', 'waiting');

    manager.setActiveTerminal('t2');
    manager.setActiveTerminal('t3');

    expect(attention('t2')).toBeNull();
    expect(attention('t3')).toBe('input');
  });

  // A turn that ends where the user cannot see it leaves a result nobody has
  // read. seedTab activates the tab it adds, so the last one seeded is on screen.
  it('flags a chat turn that finished on a tab not on screen', () => {
    const tab = seedTab('t1');
    seedTab('t2');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');
    manager._updateChatTerminalStatus('t1', 'ready');

    expect(state.getTerminal('t1').status).toBe('ready');
    expect(attention('t1')).toBe('result');
    expect(tab.classList.contains('attention-result')).toBe(true);
    expect(tab.querySelector('.status-dot').title).toBe('Finished while you were elsewhere');
  });

  it('does not flag the tab on screen, nor a ready that ends no turn', () => {
    seedTab('t1');
    seedTab('t2');
    manager._updateChatTerminalStatus('t2', 'working', 'thinking');
    manager._updateChatTerminalStatus('t2', 'ready');
    manager._updateChatTerminalStatus('t1', 'ready');

    expect(attention('t2')).toBeNull();
    expect(attention('t1')).toBeNull();
  });

  it('keeps a failed turn an error, not a result', () => {
    seedTab('t1');
    seedTab('t2');
    manager._updateChatTerminalStatus('t1', 'working', 'thinking');
    manager._updateChatTerminalStatus('t1', 'ready', 'error');

    expect(attention('t1')).toBe('error');
  });

  it('clears the result when the user opens the tab, or when the next turn starts', () => {
    const tab = seedTab('t1');
    seedTab('t2');
    seedTab('t3');
    for (const id of ['t1', 't2']) {
      manager._updateChatTerminalStatus(id, 'working', 'thinking');
      manager._updateChatTerminalStatus(id, 'ready');
    }
    expect(attention('t1')).toBe('result');
    expect(attention('t2')).toBe('result');

    manager.setActiveTerminal('t1');
    expect(attention('t1')).toBeNull();
    expect(tab.classList.contains('attention-result')).toBe(false);
    expect(tab.querySelector('.status-dot').hasAttribute('title')).toBe(false);

    manager._updateChatTerminalStatus('t2', 'working', 'thinking');
    expect(attention('t2')).toBeNull();
  });

  it('counts waiting and failed sessions per project', () => {
    seedTab('t1');
    seedTab('t2');
    seedTab('t3');
    manager._updateChatTerminalStatus('t1', 'working', 'waiting');
    manager._updateChatTerminalStatus('t2', 'ready', 'error');

    expect(manager.getTerminalStatsForProject(0)).toEqual({ total: 3, working: 1, input: 1, error: 1 });
  });

  // With hooks off (the default), a PTY tab's wait is read off its screen
  // when the turn stops. The xterm buffer is faked: only what the dialog test
  // reads of it.
  const screen = (lines) => ({
    rows: lines.length,
    buffer: { active: { viewportY: 0, baseY: 0, cursorY: 0, getLine: (i) => (i < lines.length ? { translateToString: () => lines[i] } : undefined) } },
  });

  it('reads a terminal tab\'s approval dialog off its screen when the turn stops', () => {
    const tab = seedTab('t1', { mode: 'terminal', status: 'working', terminal: screen([
      ' Bash command',
      '   npm run db:migrate',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No, and tell Claude what to do differently',
    ]) });

    manager._declareReady('t1');

    expect(attention('t1')).toBe('input');
    expect(tab.classList.contains('attention-input')).toBe(true);
  });

  it('drops it when the turn stops on anything else', () => {
    seedTab('t1', { mode: 'terminal', status: 'working', terminal: screen(['✳ Done for 12s', '> ']) });
    manager.setTerminalAttention('t1', 'input');

    manager._declareReady('t1');

    expect(attention('t1')).toBeNull();
  });

  it('ignores a tab that is gone', () => {
    expect(() => manager.setTerminalAttention('nope', 'input')).not.toThrow();
    expect(rendered).toBe(0);
  });
});

describe('chat status reaching the tab (ChatView)', () => {
  let listeners, calls, wrapper, view, sessionId, statuses;

  const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0)); };
  const last = () => statuses[statuses.length - 1];

  beforeEach(async () => {
    jest.resetModules();
    listeners = {};
    calls = [];
    statuses = [];
    window.electron_api = makeApiMock(listeners, calls);
    document.body.innerHTML = '';
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    const { createChatView } = require('../../src/renderer/ui/components/ChatView');
    view = createChatView(wrapper, { id: 'p1', name: 'Test', path: '/tmp/test' }, {
      onStatusChange: (status, substatus) => statuses.push([status, substatus]),
    });
    view.sendMessage('go');
    await flush();
    sessionId = view.getSessionId();
    expect(sessionId).toBeTruthy();
  });

  afterEach(() => {
    try { view?.destroy?.(); } catch (_) { /* best effort */ }
  });

  it('ends a turn that errored on `error`, not on `ready`', () => {
    listeners.onError({ sessionId, error: 'API Error: 500' });

    expect(last()).toEqual(['ready', 'error']);
    expect(wrapper.querySelector('.chat-status-dot').classList.contains('error')).toBe(true);
  });

  it('ends a turn whose result is an error on `error`', () => {
    listeners.onMessage({ sessionId, message: { type: 'result', is_error: true, subtype: 'error_during_execution', errors: ['boom'] } });

    expect(last()).toEqual(['ready', 'error']);
  });

  it('ends a clean turn on plain `ready`', () => {
    listeners.onDone({ sessionId, interrupted: false });

    expect(last()).toEqual(['ready', undefined]);
  });

  it('starts the next turn clean', async () => {
    listeners.onError({ sessionId, error: 'API Error: 500' });
    view.sendMessage('again');
    await flush();
    listeners.onDone({ sessionId, interrupted: false });

    expect(last()).toEqual(['ready', undefined]);
  });

  it('says it is waiting while a permission card is up', () => {
    listeners.onPermissionRequest({ sessionId, requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } });

    expect(last()).toEqual(['working', 'waiting']);
  });

  it("keeps saying so while a background agent's frames arrive", () => {
    // A background agent past its turn has no card of its own any more; its
    // frames used to be drawn as the session's and to report it as working.
    listeners.onPermissionRequest({ sessionId, requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [] } });
    listeners.onMessage({
      sessionId,
      message: {
        type: 'stream_event', parent_tool_use_id: 'toolu_bg',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_sub', name: 'Bash' } },
      },
    });

    expect(last()).toEqual(['working', 'waiting']);
  });
});

// A chat tab whose turn is over while a background task still runs for it is
// not at rest: its dot says so, and its project counts it as working. A tab
// waiting on `request_user_action` gets its own tooltip.
describe('background work on a tab (TerminalManager)', () => {
  let manager, state, projectsState, rendered;

  const seedTab = (id, data = {}) => {
    state.addTerminal(id, {
      name: 'Tab',
      project: { id: 'p1', name: 'Test', path: '/tmp/test' },
      projectIndex: 0,
      mode: 'chat',
      status: 'ready',
      ...data,
    });
    const tab = document.createElement('div');
    tab.className = 'terminal-tab status-ready';
    tab.dataset.id = id;
    tab.innerHTML = '<span class="status-dot"></span><span class="tab-name">Tab</span>';
    document.getElementById('terminals-tabs').appendChild(tab);
    return tab;
  };

  beforeEach(() => {
    jest.resetModules();
    window.electron_api = makeApiMock({}, []);
    document.body.innerHTML = `
      <div id="terminals-tabs"></div>
      <div id="terminals-container"></div>
      <div id="empty-terminals"></div>
      <div id="terminals-filter"><span id="filter-project-name"></span></div>
    `;
    state = require('../../src/renderer/state/terminals.state');
    ({ projectsState } = require('../../src/renderer/state/projects.state'));
    projectsState.set({ ...projectsState.get(), projects: [{ id: 'p1', name: 'Test', path: '/tmp/test' }] });
    const { TerminalManager } = require('../../src/renderer/ui/components/TerminalManager');
    manager = new TerminalManager();
    rendered = 0;
    manager._callbacks.onRenderProjects = () => { rendered++; };
  });

  afterEach(() => {
    try { state.clearAllTerminals(() => {}); } catch (_) { /* best effort */ }
  });

  it('marks the tab and titles its dot while background work runs', () => {
    const tab = seedTab('t1');
    manager.setTerminalBackgroundTasks('t1', 2);

    expect(state.getTerminal('t1').backgroundTasks).toBe(2);
    expect(tab.classList.contains('background-running')).toBe(true);
    expect(tab.querySelector('.status-dot').title).toBe('Background work still running: 2');
    expect(rendered).toBeGreaterThan(0);
  });

  it('goes back to rest when the count falls to 0', () => {
    const tab = seedTab('t1');
    manager.setTerminalBackgroundTasks('t1', 1);
    manager.setTerminalBackgroundTasks('t1', 0);

    expect(state.getTerminal('t1').backgroundTasks).toBe(0);
    expect(tab.classList.contains('background-running')).toBe(false);
    expect(tab.querySelector('.status-dot').hasAttribute('title')).toBe(false);
  });

  it('leaves the attention tooltip alone while the tab waits on the user', () => {
    const tab = seedTab('t1');
    manager.setTerminalAttention('t1', 'input');
    manager.setTerminalBackgroundTasks('t1', 1);

    expect(tab.classList.contains('background-running')).toBe(true);
    expect(tab.querySelector('.status-dot').title).toBe('Waiting for your answer');
  });

  it('falls back to the background tooltip once the wait is over', () => {
    const tab = seedTab('t1');
    manager.setTerminalBackgroundTasks('t1', 1);
    manager.setTerminalAttention('t1', 'input');
    manager.setTerminalAttention('t1', null);

    expect(tab.querySelector('.status-dot').title).toBe('Background work still running: 1');
  });

  it('says background work over a result left unseen, as its ring does, then the result once it ends', () => {
    const tab = seedTab('t1');
    manager.setTerminalAttention('t1', 'result');
    manager.setTerminalBackgroundTasks('t1', 1);
    expect(tab.querySelector('.status-dot').title).toBe('Background work still running: 1');

    manager.setTerminalBackgroundTasks('t1', 0);
    expect(tab.querySelector('.status-dot').title).toBe(require('../../src/renderer/i18n').t('terminals.attentionResult'));
  });

  it('gives a wait on request_user_action its own tooltip', () => {
    const tab = seedTab('t1', { pendingPermission: { requestId: 'r1', tool: 'mcp__claude-terminal__request_user_action', summary: null } });
    manager.setTerminalAttention('t1', 'input');

    expect(tab.querySelector('.status-dot').title).toBe('Waiting for you to do something');
  });

  it('counts a tab with background work as working in its project', () => {
    seedTab('t1');
    seedTab('t2');
    expect(manager.getTerminalStatsForProject(0)).toEqual({ total: 2, working: 0, input: 0, error: 0 });

    manager.setTerminalBackgroundTasks('t1', 1);
    expect(manager.getTerminalStatsForProject(0)).toEqual({ total: 2, working: 1, input: 0, error: 0 });

    manager.setTerminalBackgroundTasks('t1', 0);
    expect(manager.getTerminalStatsForProject(0)).toEqual({ total: 2, working: 0, input: 0, error: 0 });
  });

  it('ignores a tab that is gone', () => {
    expect(() => manager.setTerminalBackgroundTasks('nope', 1)).not.toThrow();
    expect(rendered).toBe(0);
  });
});
