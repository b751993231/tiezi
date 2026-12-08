// Auto-apply decision vectors (src/sync/autoApply.ts): after a WebDAV
// sync, the newest peer item — and only that one — is written to the
// system clipboard, at most once per version, never rolling back.
//   node --experimental-transform-types --import ./tests/register.mjs scripts/autoapply-vectors.test.mts
import assert from 'node:assert/strict';
import { syncKeyOf } from '../src/sync/engine.ts';
import { normalizeItem, type CloudItem } from '../src/sync/types.ts';
import {
  lastAppliedMarkFor,
  pickAutoApplyCandidate,
  type LastAppliedMark,
} from '../src/sync/autoApply.ts';

const text = (content: string, timestamp: number, extra: Partial<CloudItem> = {}): CloudItem =>
  normalizeItem({ content_type: 'text', content, source_app: 'desktop', timestamp, ...extra });

const keyOf = (item: CloudItem): string => {
  const key = syncKeyOf(item);
  assert.ok(key, 'test items must have a sync key');
  return key;
};

const NO_LOCAL = new Set<string>();

// A fresh peer item with no history of applied items is picked.
const peerFresh = text('from the desktop', 1_000);
assert.equal(pickAutoApplyCandidate([peerFresh], NO_LOCAL, null), peerFresh);
assert.deepEqual(lastAppliedMarkFor(peerFresh), { syncKey: keyOf(peerFresh), at: 1_000 });

// The newest entry being this device's own (its sync key is in the local
// store) blocks application entirely — no fall-through to older peer
// items, which would clobber what the user just copied on this device.
const ownNewest = text('copied on this phone', 2_000);
const peerOlder = text('older desktop copy', 1_500);
assert.equal(
  pickAutoApplyCandidate([ownNewest, peerOlder], new Set([keyOf(ownNewest)]), null),
  null,
);

// A tombstone on top is skipped; the newest live peer item under it wins.
const tombstone = text('deleted on desktop', 3_000, { deleted_at: 3_000 });
assert.equal(pickAutoApplyCandidate([tombstone, peerOlder], NO_LOCAL, null), peerOlder);

// Everything deleted (or nothing at all) applies nothing.
assert.equal(pickAutoApplyCandidate([tombstone], NO_LOCAL, null), null);
assert.equal(pickAutoApplyCandidate([], NO_LOCAL, null), null);

// Once applied, the same version of the same item is never applied again.
const applied: LastAppliedMark = { syncKey: keyOf(peerFresh), at: 1_000 };
assert.equal(pickAutoApplyCandidate([peerFresh], NO_LOCAL, applied), null);

// Same content re-copied on the peer (same sync key, newer timestamp) is
// a fresh version and applies again.
const peerRecopied = text('from the desktop', 4_000);
assert.equal(keyOf(peerRecopied), keyOf(peerFresh));
assert.equal(pickAutoApplyCandidate([peerRecopied], NO_LOCAL, applied), peerRecopied);

// A different item older than the last applied one never rolls the
// clipboard back.
const peerStale = text('stale desktop copy', 500);
assert.equal(pickAutoApplyCandidate([peerStale], NO_LOCAL, applied), null);

// A different item with the exact same timestamp as the applied one is
// still new content (two devices copied in the same millisecond).
const peerSameMs = text('same millisecond, other text', 1_000);
assert.equal(pickAutoApplyCandidate([peerSameMs], NO_LOCAL, applied), peerSameMs);

// A peer item this device has since adopted into its local store (the
// user tapped copy on it, or it arrived via relay) is no longer foreign.
assert.equal(pickAutoApplyCandidate([peerFresh], new Set([keyOf(peerFresh)]), null), null);

// A peer FILE on top must not block the peer text under it: files cannot
// be pasted, so the picker skips them instead of giving up. (Before this,
// the file was picked, "applied" as text, marked — and the text behind
// it could never reach the clipboard again.)
const fileItem = (name: string, timestamp: number): CloudItem =>
  normalizeItem({ content_type: 'file', content: name, source_app: 'desktop', timestamp });
const peerFile = fileItem('report.pdf', 5_000);
const peerTextUnderFile = text('text under the file', 4_500);
assert.equal(pickAutoApplyCandidate([peerFile, peerTextUnderFile], NO_LOCAL, null), peerTextUnderFile);

// Same for a peer video on top.
const peerVideo = normalizeItem({
  content_type: 'video',
  content: 'clip.mp4',
  source_app: 'desktop',
  timestamp: 5_500,
});
assert.equal(pickAutoApplyCandidate([peerVideo, peerTextUnderFile], NO_LOCAL, null), peerTextUnderFile);

// Skipping a file does not license rolling back past the applied mark:
// the text under the file is older than the mark, so nothing applies.
assert.equal(pickAutoApplyCandidate([peerFile, peerStale], NO_LOCAL, applied), null);

// A local item still stops the scan even with a peer file above it: the
// user's own newest copy wins over everything older.
assert.equal(
  pickAutoApplyCandidate([peerFile, ownNewest, peerTextUnderFile], new Set([keyOf(ownNewest)]), null),
  null,
);

// A peer image on top is applicable and is picked as before.
const peerImage = normalizeItem({
  content_type: 'image',
  content: 'data:image/png;base64,AAAA',
  source_app: 'desktop',
  timestamp: 6_000,
});
assert.equal(pickAutoApplyCandidate([peerImage, peerTextUnderFile], NO_LOCAL, null), peerImage);

console.log('autoapply vectors ok');
