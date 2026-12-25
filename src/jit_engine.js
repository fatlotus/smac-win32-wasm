import {
  BLOCK_DIR_ADDR,
  BLOCK_DIR_POOL_END,
  CALLBACK_RET_VA,
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  ENTRY_RET_VA,
  THUNK_BASE,
  THUNK_END,
} from './memory_layout.js';
import { parsePrecompiledBundle } from './aot_bundle.js';
import { compileCFGToWasm } from './wasm_codegen.js';
import { execX87 } from './x87_fpu.js';
import { decodeInstruction, recoverCFG } from './x86_decoder.js';
import { execOneInstruction } from './x86_interp.js';

/**
 * Demand-driven WASM region JIT + precompiled SWPK loader + `_SELFMOD` interpreter engine.
 */
export class WasmJitEngine {
  constructor({ pe, memory, runtime, maxRegionBlocks = 768, hooks = null, hookVas = null }) {
    this.pe = pe;
    this.memory = memory;
    this._buf = null;
    this._u8 = null;
    this._dv = null;
    this._u32 = null;
    this.runtime = runtime;
    this.maxRegionBlocks = maxRegionBlocks;
    this.decodedCache = new Map();

    this.hooks = new Map();
    if (hooks instanceof Map) {
      for (const [va, fn] of hooks.entries()) this.hooks.set(va >>> 0, fn);
    } else if (hooks && typeof hooks === 'object') {
      for (const [va, fn] of Object.entries(hooks)) this.hooks.set(Number(va) >>> 0, fn);
    }
    this.hookVas = new Set(this.hooks.keys());
    if (hookVas) {
      for (const va of hookVas) this.hookVas.add(va >>> 0);
    }

    this.dirCursor = BLOCK_DIR_ADDR;
    this.blockToRegion = new Map();
    this.regions = [];
    this.precompiledRegions = [];
    this.crossEdgeCounts = new Map();
    this.regionHotTargets = new Map();
    this.pendingSuperRegions = [];
    this.superRegionsCompiled = 0;
    this.maxSuperRegions = 24;
    this.coalescedRootKeys = new Set();
    this._superRegionInFlight = 0;
    this._aotPrecompileCursor = 0;
    this._aotPrecompileInFlight = 0;
    this.selfModCache = new Map();
    this.selfModSeenHashes = new Map();
    this.selfModBlockMap = new Map();
    this.selfModMaxEntries = 32;
    this.selfModMaxMutations = 16;
    this.execSections = pe.sections
      .filter((s) => s.isExecutable && Math.max(s.virtualSize, s.rawSize) > 0)
      .map((s) => ({
        startVa: s.va >>> 0,
        endVa: (s.va + Math.max(s.virtualSize, s.rawSize)) >>> 0,
        name: s.name,
      }));
    this.writableExecSections = pe.sections
      .filter((s) => s.isExecutable && s.isWritable && Math.max(s.virtualSize, s.rawSize) > 0)
      .map((s) => ({
        startVa: s.va >>> 0,
        endVa: (s.va + Math.max(s.virtualSize, s.rawSize)) >>> 0,
        name: s.name,
      }));

    this.stats = {
      compiledRegions: 0,
      superRegionsCompiled: 0,
      compiledBlocks: 0,
      compiledInsns: 0,
      wasmBytesTotal: 0,
      precompiledRegionsLoaded: 0,
      precompiledHits: 0,
      precompiledInstantiations: 0,
      hookCalls: 0,
      selfModSteps: 0,
      selfModRegionsCompiled: 0,
      selfModHits: 0,
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };

    const interpCacheArg = { insn: null, u8: null, dv: null };
    this._interpCacheArg = interpCacheArg;

    // Cached imports object shared by all compiled regions
    this.wasmImports = {
      env: {
        memory: this.memory,
        win32_thunk: (thunkVa) => this.runtime.dispatchThunk(thunkVa >>> 0),
        x87_exec: (va) => {
          this.stats.x87Calls++;
          const u = va >>> 0;
          this._syncViews();
          let insn = this.decodedCache.get(u);
          if (!insn) {
            insn = decodeInstruction(this._u8, u, this.pe.importsByIatVa);
            if (!this.isWritableExecVa(u)) this.decodedCache.set(u, insn);
          }
          if (insn.op === 'X87') execX87(this.memory, insn, this._dv);
          return 0;
        },
        interp_one: (va) => {
          this.stats.interpCalls++;
          const u = va >>> 0;
          this._syncViews();
          const isWritable = this.isWritableExecVa(u);
          let insn = isWritable ? null : this.decodedCache.get(u);
          if (!insn) {
            insn = decodeInstruction(this._u8, u, this.pe.importsByIatVa);
            if (!isWritable) this.decodedCache.set(u, insn);
          }
          interpCacheArg.insn = insn;
          interpCacheArg.u8 = this._u8;
          interpCacheArg.dv = this._dv;
          return execOneInstruction(this.memory, u, this.pe.importsByIatVa, interpCacheArg);
        },
      },
    };
  }

