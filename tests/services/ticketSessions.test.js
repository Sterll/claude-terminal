/**
 * A ticket's session in its own worktree (services/TicketSessions.js): its
 * branch, its worktree (reused when it exists), what it is told first, and
 * the chat it opens. TerminalManager and the git bridge are faked.
 */

jest.mock('../../src/renderer/ui/components/TerminalManager', () => ({
  createTerminal: jest.fn(),
}));

const path = require('path');
const TicketSessions = require('../../src/renderer/services/TicketSessions');
const TM = require('../../src/renderer/ui/components/TerminalManager');

const project = { id: 'p1', name: 'demo-app', path: '/code/demo-app' };
// Built with the platform's own path module, as the service does for a local project.
const beside = (name) => path.join(path.dirname(project.path), name);
const issue = (over = {}) => ({ key: 'DEMO-101', ref: 'fake:DEMO-101', title: 'Fix the lógin: form!', url: 'https://tracker.example/DEMO-101', state: { name: 'Todo', category: 'todo' }, ...over });
let api;

beforeEach(() => {
  jest.clearAllMocks();
  TM.createTerminal.mockResolvedValue(42);
  api = {
    git: {
      worktreeList: jest.fn(async () => ({ success: true, worktrees: [{ path: '/code/demo-app', branch: 'main', isMain: true }] })),
      branches: jest.fn(async () => ({ local: ['main'], remote: [] })),
      worktreeCreate: jest.fn(async () => ({ success: true })),
    },
  };
  window.electron_api = api;
});

describe('a ticket\'s branch and worktree', () => {
  test('the tracker\'s branch name wins; otherwise the key and a plain slug of the title', () => {
    expect(TicketSessions.branchFor(issue({ branchName: 'ada/demo-101-login' }))).toBe('ada/demo-101-login');
    expect(TicketSessions.branchFor(issue())).toBe('demo-101-fix-the-login-form');
    expect(TicketSessions.branchFor({ key: 'DEMO-7', title: '' })).toBe('demo-7');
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
});
