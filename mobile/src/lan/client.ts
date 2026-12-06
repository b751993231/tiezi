// Client for the desktop's LAN transfer server (see
// docs/LAN-TRANSFER-ENCRYPTION.md). With a session key everything goes
// through the sealed /s/* routes; older desktops get the plaintext ones.
import { b64Encode, utf8Decode, utf8Encode } from '../core/bytes';
import {
  buildUploadPayload,
  openDownloadStream,
  openLan,
  sealLan,
  sealedDownloadPath,
  type RandomSource,
} from '../core/lan';
import { lanHeaders, lanUrl, type LanConnection } from './pairing';

export type TransferMessage = {
  id: number;
  direction: 'in' | 'out' | string;
  msg_type: 'text' | 'image' | 'video' | 'file' | string;
  content: string;
  timestamp: number;
  sender_id: string;
  sender_name: string;
  file_size?: number | null;
  batch_id?: string | null;
  batch_name?: string | null;
};

export const TRANSFER_CHUNK_SIZE = 512 * 1024;

export class TransferHttpError extends Error {
  constructor(readonly status: number) {
    super(`互传请求失败：${status}`);
  }
}

type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export type LanClientDeps = {
  connection: LanConnection;
  fetchImpl: FetchLike;
  random: RandomSource;
};

const OCTET = { 'Content-Type': 'application/octet-stream' };
const JSON_TYPE = { 'Content-Type': 'application/json' };

export class LanClient {
  constructor(private readonly deps: LanClientDeps) {}

  private get connection(): LanConnection {
    return this.deps.connection;
  }

  private get sealed(): boolean {
    return this.connection.lanKey !== null;
  }

  /** Messages after `lastId` (0 = full history the server still holds). */
  async poll(lastId = 0): Promise<TransferMessage[]> {
    const path = this.sealed ? '/s/poll' : '/poll';
    const res = await this.deps.fetchImpl(lanUrl(this.connection, `${path}?last_id=${lastId}`), {
      headers: lanHeaders(this.connection),
    });
    if (!res.ok) throw new TransferHttpError(res.status);
    if (!this.sealed) return (await res.json()) as TransferMessage[];
    const plain = openLan(this.connection.lanKey!, 'poll', new Uint8Array(await res.arrayBuffer()));
    if (!plain) throw new Error('无法读取电脑返回的历史记录');
    return JSON.parse(utf8Decode(plain)) as TransferMessage[];
  }

  async sendText(
    payload: { content: string; sender_id: string; sender_name: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const res = this.sealed
      ? await this.deps.fetchImpl(lanUrl(this.connection, '/s/send-text'), {
          method: 'POST',
          headers: lanHeaders(this.connection, OCTET),
          body: sealLan(this.connection.lanKey!, 'text', utf8Encode(JSON.stringify(payload)), this.deps.random),
          signal,
        })
      : await this.deps.fetchImpl(lanUrl(this.connection, '/send_text'), {
          method: 'POST',
          headers: lanHeaders(this.connection, JSON_TYPE),
          body: JSON.stringify(payload),
          signal,
        });
    if (!res.ok) throw new TransferHttpError(res.status);
  }

  /**
   * Upload a file in 512 KiB chunks. `readChunk(offset, length)` supplies
   * the bytes (the app backs it with expo-file-system).
   */
  async uploadFile(input: {
    fileName: string;
    totalSize: number;
    contentType?: string;
    senderId: string;
    senderName: string;
    readChunk: (offset: number, length: number) => Promise<Uint8Array>;
    onProgress?: (sent: number, total: number) => void;
  }): Promise<void> {
    const uploadId = `mobile-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
    const totalChunks = Math.max(1, Math.ceil(input.totalSize / TRANSFER_CHUNK_SIZE));
    for (let index = 0; index < totalChunks; index++) {
      const offset = index * TRANSFER_CHUNK_SIZE;
      const length = Math.min(TRANSFER_CHUNK_SIZE, Math.max(0, input.totalSize - offset));
      const chunk = length > 0 ? await input.readChunk(offset, length) : new Uint8Array(0);
      const metadata = {
        upload_id: uploadId,
        chunk_index: index,
        total_chunks: totalChunks,
        file_name: input.fileName,
        sender_id: input.senderId,
        sender_name: input.senderName,
        total_size: input.totalSize,
        content_type: input.contentType ?? null,
      };
      const res = this.sealed
        ? await this.deps.fetchImpl(lanUrl(this.connection, '/s/upload-chunk'), {
            method: 'POST',
            headers: lanHeaders(this.connection, OCTET),
            body: sealLan(this.connection.lanKey!, 'upload', buildUploadPayload(metadata, chunk), this.deps.random),
          })
        : await this.deps.fetchImpl(lanUrl(this.connection, '/upload-chunk-base64'), {
            method: 'POST',
            headers: lanHeaders(this.connection, JSON_TYPE),
            body: JSON.stringify({ metadata, data_base64: b64Encode(chunk) }),
          });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `分片 ${index + 1} 上传失败：${res.status}`);
      }
      input.onProgress?.(Math.min(input.totalSize, offset + length), input.totalSize);
    }
  }

  /**
   * Download a message's file. The sealed bytes are streamed through
   * `writeSealed` into scratch storage by the caller-provided downloader;
   * here we only handle the in-memory variant used for small files and
   * tests: fetch the whole sealed stream, then open it frame by frame.
   */
  async downloadFileBytes(messageContentUrl: string): Promise<Uint8Array> {
    if (!this.sealed) {
      const res = await this.deps.fetchImpl(lanUrl(this.connection, messageContentUrl), {
        headers: lanHeaders(this.connection),
      });
      if (!res.ok) throw new TransferHttpError(res.status);
      return new Uint8Array(await res.arrayBuffer());
    }
    const res = await this.deps.fetchImpl(lanUrl(this.connection, sealedDownloadPath(messageContentUrl)), {
      headers: lanHeaders(this.connection),
    });
    if (!res.ok) throw new TransferHttpError(res.status);
    const sealed = new Uint8Array(await res.arrayBuffer());
    const parts: Uint8Array[] = [];
    let at = 0;
    const ok = await openDownloadStream(
      this.connection.lanKey!,
      sealed.length,
      (n) => {
        const part = sealed.subarray(at, at + n);
        at += n;
        return part;
      },
      (plain) => parts.push(plain),
    );
    if (!ok) throw new Error('下载的文件无法解密，可能已损坏');
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  /** A file message's display name: the PC links files as /download/<token>?name=<name>. */
  static fileNameOf(content: string): string {
    const marker = content.indexOf('?name=');
    if (marker >= 0) {
      const raw = content.slice(marker + '?name='.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
    return content.split('/').pop()?.split('?')[0] || content;
  }
}

/** Seal one WebSocket frame for the transfer channel (binary when sealed). */
export function encodeSocketFrame(
  connection: LanConnection,
  message: unknown,
  random: RandomSource,
): string | Uint8Array {
  if (!connection.lanKey) return JSON.stringify(message);
  return sealLan(connection.lanKey, 'ws', utf8Encode(JSON.stringify(message)), random);
}

/** Open one inbound WebSocket frame from the transfer channel. */
export function decodeSocketFrame(connection: LanConnection, data: unknown): unknown {
  if (!connection.lanKey) return JSON.parse(String(data));
  if (data instanceof ArrayBuffer) {
    const plain = openLan(connection.lanKey, 'ws', new Uint8Array(data));
    if (plain) return JSON.parse(utf8Decode(plain));
  }
  throw new Error('无法读取电脑发来的加密消息');
}
