// Inbound clipboard payloads from the relay, handled exactly like the
// desktop's relay.rs + e2e.rs path: with a key set, only fresh, sealed,
// not-seen-before messages get through; without one, sealed messages are
// dropped and plaintext passes.
import { E2eKeyring, MESSAGE_MAX_SKEW_MS } from '../core/e2e';

const CONTENT_FIELDS = ['msg', 'content', 'body', 'text', 'message'] as const;
const RECENT_ID_LIMIT = 256;

export type IncomingMessage = {
  content: string;
  sender: string;
  timestamp: number;
  id: string;
};

export class ClipboardInbox {
  private recentIds: string[] = [];

  constructor(private readonly keys: E2eKeyring | null) {}

  /** The message to apply, or null when the payload must be dropped. */
  accept(payload: string, nowMs: number): IncomingMessage | null {
    let text: string;
    if (this.keys) {
      const opened = this.keys.openText(payload);
      if (opened === null) return null;
      text = opened;
      const verdict = this.checkFreshness(text, nowMs);
      if (!verdict) return null;
      return verdict;
    }
    if (E2eKeyring.isSealedText(payload)) return null;
    text = payload;
    return this.extract(text);
  }

  /** Freshness + replay checks for sealed messages (desktop: open_mqtt_text). */
  private checkFreshness(jsonText: string, nowMs: number): IncomingMessage | null {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(jsonText) as Record<string, unknown>;
    } catch {
      return null;
    }
    const timestamp = typeof value.timestamp === 'number' ? value.timestamp : 0;
    if (Math.abs(nowMs - timestamp) > MESSAGE_MAX_SKEW_MS) return null;
    const id = typeof value.id === 'string' ? value.id : '';
    if (!id || this.recentIds.includes(id)) return null;
    this.recentIds.push(id);
    if (this.recentIds.length > RECENT_ID_LIMIT) this.recentIds.shift();
    return this.extract(jsonText, value);
  }

  private extract(text: string, preParsed?: Record<string, unknown>): IncomingMessage | null {
    const trimmed = text.trim();
    let value: Record<string, unknown> | null = preParsed ?? null;
    if (!value) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') value = parsed as Record<string, unknown>;
      } catch {
        // Not JSON: the payload itself is the content.
      }
    }
    if (!value) {
      return { content: trimmed, sender: '', timestamp: 0, id: '' };
    }
    for (const field of CONTENT_FIELDS) {
      const fieldValue = value[field];
      if (typeof fieldValue === 'string') {
        return {
          content: fieldValue,
          sender: typeof value.sender === 'string' ? value.sender : '',
          timestamp: typeof value.timestamp === 'number' ? value.timestamp : 0,
          id: typeof value.id === 'string' ? value.id : '',
        };
      }
      if (typeof fieldValue === 'number' || typeof fieldValue === 'boolean') {
        return {
          content: String(fieldValue),
          sender: typeof value.sender === 'string' ? value.sender : '',
          timestamp: typeof value.timestamp === 'number' ? value.timestamp : 0,
          id: typeof value.id === 'string' ? value.id : '',
        };
      }
    }
    return { content: trimmed, sender: '', timestamp: 0, id: '' };
  }
}

/** Build an outbound clipboard payload (sealed when a key is set). */
export function buildClipboardPayload(
  content: string,
  keys: E2eKeyring | null,
  random: (length: number) => Uint8Array,
  nowMs: number,
): string {
  const message = { msg: content, sender: 'mobile', timestamp: nowMs };
  if (!keys) return JSON.stringify(message);
  const withId = { ...message, id: toHex(random(8)) };
  return keys.sealText(JSON.stringify(withId), random);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
