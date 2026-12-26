'use strict';
/**
 * What a phone, or another computer of the user, may ask about a project that
 * is registered here: its past conversations, its changes, its file names.
 *
 * The project is always named by its id. A file is only ever one git itself
 * just listed, never a path to follow.
 */
const fs = require('fs');
const path = require('path');
const { isRemotePath } = require('../../shared/remote-path');

const MAX_DIFF = 300 * 1024;
const MAX_FILES = 40;
const MAX_CHANGES = 1000;
const MAX_SESSIONS = 100;
const NEW_FILE_LINES = 1500;
const SLOW_MS = 120_000; // a push over a slow line, a commit that runs hooks
const refuse = (code, message) => Object.assign(new Error(message), { code });
/** From the root of the repository, and as it is written: `[id].js` is a name, not a pattern. */
const spec = file => `:(top,literal)${file}`;
/** A prompt as its author wrote it: without the summary a conversation went on from, nor where an image was read. */
const spoken = text => String(text || '').replace(/<context-handoff[\s\S]*?(?:<\/context-handoff(?:-request)?>|$)|\[Image: source: [^\]\n]*(?:\]|$)/g, '').trim().slice(0, 200);
const titleOf = session => spoken(session.title) || spoken(session.summary) || spoken(session.firstPrompt);

/**
 * @param {object} deps
 * @param {(id: string) => Promise<{ id: string, path: string }>} deps.projectOf rejects with `no-project`
 * @param {object} deps.git utils/git
 * @param {(projectPath: string) => Promise<object[]>} deps.sessionsOf
 * @param {(projectPath: string, files: object[]) => Promise<object>} deps.proposeMessage
 * @param {(command: object) => Promise<any>} deps.command
 * @param {() => Set<string>} [deps.openSessions] conversations open in a tab
 */
