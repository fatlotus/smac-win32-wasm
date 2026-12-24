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
import { compileCFGToWasm } from './wasm_codegen.js';
import { execX87 } from './x87_fpu.js';
import { decodeInstruction, recoverCFG } from './x86_decoder.js';
import { execOneInstruction } from './x86_interp.js';

/**
 * Demand-driven WASM region JIT + `_SELFMOD` interpreter engine.
 * Compiles contiguous basic-block regions on first entry using the shared linear memory
 * and dispatches writable executable sections (e.g. `_SELFMOD`) through `execOneInstruction`.
 */
export class WasmJitEngine {
  constructor({ pe, memory, runtime, maxRegionBlocks = 192 }) {
    this.pe = pe;
    this.memory = memory;
    this.runtime = runtime;
    this.maxRegionBlocks = maxRegionBlocks;

    this.dirCursor = BLOCK_DIR_ADDR;
    this.blockToRegion = new Map();
    this.regions = [];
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
      compiledBlocks: 0,
      compiledInsns: 0,
      wasmBytesTotal: 0,
      selfModSteps: 0,
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };

    // Cached imports object shared by all compiled regions
    this.wasmImports = {
      env: {
        memory: this.memory,
        win32_thunk: (thunkVa) => this.runtime.dispatchThunk(thunkVa >>> 0),
        x87_exec: (va) => {
          this.stats.x87Calls++;
          const u8 = new Uint8Array(this.memory.buffer);
          const insn = decodeInstruction(u8, va >>> 0, this.pe.importsByIatVa);
          if (insn.op === 'X87') execX87(this.memory, insn);
          return 0;
        },
        interp_one: (va) => {
          this.stats.interpCalls++;
          return execOneInstruction(this.memory, va >>> 0, this.pe.importsByIatVa);
        },
      },
    };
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

  compileRegion(entryVa) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const u8 = new Uint8Array(this.memory.buffer);
    const cfg = recoverCFG(this.pe, u8, {
      entryRoots: [entryVa >>> 0],
      maxBlocks: this.maxRegionBlocks,
      skipCallbackScan: true,
      excludeWritable: true,
    });
    if (!cfg.blocks.length) return null;

    const dirBytes = Math.max(12, cfg.blocks.length * 12);
    const blockDirAddr = this._allocBlockDir(dirBytes);
    const compiled = compileCFGToWasm(cfg, { blockDirAddr });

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
    };
    this.regions.push(region);
    for (const blk of cfg.blocks) {
      const startVa = blk.startVa >>> 0;
      if (!this.blockToRegion.has(startVa)) {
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
   * Execute guest code up to `maxBlocks` basic blocks / interpreter steps.
   * Returns CPU_STATUS code.
   */
  runSlice(maxBlocks = 2000000) {
    let budget = maxBlocks | 0;
    let dv = new DataView(this.memory.buffer);
    let status = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, true);

    while (status === CPU_STATUS.RUNNING && budget > 0) {
      const eip = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EIP, true);

      // Sentinel returns
      if (eip === CALLBACK_RET_VA) {
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.CALLBACK_DONE, true);
        return CPU_STATUS.CALLBACK_DONE;
      }
      if (eip === ENTRY_RET_VA) {
        const eax = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true);
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EXIT_CODE, eax, true);
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.HALTED, true);
        return CPU_STATUS.HALTED;
      }

      // Win32 / COM thunk space
      if (eip >= THUNK_BASE && eip < THUNK_END) {
        status = this.runtime.dispatchThunk(eip);
        dv = new DataView(this.memory.buffer);
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, status, true);
        budget--;
        continue;
      }

      // Writable executable sections (_SELFMOD) -> execute via interpreter
      if (this.isWritableExecVa(eip)) {
        let cur = eip;
        while (status === CPU_STATUS.RUNNING && budget > 0 && this.isWritableExecVa(cur)) {
          cur = execOneInstruction(this.memory, cur, this.pe.importsByIatVa);
          dv = new DataView(this.memory.buffer);
          this.stats.selfModSteps++;
          budget--;
          status = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, true);
          if (cur === CALLBACK_RET_VA || cur === ENTRY_RET_VA || (cur >= THUNK_BASE && cur < THUNK_END)) {
            break;
          }
        }
        continue;
      }

      // Existing compiled WASM region?
      let region = this.blockToRegion.get(eip);
      if (!region) {
        if (!this.isExecutableVa(eip)) {
          dv.setUint32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA, eip, true);
          dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.UNMAPPED_EIP, true);
          return CPU_STATUS.UNMAPPED_EIP;
        }
        region = this.compileRegion(eip);
        dv = new DataView(this.memory.buffer);
        if (!region) {
          // Single-step interpreter fallback if region compilation failed
          execOneInstruction(this.memory, eip, this.pe.importsByIatVa);
          dv = new DataView(this.memory.buffer);
          budget--;
          status = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, true);
          continue;
        }
      }

      this.stats.regionDispatches++;
      const blocksBefore = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED, true);
      status = region.instance.exports.run_slice(budget);
      dv = new DataView(this.memory.buffer);
      const blocksAfter = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED, true);
      const consumed = (blocksAfter - blocksBefore) >>> 0;
      budget -= consumed > 0 ? consumed : 1;

      if (status === CPU_STATUS.UNMAPPED_EIP) {
        const nextEip = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EIP, true);
        if (this.isExecutableVa(nextEip) || nextEip === CALLBACK_RET_VA || nextEip === ENTRY_RET_VA || (nextEip >= THUNK_BASE && nextEip < THUNK_END)) {
          // Cross-region transfer: clear fault and keep dispatching!
          status = CPU_STATUS.RUNNING;
          dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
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
    this.regions = [];
    this.stats = {
      compiledRegions: 0,
      compiledBlocks: 0,
      compiledInsns: 0,
      wasmBytesTotal: 0,
      selfModSteps: 0,
      x87Calls: 0,
      interpCalls: 0,
      regionDispatches: 0,
      compileErrors: 0,
      totalCompileMs: 0,
    };
  }
}
