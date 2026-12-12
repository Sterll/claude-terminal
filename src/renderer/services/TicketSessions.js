/**
 * A ticket's session in a worktree of its own: one chat session working on
 * one ticket, in its own git worktree and branch, with the ticket linked and
 * its brief waiting in the composer.
 *
 * Started from the Tickets screen (panels/IssuesPanel.js, "In its own
 * worktree"), so that two tickets worked on at once do not share, and
 * trample, one folder.
 *
 * The worktree sits beside the project as `<project>-<branch>`, the rule the
 * "New worktree" modal uses; the branch is the tracker's suggested name when
 * there is one, else `key-slug`. A branch or a worktree that already exists
 * is reused, never recreated.
 */

'use strict';

const { isRemoteProject } = require('../../shared/remote-capabilities');
const remotePathLib = require('../../shared/remote-path');

const api = () => window.electron_api;
const TM = () => require('../ui/components/TerminalManager');

/** The branch a ticket's session works on: the tracker's suggestion, else `key-slug-of-title`. */
function branchFor(issue) {
  if (issue?.branchName) return issue.branchName;
  const slug = String(issue?.title || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40).replace(/-+$/, '');
  return [String(issue?.key || 'ticket').toLowerCase(), slug].filter(Boolean).join('-');
}

/** Where its worktree goes: beside the project, as the "New worktree" modal puts it. */
function worktreePathFor(project, branch) {
  const pathOps = isRemoteProject(project) ? remotePathLib : window.electron_nodeModules.path;
  const safe = branch.replace(/[/\\:*?"<>|]/g, '-');
  return pathOps.join(pathOps.dirname(project.path), `${pathOps.basename(project.path)}-${safe}`);
}

/**
 * The worktree for a branch: the one that already has it checked out, else a
 * new one, on the branch if it exists (here or on the remote), else creating it.
 * @returns {Promise<string>} its folder
 */
async function ensureWorktree(project, branch) {
  const git = api().git;
  const list = await git.worktreeList({ projectPath: project.path }).catch(() => null);
  const existing = (list?.worktrees || []).find((w) => w.branch === branch);
  if (existing?.path) return existing.path;
  const worktreePath = worktreePathFor(project, branch);
  // Asked of git rather than read from its error, whose wording is localised.
  // A branch only on the remote is checked out by name: git tracks it.
  const branches = await git.branches({ projectPath: project.path }).catch(() => null);
  const known = branches && !branches.error ? [...(branches.local || []), ...(branches.remote || [])] : [];
  const res = await git.worktreeCreate(known.includes(branch)
    ? { projectPath: project.path, worktreePath, branch }
    : { projectPath: project.path, worktreePath, newBranch: branch });
  if (!res?.success) throw new Error(res?.error || 'git worktree add failed');
  return worktreePath;
}

/**
 * What a ticket's session is told first. In English, like every prompt the
 * app writes for Claude; the ticket itself as the tracker gives it.
 */
function briefFor(issue, { dir, branch }) {
  const { issueAsText } = require('./mention-sources/issue.source');
  return [
    `This session works on ticket ${issue.key} alone.`,
    `It runs in its own git worktree, \`${dir}\`, on the branch \`${branch}\`. Other sessions work on the other tickets in theirs: leave their work alone.`,
    'When the work is done and tested, push the branch and open a pull request for it.',
    '',
    issueAsText(issue),
  ].join('\n');
}

/**
 * Open a chat session on a ticket, in its own worktree, its brief in the
 * composer, unsent. Throws when the worktree cannot be made: a session the
 * user asked to keep apart is not opened in the project's folder instead.
 * @param {{ project: Object, topic?: Object|null, connectionId: string, ref?: string, issue: Object }} p
 * @returns {Promise<{ id: string|number|null, dir: string, branch: string }>}
 */
async function launch({ project, topic = null, connectionId, ref = null, issue }) {
  const branch = branchFor(issue);
  const dir = await ensureWorktree(project, branch);
  const { getSetting } = require('../state/settings.state');
  const id = await TM().createTerminal(project, {
    mode: 'chat',
    cwd: dir,
    // The key says which ticket, the title what it is; locked, so the first
    // message (the brief) does not rename it.
    name: `${issue.key} ${issue.title || ''}`.trim().slice(0, 48),
    nameCustom: true,
    initialTickets: [{ ref: issue.ref || ref, connectionId, title: issue.title }],
    draftPrompt: briefFor(issue, { dir, branch }),
    skipPermissions: getSetting('skipPermissions'),
    // The topic chosen on the Tickets screen, else the ticket's own
    // (terminal/topics.js ticketTopic).
    ...(topic ? { topic } : {}),
  });
  return { id, dir, branch };
}

module.exports = { branchFor, worktreePathFor, ensureWorktree, briefFor, launch };
