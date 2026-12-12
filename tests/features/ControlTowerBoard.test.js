/**
 * Control Tower board: sessions grouped by what they need from the user, the
 * three inline actions that may be taken without leaving the screen, and the
 * status derivation behind the rows.
 *
 * The status cases are the valuable half of this file: every one of them is a
 * bug that shipped — a restored session reading as working, a stuck "working"
 * title never demoting, a finished session losing its green before the user
 * saw it, a chat tab switched to terminal mode showing twice.
 */

/**
 * The chat listeners are wired once, on the first mount, so the callbacks the
 * panel registers belong to whichever `electron_api` was in place then. The
 * mock is therefore installed once and kept — only its call history is reset
 * between tests — and `handlers` is how a test plays an IPC event back.
 */
const handlers = {};
const api = {
  tray: { updateAccentColor: jest.fn() },
  terminal: { onExit: jest.fn(() => () => {}), input: jest.fn() },
  chat: {
    send: jest.fn(),
    interrupt: jest.fn(),
    respondPermission: jest.fn(),
    onMessage: jest.fn(cb => { handlers.message = cb; return () => {}; }),
    onIdle: jest.fn(cb => { handlers.idle = cb; return () => {}; }),
    onDone: jest.fn(cb => { handlers.done = cb; return () => {}; }),
    onError: jest.fn(cb => { handlers.error = cb; return () => {}; }),
    onPermissionRequest: jest.fn(cb => { handlers.permission = cb; return () => {}; }),
    onPermissionResolved: jest.fn(cb => { handlers.permissionResolved = cb; return () => {}; }),
  },
  workflow: {
    list: jest.fn(async () => ({ success: true, workflows: [] })),
    getRecentRuns: jest.fn(async () => ({ success: true, runs: [] })),
    getTriggerStatuses: jest.fn(async () => []),
  },
};
window.electron_api = api;

const ControlTowerPanel = require('../../src/renderer/ui/panels/ControlTowerPanel');
const { addTerminal, clearAllTerminals, updateTerminal } = require('../../src/renderer/state/terminals.state');
const { projectsState } = require('../../src/renderer/state/projects.state');

// Every case here mounts the full panel and awaits several render passes, which
// takes ~11 s for the file on the slowest CI runner (macos-15-intel) and trips
// Jest's 5 s default on whichever case happens to run first. Raised for this
// file only — a global bump would hide genuine hangs elsewhere.
jest.setTimeout(30000);

// Let pending promises (async _scanTerminals) settle
const flush = () => new Promise(r => setTimeout(r, 0));

function makeTerminal(id, { name, status = 'idle', lastInputAt, sessionName, pendingPermission, outputBuffer, path = '', mode = 'normal', projectId } = {}) {
  return {
    id,
    tabId: `tab_${id}`,
    project: { id: projectId || `p-${id}`, name, path },
    projectName: name,
    projectPath: path,
    mode,
    status,
    isBasic: false,
    createdAt: Date.now() - 60000,
    lastInputAt,
    name: sessionName || null,
    pendingPermission: pendingPermission || undefined,
    outputBuffer: outputBuffer || undefined
  };
}

/**
 * Terminal statuses come from a poll, so the board only moves when a sweep
 * runs. `refresh()` is that sweep plus a draw — the same call the panel's own
 * timer makes, which is why the tests drive it rather than faking timers.
 */
async function settle() {
  await ControlTowerPanel.refresh();
  await flush();
}

const rows = () => [...document.querySelectorAll('.ct-session')];
const rowFor = (agentId) => document.querySelector(`.ct-session[data-agent-id="${agentId}"]`);
const sectionOf = (el) => el.closest('.ct-section')?.dataset.section;
const titles = () => [...document.querySelectorAll('.ct-row-title')].map(el => el.textContent);
const statusOf = (agentId) => rowFor(agentId)?.dataset.status;

