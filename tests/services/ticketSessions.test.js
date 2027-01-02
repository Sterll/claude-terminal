/**
 * A ticket's session in its own worktree (services/TicketSessions.js): its
 * branch, its worktree (reused when it exists), what it is told first, the
 * chat it opens, and how a session hands its tickets out from its Tickets
 * tab, becoming its topic's pilot. TerminalManager and the bridge are faked;
 * the tabs' state is real.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  createTerminal: jest.fn(),
  newTopicFromTab: jest.fn(),
  setTopicPilot: jest.fn(),
  pilotOf: jest.fn(() => null),
  revealTab: jest.fn(),
}));

const path = require('path');
const { execFileSync } = require('child_process');
const TicketSessions = require('../../src/renderer/services/TicketSessions');
const TM = require('../../src/renderer/ui/components/TerminalManager');
const { terminalsState, getTerminal } = require('../../src/renderer/state/terminals.state');
const projects = require('../../src/renderer/state/projects.state');

const project = { id: 'p1', name: 'demo-app', path: '/code/demo-app' };
// Built with the platform's own path module, as the service does for a local project.
const beside = (name) => path.join(path.dirname(project.path), name);
const issue = (over = {}) => ({ key: 'DEMO-101', ref: 'fake:DEMO-101', title: 'Fix the lógin: form!', url: 'https://tracker.example/DEMO-101', state: { name: 'Todo', category: 'todo' }, ...over });
let api;
let nextId;

beforeEach(() => {
  jest.clearAllMocks();
  TM.pilotOf.mockReturnValue(null);
  nextId = 42;
  projects.projectsState.set({ projects: [project], folders: [], rootOrder: [] });
  terminalsState.set({ terminals: new Map([[1, { project, mode: 'chat', status: 'ready', name: 'Checkout plan' }]]), activeTerminal: 1 });
  // A tab in the state, as createTerminal makes one.
  TM.createTerminal.mockImplementation(async (proj, opts) => {
    const id = nextId++;
    const terminals = new Map(terminalsState.get().terminals);
    terminals.set(id, { project: proj, mode: 'chat', status: 'ready', name: opts.name, ...(opts.topic ? { topic: opts.topic } : {}) });
    terminalsState.set({ terminals });
    return id;
  });
  api = {
    git: {
      worktreeList: jest.fn(async () => ({ success: true, worktrees: [{ path: '/code/demo-app', branch: 'main', isMain: true }] })),
      branches: jest.fn(async () => ({ local: ['main'], remote: [] })),
      worktreeCreate: jest.fn(async () => ({ success: true })),
    },
    issueTrackers: { getIssue: jest.fn(async (_c, key) => ({ ok: true, issue: issue({ key, ref: `fake:${key}`, title: `Ticket ${key}` }) })) },
  };
  window.electron_api = api;
});

describe('a ticket\'s branch and worktree', () => {
  test('the tracker\'s branch name wins; otherwise the key and a plain slug of the title', () => {
    expect(TicketSessions.branchFor(issue({ branchName: 'ada/demo-101-login' }))).toBe('ada/demo-101-login');
    expect(TicketSessions.branchFor(issue())).toBe('demo-101-fix-the-login-form');
    expect(TicketSessions.branchFor({ key: 'DEMO-7', title: '' })).toBe('demo-7');
  });

  test('a key that names its repository gives its number: the branch is in a repository already', () => {
    expect(TicketSessions.branchFor({ key: 'acme/api.server#123', title: 'Rate limit: the /public endpoints' })).toBe('123-rate-limit-the-public-endpoints');
    // Digits alone would read as a commit.
    expect(TicketSessions.branchFor({ key: 'acme/app#123', title: '' })).toBe('ticket-123');
    expect(TicketSessions.branchFor({ key: 'acme/app#123', title: '修复崩溃' })).toBe('ticket-123');
    expect(TicketSessions.branchFor({ key: '#7', title: 'Crash' })).toBe('7-crash');
    expect(TicketSessions.branchFor({})).toBe('ticket');
  });

  test('git takes every branch name made from a key', () => {
    const keys = ['DEMO-7', 'acme/api.server#123', '#7', 'a/b.lock#1', 'acme/-app-#9', ''];
    const titles = ['Fix the lógin: form!', '', '..', '@{u} ~ ^ : ? * [', 'ends with .lock', '-dash first', 'x'.repeat(300)];
    for (const key of keys) {
      for (const title of titles) {
        const branch = TicketSessions.branchFor({ key, title });
        expect(execFileSync('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8' }).trim()).toBe(branch);
      }
    }
  });

  test('beside the project, as the "New worktree" modal puts it', () => {
    expect(TicketSessions.worktreePathFor(project, 'ada/demo-101')).toBe(beside('demo-app-ada-demo-101'));
  });

  test('a remote project\'s worktree stays on its host, in POSIX form', () => {
    const remote = { id: 'p2', name: 'demo-app', path: 'ssh-remote://abcd1234/srv/demo-app' };
    expect(TicketSessions.worktreePathFor(remote, 'demo-101')).toBe('ssh-remote://abcd1234/srv/demo-app-demo-101');
  });

  test('a worktree already on the branch is reused', async () => {
    api.git.worktreeList.mockResolvedValueOnce({ success: true, worktrees: [{ path: '/code/demo-app-old', branch: 'demo-101-x' }] });
    expect(await TicketSessions.ensureWorktree(project, 'demo-101-x')).toBe('/code/demo-app-old');
    expect(api.git.worktreeCreate).not.toHaveBeenCalled();
  });

  test('an existing branch, here or on the remote, is checked out, never recreated; a new one is created', async () => {
    api.git.branches.mockResolvedValueOnce({ local: ['main', 'demo-101-x'], remote: [] });
    expect(await TicketSessions.ensureWorktree(project, 'demo-101-x')).toBe(beside('demo-app-demo-101-x'));
    expect(api.git.worktreeCreate).toHaveBeenLastCalledWith({ projectPath: '/code/demo-app', worktreePath: beside('demo-app-demo-101-x'), branch: 'demo-101-x' });

    api.git.branches.mockResolvedValueOnce({ local: ['main'], remote: ['demo-102-y'] });
    await TicketSessions.ensureWorktree(project, 'demo-102-y');
    expect(api.git.worktreeCreate).toHaveBeenLastCalledWith({ projectPath: '/code/demo-app', worktreePath: beside('demo-app-demo-102-y'), branch: 'demo-102-y' });

    await TicketSessions.ensureWorktree(project, 'demo-103-z');
    expect(api.git.worktreeCreate).toHaveBeenLastCalledWith({ projectPath: '/code/demo-app', worktreePath: beside('demo-app-demo-103-z'), newBranch: 'demo-103-z' });
  });

  test('git refusing the worktree is an error, not a silent fallback', async () => {
    api.git.worktreeCreate.mockResolvedValueOnce({ success: false, error: 'fatal: not a git repository' });
    await expect(TicketSessions.ensureWorktree(project, 'demo-104')).rejects.toThrow('fatal: not a git repository');
  });
});

describe('launching a ticket\'s session', () => {
  test('a chat in its worktree, named for the ticket, the ticket linked, its brief in the composer', async () => {
    const dir = beside('demo-app-demo-101-fix-the-login-form');
    const res = await TicketSessions.launch({ project, connectionId: 'c1', ref: 'fake:DEMO-101', issue: issue() });
    expect(res).toEqual({ id: 42, dir, branch: 'demo-101-fix-the-login-form' });
    const [proj, opts] = TM.createTerminal.mock.calls[0];
    expect(proj).toBe(project);
    expect(opts).toMatchObject({
      mode: 'chat', cwd: dir, name: 'DEMO-101 Fix the lógin: form!', nameCustom: true,
      initialTickets: [{ ref: 'fake:DEMO-101', connectionId: 'c1', title: 'Fix the lógin: form!' }],
    });
    // Waits for the user: nothing is sent on their behalf.
    expect(opts.initialPrompt).toBeUndefined();
    expect(opts.draftPrompt).toContain('This session works on ticket DEMO-101 alone.');
    expect(opts.draftPrompt).toContain(`\`${dir}\`, on the branch \`demo-101-fix-the-login-form\``);
    expect(opts.draftPrompt).toContain('open a pull request');
    expect(opts.draftPrompt).toContain('DEMO-101: Fix the lógin: form!');
    expect(opts).not.toHaveProperty('topic');
    expect(opts).not.toHaveProperty('background');
    // No pilot to report to: nothing said about one.
    expect(opts.draftPrompt).not.toContain('pilot_report');
    // The ticket it works on, and the tracker it came from, recorded on the tab.
    expect(getTerminal(42)).toMatchObject({ ticketRef: 'fake:DEMO-101', ticketConnectionId: 'c1' });
  });

  test('a key that names its repository: the tab says it short, the brief and the link in full', async () => {
    const github = issue({ key: 'acme/api.server#12', ref: 'github:acme/api.server#12', title: 'Rate limit the public endpoints' });
    const res = await TicketSessions.launch({ project, connectionId: 'c2', ref: github.ref, issue: github });
    expect(res).toMatchObject({ branch: '12-rate-limit-the-public-endpoints', dir: beside('demo-app-12-rate-limit-the-public-endpoints') });
    const opts = TM.createTerminal.mock.calls[0][1];
    expect(opts.name).toBe('api.server#12 Rate limit the public endpoints'.slice(0, 48));
    expect(opts.initialTickets[0].ref).toBe('github:acme/api.server#12');
    expect(opts.draftPrompt).toContain('This session works on ticket acme/api.server#12 alone.');
    expect(getTerminal(42)).toMatchObject({ ticketRef: 'github:acme/api.server#12', ticketConnectionId: 'c2' });
  });

  test('a ticket read by its ref is asked for by its whole key', async () => {
    await TicketSessions.launch({ project, connectionId: 'c2', ref: 'github:acme/api.server#12' });
    expect(api.issueTrackers.getIssue).toHaveBeenCalledWith('c2', 'acme/api.server#12');
  });

  test('in the topic it is given', async () => {
    const topic = { id: 'ticket:c1:DEMO-101', name: 'DEMO-101 Fix the lógin: form!' };
    await TicketSessions.launch({ project, topic, connectionId: 'c1', ref: 'fake:DEMO-101', issue: issue() });
    expect(TM.createTerminal.mock.calls[0][1].topic).toEqual(topic);
  });

  test('no worktree, no session', async () => {
    api.git.worktreeCreate.mockResolvedValueOnce({ success: false, error: 'fatal: not a git repository' });
    await expect(TicketSessions.launch({ project, connectionId: 'c1', issue: issue() })).rejects.toThrow('fatal: not a git repository');
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('sent at once, in the background, the ticket read by its ref when not given', async () => {
    const topic = { id: 'tp1', name: 'Checkout', color: 'blue' };
    await TicketSessions.launch({ project, topic, connectionId: 'c1', ref: 'fake:DEMO-12', send: true, background: true });
    expect(api.issueTrackers.getIssue).toHaveBeenCalledWith('c1', 'DEMO-12');
    const opts = TM.createTerminal.mock.calls[0][1];
    expect(opts).toMatchObject({ name: 'DEMO-12 Ticket DEMO-12', background: true, topic });
    expect(opts.draftPrompt).toBeUndefined();
    expect(opts.initialPrompt).toContain('This session works on ticket DEMO-12 alone, one of the sessions of the topic "Checkout".');
  });

  test('a ticket the tracker cannot read opens nothing, and says which', async () => {
    api.issueTrackers.getIssue.mockResolvedValueOnce({ ok: false, error: 'Not found' });
    await expect(TicketSessions.launch({ project, connectionId: 'c1', ref: 'fake:DEMO-12' })).rejects.toThrow('Not found');
    api.issueTrackers.getIssue.mockRejectedValueOnce(new Error('bridge gone'));
    await expect(TicketSessions.launch({ project, connectionId: 'c1', ref: 'fake:DEMO-12' })).rejects.toThrow('Ticket DEMO-12 could not be read');
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('in a topic with a pilot: found work and tickets go to the pilot, its own questions are asked here, the part ready and the landing are reported', async () => {
    TM.pilotOf.mockReturnValue(1);
    await TicketSessions.launch({ project, topic: { id: 'tp1', name: 'Checkout', color: 'blue' }, connectionId: 'c1', issue: issue(), send: true });
    const brief = TM.createTerminal.mock.calls[0][1].initialPrompt;
    expect(TM.pilotOf).toHaveBeenCalledWith('tp1');
    expect(brief).toContain('do not file a ticket for it either: report it to the topic\'s pilot session with the `mcp__claude-terminal__pilot_report` tool');
    expect(brief).toContain('Ask the user what this ticket needs decided here, with AskUserQuestion');
    expect(brief).toContain('`question: true`');
    expect(brief).toContain('`ready: true`');
    expect(brief).toContain('`done: true`');
  });

  test('sent at once in a topic with a pilot, the session owes the pilot a word on it; left in the composer, or with no pilot, it does not', async () => {
    const topic = { id: 'tp1', name: 'Checkout', color: 'blue' };
    const sent = await TicketSessions.launch({ project, topic, connectionId: 'c1', issue: issue(), send: true });
    expect(getTerminal(sent.id).owesPilotSince).toBeUndefined();
    TM.pilotOf.mockReturnValue(1);
    const handedOut = await TicketSessions.launch({ project, topic, connectionId: 'c1', issue: issue({ key: 'DEMO-102', ref: 'fake:DEMO-102' }), send: true });
    expect(getTerminal(handedOut.id).owesPilotSince).toEqual(expect.any(Number));
    const drafted = await TicketSessions.launch({ project, topic, connectionId: 'c1', issue: issue({ key: 'DEMO-103', ref: 'fake:DEMO-103' }) });
    expect(getTerminal(drafted.id).owesPilotSince).toBeUndefined();
  });

  test('a ticket that has a session already, in any topic, opens nothing: the error names it and carries its tab', async () => {
    terminalsState.set({ terminals: new Map([
      [7, { project, mode: 'chat', status: 'ready', name: 'DEMO-101 Fix', topic: { id: 'tp9', name: 'Elsewhere' }, ticketRef: 'fake:DEMO-101' }],
    ]) });
    const err = await TicketSessions.launch({ project, topic: { id: 'tp1', name: 'Checkout' }, connectionId: 'c1', issue: issue() }).catch((e) => e);
    expect(err).toMatchObject({ code: 'SESSION_EXISTS', tabId: 7, message: 'DEMO-101 already has a session: DEMO-101 Fix' });
    expect(api.git.worktreeCreate).not.toHaveBeenCalled();
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('a worktree a Claude tab works in takes no second chat; a plain shell there does not count', async () => {
    // Listed by git with forward slashes, in another case than the tab's own path (Windows).
    api.git.worktreeList.mockResolvedValue({ success: true, worktrees: [{ path: 'E:/Code/demo-app-demo-101', branch: 'demo-101-fix-the-login-form' }] });
    terminalsState.set({ terminals: new Map([
      [8, { project, mode: 'terminal', isBasic: true, status: 'ready', name: 'shell', cwd: 'E:\\code\\demo-app-demo-101' }],
    ]) });
    await TicketSessions.launch({ project, connectionId: 'c1', issue: issue() });
    expect(TM.createTerminal).toHaveBeenCalledTimes(1);

    TM.createTerminal.mockClear();
    terminalsState.set({ terminals: new Map([
      [9, { project, mode: 'terminal', isBasic: false, status: 'ready', name: 'claude', cwd: 'E:\\code\\demo-app-demo-101\\' }],
    ]) });
    const err = await TicketSessions.launch({ project, connectionId: 'c1', issue: issue() }).catch((e) => e);
    expect(err).toMatchObject({ code: 'SESSION_EXISTS', tabId: 9 });
    expect(err.message).toBe('A session already works in E:/Code/demo-app-demo-101: claude');
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('says which of its two long steps it is at, each as it starts', async () => {
    const seen = [];
    api.git.worktreeCreate.mockImplementationOnce(async () => { seen.push('git worktree add'); return { success: true }; });
    TM.createTerminal.mockImplementationOnce(async () => { seen.push('createTerminal'); return 100; });
    await TicketSessions.launch({ project, connectionId: 'c1', issue: issue(), onStep: (step) => seen.push(step) });
    expect(seen).toEqual(['worktree', 'git worktree add', 'session', 'createTerminal']);
  });
});

describe('from a session\'s Tickets tab', () => {
  const links = [{ ref: 'fake:DEMO-12', connectionId: 'c1' }, { ref: 'fake:DEMO-13', connectionId: 'c1' }];
  const topic = { id: 'tp1', name: 'Checkout', color: 'blue' };

  test('a session in no topic makes one, as its pilot, then hands each ticket out, its brief sent', async () => {
    TM.newTopicFromTab.mockImplementation(async (id) => {
      const made = { id: 'tp-new', name: 'Checkout', color: 'blue' };
      const terminals = new Map(terminalsState.get().terminals);
      terminals.set(id, { ...terminals.get(id), topic: made, topicRole: 'pilot' });
      terminalsState.set({ terminals });
      return made;
    });
    const sessions = TicketSessions.forTab(() => 1);
    expect(sessions.becomes()).toBe('new-topic');
    const res = await sessions.open(links);
    expect(TM.newTopicFromTab).toHaveBeenCalledWith(1);
    expect(res).toEqual({ opened: 2, failed: [] });
    expect(TM.createTerminal.mock.calls.map(([, o]) => [o.name.split(' ')[0], o.topic.id, o.background, !!o.initialPrompt])).toEqual([
      ['DEMO-12', 'tp-new', true, true],
      ['DEMO-13', 'tp-new', true, true],
    ]);
    // Each now works on its ticket: the Tickets tab shows it instead of opening another.
    expect(sessions.sessionFor('fake:DEMO-12')).toBe(42);
    expect(sessions.sessionFor('fake:DEMO-13')).toBe(43);
  });

  test('no name given for the topic: nothing opens', async () => {
    TM.newTopicFromTab.mockResolvedValue(null);
    expect(await TicketSessions.forTab(() => 1).open(links)).toEqual({ opened: 0, failed: [] });
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('in a topic with no pilot it becomes the pilot; a ticket already worked on is skipped; failures are reported', async () => {
    terminalsState.set({ terminals: new Map([
      [1, { project, mode: 'chat', status: 'ready', name: 'Checkout plan', topic }],
      [2, { project, mode: 'chat', status: 'ready', name: 'DEMO-12', topic, ticketRef: 'fake:DEMO-12' }],
    ]) });
    api.git.worktreeCreate.mockResolvedValueOnce({ success: false, error: 'fatal: invalid reference' });
    const sessions = TicketSessions.forTab(() => 1);
    expect(sessions.becomes()).toBe('pilot');
    expect(sessions.sessionFor('fake:DEMO-12')).toBe(2);
    const res = await sessions.open([...links, { ref: 'fake:DEMO-14', connectionId: 'c1' }]);
    expect(TM.setTopicPilot).toHaveBeenCalledWith(1);
    expect(res.opened).toBe(1);
    expect(res.failed).toEqual([{ key: 'DEMO-13', error: 'fatal: invalid reference' }]);
    expect(TM.createTerminal.mock.calls.map(([, o]) => o.name.split(' ')[0])).toEqual(['DEMO-14']);

    sessions.reveal('2');
    expect(TM.revealTab).toHaveBeenCalledWith(2);
  });

  test('a ticket whose session sits in another topic, or another project, has that session: none is opened beside it', async () => {
    const other = { id: 'p9', name: 'other-app', path: '/code/other-app' };
    terminalsState.set({ terminals: new Map([
      [1, { project, mode: 'chat', status: 'ready', name: 'Checkout plan', topic, topicRole: 'pilot' }],
      // Started from the Tickets screen, in the ticket's own topic.
      [3, { project, mode: 'chat', status: 'ready', name: 'DEMO-14', topic: { id: 'ticket:c1:DEMO-14', name: 'DEMO-14' }, ticketRef: 'fake:DEMO-14' }],
      [4, { project: other, mode: 'chat', status: 'ready', name: 'DEMO-15', ticketRef: 'fake:DEMO-15' }],
    ]) });
    TM.pilotOf.mockReturnValue(1);
    const sessions = TicketSessions.forTab(() => 1);
    // The Tickets tab shows these as "show its session", not "open one".
    expect(sessions.sessionFor('fake:DEMO-14')).toBe(3);
    expect(sessions.sessionFor('fake:DEMO-15')).toBe(4);

    // Asked for that one ticket (the row's button, clicked before a redraw): its session comes forward.
    expect(await sessions.open([{ ref: 'fake:DEMO-14', connectionId: 'c1' }])).toEqual({ opened: 0, failed: [] });
    expect(TM.revealTab).toHaveBeenCalledWith(3);
    // Among others: skipped, the rest opened.
    const res = await sessions.open([{ ref: 'fake:DEMO-15', connectionId: 'c1' }, { ref: 'fake:DEMO-16', connectionId: 'c1' }]);
    expect(res).toEqual({ opened: 1, failed: [] });
    expect(TM.createTerminal.mock.calls.map(([, o]) => o.name.split(' ')[0])).toEqual(['DEMO-16']);
    expect(api.git.worktreeCreate).toHaveBeenCalledTimes(1);
  });

  test('a ticket whose worktree a Claude tab already works in: that tab comes forward, no second chat opens there', async () => {
    const dir = beside('demo-app-demo-17-ticket-demo-17');
    terminalsState.set({ terminals: new Map([
      [1, { project, mode: 'chat', status: 'ready', name: 'Checkout plan', topic, topicRole: 'pilot' }],
      // Opened there by hand: no ticket recorded on it.
      [6, { project: { ...project, path: dir }, parentProjectId: 'p1', mode: 'chat', status: 'ready', name: 'By hand' }],
    ]) });
    TM.pilotOf.mockReturnValue(1);
    api.git.worktreeList.mockResolvedValue({ success: true, worktrees: [{ path: dir, branch: 'demo-17-ticket-demo-17' }] });
    const res = await TicketSessions.forTab(() => 1).open([{ ref: 'fake:DEMO-17', connectionId: 'c1' }]);
    expect(res.opened).toBe(0);
    expect(res.failed).toEqual([{ key: 'DEMO-17', error: `A session already works in ${dir}: By hand` }]);
    expect(TM.revealTab).toHaveBeenCalledWith(6);
    expect(TM.createTerminal).not.toHaveBeenCalled();
  });

  test('in a topic that has a pilot already, the sessions join it and this tab stays as it is', async () => {
    terminalsState.set({ terminals: new Map([
      [1, { project, mode: 'chat', status: 'ready', name: 'DEMO-12', topic }],
      [5, { project, mode: 'chat', status: 'ready', name: 'Checkout', topic, topicRole: 'pilot' }],
    ]) });
    TM.pilotOf.mockReturnValue(5);
    const sessions = TicketSessions.forTab(() => 1);
    expect(sessions.becomes()).toBeNull();
    await sessions.open(links.slice(1));
    expect(TM.setTopicPilot).not.toHaveBeenCalled();
    expect(TM.createTerminal.mock.calls[0][1].topic).toEqual(topic);
    // Its pilot's sessions are told they have one.
    expect(TM.createTerminal.mock.calls[0][1].initialPrompt).toContain('pilot_report');
  });
});

describe('a tab marked with its ticket', () => {
  test('only a tab that exists, and only with a ref', () => {
    TicketSessions.markTicket(1, 'fake:DEMO-12', 'c1');
    expect(getTerminal(1)).toMatchObject({ ticketRef: 'fake:DEMO-12', ticketConnectionId: 'c1' });
    TicketSessions.markTicket(99, 'fake:DEMO-13', 'c1');
    expect(getTerminal(99)).toBeUndefined();
    TicketSessions.markTicket(1, '', 'c1');
    expect(getTerminal(1).ticketRef).toBe('fake:DEMO-12');
  });
});
