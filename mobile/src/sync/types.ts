// Wire types of the WebDAV sync layout, mirroring the desktop's
// cloud_sync.rs structures field for field (serde defaults included).

export type CloudItem = {
  content_type: string;
  content: string;
  content_hash: number;
  deleted_at: number;
  html_content?: string | null;
  content_blob_hash?: string | null;
  html_blob_hash?: string | null;
  source_app: string;
  timestamp: number;
  created_at?: number;
  last_used_at?: number;
  sort_at?: number;
  preview: string;
  is_pinned: boolean;
  tags: string[];
  use_count: number;
  pinned_order: number;
  tags_updated_at?: number;
};

export type DeviceSnapshot = {
  device_id: string;
  updated_at: number;
  latest_op_seq: number;
  entries: CloudItem[];
};

export type OpsBatch = {
  device_id: string;
  seq: number;
  updated_at: number;
  entries: CloudItem[];
};

export type DeviceHead = {
  latest_op_seq: number;
  snapshot_updated_at: number;
  snapshot_op_seq: number;
  settings_updated_at: number;
};

export type SyncHead = {
  updated_at: number;
  devices: Record<string, DeviceHead>;
};

export type OpRef = { device_id: string; seq: number };

export type SyncPaths = {
  devices: string;
  settings: string;
  ops: string;
  head: string;
  blobs: string;
};

export const emptyDeviceHead = (): DeviceHead => ({
  latest_op_seq: 0,
  snapshot_updated_at: 0,
  snapshot_op_seq: 0,
  settings_updated_at: 0,
});

/** Fill in the fields serde would default on the desktop side. */
export function normalizeItem(raw: Partial<CloudItem> & { content_type: string; content: string }): CloudItem {
  const timestamp = raw.timestamp ?? Date.now();
  return {
    content_type: raw.content_type,
    content: raw.content,
    content_hash: raw.content_hash ?? 0,
    deleted_at: raw.deleted_at ?? 0,
    html_content: raw.html_content ?? null,
    content_blob_hash: raw.content_blob_hash ?? null,
    html_blob_hash: raw.html_blob_hash ?? null,
    source_app: raw.source_app ?? 'mobile',
    timestamp,
    created_at: raw.created_at || timestamp,
    last_used_at: raw.last_used_at ?? 0,
    sort_at: raw.sort_at || timestamp,
    preview: raw.preview ?? raw.content.slice(0, 160),
    is_pinned: raw.is_pinned ?? false,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    use_count: raw.use_count ?? 0,
    pinned_order: raw.pinned_order ?? 0,
    tags_updated_at: raw.tags_updated_at ?? 0,
  };
}