  _syncViews() {
    const buf = this.memory.buffer;
    if (this._buf !== buf) {
      this._buf = buf;
      this._u8 = new Uint8Array(buf);
      this._dv = new DataView(buf);
      this._u32 = new Uint32Array(buf);
    }
  }

  registerHook(va, fn) {
    const v = va >>> 0;
    this.hooks.set(v, fn);
    this.hookVas.add(v);
  }

  isExecutableVa(va) {
    const v = va >>> 0;
    for (const s of this.execSections) {
      if (v >= s.startVa && v < s.endVa) return true;
    }
    return false;
  }

  _getWritableExecSection(va) {
    const v = va >>> 0;
    for (let i = 0; i < this.writableExecSections.length; i++) {
      const s = this.writableExecSections[i];
      if (v >= s.startVa && v < s.endVa) return s;
    }
    return null;
  }

  isWritableExecVa(va) {
    return this._getWritableExecSection(va) !== null;
  }

  _hashMemoryRange(startVa, byteLen) {
    const start = startVa >>> 0;
    const end = (start + (byteLen >>> 0)) >>> 0;
    const u8 = this._u8;
    const u32 = this._u32;
    let h = 2166136261 >>> 0;
    if ((start & 3) === 0 && (end & 3) === 0) {
      const w0 = start >>> 2;
      const w1 = end >>> 2;
      for (let i = w0; i < w1; i++) {
        h = Math.imul(h ^ u32[i], 16777619) >>> 0;
      }
      return h;
    }
    for (let i = start; i < end; i++) {
      h = Math.imul(h ^ u8[i], 16777619) >>> 0;
    }
    return h;
  }

  _snapshotMatches(snapStart, snapshot) {
    const start = snapStart >>> 0;
    const len = snapshot.length;
    const u8 = this._u8;
    if (start + len > u8.length) return false;
    if ((start & 3) === 0 && (snapshot.byteOffset & 3) === 0) {
      const wCount = len >>> 2;
      const u32Mem = this._u32;
      const w0 = start >>> 2;
      const u32Snap = new Uint32Array(snapshot.buffer, snapshot.byteOffset, wCount);
      for (let i = 0; i < wCount; i++) {
        if (u32Mem[w0 + i] !== u32Snap[i]) return false;
      }
      for (let i = wCount << 2; i < len; i++) {
        if (u8[start + i] !== snapshot[i]) return false;
      }
      return true;
    }
    for (let i = 0; i < len; i++) {
      if (u8[start + i] !== snapshot[i]) return false;
    }
    return true;
  }

  _allocBlockDir(byteSize) {
    const aligned = (byteSize + 15) & ~15;
    if (this.dirCursor + aligned <= BLOCK_DIR_POOL_END) {
      const addr = this.dirCursor;
      this.dirCursor += aligned;
      return addr >>> 0;
    }
    return this.runtime.alloc(aligned, 16) >>> 0;
  }

  /**
   * Load a binary SWPK v1 precompiled WASM region bundle.
   * Regions are instantiated lazily on first execution to keep startup fast and memory low.
   */
  loadPrecompiledBundle(bundleBytes) {
    const parsed = parsePrecompiledBundle(bundleBytes);
    for (const r of parsed.regions) {
      const region = {
        id: this.regions.length,
        entryVa: r.entryVa >>> 0,
        blockDirAddr: r.blockDirAddr >>> 0,
        blockCount: r.blockCount >>> 0,
        insnCount: r.insnCount >>> 0,
        wasmSizeBytes: r.wasmBytes.length,
        wasmBytes: r.wasmBytes,
        module: null,
        blockStartVas: r.blockStartVas,
        instance: null,
        precompiled: true,
      };
      this.regions.push(region);
      this.precompiledRegions.push(region);
      for (let i = 0; i < r.blockStartVas.length; i++) {
        const startVa = r.blockStartVas[i] >>> 0;
        if (!this.hookVas.has(startVa) && !this.blockToRegion.has(startVa)) {
          this.blockToRegion.set(startVa, region);
        }
      }
      this.stats.precompiledRegionsLoaded++;
      this.stats.wasmBytesTotal += r.wasmBytes.length;
    }
    return parsed;
  }

