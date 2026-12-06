// The sync wire protocol's content identity: FNV-1a 32-bit, exactly as the
// desktop computes it in database::calc_sync_content_hash (which documents
// that it must stay in sync with the mobile implementation). The result is
// carried in each item's `content_hash` and forms its sync key
// `${content_type}:${hash}`.
import { dataUrlToBytes, utf8Encode } from './bytes';

const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

export function fnv1a32(bytes: Uint8Array): number {
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, FNV_PRIME);
  }
  return (hash >>> 0) || 1;
}

/** Line endings normalize to \n before hashing, as on the desktop. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function syncContentHash(contentType: string, content: string): number {
  if (contentType === 'image') {
    const trimmed = content.trim();
    if (trimmed.startsWith('data:')) {
      const bytes = dataUrlToBytes(trimmed);
      if (bytes) return fnv1a32(bytes);
    }
    return fnv1a32(utf8Encode(trimmed));
  }
  return fnv1a32(utf8Encode(normalizeText(content)));
}

/**
 * A per-item change digest (any stable string function is fine — it is only
 * compared against this device's own previous digests to decide what to
 * push). FNV-1a over a JSON seed of the mutable fields.
 */
export function itemDigest(seed: Record<string, unknown>): string {
  return String(fnv1a32(utf8Encode(JSON.stringify(seed))));
}
