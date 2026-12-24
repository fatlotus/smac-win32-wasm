/**
 * SMPK v1 binary asset pack encoder/decoder and gzip helper.
 * Compatible with Node 22+, modern browsers, and Cloudflare Workers.
 *
 * Format:
 *   Header (12 bytes):
 *     - 'SMPK' (4 bytes ASCII)
 *     - version = 1 (u32 LE)
 *     - fileCount (u32 LE)
 *   Repeated fileCount times:
 *     - pathLen (u16 LE)
 *     - byteLen (u32 LE)
 *     - pathUtf8 (pathLen bytes)
 *     - bytes (byteLen bytes)
 */

const MAGIC = new Uint8Array([0x53, 0x4d, 0x50, 0x4b]); // 'SMPK'
const FORMAT_VERSION = 1;
const HEADER_SIZE = 12;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView');
}

/**
 * Pack an array of `{ path, bytes }` entries into an SMPK v1 Uint8Array.
 */
export function packFiles(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }

  const encoded = new Array(entries.length);
  let totalSize = HEADER_SIZE;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError(`Invalid entry at index ${i}: missing string path`);
    }
    const pathBytes = textEncoder.encode(entry.path);
    if (pathBytes.length > 0xffff) {
      throw new RangeError(`Path exceeds 65535 UTF-8 bytes: ${entry.path}`);
    }
    const dataBytes = toUint8Array(entry.bytes);
    if (dataBytes.length > 0xffffffff) {
      throw new RangeError(`File exceeds 4 GiB limit: ${entry.path}`);
    }
    encoded[i] = { pathBytes, dataBytes };
    totalSize += 6 + pathBytes.length + dataBytes.length;
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out.set(MAGIC, 0);
  view.setUint32(4, FORMAT_VERSION, true);
  view.setUint32(8, entries.length, true);

  let pos = HEADER_SIZE;
  for (let i = 0; i < encoded.length; i++) {
    const { pathBytes, dataBytes } = encoded[i];
    view.setUint16(pos, pathBytes.length, true);
    view.setUint32(pos + 2, dataBytes.length, true);
    pos += 6;
    out.set(pathBytes, pos);
    pos += pathBytes.length;
    out.set(dataBytes, pos);
    pos += dataBytes.length;
  }

  return out;
}

/**
 * Unpack an SMPK v1 Uint8Array into an array of `{ path, bytes }` entries.
 */
export function unpackFiles(packBytes) {
  const data = toUint8Array(packBytes);
  if (data.length < HEADER_SIZE) {
    throw new Error(`Invalid SMPK archive: too short (${data.length} bytes)`);
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (data[i] !== MAGIC[i]) {
      throw new Error('Invalid SMPK archive: bad magic header');
    }
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = view.getUint32(4, true);
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported SMPK version: ${version}`);
  }

  const fileCount = view.getUint32(8, true);
  const entries = new Array(fileCount);
  let pos = HEADER_SIZE;

  for (let i = 0; i < fileCount; i++) {
    if (pos + 6 > data.length) {
      throw new Error(`Truncated SMPK archive at entry ${i} header`);
    }
    const pathLen = view.getUint16(pos, true);
    const byteLen = view.getUint32(pos + 2, true);
    pos += 6;

    if (pos + pathLen + byteLen > data.length) {
      throw new Error(`Truncated SMPK archive at entry ${i} payload`);
    }
    const path = textDecoder.decode(data.subarray(pos, pos + pathLen));
    pos += pathLen;
    const bytes = data.subarray(pos, pos + byteLen);
    pos += byteLen;

    entries[i] = { path, bytes };
  }

  if (pos !== data.length) {
    throw new Error(`Invalid SMPK archive: ${data.length - pos} trailing bytes`);
  }

  return entries;
}

/**
 * Decompress gzipped bytes using the Web Streams DecompressionStream API.
 */
export async function gunzipBytes(gzBytes) {
  const input = toUint8Array(gzBytes);
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}