  _evictPrecompiledRegion(region) {
    if (!region) return;
    region.failed = true;
    region.wasmBytes = null;
    region.module = null;
    region.instance = null;
    if (region.blockStartVas) {
      for (let i = 0; i < region.blockStartVas.length; i++) {
        const va = region.blockStartVas[i] >>> 0;
        if (this.blockToRegion.get(va) === region) {
          this.blockToRegion.delete(va);
        }
      }
    }
  }

  /**
   * Asynchronously precompile a small batch of uncompiled AOT SWPK regions off the hot path.
   * Returns true if more regions remain within `maxPrecompile`, false once done.
   */
  precompileNextAotBatch(batchSize = 6, maxPrecompile = Infinity) {
    const limit = Math.min(this.precompiledRegions.length, maxPrecompile);
    if (this._aotPrecompileCursor >= limit) return false;
    if (typeof WebAssembly?.compile !== 'function') return false;
    let started = 0;
    while (this._aotPrecompileCursor < limit && started < batchSize) {
      const region = this.precompiledRegions[this._aotPrecompileCursor++];
      if (!region || region.module || region.instance || !region.wasmBytes) continue;
      const bytes = region.wasmBytes;
      this._aotPrecompileInFlight++;
      started++;
      WebAssembly.compile(bytes).then((mod) => {
        if (!region.instance) {
          region.module = mod;
          region.wasmBytes = null;
        }
      }).catch(() => {
        // Fallback to sync compile on demand
      }).finally(() => {
        this._aotPrecompileInFlight--;
      });
    }
    return this._aotPrecompileCursor < limit;
  }

  /**
   * Asynchronously compile (and optionally instantiate) all loaded SWPK AOT regions
   * with bounded concurrency to eliminate main-thread stalls during gameplay.
   */
  async preparePrecompiledRegions({ instantiate = true, concurrency = 8, maxRegions = Infinity, onProgress = null } = {}) {
    const limit = Math.min(this.precompiledRegions.length, maxRegions);
    const total = limit;
    if (total === 0) return 0;
    let cursor = 0;
    let done = 0;
    const workerCount = Math.max(1, Math.min(concurrency | 0, total));
    const worker = async () => {
      while (cursor < limit) {
        const idx = cursor++;
        const region = this.precompiledRegions[idx];
        if (!region) {
          done++;
          if (onProgress) onProgress(done, total);
          continue;
        }
        try {
          if (!region.module && !region.instance && region.wasmBytes) {
            if (typeof WebAssembly?.compile === 'function') {
              region.module = await WebAssembly.compile(region.wasmBytes);
            } else {
              region.module = new WebAssembly.Module(region.wasmBytes);
            }
            region.wasmBytes = null;
          }
          if (instantiate && region.module && !region.instance) {
            if (typeof WebAssembly?.instantiate === 'function') {
              region.instance = await WebAssembly.instantiate(region.module, this.wasmImports);
            } else {
              region.instance = new WebAssembly.Instance(region.module, this.wasmImports);
            }
            this.stats.precompiledInstantiations++;
          }
        } catch (err) {
          this._evictPrecompiledRegion(region);
          if (this.runtime.onDebugPrint) {
            this.runtime.onDebugPrint(`[AOT] async prepare failed @ 0x${(region.entryVa >>> 0).toString(16)}: ${err.message}`);
          }
        }
        done++;
        if (onProgress) onProgress(done, total);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));
    return done;
  }

