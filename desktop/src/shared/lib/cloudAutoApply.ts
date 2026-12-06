import type { ClipboardEntry } from "../types/clipboard";
import { hasSensitiveTag } from "./sensitiveTags";

/**
 * Decision logic for "cloud sync auto-apply": after a cloud sync run brings
 * in another device's newest copy, write that one entry to the system
 * clipboard so the user can paste it right away (previously only relay
 * pushes did this; WebDAV sync only filled the history list).
 *
 * Entries carry no origin-device marker (cloud items are keyed by content
 * hash, see apply_remote_changes in cloud_sync.rs), so "came from another
 * device" is inferred from the sync run itself: the caller snapshots the
 * newest entry's key when a run starts (status "syncing") and hands it in
 * here once the run finishes with received_items > 0. Only an entry that
 * became the newest during that run is a candidate. A local copy made in
 * the same window can also move the top, but then the candidate is exactly
 * what the user just copied, so writing it back is a no-op.
 */

/** localStorage key for the last auto-applied entry version. */
export const LAST_APPLIED_STORAGE_KEY = "tiez_cloud_auto_apply_last_key";

/** Text-like types, mirroring is_text_type in database.rs. */
const TEXT_TYPES = new Set(["text", "code", "url", "rich_text"]);

/** Ordering key of an entry: sort_at mirrors the (re)copy time across devices. */
export const itemSortKey = (item: ClipboardEntry): number =>
    item.sort_at && item.sort_at > 0 ? item.sort_at : item.timestamp;

/**
 * Identity of one version of an entry. The id alone is not enough: a remote
 * re-copy of an existing entry keeps the row id but bumps sort_at, and that
 * new version is exactly what should be applied (once).
 */
export const autoApplyItemKey = (item: ClipboardEntry): string =>
    `${item.id}:${itemSortKey(item)}`;

/** Newest database entry by (re)copy time, pinned or not; null when none. */
export const pickNewestItem = (items: readonly ClipboardEntry[]): ClipboardEntry | null => {
    let best: ClipboardEntry | null = null;
    for (const item of items) {
        // Session-only entries (id <= 0) have no database row to copy from.
        if (item.id <= 0) continue;
        if (!best) {
            best = item;
            continue;
        }
        const key = itemSortKey(item);
        const bestKey = itemSortKey(best);
        if (key > bestKey || (key === bestKey && item.id > best.id)) {
            best = item;
        }
    }
    return best;
};

/**
 * Whether an entry may be written to the system clipboard automatically.
 * Text and images go through the same copy_to_clipboard path the panel's
 * copy action uses; file/video entries only put a file reference on the
 * clipboard, which is too invasive to do uninvited. Sensitive-tagged
 * entries never arrive via sync, and are never auto-applied either.
 */
export const isAutoApplicable = (item: ClipboardEntry): boolean => {
    if (item.content_type !== "image" && !TEXT_TYPES.has(item.content_type)) {
        return false;
    }
    return !hasSensitiveTag(item.tags);
};

export interface AutoApplyDecisionInput {
    /** Newest entry after the sync run (null when history is empty). */
    candidate: ClipboardEntry | null;
    /** autoApplyItemKey of the newest entry when the sync run started. */
    topKeyAtSyncStart: string | null;
    /** Persisted key of the last entry version already auto-applied. */
    lastAppliedKey: string | null;
}

export const shouldAutoApply = ({
    candidate,
    topKeyAtSyncStart,
    lastAppliedKey,
}: AutoApplyDecisionInput): boolean => {
    if (!candidate || topKeyAtSyncStart === null) return false;
    if (!isAutoApplicable(candidate)) return false;
    const key = autoApplyItemKey(candidate);
    // The newest entry did not change during this sync run: whatever was
    // received is older than what this device already had on top.
    if (key === topKeyAtSyncStart) return false;
    // This exact version was already put on the clipboard once.
    if (key === lastAppliedKey) return false;
    return true;
};
