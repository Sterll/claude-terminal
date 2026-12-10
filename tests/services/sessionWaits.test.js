/**
 * Dated waits on the renderer side (src/renderer/services/SessionWaits.js):
 * each wait on the tabs of its conversation, a due one brought back (reopened
 * if closed, its prompt sent when it resumes on its own), and settled once its
 * conversation works again or its tab is closed. TerminalManager and the
 * bridge to main are faked; the tabs' state is real.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  resumeSession: jest.fn(),
  sendToTab: jest.fn(() => ({ ok: true })),
}));

const Waits = require('../../src/renderer/services/SessionWaits');
const TM = require('../../src/renderer/ui/components/TerminalManager');
const { terminalsState, getTerminal, updateTerminal } = require('../../src/renderer/state/terminals.state');
const projects = require('../../src/renderer/state/projects.state');

const project = { id: 'p1', name: 'acme', path: '/code/acme' };
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const ahead = (ms) => new Date(Date.now() + ms).toISOString();
const wait = (extra = {}) => ({ cliSessionId: 'conv-1', at: ahead(86400e3), reason: 'window closes', prompt: 'Review v2 by hand.', auto: false, projectId: 'p1', cwd: '/code/acme', title: 'ENG-7226', setBy: 'session', dueAt: null, ...extra });

let bridge;
let notify;

beforeEach(() => {
  jest.clearAllMocks();
  Waits._resetForTests();
  projects.projectsState.set({ projects: [project], folders: [], rootOrder: [] });
  terminalsState.set({ terminals: new Map([
    [1, { project, mode: 'chat', name: 'ENG-7226', tabId: 't-1', status: 'ready', claudeSessionId: 'conv-1', chatView: {} }],
    [2, { project, mode: 'chat', name: 'Other', tabId: 't-2', status: 'ready', claudeSessionId: 'conv-2', chatView: {} }],
    [3, { project, mode: 'terminal', name: 'Shell', tabId: 't-3', status: 'ready', claudeSessionId: 'conv-1' }],
  ]) });
  bridge = {
    list: jest.fn(async () => ({ success: true, waits: [] })),
    clear: jest.fn(async () => ({ success: true })),
    update: jest.fn(async () => ({ success: true })),
    rekey: jest.fn(async () => ({ success: true })),
    onChanged: jest.fn(),
    onDue: jest.fn(),
  };
  window.electron_api = { sessionWait: bridge };
  notify = jest.fn(() => true);
});

describe('a wait on the tabs of its conversation', () => {
  test('put on the chat tab of that conversation only, and taken off once lifted', () => {
    Waits.setWaits([wait()]);
    expect(getTerminal(1).wait).toMatchObject({ cliSessionId: 'conv-1', reason: 'window closes' });
    expect(getTerminal(2).wait).toBeUndefined();
    expect(getTerminal(3).wait).toBeUndefined();
    Waits.setWaits([]);
    expect(getTerminal(1).wait).toBeNull();
  });

  test("a session's own wait, which comes without a name, gets its tab's, once", () => {
    Waits.setWaits([wait({ title: '' })]);
    Waits.apply();
    expect(bridge.update).toHaveBeenCalledTimes(1);
    expect(bridge.update).toHaveBeenCalledWith('conv-1', { title: 'ENG-7226' });
  });

  test('a conversation resumed under a new id takes its wait along', () => {
    Waits.setWaits([wait()]);
    updateTerminal(1, { claudeSessionId: 'conv-1b' });
    Waits.apply();
    expect(bridge.rekey).toHaveBeenCalledWith('conv-1', 'conv-1b');
  });
});

describe('a due wait is settled', () => {
  test('by its conversation working again after it was seen idle, not by a reopened tab loading', () => {
    Waits.setWaits([wait({ at: ago(1000), dueAt: ago(500) })]);
    updateTerminal(1, { status: 'loading' });
    Waits.apply();
    expect(bridge.clear).not.toHaveBeenCalled();
    updateTerminal(1, { status: 'working' });
    Waits.apply();
    expect(bridge.clear).toHaveBeenCalledWith('conv-1');
  });

  test('by its tab being closed: a closed due tab was seen and set aside', () => {
    Waits.setWaits([wait({ at: ago(1000), dueAt: ago(500) })]);
    const map = new Map(terminalsState.get().terminals);
    map.delete(1);
    terminalsState.set({ terminals: map });
    Waits.apply();
    expect(bridge.clear).toHaveBeenCalledWith('conv-1');
  });

  test('never while it is still ahead, whatever the conversation does', () => {
    Waits.setWaits([wait()]);
    updateTerminal(1, { status: 'working' });
    Waits.apply();
    expect(bridge.clear).not.toHaveBeenCalled();
  });
});

describe('bringing a due conversation back', () => {
  beforeEach(async () => {
    await Waits.init({ notify });
  });

  test('resuming on its own: its prompt is sent into the open tab, then the wait settled', async () => {
    TM.sendToTab.mockImplementation(() => {
      updateTerminal(1, { status: 'working' });
      return { ok: true };
    });
    await Waits.bringBack(wait({ at: ago(1000), dueAt: ago(500), auto: true }));
    expect(TM.sendToTab).toHaveBeenCalledWith('t-1', 'Review v2 by hand.', { background: true });
    expect(TM.resumeSession).not.toHaveBeenCalled();
    expect(bridge.clear).toHaveBeenCalledWith('conv-1');
    expect(notify).toHaveBeenCalledWith('done', expect.stringContaining('ENG-7226'), 'window closes', 1);
  });

  test('waiting on the user: a closed conversation is reopened in the background, as a chat, and nothing is sent', async () => {
    const map = new Map(terminalsState.get().terminals);
    map.delete(1);
    terminalsState.set({ terminals: map });
    TM.resumeSession.mockImplementation(async () => {
      const next = new Map(terminalsState.get().terminals);
      next.set(9, { project, mode: 'chat', name: 'ENG-7226', tabId: 't-9', status: 'ready', claudeSessionId: 'conv-1', chatView: {} });
      terminalsState.set({ terminals: next });
      return 9;
    });
    await Waits.bringBack(wait({ at: ago(1000), dueAt: ago(500) }));
    expect(TM.resumeSession).toHaveBeenCalledWith(project, 'conv-1', { mode: 'chat', background: true, name: 'ENG-7226', nameCustom: true, cwd: '/code/acme' });
    expect(TM.sendToTab).not.toHaveBeenCalled();
    expect(bridge.clear).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('done', expect.stringContaining('ENG-7226'), 'window closes', 9);
  });

  test('once per date in a launch, and said even when its project is gone, then lifted', async () => {
    const w = wait({ at: ago(1000), dueAt: ago(500), projectId: 'gone', cwd: '/nowhere' });
    const map = new Map(terminalsState.get().terminals);
    map.delete(1);
    terminalsState.set({ terminals: map });
    await Waits.bringBack(w);
    await Waits.bringBack(w);
    expect(TM.resumeSession).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    // No tab could ever lift it, and it would come back at every launch.
    expect(bridge.clear).toHaveBeenCalledWith('conv-1');
  });

  test('a wait that came due while the app was closed waits for the restored tabs', async () => {
    Waits._resetForTests();
    bridge.list.mockResolvedValue({ success: true, waits: [wait({ at: ago(3600e3), dueAt: ago(3500e3) })] });
    await Waits.init({ notify });
    expect(notify).not.toHaveBeenCalled();
    Waits.ready();
    await new Promise((r) => setTimeout(r, 0));
    expect(notify).toHaveBeenCalledWith('done', expect.any(String), expect.stringMatching(/window closes · .+/), 1);
  });
});

describe('from the banner and the tab menu', () => {
  test('Resume sends the prompt the wait was left with; Lift clears; the switch updates', async () => {
    Waits.setWaits([wait({ at: ago(1000), dueAt: ago(500) })]);
    TM.sendToTab.mockImplementation(() => {
      updateTerminal(1, { status: 'working' });
      return { ok: true };
    });
    expect(await Waits.resumeNow(1)).toBe(true);
    expect(TM.sendToTab).toHaveBeenCalledWith('t-1', 'Review v2 by hand.', { background: true });
    expect(bridge.clear).toHaveBeenCalledWith('conv-1');

    await Waits.clearFor(1);
    expect(bridge.clear).toHaveBeenCalledTimes(2);
    await Waits.setAuto(1, true);
    expect(bridge.update).toHaveBeenCalledWith('conv-1', { auto: true });
    expect(await Waits.resumeNow(2)).toBe(false);
  });
});