function createProjectOperations({ projectOf, git, sessionsOf, proposeMessage, command, openSessions = () => new Set() }) {
  async function changesOf(projectPath) {
    const status = await git.getGitStatusDetailed(projectPath);
    if (!status.success) throw refuse(status.gitUnavailable ? 'no-git' : status.reason === 'disconnected' ? 'disconnected' : 'no-repository', status.error);
    // The panel shows a rename as "old -> new". Here a file goes by one name.
    return status.files.map(file => {
      const names = file.staged && 'RD'.includes(file.status) ? file.path.split(' -> ') : [];
      return names.length === 2 ? { ...file, path: names[1], from: names[0] } : file;
    });
  }
  /** Of the names asked for, those git just listed. */
  async function chosen(projectPath, names) {
    const wanted = new Set(Array.isArray(names) ? names.filter(name => typeof name === 'string') : []);
    const all = await changesOf(projectPath);
    const files = all.filter(file => wanted.has(file.path));
    if (!files.length) throw refuse('no-file', 'These changes are no longer there');
    return { files, whole: files.length === all.length };
  }
  const done = result => { if (!result.success) throw refuse('git', result.error || 'Git refused'); return { output: String(result.output || '').slice(0, 2000) }; };

  /** A file git does not follow yet has no diff: all of it is new. */
  async function newFile(projectPath, file) {
    if (isRemotePath(projectPath) || file.endsWith('/')) return { diff: '', reason: file.endsWith('/') ? 'folder' : 'new' };
    const root = (await git.execGit(projectPath, ['rev-parse', '--show-toplevel'])) || projectPath;
    const full = path.join(root, file);
    const stat = await fs.promises.lstat(full);
    if (!stat.isFile()) return { diff: '', reason: 'new' };
    if (stat.size > MAX_DIFF) return { diff: '', reason: 'large' };
    const text = await fs.promises.readFile(full, 'utf8');
    if (text.includes('\0')) return { diff: '', reason: 'binary' };
    const lines = text.replace(/\n$/, '').split('\n');
    return { diff: `@@ -0,0 +1,${lines.length} @@\n${lines.slice(0, NEW_FILE_LINES).map(line => `+${line}`).join('\n')}`, ...(lines.length > NEW_FILE_LINES ? { cut: true } : {}) };
  }

  return {
    async sessions(_guest, { projectId }) {
      const project = await projectOf(projectId);
      const open = openSessions();
      const sessions = (await sessionsOf(project.path)).filter(session => !open.has(session.sessionId));
      return {
        sessions: sessions.slice(0, MAX_SESSIONS).map(session => ({
          sessionId: session.sessionId, title: titleOf(session),
          at: Date.parse(session.modified) || 0, messages: session.messageCount || 0, branch: session.gitBranch || null,
        })),
      };
    },
    async resume(_guest, { projectId, sessionId }) {
      const project = await projectOf(projectId);
      const session = (await sessionsOf(project.path)).find(entry => entry.sessionId === sessionId);
      if (!session) throw refuse('no-session', 'This conversation is no longer there');
      return command({ type: 'resume', projectId, sessionId, title: spoken(session.title) || null, cwd: session.worktree && !session.worktreeMissing ? session.cwd : null });
    },

    async git(_guest, { projectId }) {
      const project = await projectOf(projectId);
      const files = await changesOf(project.path);
      const branch = await git.getCurrentBranch(project.path);
      const [drift, log] = await Promise.all([
        branch ? git.getAheadBehind(project.path, branch, true) : {},
        git.execGit(project.path, ['log', '-10', '--format=%h%x1f%s%x1f%an%x1f%ct']),
      ]);
      return {
        branch, ahead: drift.ahead || 0, behind: drift.behind || 0, hasRemote: !!drift.hasRemote, tracked: !drift.notTracking,
        files: files.slice(0, MAX_CHANGES), total: files.length,
        commits: String(log || '').split('\n').filter(Boolean).map(line => { const [hash, subject, author, at] = line.split('\x1f'); return { hash, subject, author, at: Number(at) * 1000 }; }),
      };
    },
    async 'git-diff'(_guest, { projectId, file }) {
      const project = await projectOf(projectId);
      const { files: [change] } = await chosen(project.path, [file]);
      if (change.status === '?') return newFile(project.path, change.path);
      const compare = base => git.execGitResult(project.path, ['diff', ...base, '--', spec(change.path)], 10_000);
      let result = await compare(['HEAD']);
      if (!result.ok) result = await compare(['--cached']); // before the first commit
      if (!result.ok) throw refuse('git', 'Git could not compare this file');
      const diff = result.output || '';
      return { diff: diff.slice(0, MAX_DIFF), ...(diff.length > MAX_DIFF ? { cut: true } : {}), ...(/^Binary files /m.test(diff) ? { reason: 'binary' } : {}) };
    },
    async 'git-message'(_guest, { projectId, files }) {
      const project = await projectOf(projectId);
      const picked = await chosen(project.path, files);
      const { success, message, error } = await proposeMessage(project.path, picked.files);
      if (!success) throw refuse('git', error);
      return { message };
    },
    async 'git-commit'(_guest, { projectId, files, message }) {
      const text = typeof message === 'string' ? message.trim() : '';
      if (!text || text.length > 10_000) throw refuse('invalid', 'A commit needs a message');
      const project = await projectOf(projectId);
      const picked = await chosen(project.path, files);
      const slow = { timeout: SLOW_MS };
      if (picked.whole) {
        done(await git.spawnGit(project.path, ['add', '-A', '--', ':/']));
        return done(await git.spawnGit(project.path, ['commit', '-m', text], slow));
      }
      // Only these: what else was staged at the computer stays staged there.
      const added = picked.files.filter(file => !(file.staged && file.status === 'D')).map(file => spec(file.path));
      if (added.length) done(await git.spawnGit(project.path, ['add', '--', ...added]));
      // A renamed file is two: the new name alone would leave the old one behind.
      const names = picked.files.flatMap(file => [file.path, file.from]).filter(Boolean);
      return done(await git.spawnGit(project.path, ['commit', '-m', text, '--only', '--', ...names.map(spec)], slow));
    },
    async 'git-push'(_guest, { projectId }) {
      const project = await projectOf(projectId);
      const branch = await git.getCurrentBranch(project.path);
      if (!branch || branch === 'HEAD') throw refuse('git', 'There is no branch to push');
      const { notTracking } = await git.getAheadBehind(project.path, branch, true);
      return done(await git.spawnGit(project.path, notTracking ? ['push', '-u', 'origin', branch] : ['push'], { timeout: SLOW_MS }));
    },
    async 'git-pull'(_guest, { projectId }) { return done(await git.gitPull((await projectOf(projectId)).path)); },

    /** Names to cite in a message. Claude reads the file itself, over there. */
    async files(_guest, { projectId, query }) {
      const project = await projectOf(projectId);
      const listed = await git.execGit(project.path, ['-c', 'core.quotepath=off', 'ls-files', '--cached', '--others', '--exclude-standard'], 8000);
      const words = String(query || '').toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean);
      const found = [];
      for (const file of new Set(String(listed || '').split('\n'))) {
        const lower = file.toLowerCase();
        if (!file || !words.every(word => lower.includes(word))) continue;
        const name = lower.slice(lower.lastIndexOf('/') + 1);
        found.push({ file, rank: (words.length && name.startsWith(words[0]) ? 0 : words.length && name.includes(words[0]) ? 1 : 2) * 1000 + Math.min(file.length, 999) });
      }
      return { files: found.sort((a, b) => a.rank - b.rank).slice(0, MAX_FILES).map(entry => entry.file) };
    },
  };
}

module.exports = { createProjectOperations };
