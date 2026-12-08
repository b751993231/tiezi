// End-to-end logic test, no device involved:
//  - two sync engines ("phone" and "desktop-peer") over one in-memory
//    WebDAV stub, with the desktop's E2E sealing on: blobs externalized,
//    tombstones and tag edits propagate, head.json stays plaintext while
//    everything else on the server is a TZE1 box;
//  - two relay clients against the real relay binary (relay/dist) with a
//    wrong-token client rejected.
// Run: node --experimental-transform-types --import ./tests/register.mjs tests/integration.test.mts
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { E2eKeyring } from '../src/core/e2e.ts';
import { platformRandomNode } from './nodeRandom.ts';
import { SyncEngine, spaceKeyFor } from '../src/sync/engine.ts';
import { normalizeItem } from '../src/sync/types.ts';
import { WebDavClient } from '../src/sync/webdav.ts';
import { RelayClient, type RelaySocket } from '../src/relay/client.ts';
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

function makeEngine(
  stub: ReturnType<typeof createWebDavStub>,
  deviceId: string,
  fetchImpl: typeof stub.fetchImpl = stub.fetchImpl,
) {
  const client = new WebDavClient({
    url: 'http://dav.test',
    username: 'u',
    password: 'p',
    basePath: 'tiez-sync',
    keys: keyring,
    fetchImpl: fetchImpl as never,
  });
  return new SyncEngine({
    client,
    kv: new MemoryKV(),
    deviceId,
    spaceKey: spaceKeyFor('http://dav.test', 'u', 'tiez-sync'),
    random: platformRandomNode,
  });
}

const stub = createWebDavStub();
// Text-first proof: the phone's image-blob uploads are parked behind a
// gate, so its first sync can only publish the text items; the image may
// only appear after the gate opens and the background publish settles.
let releaseImageBlobs: () => void = () => {};
const imageBlobGate = new Promise<void>((resolve) => {
  releaseImageBlobs = resolve;
});
const gatedFetch = async (url: string, init?: { method?: string }) => {
  if (
    (init?.method ?? 'GET').toUpperCase() === 'PUT' &&
    url.includes('/blobs/') &&
    url.includes('/image_')
  ) {
    await imageBlobGate;
  }
  return stub.fetchImpl(url, init as never);
};
const phone = makeEngine(stub, 'mobile-test', gatedFetch as typeof stub.fetchImpl);
const desktop = makeEngine(stub, 'desktop-test');

// --- phone creates items: plain text, a long text (content blob), an image
// (image blob) and rich text with a huge html part (html blob) --------------
const t0 = 1_700_000_000_000;
await phone.upsertLocalItem(
  normalizeItem({ content_type: 'text', content: '第一条文本', source_app: 'test', timestamp: t0 + 1 }),
);
await phone.upsertLocalItem(
  normalizeItem({ content_type: 'text', content: '长'.repeat(9000), source_app: 'test', timestamp: t0 + 2 }),
);
const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const imageDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
await phone.upsertLocalItem(
  normalizeItem({ content_type: 'image', content: imageDataUrl, source_app: 'test', timestamp: t0 + 3 }),
);
await phone.upsertLocalItem(
  normalizeItem({
    content_type: 'text',
    content: '带格式的文本',
    html_content: `<p>${'x'.repeat(30000)}</p>`,
    source_app: 'test',
    timestamp: t0 + 4,
  }),
);
await phone.sync();

// --- with the image gate closed, only the text batch is published -----------
let headBytes = stub.files.get('/tiez-sync/head.json');
assert.ok(headBytes, 'head.json exists');
let head = JSON.parse(new TextDecoder().decode(headBytes));
assert.equal(head.devices['mobile-test'].latest_op_seq, 1, 'only the light ops batch so far');
await desktop.sync();
const earlyPulled = await desktop.mergedItems();
assert.equal(earlyPulled.length, 3, 'texts land first');
assert.equal(
  earlyPulled.some((i) => i.content_type === 'image'),
  false,
  'image must wait for its background publish',
);

// --- open the gate: the image follows in the background ----------------------
releaseImageBlobs();
await phone.whenBackgroundSettled();
headBytes = stub.files.get('/tiez-sync/head.json');
assert.ok(headBytes, 'head.json exists');
head = JSON.parse(new TextDecoder().decode(headBytes));
assert.equal(head.devices['mobile-test'].latest_op_seq, 2, 'image published as the second batch');

