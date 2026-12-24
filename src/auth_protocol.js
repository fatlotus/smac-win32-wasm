/**
 * Clean-room Web Crypto challenge-response & session token protocol.
 * Compatible with Node 22+, modern browsers, and Cloudflare Workers.
 */

export const CHALLENGE_TTL_SEC = 120;
export const SESSION_TTL_SEC = 30 * 24 * 3600;
export const CHALLENGE_CHUNK_COUNT = 8;
export const PROOF_CHUNK_COUNT = 128;
export const PROOF_CHUNK_SIZE = 4096;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CHALLENGE_PREFIX = 'c1';
const SESSION_PREFIX = 'v1';
const MAX_CLOCK_SKEW_SEC = 30;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function utf8(str) {
  return textEncoder.encode(str);
}

/**
 * Encode bytes to unpadded base64url string.
 */
export function toBase64Url(bytes) {
  const arr = toUint8Array(bytes);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    const sub = arr.subarray(i, Math.min(i + step, arr.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a base64url string (padded or unpadded) into a Uint8Array.
 */
export function fromBase64Url(str) {
  if (typeof str !== 'string') {
    throw new TypeError('Expected base64url string');
  }
  if (!/^[A-Za-z0-9\-_]*={0,2}$/.test(str)) {
    throw new Error('Invalid base64url characters');
  }
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  if (padLen === 3) {
    throw new Error('Invalid base64url length');
  }
  const padded = normalized.endsWith('=') ? normalized : normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Convert a hex string to a Uint8Array.
 */
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Convert a Uint8Array to a lowercase hex string.
 */
export function bytesToHex(bytes) {
  const arr = toUint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i++) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Constant-time comparison of two byte arrays.
 */
export function timingSafeEqual(a, b) {
  const ua = toUint8Array(a);
  const ub = toUint8Array(b);
  if (ua.length !== ub.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ua.length; i++) {
    diff |= ua[i] ^ ub[i];
  }
  return diff === 0;
}

/**
 * Compute SHA-256 digest as a Uint8Array via Web Crypto.
 */
export async function sha256Bytes(bytes) {
  const arr = toUint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', arr);
  return new Uint8Array(digest);
}

/**
 * Compute SHA-256 digest as a lowercase hex string via Web Crypto.
 */
export async function sha256Hex(bytes) {
  return bytesToHex(await sha256Bytes(bytes));
}

/**
 * Compute HMAC-SHA256 tag as a Uint8Array via Web Crypto.
 */
export async function hmacSha256(keyBytes, messageBytes) {
  const keyArr = toUint8Array(keyBytes);
  const msgArr = toUint8Array(messageBytes);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyArr,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, msgArr);
  return new Uint8Array(sig);
}

function randomIntBelow(max) {
  if (!Number.isInteger(max) || max <= 0 || max > 0xffffffff) {
    throw new RangeError(`Invalid randomIntBelow bound: ${max}`);
  }
  const limit = 0x100000000 - (0x100000000 % max);
  const buf = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return buf[0] % max;
    }
  }
}

function pickUniqueRandomIndices(total, count) {
  if (count > total) {
    throw new RangeError(`Cannot pick ${count} unique indices from ${total}`);
  }
  const picked = new Set();
  while (picked.size < count) {
    picked.add(randomIntBelow(total));
  }
  return Array.from(picked);
}

function assertPe32Header(bytes) {
  if (bytes.length < 64) {
    throw new Error('Invalid PE32 executable: file is smaller than DOS header (64 bytes)');
  }
  if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error('Invalid PE32 executable: missing MZ signature at offset 0');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eLfanew = view.getUint32(0x3c, true);
  if (eLfanew + 4 > bytes.length) {
    throw new Error(`Invalid PE32 executable: e_lfanew (0x${eLfanew.toString(16)}) out of bounds`);
  }
  if (
    bytes[eLfanew] !== 0x50 ||
    bytes[eLfanew + 1] !== 0x45 ||
    bytes[eLfanew + 2] !== 0x00 ||
    bytes[eLfanew + 3] !== 0x00
  ) {
    throw new Error(`Invalid PE32 executable: missing PE\\0\\0 signature at 0x${eLfanew.toString(16)}`);
  }
}

/**
 * Compute deterministic proof table for an executable buffer.
 */
export async function computeProofTable(exeBytes) {
  const bytes = toUint8Array(exeBytes);
  if (bytes.length < PROOF_CHUNK_SIZE) {
    throw new Error(`Executable too small for proof table (${bytes.length} < ${PROOF_CHUNK_SIZE})`);
  }
  const size = bytes.length;
  const masterHash = await sha256Hex(bytes);
  const maxOffset = size - PROOF_CHUNK_SIZE;
  const chunks = new Array(PROOF_CHUNK_COUNT);

  for (let i = 0; i < PROOF_CHUNK_COUNT; i++) {
    const offset = Math.floor((i * maxOffset) / (PROOF_CHUNK_COUNT - 1));
    const slice = bytes.subarray(offset, offset + PROOF_CHUNK_SIZE);
    const sha256 = await sha256Hex(slice);
    chunks[i] = { index: i, offset, length: PROOF_CHUNK_SIZE, sha256 };
  }

  return {
    version: 1,
    size,
    masterHash,
    chunkSize: PROOF_CHUNK_SIZE,
    chunkCount: PROOF_CHUNK_COUNT,
    chunks,
  };
}

/**
 * Create a stateless signed challenge ticket selecting random proof chunks.
 */
export async function createChallengeTicket(
  proofTable,
  sessionSecret,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (!proofTable || !Array.isArray(proofTable.chunks) || proofTable.chunks.length < CHALLENGE_CHUNK_COUNT) {
    throw new Error('Invalid proofTable: insufficient chunks');
  }
  if (typeof sessionSecret !== 'string' || sessionSecret.length === 0) {
    throw new Error('sessionSecret must be a non-empty string');
  }

  const indices = pickUniqueRandomIndices(proofTable.chunks.length, CHALLENGE_CHUNK_COUNT);
  const nonceBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(nonceBytes);

  const payload = {
    nonce: bytesToHex(nonceBytes),
    iat: nowSec,
    exp: nowSec + CHALLENGE_TTL_SEC,
    expectedSize: proofTable.size,
    chunks: indices.map((i) => {
      const c = proofTable.chunks[i];
      return { index: c.index, offset: c.offset, length: c.length };
    }),
  };

  const b64Payload = toBase64Url(utf8(JSON.stringify(payload)));
  const sig = await hmacSha256(utf8(sessionSecret), utf8(`chal:${b64Payload}`));

  return {
    ticket: `${CHALLENGE_PREFIX}.${b64Payload}.${toBase64Url(sig)}`,
    nonce: payload.nonce,
    expectedSize: payload.expectedSize,
    exp: payload.exp,
    chunks: payload.chunks,
  };
}

/**
 * Compute client-side proof of possession without transmitting file bytes.
 */
export async function computeClientProof(exeBytes, challengeResponse) {
  const bytes = toUint8Array(exeBytes);
  assertPe32Header(bytes);

  if (!challengeResponse || typeof challengeResponse !== 'object') {
    throw new Error('Invalid challenge response');
  }
  if (bytes.length !== challengeResponse.expectedSize) {
    throw new Error(
      `Executable size mismatch: got ${bytes.length} bytes, expected ${challengeResponse.expectedSize} bytes`,
    );
  }
  if (!Array.isArray(challengeResponse.chunks) || challengeResponse.chunks.length === 0) {
    throw new Error('Challenge response contains no chunks');
  }
  if (typeof challengeResponse.nonce !== 'string' || challengeResponse.nonce.length === 0) {
    throw new Error('Challenge response missing nonce');
  }
  if (typeof challengeResponse.ticket !== 'string' || challengeResponse.ticket.length === 0) {
    throw new Error('Challenge response missing ticket');
  }

  for (const c of challengeResponse.chunks) {
    if (
      typeof c.offset !== 'number' ||
      typeof c.length !== 'number' ||
      c.offset < 0 ||
      c.length < 0 ||
      c.offset + c.length > bytes.length
    ) {
      throw new Error(`Challenge chunk out of bounds: offset=${c.offset}, length=${c.length}`);
    }
  }

  const masterHashBytes = await sha256Bytes(bytes);
  const chunkHashes = await Promise.all(
    challengeResponse.chunks.map((c) => sha256Hex(bytes.subarray(c.offset, c.offset + c.length))),
  );
  const msg = `${challengeResponse.nonce}:${chunkHashes.join(':')}:${bytes.length}`;
  const authenticator = toBase64Url(await hmacSha256(masterHashBytes, utf8(msg)));

  return {
    ticket: challengeResponse.ticket,
    size: bytes.length,
    chunkHashes,
    authenticator,
  };
}

/**
 * Verify a client-submitted challenge proof against the server proof table.
 */
export async function verifyChallengeProof(
  proof,
  proofTable,
  sessionSecret,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reason: 'Missing proof object' };
  }
  if (!proofTable || !Array.isArray(proofTable.chunks) || typeof proofTable.masterHash !== 'string') {
    return { ok: false, reason: 'Invalid proof table' };
  }
  if (typeof sessionSecret !== 'string' || sessionSecret.length === 0) {
    return { ok: false, reason: 'Missing session secret' };
  }
  if (typeof proof.ticket !== 'string') {
    return { ok: false, reason: 'Missing ticket' };
  }

  const parts = proof.ticket.split('.');
  if (parts.length !== 3 || parts[0] !== CHALLENGE_PREFIX || !parts[1] || !parts[2]) {
    return { ok: false, reason: 'Malformed ticket' };
  }

  const [, b64Payload, b64Sig] = parts;
  let actualSig;
  try {
    actualSig = fromBase64Url(b64Sig);
  } catch {
    return { ok: false, reason: 'Invalid ticket signature encoding' };
  }

  const expectedSig = await hmacSha256(utf8(sessionSecret), utf8(`chal:${b64Payload}`));
  if (!timingSafeEqual(actualSig, expectedSig)) {
    return { ok: false, reason: 'Invalid ticket signature' };
  }

  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(fromBase64Url(b64Payload)));
  } catch {
    return { ok: false, reason: 'Invalid ticket payload' };
  }

  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'Invalid ticket payload' };
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < nowSec) {
    return { ok: false, reason: 'Challenge ticket expired' };
  }
  if (
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + MAX_CLOCK_SKEW_SEC
  ) {
    return { ok: false, reason: 'Challenge ticket issued in the future' };
  }
  if (typeof payload.nonce !== 'string' || payload.nonce.length === 0) {
    return { ok: false, reason: 'Invalid ticket nonce' };
  }
  if (!Array.isArray(payload.chunks) || payload.chunks.length === 0) {
    return { ok: false, reason: 'Invalid ticket chunks' };
  }

  if (proof.size !== proofTable.size || proof.size !== payload.expectedSize) {
    return { ok: false, reason: 'Size mismatch' };
  }
  if (!Array.isArray(proof.chunkHashes) || proof.chunkHashes.length !== payload.chunks.length) {
    return { ok: false, reason: 'Chunk hash count mismatch' };
  }

  let allChunksValid = true;
  for (let i = 0; i < payload.chunks.length; i++) {
    const reqChunk = payload.chunks[i];
    if (!reqChunk || typeof reqChunk.index !== 'number') {
      return { ok: false, reason: 'Invalid challenge chunk descriptor' };
    }
    const refChunk =
      proofTable.chunks[reqChunk.index]?.index === reqChunk.index
        ? proofTable.chunks[reqChunk.index]
        : proofTable.chunks.find((c) => c.index === reqChunk.index);

    if (!refChunk || refChunk.offset !== reqChunk.offset || refChunk.length !== reqChunk.length) {
      return { ok: false, reason: 'Unknown chunk index in ticket' };
    }

    const submittedHex = proof.chunkHashes[i];
    if (typeof submittedHex !== 'string' || !HEX_SHA256_RE.test(submittedHex)) {
      return { ok: false, reason: 'Invalid chunk hash format' };
    }
    if (!HEX_SHA256_RE.test(refChunk.sha256)) {
      return { ok: false, reason: 'Invalid reference chunk hash' };
    }
    if (!timingSafeEqual(hexToBytes(submittedHex), hexToBytes(refChunk.sha256))) {
      allChunksValid = false;
    }
  }

  if (!allChunksValid) {
    return { ok: false, reason: 'Chunk hash verification failed' };
  }

  if (typeof proof.authenticator !== 'string') {
    return { ok: false, reason: 'Missing authenticator' };
  }

  let actualAuth;
  try {
    actualAuth = fromBase64Url(proof.authenticator);
  } catch {
    return { ok: false, reason: 'Invalid authenticator encoding' };
  }

  const msg = `${payload.nonce}:${proof.chunkHashes.join(':')}:${proof.size}`;
  const expectedAuth = await hmacSha256(hexToBytes(proofTable.masterHash), utf8(msg));
  if (!timingSafeEqual(actualAuth, expectedAuth)) {
    return { ok: false, reason: 'Authenticator verification failed' };
  }

  return { ok: true };
}

