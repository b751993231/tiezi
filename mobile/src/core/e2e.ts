// End-to-end encryption, format v1 — implemented from the desktop's
// docs/E2E-ENCRYPTION.md. Wire-compatible with the desktop's
// src-tauri/src/services/e2e.rs:
//
//   box  = "TZE1" || nonce(12) || AES-256-GCM ciphertext || tag(16)
//   aad  = "tiez-e2e-v1/<kind>"
//   keys = HMAC-SHA256(master, "tiez-e2e-v1 <purpose>") per purpose
//
// Pure functions only (randomness is injected), so Node can run the
// cross-platform vectors in scripts/e2e-vectors.test.mts against this file.
import { gcm } from '@noble/ciphers/aes';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

import { b64Decode, b64Encode, concatBytes, hexEncode, utf8Encode } from './bytes';

export type E2eKind = 'mqtt' | 'snapshot' | 'ops' | 'settings' | 'blob';

/** Relay/clipboard messages further than this from our clock are replays. */
export const MESSAGE_MAX_SKEW_MS = 10 * 60 * 1000;

const BOX_MAGIC = new Uint8Array([0x54, 0x5a, 0x45, 0x31]); // "TZE1"
const TEXT_PREFIX = 'tze1:';
const NONCE_LEN = 12;
const MIN_BOX_LEN = BOX_MAGIC.length + NONCE_LEN + 16;

export type RandomSource = (length: number) => Uint8Array;

export class E2eKeyring {
  private constructor(
    readonly master: Uint8Array,
    private readonly purposeKeys: Record<'mqtt' | 'webdav' | 'blobName', Uint8Array>,
    readonly fingerprint: string,
  ) {}

  /** Parse a shared key as written by the desktop (base64url, 32 bytes). */
  static parse(text: string | null | undefined): E2eKeyring | null {
    if (!text?.trim()) return null;
    const master = b64Decode(text.trim());
    if (!master || master.length !== 32) return null;
    return E2eKeyring.fromMaster(master);
  }

  static fromMaster(master: Uint8Array): E2eKeyring {
    if (master.length !== 32) throw new Error('E2E master key must be 32 bytes');
    const fpHex = hexEncode(sha256(master).slice(0, 4)).toUpperCase();
    return new E2eKeyring(master.slice(), {
      mqtt: hmac(sha256, master, utf8Encode('tiez-e2e-v1 mqtt')),
      webdav: hmac(sha256, master, utf8Encode('tiez-e2e-v1 webdav')),
      blobName: hmac(sha256, master, utf8Encode('tiez-e2e-v1 blob-name')),
    }, `${fpHex.slice(0, 4)}-${fpHex.slice(4)}`);
  }

  static generate(random: RandomSource): E2eKeyring {
    return E2eKeyring.fromMaster(random(32));
  }

  /** The shareable form of the master key (base64url, no padding). */
  get masterText(): string {
    return b64Encode(this.master).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  private keyFor(kind: E2eKind): Uint8Array {
    return kind === 'mqtt' ? this.purposeKeys.mqtt : this.purposeKeys.webdav;
  }

  /** Seal with a caller-provided nonce (tests pin nonces; app code uses seal()). */
  sealWithNonce(kind: E2eKind, plaintext: Uint8Array, nonce: Uint8Array): Uint8Array {
    const body = gcm(this.keyFor(kind), nonce, utf8Encode(`tiez-e2e-v1/${kind}`)).encrypt(plaintext);
    return concatBytes(BOX_MAGIC, nonce, body);
  }

  seal(kind: E2eKind, plaintext: Uint8Array, random: RandomSource): Uint8Array {
    return this.sealWithNonce(kind, plaintext, random(NONCE_LEN));
  }

  /** Null for anything that is not a valid box for this keyring and kind. */
  open(kind: E2eKind, data: Uint8Array): Uint8Array | null {
    if (!E2eKeyring.isSealed(data) || data.length < MIN_BOX_LEN) return null;
    const nonce = data.slice(BOX_MAGIC.length, BOX_MAGIC.length + NONCE_LEN);
    try {
      return gcm(this.keyFor(kind), nonce, utf8Encode(`tiez-e2e-v1/${kind}`)).decrypt(
        data.slice(BOX_MAGIC.length + NONCE_LEN),
      );
    } catch {
      return null;
    }
  }

  /** Blob file name under E2E: keyed hash, so names don't reveal content hashes. */
  blobName(plaintext: Uint8Array): string {
    return hexEncode(hmac(sha256, this.purposeKeys.blobName, plaintext));
  }

  /** A clipboard/relay message as `tze1:` text (kind 'mqtt'). */
  sealTextWithNonce(json: string, nonce: Uint8Array): string {
    return TEXT_PREFIX + b64Encode(this.sealWithNonce('mqtt', utf8Encode(json), nonce));
  }

  sealText(json: string, random: RandomSource): string {
    return this.sealTextWithNonce(json, random(NONCE_LEN));
  }

  /** Open a `tze1:` payload back to its JSON text. Null if not ours. */
  openText(payload: string): string | null {
    if (!E2eKeyring.isSealedText(payload)) return null;
    const box = b64Decode(payload.trim().slice(TEXT_PREFIX.length));
    if (!box) return null;
    const plain = this.open('mqtt', box);
    return plain ? new TextDecoder().decode(plain) : null;
  }

  static isSealed(data: Uint8Array): boolean {
    return data.length >= BOX_MAGIC.length && BOX_MAGIC.every((b, i) => data[i] === b);
  }

  static isSealedText(payload: string): boolean {
    return payload.trimStart().startsWith(TEXT_PREFIX);
  }
}
