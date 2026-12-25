import {
  PRECOMPILED_DIR_ADDR,
  PRECOMPILED_DIR_END,
} from './memory_layout.js';
import { mapPE32IntoMemory, parsePE32 } from './pe32.js';
import { compileCFGToWasm } from './wasm_codegen.js';
import { recoverCFG } from './x86_decoder.js';

export const SWPK_MAGIC = 0x4B505753; // 'SWPK' little-endian
export const SWPK_VERSION = 1;
export const SWPK_HEADER_BYTES = 48;

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function normalizeSha256Bytes(peSha256) {
  if (!peSha256) return new Uint8Array(32);
  if (peSha256 instanceof Uint8Array && peSha256.length === 32) return peSha256;
  if (typeof peSha256 === 'string' && peSha256.length === 64) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = parseInt(peSha256.slice(i * 2, i * 2 + 2), 16) || 0;
    return out;
  }
  return new Uint8Array(32);
}

/**
 * Serialize compiled WASM region descriptors into a compact binary SWPK v1 bundle.
 *
 * Header (48 bytes):
 *   0..3   magic 'SWPK'
 *   4..7   version (u32 LE = 1)
 *   8..11  regionCount (u32 LE)
 *   12..15 dirCursorEnd (u32 LE)
 *   16..47 peSha256 (32 bytes)
 *
 * Per region:
 *   entryVa (u32), blockDirAddr (u32), blockCount (u32), insnCount (u32), wasmLen (u32)
 *   blockStartVas (blockCount * u32)
 *   wasmBytes (wasmLen bytes)
 */
export function serializePrecompiledBundle(regions, { dirCursorEnd = PRECOMPILED_DIR_ADDR, peSha256 = null } = {}) {
  let totalBytes = SWPK_HEADER_BYTES;
  for (const r of regions) {
    totalBytes += 20 + r.blockStartVas.length * 4 + r.wasmBytes.length;
  }

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, SWPK_MAGIC, true);
  dv.setUint32(4, SWPK_VERSION, true);
  dv.setUint32(8, regions.length >>> 0, true);
  dv.setUint32(12, dirCursorEnd >>> 0, true);
  out.set(normalizeSha256Bytes(peSha256), 16);

  let off = SWPK_HEADER_BYTES;
  for (const r of regions) {
    const blockCount = r.blockStartVas.length >>> 0;
    const wasmLen = r.wasmBytes.length >>> 0;
    dv.setUint32(off + 0, r.entryVa >>> 0, true);
    dv.setUint32(off + 4, r.blockDirAddr >>> 0, true);
    dv.setUint32(off + 8, blockCount, true);
    dv.setUint32(off + 12, r.insnCount >>> 0, true);
    dv.setUint32(off + 16, wasmLen, true);
    off += 20;
    for (let i = 0; i < blockCount; i++) {
      dv.setUint32(off, r.blockStartVas[i] >>> 0, true);
      off += 4;
    }
    out.set(r.wasmBytes, off);
    off += wasmLen;
  }

  return out;
}

/**
 * Parse a binary SWPK v1 precompiled WASM region bundle.
 */
export function parsePrecompiledBundle(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length < SWPK_HEADER_BYTES) {
    throw new Error('Invalid SWPK bundle: too short');
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  if (magic !== SWPK_MAGIC || version !== SWPK_VERSION) {
    throw new Error(`Invalid SWPK bundle header (magic=0x${magic.toString(16)}, version=${version})`);
  }

  const regionCount = dv.getUint32(8, true);
  const dirCursorEnd = dv.getUint32(12, true);
  const peSha256 = u8.slice(16, 48);
  const regions = [];
  let off = SWPK_HEADER_BYTES;

  for (let i = 0; i < regionCount; i++) {
    if (off + 20 > u8.length) throw new Error(`Truncated SWPK region header #${i}`);
    const entryVa = dv.getUint32(off + 0, true);
    const blockDirAddr = dv.getUint32(off + 4, true);
    const blockCount = dv.getUint32(off + 8, true);
    const insnCount = dv.getUint32(off + 12, true);
    const wasmLen = dv.getUint32(off + 16, true);
    off += 20;
    const vasBytes = blockCount * 4;
    if (off + vasBytes + wasmLen > u8.length) {
      throw new Error(`Truncated SWPK region payload #${i}`);
    }
    const blockStartVas = new Uint32Array(blockCount);
    for (let b = 0; b < blockCount; b++) {
      blockStartVas[b] = dv.getUint32(off + b * 4, true);
    }
    off += vasBytes;
    const wasmBytes = u8.subarray(off, off + wasmLen);
    off += wasmLen;
    regions.push({
      entryVa,
      blockDirAddr,
      blockCount,
      insnCount,
      blockStartVas,
      wasmBytes,
    });
  }

  return {
    version,
    dirCursorEnd,
    peSha256,
    peSha256Hex: bytesToHex(peSha256),
    regions,
  };
}

