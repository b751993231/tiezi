import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import type { CloudSyncStatusPayload } from "../../features/settings/components/groups/CloudSyncSettingsGroup";
import { CLOUD_SYNC_ENABLED } from "../config/edition";
import {
    LAST_APPLIED_STORAGE_KEY,
    autoApplyItemKey,
    pickAutoApplyCandidate,
    pickNewestItem,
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
 *
 * The decision (see cloudAutoApply.ts) works off persisted state — the
 * set of entry keys seen at the last evaluation plus the last applied
 * key — not off catching the "syncing" event before the run starts. The
 * old snapshot-on-syncing design lost arrivals whenever the sync events
 * raced the webview (app start, chained runs), which is exactly when
 * catch-up syncs happen. Evaluations run when a sync finishes with
 * received items, and once on mount if a finished sync was never
 * evaluated (its last_sync_at is newer than the stored watermark).
 */

// One page is enough to contain the newest entries: the activity ordering
// lists pinned entries first and the rest by sort_at descending.
const HISTORY_PAGE_SIZE = 100;

/** localStorage key for the entry keys present at the last evaluation. */
const SEEN_KEYS_STORAGE_KEY = "tiez_cloud_auto_apply_seen_keys";
/** localStorage key for the last_sync_at of the last evaluated sync. */
const LAST_EVAL_SYNC_STORAGE_KEY = "tiez_cloud_auto_apply_last_eval_sync_at";

const fetchItems = async (): Promise<ClipboardEntry[]> =>
    invoke<ClipboardEntry[]>("get_clipboard_history", {
        limit: HISTORY_PAGE_SIZE,
        offset: 0,
        contentType: undefined,
        sortMode: "activity",
    });

// Same rule as invokeContentFor in useClipboardActions: media content is
// resolved from the database by id on the backend; sending it is waste.
const invokeContentFor = (item: ClipboardEntry): string =>
    item.content_type === "image" || item.content_type === "video" || item.content_type === "file"
        ? ""
        : item.content;

const readString = (key: string): string | null => {
    try {
        return window.localStorage.getItem(key);
    } catch {
        return null;
    }
};

const storeString = (key: string, value: string): void => {
    try {
        window.localStorage.setItem(key, value);
    } catch {
        // Storage unavailable: worst case an entry is applied twice.
    }
};

const readSeenKeys = (): Set<string> => {
    try {
        const raw = window.localStorage.getItem(SEEN_KEYS_STORAGE_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(parsed) ? parsed.filter((k) => typeof k === "string") : []);
    } catch {
        return new Set();
    }
};

const readLastEvalSyncAt = (): number => {
    const raw = readString(LAST_EVAL_SYNC_STORAGE_KEY);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
};

export const useCloudSyncAutoApply = (): void => {
    useEffect(() => {
        if (!CLOUD_SYNC_ENABLED) return;
        let disposed = false;
        let evaluating = false;

        const evaluate = async (lastSyncAt: number | null): Promise<void> => {
            if (evaluating || disposed) return;
            evaluating = true;
            try {
                const items = await fetchItems().catch(() => null);
                if (disposed || !items) return;
                const keys = items.map(autoApplyItemKey);
                const lastAppliedKey = readString(LAST_APPLIED_STORAGE_KEY);
                if (lastAppliedKey === null) {
                    // First run after this feature ships: never retro-apply
                    // what is already in the history. Record the baseline;
                    // only entries that arrive afterwards can be applied.
                    const newest = pickNewestItem(items);
                    if (newest) {
                        storeString(LAST_APPLIED_STORAGE_KEY, autoApplyItemKey(newest));
                    }
                } else {
                    const candidate = pickAutoApplyCandidate(items, readSeenKeys(), lastAppliedKey);
                    if (candidate) {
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
                            storeString(LAST_APPLIED_STORAGE_KEY, autoApplyItemKey(candidate));
                        } catch (err) {
                            console.error("Cloud sync auto-apply to clipboard failed:", err);
                        }
                    }
                }
                storeString(SEEN_KEYS_STORAGE_KEY, JSON.stringify(keys));
                if (lastSyncAt !== null) {
                    storeString(LAST_EVAL_SYNC_STORAGE_KEY, String(lastSyncAt));
                }
            } finally {
                evaluating = false;
            }
        };

        // A sync that finished before this webview was listening (app
        // start) still gets its evaluation, once, via the persisted
        // status: only if it received items and was never evaluated.
        void (async () => {
            const status = await invoke<CloudSyncStatusPayload>("get_cloud_sync_status").catch(
                () => null
            );
            if (disposed || !status) return;
            const lastSyncAt = status.last_sync_at ?? null;
            if (
                lastSyncAt !== null &&
                lastSyncAt > readLastEvalSyncAt() &&
                (status.received_items ?? 0) > 0
            ) {
                await evaluate(lastSyncAt);
            } else if (readString(LAST_APPLIED_STORAGE_KEY) === null) {
                // No qualifying sync yet, but the baseline still has to be
                // recorded before the first one lands.
                await evaluate(null);
            }
        })();

        const unlisten = listen<CloudSyncStatusPayload>("cloud-sync-status", (event) => {
            const payload = event.payload;
            if (payload.state !== "idle" || (payload.received_items ?? 0) <= 0) {
                return;
            }
            void evaluate(payload.last_sync_at ?? null);
        });

        return () => {
            disposed = true;
            void unlisten.then((fn) => fn()).catch(() => undefined);
        };
    }, []);
};
