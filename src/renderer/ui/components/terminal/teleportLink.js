/**
 * A terminal tab running `claude --teleport <cloud id>`, followed until the
 * local copy of the session is on disk.
 *
 * The CLI replays the cloud conversation and keeps it in memory: the local
 * transcript, with an id of its own, is only written when something is first
 * recorded in it, a message or even a local command (checked against a real
 * session, CLI 2.1.322). A PTY tab learns nothing of that id, and without
 * hooks (off by default) nothing tells it, so until the copy exists:
 * - its chat toggle would open a blank conversation, and switching kills the
 *   CLI holding the only copy of the replayed history;
 * - the cloud card would offer a second teleport, making a second copy.
 *
 * So the tab watches the project's session directories from just before the
 * launch. A transcript that appears and carries the session's claude.ai URL
 * (the `remote_session_change` attachment every copy holds) is the copy. A
 * transcript without it is taken only when it is the one new transcript no
 * other open tab holds, or the one the hooks gave this tab: a wrong link would
 * open somebody else's conversation, so with any doubt nothing is linked.
 */

'use strict';

const POLL_MS = 3000;
const GIVE_UP_MS = 30 * 60 * 1000;
/** How long a linked tab may take to finish the turn that wrote the copy. */
const READY_WAIT_MS = 10 * 60 * 1000;
const READY_POLL_MS = 500;
/** A keystroke more recent than this means the user is typing: no switch then. */
const TYPING_GRACE_MS = 2000;

/**
 * The local copy among the transcripts that appeared, or null.
 *
 * @param {Array<{ id: string, fromCloud?: boolean }>} fresh
 * @param {{ hookedId?: string|null }} [hints]
 * @returns {string|null}
 */
function pickLocalCopy(fresh, { hookedId = null } = {}) {
  if (!Array.isArray(fresh) || fresh.length === 0) return null;
  const marked = fresh.filter(f => f.fromCloud);
  if (marked.length === 1) return marked[0].id;
  if (marked.length > 1) return null;
  if (hookedId) {
    const hooked = fresh.find(f => f.id === hookedId);
    if (hooked) return hooked.id;
  }
  return fresh.length === 1 ? fresh[0].id : null;
}

/**
 * The ids a project's transcripts have right now, before the CLI writes any.
 * Never rejects: no snapshot means the watcher takes its own on its first tick.
 */
async function snapshotLocalSessions(api, projectPath) {
  try {
    const res = await api?.claude?.cloudLocalSessions?.({ projectPath });
    return res?.ok && Array.isArray(res.ids) ? res.ids : null;
  } catch (_) {
    return null;
  }
}

/**
 * Watch for the local copy and report it once.
 *
 * @param {Object} deps
 * @param {Object} deps.api - window.electron_api
 * @param {number|string} deps.terminalId
 * @param {string} deps.projectPath - where the CLI runs
 * @param {string} deps.cloudId - the session being brought over
 * @param {string[]|null} [deps.known] - ids present before the launch
 * @param {Function} deps.getTerminal - (id) => termData | undefined
 * @param {Function} deps.getClaimedIds - (id) => session ids other tabs hold
 * @param {Function} deps.onLinked - (localSessionId) => void
 * @returns {{ stop: Function }}
 */
function watchTeleportedCopy({
  api, terminalId, projectPath, cloudId, known = null,
  getTerminal, getClaimedIds, onLinked,
  pollMs = POLL_MS, giveUpMs = GIVE_UP_MS,
  now = Date.now, schedule = setTimeout, cancel = clearTimeout,
}) {
  const started = now();
  let seen = Array.isArray(known) ? known : null;
  let timer = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (timer) cancel(timer);
    timer = null;
  };

  const tick = async () => {
    timer = null;
    if (stopped) return;
    const td = getTerminal(terminalId);
    if (!td || now() - started > giveUpMs) {
      stop();
      return;
    }
    try {
      if (!seen) {
        seen = await snapshotLocalSessions(api, projectPath);
      } else {
        const exclude = [...seen, ...(getClaimedIds(terminalId) || [])];
        const res = await api.claude.cloudLocalSessions({ projectPath, exclude, cloudId });
        if (res?.ok && !stopped) {
          const id = pickLocalCopy(res.fresh, { hookedId: td.claudeSessionId || null });
          if (id) {
            stop();
            onLinked(id);
            return;
          }
        }
      }
    } catch (_) { /* the next tick asks again */ }
    if (!stopped) timer = schedule(tick, pollMs);
  };

  timer = schedule(tick, seen ? pollMs : 0);
  return { stop };
}

/**
 * Move a linked teleport tab to the chat view once the turn that wrote the
 * copy is over. The copy appears when the first message is sent, so the tab
 * is busy at that moment: the switch waits for Claude to have worked and then
 * stopped (a switch kills the CLI, which would cut the answer short), and
 * never lands while the user is typing in the terminal.
 *
 * @param {Object} deps
 * @param {number|string} deps.terminalId
 * @param {Function} deps.getTerminal
 * @param {Function} deps.switchToChat - (id) => void
 * @returns {{ stop: Function }}
 */
function switchToChatWhenReady({
  terminalId, getTerminal, switchToChat,
  waitMs = READY_WAIT_MS, pollMs = READY_POLL_MS, typingGraceMs = TYPING_GRACE_MS,
  now = Date.now, schedule = setTimeout, cancel = clearTimeout,
}) {
  const started = now();
  let worked = false;
  let timer = null;
  const stop = () => {
    if (timer) cancel(timer);
    timer = null;
  };
  const tick = () => {
    timer = null;
    const td = getTerminal(terminalId);
    if (!td || td.mode !== 'terminal' || now() - started > waitMs) return;
    if (td.status !== 'ready') worked = true;
    const typing = (td.inputBuffer && td.inputBuffer.length > 0)
      || (td.lastInputAt && now() - td.lastInputAt < typingGraceMs);
    if (worked && td.status === 'ready' && !typing) {
      switchToChat(terminalId);
      return;
    }
    timer = schedule(tick, pollMs);
  };
  timer = schedule(tick, 0);
  return { stop };
}

module.exports = {
  POLL_MS,
  GIVE_UP_MS,
  pickLocalCopy,
  snapshotLocalSessions,
  watchTeleportedCopy,
  switchToChatWhenReady,
};