describe('ControlTowerPanel board', () => {
  let container;

  beforeEach(async () => {
    document.body.innerHTML = '<div id="panel"></div><div id="terminals-container"></div>';
    container = document.getElementById('panel');
    api.terminal.input.mockClear();
    api.chat.send.mockClear();
    api.chat.interrupt.mockClear();
    api.chat.respondPermission.mockClear();
    clearAllTerminals();
    await flush();
  });

  afterEach(() => {
    ControlTowerPanel.cleanup();
    document.querySelectorAll('.modal-overlay').forEach(m => m.remove());
  });

  function loadWithTerminals(terminals) {
    terminals.forEach(td => addTerminal(td.id, td));
    ControlTowerPanel.loadPanel(container);
  }

  // ── Layout ────────────────────────────────────────────────────────────────

  test('header carries the counters and the one button, and no filter controls', () => {
    loadWithTerminals([]);
    expect(document.getElementById('ct-active-count')).not.toBeNull();
    expect(document.getElementById('ct-total-cost')).not.toBeNull();
    expect(document.getElementById('ct-spawn-btn')).not.toBeNull();
    // The rebuild dropped the toolbar: no view toggle, no filter or sort menus,
    // no search box. A board you have to configure before it answers is not one.
    for (const id of ['ct-view-list', 'ct-view-grid', 'ct-filter-project',
      'ct-filter-status', 'ct-sort-mode', 'ct-filter-search']) {
      expect(document.getElementById(id)).toBeNull();
    }
    expect(container.querySelector('.ct-toolbar')).toBeNull();
  });

  test('with no session at all the panel shows its empty state', () => {
    loadWithTerminals([]);
    expect(document.querySelector('.ct-empty-state')).not.toBeNull();
  });

  test('one row per tracked session, each naming its project', async () => {
    loadWithTerminals([
      makeTerminal(1, { name: 'alpha', status: 'idle' }),
      makeTerminal(2, { name: 'beta', status: 'working' })
    ]);
    await settle();
    expect(rows().length).toBe(2);
    expect(titles().sort()).toEqual(['alpha', 'beta']);
  });

  test('sessions are grouped by what they need, not by project', async () => {
    loadWithTerminals([
      makeTerminal(11, { name: 'alpha', status: 'ready', pendingPermission: { requestId: 'r1' } }),
      makeTerminal(12, { name: 'alpha', status: 'working' }),
      makeTerminal(13, { name: 'beta', status: 'ready' })
    ]);
    await settle();
    expect(sectionOf(rowFor('terminal:11'))).toBe('waiting');
    expect(sectionOf(rowFor('terminal:12'))).toBe('working');
    expect(sectionOf(rowFor('terminal:13'))).toBe('resting');
    // Two projects, one board: the project is a label, never a container.
    expect(document.querySelectorAll('.ct-section').length).toBe(3);
  });

  test('a section with nothing in it is not drawn', async () => {
    loadWithTerminals([makeTerminal(21, { name: 'alpha', status: 'working' })]);
    await settle();
    const drawn = [...document.querySelectorAll('.ct-section')].map(s => s.dataset.section);
    expect(drawn).toEqual(['working']);
  });

  test('each section head carries its row count', async () => {
    loadWithTerminals([
      makeTerminal(31, { name: 'alpha', status: 'working' }),
      makeTerminal(32, { name: 'beta', status: 'working' })
    ]);
    await settle();
    const head = document.querySelector('.ct-section[data-section="working"] .dash-head');
    expect(head).not.toBeNull();
    expect(head.querySelector('.dash-head-count').textContent).toBe('2');
  });

  test('within a section the most recently used session comes first', async () => {
    const now = Date.now();
    loadWithTerminals([
      makeTerminal(41, { name: 'older', status: 'ready', lastInputAt: now - 3600000 }),
      makeTerminal(42, { name: 'newer', status: 'ready', lastInputAt: now - 60000 })
    ]);
    await settle();
    expect(titles()).toEqual(['newer', 'older']);
  });

  test('a session with its own name shows it, with the project beside it', async () => {
    loadWithTerminals([makeTerminal(51, { name: 'alpha', sessionName: 'refactor-auth' })]);
    await settle();
    const row = rowFor('terminal:51');
    expect(row.querySelector('.ct-row-title').textContent).toBe('refactor-auth');
    expect(row.querySelector('.ct-row-context').textContent).toBe('alpha');
  });

  test("a session in a topic wears its chip, in the topic's colour, beside its name", async () => {
    loadWithTerminals([
      { ...makeTerminal(53, { name: 'alpha' }), topic: { id: 'tp1', name: 'Checkout', color: 'green' } },
      makeTerminal(54, { name: 'beta' }),
    ]);
    await settle();
    const chip = rowFor('terminal:53').querySelector('.ct-row-head .topic-chip');
    expect(chip.textContent).toBe('Checkout');
    expect(chip.dataset.topicColor).toBe('green');
    expect(rowFor('terminal:54').querySelector('.topic-chip')).toBeNull();
  });

  test('a session with no name of its own does not repeat the project', async () => {
    loadWithTerminals([makeTerminal(52, { name: 'alpha' })]);
    await settle();
    const row = rowFor('terminal:52');
    expect(row.querySelector('.ct-row-title').textContent).toBe('alpha');
    expect(row.querySelector('.ct-row-context')).toBeNull();
  });

  test('a row shows a relative last-interaction time', async () => {
    loadWithTerminals([makeTerminal(53, { name: 'alpha', lastInputAt: Date.now() - 5 * 60000 })]);
    await settle();
    expect(rowFor('terminal:53').querySelector('.ct-row-time').textContent.trim()).toBe('5m');
  });

  test('model detected from terminal output shows on the row', async () => {
    loadWithTerminals([
      makeTerminal(54, { name: 'alpha', outputBuffer: [{ cursor: 1, ts: Date.now(), text: 'model: claude-sonnet-4-6' }] })
    ]);
    await settle();
    expect(rowFor('terminal:54').querySelector('.ct-row-model').textContent.trim()).toBe('SONNET 4.6');
  });

  test('the dot names its status for a screen reader rather than relying on colour', async () => {
    loadWithTerminals([makeTerminal(55, { name: 'alpha', status: 'working' })]);
    await settle();
    const dot = rowFor('terminal:55').querySelector('.ct-row-dot');
    expect(dot.getAttribute('aria-label')).toBeTruthy();
    expect(dot.getAttribute('aria-label')).not.toBe('');
  });

  // ── Navigation ────────────────────────────────────────────────────────────

  test('clicking a row opens its tab instead of reparenting the terminal', async () => {
    const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
    const spy = jest.spyOn(TerminalManager, 'setActiveTerminal').mockImplementation(() => {});
    try {
      loadWithTerminals([makeTerminal(61, { name: 'alpha' })]);
      const wrapper = document.createElement('div');
      wrapper.className = 'terminal-wrapper active';
      wrapper.dataset.id = '61';
      document.getElementById('terminals-container').appendChild(wrapper);

      await settle();
      rowFor('terminal:61').querySelector('.ct-row').click();

      expect(spy).toHaveBeenCalledWith(61);
      // The live wrapper stays where it lives: no maximize host to strand it in.
      expect(document.getElementById('terminals-container').contains(wrapper)).toBe(true);
      expect(document.getElementById('ct-maximized')).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('Enter on a focused row opens it too', async () => {
    const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
    const spy = jest.spyOn(TerminalManager, 'setActiveTerminal').mockImplementation(() => {});
    try {
      loadWithTerminals([makeTerminal(62, { name: 'alpha' })]);
      await settle();
      const row = rowFor('terminal:62').querySelector('.ct-row');
      expect(row.getAttribute('tabindex')).toBe('0');
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(spy).toHaveBeenCalledWith(62);
    } finally {
      spy.mockRestore();
    }
  });

  // ── The three inline actions ──────────────────────────────────────────────

  test('interrupting a running session sends Ctrl+C to its terminal', async () => {
    loadWithTerminals([makeTerminal(71, { name: 'alpha', status: 'working' })]);
    await settle();
    const stop = rowFor('terminal:71').querySelector('.ct-btn-interrupt');
    expect(stop).not.toBeNull();
    stop.click();
    expect(api.terminal.input).toHaveBeenCalledWith({ id: 71, data: '\x03' });
  });

  test('a session with nothing in flight offers no stop button', async () => {
    // An idle session has no turn to interrupt, so the button would be dead.
    loadWithTerminals([makeTerminal(72, { name: 'alpha', status: 'ready' })]);
    await settle();
    expect(statusOf('terminal:72')).toBe('IDLE');
    expect(rowFor('terminal:72').querySelector('.ct-btn-interrupt')).toBeNull();
  });

  test('a session waiting on a prompt can still be interrupted', async () => {
    loadWithTerminals([makeTerminal(73, { name: 'alpha', status: 'ready', pendingPermission: { requestId: 'r1' } })]);
    await settle();
    expect(rowFor('terminal:73').querySelector('.ct-btn-interrupt')).not.toBeNull();
  });

  test('a chat session waiting on a permission shows what it asks and settles it', async () => {
    const sessionId = 'sess-perm-1';
    loadWithTerminals([makeTerminal('chat-perm-1', { name: 'alpha', mode: 'chat', sessionName: 'perm' })]);
    updateTerminal('chat-perm-1', { claudeSessionId: sessionId });
    await settle();

    handlers.permission({
      sessionId, requestId: 'req-1', toolName: 'Bash', input: { command: 'rm -rf build' }
    });

    const row = rowFor(`chat:${sessionId}`);
    expect(sectionOf(row)).toBe('waiting');
    expect(row.querySelector('.ct-ask-question').textContent).toContain('Bash');
    expect(row.querySelector('.ct-ask-detail').textContent).toBe('rm -rf build');

    row.querySelector('.ct-btn-perm-approve').click();
    expect(api.chat.respondPermission).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-1',
      result: expect.objectContaining({ behavior: 'allow' })
    }));
  });

  test('denying a permission answers deny', async () => {
    const sessionId = 'sess-perm-2';
    loadWithTerminals([makeTerminal('chat-perm-2', { name: 'alpha', mode: 'chat' })]);
    updateTerminal('chat-perm-2', { claudeSessionId: sessionId });
    await settle();

    handlers.permission({
      sessionId, requestId: 'req-2', toolName: 'Write', input: { file_path: '/tmp/x' }
    });
    rowFor(`chat:${sessionId}`).querySelector('.ct-btn-perm-deny').click();
    expect(api.chat.respondPermission).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-2',
      result: expect.objectContaining({ behavior: 'deny' })
    }));
  });

  test('an AskUserQuestion shows its options and answers with the one clicked', async () => {
    const sessionId = 'sess-ask-1';
    loadWithTerminals([makeTerminal('chat-ask-1', { name: 'alpha', mode: 'chat' })]);
    updateTerminal('chat-ask-1', { claudeSessionId: sessionId });
    await settle();

    handlers.permission({
      sessionId,
      requestId: 'req-3',
      toolName: 'AskUserQuestion',
      input: { questions: [{ question: 'Which theme?', options: [{ label: 'Dark', description: 'the default' }, { label: 'Light' }] }] }
    });

    const row = rowFor(`chat:${sessionId}`);
    expect(row.querySelector('.ct-ask-question').textContent).toBe('Which theme?');
    const options = [...row.querySelectorAll('.ct-ask-option')];
    expect(options.map(o => o.dataset.value)).toEqual(['Dark', 'Light']);

    options[1].click();
    expect(api.chat.respondPermission).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-3',
      result: expect.objectContaining({
        behavior: 'allow',
        updatedInput: expect.objectContaining({ answers: { 'Which theme?': 'Light' } })
      })
    }));
  });

  test('a free-text answer to a question is sent on Enter', async () => {
    const sessionId = 'sess-ask-2';
    loadWithTerminals([makeTerminal('chat-ask-2', { name: 'alpha', mode: 'chat' })]);
    updateTerminal('chat-ask-2', { claudeSessionId: sessionId });
    await settle();

    handlers.permission({
      sessionId, requestId: 'req-4', toolName: 'AskUserQuestion',
      input: { questions: [{ question: 'Name it?', options: [] }] }
    });

    const input = rowFor(`chat:${sessionId}`).querySelector('.ct-reply-input');
    input.value = 'my-branch';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(api.chat.respondPermission).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-4',
      result: expect.objectContaining({ updatedInput: expect.objectContaining({ answers: { 'Name it?': 'my-branch' } }) })
    }));
  });

  test('a plan waiting for approval is accepted from the row', async () => {
    const sessionId = 'sess-plan-1';
    loadWithTerminals([makeTerminal('chat-plan-1', { name: 'alpha', mode: 'chat' })]);
    updateTerminal('chat-plan-1', { claudeSessionId: sessionId });
    await settle();

    handlers.permission({
      sessionId, requestId: 'req-5', toolName: 'ExitPlanMode', input: { plan: 'do the thing' }
    });
    rowFor(`chat:${sessionId}`).querySelector('.ct-btn-accept-plan').click();
    expect(api.chat.respondPermission).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-5',
      result: expect.objectContaining({ behavior: 'allow' })
    }));
  });

  test('a resting chat session can be restarted from its row', async () => {
    const sessionId = 'sess-idle-1';
    loadWithTerminals([makeTerminal('chat-idle-1', { name: 'alpha', mode: 'chat' })]);
    updateTerminal('chat-idle-1', { claudeSessionId: sessionId });
    await settle();

    const row = rowFor(`chat:${sessionId}`);
    expect(sectionOf(row)).toBe('resting');
    const input = row.querySelector('.ct-reply-idle');
    expect(input).not.toBeNull();
    input.value = 'carry on';
    row.querySelector('.ct-btn-send-idle').click();
    expect(api.chat.send).toHaveBeenCalledWith({ sessionId, text: 'carry on' });
  });

  test('a running session gets no reply field — it is not the users turn', async () => {
    loadWithTerminals([makeTerminal(81, { name: 'alpha', status: 'working' })]);
    await settle();
    expect(rowFor('terminal:81').querySelector('.ct-reply-idle')).toBeNull();
  });

  test('typing in a reply field never navigates away', async () => {
    const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
    const spy = jest.spyOn(TerminalManager, 'setActiveTerminal').mockImplementation(() => {});
    try {
      const sessionId = 'sess-idle-2';
      loadWithTerminals([makeTerminal('chat-idle-2', { name: 'alpha', mode: 'chat' })]);
      updateTerminal('chat-idle-2', { claudeSessionId: sessionId });
      await settle();
      const input = rowFor(`chat:${sessionId}`).querySelector('.ct-reply-idle');
      input.click();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // ── Status derivation ─────────────────────────────────────────────────────

  test('a pending permission reads as waiting', async () => {
    loadWithTerminals([makeTerminal(91, { name: 'alpha', status: 'ready', pendingPermission: { requestId: 'r1' } })]);
    await settle();
    expect(statusOf('terminal:91')).toBe('WAITING');
  });

  test('a working terminal with no tool substatus is thinking, a ready one is idle', async () => {
    loadWithTerminals([
      makeTerminal(92, { name: 'alpha', status: 'working' }),
      makeTerminal(93, { name: 'beta', status: 'ready' })
    ]);
    await settle();
    expect(statusOf('terminal:92')).toBe('THINKING');
    expect(statusOf('terminal:93')).toBe('IDLE');
  });

  test('a numbered option prompt in the terminal tail reads as waiting', async () => {
    const fakeBuffer = {
      length: 2,
      getLine: (i) => ({ translateToString: () => i === 0 ? 'Which option do you prefer?' : '❯ 1. Blue theme' })
    };
    loadWithTerminals([makeTerminal(94, { name: 'alpha', status: 'ready' })]);
    updateTerminal(94, { terminal: { buffer: { active: fakeBuffer } } });
    await settle();
    expect(statusOf('terminal:94')).toBe('WAITING');
  });

  test('a finished session stays done until it is opened from the board', async () => {
    const TerminalManager = require('../../src/renderer/ui/components/TerminalManager');
    const spy = jest.spyOn(TerminalManager, 'setActiveTerminal').mockImplementation(() => {});
    try {
      // lastInputAt: sticky DONE only applies to sessions the user started.
      loadWithTerminals([makeTerminal(95, { name: 'alpha', status: 'working', lastInputAt: Date.now() })]);
      await settle();
      expect(statusOf('terminal:95')).toBe('THINKING');

      updateTerminal(95, { status: 'ready' });
      await settle();
      expect(statusOf('terminal:95')).toBe('DONE');

      rowFor('terminal:95').querySelector('.ct-row').click();
      await settle();
      expect(statusOf('terminal:95')).toBe('IDLE');
    } finally {
      spy.mockRestore();
    }
  });

  test('recent output keeps a session working even when its status reads idle', async () => {
    loadWithTerminals([
      makeTerminal(96, { name: 'alpha', status: 'working', lastInputAt: Date.now(), outputBuffer: [{ cursor: 1, ts: Date.now(), text: 'x' }] })
    ]);
    await settle();
    updateTerminal(96, { status: 'ready', outputCursor: 2 });
    await settle();
    expect(statusOf('terminal:96')).toBe('THINKING');
  });

  test('a restored session never turns green or thinking from replay output', async () => {
    // App start: session restored with --resume, transcript replays as output,
    // user has not typed anything — must stay idle.
    loadWithTerminals([
      makeTerminal(97, { name: 'alpha', status: 'ready', outputBuffer: [{ cursor: 1, ts: Date.now(), text: 'replayed transcript' }] })
    ]);
    await settle();
    expect(statusOf('terminal:97')).toBe('IDLE');

    updateTerminal(97, { outputCursor: 2 });
    await settle();
    expect(statusOf('terminal:97')).toBe('IDLE');
  });

  test('a stuck working status with no fresh output demotes to idle, not done', async () => {
    // A real working CLI animates its spinner through the PTY, so 15 s without
    // output means stale — and a stale demotion is not a completion.
    loadWithTerminals([makeTerminal(98, { name: 'alpha', status: 'working' })]);
    await settle();
    expect(statusOf('terminal:98')).toBe('THINKING');

    const realNow = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow + 20000);
    try {
      await settle();
      expect(statusOf('terminal:98')).toBe('IDLE');
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('a restored session replaying a working title never earns done without user input', async () => {
    loadWithTerminals([makeTerminal(99, { name: 'alpha', status: 'working' })]);
    await settle();
    updateTerminal(99, { status: 'ready' });
    await settle();
    expect(statusOf('terminal:99')).toBe('IDLE');

    updateTerminal(99, { outputCursor: 5 });
    await settle();
    expect(statusOf('terminal:99')).toBe('IDLE');
  });

  // ── One row per tab ───────────────────────────────────────────────────────

  test('two open tabs of the same project each get their own row', async () => {
    loadWithTerminals([
      makeTerminal(101, { name: 'alpha', projectId: 'p-alpha', path: 'C:/work/alpha', sessionName: 'one' }),
      makeTerminal(102, { name: 'alpha', projectId: 'p-alpha', path: 'C:/work/alpha', sessionName: 'two' })
    ]);
    await settle();
    expect(rows().length).toBe(2);
    expect(titles().sort()).toEqual(['one', 'two']);
  });

  test('a chat tab shows a row before its first message', async () => {
    loadWithTerminals([makeTerminal('chat-123-abc', { name: 'alpha', mode: 'chat', sessionName: 'fresh chat' })]);
    await settle();
    const row = rowFor('chat:chat-123-abc');
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('fresh chat');
  });

  test('a chat tab switched to terminal mode gets a stable row, and only one', async () => {
    // Chat tabs keep their "chat-<ts>-<rand>" id after switching to terminal
    // mode. A numeric parse of that id yielded NaN, so the terminal card was
    // deleted on the same scan that created it and the tab never appeared.
    const tabId = 'chat-1700000000001-def456';
    loadWithTerminals([makeTerminal(tabId, { name: 'alpha', mode: 'chat' })]);
    await settle();
    expect(rowFor(`chat:${tabId}`)).not.toBeNull();

    updateTerminal(tabId, { mode: 'normal' });
    await settle();
    const forTab = rows().filter(r => r.dataset.agentId.endsWith(tabId));
    expect(forTab.length).toBe(1);
    expect(forTab[0].dataset.agentId).toBe(`terminal:${tabId}`);
  });

  // Keep last: hook agents live in module state and have no per-test teardown
  test('hook events do not collapse open tabs into a single project row', async () => {
    const { eventBus, EVENT_TYPES } = require('../../src/renderer/events/ClaudeEventBus');
    projectsState.set({ projects: [{ id: 'p-alpha', name: 'alpha', path: 'C:/work/alpha' }] });
    loadWithTerminals([
      makeTerminal(111, { name: 'alpha', projectId: 'p-alpha', path: 'C:/work/alpha', sessionName: 'tab-one' })
    ]);
    await settle();
    eventBus.emit(EVENT_TYPES.SESSION_START, {}, { projectId: 'p-alpha' });
    // The handler resolves the branch before it registers the card, and the
    // decision to hide it lands in the next sweep — so two passes.
    await settle();
    await settle();

    expect(rows().length).toBe(1);
    expect(rows()[0].dataset.agentId).toBe('terminal:111');
    projectsState.set({ projects: [] });
  });
});