  compileSelfModRegion(entryVa, sec) {
    const v = entryVa >>> 0;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._syncViews();
    const cfg = recoverCFG(this.pe, this._u8, {
      entryRoots: [v],
      maxBlocks: this.maxRegionBlocks,
      skipCallbackScan: true,
      excludeWritable: false,
      hookVas: this.hookVas,
    });
    if (!cfg.blocks.length) return null;

    // Only keep blocks inside writable-executable section range for snapshot validation;
    // any cross-section call exits cleanly back to runSlice.
    let minVa = sec.endVa;
    let maxVa = sec.startVa;
    const smBlockVas = [];
    for (let i = 0; i < cfg.blocks.length; i++) {
      const b = cfg.blocks[i];
      const bStart = b.startVa >>> 0;
      const bEnd = b.endVa >>> 0;
      if (bStart >= sec.startVa && bStart < sec.endVa) {
        smBlockVas.push(bStart);
        if (bStart < minVa) minVa = bStart;
        const clampedEnd = Math.min(sec.endVa, bEnd > bStart ? bEnd : bStart + 16);
        if (clampedEnd > maxVa) maxVa = clampedEnd;
      }
    }
    if (smBlockVas.length === 0 || maxVa <= minVa) return null;

    const snapStart = minVa >>> 0;
    const snapLen = ((maxVa >>> 0) - snapStart) >>> 0;
    const snapshot = this._u8.slice(snapStart, snapStart + snapLen);
    const dirBytes = Math.max(12, cfg.blocks.length * 12);
    const blockDirAddr = this._allocBlockDir(dirBytes);
    const compiled = compileCFGToWasm(cfg, {
      blockDirAddr,
      emitWat: false,
      selfModRange: { start: sec.startVa, end: sec.endVa },
    });

    let instance;
    try {
      const mod = new WebAssembly.Module(compiled.wasmBytes);
      instance = new WebAssembly.Instance(mod, this.wasmImports);
    } catch (err) {
      this.stats.compileErrors++;
      if (this.runtime.onDebugPrint) {
        this.runtime.onDebugPrint(`[JIT] _SELFMOD compile failed @ 0x${v.toString(16)}: ${err.message}`);
      }
      return null;
    }

    const secHash = this._hashMemoryRange(sec.startVa, sec.endVa - sec.startVa);
    const cacheKey = `${sec.startVa}:${v}:${secHash}`;
    const region = {
      id: this.regions.length,
      entryVa: v,
      blockDirAddr,
      blockCount: cfg.blocks.length,
      insnCount: cfg.insnCount,
      wasmSizeBytes: compiled.wasmBytes.length,
      instance,
      precompiled: false,
      isSelfMod: true,
      snapshot,
      snapStart,
      snapLen,
      sec,
      smBlockVas,
      cacheKey,
    };
    this.regions.push(region);

    if (this.selfModCache.size >= this.selfModMaxEntries) {
      const oldestKey = this.selfModCache.keys().next().value;
      const old = this.selfModCache.get(oldestKey);
      this.selfModCache.delete(oldestKey);
      if (old) {
        for (let i = 0; i < old.smBlockVas.length; i++) {
          const bva = old.smBlockVas[i];
          if (this.selfModBlockMap.get(bva) === old) this.selfModBlockMap.delete(bva);
        }
      }
    }
    this.selfModCache.set(cacheKey, region);
    for (let i = 0; i < smBlockVas.length; i++) {
      this.selfModBlockMap.set(smBlockVas[i], region);
    }

    const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    this.stats.selfModRegionsCompiled++;
    this.stats.wasmBytesTotal += compiled.wasmBytes.length;
    this.stats.totalCompileMs += dt;
    return region;
  }

  compileSuperRegionAsync(entryVas, maxBlocks = 1536) {
    if (typeof WebAssembly?.compile !== 'function' || this._superRegionInFlight > 0) return false;
    const roots = [];
    const seen = new Set();
    for (let i = 0; i < entryVas.length && roots.length < 16; i++) {
      const va = entryVas[i] >>> 0;
      if (seen.has(va) || this.hookVas.has(va) || !this.isExecutableVa(va) || this.isWritableExecVa(va)) continue;
      seen.add(va);
      roots.push(va);
    }
    if (!roots.length) return false;

    const rootKey = roots.slice().sort((a, b) => a - b).join(',');
    if (this.coalescedRootKeys.has(rootKey)) return false;
    this.coalescedRootKeys.add(rootKey);

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._syncViews();
    const cfg = recoverCFG(this.pe, this._u8, {
      entryRoots: roots,
      maxBlocks,
      skipCallbackScan: true,
      excludeWritable: true,
      hookVas: this.hookVas,
    });
    if (!cfg.blocks.length) return false;

    const dirBytes = Math.max(12, cfg.blocks.length * 12);
    const blockDirAddr = this._allocBlockDir(dirBytes);
    const compiled = compileCFGToWasm(cfg, { blockDirAddr, emitWat: false });
    const blockStartVas = cfg.blocks.map((b) => b.startVa >>> 0);
    const blockCount = cfg.blocks.length;
    const insnCount = cfg.insnCount;
    const wasmBytes = compiled.wasmBytes;

    this._superRegionInFlight++;
    WebAssembly.compile(wasmBytes)
      .then((mod) => WebAssembly.instantiate(mod, this.wasmImports))
      .then((instance) => {
        if (this.superRegionsCompiled >= this.maxSuperRegions) return;
        const region = {
          id: this.regions.length,
          entryVa: roots[0],
          blockDirAddr,
          blockCount,
          insnCount,
          wasmSizeBytes: wasmBytes.length,
          instance,
          precompiled: false,
          isSuper: true,
        };
        this.regions.push(region);
        for (let i = 0; i < blockStartVas.length; i++) {
          const startVa = blockStartVas[i];
          if (!this.hookVas.has(startVa)) {
            this.blockToRegion.set(startVa, region);
          }
        }
        const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        this.superRegionsCompiled++;
        this.stats.superRegionsCompiled++;
        this.stats.compiledRegions++;
        this.stats.compiledBlocks += blockCount;
        this.stats.compiledInsns += insnCount;
        this.stats.wasmBytesTotal += wasmBytes.length;
        this.stats.totalCompileMs += dt;
      })
      .catch((err) => {
        this.stats.compileErrors++;
        if (this.runtime.onDebugPrint) {
          this.runtime.onDebugPrint(`[JIT] async super-region failed @ 0x${roots[0].toString(16)}: ${err.message}`);
        }
      })
      .finally(() => {
        this._superRegionInFlight--;
      });
    return true;
  }

