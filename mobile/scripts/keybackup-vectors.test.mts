// Cross-platform check for src/store/keyBackup.ts (TZK1 key backup
// envelope). The pinned envelope below is the reference value: the desktop
// implementation must produce byte-identical output for the same key,
// passphrase, salt, nonce and timestamp. Run:
//   node --experimental-transform-types --import ./tests/register.mjs scripts/keybackup-vectors.test.mts
import assert from 'node:assert/strict';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha256 } from '@noble/hashes/sha256';
import { utf8Encode } from '../src/core/bytes.ts';
import { E2eKeyring } from '../src/core/e2e.ts';
import {
  KEY_BACKUP_OPEN_ERROR,
  deriveKekAsync,
  parseKeyBackupInfo,
  unwrapKeyBackup,
  wrapKeyBackup,
} from '../src/store/keyBackup.ts';

const MASTER_TEXT = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const PASSPHRASE = 'tiezi-test-passphrase 口令';
const CREATED_AT = 1730000000000;

const SALT = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
const NONCE = Uint8Array.from({ length: 12 }, (_, i) => 0x50 + i);

/** Deterministic RandomSource: serves the pinned salt, then the nonce. */
function pinnedRandom(): (n: number) => Uint8Array {
  const queue = [SALT, NONCE];
  return (n: number) => {
    const next = queue.shift();
    assert.ok(next, 'unexpected extra random draw');
    assert.equal(next.length, n);
    return next.slice();
  };
}

// The hand-rolled chunked PBKDF2 must agree with noble's one-shot pbkdf2
// for every iteration count, including counts that cross chunk borders.
for (const iterations of [1, 2, 999, 1000, 1001, 4096, 12345]) {
  const mine = await deriveKekAsync(PASSPHRASE, SALT, iterations);
  const noble = pbkdf2(sha256, utf8Encode(PASSPHRASE), SALT, { c: iterations, dkLen: 32 });
  assert.deepEqual(mine, noble, `deriveKekAsync mismatch at ${iterations} iterations`);
}
{
  const otherSalt = Uint8Array.from({ length: 16 }, (_, i) => i * 7);
  const mine = await deriveKekAsync('another pass', otherSalt, 2500);
  const noble = pbkdf2(sha256, utf8Encode('another pass'), otherSalt, { c: 2500, dkLen: 32 });
  assert.deepEqual(mine, noble, 'deriveKekAsync mismatch for other salt/passphrase');
}

const EXPECTED =
  '{"v":1,"type":"tiezi-key-backup","kdf":{"name":"PBKDF2-HMAC-SHA256","iter":600000,"salt":"oKGio6SlpqeoqaqrrK2urw=="},"cipher":{"name":"AES-256-GCM","nonce":"UFFSU1RVVldYWVpb"},"fingerprint":"630D-CD29","createdAt":1730000000000,"data":"uvFiWhUXJIMypLUSewq3qrbCqiKFbd9QBMWnyIbIZqseba94dKop9YTyR80YeORx0DplyIVQiEzb5Qc="}';

const wrapped = await wrapKeyBackup(MASTER_TEXT, PASSPHRASE, pinnedRandom(), CREATED_AT);
assert.equal(wrapped, EXPECTED);

const ring = E2eKeyring.parse(MASTER_TEXT)!;
const info = parseKeyBackupInfo(wrapped);
assert.deepEqual(info, { fingerprint: ring.fingerprint, createdAt: CREATED_AT });
assert.equal(info!.fingerprint, '630D-CD29');
assert.equal(parseKeyBackupInfo('not json'), null);
assert.equal(parseKeyBackupInfo('{"v":2,"type":"tiezi-key-backup"}'), null);

assert.equal(await unwrapKeyBackup(wrapped, PASSPHRASE), MASTER_TEXT);

// Wrong passphrase and tampered data fail with the same message.
await assert.rejects(
  () => unwrapKeyBackup(wrapped, 'wrong-passphrase'),
  new Error(KEY_BACKUP_OPEN_ERROR),
);
const tampered = wrapped.replace(/"data":"(.)/, (_m, c: string) => `"data":"${c === 'A' ? 'B' : 'A'}`);
assert.notEqual(tampered, wrapped);
await assert.rejects(() => unwrapKeyBackup(tampered, PASSPHRASE), new Error(KEY_BACKUP_OPEN_ERROR));

console.log('keybackup vectors ok');
