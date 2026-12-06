// Relay client: one WebSocket to the user's own relay, hello handshake,
// reconnect with the desktop's backoff curve, and the two frame kinds.
// The socket factory is injected so Node tests can drive the real relay
// binary with the global WebSocket implementation.
import {
  helloFrame,
  messageFrame,
  normalizeRelayUrl,
  parseRelayFrame,
  reconnectDelayMs,
  relayUrlWithToken,
  type RelayKind,
} from '../core/relayProtocol';

export interface RelaySocket {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type RelayClientDeps = {
  url: string;
  token: string;
  deviceId: string;
  createSocket: (url: string) => RelaySocket;
  onClipboard?: (data: string) => void;
  onNotice?: (data: string) => void;
  onStatusChange?: (connected: boolean) => void;
  /** Fired on every (re)connect — the controller's cue to catch up over WebDAV. */
  onConnected?: () => void;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
};

const STABLE_RESET_MS = 60_000;

export class RelayClient {
  private socket: RelaySocket | null = null;
  private attempts = 0;
  private openedAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  connected = false;

  constructor(private readonly deps: RelayClientDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      this.deps.clearTimeoutImpl?.(this.reconnectTimer) ?? clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
    this.setConnected(false);
  }

  /** Best-effort send; an offline relay drops the frame by design (WebDAV is the record). */
  send(kind: RelayKind, data: string): boolean {
    if (!this.connected || !this.socket) return false;
    try {
      this.socket.send(messageFrame(kind, data));
      return true;
    } catch {
      return false;
    }
  }

  private setConnected(value: boolean): void {
    if (this.connected === value) return;
    this.connected = value;
    this.deps.onStatusChange?.(value);
  }

  private open(): void {
    if (!this.running) return;
    let url: string;
    try {
      url = relayUrlWithToken(normalizeRelayUrl(this.deps.url), this.deps.token);
    } catch {
      this.scheduleReconnect();
      return;
    }
    const socket = this.deps.createSocket(url);
    this.socket = socket;

    socket.onopen = () => {
      this.openedAt = Date.now();
      try {
        socket.send(helloFrame(this.deps.deviceId));
      } catch {
        socket.close();
      }
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      const frame = parseRelayFrame(event.data);
      if (frame.type === 'welcome') {
        if (Date.now() - this.openedAt >= STABLE_RESET_MS) this.attempts = 0;
        this.attempts = 0;
        this.setConnected(true);
        this.deps.onConnected?.();
        return;
      }
      if (frame.type === 'msg') {
        if (frame.kind === 'clipboard') this.deps.onClipboard?.(frame.data);
        else this.deps.onNotice?.(frame.data);
      }
    };
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null;
      this.setConnected(false);
      if (this.running) this.scheduleReconnect();
    };
    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // Closing anyway; onclose drives the reconnect.
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    if (this.openedAt && Date.now() - this.openedAt >= STABLE_RESET_MS) this.attempts = 0;
    this.attempts += 1;
    const delay = reconnectDelayMs(this.attempts);
    const setT = this.deps.setTimeoutImpl ?? setTimeout;
    this.reconnectTimer = setT(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }
}