  compileSuperRegion(entryVas, maxBlocks = 1536) {
    const roots = [];
    const seen = new Set();
    for (let i = 0; i < entryVas.length && roots.length < 16; i++) {
      const va = entryVas[i] >>> 0;
      if (seen.has(va) || this.hookVas.has(va) || !this.isExecutableVa(va) || this.isWritableExecVa(va)) continue;
      seen.add(va);
      roots.push(va);
    }
    if (!roots.length) return null;

    const rootKey = roots.slice().sort((a, b) => a - b).join(',');
    if (this.coalescedRootKeys.has(rootKey)) return null;
    this.coalescedRootKeys.add(rootKey);

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._syncViews();
    const cfg = recoverCFG(this.pe, this._u8, {
      entryRoots: roots,
      maxBlocks,
      skipCallbackScan: true,
      excludeWritable: true,
      hookVas: this.hookVas,
    });
    if (!cfg.blocks.length) return null;

    const dirBytes = Math.max(12, cfg.blocks.length * 12);
    const blockDirAddr = this._allocBlockDir(dirBytes);
    const compiled = compileCFGToWasm(cfg, { blockDirAddr, emitWat: false });

    let instance;
    try {
      const mod = new WebAssembly.Module(compiled.wasmBytes);
      instance = new WebAssembly.Instance(mod, this.wasmImports);
    } catch (err) {
      this.stats.compileErrors++;
      if (this.runtime.onDebugPrint) {
        this.runtime.onDebugPrint(`[JIT] super-region compile failed @ 0x${roots[0].toString(16)}: ${err.message}`);
      }
      return null;
    }

    const region = {
      id: this.regions.length,
      entryVa: roots[0],
      blockDirAddr,
      blockCount: cfg.blocks.length,
      insnCount: cfg.insnCount,
      wasmSizeBytes: compiled.wasmBytes.length,
      instance,
      precompiled: false,
      isSuper: true,
    };
    this.regions.push(region);
    for (let i = 0; i < cfg.blocks.length; i++) {
      const startVa = cfg.blocks[i].startVa >>> 0;
      if (!this.hookVas.has(startVa)) {
        this.blockToRegion.set(startVa, region);
      }
    }

    const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    this.superRegionsCompiled++;
    this.stats.superRegionsCompiled++;
    this.stats.compiledRegions++;
    this.stats.compiledBlocks += cfg.blocks.length;
    this.stats.compiledInsns += cfg.insnCount;
    this.stats.wasmBytesTotal += compiled.wasmBytes.length;
    this.stats.totalCompileMs += dt;
    return region;
  }

  compileRegion(entryVa) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._syncViews();
    const cfg = recoverCFG(this.pe, this._u8, {
      entryRoots: [entryVa >>> 0],
      maxBlocks: this.maxRegionBlocks,
      skipCallbackScan: true,
      excludeWritable: true,
      hookVas: this.hookVas,
    });
    if (!cfg.blocks.length) return null;

    const dirBytes = Math.max(12, cfg.blocks.length * 12);
    const blockDirAddr = this._allocBlockDir(dirBytes);
    const compiled = compileCFGToWasm(cfg, { blockDirAddr, emitWat: false });

    let instance;
    try {
      const mod = new WebAssembly.Module(compiled.wasmBytes);
      instance = new WebAssembly.Instance(mod, this.wasmImports);
    } catch (err) {
      this.stats.compileErrors++;
      if (this.runtime.onDebugPrint) {
        this.runtime.onDebugPrint(`[JIT] compile failed @ 0x${(entryVa >>> 0).toString(16)}: ${err.message}`);
      }
      return null;
    }

    const region = {
      id: this.regions.length,
      entryVa: entryVa >>> 0,
      blockDirAddr,
      blockCount: cfg.blocks.length,
      insnCount: cfg.insnCount,
      wasmSizeBytes: compiled.wasmBytes.length,
      instance,
      precompiled: false,
    };
    this.regions.push(region);
    for (const blk of cfg.blocks) {
      const startVa = blk.startVa >>> 0;
      if (!this.hookVas.has(startVa) && !this.blockToRegion.has(startVa)) {
        this.blockToRegion.set(startVa, region);
      }
    }

