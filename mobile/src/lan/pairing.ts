// Pairing with the desktop's LAN transfer server. The QR code (or a pasted
// link) looks like: http://<ip>:<port>/?auth=<token>#k=<base64url key>
// The token authenticates requests; the key never leaves the device pair —
// it travels only inside the QR code, never over the network.
import { parseLanKey } from '../core/lan';

export type LanConnection = {
  baseUrl: string;
  accessToken: string | null;
  /** Session key from the QR fragment; null for desktops predating encryption. */
  lanKey: Uint8Array | null;
};

export function parsePairingUrl(rawValue: string): LanConnection {
  const value = rawValue.trim();
  if (!value) throw new Error('连接地址为空');
  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  const parsed = new URL(withProtocol);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('不支持的连接协议');
  }
  if (!parsed.hostname || !parsed.port) {
    throw new Error('连接地址缺少设备 IP 或端口');
  }
  const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ''));
  return {
    baseUrl: `${parsed.protocol}//${parsed.host}`,
    accessToken: parsed.searchParams.get('auth')?.trim() || null,
    lanKey: parseLanKey(fragment.get('k')),
  };
}

export function lanUrl(connection: LanConnection, path: string): string {
  return `${connection.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
}

/** The token rides in a header, never in a URL where logs could keep it. */
export function lanHeaders(
  connection: LanConnection,
  extra: Record<string, string> = {},
): Record<string, string> {
  if (!connection.accessToken) return { ...extra };
  return { ...extra, Authorization: `Bearer ${connection.accessToken}` };
}

/** WebSocket URL for the transfer channel; `?s=1` selects sealed frames. */
export function lanSocketUrl(connection: LanConnection): string {
  const url = new URL(lanUrl(connection, '/ws'));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (connection.lanKey) url.searchParams.set('s', '1');
  return url.toString();
}
