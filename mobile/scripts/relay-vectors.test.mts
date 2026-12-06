// Relay equivalents of the retired MQTT URL vectors (the original project
// asserted mqtt(s):// URL shapes in scripts/mqtt-url.test.mts; MQTT is gone
// in this build, so the same ground is covered here for the self-hosted
// relay): URL normalization, the wire envelope, reconnect backoff, the
// notice scope relation, and the clipboard inbox's replay rules — including
// the desktop sync_notifications.rs scope assertions.
//   node --experimental-transform-types --import ./tests/register.mjs scripts/relay-vectors.test.mts
import assert from 'node:assert/strict';
import {
  helloFrame,
  messageFrame,
  normalizeRelayUrl,
  parseRelayFrame,
  reconnectDelayMs,
  relayUrlWithToken,
} from '../src/core/relayProtocol.ts';
import { encodeNotice, webdavScope, NoticeGate } from '../src/core/notices.ts';
import { E2eKeyring } from '../src/core/e2e.ts';
import { ClipboardInbox, buildClipboardPayload } from '../src/relay/inbox.ts';

// --- URL normalization (counterpart of the mqtt-url vectors) ---------------
assert.equal(normalizeRelayUrl('192.168.6.2:8765'), 'ws://192.168.6.2:8765');
assert.equal(normalizeRelayUrl('ws://192.168.6.2:8765/'), 'ws://192.168.6.2:8765');
assert.equal(normalizeRelayUrl(' http://relay.example:8765/ '), 'ws://relay.example:8765');
assert.equal(normalizeRelayUrl('https://relay.example/'), 'wss://relay.example');
assert.throws(() => normalizeRelayUrl('mqtt://broker:1883'));
assert.throws(() => normalizeRelayUrl(''));
assert.throws(() => normalizeRelayUrl('ws://'));
assert.ok(relayUrlWithToken('ws://192.168.6.2:8765', 'tok en').includes('token=tok+en'));

// --- Wire envelope -----------------------------------------------------------
assert.deepEqual(JSON.parse(helloFrame('mobile-1')), { type: 'hello', device_id: 'mobile-1' });
assert.deepEqual(JSON.parse(messageFrame('clipboard', 'tze1:xyz')), {
  type: 'msg',
  kind: 'clipboard',
  data: 'tze1:xyz',
});
assert.deepEqual(parseRelayFrame('{"type":"welcome","device_id":"mobile-1"}'), { type: 'welcome' });
assert.deepEqual(parseRelayFrame('{"type":"msg","kind":"notice","data":"{}","from":"pc"}'), {
  type: 'msg',
  kind: 'notice',
  data: '{}',
});
assert.deepEqual(parseRelayFrame('{"type":"msg","kind":"file","data":"x"}'), { type: 'other' });
assert.deepEqual(parseRelayFrame('not json'), { type: 'other' });
assert.deepEqual(parseRelayFrame('{"type":"other"}'), { type: 'other' });

// --- Backoff: 5s doubling to a 60s cap (notes/relay-protocol.md) ------------
assert.equal(reconnectDelayMs(1), 5000);
assert.equal(reconnectDelayMs(2), 10000);
assert.equal(reconnectDelayMs(3), 20000);
assert.equal(reconnectDelayMs(4), 40000);
assert.equal(reconnectDelayMs(5), 60000);
assert.equal(reconnectDelayMs(9), 60000);

// --- Notice scope (desktop sync_notifications.rs test vectors) ---------------
assert.equal(
  webdavScope('https://EXAMPLE.com:443/dav/', 'u', 'tiez-sync'),
  webdavScope('https://example.com/dav', 'u', 'tiez-sync'),
);
assert.notEqual(
  webdavScope('https://example.com/dav', 'u', 'tiez-sync'),
  webdavScope('https://example.com/dav', 'other', 'tiez-sync'),
);
assert.notEqual(
  webdavScope('https://example.com/dav', 'u', 'tiez-sync'),
  webdavScope('https://example.com/dav', 'u', 'other-base'),
);
assert.equal(
  webdavScope('https://user:pass@example.com/dav#frag', 'u', 'tiez-sync'),
  webdavScope('https://example.com/dav', 'u', 'tiez-sync'),
);
assert.match(webdavScope('https://example.com/dav', 'u', 'tiez-sync')!, /^[0-9a-f]{64}$/);
assert.equal(webdavScope('ftp://example.com/dav', 'u', 'tiez-sync'), null);

// --- Notices: own events and duplicates are ignored --------------------------
const gate = new NoticeGate();
const scope = webdavScope('https://example.com/dav', 'u', 'tiez-sync')!;
const EVENT = '123e4567-e89b-42d3-a456-426614174000';
const EVENT2 = '123e4567-e89b-42d3-a456-426614174001';
const notice = encodeNotice(scope, 'desktop-1', EVENT);
assert.equal(gate.accept(notice, scope, 'mobile-1'), true);
assert.equal(gate.accept(notice, scope, 'mobile-1'), false, 'duplicate event');
assert.equal(gate.accept(encodeNotice(scope, 'mobile-1', EVENT2), scope, 'mobile-1'), false, 'own event');
const otherScope = webdavScope('https://other.example/dav', 'u', 'tiez-sync')!;
assert.equal(gate.accept(encodeNotice(otherScope, 'desktop-1', EVENT2), scope, 'mobile-1'), false, 'different sync space');
assert.equal(gate.accept('{"v":1,"kind":"webdav_changed"}', scope, 'mobile-1'), false, 'incomplete');
assert.equal(gate.accept('not json', scope, 'mobile-1'), false);

// --- Clipboard inbox: seal/open round trip + replay rules --------------------
const keyring = E2eKeyring.parse('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8')!;
const fixedRandom = (n: number) => new Uint8Array(n).fill(3);
const now = 1_700_000_000_000;
const sealedPayload = buildClipboardPayload('你好，电脑', keyring, fixedRandom, now);
assert.ok(sealedPayload.startsWith('tze1:'));
const inbox = new ClipboardInbox(keyring);
const accepted = inbox.accept(sealedPayload, now);
assert.equal(accepted?.content, '你好，电脑');
assert.equal(accepted?.sender, 'mobile');
assert.match(accepted?.id ?? '', /^[0-9a-f]{16}$/);
assert.equal(inbox.accept(sealedPayload, now), null, 'replay of the same id');
const stale = buildClipboardPayload('old', keyring, (n) => new Uint8Array(n).fill(9), now - 11 * 60_000);
assert.equal(inbox.accept(stale, now), null, 'outside the 10-minute window');
assert.equal(inbox.accept('{"msg":"plain"}', now), null, 'plaintext refused when a key is set');

const openInbox = new ClipboardInbox(null);
assert.equal(
  openInbox.accept(JSON.stringify({ content: 'via content field', timestamp: now, id: '0011223344556677' }), now)?.content,
  'via content field',
);
assert.equal(openInbox.accept(sealedPayload, now), null, 'sealed refused when no key is set');

console.log('relay vectors ok');
