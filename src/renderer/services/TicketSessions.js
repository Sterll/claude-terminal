/**
 * A ticket's session in a worktree of its own: one chat session working on
 * one ticket, in its own git worktree and branch, with the ticket linked and
 * its brief as its first message.
 *
 * Three ways in:
 *   - the Tickets screen (panels/IssuesPanel.js, "In its own worktree"), so
 *     that two tickets worked on at once do not share, and trample, one
 *     folder. The brief waits in the composer there, as it always did.
 *   - a session's Tickets tab (chat/ticketsTab.js, forTab): one ticket, or
 *     every linked ticket without a session yet, each sent its brief at once
 *     in that session's topic. This is how a topic's pilot hands its work
 *     out; a session in no topic starts one first, and pilots it.
 *   - a found-work report on a pilot's card (services/PilotReports.js), once
 *     its ticket is created.
 *
 * The worktree sits beside the project as `<project>-<branch>`, the rule the
 * "New worktree" modal uses; the branch is the tracker's suggested name when
 * there is one, else `key-slug`. A branch or a worktree that already exists
 * is reused, never recreated. A session is not: a ticket that has one, in any
 * topic, or a worktree a Claude tab already works in, opens nothing more, and
 * the caller is handed that tab to bring forward (launch).
 *
 * The session records the ticket it works on (`ticketRef`, and the tracker
 * connection it came from), saved with the tab: that is how the Tickets tab
 * finds the session already on a ticket, and how a report the session sends
 * its pilot can become a ticket in the same tracker and team.
 */

'use strict';

const { t } = require('../i18n');
const { isRemoteProject } = require('../../shared/remote-capabilities');
const { shortKey } = require('../../shared/issue-trackers');
const remotePathLib = require('../../shared/remote-path');

const api = () => window.electron_api;
const TM = () => require('../ui/components/TerminalManager');
const terminals = () => require('../state/terminals.state');

const keyOf = (ref) => String(ref || '').slice(String(ref || '').indexOf(':') + 1);

/**
 * A key as a branch can carry it: `eng-142`, and for a key that names its
 * repository (`owner/repo#123`) its number alone, since the branch is in a
 * repository already, `/` would make folders of it and `#` starts a comment
 * in a shell.
 */
