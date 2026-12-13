// Regression test for the doubled data-URL prefix: Expo's
// getImageAsync may return a full data URL, and the clipboard adapter
// used to prepend "data:image/png;base64," unconditionally. The stored
// image was then "data:...;base64,data:...;base64,..." — the phone
// listed the raw string instead of a thumbnail and the desktop showed
// "图片已删除" because no decoder accepts the doubled form.
// Run: node --experimental-transform-types --import ./tests/register.mjs tests/image-data-url.test.mts
import assert from 'node:assert/strict';
import {
  collapseDataUrlPrefixes,
  dataUrlToBytes,
  imageBytesToDataUrl,
  utf8Encode,
} from '../src/core/bytes.ts';
import { normalizeItem } from '../src/sync/types.ts';

// Minimal real PNG header bytes (signature + IHDR start).
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SINGLE = imageBytesToDataUrl(PNG_BYTES);
const DOUBLED = `data:image/png;base64,${SINGLE}`;

// Collapse: doubled -> single, single untouched, plain text untouched.
assert.equal(collapseDataUrlPrefixes(DOUBLED), SINGLE);
assert.equal(collapseDataUrlPrefixes(SINGLE), SINGLE);
assert.equal(collapseDataUrlPrefixes('hello'), 'hello');
assert.equal(
  collapseDataUrlPrefixes(`data:image/png;base64,${DOUBLED}`),
  SINGLE,
  'triple prefix collapses too',
);

// Blob read path: a blob holding the doubled form hydrates to the
// single data URL, which decodes back to the original bytes.
assert.equal(imageBytesToDataUrl(utf8Encode(DOUBLED)), SINGLE);
assert.deepEqual(dataUrlToBytes(imageBytesToDataUrl(utf8Encode(DOUBLED))), PNG_BYTES);
// A blob holding the single form is returned unchanged.
assert.equal(imageBytesToDataUrl(utf8Encode(SINGLE)), SINGLE);
// A blob holding raw image bytes is wrapped exactly once.
assert.equal(imageBytesToDataUrl(PNG_BYTES), SINGLE);

// Item normalization: a captured/stored image with the doubled form is
// repaired on entry, and its preview is the placeholder, not the URL.
{
  const item = normalizeItem({ content_type: 'image', content: DOUBLED });
  assert.equal(item.content, SINGLE);
  assert.equal(item.preview, '[Image Content]');
}
// An already-broken stored item (preview is the URL slice) is repaired too.
{
  const item = normalizeItem({
    content_type: 'image',
    content: SINGLE,
    preview: DOUBLED.slice(0, 160),
  });
  assert.equal(item.preview, '[Image Content]');
}
// A text item whose content happens to look like a data URL is untouched.
{
  const item = normalizeItem({ content_type: 'text', content: DOUBLED });
  assert.equal(item.content, DOUBLED);
  assert.equal(item.preview, DOUBLED.slice(0, 160));
}

console.log('image-data-url: all scenarios passed');
