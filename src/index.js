import {
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  ENTRY_RET_VA,
  INITIAL_WASM_PAGES,
  MAX_WASM_PAGES,
  STACK_INIT_ESP,
} from './memory_layout.js';
import { mapPE32IntoMemory, parsePE32 } from './pe32.js';
import { compileCFGToWasm } from './wasm_codegen.js';
import { Win32Runtime } from './win32_runtime.js';
import { execX87, initFpu } from './x87_fpu.js';
import { execOneInstruction } from './x86_interp.js';
import { decodeInstruction, recoverCFG } from './x86_decoder.js';
import { WasmJitEngine } from './jit_engine.js';
import {
  createPlayMovieHook,
  matchesSmacPlayMovieSignature,
  SMAC_MOVIE_SENTINEL_FILES,
  SMAC_PLAY_MOVIE_VA,
} from './cinematics.js';

export * from './memory_layout.js';
export * from './pe32.js';
export * from './x86_decoder.js';
export * from './x87_fpu.js';
export * from './x86_interp.js';
export * from './gdi_font.js';
export * from './jit_engine.js';
export * from './aot_bundle.js';
export * from './save_storage.js';
export * from './cinematics.js';
export * from './touch_input.js';
export * from './wasm_binary.js';
export * from './wasm_codegen.js';
export * from './win32_runtime.js';
export * from './webgl_renderer.js';

/**
 * Transpile a Win32 PE32 binary into a WebAssembly module + annotated WAT + CFG metadata.
 */
export function transpilePE(peBytes, options = {}) {
  const bytes = peBytes instanceof Uint8Array ? peBytes : new Uint8Array(peBytes);
  const pe = parsePE32(bytes);

  // Stage image into scratch memory to perform bounded recursive-descent CFG recovery
  const scratchMem = new Uint8Array(Math.max(16 * 1024 * 1024, (pe.imageBase + pe.sizeOfImage + 0x10000)));
  mapPE32IntoMemory(pe, scratchMem);

  const cfg = recoverCFG(pe, scratchMem, options);
  const compiled = compileCFGToWasm(cfg, options);

  return {
    pe,
    cfg,
    wasmBytes: compiled.wasmBytes,
    watText: compiled.watText,
    watByFunction: compiled.watByFunction,
    stats: {
      ...compiled.stats,
      peSizeBytes: bytes.length,
      importCount: pe.imports.length,
      truncated: cfg.truncated,
    },
    compatReport: pe.compatReport,
  };
}

/**
 * Instantiate a transpiled Win32-in-WASM session with live Win32/DirectDraw/GDI runtime.
 * Pass `{ useJit: true }` to use demand-driven WASM region JIT + `_SELFMOD` interpreter
 * (recommended for large retail executables like `terran.exe`).
 */