function branchKey(key) {
  const s = String(key || '');
  return s.slice(s.lastIndexOf('#') + 1).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** The branch a ticket's session works on: the tracker's suggestion, else `key-slug-of-title`. */
function branchFor(issue) {
  if (issue?.branchName) return issue.branchName;
  const slug = String(issue?.title || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40).replace(/-+$/, '');
  const key = branchKey(issue?.key);
  // A branch named by digits alone reads as a commit to git and to people.
  return [!key || (!slug && /^\d+$/.test(key)) ? 'ticket' : '', key, slug].filter(Boolean).join('-');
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
function briefFor(issue, { dir, branch, topicName = '', pilot = false }) {
  const { issueAsText } = require('./mention-sources/issue.source');
  const lines = [
    `This session works on ticket ${issue.key} alone${topicName ? `, one of the sessions of the topic "${topicName}"` : ''}.`,
    `It runs in its own git worktree, \`${dir}\`, on the branch \`${branch}\`. Other sessions work on the other tickets in theirs: leave their work alone.`,
  ];
  // A topic with a pilot to report to (main/services/PilotGuard.js). Said in
  // the brief as well as in the tool's description: a session that does not
  // know it has a pilot files what it finds itself, and ends its turns on
  // summaries nobody reads.
  if (pilot) {
    lines.push('If you come across work outside this ticket (a bug, a follow-up, a change another part of the code needs), do not do it here, and do not file a ticket for it either: report it to the topic\'s pilot session with the `mcp__claude-terminal__pilot_report` tool, where the user decides whether it becomes a ticket and a session of its own, then carry on with this ticket.');
    // Questions stay here, where the context is: each one sent up costs the
    // pilot a turn to ask it and another to relay the answer.
    lines.push('Ask the user what this ticket needs decided here, with AskUserQuestion. Only a decision that changes the topic\'s plan or another session\'s work (the topic\'s scope, which ticket goes first, a choice another session builds on) goes to the pilot, with the same tool and `question: true`: the pilot asks the user and sends you the answer.');
    // Ready but not landed: without a word the pilot never learns it, and
    // both wait on the other.
    lines.push('When a pull request is ready (its checks green) and you have nothing left to do until it is reviewed or merged, tell the pilot with the same tool and `ready: true`: the links in `prs`, one line of proof in `proof`. Then end your turn: a summary alone never reaches the pilot.');
    // The handoff (services/PilotReports.js): the pilot starts what comes next.
    lines.push('Once the ticket\'s work has landed (its pull requests merged, and deployed if it ships), tell the pilot with the same tool and `done: true`, in a few lines: what landed, the pull request links in `prs`, one line of proof in `proof`, and what it unblocks. The checks, review and logs stay here, where the pilot can read them.');
  }
  lines.push('When the work is done and tested, push the branch and open a pull request for it.', '', issueAsText(issue));
  return lines.join('\n');
}

/**
 * The tab already working on a ticket, in any topic and any project, or null.
 * Not only the caller's topic: a ticket started from the Tickets screen sits
 * in a topic of its own, and its worktree is the one ensureWorktree reuses,
 * so a second session opened for it from a pilot's Tickets tab worked in the
 * same checkout as the first. One in `topicId` is preferred when there are
 * several (sessions opened before that was refused).
 */
function sessionFor(ref, topicId = null) {
  if (!ref) return null;
  let any = null;
  for (const [id, td] of terminals().terminalsState.get().terminals) {
    if (td?.ticketRef !== ref) continue;
    if (topicId && td.topic?.id === topicId) return id;
    if (any == null) any = id;
  }
  return any;
}

// A folder as compared: one kind of separator, no trailing one, and a Windows
// drive path in one case, since git lists worktrees with forward slashes and
// a tab gets its folder from path.join.
const folderKey = (p) => {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
};

/**
 * The Claude tab (a chat, or a terminal running Claude) open in a folder, or
 * null. Two sessions in one worktree edit the same files on the same branch
 * under each other, whatever ticket each was opened for.
 */
function sessionIn(dir) {
  const want = folderKey(dir);
  if (!want) return null;
  for (const [id, td] of terminals().terminalsState.get().terminals) {
    const claude = td?.mode === 'chat' || (td?.mode === 'terminal' && td.isBasic === false && !td.type);
    if (claude && folderKey(td.cwd || td.project?.path) === want) return id;
  }
  return null;
}

/**
 * Why launch opened nothing: a session is already there. The error carries
 * that session's tab, for a caller that brings it forward instead.
 */
function sessionExists(message, tabId) {
  const err = new Error(message);
  err.code = 'SESSION_EXISTS';
  err.tabId = tabId;
  return err;
}

/**
 * Record on a tab the ticket it works on, and the tracker connection it came
 * from, for the tab opened from a ticket here or by an agent's
 * `terminal_create` with a `ticket`.
 */
function markTicket(id, ref, connectionId) {
  if (id == null || !ref || !terminals().getTerminal(id)) return;
  terminals().updateTerminal(id, { ticketRef: ref, ticketConnectionId: connectionId || null });
}

/**
 * Open a chat session on a ticket, in its own worktree. Throws when the
 * worktree cannot be made: a session the user asked to keep apart is not
 * opened in the project's folder instead.
 * @param {{ project: Object, topic?: Object|null, connectionId: string, ref?: string, issue?: Object,
 *           send?: boolean, background?: boolean, onStep?: (step: 'worktree'|'session') => void }} p
 *   `issue`: the ticket as the tracker gave it, read by `ref` when missing.
 *   `send`: the brief is sent at once; otherwise it waits in the composer.
 *   `background`: the new tab does not take the user off the one they are on.
 *   `onStep`: told each long step as it starts, for a caller that shows
 *   progress (`git worktree add` checks out every file: seconds).
 * @returns {Promise<{ id: string|number|null, dir: string, branch: string }>}
 */
async function launch({ project, topic = null, connectionId, ref = null, issue = null, send = false, background = false, onStep = null }) {
  let ticket = issue;
  if (!ticket) {
    const res = await api().issueTrackers.getIssue(connectionId, keyOf(ref)).catch(() => null);
    if (!res?.ok) throw new Error(res?.error || t('ticketSessions.unreadable', { key: keyOf(ref) }));
    ticket = res.issue;
  }
  // The ticket's own session, wherever it is, rather than a second one.
  const existing = sessionFor(ticket.ref || ref, topic?.id || null);
  if (existing != null) {
    throw sessionExists(t('ticketSessions.hasSession', { key: ticket.key, name: terminals().getTerminal(existing)?.name || '' }), existing);
  }
  const branch = branchFor(ticket);
  onStep?.('worktree');
  const dir = await ensureWorktree(project, branch);
  // ensureWorktree reuses the worktree already on the branch: a session there
  // (opened by hand, or before its ticket was recorded) would be joined by a
  // second one, its brief sent at once, in the same checkout.
  const inDir = sessionIn(dir);
  if (inDir != null) {
    throw sessionExists(t('ticketSessions.worktreeBusy', { dir, name: terminals().getTerminal(inDir)?.name || '' }), inDir);
  }
  onStep?.('session');
  const pilot = !!topic && TM().pilotOf?.(topic.id) != null;
  const brief = briefFor(ticket, { dir, branch, topicName: topic?.name || '', pilot });
  const { getSetting } = require('../state/settings.state');
  const id = await TM().createTerminal(project, {
    mode: 'chat',
    cwd: dir,
    // The key says which ticket, the title what it is; locked, so the first
    // message (the brief) does not rename it.
    name: `${shortKey(ticket.key)} ${ticket.title || ''}`.trim().slice(0, 48),
    nameCustom: true,
    initialTickets: [{ ref: ticket.ref || ref, connectionId, title: ticket.title }],
    ...(send ? { initialPrompt: brief } : { draftPrompt: brief }),
    skipPermissions: getSetting('skipPermissions'),
    ...(background ? { background: true } : {}),
    // The topic chosen on the Tickets screen, else the ticket's own
    // (terminal/topics.js ticketTopic), or the topic a pilot hands it out in.
    ...(topic ? { topic } : {}),
  });
  markTicket(id, ticket.ref || ref, connectionId);
  // Handed out in a topic with a pilot, its brief sent at once: the session
  // owes the pilot a word on it (services/PilotReports.js).
  if (id != null && pilot && send) require('./PilotReports').owe(id);
  return { id, dir, branch };
}

/**
 * A session's Tickets tab, bound to that session: what it can show and do
 * about sessions per ticket (chat/ticketsTab.js).
 * @param {() => string|number|null} getTabId
 */
function forTab(getTabId) {
  const tab = () => {
    const id = getTabId();
    const td = id != null ? terminals().getTerminal(id) : null;
    return td ? { id, td } : null;
  };
  return {
    /** The tab working on a ticket, this tab's topic first, then any other; or null. */
    sessionFor(ref) {
      return sessionFor(ref, tab()?.td.topic?.id || null);
    },
    /**
     * What handing tickets out makes of this tab: `'new-topic'` when it is in
     * no topic (one is made first, which it pilots), `'pilot'` when its topic
     * has no pilot yet (it becomes it), null otherwise.
     */
    becomes() {
      const cur = tab();
      if (!cur) return null;
      if (!cur.td.topic) return 'new-topic';
      return TM().pilotOf(cur.td.topic.id) == null ? 'pilot' : null;
    },
    /** Bring a tab forward; a dataset id is a string, a PTY tab's id a number. */
    reveal(tabId) {
      for (const id of terminals().terminalsState.get().terminals.keys()) {
        if (String(id) === String(tabId)) { TM().revealTab?.(id); return; }
      }
    },
    /**
     * A session for each of these tickets that has none yet, in any topic,
     * each sent its brief at once, in the background. With no topic yet, one
     * is made first with this tab as its pilot; in a topic without a pilot,
     * this tab becomes it: the sessions it opens report to it.
     *
     * Asked for one ticket that has a session already (opened meanwhile, or
     * in a worktree another session works in), that session is brought
     * forward instead: the button the user clicked said "open its session".
     * @param {Array<{ ref: string, connectionId: string }>} links
     * @returns {Promise<{ opened: number, failed: Array<{ key: string, error: string }> }>}
     */
    async open(links) {
      const cur = tab();
      if (!cur) return { opened: 0, failed: [] };
      const alone = links.length === 1;
      const already = alone ? sessionFor(links[0].ref, cur.td.topic?.id || null) : null;
      if (already != null) {
        TM().revealTab?.(already);
        return { opened: 0, failed: [] };
      }
      let topic = cur.td.topic || null;
      if (!topic) {
        topic = await TM().newTopicFromTab(cur.id);
        if (!topic) return { opened: 0, failed: [] };
      } else if (TM().pilotOf(topic.id) == null) {
        TM().setTopicPilot(cur.id);
      }
      const projectId = cur.td.parentProjectId || cur.td.project?.id;
      const project = require('../state/projects.state').getProject(projectId) || cur.td.project;
      const failed = [];
      let opened = 0;
      for (const link of links) {
        if (sessionFor(link.ref) != null) continue;
        try {
          const res = await launch({ project, topic, connectionId: link.connectionId, ref: link.ref, send: true, background: true });
          if (res.id != null) opened++;
        } catch (e) {
          failed.push({ key: keyOf(link.ref), error: e.message });
          if (alone && e.code === 'SESSION_EXISTS') TM().revealTab?.(e.tabId);
        }
      }
      return { opened, failed };
    },
  };
}

module.exports = { branchFor, worktreePathFor, ensureWorktree, briefFor, sessionFor, sessionIn, markTicket, launch, forTab };
