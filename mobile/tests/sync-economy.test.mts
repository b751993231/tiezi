// Sync economy: the wire cost of a sync round, counted by request class
// over the stub transport.
//  - First pull of a peer: its snapshot once, each image blob exactly
//    once (background verification), nothing else.
//  - A round where nothing changed anywhere: zero downloads, zero
//    uploads — no snapshot, no blobs, no ops, no head writes.
//  - A text-only change afterwards: no blob traffic at all, and the new
//    text still arrives.
// Run: node --experimental-transform-types --import ./tests/register.mjs tests/sync-economy.test.mts
import assert from 'node:assert/strict';
import { E2eKeyring } from '../src/core/e2e.ts';
import { platformRandomNode } from './nodeRandom.ts';
import { SyncEngine, spaceKeyFor } from '../src/sync/engine.ts';
import { normalizeItem } from '../src/sync/types.ts';
import { WebDavClient } from '../src/sync/webdav.ts';
import { createWebDavStub } from './webdav-stub.mjs';

class MemoryKV {
  private map = new Map<string, string>();
  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.map.set(key, value);
  }
  async remove(key: string) {
    this.map.delete(key);
  }
}

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const keyring = E2eKeyring.parse(KEY)!;

const zeroCounts = () => ({
  snapshotGet: 0,
  blobGet: 0,
  opsGet: 0,
  headPut: 0,
  snapshotPut: 0,
  opsPut: 0,
  blobPut: 0,
});
let counts = zeroCounts();
const reset = () => {
  counts = zeroCounts();
};

const stub = createWebDavStub();
const countingFetch = async (url: string, init?: { method?: string }) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = new URL(url).pathname;
  if (method === 'GET' && path.includes('/devices/')) counts.snapshotGet += 1;
  else if (method === 'GET' && path.includes('/blobs/')) counts.blobGet += 1;
  else if (method === 'GET' && path.includes('/ops/')) counts.opsGet += 1;
  else if (method === 'PUT' && path.endsWith('/head.json')) counts.headPut += 1;
  else if (method === 'PUT' && path.includes('/devices/')) counts.snapshotPut += 1;
  else if (method === 'PUT' && path.includes('/ops/')) counts.opsPut += 1;
  else if (method === 'PUT' && path.includes('/blobs/')) counts.blobPut += 1;
  return stub.fetchImpl(url, init as never);
};

function makeEngine(deviceId: string) {
  const client = new WebDavClient({
    url: 'http://dav.test',
    username: 'u',
    password: 'p',
    basePath: 'tiez-sync',
    keys: keyring,
    fetchImpl: countingFetch as never,
  });
  return new SyncEngine({
    client,
    kv: new MemoryKV(),
    deviceId,
    spaceKey: spaceKeyFor('http://dav.test', 'u', 'tiez-sync'),
    random: platformRandomNode,
  });
}

const desktop = makeEngine('desktop-eco');
const phone = makeEngine('phone-eco');

// --- desktop publishes two texts and two images ------------------------------
const t0 = 1_700_000_000_000;
await desktop.upsertLocalItem(
  normalizeItem({ content_type: 'text', content: '文本一', source_app: 'test', timestamp: t0 + 1 }),
);
await desktop.upsertLocalItem(
  normalizeItem({ content_type: 'text', content: '文本二', source_app: 'test', timestamp: t0 + 2 }),
);
const png = (n: number) =>
  `data:image/png;base64,${Buffer.from([0x89, 0x50, n]).toString('base64')}`;
await desktop.upsertLocalItem(
  normalizeItem({ content_type: 'image', content: png(1), source_app: 'test', timestamp: t0 + 3 }),
);
await desktop.upsertLocalItem(
  normalizeItem({ content_type: 'image', content: png(2), source_app: 'test', timestamp: t0 + 4 }),
);
await desktop.sync();
await desktop.whenBackgroundSettled();

// --- phone's first pull: one snapshot, each image blob verified once ---------
reset();
await phone.sync();
await phone.whenBackgroundSettled();
assert.equal(counts.snapshotGet, 1, 'first pull downloads the peer snapshot once');
assert.equal(counts.blobGet, 2, 'first pull verifies each image blob exactly once');
const items1 = await phone.mergedItems();
assert.equal(items1.filter((i) => i.deleted_at === 0).length, 4);

// --- a round where nothing changed: completely silent on the wire ------------
reset();
await phone.sync();
await phone.whenBackgroundSettled();
assert.deepEqual(counts, zeroCounts(), `no-change round must not move any payload, got ${JSON.stringify(counts)}`);

// --- a text-only change: no blob traffic, the text still arrives -------------
await desktop.upsertLocalItem(
  normalizeItem({ content_type: 'text', content: '文本三', source_app: 'test', timestamp: t0 + 5 }),
);
await desktop.sync();
await desktop.whenBackgroundSettled();
reset();
await phone.sync();
await phone.whenBackgroundSettled();
assert.equal(counts.blobGet, 0, 'no blob downloads for a text-only change');
assert.ok(counts.opsGet + counts.snapshotGet >= 1, 'the change itself was fetched somehow');
const items2 = await phone.mergedItems();
assert.ok(items2.some((i) => i.content === '文本三'), 'new text arrived');

console.log('sync economy ok');
