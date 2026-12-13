// The WebDAV sync engine: pushes this device's items as ops batches +
// a snapshot, pulls peers' ops and snapshots, and merges everything by
// sync key — the same protocol the desktop's cloud_sync.rs speaks.
//
// Storage and transport are injected (KVStore + WebDavClient), so the
// engine runs unchanged under Node against a stub WebDAV server in tests.
import { imageBytesToDataUrl, utf8Decode, utf8Encode } from '../core/bytes';
import { itemDigest, syncContentHash } from '../core/hash';
import {
  normalizeItem,
  type CloudItem,
  type DeviceSnapshot,
  type OpsBatch,
  type SyncHead,
  emptyDeviceHead,
} from './types';
import { WebDavClient, opsFilename, parseOpRefs, parseSnapshotIds } from './webdav';

export interface KVStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export type EngineDeps = {
  client: WebDavClient;
  deviceId: string;
  kv: KVStore;
  /** Storage scope: one WebDAV location's state must not leak into another's. */
  spaceKey: string;
  random: (length: number) => Uint8Array;
  now?: () => number;
};

const MAX_LOCAL_ITEMS = 200;
const MAX_PULLED_ITEMS = 400;
const BLOB_THRESHOLD_CONTENT = 12 * 1024;
const BLOB_THRESHOLD_HTML = 24 * 1024;

const key = (space: string, name: string) => `sync.${space}.${name}`;