// --- everything on the "server" except head.json must be sealed ------------
let sealedCount = 0;
for (const [filePath, bytes] of stub.files) {
  if (filePath.endsWith('head.json')) continue;
  assert.equal(
    new TextDecoder().decode(bytes.subarray(0, 4)),
    'TZE1',
    `${filePath} must be a sealed box`,
  );
  sealedCount += 1;
}
assert.ok(sealedCount >= 3, `expected snapshot+ops+blobs, got ${sealedCount}`);
const blobPaths = [...stub.files.keys()].filter((p) => p.includes('/blobs/'));
assert.ok(blobPaths.length >= 3, `expected >=3 blobs (content/image/html), got ${blobPaths.length}`);

// --- the desktop peer pulls and sees identical items ------------------------
await desktop.sync();
const pulled = await desktop.mergedItems();
assert.equal(pulled.length, 4);
const longText = pulled.find((i) => i.content_type === 'text' && i.content_blob_hash);
assert.ok(longText, 'long text present (externalized to a content blob)');
assert.equal((await desktop.hydrateItem(longText)).content, '长'.repeat(9000));
const image = pulled.find((i) => i.content_type === 'image');
assert.ok(image);
assert.equal((await desktop.hydrateItem(image)).content, imageDataUrl);
const rich = pulled.find((i) => i.html_blob_hash);
assert.ok(rich);
assert.equal((await desktop.hydrateItem(rich)).html_content, `<p>${'x'.repeat(30000)}</p>`);

// --- desktop edits tags + deletes one item; the phone picks both up ---------
const firstText = pulled.find((i) => i.content === '第一条文本')!;
await desktop.upsertLocalItem({
  ...firstText,
  tags: ['工作'],
  tags_updated_at: t0 + 5000,
  timestamp: t0 + 5000,
});
const imageItem = pulled.find((i) => i.content_type === 'image')!;
await desktop.upsertLocalItem({ ...imageItem, deleted_at: t0 + 6000, timestamp: t0 + 6000 });
await desktop.sync();

await phone.sync();
const phoneItems = await phone.mergedItems();
assert.equal(phoneItems.length, 4, 'tombstone stays in the merged set');
const visible = phoneItems.filter((i) => i.deleted_at === 0);
assert.equal(visible.length, 3);
assert.deepEqual(visible.find((i) => i.content === '第一条文本')!.tags, ['工作']);
console.log('webdav sync integration ok');

// --- relay: real binary, two clients, wrong token rejected -------------------
const here = path.dirname(fileURLToPath(import.meta.url));
const relayBin = path.resolve(here, '../../relay/dist/tiez-relay-linux-amd64');
assert.ok(existsSync(relayBin), `relay binary missing at ${relayBin}`);
const TOKEN = 'integration-token';
const PORT = 18765;
const relayProc: ChildProcess = spawn(relayBin, ['-addr', `127.0.0.1:${PORT}`], {
  env: { ...process.env, TIEZ_RELAY_TOKEN: TOKEN },
  stdio: 'ignore',
});
const waitFor = async (cond: () => boolean, timeoutMs: number) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
};
try {
  await new Promise((r) => setTimeout(r, 600));
  const createSocket = (url: string) => new WebSocket(url) as unknown as RelaySocket;
  const received: string[] = [];
  let notices = 0;
  const clientA = new RelayClient({
    url: `ws://127.0.0.1:${PORT}`,
    token: TOKEN,
    deviceId: 'phone-a',
    createSocket,
    onClipboard: (data) => received.push(data),
    onNotice: () => notices++,
  });
  const clientB = new RelayClient({
    url: `ws://127.0.0.1:${PORT}`,
    token: TOKEN,
    deviceId: 'desktop-b',
    createSocket,
    onClipboard: () => undefined,
    onNotice: () => undefined,
  });
  clientA.start();
  clientB.start();
  await waitFor(() => clientA.connected && clientB.connected, 5000);

  const sealed = keyring.sealText(
    '{"msg":"via relay","sender":"mobile","timestamp":1700000000000,"id":"0123456789abcdef"}',
    platformRandomNode,
  );
  assert.equal(clientB.send('clipboard', sealed), true);
  await waitFor(() => received.length === 1, 3000);
  assert.deepEqual(received, [sealed], 'clipboard frame delivered verbatim to the peer');

  assert.equal(clientB.send('notice', '{"v":1,"kind":"webdav_changed"}'), true);
  await waitFor(() => notices === 1, 3000);

  // Wrong token: the server answers 401 and the socket never opens.
  const bad = new RelayClient({
    url: `ws://127.0.0.1:${PORT}`,
    token: 'wrong-token',
    deviceId: 'intruder',
    createSocket,
    onClipboard: () => undefined,
    onNotice: () => undefined,
  });
  bad.start();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(bad.connected, false);
  bad.stop();

  clientA.stop();
  clientB.stop();
  console.log('relay integration ok');
} finally {
  relayProc.kill('SIGKILL');
}

console.log('integration ok');