/**
 * Scan executable non-writable PE sections for common MSVC function prologues.
 */
export function scanFunctionPrologues(pe, memU8, { maxPrologues = 4000 } = {}) {
  const found = [];
  for (const s of pe.sections) {
    if (!s.isExecutable || s.isWritable) continue;
    const start = s.va >>> 0;
    const end = (s.va + Math.min(s.virtualSize || s.rawSize, s.rawSize || s.virtualSize)) >>> 0;
    for (let va = start; va + 6 < end; va++) {
      const b0 = memU8[va];
      const b1 = memU8[va + 1];
      const b2 = memU8[va + 2];
      // Standard MSVC prologues preceded by alignment padding or ret
      const prev = va > start ? memU8[va - 1] : 0xCC;
      const aligned = prev === 0xCC || prev === 0x90 || prev === 0xC3 || (va & 0xF) === 0;
      if (!aligned) continue;
      if (
        (b0 === 0x55 && b1 === 0x8B && b2 === 0xEC) || // push ebp; mov ebp, esp
        (b0 === 0x6A && b1 === 0xFF && b2 === 0x68) || // SEH push -1; push handler
        (b0 === 0x81 && b1 === 0xEC) ||                // sub esp, imm32
        (b0 === 0x83 && b1 === 0xEC && (prev === 0xCC || prev === 0x90 || prev === 0xC3)) // sub esp, imm8
      ) {
        found.push(va >>> 0);
        if (found.length >= maxPrologues) return found;
      }
    }
  }
  return found;
}

/**
 * Offline AOT precompiler: compiles seed entry VAs (plus optional static prologue sweep)
 * into sharded SWPK v1 binary bundles with non-overlapping block directory addresses
 * inside PRECOMPILED_DIR_ADDR..PRECOMPILED_DIR_END.
 */
