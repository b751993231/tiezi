// Minimal WebDAV client for the sync layout. Transport (fetch) and the
// E2E keyring are injected, so the whole client runs under Node in tests.
//
// Layout under <basePath>/ (default "tiezi-sync"):
//   head.json                    plaintext, the only unsealed file
//   devices/<device>.json        sealed 'snapshot'
//   settings/<device>.json       sealed 'settings' (not used by this app)
//   ops/<device>__<seq>.json     sealed 'ops', seq zero-padded to 20
//   blobs/<2-char>/<kind>_<hash>.blob   sealed 'blob'
import { sha256 } from '@noble/hashes/sha256';

import { b64Encode, hexEncode, utf8Decode, utf8Encode } from '../core/bytes';
import { E2eKeyring, type E2eKind } from '../core/e2e';
import type { OpRef, SyncPaths } from './types';

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export type WebDavConfig = {
  url: string;
  username: string;
  password: string;
  basePath: string;
  keys: E2eKeyring | null;
  fetchImpl: FetchLike;
};

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:getlastmodified />
  </d:prop>
</d:propfind>`;

export const DEFAULT_BASE_PATH = 'tiezi-sync';

/** Empty means the default folder, as on the desktop. */
export function normalizeBasePath(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '') || DEFAULT_BASE_PATH;
}

export function buildPaths(basePath: string): SyncPaths {
  const base = normalizeBasePath(basePath);
  return {
    devices: `${base}/devices`,
    settings: `${base}/settings`,
    ops: `${base}/ops`,
    head: `${base}/head.json`,
    blobs: `${base}/blobs`,
  };
}

export function opsFilename(deviceId: string, seq: number): string {
  return `${deviceId}__${String(Math.max(seq, 0)).padStart(20, '0')}.json`;
}

export function blobPath(blobsRoot: string, kind: string, hash: string): string {
  const prefix = hash.length >= 2 ? hash.slice(0, 2) : 'xx';
  return `${blobsRoot}/${prefix}/${kind}_${hash}.blob`;
}

/** Device ids from a PROPFIND listing of the devices/ or settings/ folder. */
export function parseSnapshotIds(xml: string): string[] {
  const ids = new Set<string>();
  for (const match of xml.matchAll(/<[^>]*href[^>]*>(.*?)<\/[^>]*href>/gi)) {
    const href = safeDecode(match[1] ?? '').trim().replace(/\/+$/g, '');
    const fileName = href.split('/').pop() ?? '';
    if (!fileName.endsWith('.json')) continue;
    const id = fileName.slice(0, -'.json'.length);
    if (id && id !== 'head') ids.add(id);
  }
  return [...ids];
}

/** Op batch references from a PROPFIND listing of the ops/ folder. */
export function parseOpRefs(xml: string): OpRef[] {
  const refs = new Map<string, OpRef>();
  for (const match of xml.matchAll(/<[^>]*href[^>]*>(.*?)<\/[^>]*href>/gi)) {
    const href = safeDecode(match[1] ?? '').trim().replace(/\/+$/g, '');
    const fileName = href.split('/').pop() ?? '';
    const parsed = fileName.match(/^(.+)__(\d+)\.json$/);
    if (!parsed) continue;
    const seq = Number(parsed[2]);
    if (!parsed[1] || Number.isNaN(seq)) continue;
    refs.set(`${parsed[1]}:${seq}`, { device_id: parsed[1], seq });
  }
  return [...refs.values()].sort(
    (a, b) => a.device_id.localeCompare(b.device_id) || a.seq - b.seq,
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export class WebDavError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class WebDavClient {
  paths: SyncPaths;
  /** Set when a file had to be skipped over an E2E mismatch during this client's life. */
  e2eMismatchSeen = false;
  private resolvedBase: string | null = null;

  constructor(private readonly cfg: WebDavConfig) {
    this.paths = buildPaths(cfg.basePath);
  }

  private get fetchImpl(): FetchLike {
    return this.cfg.fetchImpl;
  }

  private urlFor(relativePath: string, collection = false): string {
    const base = this.cfg.url.trim().replace(/\/+$/g, '');
    const encoded = relativePath
      .split('/')
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join('/');
    if (!encoded) return collection ? `${base}/` : base;
    return collection ? `${base}/${encoded}/` : `${base}/${encoded}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.cfg.username.trim()) {
      // UTF-8 before base64, as the desktop sends them.
      const raw = utf8Encode(`${this.cfg.username.trim()}:${this.cfg.password.trim()}`);
      headers.Authorization = `Basic ${b64Encode(raw)}`;
    }
    return headers;
  }

  /** Open a downloaded body; null when this device cannot use the file. */
  private openBody(kind: E2eKind, bytes: Uint8Array): Uint8Array | null {
    const sealed = E2eKeyring.isSealed(bytes);
    if (!this.cfg.keys && !sealed) return bytes;
    const opened = this.cfg.keys && sealed ? this.cfg.keys.open(kind, bytes) : null;
    if (!opened) this.e2eMismatchSeen = true;
    return opened;
  }

  private sealBody(kind: E2eKind | undefined, body: Uint8Array, random: (n: number) => Uint8Array): Uint8Array {
    return kind && this.cfg.keys ? this.cfg.keys.seal(kind, body, random) : body;
  }

  async mkcol(relativePath: string): Promise<void> {
    const res = await this.fetchImpl(this.urlFor(relativePath, true), {
      method: 'MKCOL',
      headers: this.headers(),
    });
    // 405: already a collection; 409: parent race on some servers; both fine.
    if (res.ok || res.status === 301 || res.status === 405 || res.status === 409) return;
    throw new WebDavError(`WebDAV 目录创建失败：${res.status}`, res.status);
  }

  /** True when the collection already exists on the server. */
  async collectionExists(relativePath: string): Promise<boolean> {
    const res = await this.fetchImpl(this.urlFor(relativePath, true), {
      method: 'PROPFIND',
      headers: this.headers({ Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }),
      body: PROPFIND_BODY,
    });
    return res.ok || res.status === 207;
  }

  /** Create only when missing: some servers reject MKCOL on existing dirs. */
  async ensureCollection(relativePath: string): Promise<void> {
    if (await this.collectionExists(relativePath)) return;
    await this.mkcol(relativePath);
  }

  /** Names of the collections directly under the server root. */
  private async listRootNames(): Promise<string[]> {
    const xml = await this.listCollection('');
    const names = new Set<string>();
    for (const match of xml.matchAll(/<[^>]*?href[^>]*>([^<]+)<\/[^>]*?>/gi)) {
      const href = safeDecode(match[1].trim()).replace(/^https?:\/\/[^/]+/i, '');
      const first = href.split('/').filter(Boolean)[0];
      if (first) names.add(safeDecode(first));
    }
    return [...names];
  }

  /** True when a tiny probe file can be written into the folder (and removed). */
  private async probeWritable(dir: string): Promise<boolean> {
    const probe = `${dir}/.tiezi-probe`;
    const res = await this.fetchImpl(this.urlFor(probe), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'application/octet-stream' }),
      body: new Uint8Array([0]),
    }).catch(() => null);
    if (!res || !res.ok) return false;
    await this.fetchImpl(this.urlFor(probe), {
      method: 'DELETE',
      headers: this.headers(),
    }).catch(() => undefined);
    return true;
  }

  /**
   * Resolve the folder the user named to the one the server actually shows.
   * Some servers (fnOS) expose a personal folder only as "name @volN" at the
   * root; when the plain name is absent, pick the first such share that is
   * writable so the user can keep typing the plain name.
   */
  private async resolveBasePath(): Promise<string> {
    if (this.resolvedBase) return this.resolvedBase;
    const wanted = normalizeBasePath(this.cfg.basePath);
    let resolved = wanted;
    if (!(await this.collectionExists(wanted))) {
      const names = await this.listRootNames().catch(() => [] as string[]);
      const candidates = names.filter((n) => n.startsWith(`${wanted} @`)).sort();
      for (const candidate of candidates) {
        if (await this.probeWritable(candidate)) {
          resolved = candidate;
          break;
        }
      }
    }
    this.resolvedBase = resolved;
    this.paths = buildPaths(resolved);
    return resolved;
  }

  /** Create the base folder chain and the four subfolders, only where missing. */
  async ensureDirectories(): Promise<void> {
    const base = await this.resolveBasePath();
    let current = '';
    for (const segment of base.split('/').filter(Boolean)) {
      current = current ? `${current}/${segment}` : segment;
      await this.ensureCollection(current);
    }
    await this.ensureCollection(this.paths.devices);
    await this.ensureCollection(this.paths.settings);
    await this.ensureCollection(this.paths.ops);
    await this.ensureCollection(this.paths.blobs);
  }

  async listCollection(relativePath: string): Promise<string> {
    const res = await this.fetchImpl(this.urlFor(relativePath, true), {
      method: 'PROPFIND',
      headers: this.headers({ Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }),
      body: PROPFIND_BODY,
    });
    if (!res.ok && res.status !== 207) {
      throw new WebDavError(`WebDAV 列表读取失败：${res.status}`, res.status);
    }
    return res.text();
  }

  /** GET a JSON sync file; null when missing or unreadable under our key. */
  async getJson<T>(relativePath: string, kind?: E2eKind): Promise<T | null> {
    const res = await this.fetchImpl(this.urlFor(relativePath), { headers: this.headers() });
    if (res.status === 404 || res.status === 409) return null;
    if (!res.ok) throw new WebDavError(`WebDAV 读取失败：${res.status}`, res.status);
    const raw = new Uint8Array(await res.arrayBuffer());
    const opened = kind ? this.openBody(kind, raw) : raw;
    if (!opened) return null;
    try {
      return JSON.parse(utf8Decode(opened)) as T;
    } catch {
      throw new WebDavError('WebDAV 返回了无法解析的同步文件');
    }
  }

  async putJson(
    relativePath: string,
    payload: unknown,
    kind: E2eKind | undefined,
    random: (n: number) => Uint8Array,
  ): Promise<void> {
    const body = this.sealBody(kind, utf8Encode(JSON.stringify(payload)), random);
    const res = await this.fetchImpl(this.urlFor(relativePath), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body,
    });
    if (!res.ok) throw new WebDavError(`WebDAV 写入失败：${res.status}`, res.status);
  }

  /** GET a plaintext text file (key-backup.json is self-encrypted, never sealed). */
  async getText(relativePath: string): Promise<string | null> {
    const res = await this.fetchImpl(this.urlFor(relativePath), { headers: this.headers() });
    if (res.status === 404 || res.status === 409) return null;
    if (!res.ok) throw new WebDavError(`WebDAV 读取失败：${res.status}`, res.status);
    return res.text();
  }

  async putText(relativePath: string, text: string): Promise<void> {
    const res = await this.fetchImpl(this.urlFor(relativePath), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: utf8Encode(text),
    });
    if (!res.ok) throw new WebDavError(`WebDAV 写入失败：${res.status}`, res.status);
  }

  /** Blob name for a payload under the current key setup (keyed HMAC or plain SHA-256). */
  blobNameFor(data: Uint8Array): string {
    if (this.cfg.keys) return this.cfg.keys.blobName(data);
    // Plain SHA-256 hex, matching the desktop without a key. Imported lazily
    // to keep this module free of a hard noble dependency cycle.
    return sha256Hex(data);
  }

  async putBlob(kind: string, data: Uint8Array, random: (n: number) => Uint8Array): Promise<string> {
    const hash = this.blobNameFor(data);
    const prefix = hash.slice(0, 2);
    await this.mkcol(`${this.paths.blobs}/${prefix}`);
    const body = this.cfg.keys ? this.cfg.keys.seal('blob', data, random) : data;
    const res = await this.fetchImpl(this.urlFor(blobPath(this.paths.blobs, kind, hash)), {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': 'application/octet-stream' }),
      body,
    });
    if (!res.ok) throw new WebDavError(`WebDAV blob 写入失败：${res.status}`, res.status);
    return hash;
  }

  async getBlob(kind: string, hash: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(this.urlFor(blobPath(this.paths.blobs, kind, hash)), {
      headers: this.headers(),
    });
    if (!res.ok) throw new WebDavError(`WebDAV blob 读取失败：${res.status}`, res.status);
    const opened = this.openBody('blob', new Uint8Array(await res.arrayBuffer()));
    if (!opened) throw new WebDavError('WebDAV blob 无法用本机的端到端密钥读取');
    return opened;
  }

  async delete(relativePath: string): Promise<void> {
    const res = await this.fetchImpl(this.urlFor(relativePath), {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!res.ok && res.status !== 404) {
      throw new WebDavError(`WebDAV 删除失败：${res.status}`, res.status);
    }
  }
}

// Plain SHA-256 for the no-key blob name (desktop: sha256_hex).
function sha256Hex(data: Uint8Array): string {
  return hexEncode(sha256(data));
}
