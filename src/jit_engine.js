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
    this._aotPrecompileCursor = 0;
    this._aotPrecompileInFlight = 0;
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
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };

    const interpCacheArg = { insn: null, u8: null, dv: null };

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

  isWritableExecVa(va) {
    const v = va >>> 0;
    for (const s of this.writableExecSections) {
      if (v >= s.startVa && v < s.endVa) return true;
    }
    return false;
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

  /**
   * Asynchronously precompile a small batch of uncompiled AOT SWPK regions off the hot path.
   * Returns true if more regions remain within `maxPrecompile`, false once done.
   */
  precompileNextAotBatch(batchSize = 6, maxPrecompile = 400) {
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
      if (hasDeadline && (dispatchCount & 15) === 0 && dispatchCount > 0 && nowFn() >= deadlineMs) {
        break;
      }
      dispatchCount++;

      // Drain queued hot-edge super-region compilation when we have headroom
      if (
        this.pendingSuperRegions.length > 0 &&
        this.superRegionsCompiled < this.maxSuperRegions &&
        (!hasDeadline || (deadlineMs - nowFn()) > 5)
      ) {
        const roots = this.pendingSuperRegions.shift();
        this.compileSuperRegion(roots);
        this._syncViews();
        if (hasDeadline && nowFn() >= deadlineMs) break;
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

      // Writable executable sections (_SELFMOD) -> execute via interpreter
      if (this.isWritableExecVa(eip)) {
        let cur = eip;
        while (status === CPU_STATUS.RUNNING && budget > 0 && this.isWritableExecVa(cur)) {
          cur = execOneInstruction(this.memory, cur, this.pe.importsByIatVa);
          this._syncViews();
          this.stats.selfModSteps++;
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
      } else if (region.precompiled) {
        if (!region.instance) {
          try {
            const mod = region.module || new WebAssembly.Module(region.wasmBytes);
            region.module = mod;
            region.wasmBytes = null;
            region.instance = new WebAssembly.Instance(mod, this.wasmImports);
            this.stats.precompiledInstantiations++;
          } catch (err) {
            this.stats.compileErrors++;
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
      const stepBudget = hasDeadline && budget > 16000 ? 16000 : budget;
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

              if (cnt >= 256) {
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
                if (!hasDeadline || (deadlineMs - nowFn()) > 5) {
                  this.compileSuperRegion(uniqueRoots);
                  this._syncViews();
                  if (hasDeadline && nowFn() >= deadlineMs) break;
                } else {
                  this.pendingSuperRegions.push(uniqueRoots);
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
    this._aotPrecompileCursor = 0;
    this.regions = [];
    let precompiledWasmBytes = 0;
    for (const r of this.precompiledRegions) {
      r.instance = null;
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
      precompiledInstantiations: 0,
      hookCalls: 0,
      selfModSteps: 0,
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };
  }
}
