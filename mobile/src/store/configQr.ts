// Parsing of the desktop's configuration QR codes (see the desktop's
// configQr.ts; the phone accepts all payload kinds):
//   {"v":1,"type":"tiezi-config","webdav":{...},"relay":{...},"e2eKey"?}
//   {"v":1,"type":"tiezi-relay","relay":{"url","token"},"e2eKey"?}
//   {"v":1,"type":"tiezi-webdav","webdav":{"url","username","password","basePath"},"e2eKey"?}
// e2eKey absent = leave the phone's key alone; null = clear it; string =
// adopt the desktop's key (the desktop is the source of truth).
import { E2eKeyring } from '../core/e2e';
import type { Settings } from './settings';

export type ConfigQrPayload = {
  type: 'tiezi-config' | 'tiezi-relay' | 'tiezi-webdav';
  webdav?: { url: string; username: string; password: string; basePath: string };
  relay?: { url: string; token: string };
  e2eKey?: string | null;
};

export function parseConfigQr(text: string): ConfigQrPayload | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== 'tiezi-config' && obj.type !== 'tiezi-relay' && obj.type !== 'tiezi-webdav') return null;

  const readSection = (value: unknown): Record<string, string> | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const out: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'string') out[key] = entry;
    }
    return out;
  };

  const webdavRaw = readSection(obj.webdav);
  const relayRaw = readSection(obj.relay);
  const payload: ConfigQrPayload = { type: obj.type };
  if (webdavRaw) {
    payload.webdav = {
      url: webdavRaw.url ?? '',
      username: webdavRaw.username ?? '',
      password: webdavRaw.password ?? '',
      basePath: webdavRaw.basePath ?? '',
    };
  }
  if (relayRaw) {
    payload.relay = { url: relayRaw.url ?? '', token: relayRaw.token ?? '' };
  }
  if ('e2eKey' in obj) {
    payload.e2eKey = typeof obj.e2eKey === 'string' ? obj.e2eKey : null;
  }
  return payload;
}

/**
 * Apply a scanned payload onto existing settings. Empty strings in the
 * payload mean "not set on the desktop" and keep the phone's value, except
 * the E2E key, which follows the desktop exactly when present.
 */
export function applyConfigQr(settings: Settings, payload: ConfigQrPayload): Settings {
  const next: Settings = { ...settings };
  if (payload.webdav) {
    if (payload.webdav.url) next.webdavUrl = payload.webdav.url;
    if (payload.webdav.username) next.webdavUsername = payload.webdav.username;
    if (payload.webdav.password) next.webdavPassword = payload.webdav.password;
    if (payload.webdav.basePath) next.webdavBasePath = payload.webdav.basePath;
  }
  if (payload.relay) {
    if (payload.relay.url) next.relayUrl = payload.relay.url;
    if (payload.relay.token) next.relayToken = payload.relay.token;
  }
  if (payload.e2eKey !== undefined) {
    next.e2eKey = payload.e2eKey;
  }
  return next;
}

/** Validate an E2E key string the user typed or scanned; returns canonical form. */
export function normalizeE2eKey(input: string): string | null {
  const ring = E2eKeyring.parse(input.trim());
  return ring ? ring.masterText : null;
}
