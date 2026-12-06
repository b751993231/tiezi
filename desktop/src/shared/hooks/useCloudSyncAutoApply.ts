import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import type { CloudSyncStatusPayload } from "../../features/settings/components/groups/CloudSyncSettingsGroup";
import { CLOUD_SYNC_ENABLED } from "../config/edition";
import {
    LAST_APPLIED_STORAGE_KEY,
    autoApplyItemKey,
    pickNewestItem,
    shouldAutoApply,
} from "../lib/cloudAutoApply";
import type { ClipboardEntry } from "../types/clipboard";

/**
 * After a cloud sync run downloads another device's newest copy, put that
 * entry on the system clipboard so it can be pasted immediately. Relay
 * pushes already do this on arrival; WebDAV sync only merged entries into
 * the history, leaving the clipboard holding whatever this device copied
 * last. The write goes through the same copy_to_clipboard command (with
 * paste: false) as the panel's copy action, so the backend marks the
 * clipboard content as app-set (LAST_APP_SET_HASH in clipboard_ops.rs) and
 * the local capture pipeline ignores it: no duplicate entry, no re-upload.
 */

// One page is enough to contain the newest entry: the activity ordering
// lists pinned entries first and the rest by sort_at descending, so the
// entry with the maximum sort_at is either pinned (inside the first rows)
// or the first unpinned row.
const HISTORY_PAGE_SIZE = 100;

const fetchNewestItem = async (): Promise<ClipboardEntry | null> => {
    const items = await invoke<ClipboardEntry[]>("get_clipboard_history", {
        limit: HISTORY_PAGE_SIZE,
        offset: 0,
        contentType: undefined,
        sortMode: "activity",
    });
    return pickNewestItem(items);
};

// Same rule as invokeContentFor in useClipboardActions: media content is
// resolved from the database by id on the backend; sending it is waste.
const invokeContentFor = (item: ClipboardEntry): string =>
    item.content_type === "image" || item.content_type === "video" || item.content_type === "file"
        ? ""
        : item.content;

const readLastAppliedKey = (): string | null => {
    try {
        return window.localStorage.getItem(LAST_APPLIED_STORAGE_KEY);
    } catch {
        return null;
    }
};

const storeLastAppliedKey = (key: string): void => {
    try {
        window.localStorage.setItem(LAST_APPLIED_STORAGE_KEY, key);
    } catch {
        // Storage unavailable: worst case an entry is applied twice.
    }
};

export const useCloudSyncAutoApply = (): void => {
    useEffect(() => {
        if (!CLOUD_SYNC_ENABLED) return;
        let disposed = false;
        let baselineReady = false;
        let topKeyAtSyncStart: Promise<string | null> | null = null;

        // First run after this feature ships: never retro-apply what is
        // already in the history. Record the current newest entry as the
        // baseline; only entries that arrive afterwards can be applied.
        void (async () => {
            if (readLastAppliedKey() === null) {
                const newest = await fetchNewestItem().catch(() => null);
                if (!disposed && newest) {
                    storeLastAppliedKey(autoApplyItemKey(newest));
                }
            }
            baselineReady = true;
        })();

        const unlisten = listen<CloudSyncStatusPayload>("cloud-sync-status", (event) => {
            const payload = event.payload;
            if (payload.state === "syncing") {
                // Snapshot the newest entry before this run merges anything;
                // sync runs are serialized in the backend, and the matching
                // "idle" event arrives after this snapshot was taken.
                topKeyAtSyncStart = fetchNewestItem()
                    .then((item) => (item ? autoApplyItemKey(item) : null))
                    .catch(() => null);
                return;
            }
            if (payload.state === "error" || payload.state === "disabled") {
                topKeyAtSyncStart = null;
                return;
            }
            if (payload.state !== "idle" || (payload.received_items ?? 0) <= 0) {
                return;
            }
            const snapshot = topKeyAtSyncStart;
            topKeyAtSyncStart = null;
            if (!snapshot || !baselineReady) return;
            void (async () => {
                const startKey = await snapshot;
                if (disposed || startKey === null) return;
                const candidate = await fetchNewestItem().catch(() => null);
                if (disposed || !candidate) return;
                if (
                    !shouldAutoApply({
                        candidate,
                        topKeyAtSyncStart: startKey,
                        lastAppliedKey: readLastAppliedKey(),
                    })
                ) {
                    return;
                }
                try {
                    await invoke("copy_to_clipboard", {
                        content: invokeContentFor(candidate),
                        contentType: candidate.content_type,
                        paste: false,
                        id: candidate.id,
                        deleteAfterUse: false,
                        pasteWithFormat: true,
                        moveToTop: false,
                    });
                    storeLastAppliedKey(autoApplyItemKey(candidate));
                } catch (err) {
                    console.error("Cloud sync auto-apply to clipboard failed:", err);
                }
            })();
        });

        return () => {
            disposed = true;
            void unlisten.then((fn) => fn()).catch(() => undefined);
        };
    }, []);
};
