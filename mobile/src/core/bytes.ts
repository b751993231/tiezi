// Byte / text helpers shared by the crypto and sync layers.
// No platform imports: this file must run under plain Node for the
// vector and integration tests.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 with padding (the form `tze1:` payloads use). */
export function b64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
    out += b === undefined ? '=' : ALPHABET[(n >> 6) & 63];
    out += c === undefined ? '=' : ALPHABET[n & 63];
  }
  return out;
}

/**
 * Tolerant base64 decoder: accepts the standard and URL-safe alphabets,
 * with or without padding and stray whitespace. Null on invalid input.
 */
export function b64Decode(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/g, '').replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  if (clean.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(clean)) return null;
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let pos = 0;
  for (const ch of clean) {
    acc = (acc << 6) | ALPHABET.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[pos++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** Base64url without padding (the form E2E keys and LAN keys are written in). */
export function b64UrlEncode(bytes: Uint8Array): string {
  return b64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hexEncode(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function hexDecode(text: string): Uint8Array | null {
  if (text.length % 2 !== 0 || /[^0-9a-fA-F]/.test(text)) return null;
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export const utf8Encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const utf8Decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Decode a base64 payload that may be a whole data URL or just its tail. */
export function dataUrlToBytes(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(',');
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return b64Decode(payload);
}

const IMAGE_SIGNATURES: Array<{ mime: string; test: (b: Uint8Array) => boolean }> = [
  {
    mime: 'image/png',
    test: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  { mime: 'image/jpeg', test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/gif',
    test: (b) =>
      b.length >= 6 &&
      utf8Decode(b.slice(0, 6)).startsWith('GIF8'),
  },
  {
    mime: 'image/webp',
    test: (b) =>
      b.length >= 12 &&
      utf8Decode(b.slice(0, 4)) === 'RIFF' &&
      utf8Decode(b.slice(8, 12)) === 'WEBP',
  },
  { mime: 'image/bmp', test: (b) => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d },
];

/**
 * Collapse accidentally repeated data-URL prefixes
 * ("data:...;base64,data:...;base64,..." -> "data:...;base64,...").
 * One phone build stored clipboard images that way; no decoder accepts
 * the doubled form, so reads repair it on the way out.
 */
export function collapseDataUrlPrefixes(text: string): string {
  let out = text;
  while (out.startsWith('data:')) {
    const comma = out.indexOf(',');
    if (comma < 0) break;
    const rest = out.slice(comma + 1);
    if (!rest.startsWith('data:')) break;
    out = rest;
  }
  return out;
}

/** An image blob's bytes back into a data URL (blobs hold data URLs or raw image bytes). */
export function imageBytesToDataUrl(bytes: Uint8Array): string {
  const asText = utf8Decode(bytes).trim();
  if (asText.startsWith('data:image/')) return collapseDataUrlPrefixes(asText);
  const hit = IMAGE_SIGNATURES.find((s) => s.test(bytes));
  return `data:${hit?.mime ?? 'image/png'};base64,${b64Encode(bytes)}`;
}
