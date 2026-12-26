/**
 * Git IPC Handlers
 * Handles git-related IPC communication
 */

const { ipcMain: electronIpcMain } = require('electron');
const remotePath = require('../../shared/remote-path');
const { checkGitAvailable, execGit, readUntrackedHeads, getGitInfo, getGitInfoFull, getGitStatusQuick, findNestedRepos, getGitStatusDetailed, gitPull, gitPush, gitPushBranch, gitMerge, gitMergeAbort, gitMergeContinue, getMergeConflicts, isMergeInProgress, gitClone, gitStageFiles, gitCommit, getProjectStats, getBranches, getCurrentBranch, checkoutBranch, createBranch, deleteBranch, getCommitHistory, getFileDiffResult, getCommitDetailResult, cherryPick, revertCommit, gitUnstageFiles, stashApply, stashDrop, gitStashSave, getWorktrees, createWorktree, removeWorktree, FORCE_UNLOCK, lockWorktree, unlockWorktree, pruneWorktrees, detectWorktree, diffWorktreeBranches, diffWorktreeBranchesWithStats, deleteRemoteBranch, gitFetch, renameBranch, gitRebase, gitRebaseAbort, gitRebaseContinue, getFileHistory, getCommitFileDiffs, getCommitFileDiff, gitBlame, getTags, createTag, deleteTag, pushTag, pushAllTags, getRemotes, resolveConflict, getBranchOrphanCommitCount, gitDiscardFiles, stashPop, stashShow, gitAmendCommit, isRebaseInProgress, gitReset, searchCommitHistory, addRemote, removeRemote } = require('../utils/git');
const { generateCommitMessage, generateMultiCommitMessages, generateSessionRecap, groupFiles } = require('../utils/commitMessageGenerator');
const operations = require('../utils/cancellableOperation');
const { generatePrDescription } = require('../utils/prDescriptionGenerator');
const GitHubAuthService = require('../services/GitHubAuthService');
const SessionGitService = require('../services/SessionGitService');
const { sendFeaturePing } = require('../services/TelemetryService');

// Input validators
const isValidCommitHash = (h) => typeof h === 'string' && /^[a-f0-9]{4,64}$/i.test(h);
const isValidBranchName = (b) => typeof b === 'string' && b.length > 0 && b.length < 256 && !/[^a-zA-Z0-9._\-\/]/.test(b) && !b.includes('..');
const isValidStashRef = (r) => typeof r === 'string' && /^stash@\{\d+\}$/.test(r);
// Remote names go straight into argv - keep them to plain identifiers (no URL, no ext:: transport)
const isValidRemoteName = (n) => typeof n === 'string' && n.length > 0 && n.length < 256 && /^[\w.-]+$/.test(n);
// Only https:// and git@host: remotes - blocks ext::/file://ssh:// and other code-execution transports
const isAllowedRemoteUrl = (u) => typeof u === 'string' && /^(https?:\/\/|git@[\w.-]+:)/i.test(u.trim());

// ── Remote (SSH) projects ───────────────────────────────────────────────────
//
// A `projectPath` that is an ssh-remote:// URI is checked once, here, before
// any handler runs: its profile must be configured on this machine and the
// path must lie inside a registered remote project (or a known worktree of
// one). Anything else is refused before git.js, and therefore before any ssh
// process, is reached. Local paths go straight through, untouched.

/** What each handler answers when its remote path is refused, in that handler's own shape. */
const REMOTE_REFUSALS = {
  'git-current-branch': () => null,
  'git-merge-in-progress': () => false,
  'git-rebase-in-progress': () => false,
  'git-branch-orphan-commits': () => 0,
  'git-worktree-detect': () => ({ isWorktree: false }),
};
const ERROR_SHAPED = new Set([
  'git-info', 'git-info-full', 'project-stats', 'git-status-quick', 'git-branches', 'git-merge-conflicts',
  'git-commit-history', 'git-file-diff', 'git-commit-detail', 'git-search-history',
]);

