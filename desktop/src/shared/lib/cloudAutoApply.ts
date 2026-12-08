import type { ClipboardEntry } from "../types/clipboard";
import { hasSensitiveTag } from "./sensitiveTags";

/**
 * Decision logic for "cloud sync auto-apply": after a cloud sync run brings
 * in another device's newest copy, write that one entry to the system
 * clipboard so the user can paste it right away (previously only relay
 * pushes did this; WebDAV sync only filled the history list).
 *
 * Entries carry no origin-device marker (cloud items are keyed by content
 * hash, see apply_remote_changes in cloud_sync.rs), so "arrived in this
 * run" is inferred by the caller persisting the set of entry keys it saw
 * at the last evaluation: a key outside that set is new or was bumped by
 * a re-copy. The previous design instead compared only the single newest
 * entry before/after the run, which missed arrivals whenever the sync
 * events raced the UI or a peer file sat on top of the history.
 *
 * Safety property kept from that design: a candidate must not be older
 * than the newest pre-existing entry — if this device already holds
 * something newer, the clipboard keeps it.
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

/**
 * Pick the entry to auto-apply from the newest-first history page, or
 * null. Scans newest to oldest:
 * - entries whose key is in `seenKeys` predate the last evaluation;
 *   the newest of them sets the bar a candidate must not be older than.
 * - a new entry that cannot be pasted (file / video / sensitive) is
 *   skipped, not a blocker: a peer text under it still applies.
 * - the last-applied version ends the scan: everything under it is
 *   older than what the clipboard already received once.
 */
export const pickAutoApplyCandidate = (
    items: readonly ClipboardEntry[],
    seenKeys: ReadonlySet<string>,
    lastAppliedKey: string | null
): ClipboardEntry | null => {
    const sorted = items
        .filter((item) => item.id > 0)
        .sort((a, b) => itemSortKey(b) - itemSortKey(a) || b.id - a.id);
    let newestSeenSortKey: number | null = null;
    for (const item of sorted) {
        if (seenKeys.has(autoApplyItemKey(item))) {
            const key = itemSortKey(item);
            if (newestSeenSortKey === null || key > newestSeenSortKey) {
                newestSeenSortKey = key;
            }
        }
    }
    for (const item of sorted) {
        const key = autoApplyItemKey(item);
        if (seenKeys.has(key)) continue;
        if (key === lastAppliedKey) return null;
        if (!isAutoApplicable(item)) continue;
        if (newestSeenSortKey !== null && itemSortKey(item) < newestSeenSortKey) {
            return null;
        }
        return item;
    }
    return null;
};
