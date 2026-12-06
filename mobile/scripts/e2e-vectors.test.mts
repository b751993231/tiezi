// Cross-platform check for src/core/e2e.ts. The expected values are the
// ones the desktop asserts in src-tauri/src/services/e2e.rs (computed
// independently with Python's `cryptography`); the vectors are copied
// verbatim from the original mobile project's scripts/e2e-vectors.test.mts,
// with call sites adapted to this project's keyring API. Run:
//   node --experimental-transform-types --import ./tests/register.mjs scripts/e2e-vectors.test.mts
import assert from 'node:assert/strict';
import { E2eKeyring } from '../src/core/e2e.ts';
import { b64Decode, hexEncode } from '../src/core/bytes.ts';

const keys = E2eKeyring.parse('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
assert.ok(keys);
assert.equal(keys.fingerprint, '630D-CD29');

const nonce = new Uint8Array(12).fill(7);
const sealed = keys.sealWithNonce('snapshot', new TextEncoder().encode('{"hello":1}'), nonce);
assert.equal(
  hexEncode(sealed),
  '545a4531070707070707070707070707dc4695fd4174557c625f7db3184af24a0b750b0879bca117e59877',
);
assert.equal(new TextDecoder().decode(keys.open('snapshot', sealed)!), '{"hello":1}');
assert.equal(keys.open('ops', sealed), null);
assert.equal(
  keys.blobName(new TextEncoder().encode('hello')),
  'b91001f940c067a8658ea440653e662976cc302d43d2d20426903f32fbdefd65',
);

const text = keys.sealTextWithNonce('{"msg":"hi"}', nonce);
assert.ok(E2eKeyring.isSealedText(text));
assert.equal(new TextDecoder().decode(keys.open('mqtt', b64Decode(text.slice(5))!)!), '{"msg":"hi"}');
assert.equal(E2eKeyring.parse('too-short'), null);

console.log('e2e vectors ok');
