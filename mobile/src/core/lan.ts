// LAN transfer encryption, format v1 — implemented from the desktop's
// docs/LAN-TRANSFER-ENCRYPTION.md. Wire-compatible with the desktop's
// src-tauri/src/services/file_transfer/sealed.rs:
//
//   box = "TZL1" || nonce(12) || AES-256-GCM ciphertext || tag(16)
//   aad = "tiez-lan-v1/<kind>"
//
// Pure functions only, so Node can run scripts/lan-vectors.test.mts.
import { gcm } from '@noble/ciphers/aes';

import { b64Decode, concatBytes, utf8Encode } from './bytes';

export type LanKind = 'poll' | 'text' | 'upload' | 'ws' | `download/${number}/${0 | 1}`;

const BOX_MAGIC = new Uint8Array([0x54, 0x5a, 0x4c, 0x31]); // "TZL1"
const NONCE_LEN = 12;
const BOX_OVERHEAD = BOX_MAGIC.length + NONCE_LEN + 16;
/** Download frames hold at most 256 KiB of plaintext. */
export const MAX_DOWNLOAD_FRAME = 256 * 1024 + BOX_OVERHEAD;

export type RandomSource = (length: number) => Uint8Array;

const aadFor = (kind: string) => utf8Encode(`tiez-lan-v1/${kind}`);

/** The `k` value of a pairing URL fragment: 43 base64url characters, 32 bytes. */
export function parseLanKey(text: string | null | undefined): Uint8Array | null {
  const value = (text ?? '').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = b64Decode(value);
  return key && key.length === 32 ? key : null;
}

export function sealLanWithNonce(
  key: Uint8Array,
  kind: string,
  plaintext: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  const body = gcm(key, nonce, aadFor(kind)).encrypt(plaintext);
  return concatBytes(BOX_MAGIC, nonce, body);
}

export function sealLan(key: Uint8Array, kind: string, plaintext: Uint8Array, random: RandomSource): Uint8Array {
  return sealLanWithNonce(key, kind, plaintext, random(NONCE_LEN));
}

/** Null when the box is malformed, for another kind, or tampered with. */
export function openLan(key: Uint8Array, kind: string, data: Uint8Array): Uint8Array | null {
  if (data.length < BOX_OVERHEAD || BOX_MAGIC.some((b, i) => data[i] !== b)) return null;
  try {
    return gcm(key, data.subarray(4, 16), aadFor(kind)).decrypt(data.subarray(16));
  } catch {
    return null;
  }
}

/** Upload chunk body (before sealing): u32 BE metadata length ‖ metadata JSON ‖ chunk bytes. */
export function buildUploadPayload(metadata: unknown, chunk: Uint8Array): Uint8Array {
  const meta = utf8Encode(JSON.stringify(metadata));
  const out = new Uint8Array(4 + meta.length + chunk.length);
  new DataView(out.buffer).setUint32(0, meta.length);
  out.set(meta, 4);
  out.set(chunk, 4 + meta.length);
  return out;
}

/**
 * Read a sealed download stream (`u32 BE length ‖ box` frames) back into
 * plaintext, one frame at a time. Frame i only opens as `download/<i>/<last>`
 * where "last" is decided by the stream ending right after it, so dropped,
 * reordered or truncated frames all fail. Returns false on any bad frame;
 * whatever was written before it must be thrown away by the caller.
 */
export async function openDownloadStream(
  key: Uint8Array,
  size: number,
  read: (length: number) => Uint8Array,
  write: (plain: Uint8Array) => void,
): Promise<boolean> {
  let offset = 0;
  let index = 0;
  do {
    if (size - offset < 4) return false;
    const head = read(4);
    if (head.length !== 4) return false;
    const len = new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
    const end = offset + 4 + len;
    if (len > MAX_DOWNLOAD_FRAME || end > size) return false;
    const box = read(len);
    if (box.length !== len) return false;
    const plain = openLan(key, `download/${index}/${end === size ? 1 : 0}`, box);
    if (!plain) return false;
    write(plain);
    offset = end;
    index += 1;
    if (index % 8 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  } while (offset < size);
  return true;
}

/** Message links point at /download/<token>?name=…; the sealed stream lives at /s/download/<token>. */
export function sealedDownloadPath(url: string): string {
  return url.replace(/^\/download\//, '/s/download/').split('?')[0]!;
}