export async function createSmacSession(peBytes, options = {}) {
  const bytes = peBytes instanceof Uint8Array ? peBytes : new Uint8Array(peBytes);
  const useJit = !!options.useJit;
  const transpiled = useJit
    ? {
        pe: parsePE32(bytes),
        cfg: null,
        wasmBytes: null,
        watText: '',
        watByFunction: [],
        stats: { peSizeBytes: bytes.length, wasmSizeBytes: 0, blockCount: 0, functionCount: 0, insnCount: 0 },
        compatReport: null,
      }
    : transpilePE(bytes, options);
  if (useJit) transpiled.compatReport = transpiled.pe.compatReport;

  const memory = new WebAssembly.Memory({ initial: INITIAL_WASM_PAGES, maximum: MAX_WASM_PAGES });

  let latestFrame = null;
  const runtime = new Win32Runtime({
    memory,
    pe: transpiled.pe,
    fsProvider: options.fsProvider,
    onPresent: (frame) => {
      latestFrame = frame;
      if (options.onPresent) options.onPresent(frame, runtime.u8);
    },
    onDebugPrint: options.onDebugPrint,
    onVfsWrite: options.onVfsWrite,
    onVfsDelete: options.onVfsDelete,
    traceEnabled: options.traceEnabled !== false,
  });

  if (options.vfsFiles) {
    for (const [name, content] of Object.entries(options.vfsFiles)) {
      if (typeof content === 'string') runtime.setVfsText(name, content);
      else runtime.setVfsFile(name, content);
    }
  }

  let instance = null;
  let jitEngine = null;

  if (useJit) {
    const hooks = new Map();
    if (options.hooks instanceof Map) {
      for (const [va, fn] of options.hooks.entries()) hooks.set(va >>> 0, fn);
    } else if (options.hooks && typeof options.hooks === 'object') {
      for (const [va, fn] of Object.entries(options.hooks)) hooks.set(Number(va) >>> 0, fn);
    }

    // Install SMAC PlayMovie hook when caller supplies onPlayMovie and signature matches retail terran.exe
    if (typeof options.onPlayMovie === 'function') {
      const probeMem = new Uint8Array(transpiled.pe.imageBase + transpiled.pe.sizeOfImage + 0x10000);
      mapPE32IntoMemory(transpiled.pe, probeMem);
      if (matchesSmacPlayMovieSignature(transpiled.pe, probeMem)) {
        hooks.set(SMAC_PLAY_MOVIE_VA, createPlayMovieHook(options.onPlayMovie));
        for (const sentinel of SMAC_MOVIE_SENTINEL_FILES) {
          if (!runtime.vfs.has(runtime.normalizeVfsName(sentinel))) {
            runtime.setVfsFile(sentinel, new Uint8Array([1]));
          }
        }
      }
    }

    jitEngine = new WasmJitEngine({
      pe: transpiled.pe,
      memory,
      runtime,
      maxRegionBlocks: options.maxRegionBlocks || 768,
      hooks,
    });
    if (Array.isArray(options.precompiledBundles)) {
      for (const bundle of options.precompiledBundles) {
        if (bundle && bundle.length) jitEngine.loadPrecompiledBundle(bundle);
      }
    }
    runtime.attachExecutionEngine(jitEngine);
  } else {
    const wasmModule = await WebAssembly.compile(transpiled.wasmBytes);
    instance = await WebAssembly.instantiate(wasmModule, {
      env: {
        memory,
        win32_thunk: (thunkVa) => runtime.dispatchThunk(thunkVa >>> 0),
        x87_exec: (va) => {
          const u8 = new Uint8Array(memory.buffer);
          const insn = decodeInstruction(u8, va >>> 0, transpiled.pe.importsByIatVa);
          if (insn.op === 'X87') execX87(memory, insn);
          return 0;
        },
        interp_one: (va) => execOneInstruction(memory, va >>> 0, transpiled.pe.importsByIatVa),
      },
    });
    runtime.attachWasmExports(instance.exports);
  }

  const initGuestState = () => {
    // Clear CPU state and initialize PE32 sections, IAT, TEB, FPU, and stack
    const u8 = new Uint8Array(memory.buffer);
    u8.fill(0, CPU_STATE_ADDR, CPU_STATE_ADDR + 0x40);
    mapPE32IntoMemory(transpiled.pe, u8);
    initFpu(memory);
    if (jitEngine) jitEngine.reset();

    const dv = new DataView(memory.buffer);
    // Push ENTRY_RET_VA as sentinel return address for WinMain
    const initEsp = STACK_INIT_ESP >>> 0;
    dv.setUint32(initEsp, ENTRY_RET_VA, true);

    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, initEsp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBP, initEsp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, transpiled.pe.entryPointVa >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, 0x00000202, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    latestFrame = null;
  };

  initGuestState();

  const getRegisters = () => {
    const dv = new DataView(memory.buffer);
    return {
      eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true),
      ecx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true),
      edx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDX, true),
      ebx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EBX, true),
      esp: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ESP, true),
      ebp: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EBP, true),
      esi: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ESI, true),
      edi: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDI, true),
      eip: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EIP, true),
      eflags: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true),
      status: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, true),
      blocksExecuted: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED, true),
      instsExecuted: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED, true),
      exitCode: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EXIT_CODE, true),
      lastFaultVa: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA, true),
    };
  };

  const runSlice = (maxBlocks = 2000000, deadlineMs = 0) => {
    runtime.lastYieldReason = null;
    const u32 = runtime.u32;
    const iStatus = (CPU_STATE_ADDR + CPU_OFF.STATUS) >>> 2;
    if (u32[iStatus] === CPU_STATUS.YIELD_FRAME) {
      u32[iStatus] = CPU_STATUS.RUNNING;
    }
    if (jitEngine) return jitEngine.runSlice(maxBlocks | 0, deadlineMs);
    return instance.exports.run_slice(maxBlocks | 0);
  };

  const runFrame = (maxBlocks = 2000000, deadlineMs = 0) => {
    runtime.tickTimers();
    return runSlice(maxBlocks, deadlineMs);
  };

  const stepBlock = () => runSlice(1);

  return {
    transpiled,
    memory,
    runtime,
    instance,
    jitEngine,
    runSlice,
    runFrame,
    stepBlock,
    reset: initGuestState,
    getRegisters,
    getLatestFrame: () => latestFrame,
    getMemoryU8: () => runtime.u8,
  };
}
