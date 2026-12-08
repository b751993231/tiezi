// Auto-apply decision: after a WebDAV sync, should a peer item be
// written to the system clipboard so the user can paste it in another
// app right away? (The relay path already does this for live frames in
// AppController.handleClipboardFrame; this covers the sync path, which
// otherwise only fills the history list.)
//
// The merged newest-first history is scanned with three rules:
//  1. A live item from THIS device stops the scan: the user's own
//     newest copy wins, and falling through to an older peer item
//     would clobber it. Items carry no origin field, so the signal is
//     the engine's own bookkeeping: this device's items live in the
//     local store, peers' items in the pulled store. A sync key
//     present in the local store means this device originated the
//     item (or deliberately adopted it via copy / relay receive).
//  2. A peer item that cannot be pasted (file / video) is SKIPPED,
//     not treated as a blocker: the peer text under it still applies.
//     (Before this, a peer file on top was picked, "applied" as text
//     and marked — and the text behind it could never be applied
//     again, because the mark had already moved past it.)
//  3. The first applicable peer item decides, subject to the applied
//     mark: never roll back to something older than the last applied
//     item, and apply the same version of an item at most once. (Same
//     key with a newer timestamp is a fresh copy of the same content
//     on the peer and applies again.)
import { syncKeyOf } from './engine';
import type { CloudItem } from './types';

export type LastAppliedMark = {
  syncKey: string;
  /** The applied item's `timestamp` at apply time. */
  at: number;
};

/** Text-like types, mirroring the desktop's is_text_type set. */
const TEXT_TYPES = new Set(['text', 'code', 'url', 'rich_text']);

/** Whether an item can be written to the system clipboard at all. */
export function isAutoApplicableItem(item: CloudItem): boolean {
  return item.content_type === 'image' || TEXT_TYPES.has(item.content_type);
}

/**
 * Pick the item to auto-apply from the merged newest-first history, or
 * null when nothing should be written to the clipboard.
 */
export function pickAutoApplyCandidate(
  mergedNewestFirst: CloudItem[],
  localSyncKeys: ReadonlySet<string>,
  lastApplied: LastAppliedMark | null,
): CloudItem | null {
  for (const item of mergedNewestFirst) {
    if (item.deleted_at !== 0) continue;
    const syncKey = syncKeyOf(item);
    if (!syncKey) continue;
    if (localSyncKeys.has(syncKey)) return null;
    if (!isAutoApplicableItem(item)) continue;
    if (lastApplied) {
      if (syncKey === lastApplied.syncKey && item.timestamp <= lastApplied.at) return null;
      if (item.timestamp < lastApplied.at) return null;
    }
    return item;
  }
  return null;
}

/** The mark to persist after `item` has been written to the clipboard. */
export function lastAppliedMarkFor(item: CloudItem): LastAppliedMark | null {
  const syncKey = syncKeyOf(item);
  return syncKey ? { syncKey, at: item.timestamp } : null;
}