export async function buildPrecompiledBundles(peBytes, options = {}) {
  const bytes = peBytes instanceof Uint8Array ? peBytes : new Uint8Array(peBytes);
  const pe = parsePE32(bytes);
  const scratchMem = new Uint8Array(Math.max(16 * 1024 * 1024, pe.imageBase + pe.sizeOfImage + 0x10000));
  mapPE32IntoMemory(pe, scratchMem);

  const maxRegionBlocks = options.maxRegionBlocks ?? 768;
  const maxRawShardBytes = options.maxRawShardBytes ?? 12 * 1024 * 1024;
  const maxTotalRawBytes = options.maxTotalRawBytes ?? 108 * 1024 * 1024;
  const hookVas = options.hookVas
    ? (options.hookVas instanceof Set ? options.hookVas : new Set([...options.hookVas].map((v) => v >>> 0)))
    : new Set();

  let peSha256 = new Uint8Array(32);
  if (globalThis.crypto?.subtle) {
    peSha256 = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  }

  const execRanges = pe.sections
    .filter((s) => s.isExecutable && !s.isWritable && Math.max(s.virtualSize, s.rawSize) > 0)
    .map((s) => ({
      startVa: s.va >>> 0,
      endVa: (s.va + Math.max(s.virtualSize, s.rawSize)) >>> 0,
    }));
  const isExec = (va) => {
    const v = va >>> 0;
    if (hookVas.has(v)) return false;
    return execRanges.some((r) => v >= r.startVa && v < r.endVa);
  };

  const candidates = [];
  const seenCandidates = new Set();
  const pushCandidate = (va) => {
    const v = va >>> 0;
    if (seenCandidates.has(v) || !isExec(v)) return;
    seenCandidates.add(v);
    candidates.push(v);
  };

  for (const va of options.seedEntryVas || []) pushCandidate(va);
  pushCandidate(pe.entryPointVa);
  if (options.sweepPrologues) {
    const defaultMax = options.monolith ? 50000 : 3000;
    for (const va of scanFunctionPrologues(pe, scratchMem, { maxPrologues: options.maxPrologues ?? defaultMax })) {
      pushCandidate(va);
    }
  }

  if (options.monolith) {
    const cfg = recoverCFG(pe, scratchMem, {
      entryRoots: candidates,
      maxBlocks: options.maxTotalBlocks ?? 500000,
      maxDecodedInsns: options.maxDecodedInsns ?? 2500000,
      skipCallbackScan: options.skipCallbackScan !== false,
      excludeWritable: true,
      hookVas,
    });
    if (!cfg.blocks.length) {
      return {
        shards: [],
        stats: {
          shardCount: 0,
          regionCount: 0,
          blockCount: 0,
          insnCount: 0,
          coveredBlocks: 0,
          skippedCandidates: 0,
          totalRawBytes: 0,
          dirCursorEnd: PRECOMPILED_DIR_ADDR,
          peSha256Hex: bytesToHex(peSha256),
        },
      };
    }
    const dirBytes = (Math.max(12, cfg.blocks.length * 12) + 15) & ~15;
    if (PRECOMPILED_DIR_ADDR + dirBytes > PRECOMPILED_DIR_END) {
      throw new Error(`Monolith block directory (${dirBytes} bytes) exceeds PRECOMPILED_DIR pool`);
    }
    const compiled = compileCFGToWasm(cfg, { blockDirAddr: PRECOMPILED_DIR_ADDR, emitWat: false });
    if (options.validate && !WebAssembly.validate(compiled.wasmBytes)) {
      throw new Error('Monolith WASM module failed WebAssembly.validate');
    }
    const blockStartVas = new Uint32Array(cfg.blocks.length);
    for (let i = 0; i < cfg.blocks.length; i++) {
      blockStartVas[i] = cfg.blocks[i].startVa >>> 0;
    }
    const region = {
      entryVa: pe.entryPointVa >>> 0,
      blockDirAddr: PRECOMPILED_DIR_ADDR >>> 0,
      blockCount: cfg.blocks.length,
      insnCount: cfg.insnCount,
      blockStartVas,
      wasmBytes: compiled.wasmBytes,
    };
    const dirCursorEnd = (PRECOMPILED_DIR_ADDR + dirBytes) >>> 0;
    const shard = serializePrecompiledBundle([region], { dirCursorEnd, peSha256 });
    return {
      shards: [shard],
      stats: {
        shardCount: 1,
        regionCount: 1,
        blockCount: cfg.blocks.length,
        insnCount: cfg.insnCount,
        coveredBlocks: cfg.blocks.length,
        skippedCandidates: 0,
        totalRawBytes: shard.length,
        dirCursorEnd,
        peSha256Hex: bytesToHex(peSha256),
      },
    };
  }

  let dirCursor = PRECOMPILED_DIR_ADDR;
  const coveredBlocks = new Set();
  const shards = [];
  let curShard = [];
  let curShardBytes = SWPK_HEADER_BYTES;
  let totalRawBytes = 0;
  let totalBlocks = 0;
  let totalInsns = 0;
  let totalRegions = 0;
  let skipped = 0;

  const flushShard = () => {
    if (!curShard.length) return;
    shards.push(serializePrecompiledBundle(curShard, { dirCursorEnd: dirCursor, peSha256 }));
    curShard = [];
    curShardBytes = SWPK_HEADER_BYTES;
  };

  for (const entryVa of candidates) {
    if (coveredBlocks.has(entryVa)) {
      skipped++;
      continue;
    }
    const cfg = recoverCFG(pe, scratchMem, {
      entryRoots: [entryVa],
      maxBlocks: maxRegionBlocks,
      skipCallbackScan: options.skipCallbackScan !== false,
      excludeWritable: true,
      hookVas,
    });
    if (!cfg.blocks.length) continue;

    const dirBytes = (Math.max(12, cfg.blocks.length * 12) + 15) & ~15;
    if (dirCursor + dirBytes > PRECOMPILED_DIR_END) break;

    const compiled = compileCFGToWasm(cfg, { blockDirAddr: dirCursor, emitWat: false });
    if (options.validate && !WebAssembly.validate(compiled.wasmBytes)) {
      continue;
    }

    const blockStartVas = new Uint32Array(cfg.blocks.length);
    for (let i = 0; i < cfg.blocks.length; i++) {
      const bva = cfg.blocks[i].startVa >>> 0;
      blockStartVas[i] = bva;
      if (!coveredBlocks.has(bva)) coveredBlocks.add(bva);
    }

    const region = {
      entryVa,
      blockDirAddr: dirCursor >>> 0,
      blockCount: cfg.blocks.length,
      insnCount: cfg.insnCount,
      blockStartVas,
      wasmBytes: compiled.wasmBytes,
    };

    const regionBytes = 20 + blockStartVas.length * 4 + compiled.wasmBytes.length;
    if (totalRawBytes + regionBytes > maxTotalRawBytes && totalRegions > 0) break;
    if (curShard.length > 0 && curShardBytes + regionBytes > maxRawShardBytes) {
      flushShard();
    }

    curShard.push(region);
    curShardBytes += regionBytes;
    dirCursor = (dirCursor + dirBytes) >>> 0;
    totalRawBytes += regionBytes;
    totalBlocks += cfg.blocks.length;
    totalInsns += cfg.insnCount;
    totalRegions++;
  }

  flushShard();

  return {
    shards,
    stats: {
      shardCount: shards.length,
      regionCount: totalRegions,
      blockCount: totalBlocks,
      insnCount: totalInsns,
      coveredBlocks: coveredBlocks.size,
      skippedCandidates: skipped,
      totalRawBytes,
      dirCursorEnd: dirCursor,
      peSha256Hex: bytesToHex(peSha256),
    },
  };
}