/**
 * Create a signed session token bound to the verified executable fingerprint.
 */
export async function createSessionToken(
  proofTable,
  sessionSecret,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (!proofTable || typeof proofTable.masterHash !== 'string') {
    throw new Error('Invalid proofTable');
  }
  if (typeof sessionSecret !== 'string' || sessionSecret.length === 0) {
    throw new Error('sessionSecret must be a non-empty string');
  }

  const payload = {
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC,
    fp: proofTable.masterHash.slice(0, 16),
  };

  const b64Payload = toBase64Url(utf8(JSON.stringify(payload)));
  const sig = await hmacSha256(utf8(sessionSecret), utf8(`sess:${b64Payload}`));
  return `${SESSION_PREFIX}.${b64Payload}.${toBase64Url(sig)}`;
}

/**
 * Verify a signed session token.
 */
export async function verifySessionToken(
  token,
  sessionSecret,
  nowSec = Math.floor(Date.now() / 1000),
) {
  if (typeof token !== 'string' || typeof sessionSecret !== 'string' || sessionSecret.length === 0) {
    return { valid: false };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SESSION_PREFIX || !parts[1] || !parts[2]) {
    return { valid: false };
  }

  const [, b64Payload, b64Sig] = parts;
  let actualSig;
  try {
    actualSig = fromBase64Url(b64Sig);
  } catch {
    return { valid: false };
  }

  const expectedSig = await hmacSha256(utf8(sessionSecret), utf8(`sess:${b64Payload}`));
  if (!timingSafeEqual(actualSig, expectedSig)) {
    return { valid: false };
  }

  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(fromBase64Url(b64Payload)));
  } catch {
    return { valid: false };
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp < nowSec ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + MAX_CLOCK_SKEW_SEC
  ) {
    return { valid: false };
  }

  return { valid: true, payload };
}

/**
 * Format a Set-Cookie header value for the authenticated session token.
 */
export function formatSessionCookie(token, { secure = true, maxAge = SESSION_TTL_SEC } = {}) {
  const name = secure ? '__Host-smac_session' : 'smac_session';
  const attrs = [
    `${name}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Format a Set-Cookie header value that clears the session cookie.
 */
export function formatLogoutCookie({ secure = true } = {}) {
  const name = secure ? '__Host-smac_session' : 'smac_session';
  const attrs = [`${name}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Parse a Cookie header string into a plain object map.
 */
export function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return out;
  }
  const pairs = cookieHeader.split(';');
  for (const part of pairs) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = trimmed.slice(0, eq).trim();
    const rawVal = trimmed.slice(eq + 1).trim();
    if (!rawKey) continue;
    let key = rawKey;
    let val = rawVal;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      key = rawKey;
    }
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      val = rawVal;
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    out[key] = val;
  }
  return out;
}