    const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    this.stats.compiledRegions++;
    this.stats.compiledBlocks += cfg.blocks.length;
    this.stats.compiledInsns += cfg.insnCount;
    this.stats.wasmBytesTotal += compiled.wasmBytes.length;
    this.stats.totalCompileMs += dt;
    return region;
  }

  /**
   * Execute guest code up to `maxBlocks` basic blocks / interpreter steps,
   * optionally stopping cleanly once `performance.now() >= deadlineMs`.
   * Returns CPU_STATUS code.
   */
  runSlice(maxBlocks = 2000000, deadlineMs = 0) {
    let budget = maxBlocks | 0;
    this._syncViews();
    this.runtime.syncFastTime?.();
    const hasDeadline = deadlineMs > 0;
    const nowFn = hasDeadline ? (typeof performance !== 'undefined' ? () => performance.now() : () => Date.now()) : null;
    const cpuBase = CPU_STATE_ADDR >>> 2;
    const iEip = cpuBase + (CPU_OFF.EIP >>> 2);
    const iEax = cpuBase + (CPU_OFF.EAX >>> 2);
    const iStatus = cpuBase + (CPU_OFF.STATUS >>> 2);
    const iExit = cpuBase + (CPU_OFF.EXIT_CODE >>> 2);
    const iFault = cpuBase + (CPU_OFF.LAST_FAULT_VA >>> 2);
    const iBlocks = cpuBase + (CPU_OFF.BLOCKS_EXECUTED >>> 2);

    let status = this._u32[iStatus];
    let dispatchCount = 0;

    while (status === CPU_STATUS.RUNNING && budget > 0) {
      if (hasDeadline && (dispatchCount & 3) === 0 && dispatchCount > 0 && nowFn() >= deadlineMs) {
        break;
      }
      dispatchCount++;

      // Drain queued hot-edge super-region compilation off-thread when using deadlines, or sync otherwise
      if (
        this.pendingSuperRegions.length > 0 &&
        this.superRegionsCompiled < this.maxSuperRegions
      ) {
        if (hasDeadline) {
          if (this._superRegionInFlight === 0) {
            const roots = this.pendingSuperRegions.shift();
            this.compileSuperRegionAsync(roots);
          }
        } else {
          const roots = this.pendingSuperRegions.shift();
          this.compileSuperRegion(roots);
          this._syncViews();
        }
      }

      const eip = this._u32[iEip];

      // Sentinel returns
      if (eip === CALLBACK_RET_VA) {
        this._u32[iStatus] = CPU_STATUS.CALLBACK_DONE;
        return CPU_STATUS.CALLBACK_DONE;
      }
      if (eip === ENTRY_RET_VA) {
        this._u32[iExit] = this._u32[iEax];
        this._u32[iStatus] = CPU_STATUS.HALTED;
        return CPU_STATUS.HALTED;
      }

      // Guest function hooks (e.g. SMAC PlayMovie @ 0x00407080)
      const hookFn = this.hooks.get(eip);
      if (hookFn) {
        this.stats.hookCalls++;
        status = hookFn(this.runtime, this);
        this._syncViews();
        if (status === undefined || status === null) {
          status = this._u32[iStatus];
        } else {
          this._u32[iStatus] = status;
        }
        budget--;
        continue;
      }

      // Win32 / COM thunk space
      if (eip >= THUNK_BASE && eip < THUNK_END) {
        status = this.runtime.dispatchThunk(eip);
        this._syncViews();
        this._u32[iStatus] = status;
        budget--;
        continue;
      }

      // Writable executable sections (_SELFMOD) -> compile to WASM with snapshot & write-watch,
      // falling back to deadline-aware interpreter if thrashing (> selfModMaxMutations)
      const writableSec = this._getWritableExecSection(eip);
      if (writableSec) {
        let smRegion = this.selfModBlockMap.get(eip);
        if (smRegion && !this._snapshotMatches(smRegion.snapStart, smRegion.snapshot)) {
          smRegion = null;
        }
        if (!smRegion) {
          const secHash = this._hashMemoryRange(writableSec.startVa, writableSec.endVa - writableSec.startVa);
          let seenSet = this.selfModSeenHashes.get(eip);
          if (!seenSet) {
            seenSet = new Set();
            this.selfModSeenHashes.set(eip, seenSet);
          }
          seenSet.add(secHash);
          if (seenSet.size <= this.selfModMaxMutations) {
            const cacheKey = `${writableSec.startVa}:${eip}:${secHash}`;
            const cached = this.selfModCache.get(cacheKey);
            if (cached && this._snapshotMatches(cached.snapStart, cached.snapshot)) {
              smRegion = cached;
              for (let i = 0; i < cached.smBlockVas.length; i++) {
                this.selfModBlockMap.set(cached.smBlockVas[i], cached);
              }
            } else {
              smRegion = this.compileSelfModRegion(eip, writableSec);
              this._syncViews();
            }
          }
        }
        if (smRegion) {
          this.stats.selfModHits++;
          this.stats.regionDispatches++;
          const blocksBefore = this._u32[iBlocks];
          const stepBudget = hasDeadline && budget > 131072 ? 131072 : budget;
          status = smRegion.instance.exports.run_slice(stepBudget);
          this._syncViews();
          const blocksAfter = this._u32[iBlocks];
          const consumed = (blocksAfter - blocksBefore) >>> 0;
          budget -= consumed > 0 ? consumed : 1;
          if (status === CPU_STATUS.UNMAPPED_EIP) {
            const nextEip = this._u32[iEip];
            if (
              this.isExecutableVa(nextEip) ||
              this.hooks.has(nextEip) ||
              nextEip === CALLBACK_RET_VA ||
              nextEip === ENTRY_RET_VA ||
              (nextEip >= THUNK_BASE && nextEip < THUNK_END)
            ) {
              status = CPU_STATUS.RUNNING;
              this._u32[iStatus] = CPU_STATUS.RUNNING;
            } else {
              return CPU_STATUS.UNMAPPED_EIP;
            }
          }
          continue;
        }
        let cur = eip;
        let smSteps = 0;
        const interpArg = this._interpCacheArg;
        while (status === CPU_STATUS.RUNNING && budget > 0 && this.isWritableExecVa(cur)) {
          if (hasDeadline && (smSteps & 255) === 0 && smSteps > 0 && nowFn() >= deadlineMs) {
            break;
          }
          interpArg.insn = decodeInstruction(this._u8, cur, this.pe.importsByIatVa);
          interpArg.u8 = this._u8;
          interpArg.dv = this._dv;
          cur = execOneInstruction(this.memory, cur, this.pe.importsByIatVa, interpArg);
          this._syncViews();
          this.stats.selfModSteps++;
          smSteps++;
          budget--;
          status = this._u32[iStatus];
          if (cur === CALLBACK_RET_VA || cur === ENTRY_RET_VA || this.hooks.has(cur) || (cur >= THUNK_BASE && cur < THUNK_END)) {
            break;
          }
        }
        continue;
      }

      // Existing precompiled or JITted WASM region?
      let region = this.blockToRegion.get(eip);
      if (!region) {
        if (!this.isExecutableVa(eip)) {
          this._u32[iFault] = eip;
          this._u32[iStatus] = CPU_STATUS.UNMAPPED_EIP;
          return CPU_STATUS.UNMAPPED_EIP;
        }
        region = this.compileRegion(eip);
        this._syncViews();
        if (!region) {
          execOneInstruction(this.memory, eip, this.pe.importsByIatVa);
          this._syncViews();
          budget--;
          status = this._u32[iStatus];
          continue;
        }
        if (hasDeadline && nowFn() >= deadlineMs) break;
      } else if (region.precompiled && !region.failed) {
        if (!region.instance) {
          try {
            const mod = region.module || new WebAssembly.Module(region.wasmBytes);
            region.module = mod;
            region.wasmBytes = null;
            region.instance = new WebAssembly.Instance(mod, this.wasmImports);
            this.stats.precompiledInstantiations++;
          } catch (err) {
            this.stats.compileErrors++;
            this._evictPrecompiledRegion(region);
            if (this.runtime.onDebugPrint) {
              this.runtime.onDebugPrint(`[AOT] instantiate failed @ 0x${(region.entryVa >>> 0).toString(16)}: ${err.message}`);
            }
            region = this.compileRegion(eip);
            this._syncViews();
            if (!region) {
              execOneInstruction(this.memory, eip, this.pe.importsByIatVa);
              this._syncViews();
              budget--;
              status = this._u32[iStatus];
              continue;
            }
          }
          if (hasDeadline && nowFn() >= deadlineMs) break;
        }
        this.stats.precompiledHits++;
      }

      this.stats.regionDispatches++;
      const blocksBefore = this._u32[iBlocks];
      const stepBudget = hasDeadline && budget > 131072 ? 131072 : budget;
      status = region.instance.exports.run_slice(stepBudget);
      this._syncViews();
      const blocksAfter = this._u32[iBlocks];
      const consumed = (blocksAfter - blocksBefore) >>> 0;
      budget -= consumed > 0 ? consumed : 1;

      if (status === CPU_STATUS.UNMAPPED_EIP) {
        const nextEip = this._u32[iEip];
        if (this.isExecutableVa(nextEip) || this.hooks.has(nextEip) || nextEip === CALLBACK_RET_VA || nextEip === ENTRY_RET_VA || (nextEip >= THUNK_BASE && nextEip < THUNK_END)) {
          status = CPU_STATUS.RUNNING;
          this._u32[iStatus] = CPU_STATUS.RUNNING;

          // Hot cross-region edge tracking & super-region coalescing
          if (this.superRegionsCompiled < this.maxSuperRegions) {
            const nextRegion = this.blockToRegion.get(nextEip);
            if (nextRegion && nextRegion !== region) {
              const edgeKey = region.id * 0x100000 + nextRegion.id;
              const cnt = (this.crossEdgeCounts.get(edgeKey) || 0) + 1;
              this.crossEdgeCounts.set(edgeKey, cnt);
              let hotSet = this.regionHotTargets.get(region.id);
              if (!hotSet) {
                hotSet = new Set();
                this.regionHotTargets.set(region.id, hotSet);
              }
              if (hotSet.size < 8) hotSet.add(nextEip >>> 0);

              const edgeThreshold = hasDeadline ? 512 : 256;
              if (cnt >= edgeThreshold) {
                const clusterIds = new Set([region.id, nextRegion.id]);
                const rootList = [region.entryVa, nextRegion.entryVa, nextEip >>> 0];
                for (const va of hotSet) rootList.push(va);
                const nextHot = this.regionHotTargets.get(nextRegion.id);
                if (nextHot) {
                  for (const va of nextHot) rootList.push(va);
                }
                for (const [ek, ec] of this.crossEdgeCounts.entries()) {
                  if (ec < 32) continue;
                  const srcId = Math.floor(ek / 0x100000);
                  const dstId = ek - srcId * 0x100000;
                  if (clusterIds.has(srcId) || clusterIds.has(dstId)) {
                    const rA = this.regions[srcId];
                    const rB = this.regions[dstId];
                    if (rA) { clusterIds.add(srcId); rootList.push(rA.entryVa); }
                    if (rB) { clusterIds.add(dstId); rootList.push(rB.entryVa); }
                  }
                }
                // Clear edges touching the coalesced cluster so it won't immediately re-trigger
                for (const ek of [...this.crossEdgeCounts.keys()]) {
                  const srcId = Math.floor(ek / 0x100000);
                  const dstId = ek - srcId * 0x100000;
                  if (clusterIds.has(srcId) || clusterIds.has(dstId)) {
                    this.crossEdgeCounts.delete(ek);
                  }
                }
                const uniqueRoots = [...new Set(rootList.map((v) => v >>> 0))].slice(0, 16);
                if (hasDeadline) {
                  if (this._superRegionInFlight === 0) {
                    this.compileSuperRegionAsync(uniqueRoots);
                  } else {
                    this.pendingSuperRegions.push(uniqueRoots);
                  }
                } else {
                  this.compileSuperRegion(uniqueRoots);
                  this._syncViews();
                }
              }
            }
          }
        } else {
          return CPU_STATUS.UNMAPPED_EIP;
        }
      }
    }

    return status;
  }

  reset() {
    this.dirCursor = BLOCK_DIR_ADDR;
    this.blockToRegion.clear();
    this.decodedCache.clear();
    this.crossEdgeCounts.clear();
    this.regionHotTargets.clear();
    this.pendingSuperRegions = [];
    this.superRegionsCompiled = 0;
    this.coalescedRootKeys.clear();
    this._superRegionInFlight = 0;
    this._aotPrecompileCursor = 0;
    this.selfModCache.clear();
    this.selfModSeenHashes.clear();
    this.selfModBlockMap.clear();
    this.regions = [];
    let precompiledWasmBytes = 0;
    for (const r of this.precompiledRegions) {
      if (r.failed) continue;
      r.id = this.regions.length;
      this.regions.push(r);
      precompiledWasmBytes += r.wasmSizeBytes;
      for (let i = 0; i < r.blockStartVas.length; i++) {
        const startVa = r.blockStartVas[i] >>> 0;
        if (!this.hookVas.has(startVa) && !this.blockToRegion.has(startVa)) {
          this.blockToRegion.set(startVa, r);
        }
      }
    }
    this.stats = {
      compiledRegions: 0,
      superRegionsCompiled: 0,
      compiledBlocks: 0,
      compiledInsns: 0,
      wasmBytesTotal: precompiledWasmBytes,
      precompiledRegionsLoaded: this.precompiledRegions.length,
      precompiledHits: 0,
      precompiledInstantiations: this.precompiledRegions.filter((r) => Boolean(r.instance)).length,
      hookCalls: 0,
      selfModSteps: 0,
      selfModRegionsCompiled: 0,
      selfModHits: 0,
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };
  }
}
