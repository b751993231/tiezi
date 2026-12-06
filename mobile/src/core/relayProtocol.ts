// The relay wire protocol (notes/relay-protocol.md): WebSocket, one JSON
// envelope layer, payloads identical to the retired MQTT ones.

export type RelayKind = 'clipboard' | 'notice';

/**
 * Normalize a user-entered relay address into a WebSocket URL.
 * Accepts "192.168.6.2:8765", "ws://…", "wss://…" (an http(s) scheme is
 * upgraded to its WebSocket counterpart). Throws on anything unusable.
 */
export function normalizeRelayUrl(raw: string): string {
  let value = raw.trim();
  if (!value) throw new Error('中转地址为空');
  if (/^https:\/\//i.test(value)) value = `wss://${value.slice(8)}`;
  else if (/^http:\/\//i.test(value)) value = `ws://${value.slice(7)}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `ws://${value}`;
  const parsed = new URL(value);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('中转地址必须使用 ws:// 或 wss://');
  }
  if (!parsed.hostname) throw new Error('中转地址缺少主机');
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

/** The relay also accepts the token as a query parameter (for clients that cannot set headers). */
export function relayUrlWithToken(rawUrl: string, token: string): string {
  const url = new URL(normalizeRelayUrl(rawUrl));
  if (token) url.searchParams.set('token', token);
  return url.toString();
}

export function helloFrame(deviceId: string): string {
  return JSON.stringify({ type: 'hello', device_id: deviceId });
}

export function messageFrame(kind: RelayKind, data: string): string {
  return JSON.stringify({ type: 'msg', kind, data });
}

export type RelayInbound =
  | { type: 'welcome' }
  | { type: 'msg'; kind: RelayKind; data: string }
  | { type: 'other' };

/** Parse one inbound text frame; anything unrecognized becomes 'other'. */
export function parseRelayFrame(text: string): RelayInbound {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { type: 'other' };
  }
  if (!value || typeof value !== 'object') return { type: 'other' };
  const frame = value as Record<string, unknown>;
  if (frame.type === 'welcome') return { type: 'welcome' };
  if (
    frame.type === 'msg' &&
    (frame.kind === 'clipboard' || frame.kind === 'notice') &&
    typeof frame.data === 'string'
  ) {
    return { type: 'msg', kind: frame.kind, data: frame.data };
  }
  return { type: 'other' };
}

/** Reconnect backoff: 5s doubling to a 60s cap (same curve as the desktop). */
export function reconnectDelayMs(attempt: number): number {
  const seconds = Math.min(60, 5 * 2 ** Math.min(Math.max(attempt - 1, 0), 4));
  return seconds * 1000;
}