/** Storage scope for one WebDAV location (url + account + folder). */
export function spaceKeyFor(url: string, username: string, basePath: string): string {
  const raw = `${url.trim().toLowerCase().replace(/\/+$/, '')}::${username.trim().toLowerCase()}::${basePath}`;
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/** The identity an item keeps across devices: type + content hash. */
export function syncKeyOf(item: CloudItem): string | null {
  const hash = resolvedContentHash(item);
  return hash ? `${item.content_type}:${hash}` : null;
}

/**
 * Stamp the protocol content hash on an item that still carries inline
 * content but no hash. The desktop sets content_hash at creation; without
 * it, an item's sync key is computed from its content only while inline —
 * once the content moves into a blob, every unstamped item of that type
 * would collapse onto the same empty-content key.
 */
function stampContentHash(item: CloudItem): void {
  if (item.content_hash === 0 && item.content && !item.content_blob_hash) {
    item.content_hash = syncContentHash(item.content_type, item.content);
  }
}

export function resolvedContentHash(item: CloudItem): number {
  // With a blob, `content` may be empty or a placeholder: trust the stored hash.
  if (item.deleted_at === 0 && item.content && !item.content_blob_hash) {
    return syncContentHash(item.content_type, item.content);
  }
  return item.content_hash || syncContentHash(item.content_type, item.content);
}

type BlobRef = { kind: string; hash: string };

/** Blob payloads an item points at (content first, then html). */
function blobRefsOf(item: CloudItem): BlobRef[] {
  const refs: BlobRef[] = [];
  if (item.content_blob_hash) {
    refs.push({
      kind: item.content_type === 'image' ? 'image' : 'content',
      hash: item.content_blob_hash,
    });
  }
  if (item.html_blob_hash) refs.push({ kind: 'html', hash: item.html_blob_hash });
  return refs;
}

const VERIFIED_BLOBS_CAP = 1000;

function digestOf(item: CloudItem): string {
  return itemDigest({
    contentHash: resolvedContentHash(item),
    contentBlobHash: item.content_blob_hash ?? '',
    deletedAt: item.deleted_at,
    htmlContent: item.html_content ?? '',
    htmlBlobHash: item.html_blob_hash ?? '',
    isPinned: item.is_pinned,
    pinnedOrder: item.pinned_order,
    preview: item.preview,
    sourceApp: item.source_app,
    tags: item.tags,
    tagsUpdatedAt: item.tags_updated_at ?? 0,
    timestamp: item.timestamp,
    useCount: item.use_count,
  });
}

/** Newest copy of each sync key wins; ties go to the later item in the list. */
export function collapseBySyncKey(items: CloudItem[]): Map<string, CloudItem> {
  const map = new Map<string, CloudItem>();
  for (const raw of items) {
    const item = normalizeItem(raw);
    const syncKey = syncKeyOf(item);
    if (!syncKey) continue;
    const existing = map.get(syncKey);
    if (!existing || item.timestamp >= existing.timestamp) map.set(syncKey, item);
  }
  return map;
}

export const sortDesc = (items: CloudItem[]): CloudItem[] =>
  [...items].sort((a, b) => b.timestamp - a.timestamp || b.created_at! - a.created_at!);

export class SyncEngine {
  private readonly now: () => number;
  /** Fired after a push that actually uploaded something (controller sends the relay notice). */
  onUploaded: (() => void) | null = null;
  /** Fired when a background task (deferred blob verification or a deferred
   * image publish) finished after sync() already returned. */
  onBackgroundUpdate: (() => void) | null = null;
  private backgroundTasks = new Set<Promise<void>>();

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? Date.now;
  }

  private get client(): WebDavClient {
    return this.deps.client;
  }

  private get kv(): KVStore {
    return this.deps.kv;
  }

  // ---- local persistence -------------------------------------------------

  private async loadJson<T>(name: string, fallback: T): Promise<T> {
    const raw = await this.kv.get(key(this.deps.spaceKey, name));
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private async saveJson(name: string, value: unknown): Promise<void> {
    await this.kv.set(key(this.deps.spaceKey, name), JSON.stringify(value));
  }

  async loadLocalItems(): Promise<CloudItem[]> {
    const items = await this.loadJson<CloudItem[]>('local.items', []);
    return items.map((i) => normalizeItem(i)).slice(0, MAX_LOCAL_ITEMS);
  }

  async loadPulledItems(): Promise<CloudItem[]> {
    const items = await this.loadJson<CloudItem[]>('pulled.items', []);
    return items.map((i) => normalizeItem(i)).slice(0, MAX_PULLED_ITEMS);
  }

  /** The merged, newest-first view across this device and all peers (wire form; blobs not hydrated). */
  async mergedItems(): Promise<CloudItem[]> {
    const [local, pulled] = await Promise.all([this.loadLocalItems(), this.loadPulledItems()]);
    return sortDesc([...collapseBySyncKey([...pulled, ...local]).values()]);
  }

  /** Add or replace an item in this device's own store (it will be pushed on the next push()). */
  async upsertLocalItem(item: CloudItem): Promise<void> {
    const stamped = normalizeItem(item);
    stampContentHash(stamped);
    const local = await this.loadLocalItems();
    const merged = collapseBySyncKey([...local, stamped]);
    await this.saveJson('local.items', sortDesc([...merged.values()]).slice(0, MAX_LOCAL_ITEMS));
  }

  async upsertLocalItems(items: CloudItem[]): Promise<void> {
    if (!items.length) return;
    const stamped = items.map((i) => {
      const normalized = normalizeItem(i);
      stampContentHash(normalized);
      return normalized;
    });
    const local = await this.loadLocalItems();
    const merged = collapseBySyncKey([...local, ...stamped]);
    await this.saveJson('local.items', sortDesc([...merged.values()]).slice(0, MAX_LOCAL_ITEMS));
  }

  // ---- blob handling -------------------------------------------------------

  /** Move an item's oversized payloads into blobs, in place (desktop thresholds). */
  private async externalizeItem(item: CloudItem): Promise<void> {
    stampContentHash(item);
    if (item.deleted_at > 0) return;
    if (item.content_type === 'image') {
      if (item.content && !item.content_blob_hash) {
        const payload = utf8Encode(item.content);
        item.content_blob_hash = await this.client.putBlob('image', payload, this.deps.random);
        item.content = '';
      }
      return;
    }
    if (!item.content_blob_hash && utf8Encode(item.content).length > BLOB_THRESHOLD_CONTENT) {
      item.content_blob_hash = await this.client.putBlob('content', utf8Encode(item.content), this.deps.random);
      item.content = '';
    }
    if (item.html_content && !item.html_blob_hash && utf8Encode(item.html_content).length > BLOB_THRESHOLD_HTML) {
      item.html_blob_hash = await this.client.putBlob('html', utf8Encode(item.html_content), this.deps.random);
      item.html_content = null;
    }
  }

  /** Fill an item's blob payloads back in. Throws when a blob cannot be read. */
  async hydrateItem(item: CloudItem): Promise<CloudItem> {
    const out = { ...item };
    if (out.content_blob_hash) {
      const kind = out.content_type === 'image' ? 'image' : 'content';
      const bytes = await this.client.getBlob(kind, out.content_blob_hash);
      if (out.content_type === 'image') out.content = imageBytesToDataUrl(bytes);
      else if (out.content_type !== 'file') out.content = utf8Decode(bytes);
    }
    if (out.html_blob_hash) {
      const bytes = await this.client.getBlob('html', out.html_blob_hash);
      out.html_content = utf8Decode(bytes);
    }
    return out;
  }

  /** Raw bytes of an item's content blob (file downloads). */
  async downloadContentBlob(item: CloudItem): Promise<Uint8Array | null> {
    if (!item.content_blob_hash) return null;
    return this.client.getBlob('content', item.content_blob_hash);
  }

  // ---- background work -----------------------------------------------------

  private trackBackground(task: Promise<void>): void {
    const wrapped = task
      .catch(() => {})
      .then(() => {
        this.backgroundTasks.delete(wrapped);
        this.onBackgroundUpdate?.();
      });
    this.backgroundTasks.add(wrapped);
  }

  /** Resolves once every background task queued so far has finished. */
  async whenBackgroundSettled(): Promise<void> {
    while (this.backgroundTasks.size > 0) {
      await Promise.allSettled([...this.backgroundTasks]);
    }
  }

  // ---- blob verification ---------------------------------------------------

  /**
   * Blob hashes this device has already read successfully. Blobs are
   * content-addressed and immutable, so a hash verified once never needs
   * downloading again just to prove it exists.
   */
  private async loadVerifiedBlobs(): Promise<Set<string>> {
    return new Set(await this.loadJson<string[]>('pull.verifiedBlobs', []));
  }

  private async saveVerifiedBlobs(set: Set<string>): Promise<void> {
    await this.saveJson('pull.verifiedBlobs', [...set].slice(-VERIFIED_BLOBS_CAP));
  }

  /** Download each of the item's not-yet-verified blobs once; false when one is unreadable. */
  private async verifyItemBlobs(item: CloudItem, verified: Set<string>): Promise<boolean> {
    let changed = false;
    for (const ref of blobRefsOf(item)) {
      if (verified.has(ref.hash)) continue;
      try {
        await this.client.getBlob(ref.kind, ref.hash);
        verified.add(ref.hash);
        changed = true;
      } catch {
        return false;
      }
    }
    if (changed) await this.saveVerifiedBlobs(verified);
    return true;
  }

  /**
   * Background half of a pull: verify the blobs of freshly pulled items
   * (once ever, thanks to the verified set) and drop pulled items whose
   * blob is genuinely gone. The foreground pull never waits for this, so
   * pulled items are stored in wire form and text is usable immediately;
   * blob payloads are still fetched on demand by hydrateItem.
   */
  private async verifyPulledBlobs(items: CloudItem[]): Promise<void> {
    const verified = await this.loadVerifiedBlobs();
    const brokenKeys = new Set<string>();
    for (const item of items) {
      if (blobRefsOf(item).length === 0) continue;
      if (!(await this.verifyItemBlobs(item, verified))) {
        const syncKey = syncKeyOf(item);
        if (syncKey) brokenKeys.add(syncKey);
      }
    }
    if (brokenKeys.size === 0) return;
    const pulled = await this.loadPulledItems();
    const kept = pulled.filter((item) => {
      const syncKey = syncKeyOf(item);
      return !syncKey || !brokenKeys.has(syncKey);
    });
    if (kept.length !== pulled.length) await this.saveJson('pulled.items', kept);
  }

  // ---- head ----------------------------------------------------------------

  private normalizeHead(raw: SyncHead | null): SyncHead | null {
    if (!raw) return null;
    const devices: SyncHead['devices'] = {};
    for (const [id, head] of Object.entries(raw.devices ?? {})) {
      devices[id] = { ...emptyDeviceHead(), ...head };
    }
    return { updated_at: raw.updated_at ?? 0, devices };
  }

  private async fetchHead(): Promise<SyncHead | null> {
    return this.normalizeHead(await this.client.getJson<SyncHead>(this.client.paths.head));
  }

  private mergeHeads(base: SyncHead, incoming: SyncHead): void {
    for (const [id, inc] of Object.entries(incoming.devices)) {
      const cur = (base.devices[id] ??= emptyDeviceHead());
      cur.latest_op_seq = Math.max(cur.latest_op_seq, inc.latest_op_seq);
      cur.snapshot_updated_at = Math.max(cur.snapshot_updated_at, inc.snapshot_updated_at);
      cur.snapshot_op_seq = Math.max(cur.snapshot_op_seq, inc.snapshot_op_seq);
      cur.settings_updated_at = Math.max(cur.settings_updated_at, inc.settings_updated_at);
    }
    base.updated_at = Math.max(base.updated_at, incoming.updated_at);
  }

  private headCovers(actual: SyncHead, expected: SyncHead): boolean {
    return Object.entries(expected.devices).every(([id, exp]) => {
      const act = actual.devices[id];
      return (
        act != null &&
        act.latest_op_seq >= exp.latest_op_seq &&
        act.snapshot_updated_at >= exp.snapshot_updated_at &&
        act.snapshot_op_seq >= exp.snapshot_op_seq &&
        act.settings_updated_at >= exp.settings_updated_at
      );
    });
  }

  /** Upload the head, merging with whatever is current and verifying the write landed. */
  private async uploadHead(head: SyncHead): Promise<void> {
    const candidate: SyncHead = {
      updated_at: head.updated_at,
      devices: Object.fromEntries(Object.entries(head.devices).map(([id, d]) => [id, { ...d }])),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await this.fetchHead().catch(() => null);
      if (latest) this.mergeHeads(candidate, latest);
      candidate.updated_at = Math.max(candidate.updated_at, this.now());
      await this.client.putJson(this.client.paths.head, candidate, undefined, this.deps.random);
      const verified = await this.fetchHead().catch(() => null);
      if (verified && this.headCovers(verified, candidate)) {
        head.updated_at = verified.updated_at;
        head.devices = verified.devices;
        return;
      }
      if (verified) this.mergeHeads(candidate, verified);
    }
    throw new Error('WebDAV 同步索引发生并发覆盖，重试后仍未能确认写入');
  }

  /** Rebuild the head from the folders when head.json is missing (desktop does the same). */
  private async rebuildHead(): Promise<SyncHead> {
    const head: SyncHead = { updated_at: this.now(), devices: {} };
    const [refs, snapshotIds] = await Promise.all([
      this.client.listCollection(this.client.paths.ops).then(parseOpRefs).catch(() => [] as ReturnType<typeof parseOpRefs>),
      this.client.listCollection(this.client.paths.devices).then(parseSnapshotIds).catch(() => [] as string[]),
    ]);
    for (const ref of refs) {
      const device = (head.devices[ref.device_id] ??= emptyDeviceHead());
      device.latest_op_seq = Math.max(device.latest_op_seq, ref.seq);
    }
    for (const deviceId of snapshotIds) {
      const snapshot = await this.client
        .getJson<DeviceSnapshot>(`${this.client.paths.devices}/${deviceId}.json`, 'snapshot')
        .catch(() => null);
      if (!snapshot) continue;
      const device = (head.devices[deviceId] ??= emptyDeviceHead());
      device.latest_op_seq = Math.max(device.latest_op_seq, snapshot.latest_op_seq ?? 0);
      device.snapshot_updated_at = Math.max(device.snapshot_updated_at, snapshot.updated_at ?? 0);
      device.snapshot_op_seq = Math.max(device.snapshot_op_seq, snapshot.latest_op_seq ?? 0);
    }
    return head;
  }

  private async resolveHead(): Promise<SyncHead> {
    return (await this.fetchHead().catch(() => null)) ?? (await this.rebuildHead());
  }

  // ---- push ------------------------------------------------------------------

  /**
   * Push this device's changes, text first: light deltas are externalized
   * and uploaded as one ops batch right away, while images whose payload
   * is still inline are published afterwards by a background task
   * (publishHeavyItems), so a photo never delays text. The full snapshot
   * is only re-uploaded when something was actually published (or none
   * exists yet), and a round with no changes writes nothing at all.
   * Returns what the foreground phase uploaded.
   */
  async push(): Promise<{ uploadedOps: number; seq: number }> {
    const { client, deviceId } = this.deps;
    await client.ensureDirectories();
    const head = await this.resolveHead();

    const localItems = await this.loadLocalItems();
    const collapsed = collapseBySyncKey(localItems);

    // Partition: an image whose payload is still inline is heavy — its
    // blob upload is deferred to the background. Everything else is
    // light; light items are externalized now (their blobs are small,
    // and the item is unusable without them).
    const lightWire: CloudItem[] = [];
    const heavyRaw: CloudItem[] = [];
    for (const item of collapsed.values()) {
      const copy = { ...item };
      if (
        copy.content_type === 'image' &&
        copy.deleted_at === 0 &&
        copy.content &&
        !copy.content_blob_hash
      ) {
        heavyRaw.push(copy);
      } else {
        await this.externalizeItem(copy);
        lightWire.push(copy);
      }
    }

    const previousIndex = await this.loadJson<Record<string, string>>('local.index', {});
    const nextIndex: Record<string, string> = { ...previousIndex };
    const lightDeltas: CloudItem[] = [];
    for (const item of lightWire) {
      const syncKey = syncKeyOf(item);
      if (!syncKey) continue;
      const digest = digestOf(item);
      nextIndex[syncKey] = digest;
      if (previousIndex[syncKey] !== digest) lightDeltas.push(item);
    }
    lightDeltas.sort((a, b) => a.timestamp - b.timestamp);

    // The remote head is authoritative: never reuse a sequence number.
    let seq = Math.max(
      await this.loadJson<number>('local.seq', 0),
      head.devices[deviceId]?.latest_op_seq ?? 0,
    );
    if (lightDeltas.length > 0) {
      seq += 1;
      const batch: OpsBatch = { device_id: deviceId, seq, updated_at: this.now(), entries: lightDeltas };
      await client.putJson(`${client.paths.ops}/${opsFilename(deviceId, seq)}`, batch, 'ops', this.deps.random);
      await this.saveJson('local.seq', seq);
    }

    const hadSnapshot = (head.devices[deviceId]?.snapshot_updated_at ?? 0) > 0;
    let snapshotUploaded = false;
    if (lightDeltas.length > 0 || !hadSnapshot) {
      const snapshot: DeviceSnapshot = {
        device_id: deviceId,
        updated_at: this.now(),
        latest_op_seq: seq,
        entries: sortDesc(lightWire),
      };
      await client.putJson(`${client.paths.devices}/${deviceId}.json`, snapshot, 'snapshot', this.deps.random);
      snapshotUploaded = true;
    }
    // The local store keeps heavy items in their inline form until the
    // background publish swaps in the externalized form.
    await this.saveJson('local.items', sortDesc([...lightWire, ...heavyRaw]).slice(0, MAX_LOCAL_ITEMS));
    await this.saveJson('local.index', nextIndex);

    if (lightDeltas.length > 0 || snapshotUploaded) {
      const entry = (head.devices[deviceId] ??= emptyDeviceHead());
      entry.latest_op_seq = Math.max(entry.latest_op_seq, seq);
      if (snapshotUploaded) {
        entry.snapshot_updated_at = this.now();
        entry.snapshot_op_seq = Math.max(entry.snapshot_op_seq, seq);
      }
      head.updated_at = this.now();
      await this.uploadHead(head);
      if (lightDeltas.length > 0) {
        await this.deleteOlderOwnOps(seq).catch(() => {});
        this.onUploaded?.();
      }
    }

    if (heavyRaw.length > 0) {
      this.trackBackground(this.publishHeavyItems(heavyRaw));
    }
    return { uploadedOps: lightDeltas.length, seq };
  }

  /**
   * Background second half of a push: upload the deferred image blobs,
   * then publish those items as their own ops batch plus a fresh snapshot
   * of the whole store. Failures are swallowed by the background tracker:
   * unpublished items keep their old index digest, so the next push
   * retries them.
   */
  private async publishHeavyItems(rawItems: CloudItem[]): Promise<void> {
    const { client, deviceId } = this.deps;
    const wire: CloudItem[] = [];
    for (const raw of rawItems) {
      const copy = { ...raw };
      await this.externalizeItem(copy);
      wire.push(copy);
    }
    const wireByInlineKey = new Map<string, CloudItem>();
    rawItems.forEach((raw, i) => {
      const keyBefore = syncKeyOf(raw);
      if (keyBefore) wireByInlineKey.set(keyBefore, wire[i]);
    });

    const head = await this.resolveHead();
    const previousIndex = await this.loadJson<Record<string, string>>('local.index', {});
    const nextIndex: Record<string, string> = { ...previousIndex };
    const deltas: CloudItem[] = [];
    for (const item of wire) {
      const syncKey = syncKeyOf(item);
      if (!syncKey) continue;
      const digest = digestOf(item);
      nextIndex[syncKey] = digest;
      if (previousIndex[syncKey] !== digest) deltas.push(item);
    }
    deltas.sort((a, b) => a.timestamp - b.timestamp);

    let seq = Math.max(
      await this.loadJson<number>('local.seq', 0),
      head.devices[deviceId]?.latest_op_seq ?? 0,
    );
    if (deltas.length > 0) {
      seq += 1;
      const batch: OpsBatch = { device_id: deviceId, seq, updated_at: this.now(), entries: deltas };
      await client.putJson(`${client.paths.ops}/${opsFilename(deviceId, seq)}`, batch, 'ops', this.deps.random);
      await this.saveJson('local.seq', seq);
    }

    // Swap the externalized forms into the local store, then snapshot the
    // whole store (the first snapshot that includes these items).
    const localNow = await this.loadLocalItems();
    const swapped = localNow.map((item) => {
      const syncKey = syncKeyOf(item);
      return (syncKey && wireByInlineKey.get(syncKey)) || item;
    });
    for (const item of wire) {
      const syncKey = syncKeyOf(item);
      if (syncKey && !swapped.some((i) => syncKeyOf(i) === syncKey)) swapped.push(item);
    }
    const snapshotEntries: CloudItem[] = [];
    for (const item of collapseBySyncKey(swapped).values()) {
      const copy = { ...item };
      await this.externalizeItem(copy);
      snapshotEntries.push(copy);
    }
    const snapshot: DeviceSnapshot = {
      device_id: deviceId,
      updated_at: this.now(),
      latest_op_seq: seq,
      entries: sortDesc(snapshotEntries),
    };
    await client.putJson(`${client.paths.devices}/${deviceId}.json`, snapshot, 'snapshot', this.deps.random);
    await this.saveJson('local.items', sortDesc(snapshotEntries).slice(0, MAX_LOCAL_ITEMS));
    // Everything in the snapshot is published now: index it all.
    for (const item of snapshotEntries) {
      const syncKey = syncKeyOf(item);
      if (syncKey) nextIndex[syncKey] = digestOf(item);
    }
    await this.saveJson('local.index', nextIndex);

    const entry = (head.devices[deviceId] ??= emptyDeviceHead());
    entry.latest_op_seq = Math.max(entry.latest_op_seq, seq);
    entry.snapshot_updated_at = this.now();
    entry.snapshot_op_seq = Math.max(entry.snapshot_op_seq, seq);
    head.updated_at = this.now();
    await this.uploadHead(head);

    if (deltas.length > 0) {
      await this.deleteOlderOwnOps(seq).catch(() => {});
      this.onUploaded?.();
    }
  }

  /** Own ops older than the latest are spent: the snapshot covers them. */
  private async deleteOlderOwnOps(keepSeq: number): Promise<void> {
    const refs = parseOpRefs(await this.client.listCollection(this.client.paths.ops));
    for (const ref of refs) {
      if (ref.device_id !== this.deps.deviceId || ref.seq >= keepSeq) continue;
      await this.client.delete(`${this.client.paths.ops}/${opsFilename(ref.device_id, ref.seq)}`);
    }
  }

  // ---- pull ------------------------------------------------------------------

  /**
   * Pull peers' changes: ops after each device's snapshot baseline first,
   * then snapshots. Returns the merged pulled store.
   */
  async pull(): Promise<{ items: CloudItem[]; headStale: boolean }> {
    const { client, deviceId } = this.deps;
    await client.ensureDirectories();
    let head = await this.resolveHead();
    const cursors = await this.loadJson<Record<string, number>>('pull.cursors', {});
    let pulled = await this.loadPulledItems();
    let headStale = false;
    const pendingVerify: CloudItem[] = [];

    for (const [peerId, peerHead] of Object.entries(head.devices)) {
      if (peerId === deviceId || peerHead.latest_op_seq <= 0) continue;
      let lastSeq = cursors[peerId] ?? 0;
      // The snapshot holds everything up to snapshot_op_seq (and the writer
      // deletes those ops): start after it.
      if (lastSeq < peerHead.snapshot_op_seq) {
        lastSeq = peerHead.snapshot_op_seq;
        cursors[peerId] = lastSeq;
      }
      for (let seq = lastSeq + 1; seq <= peerHead.latest_op_seq; seq++) {
        let batch: OpsBatch | null;
        try {
          batch = await client.getJson<OpsBatch>(
            `${client.paths.ops}/${opsFilename(peerId, seq)}`,
            'ops',
          );
        } catch {
          break; // Offline / server error: retry next pull.
        }
        if (!batch) {
          // Gone: ops are temporary. Skipping keeps later ops reachable.
          lastSeq = Math.max(lastSeq, seq);
          cursors[peerId] = lastSeq;
          continue;
        }
        if (batch.device_id !== peerId) {
          headStale = true;
          break;
        }
        const entries = batch.entries.map((e) => normalizeItem(e));
        for (const entry of entries) if (blobRefsOf(entry).length > 0) pendingVerify.push(entry);
        pulled = sortDesc([...collapseBySyncKey([...pulled, ...entries]).values()]).slice(0, MAX_PULLED_ITEMS);
        lastSeq = Math.max(lastSeq, batch.seq, seq);
        cursors[peerId] = lastSeq;
      }
    }

    if (headStale) {
      head = await this.rebuildHead();
      head.updated_at = this.now();
      await this.uploadHead(head).catch(() => {});
    }

    // Snapshots, newest device first. A peer whose snapshot has not moved
    // since we last applied it is skipped outright (one cursor per peer),
    // so a no-change pull downloads no snapshot at all.
    const snapshotCursors = await this.loadJson<Record<string, number>>('pull.snapshotCursors', {});
    const snapshotPeers = Object.entries(head.devices)
      .filter(([id, h]) => id !== deviceId && h.snapshot_updated_at > 0)
      .sort((a, b) => b[1].snapshot_updated_at - a[1].snapshot_updated_at);
    for (const [peerId, peerHead] of snapshotPeers) {
      if ((snapshotCursors[peerId] ?? 0) >= peerHead.snapshot_updated_at) continue;
      const snapshot = await client
        .getJson<DeviceSnapshot>(`${client.paths.devices}/${peerId}.json`, 'snapshot')
        .catch(() => null);
      if (!snapshot || !Array.isArray(snapshot.entries)) continue;
      const entries = snapshot.entries.map((e) => normalizeItem(e));
      for (const entry of entries) if (blobRefsOf(entry).length > 0) pendingVerify.push(entry);
      pulled = sortDesc([...collapseBySyncKey([...pulled, ...entries]).values()]).slice(0, MAX_PULLED_ITEMS);
      snapshotCursors[peerId] = peerHead.snapshot_updated_at;
    }

    await this.saveJson('pull.cursors', cursors);
    await this.saveJson('pull.snapshotCursors', snapshotCursors);
    await this.saveJson('pulled.items', pulled);
    if (pendingVerify.length > 0) this.trackBackground(this.verifyPulledBlobs(pendingVerify));
    return { items: pulled, headStale };
  }

  /** One full round: pull peers in, then push our own changes out. */
  async sync(): Promise<{ pulled: CloudItem[]; uploadedOps: number }> {
    const { items } = await this.pull();
    const { uploadedOps } = await this.push();
    return { pulled: items, uploadedOps };
  }
}