function remoteRefusal(channel, error) {
  const message = (error && error.message) || 'Remote path refused';
  if (REMOTE_REFUSALS[channel]) return REMOTE_REFUSALS[channel]();
  if (ERROR_SHAPED.has(channel)) return { error: true, message, refused: true };
  return { success: false, error: message, refused: true };
}

/** The project path a git handler was given: the payload itself, or its `projectPath`. */
function payloadProjectPath(payload) {
  if (typeof payload === 'string') return payload;
  return payload && typeof payload === 'object' ? payload.projectPath : undefined;
}

/**
 * An ipcMain whose `handle` validates remote project paths first. Also handed
 * to cancellableOperation, so the operations get the same check.
 * @param {object} ipc - electron's ipcMain
 * @param {(uri: string) => Promise<object>} resolveTarget
 */
function guardRemoteProjectPaths(ipc, resolveTarget) {
  return {
    handle(channel, handler) {
      ipc.handle(channel, async (event, payload, ...rest) => {
        const projectPath = payloadProjectPath(payload);
        if (remotePath.isRemotePath(projectPath)) {
          try {
            await resolveTarget(projectPath);
          } catch (e) {
            return remoteRefusal(channel, e);
          }
        }
        return handler(event, payload, ...rest);
      });
    },
  };
}

/**
 * Commit-message context for untracked files: a directory, a "large" marker or
 * the first 3000 characters, exactly as the local stat/readFile path builds
 * it. Remote work trees answer for every file in one request.
 * @param {string} projectPath
 * @param {Array<{path: string}>} untracked
 * @param {{ largeLabel: (kb: string) => string, header: (p: string) => string }} format
 * @param {AbortSignal} signal
 */
async function remoteUntrackedParts(projectPath, untracked, format, signal) {
  const heads = await readUntrackedHeads(projectPath, untracked.map((f) => f.path), { signal });
  return untracked.map((f) => {
    const head = heads.get(f.path) || { kind: 'missing' };
    if (head.kind === 'dir') return `--- New directory: ${f.path}/`;
    if (head.kind === 'large') return `--- New file: ${f.path} (${format.largeLabel((head.size / 1024).toFixed(0))})`;
    if (head.kind === 'file') {
      const content = head.content.slice(0, 3000);
      return `${format.header(f.path)}\n${content.split('\n').map(l => '+' + l).join('\n')}`;
    }
    return `--- New file: ${f.path}`;
  });
}

/**
 * A commit message proposed from the changes themselves.
 * @param {string} projectPath
 * @param {Array<{ path: string, status: string }>} files
 * @param {{ useAi?: boolean, signal?: AbortSignal }} [options]
 */
