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
 * @param {{ connections: Function, getIssue: Function }|null} issueTrackers the `issueTrackers` bridge
 * @param {string} rawKey the key the agent passed
 * @returns {Promise<{ link: { ref: string, connectionId: string, title: string }|null, key: string|null, note: string|null }>}
 */
async function ticketForNewTab(issueTrackers, rawKey) {
  const key = typeof rawKey === 'string' ? rawKey.trim().toUpperCase() : '';
  if (!key) return { link: null, key: null, note: null };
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
      return { link: { ref: res.issue.ref, connectionId: id, title: res.issue.title || '' }, key, note: null };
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

module.exports = { ticketForNewTab };
