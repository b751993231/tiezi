// Auto-apply decision: after a WebDAV sync, should the newest history
// entry be written to the system clipboard so the user can paste it in
// another app right away? (The relay path already does this for live
// frames in AppController.handleClipboardFrame; this covers the sync
// path, which otherwise only fills the history list.)
//
// An item qualifies only when ALL of these hold:
//  1. It came from another device. Items carry no origin field, so the
//     signal is the engine's own bookkeeping: this device's items live
//     in the local store, peers' items in the pulled store. A sync key
//     present in the local store means this device originated the item
//     (or deliberately adopted it via copy / relay receive) — skip it.
//  2. It is newer than the last item already applied this way, so the
//     clipboard never rolls back to something older.
//  3. The same version of the same item is applied at most once: the
//     caller persists { syncKey, timestamp } of the applied item and a
//     repeat candidate with the same key and no newer timestamp is
//     skipped. (Same key with a newer timestamp is a fresh copy of the
//     same content on the peer and applies again.)
import { syncKeyOf } from './engine';
import type { CloudItem } from './types';

export type LastAppliedMark = {
  syncKey: string;
  /** The applied item's `timestamp` at apply time. */
  at: number;
};

/**
 * Pick the item to auto-apply from the merged newest-first history, or
 * null. Only the single newest live (not deleted) entry is considered:
 * if that one is this device's own, nothing is applied — falling through
 * to an older peer item would clobber what the user just copied here.
 */
export function pickAutoApplyCandidate(
  mergedNewestFirst: CloudItem[],
  localSyncKeys: ReadonlySet<string>,
  lastApplied: LastAppliedMark | null,
): CloudItem | null {
  const item = mergedNewestFirst.find((entry) => entry.deleted_at === 0);
  if (!item) return null;
  const syncKey = syncKeyOf(item);
  if (!syncKey) return null;
  if (localSyncKeys.has(syncKey)) return null;
  if (lastApplied) {
    if (syncKey === lastApplied.syncKey && item.timestamp <= lastApplied.at) return null;
    if (item.timestamp < lastApplied.at) return null;
  }
  return item;
}

/** The mark to persist after `item` has been written to the clipboard. */
export function lastAppliedMarkFor(item: CloudItem): LastAppliedMark | null {
  const syncKey = syncKeyOf(item);
  return syncKey ? { syncKey, at: item.timestamp } : null;
}