async function proposeCommitMessage(projectPath, files, { useAi, signal } = {}) {
  const execGit = (...args) => require('../utils/git').execGit(args[0], args[1], args[2], signal);
  try {
    const path = require('path');
    const fs = require('fs');

    // Build diff context for each file based on its status
    const diffParts = [];

    const trackedFiles = files.filter(f => f.status !== '?');
    const untrackedFiles = files.filter(f => f.status === '?');

    // Tracked files: git diff HEAD
    if (trackedFiles.length > 0) {
      const diff = await execGit(projectPath, ['diff', 'HEAD', '--', ...trackedFiles.map(f => f.path)], 15000);
      if (diff) diffParts.push(diff);
    }

    // Untracked files: read first lines of each to give context (async I/O).
    // A remote work tree answers for all of them in one request.
    if (remotePath.isRemotePath(projectPath)) {
      if (untrackedFiles.length > 0) {
        diffParts.push(...await remoteUntrackedParts(projectPath, untrackedFiles, {
          largeLabel: (kb) => `${kb}KB, binary or large`,
          header: (p) => `--- New file: ${p}\n+++ ${p}`,
        }, signal));
      }
    } else await Promise.all(untrackedFiles.map(async (f) => {
      try {
        const fullPath = path.join(projectPath, f.path);
        const stat = await fs.promises.stat(fullPath);
        if (stat.isDirectory()) {
          diffParts.push(`--- New directory: ${f.path}/`);
        } else if (stat.size > 500000) {
          diffParts.push(`--- New file: ${f.path} (${(stat.size / 1024).toFixed(0)}KB, binary or large)`);
        } else {
          const content = (await fs.promises.readFile(fullPath, 'utf8')).slice(0, 3000);
          diffParts.push(`--- New file: ${f.path}\n+++ ${f.path}\n${content.split('\n').map(l => '+' + l).join('\n')}`);
        }
      } catch (_) {
        diffParts.push(`--- New file: ${f.path}`);
      }
    }));

    const diffContent = diffParts.join('\n\n');
    const result = await generateCommitMessage(files, diffContent, { useAi: useAi !== false, signal });
    return { success: true, ...result };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * Register git IPC handlers
 */
function registerGitHandlers() {
  const ipcMain = guardRemoteProjectPaths(electronIpcMain, (uri) => require('../utils/projectTarget').resolveTarget(uri));

  // Get git info for dashboard (basic)
  ipcMain.handle('git-info', async (event, projectPath) => {
    try {
      return await getGitInfo(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Get full git info for dashboard (comprehensive)
  ipcMain.handle('git-info-full', async (event, projectPath) => {
    try {
      return await getGitInfoFull(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Get project statistics (lines of code, etc.)
  ipcMain.handle('project-stats', async (event, projectPath) => {
    try {
      return await getProjectStats(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Git pull
  ipcMain.handle('git-pull', async (event, { projectPath }) => {
    try {
      sendFeaturePing('git:pull');
      return await gitPull(projectPath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git push
  ipcMain.handle('git-push', async (event, { projectPath }) => {
    try {
      sendFeaturePing('git:push');
      return await gitPush(projectPath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git push a specific branch to origin
  ipcMain.handle('git-push-branch', async (event, { projectPath, branch }) => {
    try {
      sendFeaturePing('git:push');
      return await gitPushBranch(projectPath, branch);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Can this machine run git at all (local `git --version`, no project)
  ipcMain.handle('git-availability', (_event, { force = false } = {}) => checkGitAvailable({ force: !!force }));

  // Git status (quick check)
  ipcMain.handle('git-status-quick', async (event, { projectPath }) => {
    try {
      return await getGitStatusQuick(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Repositories in the sub-folders of a project that is not one itself
  ipcMain.handle('git-nested-repos', async (event, { projectPath }) => {
    try {
      return await findNestedRepos(projectPath);
    } catch (err) {
      return { ok: false, error: err.message, repos: [] };
    }
  });

  // Get list of branches
  ipcMain.handle('git-branches', async (event, { projectPath }) => {
    try {
      return await getBranches(projectPath, { skipFetch: false });
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Get current branch
  // Everything the chat's Git tab shows about one folder, in one call (SessionGitService).
  ipcMain.handle('git-session-summary', async (event, { projectPath }) => {
    try {
      return await SessionGitService.summary(projectPath);
    } catch (err) {
      return { isRepo: false, error: err.message };
    }
  });

  // One session's own worktrees and pull requests (SessionGitService.overview).
  ipcMain.handle('git-session-overview', async (event, { projectPath, sessionId }) => {
    try {
      return await SessionGitService.overview({ projectPath, sessionId });
    } catch (err) {
      return { isRepo: false, error: err.message };
    }
  });

  ipcMain.handle('git-current-branch', async (event, { projectPath }) => {
    try {
      return await getCurrentBranch(projectPath);
    } catch (err) {
      return null;
    }
  });

  // Checkout branch
  ipcMain.handle('git-checkout', async (event, { projectPath, branch }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    try {
      return await checkoutBranch(projectPath, branch);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git merge
  ipcMain.handle('git-merge', async (event, { projectPath, branch }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    try {
      return await gitMerge(projectPath, branch);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git merge abort
  ipcMain.handle('git-merge-abort', async (event, { projectPath }) => {
    try {
      return await gitMergeAbort(projectPath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git merge continue
  ipcMain.handle('git-merge-continue', async (event, { projectPath }) => {
    try {
      return await gitMergeContinue(projectPath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get merge conflicts
  ipcMain.handle('git-merge-conflicts', async (event, { projectPath }) => {
    try {
      return await getMergeConflicts(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Check if merge in progress
  ipcMain.handle('git-merge-in-progress', async (event, { projectPath }) => {
    try {
      return await isMergeInProgress(projectPath);
    } catch (err) {
      return false;
    }
  });

  // Resolve a merge conflict with ours/theirs strategy
  ipcMain.handle('git-resolve-conflict', async (event, { projectPath, filePath, strategy }) => {
    if (!filePath || typeof filePath !== 'string') return { success: false, error: 'Invalid file path' };
    if (strategy !== 'ours' && strategy !== 'theirs') return { success: false, error: 'Invalid strategy' };
    return resolveConflict(projectPath, filePath, strategy);
  });

  // Get orphan commit count for a branch
  ipcMain.handle('git-branch-orphan-commits', async (event, { projectPath, branch }) => {
    if (!isValidBranchName(branch)) return 0;
    return getBranchOrphanCommitCount(projectPath, branch);
  });

  // Git clone (auto-uses GitHub token if available)
  operations.handle(ipcMain, 'git-clone', async (event, { repoUrl, targetPath }, signal, progress) => {
    // A remote destination clones on its host, with the host's own
    // credentials: the local GitHub token is never fetched for it, so it can
    // reach neither the remote command line nor its environment.
    if (remotePath.isRemotePath(targetPath)) {
      const { profileId, path: dir } = remotePath.parse(targetPath);
      const { cloneOnHost } = require('./ssh.ipc');
      const result = await cloneOnHost({ profileId, url: repoUrl, path: dir, signal, progress });
      return result.success ? { ...result, path: remotePath.format(profileId, result.path) } : result;
    }
    if (!require('../utils/rendererSecurity').permitted(targetPath, true)) throw new Error('Project destination is not authorized');
    // Validate URL scheme to prevent file:// or other dangerous protocols
    if (!repoUrl || typeof repoUrl !== 'string') return { success: false, error: 'Invalid repository URL' };
    const allowed = /^(https?:\/\/|git@[\w.-]+:)/i;
    if (!allowed.test(repoUrl.trim())) return { success: false, error: 'Only https:// and git@ URLs are allowed' };
    try {
      // Get GitHub token if available
      const token = repoUrl.startsWith('https://') && GitHubAuthService.parseGitHubRemote(repoUrl) ? await GitHubAuthService.getTokenForGit() : null;
      return await gitClone(repoUrl, targetPath, { token, signal, onProgress: message => progress({ message }) });
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Git status detailed (for changes panel)
  ipcMain.handle('git-status-detailed', async (event, { projectPath }) => {
    try {
      return await getGitStatusDetailed(projectPath);
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Stage specific files
  ipcMain.handle('git-stage-files', async (event, { projectPath, files }) => {
    try {
      return await gitStageFiles(projectPath, files);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create commit
  ipcMain.handle('git-commit', async (event, { projectPath, message }) => {
    try {
      sendFeaturePing('git:commit');
      return await gitCommit(projectPath, message);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create a new branch
  ipcMain.handle('git-create-branch', async (event, { projectPath, branch }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    try {
      return await createBranch(projectPath, branch);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete a branch
  ipcMain.handle('git-delete-branch', async (event, { projectPath, branch, force }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    try {
      return await deleteBranch(projectPath, branch, force);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get paginated commit history
  ipcMain.handle('git-commit-history', async (event, { projectPath, skip, limit, branch, allBranches }) => {
    try {
      return await getCommitHistory(projectPath, { skip, limit, branch, allBranches });
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Get file diff
  // Resolves to the diff string on success, or { error: true, message } - an
  // empty diff means "no changes", so a failure must not resolve to '' / null.
  ipcMain.handle('git-file-diff', async (event, { projectPath, filePath, staged }) => {
    try {
      const result = await getFileDiffResult(projectPath, filePath, staged);
      if (!result.ok) return { error: true, message: result.error };
      return result.diff;
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Get commit detail
  // Same contract as git-file-diff: string on success, { error: true, message } otherwise.
  ipcMain.handle('git-commit-detail', async (event, { projectPath, commitHash }) => {
    if (!isValidCommitHash(commitHash)) return { error: true, message: 'Invalid commit hash' };
    try {
      const result = await getCommitDetailResult(projectPath, commitHash);
      if (!result.ok) return { error: true, message: result.error };
      return result.detail;
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Cherry-pick a commit
  ipcMain.handle('git-cherry-pick', async (event, { projectPath, commitHash }) => {
    if (!isValidCommitHash(commitHash)) return { success: false, error: 'Invalid commit hash' };
    try {
      return await cherryPick(projectPath, commitHash);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Revert a commit
  ipcMain.handle('git-revert', async (event, { projectPath, commitHash }) => {
    if (!isValidCommitHash(commitHash)) return { success: false, error: 'Invalid commit hash' };
    try {
      return await revertCommit(projectPath, commitHash);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Unstage files
  ipcMain.handle('git-unstage-files', async (event, { projectPath, files }) => {
    try {
      return await gitUnstageFiles(projectPath, files);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Apply stash
  ipcMain.handle('git-stash-apply', async (event, { projectPath, stashRef }) => {
    if (!isValidStashRef(stashRef)) return { success: false, error: 'Invalid stash reference' };
    try {
      return await stashApply(projectPath, stashRef);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Drop stash
  ipcMain.handle('git-stash-drop', async (event, { projectPath, stashRef }) => {
    if (!isValidStashRef(stashRef)) return { success: false, error: 'Invalid stash reference' };
    try {
      return await stashDrop(projectPath, stashRef);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Save stash
  ipcMain.handle('git-stash-save', async (event, { projectPath, message }) => {
    try {
      return await gitStashSave(projectPath, message);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Generate commit message from file statuses and diff
  operations.handle(ipcMain, 'git-generate-commit-message', (event, { projectPath, files, useAi }, signal) => proposeCommitMessage(projectPath, files, { useAi, signal }));

  // Generate multi-commit messages (one per file group)
  operations.handle(ipcMain, 'git-generate-multi-commit', async (event, { projectPath, files, useAi }, signal) => {
    const execGit = (...args) => require('../utils/git').execGit(args[0], args[1], args[2], signal);
    try {
      const path = require('path');
      const fs = require('fs');

      const groups = groupFiles(files);
      const diffs = {};

      for (const g of groups) {
        const diffParts = [];
        const tracked = g.files.filter(f => f.status !== '?');
        const untracked = g.files.filter(f => f.status === '?');

        if (tracked.length > 0) {
          const diff = await execGit(projectPath, ['diff', 'HEAD', '--', ...tracked.map(f => f.path)], 15000);
          if (diff) diffParts.push(diff);
        }

        if (remotePath.isRemotePath(projectPath)) {
          if (untracked.length > 0) {
            diffParts.push(...await remoteUntrackedParts(projectPath, untracked, {
              largeLabel: (kb) => `${kb}KB`,
              header: (p) => `--- New file: ${p}`,
            }, signal));
          }
        } else await Promise.all(untracked.map(async (f) => {
          try {
            const fullPath = path.join(projectPath, f.path);
            const stat = await fs.promises.stat(fullPath);
            if (stat.isDirectory()) {
              diffParts.push(`--- New directory: ${f.path}/`);
            } else if (stat.size > 500000) {
              diffParts.push(`--- New file: ${f.path} (${(stat.size / 1024).toFixed(0)}KB)`);
            } else {
              const content = (await fs.promises.readFile(fullPath, 'utf8')).slice(0, 3000);
              diffParts.push(`--- New file: ${f.path}\n${content.split('\n').map(l => '+' + l).join('\n')}`);
            }
          } catch (_) {
            diffParts.push(`--- New file: ${f.path}`);
          }
        }));

        diffs[g.name] = diffParts.join('\n\n');
      }

      const results = await generateMultiCommitMessages(files, diffs, { useAi: useAi !== false, signal });
      return { success: true, commits: results };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // Generate PR description (title + body) from branch diff, commits and session recap
  operations.handle(ipcMain, 'git-generate-pr-description', async (_event, { projectPath, baseBranch, sessionSummary }, signal) => {
    const execGit = (...args) => require('../utils/git').execGit(args[0], args[1], args[2], signal);
    try {
      sendFeaturePing('git:generate-pr');
      const base = (baseBranch && typeof baseBranch === 'string' && isValidBranchName(baseBranch)) ? baseBranch : 'main';

      const branch = await getCurrentBranch(projectPath);
      if (!branch) return { success: false, error: 'Not on a git branch' };

      // Determine merge base / comparable base reference
      let baseRef = base;
      let mergeBase = null;
      try {
        mergeBase = await execGit(projectPath, ['merge-base', base, 'HEAD'], 10000);
      } catch (_) {
        // Base branch may not exist locally — fall back to origin/<base>
        try {
          mergeBase = await execGit(projectPath, ['merge-base', `origin/${base}`, 'HEAD'], 10000);
          baseRef = `origin/${base}`;
        } catch (_) {
          mergeBase = null;
        }
      }

      // Get commit subjects on the branch since merge base
      let commits = [];
      if (mergeBase) {
        const logRaw = await execGit(projectPath, ['log', `${mergeBase}..HEAD`, '--format=%s'], 15000);
        commits = (logRaw || '').split('\n').map(l => l.trim()).filter(Boolean);
      }

      // Get the full branch diff vs base
      let diffContent = '';
      try {
        if (mergeBase) {
          diffContent = await execGit(projectPath, ['diff', `${mergeBase}...HEAD`], 20000) || '';
        }
      } catch (_) {
        diffContent = '';
      }

      // Include uncommitted changes too (staged + unstaged) so the PR preview
      // reflects the current working state, not only committed work.
      try {
        const uncommitted = await execGit(projectPath, ['diff', 'HEAD'], 15000);
        if (uncommitted) {
          diffContent += `\n\n=== Uncommitted changes (not yet in a commit) ===\n${uncommitted}`;
        }
      } catch (_) {}

      const result = await generatePrDescription({
        branch,
        baseBranch: base,
        commits,
        diffContent,
        sessionSummary: sessionSummary || ''
      }, { useAi: true, signal });

      // Build the compare URL if we can detect the owner/repo
      let compareUrl = null;
      try {
        const remoteUrl = await execGit(projectPath, 'remote get-url origin');
        if (remoteUrl) {
          const m = remoteUrl.match(/github\.com[:/]+([^/]+)\/([^/.\s]+?)(?:\.git)?$/i);
          if (m) {
            compareUrl = `https://github.com/${m[1]}/${m[2]}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`;
          }
        }
      } catch (_) {}

      return {
        success: true,
        title: result.title,
        body: result.body,
        source: result.source,
        branch,
        baseBranch: base,
        compareUrl
      };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // Generate session recap via Claude Haiku
  operations.handle(ipcMain, 'git-generate-session-recap', async (_event, context, signal) => {
    const execGit = (...args) => require('../utils/git').execGit(args[0], args[1], args[2], signal);
    try {
      return await generateSessionRecap(context, { useAi: true, signal });
    } catch (e) {
      return { summary: null, source: 'error' };
    }
  });

  // ========== WORKTREES ==========

  // List worktrees
  ipcMain.handle('git-worktree-list', async (event, { projectPath }) => {
    try {
      const worktrees = await getWorktrees(projectPath);
      // A remote project's worktrees come back as ssh-remote:// URIs and are
      // never granted: the renderer's fs bridge serves local paths only.
      if (!remotePath.isRemotePath(projectPath)) {
        const { permitted, grant } = require('../utils/rendererSecurity');
        if (permitted(projectPath)) for (const tree of worktrees) grant(tree.path);
      }
      return { success: true, worktrees };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create worktree
  ipcMain.handle('git-worktree-create', async (event, { projectPath, worktreePath, branch, newBranch, startPoint }) => {
    try {
      sendFeaturePing('worktree:create');
      return await createWorktree(projectPath, worktreePath, { branch, newBranch, startPoint });
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Remove worktree
  ipcMain.handle('git-worktree-remove', async (event, { projectPath, worktreePath, force, overrideLock }) => {
    try {
      // A locked worktree needs a second --force (`worktree remove -f -f`),
      // which is what overrideLock asks for.
      return await removeWorktree(projectPath, worktreePath, overrideLock ? FORCE_UNLOCK : force);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Lock worktree
  ipcMain.handle('git-worktree-lock', async (event, { projectPath, worktreePath, reason }) => {
    try {
      return await lockWorktree(projectPath, worktreePath, reason);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Unlock worktree
  ipcMain.handle('git-worktree-unlock', async (event, { projectPath, worktreePath }) => {
    try {
      return await unlockWorktree(projectPath, worktreePath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Prune stale worktrees
  ipcMain.handle('git-worktree-prune', async (event, { projectPath }) => {
    try {
      return await pruneWorktrees(projectPath);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Detect if path is a worktree
  ipcMain.handle('git-worktree-detect', async (event, { projectPath }) => {
    try {
      return await detectWorktree(projectPath);
    } catch (err) {
      return { isWorktree: false };
    }
  });

  // Diff between worktree branches
  ipcMain.handle('git-worktree-diff', async (event, { projectPath, branch1, branch2, filePath }) => {
    try {
      const diff = await diffWorktreeBranches(projectPath, branch1, branch2, filePath);
      return { success: true, diff };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Diff stats (file list with status, additions, deletions) between worktree branches
  ipcMain.handle('git-worktree-diff-stats', async (event, { projectPath, branch1, branch2 }) => {
    try {
      const files = await diffWorktreeBranchesWithStats(projectPath, branch1, branch2);
      return { success: true, files };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ── New git operations ──

  ipcMain.handle('git-delete-remote-branch', async (event, { projectPath, branch, remote }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    const remoteName = remote || 'origin';
    if (!isValidRemoteName(remoteName)) return { success: false, error: 'Invalid remote name' };
    try {
      await deleteRemoteBranch(projectPath, branch, remoteName);
      sendFeaturePing('git_delete_remote_branch');
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-fetch', async (event, { projectPath, remote }) => {
    const remoteName = remote || 'origin';
    if (!isValidRemoteName(remoteName)) return { success: false, error: 'Invalid remote name' };
    try {
      await gitFetch(projectPath, remoteName);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-rename-branch', async (event, { projectPath, oldName, newName }) => {
    if (!isValidBranchName(oldName) || !isValidBranchName(newName)) return { success: false, error: 'Invalid branch name' };
    try {
      await renameBranch(projectPath, oldName, newName);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-rebase', async (event, { projectPath, branch }) => {
    if (!isValidBranchName(branch)) return { success: false, error: 'Invalid branch name' };
    try {
      const output = await gitRebase(projectPath, branch);
      sendFeaturePing('git_rebase');
      return { success: true, output };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-rebase-abort', async (event, { projectPath }) => {
    try {
      await gitRebaseAbort(projectPath);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-rebase-continue', async (event, { projectPath }) => {
    try {
      await gitRebaseContinue(projectPath);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-file-history', async (event, { projectPath, filePath, skip, limit }) => {
    try {
      const commits = await getFileHistory(projectPath, filePath, { skip, limit });
      return { success: true, commits };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-commit-file-diffs', async (event, { projectPath, commitHash }) => {
    if (!isValidCommitHash(commitHash)) return { success: false, error: 'Invalid commit hash' };
    try {
      const files = await getCommitFileDiffs(projectPath, commitHash);
      return { success: true, files };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-commit-file-diff', async (event, { projectPath, commitHash, filePath }) => {
    if (!isValidCommitHash(commitHash)) return { success: false, error: 'Invalid commit hash' };
    try {
      const diff = await getCommitFileDiff(projectPath, commitHash, filePath);
      return { success: true, diff };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-blame', async (event, { projectPath, filePath }) => {
    try {
      const lines = await gitBlame(projectPath, filePath);
      return { success: true, lines };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-tag-list', async (event, { projectPath }) => {
    try {
      const tags = await getTags(projectPath);
      return { success: true, tags };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-tag-create', async (event, { projectPath, name, message, commitHash }) => {
    try {
      await createTag(projectPath, name, message, commitHash);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-tag-delete', async (event, { projectPath, name }) => {
    try {
      await deleteTag(projectPath, name);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-tag-push', async (event, { projectPath, name, remote }) => {
    try {
      if (name) {
        await pushTag(projectPath, name, remote);
      } else {
        await pushAllTags(projectPath, remote);
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('git-remotes', async (event, { projectPath }) => {
    try {
      const remotes = await getRemotes(projectPath);
      return { success: true, remotes };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ── New git features ──

  // Discard file changes (git restore / clean)
  ipcMain.handle('git-discard-files', async (event, { projectPath, files }) => {
    if (!Array.isArray(files) || files.length === 0) return { success: false, error: 'No files specified' };
    try {
      sendFeaturePing('git:discard');
      return await gitDiscardFiles(projectPath, files);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Stash pop (atomic apply + drop)
  ipcMain.handle('git-stash-pop', async (event, { projectPath, stashRef }) => {
    if (!isValidStashRef(stashRef)) return { success: false, error: 'Invalid stash reference' };
    try {
      return await stashPop(projectPath, stashRef);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Stash show/preview
  ipcMain.handle('git-stash-show', async (event, { projectPath, stashRef }) => {
    if (!isValidStashRef(stashRef)) return { success: false, error: 'Invalid stash reference' };
    try {
      const diff = await stashShow(projectPath, stashRef);
      return { success: true, diff };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Amend last commit
  ipcMain.handle('git-commit-amend', async (event, { projectPath, message }) => {
    try {
      sendFeaturePing('git:amend');
      return await gitAmendCommit(projectPath, message);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Check if rebase in progress
  ipcMain.handle('git-rebase-in-progress', async (event, { projectPath }) => {
    try {
      return await isRebaseInProgress(projectPath);
    } catch (err) {
      return false;
    }
  });

  // Git reset
  ipcMain.handle('git-reset', async (event, { projectPath, mode, target }) => {
    const allowedModes = ['soft', 'mixed', 'hard'];
    if (mode && !allowedModes.includes(mode)) return { success: false, error: 'Invalid reset mode' };
    try {
      sendFeaturePing('git:reset');
      return await gitReset(projectPath, mode || 'soft', target || 'HEAD~1');
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Search commit history
  ipcMain.handle('git-search-history', async (event, { projectPath, grep, pickaxe, skip, limit, branch, allBranches }) => {
    try {
      return await searchCommitHistory(projectPath, { grep, pickaxe, skip, limit, branch, allBranches });
    } catch (err) {
      return { error: true, message: err.message };
    }
  });

  // Add remote
  ipcMain.handle('git-remote-add', async (event, { projectPath, name, url }) => {
    if (!isValidRemoteName(name)) return { success: false, error: 'Invalid remote name' };
    if (!url || typeof url !== 'string') return { success: false, error: 'Invalid remote URL' };
    if (!isAllowedRemoteUrl(url)) return { success: false, error: 'Only https:// and git@ URLs are allowed' };
    try {
      return await addRemote(projectPath, name, url);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Remove remote
  ipcMain.handle('git-remote-remove', async (event, { projectPath, name }) => {
    if (!name || typeof name !== 'string') return { success: false, error: 'Invalid remote name' };
    try {
      return await removeRemote(projectPath, name);
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

module.exports = { registerGitHandlers, proposeCommitMessage, guardRemoteProjectPaths, remoteRefusal };
