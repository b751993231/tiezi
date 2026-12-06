// WebDAV change hints ("notices") — the metadata-only messages devices
// exchange over the relay so peers sync immediately instead of waiting for
// a poll. Format and validation mirror the desktop's
// src-tauri/src/services/sync_notifications.rs byte for byte in behaviour.
import { sha256 } from '@noble/hashes/sha256';

import { hexEncode, utf8Encode } from './bytes';

export type SyncChangedNotice = {
  v: 1;
  kind: 'webdav_changed';
  scope: string;
  device_id: string;
  event_id: string;
};

const MAX_NOTICE_BYTES = 1024;
const RECENT_LIMIT = 256;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * The scope digest tying a notice to one WebDAV location:
 * SHA-256 of "<normalized url>\n<username>\n<base path>". The URL is
 * normalized the way the desktop's URL parser does it (lowercased
 * scheme/host, default port dropped, no fragment, no credentials).
 * Null when the URL is not http(s).
 */
export function webdavScope(url: string, username: string, basePath: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  const target = [
    parsed.toString().replace(/\/+$/, ''),
    username.trim(),
    basePath.trim().replace(/^\/+|\/+$/g, ''),
  ].join('\n');
  return hexEncode(sha256(utf8Encode(target)));
}

export function encodeNotice(scope: string, deviceId: string, eventId: string): string {
  const notice: SyncChangedNotice = {
    v: 1,
    kind: 'webdav_changed',
    scope,
    device_id: deviceId,
    event_id: eventId,
  };
  return JSON.stringify(notice);
}

/** Stateful notice filter: own echoes, wrong scopes and replays are dropped. */
export class NoticeGate {
  private recent: string[] = [];

  /** True when the notice should trigger a sync. Mirrors NoticeReceiver::accept. */
  accept(payloadText: string, scope: string, ownDeviceId: string): boolean {
    if (utf8Encode(payloadText).length > MAX_NOTICE_BYTES) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object') return false;
    const notice = parsed as Record<string, unknown>;
    // The desktop denies unknown fields outright.
    const keys = Object.keys(notice).sort();
    if (keys.join(',') !== 'device_id,event_id,kind,scope,v') return false;
    if (notice.v !== 1 || notice.kind !== 'webdav_changed') return false;
    if (notice.scope !== scope) return false;
    if (typeof notice.device_id !== 'string') return false;
    if (notice.device_id === ownDeviceId || notice.device_id.length === 0 || notice.device_id.length > 128) {
      return false;
    }
    if (typeof notice.event_id !== 'string' || !UUID_RE.test(notice.event_id)) return false;
    if (this.recent.includes(notice.event_id)) return false;
    this.recent.push(notice.event_id);
    if (this.recent.length > RECENT_LIMIT) this.recent.shift();
    return true;
  }
}
