import { describe, expect, it } from "vitest";
import type { ClipboardEntry } from "../types/clipboard";
import {
    autoApplyItemKey,
    isAutoApplicable,
    pickNewestItem,
    shouldAutoApply,
} from "./cloudAutoApply";

const entry = (overrides: Partial<ClipboardEntry>): ClipboardEntry => ({
    id: 1,
    content_type: "text",
    content: "hello",
    source_app: "phone",
    timestamp: 1000,
    created_at: 1000,
    sort_at: 1000,
    preview: "hello",
    is_pinned: false,
    tags: [],
    ...overrides,
});

describe("cloudAutoApply pickNewestItem", () => {
    it("picks the entry with the largest sort_at regardless of list order", () => {
        const older = entry({ id: 1, sort_at: 1000, timestamp: 1000 });
        const newer = entry({ id: 2, sort_at: 2000, timestamp: 2000 });
        expect(pickNewestItem([newer, older])?.id).toBe(2);
        expect(pickNewestItem([older, newer])?.id).toBe(2);
    });

    it("a pinned entry does not win over a newer unpinned one", () => {
        const pinned = entry({ id: 1, is_pinned: true, sort_at: 1000, timestamp: 1000 });
        const fresh = entry({ id: 2, sort_at: 5000, timestamp: 5000 });
        expect(pickNewestItem([pinned, fresh])?.id).toBe(2);
    });

    it("falls back to timestamp when sort_at is missing or zero", () => {
        const a = entry({ id: 1, sort_at: 0, timestamp: 3000 });
        const b = entry({ id: 2, sort_at: 2000, timestamp: 2000 });
        expect(pickNewestItem([a, b])?.id).toBe(1);
    });

    it("ignores session-only entries without a database row", () => {
        const session = entry({ id: -1, sort_at: 9000, timestamp: 9000 });
        const stored = entry({ id: 3, sort_at: 1000, timestamp: 1000 });
        expect(pickNewestItem([session, stored])?.id).toBe(3);
        expect(pickNewestItem([session])).toBeNull();
        expect(pickNewestItem([])).toBeNull();
    });
});

describe("cloudAutoApply autoApplyItemKey", () => {
    it("changes when a remote re-copy bumps sort_at of the same row", () => {
        const before = entry({ id: 7, sort_at: 1000, timestamp: 1000 });
        const recopied = entry({ id: 7, sort_at: 4000, timestamp: 4000 });
        expect(autoApplyItemKey(before)).not.toBe(autoApplyItemKey(recopied));
    });
});

describe("cloudAutoApply isAutoApplicable", () => {
    it("allows text-like and image entries", () => {
        expect(isAutoApplicable(entry({ content_type: "text" }))).toBe(true);
        expect(isAutoApplicable(entry({ content_type: "code" }))).toBe(true);
        expect(isAutoApplicable(entry({ content_type: "url" }))).toBe(true);
        expect(isAutoApplicable(entry({ content_type: "rich_text" }))).toBe(true);
        expect(isAutoApplicable(entry({ content_type: "image" }))).toBe(true);
    });

    it("rejects file and video entries", () => {
        expect(isAutoApplicable(entry({ content_type: "file" }))).toBe(false);
        expect(isAutoApplicable(entry({ content_type: "video" }))).toBe(false);
    });

    it("rejects sensitive-tagged entries in any case", () => {
        expect(isAutoApplicable(entry({ tags: ["sensitive"] }))).toBe(false);
        expect(isAutoApplicable(entry({ tags: ["Password"] }))).toBe(false);
        expect(isAutoApplicable(entry({ tags: ["密码"] }))).toBe(false);
        expect(isAutoApplicable(entry({ tags: ["work"] }))).toBe(true);
    });
});

describe("cloudAutoApply shouldAutoApply", () => {
    const candidate = entry({ id: 2, sort_at: 2000, timestamp: 2000 });

    it("applies a remote entry that became the newest during the sync run", () => {
        expect(
            shouldAutoApply({ candidate, topKeyAtSyncStart: "1:1000", lastAppliedKey: "1:1000" })
        ).toBe(true);
    });

    it("does not apply when the newest entry did not change during the run", () => {
        expect(
            shouldAutoApply({
                candidate,
                topKeyAtSyncStart: autoApplyItemKey(candidate),
                lastAppliedKey: null,
            })
        ).toBe(false);
    });

    it("does not apply the same entry version twice", () => {
        expect(
            shouldAutoApply({
                candidate,
                topKeyAtSyncStart: "1:1000",
                lastAppliedKey: autoApplyItemKey(candidate),
            })
        ).toBe(false);
    });

    it("applies again when the same entry is re-copied remotely (new version)", () => {
        const recopied = entry({ id: 2, sort_at: 6000, timestamp: 6000 });
        expect(
            shouldAutoApply({
                candidate: recopied,
                topKeyAtSyncStart: "1:1000",
                lastAppliedKey: autoApplyItemKey(candidate),
            })
        ).toBe(true);
    });

    it("requires a sync-start snapshot and a candidate", () => {
        expect(
            shouldAutoApply({ candidate, topKeyAtSyncStart: null, lastAppliedKey: null })
        ).toBe(false);
        expect(
            shouldAutoApply({ candidate: null, topKeyAtSyncStart: "1:1000", lastAppliedKey: null })
        ).toBe(false);
    });

    it("never applies a non-applicable newest entry", () => {
        const file = entry({ id: 9, content_type: "file", sort_at: 9000, timestamp: 9000 });
        expect(
            shouldAutoApply({ candidate: file, topKeyAtSyncStart: "1:1000", lastAppliedKey: null })
        ).toBe(false);
    });
});
