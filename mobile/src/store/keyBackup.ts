// Passphrase-wrapped backup of the E2E master key ("TZK1" envelope, see
// notes/key-backup-spec.md — the desktop implements the same format).
//
// This is a NEW outer layer around the key string: PBKDF2-HMAC-SHA256
// derives a KEK from the user's passphrase, AES-256-GCM seals the master
// key text. src/core/e2e.ts is untouched; the key text form and the
// fingerprint come straight from E2eKeyring. The backup file itself is
// stored in plaintext JSON on WebDAV — only `data` is secret, and it is
// useless without the passphrase.
import { gcm } from '@noble/ciphers/aes';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

import { b64Decode, b64Encode, utf8Decode, utf8Encode } from '../core/bytes';
import { E2eKeyring, type RandomSource } from '../core/e2e';

export const KEY_BACKUP_FILE = 'key-backup.json';

const BACKUP_TYPE = 'tiezi-key-backup';
const KDF_NAME = 'PBKDF2-HMAC-SHA256';
const KDF_ITERATIONS = 600000;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const AAD = utf8Encode('tiezi-key-backup-v1');

/** The one message for both failure modes: they are indistinguishable. */
export const KEY_BACKUP_OPEN_ERROR = '口令不对，或备份已损坏';

export type KeyBackupInfo = {
  fingerprint: string;
  createdAt: number;
};

type ParsedEnvelope = KeyBackupInfo & {
  iter: number;
  salt: Uint8Array;
  nonce: Uint8Array;
  data: Uint8Array;
};

const PBKDF2_CHUNK_ITERATIONS = 1000;

function yieldToUiThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * PBKDF2-HMAC-SHA256 for a 32-byte derived key (a single block), computed
 * in chunks that yield to the event loop. noble's one-shot pbkdf2 runs all
 * 600k HMAC rounds synchronously; on Hermes (no JIT) that freezes the UI
 * for tens of seconds, so the iteration chain is hand-rolled here from
 * the hmac primitive and yields every ~1000 rounds. The output is
 * identical to pbkdf2(sha256, ...) — the vector test cross-checks both.
 */
export async function deriveKekAsync(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = utf8Encode(passphrase);
  const firstMessage = new Uint8Array(salt.length + 4);
  firstMessage.set(salt);
  firstMessage[salt.length + 3] = 1; // block index 1, big-endian (dkLen 32 = one block)
  let u = hmac(sha256, key, firstMessage);
  const t = u.slice();
  let done = 1;
  while (done < iterations) {
    const step = Math.min(PBKDF2_CHUNK_ITERATIONS, iterations - done);
    for (let i = 0; i < step; i++) {
      u = hmac(sha256, key, u);
      for (let j = 0; j < t.length; j++) t[j] = t[j] ^ u[j];
    }
    done += step;
    if (done < iterations) await yieldToUiThread();
  }
  return t;
}

function parseEnvelope(jsonText: string): ParsedEnvelope | null {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1 || obj.type !== BACKUP_TYPE) return null;
  const kdf = obj.kdf as Record<string, unknown> | undefined;
  const cipher = obj.cipher as Record<string, unknown> | undefined;
  if (!kdf || kdf.name !== KDF_NAME || typeof kdf.iter !== 'number') return null;
  // Sanity bounds: the iter count comes from the file, so refuse absurd
  // values before spending CPU on them.
  if (!Number.isInteger(kdf.iter) || kdf.iter < 1 || kdf.iter > 5_000_000) return null;
  if (!cipher || cipher.name !== 'AES-256-GCM') return null;
  if (typeof kdf.salt !== 'string' || typeof cipher.nonce !== 'string') return null;
  if (typeof obj.data !== 'string' || typeof obj.fingerprint !== 'string') return null;
  if (typeof obj.createdAt !== 'number') return null;
  const salt = b64Decode(kdf.salt);
  const nonce = b64Decode(cipher.nonce);
  const data = b64Decode(obj.data);
  if (!salt || salt.length !== SALT_LEN) return null;
  if (!nonce || nonce.length !== NONCE_LEN) return null;
  if (!data || data.length <= 16) return null;
  return {
    fingerprint: obj.fingerprint,
    createdAt: obj.createdAt,
    iter: kdf.iter,
    salt,
    nonce,
    data,
  };
}

/** Public metadata of a backup file; null when the text is not a valid backup. */
export function parseKeyBackupInfo(jsonText: string): KeyBackupInfo | null {
  const env = parseEnvelope(jsonText);
  return env ? { fingerprint: env.fingerprint, createdAt: env.createdAt } : null;
}

/**
 * Wrap the master key text under a passphrase. Randomness is injected
 * (salt first, then nonce) so tests can pin the whole envelope.
 */
export async function wrapKeyBackup(
  masterText: string,
  passphrase: string,
  random: RandomSource,
  createdAt: number = Date.now(),
): Promise<string> {
  const ring = E2eKeyring.parse(masterText);
  if (!ring) throw new Error('本机密钥格式不对，无法备份');
  if (!passphrase) throw new Error('备份口令不能为空');
  const salt = random(SALT_LEN);
  const nonce = random(NONCE_LEN);
  const kek = await deriveKekAsync(passphrase, salt, KDF_ITERATIONS);
  const sealed = gcm(kek, nonce, AAD).encrypt(utf8Encode(ring.masterText));
  return JSON.stringify({
    v: 1,
    type: BACKUP_TYPE,
    kdf: { name: KDF_NAME, iter: KDF_ITERATIONS, salt: b64Encode(salt) },
    cipher: { name: 'AES-256-GCM', nonce: b64Encode(nonce) },
    fingerprint: ring.fingerprint,
    createdAt,
    data: b64Encode(sealed),
  });
}

/**
 * Open a backup file with the passphrase and return the canonical master
 * key text. A wrong passphrase and a corrupted file fail identically.
 */
export async function unwrapKeyBackup(jsonText: string, passphrase: string): Promise<string> {
  const env = parseEnvelope(jsonText);
  if (!env) throw new Error('备份文件格式不对');
  const kek = await deriveKekAsync(passphrase, env.salt, env.iter);
  let plain: Uint8Array;
  try {
    plain = gcm(kek, env.nonce, AAD).decrypt(env.data);
  } catch {
    throw new Error(KEY_BACKUP_OPEN_ERROR);
  }
  const ring = E2eKeyring.parse(utf8Decode(plain));
  if (!ring) throw new Error(KEY_BACKUP_OPEN_ERROR);
  return ring.masterText;
}
