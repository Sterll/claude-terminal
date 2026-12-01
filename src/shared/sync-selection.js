'use strict';
/**
 * Which individual items of a synced entity travel, item by item.
 *
 * The three decisions this encodes, because each one removed a whole class of
 * problem:
 *
 *  1. **Absent means included.** A skill created tomorrow syncs without being
 *     ticked, which is the point of wanting both machines to match. Only an
 *     explicit `false` holds an item back, so the map stays small and an
 *     unknown item is never silently left behind.
 *
 *  2. **Unticking is never destructive.** An excluded item is omitted from the
 *     payload *and* from the deletion markers, and a write skips it entirely:
 *     it stays as it is here, in the cloud and on the other machine, and simply
 *     stops travelling. Ticking it again puts it back in the set.
 *
 *  3. **The selection is shared, not per machine.** It rides in `settings`, so
 *     both machines filter identically and the entity hash is the same on both.
 *     A per-machine selection would make each machine see a hash it disagrees
 *     with and push its own version back, forever: one blob per entity cannot
 *     represent two different ideas of what belongs in it.
 *
 * The map lives at `settings.cloudSyncItems[type][id]`.
 */

const SELECTABLE_TYPES = ['skills', 'agents', 'knowledge', 'workspaces', 'context'];

/** Is this one item part of the synced set? Absent or anything but `false` is yes. */
function isItemIncluded(settings, type, id) {
  const map = settings && settings.cloudSyncItems && settings.cloudSyncItems[type];
  return !map || map[id] !== false;
}

/** The predicate the handlers filter with, for one entity type. */
function itemPredicate(settings, type) {
  const map = settings && settings.cloudSyncItems && settings.cloudSyncItems[type];
  if (!map) return () => true;
  return id => map[id] !== false;
}

/**
 * Write one item's choice into a `cloudSyncItems` map, returning a new map.
 * Ticking an item deletes its key rather than storing `true`, so the map only
 * ever lists what is held back (see decision 1).
 */
function setItemIncluded(cloudSyncItems, type, id, included) {
  const next = { ...(cloudSyncItems || {}) };
  const map = { ...(next[type] || {}) };
  if (included) delete map[id];
  else map[id] = false;
  if (Object.keys(map).length) next[type] = map;
  else delete next[type];
  return next;
}

module.exports = { SELECTABLE_TYPES, isItemIncluded, itemPredicate, setItemIncluded };
