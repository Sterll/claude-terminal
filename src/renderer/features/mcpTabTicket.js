/**
 * The ticket an agent hands `terminal_create` (MCP), turned into the link a
 * new chat tab starts with: the same `{ ref, connectionId, title }` the
 * Tickets panel passes as `initialTickets` when it starts a session, so the
 * ticket is in the new session's Tickets tab from its first moment.
 *
 * The agent knows a key ("ENG-312"), not which tracker connection holds it,
 * so each connected tracker is asked in turn and the first that knows the key
 * wins. A key no tracker knows is not an error: the tab opens all the same,
 * and the note says why it has no ticket, so the agent can tell the user
 * rather than assume.
 */

'use strict';

/**
 * How long the lookup may hold the new tab back. The MCP tool gives up on its
 * answer after 15 s and a tracker request has no timeout of its own, so a
 * tracker that stopped answering would otherwise fail the call, have the agent
 * try again, and open a second tab when the first lookup finally returned.
 */
const TICKET_LOOKUP_TIMEOUT_MS = 5000;

/**
 * @param {{ connections: Function, getIssue: Function }|null} issueTrackers the `issueTrackers` bridge
 * @param {string} rawKey the key the agent passed
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ link: { ref: string, connectionId: string, title: string }|null, key: string|null, note: string|null }>}
 */
async function ticketForNewTab(issueTrackers, rawKey, { timeoutMs = TICKET_LOOKUP_TIMEOUT_MS } = {}) {
  // As typed: each tracker reads its own keys in any case (getIssue), and only
  // some of them are upper case (`owner/repo#123` is not).
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) return { link: null, key: null, note: null };
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      link: null,
      key,
      note: `Ticket ${key} could not be linked: the tracker did not answer within ${Math.round(timeoutMs / 1000)} s. The tab was opened without it.`,
    }), timeoutMs);
  });
  try {
    return await Promise.race([lookUp(issueTrackers, key), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function lookUp(issueTrackers, key) {
  // Only connections whose tracker is there to answer count: one left by an
  // extension that is gone is listed, unavailable. Null when the list could
  // not be read at all, and then nothing claims that none is connected.
  let connections = null;
  try {
    const res = await issueTrackers?.connections?.();
    if (res?.ok !== false && Array.isArray(res?.connections)) connections = res.connections.filter((c) => c.available !== false);
  } catch (_) { /* unreadable: said below */ }
  if (connections && !connections.length) {
    return { link: null, key, note: `No ticket tracker is connected in Claude Terminal (Settings > Tickets), so ticket ${key} could not be linked. The tab was opened without it.` };
  }
  for (const { id } of connections || []) {
    const res = await issueTrackers.getIssue(id, key).catch(() => null);
    if (res?.ok && res.issue?.ref) {
      return { link: { ref: res.issue.ref, connectionId: id, title: res.issue.title || '' }, key: res.issue.key || key, note: null };
    }
  }
  return {
    link: null,
    key,
    note: connections
      ? `Ticket ${key} was not found in any connected tracker. The tab was opened without it.`
      : `Ticket ${key} could not be linked: the tracker connections could not be read. The tab was opened without it.`,
  };
}

module.exports = { ticketForNewTab, TICKET_LOOKUP_TIMEOUT_MS };
