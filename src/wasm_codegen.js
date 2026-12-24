import {
  BLOCK_DIR_ADDR,
  CALLBACK_RET_VA,
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  ENTRY_RET_VA,
  INITIAL_WASM_PAGES,
  MAX_WASM_PAGES,
  TEB_BASE,
  THUNK_BASE,
  THUNK_END,
} from './memory_layout.js';
import { ByteWriter, OP, VALTYPE, WasmModuleBuilder } from './wasm_binary.js';

function hex32(v) {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

class FuncEmitter {
  constructor() {
    this.w = new ByteWriter(512);
    this.innerDepth = 0;
  }

  op(opcode) { this.w.u8(opcode); return this; }
  u8(v) { this.w.u8(v); return this; }
  i32(v) { this.w.u8(OP.i32_const).sleb(v | 0); return this; }
  i64(v) { this.w.u8(OP.i64_const).sleb64(v); return this; }
  lget(idx) { this.w.u8(OP.local_get).uleb(idx); return this; }
  lset(idx) { this.w.u8(OP.local_set).uleb(idx); return this; }
  ltee(idx) { this.w.u8(OP.local_tee).uleb(idx); return this; }
  call(fnIdx) { this.w.u8(OP.call).uleb(fnIdx); return this; }

  callIndirect(typeIdx) {
    this.w.u8(OP.call_indirect).uleb(typeIdx).u8(0x00);
    return this;
  }

  load32(offset = 0) { this.w.u8(OP.i32_load).uleb(2).uleb(offset >>> 0); return this; }
  load16u(offset = 0) { this.w.u8(OP.i32_load16_u).uleb(1).uleb(offset >>> 0); return this; }
  load8u(offset = 0) { this.w.u8(OP.i32_load8_u).uleb(0).uleb(offset >>> 0); return this; }
  store32(offset = 0) { this.w.u8(OP.i32_store).uleb(2).uleb(offset >>> 0); return this; }
  store16(offset = 0) { this.w.u8(OP.i32_store16).uleb(1).uleb(offset >>> 0); return this; }
  store8(offset = 0) { this.w.u8(OP.i32_store8).uleb(0).uleb(offset >>> 0); return this; }

  block(retType = VALTYPE.void) { this.w.u8(OP.block).u8(retType); this.innerDepth++; return this; }
  loop(retType = VALTYPE.void) { this.w.u8(OP.loop).u8(retType); this.innerDepth++; return this; }
  if_(retType = VALTYPE.void) { this.w.u8(OP.if).u8(retType); this.innerDepth++; return this; }
  else_() { this.w.u8(OP.else); return this; }
  end() { this.w.u8(OP.end); this.innerDepth--; return this; }
  br(d) { this.w.u8(OP.br).uleb(d); return this; }
  brIf(d) { this.w.u8(OP.br_if).uleb(d); return this; }
}

/**
 * Compile a recovered IA-32 CFG into a spec-compliant WASM binary and annotated WAT.
 */
export function compileCFGToWasm(cfg, options = {}) {
  const blockDirAddr = (options.blockDirAddr ?? BLOCK_DIR_ADDR) >>> 0;
  const emitWat = options.emitWat !== false;
  const mod = new WasmModuleBuilder();

  // Imported linear memory, Win32 thunk dispatcher, x87 FPU helper & instruction fallback
  mod.addImportedMemory('env', 'memory', INITIAL_WASM_PAGES, MAX_WASM_PAGES);
  const fnWin32Thunk = mod.addImportedFunc('env', 'win32_thunk', [VALTYPE.i32], [VALTYPE.i32]);
  const fnX87Exec = mod.addImportedFunc('env', 'x87_exec', [VALTYPE.i32], [VALTYPE.i32]);
  const fnInterpOne = mod.addImportedFunc('env', 'interp_one', [VALTYPE.i32], [VALTYPE.i32]);

  // Helper function signatures
  const typeVoidVoid = mod.addType([], []);
  const typeBlockFn = mod.addType([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32]);

  // --- Internal helper functions ---

  // $safe_load32(addr) -> i32
  const fnSafeLoad32 = (() => {
    const e = new FuncEmitter();
    // if addr u>= ((memory.size << 16) - 4) -> record fault? Actually allow 0..memLimit safely
    e.lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(4).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load32(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeLoad16 = (() => {
    const e = new FuncEmitter();
    e.lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(2).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load16u(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeLoad8 = (() => {
    const e = new FuncEmitter();
    e.lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(1).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load8u(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeStore32 = (() => {
    const e = new FuncEmitter();
    e.lget(0).i32(0x100).op(OP.i32_ge_u)
      .lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(4).op(OP.i32_sub).op(OP.i32_le_u)
      .op(OP.i32_and)
      .if_()
      .lget(0).lget(1).store32(0)
      .end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  const fnSafeStore16 = (() => {
    const e = new FuncEmitter();
    e.lget(0).i32(0x100).op(OP.i32_ge_u)
      .lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(2).op(OP.i32_sub).op(OP.i32_le_u)
      .op(OP.i32_and)
      .if_()
      .lget(0).lget(1).store16(0)
      .end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  const fnSafeStore8 = (() => {
    const e = new FuncEmitter();
    e.lget(0).i32(0x100).op(OP.i32_ge_u)
      .lget(0).op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).i32(1).op(OP.i32_sub).op(OP.i32_le_u)
      .op(OP.i32_and)
      .if_()
      .lget(0).lget(1).store8(0)
      .end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  // Emit common Z/S/P + preserve DF suffix for $flags_* helpers
  // param/local: res, old_eflags, cf, of
  const emitCommonZSP = (e, resLocal, oldFlagsLocal, cfExpr, ofExpr, width) => {
    const signShift = width - 1;
    const mask = width === 8 ? 0xFF : width === 16 ? 0xFFFF : -1;
    // (old & 0x400) | cf | (of << 11) | (zf << 6) | (sf << 7) | pf
    e.lget(oldFlagsLocal).i32(0x400).op(OP.i32_and);
    cfExpr();
    e.op(OP.i32_or);
    ofExpr();
    e.i32(11).op(OP.i32_shl).op(OP.i32_or);
    // ZF
    e.lget(resLocal);
    if (width < 32) e.i32(mask).op(OP.i32_and);
    e.op(OP.i32_eqz).i32(6).op(OP.i32_shl).op(OP.i32_or);
    // SF
    e.lget(resLocal).i32(signShift).op(OP.i32_shr_u).i32(1).op(OP.i32_and).i32(7).op(OP.i32_shl).op(OP.i32_or);
    // PF
    e.lget(resLocal).i32(0xFF).op(OP.i32_and).op(OP.i32_popcnt).i32(1).op(OP.i32_and).i32(1).op(OP.i32_xor).i32(2).op(OP.i32_shl).op(OP.i32_or);
  };

  // $flags_add32(a, b, res, old) -> new_eflags
  const fnFlagsAdd32 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(2).lget(0).op(OP.i32_lt_u),
      () => e.lget(0).lget(2).op(OP.i32_xor).lget(1).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(31).op(OP.i32_shr_u),
      32,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_sub32(a, b, res, old) -> new_eflags
  const fnFlagsSub32 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(0).lget(1).op(OP.i32_lt_u),
      () => e.lget(0).lget(1).op(OP.i32_xor).lget(0).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(31).op(OP.i32_shr_u),
      32,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_logic32(res, old) -> new_eflags
  const fnFlagsLogic32 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(e, 0, 1, () => e.i32(0), () => e.i32(0), 32);
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_add8(a, b, res, old)
  const fnFlagsAdd8 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(0).i32(0xFF).op(OP.i32_and).lget(1).i32(0xFF).op(OP.i32_and).op(OP.i32_add).i32(8).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      () => e.lget(0).lget(2).op(OP.i32_xor).lget(1).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(7).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      8,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_sub8(a, b, res, old)
  const fnFlagsSub8 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(0).i32(0xFF).op(OP.i32_and).lget(1).i32(0xFF).op(OP.i32_and).op(OP.i32_lt_u),
      () => e.lget(0).lget(1).op(OP.i32_xor).lget(0).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(7).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      8,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_logic8(res, old)
  const fnFlagsLogic8 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(e, 0, 1, () => e.i32(0), () => e.i32(0), 8);
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_add16(a, b, res, old)
  const fnFlagsAdd16 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(0).i32(0xFFFF).op(OP.i32_and).lget(1).i32(0xFFFF).op(OP.i32_and).op(OP.i32_add).i32(16).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      () => e.lget(0).lget(2).op(OP.i32_xor).lget(1).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(15).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      16,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_sub16(a, b, res, old)
  const fnFlagsSub16 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(
      e, 2, 3,
      () => e.lget(0).i32(0xFFFF).op(OP.i32_and).lget(1).i32(0xFFFF).op(OP.i32_and).op(OP.i32_lt_u),
      () => e.lget(0).lget(1).op(OP.i32_xor).lget(0).lget(2).op(OP.i32_xor).op(OP.i32_and).i32(15).op(OP.i32_shr_u).i32(1).op(OP.i32_and),
      16,
    );
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32, VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $flags_logic16(res, old)
  const fnFlagsLogic16 = (() => {
    const e = new FuncEmitter();
    emitCommonZSP(e, 0, 1, () => e.i32(0), () => e.i32(0), 16);
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  // $check_cc(cc, eflags) -> i32 (0 or 1)
  const fnCheckCC = (() => {
    const e = new FuncEmitter();
    // Locals: 2=cf, 3=zf, 4=sf, 5=pf, 6=of
    e.lget(1).i32(1).op(OP.i32_and).lset(2);
    e.lget(1).i32(6).op(OP.i32_shr_u).i32(1).op(OP.i32_and).lset(3);
    e.lget(1).i32(7).op(OP.i32_shr_u).i32(1).op(OP.i32_and).lset(4);
    e.lget(1).i32(2).op(OP.i32_shr_u).i32(1).op(OP.i32_and).lset(5);
    e.lget(1).i32(11).op(OP.i32_shr_u).i32(1).op(OP.i32_and).lset(6);

    // 16-way nested br_table returning i32
    // Wrap 16 blocks + default
    const depthCount = 16;
    e.block(VALTYPE.i32); // outer result
    for (let i = 0; i < depthCount; i++) e.block(VALTYPE.void);
    e.lget(0).i32(15).op(OP.i32_and);
    e.w.u8(OP.br_table).uleb(16);
    for (let i = 0; i < 16; i++) e.w.uleb(i);
    e.w.uleb(0);

    const retExpr = (emitFn, i) => {
      e.end(); // close block i
      emitFn();
      e.br(depthCount - 1 - i);
    };
    retExpr(() => e.lget(6), 0); // O
    retExpr(() => e.lget(6).i32(1).op(OP.i32_xor), 1); // NO
    retExpr(() => e.lget(2), 2); // B/C
    retExpr(() => e.lget(2).i32(1).op(OP.i32_xor), 3); // AE/NC
    retExpr(() => e.lget(3), 4); // E/Z
    retExpr(() => e.lget(3).i32(1).op(OP.i32_xor), 5); // NE/NZ
    retExpr(() => e.lget(2).lget(3).op(OP.i32_or), 6); // BE
    retExpr(() => e.lget(2).lget(3).op(OP.i32_or).i32(1).op(OP.i32_xor), 7); // A
    retExpr(() => e.lget(4), 8); // S
    retExpr(() => e.lget(4).i32(1).op(OP.i32_xor), 9); // NS
    retExpr(() => e.lget(5), 10); // P
    retExpr(() => e.lget(5).i32(1).op(OP.i32_xor), 11); // NP
    retExpr(() => e.lget(4).lget(6).op(OP.i32_ne), 12); // L
    retExpr(() => e.lget(4).lget(6).op(OP.i32_eq), 13); // GE
    retExpr(() => e.lget(3).lget(4).lget(6).op(OP.i32_ne).op(OP.i32_or), 14); // LE
    retExpr(() => e.lget(3).op(OP.i32_eqz).lget(4).lget(6).op(OP.i32_eq).op(OP.i32_and), 15); // G
    e.end(); // outer result
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32], [[5, VALTYPE.i32]], e.w.toUint8Array());
  })();

  // Emit Block Directory Data Segment sorted by VA:
  // Record: [va: u32, tableFuncIdx: u32, localBlkIdx: u32] (12 bytes each)
  const sortedBlocks = [...cfg.blocks].sort((a, b) => a.startVa - b.startVa);
  const blockDirCount = sortedBlocks.length;
  const firstGuestFuncIdx = mod.numImportedFuncs + mod.functions.length;

  const dirBytes = new Uint8Array(Math.max(12, blockDirCount * 12));
  const dirDv = new DataView(dirBytes.buffer);
  for (let i = 0; i < blockDirCount; i++) {
    const b = sortedBlocks[i];
    dirDv.setUint32(i * 12 + 0, b.startVa >>> 0, true);
    dirDv.setUint32(i * 12 + 4, b.funcId >>> 0, true);
    dirDv.setUint32(i * 12 + 8, b.localIdx >>> 0, true);
  }
  mod.addData(blockDirAddr, dirBytes);

  const FALLBACK_OPS = new Set([
    'PUSHAD', 'POPAD', 'PUSHA', 'POPA',
    'SAHF', 'LAHF', 'ENTER', 'SALC', 'XLAT', 'RDTSC', 'CPUID',
    'LODSB', 'LODSW', 'LODSD',
    'SCASW', 'SCASD',
    'CMPSB', 'CMPSW', 'CMPSD',
    'STOSW', 'MOVSW',
    'SHLD', 'XADD', 'CMPXCHG', 'BSWAP',
  ]);

  // Compile each CFG function chunk + build WAT documentation
  const watByFunction = [];
  const compiledFuncIndices = [];

  // Local indices inside each compiled guest function:
  // Params:
  //   0: $blk
  //   1: $budget
  // Locals:
  //   2..9: $eax, $ecx, $edx, $ebx, $esp, $ebp, $esi, $edi
  //   10: $eip
  //   11: $eflags
  //   12: $tmp0
  //   13: $tmp1
  //   14: $tmp2
  //   15: $addr
  const L_BLK = 0;
  const L_BUDGET = 1;
  const L_REG_BASE = 2; // + 0..7
  const L_EAX = 2, L_ECX = 3, L_EDX = 4, L_EBX = 5, L_ESP = 6, L_EBP = 7, L_ESI = 8, L_EDI = 9;
  const L_EIP = 10;
  const L_EFLAGS = 11;
  const L_TMP0 = 12;
  const L_TMP1 = 13;
  const L_TMP2 = 14;
  const L_ADDR = 15;

  const REG_NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

  for (const fn of cfg.functions) {
    const K = fn.blocks.length;
    const e = new FuncEmitter();
    const watLines = emitWat ? [] : null;
    if (emitWat) {
      watLines.push(`(func $${fn.name} (param $blk i32) (param $budget i32) (result i32)`);
      watLines.push(`  ;; Entry VA ${hex32(fn.entryVa)}, ${K} basic blocks`);
    }

    const emitReloadCpu = () => {
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).load32(0).lset(L_REG_BASE + r);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).load32(0).lset(L_EIP);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).load32(0).lset(L_EFLAGS);
    };

    const emitFlushCpu = () => {
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).lget(L_REG_BASE + r).store32(0);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).lget(L_EIP).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).lget(L_EFLAGS).store32(0);
    };

    // Prologue: load CPU state from CPU_STATE_ADDR
    emitReloadCpu();
    if (emitWat) watLines.push(`  ;; Prologue: load EAX..EDI, EIP, EFLAGS from ${hex32(CPU_STATE_ADDR)}`);

    // Helpers for codegen inside fn
    const emitGetReg32 = (r) => e.lget(L_REG_BASE + r);
    const emitSetReg32 = (r) => e.lset(L_REG_BASE + r);

    const emitGetReg = (r, size) => {
      if (size === 32) {
        emitGetReg32(r);
      } else if (size === 16) {
        emitGetReg32(r).i32(0xFFFF).op(OP.i32_and);
      } else {
        if (r < 4) {
          emitGetReg32(r).i32(0xFF).op(OP.i32_and);
        } else {
          emitGetReg32(r - 4).i32(8).op(OP.i32_shr_u).i32(0xFF).op(OP.i32_and);
        }
      }
    };

    const emitSetRegFromTmp = (r, size, tmpLocal) => {
      if (size === 32) {
        e.lget(tmpLocal).lset(L_REG_BASE + r);
      } else if (size === 16) {
        e.lget(L_REG_BASE + r).i32(0xFFFF0000).op(OP.i32_and)
          .lget(tmpLocal).i32(0xFFFF).op(OP.i32_and)
          .op(OP.i32_or).lset(L_REG_BASE + r);
      } else if (r < 4) {
        e.lget(L_REG_BASE + r).i32(0xFFFFFF00).op(OP.i32_and)
          .lget(tmpLocal).i32(0xFF).op(OP.i32_and)
          .op(OP.i32_or).lset(L_REG_BASE + r);
      } else {
        const baseR = r - 4;
        e.lget(L_REG_BASE + baseR).i32(0xFFFF00FF).op(OP.i32_and)
          .lget(tmpLocal).i32(0xFF).op(OP.i32_and).i32(8).op(OP.i32_shl)
          .op(OP.i32_or).lset(L_REG_BASE + baseR);
      }
    };

    const emitCalcAddr = (m) => {
      let hasTerm = false;
      if (m.fs) {
        e.i32(TEB_BASE);
        hasTerm = true;
      }
      if (m.base >= 0) {
        e.lget(L_REG_BASE + m.base);
        if (hasTerm) e.op(OP.i32_add);
        hasTerm = true;
      }
      if (m.index >= 0) {
        e.lget(L_REG_BASE + m.index);
        if (m.scale > 1) {
          const sh = m.scale === 2 ? 1 : m.scale === 4 ? 2 : 3;
          e.i32(sh).op(OP.i32_shl);
        }
        if (hasTerm) e.op(OP.i32_add);
        hasTerm = true;
      }
      if (m.disp !== 0 || !hasTerm) {
        e.i32(m.disp | 0);
        if (hasTerm) e.op(OP.i32_add);
      }
    };

    const emitReadOp = (op) => {
      if (op.kind === 'reg') {
        emitGetReg(op.reg, op.size);
      } else if (op.kind === 'imm') {
        e.i32(op.val | 0);
      } else if (op.kind === 'mem') {
        emitCalcAddr(op);
        if (op.size === 32) e.call(fnSafeLoad32);
        else if (op.size === 16) e.call(fnSafeLoad16);
        else e.call(fnSafeLoad8);
      }
    };

    const emitWriteMemFromTmp = (m, tmpValLocal) => {
      emitCalcAddr(m);
      e.lget(tmpValLocal);
      if (m.size === 32) e.call(fnSafeStore32);
      else if (m.size === 16) e.call(fnSafeStore16);
      else e.call(fnSafeStore8);
    };

    const emitWriteOpFromTmp = (op, tmpValLocal) => {
      if (op.kind === 'reg') {
        emitSetRegFromTmp(op.reg, op.size, tmpValLocal);
      } else if (op.kind === 'mem') {
        emitWriteMemFromTmp(op, tmpValLocal);
      }
    };

    const emitPush32FromStack = () => {
      // value on WASM stack -> L_TMP0
      e.lset(L_TMP0);
      e.lget(L_ESP).i32(4).op(OP.i32_sub).ltee(L_ESP);
      e.lget(L_TMP0).call(fnSafeStore32);
    };

    const emitPop32ToLocal = (destLocal) => {
      e.lget(L_ESP).call(fnSafeLoad32).lset(destLocal);
      e.lget(L_ESP).i32(4).op(OP.i32_add).lset(L_ESP);
    };

    const emitFlagsAdd = (size) => {
      if (size === 32) e.call(fnFlagsAdd32);
      else if (size === 16) e.call(fnFlagsAdd16);
      else e.call(fnFlagsAdd8);
    };

    const emitFlagsSub = (size) => {
      if (size === 32) e.call(fnFlagsSub32);
      else if (size === 16) e.call(fnFlagsSub16);
      else e.call(fnFlagsSub8);
    };

    const emitFlagsLogic = (size) => {
      if (size === 32) e.call(fnFlagsLogic32);
      else if (size === 16) e.call(fnFlagsLogic16);
      else e.call(fnFlagsLogic8);
    };

    const maskVal = (size) => {
      if (size === 8) e.i32(0xFF).op(OP.i32_and);
      else if (size === 16) e.i32(0xFFFF).op(OP.i32_and);
    };

    // Structured br_table ladder
    e.block(VALTYPE.void); // $exit
    e.loop(VALTYPE.void);  // $dispatch

    // Check $budget <= 0 -> exit
    e.lget(L_BUDGET).i32(0).op(OP.i32_le_s);
    e.if_();
    e.br(1 + 1); // innerDepth=1 (if_), +1 -> $exit
    e.end();

    for (let i = 0; i < K; i++) {
      e.block(VALTYPE.void);
    }
    // $blk dispatch table inside $blk_0
    e.lget(L_BLK);
    e.w.u8(OP.br_table).uleb(K);
    for (let i = 0; i < K; i++) e.w.uleb(i);
    e.w.uleb(K + 1); // default -> $exit (skip all K blocks + $dispatch loop)

    // Emit each basic block body
    for (let i = 0; i < K; i++) {
      e.end(); // lands here when br_table branches to i!
      const savedOuterDepth = e.innerDepth;
      e.innerDepth = 0;
      const blk = fn.blocks[i];
      // Depths when innerDepth === 0 right inside block i:
      const baseDispatchDepth = K - 1 - i;
      const baseExitDepth = K - i;

      if (emitWat) watLines.push(`  ;; --- block_${i} (${hex32(blk.startVa)}..${hex32(blk.endVa)}) ---`);

      // Decrement budget & increment block counter
      e.lget(L_BUDGET).i32(1).op(OP.i32_sub).lset(L_BUDGET);
      e.i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED)
        .i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED).load32(0).i32(1).op(OP.i32_add)
        .store32(0);

      // Increment instruction counter for this block
      e.i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED)
        .i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED).load32(0).i32(blk.insns.length).op(OP.i32_add)
        .store32(0);

      let handledTerminator = false;

      for (const insn of blk.insns) {
        if (emitWat) watLines.push(`  ;; ${hex32(insn.va)}: ${insn.text}`);
        const op = insn.op;
        const ops = insn.ops;

        if (op === 'NOP') {
          e.op(OP.nop);
        } else if (op === 'MOV') {
          emitReadOp(ops[1]);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
          if (emitWat) watLines.push(`  ;;   ${ops[0].kind === 'reg' ? REG_NAMES[ops[0].reg & 7] : 'mem'} <- src`);
        } else if (op === 'MOVZX') {
          emitReadOp(ops[1]);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op === 'MOVSX') {
          emitReadOp(ops[1]);
          if (ops[1].size === 8) {
            e.i32(24).op(OP.i32_shl).i32(24).op(OP.i32_shr_s);
          } else if (ops[1].size === 16) {
            e.i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s);
          }
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op === 'LEA') {
          emitCalcAddr(ops[1]);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op === 'XCHG') {
          emitReadOp(ops[0]);
          e.lset(L_TMP0);
          emitReadOp(ops[1]);
          e.lset(L_TMP1);
          emitWriteOpFromTmp(ops[0], L_TMP1);
          emitWriteOpFromTmp(ops[1], L_TMP0);
        } else if (op === 'PUSH') {
          emitReadOp(ops[0]);
          if (ops[0].size === 16) {
            e.lset(L_TMP0);
            e.lget(L_ESP).i32(2).op(OP.i32_sub).ltee(L_ESP).lget(L_TMP0).call(fnSafeStore16);
          } else {
            emitPush32FromStack();
          }
        } else if (op === 'POP') {
          emitPop32ToLocal(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op === 'PUSHFD') {
          e.lget(L_EFLAGS);
          emitPush32FromStack();
        } else if (op === 'POPFD') {
          emitPop32ToLocal(L_EFLAGS);
        } else if (op === 'LEAVE') {
          e.lget(L_EBP).lset(L_ESP);
          emitPop32ToLocal(L_EBP);
        } else if (op === 'CWDE') {
          e.lget(L_EAX).i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s).lset(L_EAX);
        } else if (op === 'CDQ') {
          e.lget(L_EAX).i32(31).op(OP.i32_shr_s).lset(L_EDX);
        } else if (op === 'CLD') {
          e.lget(L_EFLAGS).i32(~0x400).op(OP.i32_and).lset(L_EFLAGS);
        } else if (op === 'STD') {
          e.lget(L_EFLAGS).i32(0x400).op(OP.i32_or).lset(L_EFLAGS);
        } else if (op === 'INC' || op === 'DEC') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          e.lset(L_TMP0); // old a
          e.lget(L_TMP0).i32(1).op(op === 'INC' ? OP.i32_add : OP.i32_sub);
          maskVal(size);
          e.lset(L_TMP1); // res
          // Preserve CF (bit 0) while computing rest via add/sub flags
          e.lget(L_EFLAGS).i32(1).op(OP.i32_and).lset(L_TMP2);
          e.lget(L_TMP0).i32(1).lget(L_TMP1).lget(L_EFLAGS);
          if (op === 'INC') emitFlagsAdd(size);
          else emitFlagsSub(size);
          e.i32(~1).op(OP.i32_and).lget(L_TMP2).op(OP.i32_or).lset(L_EFLAGS);
          emitWriteOpFromTmp(ops[0], L_TMP1);
        } else if (op === 'ADD' || op === 'SUB' || op === 'CMP') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          e.lset(L_TMP0); // a
          emitReadOp(ops[1]);
          e.lset(L_TMP1); // b
          e.lget(L_TMP0).lget(L_TMP1).op(op === 'ADD' ? OP.i32_add : OP.i32_sub);
          maskVal(size);
          e.lset(L_TMP2); // res
          e.lget(L_TMP0).lget(L_TMP1).lget(L_TMP2).lget(L_EFLAGS);
          if (op === 'ADD') emitFlagsAdd(size);
          else emitFlagsSub(size);
          e.lset(L_EFLAGS);
          if (op !== 'CMP') emitWriteOpFromTmp(ops[0], L_TMP2);
        } else if (op === 'ADC' || op === 'SBB') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          maskVal(size);
          e.lset(L_TMP0);
          emitReadOp(ops[1]);
          maskVal(size);
          e.lset(L_TMP1);
          // Exact carry-in/out via unsigned i64 for ALL sizes (8, 16, 32)
          e.lget(L_EFLAGS).i32(1).op(OP.i32_and).lset(L_ADDR); // cin
          if (op === 'ADC') {
            e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_add).lget(L_ADDR).op(OP.i32_add);
          } else {
            e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_sub).lget(L_ADDR).op(OP.i32_sub);
          }
          maskVal(size);
          e.lset(L_TMP2);
          e.lget(L_TMP0).lget(L_TMP1).lget(L_TMP2).lget(L_EFLAGS);
          if (op === 'ADC') emitFlagsAdd(size);
          else emitFlagsSub(size);
          // Override CF using exact unsigned 64-bit check for 8, 16, and 32-bit operands
          e.i32(~1).op(OP.i32_and);
          if (op === 'ADC') {
            e.lget(L_TMP0).op(OP.i64_extend_i32_u)
              .lget(L_TMP1).op(OP.i64_extend_i32_u).op(OP.i64_add)
              .lget(L_ADDR).op(OP.i64_extend_i32_u).op(OP.i64_add)
              .i64(BigInt(size)).op(OP.i64_shr_u).op(OP.i32_wrap_i64).i32(1).op(OP.i32_and);
          } else {
            e.lget(L_TMP0).op(OP.i64_extend_i32_u)
              .lget(L_TMP1).op(OP.i64_extend_i32_u)
              .lget(L_ADDR).op(OP.i64_extend_i32_u).op(OP.i64_add)
              .op(OP.i64_lt_u);
          }
          e.op(OP.i32_or);
          e.lset(L_EFLAGS);
          emitWriteOpFromTmp(ops[0], L_TMP2);
        } else if (op === 'AND' || op === 'OR' || op === 'XOR' || op === 'TEST') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          emitReadOp(ops[1]);
          if (op === 'AND' || op === 'TEST') e.op(OP.i32_and);
          else if (op === 'OR') e.op(OP.i32_or);
          else e.op(OP.i32_xor);
          maskVal(size);
          e.ltee(L_TMP2);
          e.lget(L_EFLAGS);
          emitFlagsLogic(size);
          e.lset(L_EFLAGS);
          if (op !== 'TEST') emitWriteOpFromTmp(ops[0], L_TMP2);
        } else if (op === 'NOT') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          e.i32(-1).op(OP.i32_xor);
          maskVal(size);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op === 'NEG') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          e.lset(L_TMP1); // b
          e.i32(0).lget(L_TMP1).op(OP.i32_sub);
          maskVal(size);
          e.lset(L_TMP2);
          e.i32(0).lget(L_TMP1).lget(L_TMP2).lget(L_EFLAGS);
          emitFlagsSub(size);
          e.lset(L_EFLAGS);
          emitWriteOpFromTmp(ops[0], L_TMP2);
        } else if (op === 'SHL' || op === 'SAL' || op === 'SHR' || op === 'SAR' || op === 'ROL' || op === 'ROR') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          e.lset(L_TMP0); // val
          emitReadOp(ops[1]);
          e.i32(0x1F).op(OP.i32_and).ltee(L_TMP1); // cnt
          e.i32(0).op(OP.i32_ne);
          e.if_();
          if (op === 'SHL' || op === 'SAL') {
            e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_shl);
            maskVal(size);
            e.ltee(L_TMP2).lget(L_EFLAGS);
            emitFlagsLogic(size);
            // Set CF to bit shifted out: (val >> (size - cnt)) & 1
            e.lget(L_TMP0).i32(size).lget(L_TMP1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
          } else if (op === 'SHR') {
            e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_shr_u);
            maskVal(size);
            e.ltee(L_TMP2).lget(L_EFLAGS);
            emitFlagsLogic(size);
            e.lget(L_TMP0).lget(L_TMP1).i32(1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
          } else if (op === 'SAR') {
            const shiftSign = 32 - size;
            e.lget(L_TMP0);
            if (shiftSign > 0) e.i32(shiftSign).op(OP.i32_shl).i32(shiftSign).op(OP.i32_shr_s);
            e.lget(L_TMP1).op(OP.i32_shr_s);
            maskVal(size);
            e.ltee(L_TMP2).lget(L_EFLAGS);
            emitFlagsLogic(size);
            e.lget(L_TMP0).lget(L_TMP1).i32(1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
          } else if (op === 'ROL') {
            if (size === 32) {
              e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_rotl).lset(L_TMP2);
            } else {
              e.lget(L_TMP0).lget(L_TMP1).i32(size - 1).op(OP.i32_and).op(OP.i32_shl)
                .lget(L_TMP0).i32(size).lget(L_TMP1).i32(size - 1).op(OP.i32_and).op(OP.i32_sub).op(OP.i32_shr_u)
                .op(OP.i32_or);
              maskVal(size);
              e.lset(L_TMP2);
            }
          } else { // ROR
            if (size === 32) {
              e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_rotr).lset(L_TMP2);
            } else {
              e.lget(L_TMP0).lget(L_TMP1).i32(size - 1).op(OP.i32_and).op(OP.i32_shr_u)
                .lget(L_TMP0).i32(size).lget(L_TMP1).i32(size - 1).op(OP.i32_and).op(OP.i32_sub).op(OP.i32_shl)
                .op(OP.i32_or);
              maskVal(size);
              e.lset(L_TMP2);
            }
          }
          emitWriteOpFromTmp(ops[0], L_TMP2);
          e.end();
        } else if (op === 'MUL' || op === 'IMUL') {
          if (ops.length === 1) {
            // 1-operand MUL / IMUL: EDX:EAX = EAX * op0
            emitReadOp(ops[0]);
            if (ops[0].size === 8) {
              if (op === 'MUL') {
                e.lget(L_EAX).i32(0xFF).op(OP.i32_and).op(OP.i32_mul).lset(L_TMP0);
              } else {
                e.i32(24).op(OP.i32_shl).i32(24).op(OP.i32_shr_s)
                  .lget(L_EAX).i32(24).op(OP.i32_shl).i32(24).op(OP.i32_shr_s)
                  .op(OP.i32_mul).lset(L_TMP0);
              }
              e.lget(L_EAX).i32(0xFFFF0000).op(OP.i32_and).lget(L_TMP0).i32(0xFFFF).op(OP.i32_and).op(OP.i32_or).lset(L_EAX);
            } else {
              // 32-bit
              e.lset(L_TMP0);
              if (op === 'MUL') {
                e.lget(L_EAX).op(OP.i64_extend_i32_u).lget(L_TMP0).op(OP.i64_extend_i32_u).op(OP.i64_mul);
              } else {
                e.lget(L_EAX).op(OP.i64_extend_i32_s).lget(L_TMP0).op(OP.i64_extend_i32_s).op(OP.i64_mul);
              }
              // Store low 32 in EAX, high 32 in EDX (use TMP0/TMP1? wait: i64 on stack -> tee? No, recompute or use stack)
              // Let's write to CPU_STATE_ADDR scratch or compute twice (fast & no i64 local needed)
              e.op(OP.i32_wrap_i64).lset(L_TMP1); // low
              if (op === 'MUL') {
                e.lget(L_EAX).op(OP.i64_extend_i32_u).lget(L_TMP0).op(OP.i64_extend_i32_u).op(OP.i64_mul);
              } else {
                e.lget(L_EAX).op(OP.i64_extend_i32_s).lget(L_TMP0).op(OP.i64_extend_i32_s).op(OP.i64_mul);
              }
              e.i64(32n).op(OP.i64_shr_u).op(OP.i32_wrap_i64).lset(L_EDX);
              e.lget(L_TMP1).lset(L_EAX);
              // Set CF/OF if EDX != 0 (unsigned) or EDX != sign_ext(EAX) (signed)
              if (op === 'MUL') {
                e.lget(L_EDX).i32(0).op(OP.i32_ne).lset(L_TMP2);
              } else {
                e.lget(L_EDX).lget(L_EAX).i32(31).op(OP.i32_shr_s).op(OP.i32_ne).lset(L_TMP2);
              }
              e.lget(L_EFLAGS).i32(~0x801).op(OP.i32_and)
                .lget(L_TMP2).lget(L_TMP2).i32(11).op(OP.i32_shl).op(OP.i32_or)
                .op(OP.i32_or).lset(L_EFLAGS);
            }
          } else if (ops.length === 2) {
            emitReadOp(ops[0]);
            emitReadOp(ops[1]);
            e.op(OP.i32_mul).lset(L_TMP0);
            emitWriteOpFromTmp(ops[0], L_TMP0);
          } else {
            emitReadOp(ops[1]);
            emitReadOp(ops[2]);
            e.op(OP.i32_mul).lset(L_TMP0);
            emitWriteOpFromTmp(ops[0], L_TMP0);
          }
        } else if (op === 'DIV' || op === 'IDIV') {
          emitReadOp(ops[0]);
          e.lset(L_TMP0); // divisor
          e.lget(L_TMP0).i32(0).op(OP.i32_ne);
          e.if_();
          if (ops[0].size === 8) {
            e.lget(L_EAX).i32(0xFFFF).op(OP.i32_and).lset(L_TMP1);
            if (op === 'DIV') {
              e.lget(L_TMP1).lget(L_TMP0).op(OP.i32_div_u).i32(0xFF).op(OP.i32_and);
              e.lget(L_TMP1).lget(L_TMP0).op(OP.i32_rem_u).i32(0xFF).op(OP.i32_and).i32(8).op(OP.i32_shl).op(OP.i32_or);
            } else {
              e.lget(L_TMP1).i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s).lset(L_TMP1);
              e.lget(L_TMP0).i32(24).op(OP.i32_shl).i32(24).op(OP.i32_shr_s).lset(L_TMP0);
              e.lget(L_TMP1).lget(L_TMP0).op(OP.i32_div_s).i32(0xFF).op(OP.i32_and);
              e.lget(L_TMP1).lget(L_TMP0).op(OP.i32_rem_s).i32(0xFF).op(OP.i32_and).i32(8).op(OP.i32_shl).op(OP.i32_or);
            }
            e.lset(L_TMP2);
            e.lget(L_EAX).i32(0xFFFF0000).op(OP.i32_and).lget(L_TMP2).op(OP.i32_or).lset(L_EAX);
          } else {
            // 64-bit dividend (EDX << 32) | u32(EAX)
            const pushDividend64 = () => {
              e.lget(L_EDX).op(OP.i64_extend_i32_u).i64(32n).op(OP.i64_shl)
                .lget(L_EAX).op(OP.i64_extend_i32_u).op(OP.i64_or);
            };
            pushDividend64();
            e.lget(L_TMP0).op(op === 'DIV' ? OP.i64_extend_i32_u : OP.i64_extend_i32_s);
            e.op(op === 'DIV' ? OP.i64_div_u : OP.i64_div_s).op(OP.i32_wrap_i64).lset(L_TMP1);

            pushDividend64();
            e.lget(L_TMP0).op(op === 'DIV' ? OP.i64_extend_i32_u : OP.i64_extend_i32_s);
            e.op(op === 'DIV' ? OP.i64_rem_u : OP.i64_rem_s).op(OP.i32_wrap_i64).lset(L_EDX);

            e.lget(L_TMP1).lset(L_EAX);
          }
          e.else_();
          // Divide by zero -> fault cleanly
          e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.UNIMPLEMENTED_OP).store32(0);
          e.i32(insn.va).lset(L_EIP);
          e.br(baseExitDepth + e.innerDepth);
          e.end();
        } else if (op.startsWith('SET') && insn.cc !== null) {
          e.i32(insn.cc).lget(L_EFLAGS).call(fnCheckCC).lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op.startsWith('CMOV') && insn.cc !== null) {
          e.i32(insn.cc).lget(L_EFLAGS).call(fnCheckCC);
          e.if_();
          emitReadOp(ops[1]);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
          e.end();
        } else if (op === 'BT' || op === 'BTS' || op === 'BTR' || op === 'BTC') {
          emitReadOp(ops[0]);
          e.lset(L_TMP0);
          emitReadOp(ops[1]);
          e.i32(31).op(OP.i32_and).lset(L_TMP1);
          // CF = (val >> bit) & 1
          e.lget(L_EFLAGS).i32(~1).op(OP.i32_and)
            .lget(L_TMP0).lget(L_TMP1).op(OP.i32_shr_u).i32(1).op(OP.i32_and)
            .op(OP.i32_or).lset(L_EFLAGS);
          if (op !== 'BT') {
            e.i32(1).lget(L_TMP1).op(OP.i32_shl).lset(L_TMP2);
            if (op === 'BTS') e.lget(L_TMP0).lget(L_TMP2).op(OP.i32_or);
            else if (op === 'BTR') e.lget(L_TMP0).lget(L_TMP2).i32(-1).op(OP.i32_xor).op(OP.i32_and);
            else e.lget(L_TMP0).lget(L_TMP2).op(OP.i32_xor);
            e.lset(L_TMP0);
            emitWriteOpFromTmp(ops[0], L_TMP0);
          }
        } else if (op === 'BSF' || op === 'BSR') {
          emitReadOp(ops[1]);
          e.ltee(L_TMP0).op(OP.i32_eqz);
          e.if_();
          e.lget(L_EFLAGS).i32(0x40).op(OP.i32_or).lset(L_EFLAGS);
          e.else_();
          e.lget(L_EFLAGS).i32(~0x40).op(OP.i32_and).lset(L_EFLAGS);
          if (op === 'BSF') {
            e.lget(L_TMP0).op(OP.i32_ctz).lset(L_TMP1);
          } else {
            e.i32(31).lget(L_TMP0).op(OP.i32_clz).op(OP.i32_sub).lset(L_TMP1);
          }
          emitWriteOpFromTmp(ops[0], L_TMP1);
          e.end();
        } else if (op === 'STOSB' || op === 'STOSD' || op === 'MOVSB' || op === 'MOVSD') {
          const isStos = op.startsWith('STOS');
          const stepSize = op.endsWith('B') ? 1 : 4;
          // step = DF ? -stepSize : stepSize
          e.lget(L_EFLAGS).i32(0x400).op(OP.i32_and)
            .if_(VALTYPE.i32).i32(-stepSize).else_().i32(stepSize).end().lset(L_TMP0);

          const emitOne = () => {
            if (isStos) {
              e.lget(L_EDI).lget(L_EAX);
              if (stepSize === 1) e.call(fnSafeStore8);
              else e.call(fnSafeStore32);
            } else {
              e.lget(L_EDI).lget(L_ESI);
              if (stepSize === 1) e.call(fnSafeLoad8).call(fnSafeStore8);
              else e.call(fnSafeLoad32).call(fnSafeStore32);
              e.lget(L_ESI).lget(L_TMP0).op(OP.i32_add).lset(L_ESI);
            }
            e.lget(L_EDI).lget(L_TMP0).op(OP.i32_add).lset(L_EDI);
          };

          if (insn.rep) {
            e.block().loop();
            e.lget(L_ECX).op(OP.i32_eqz).brIf(1);
            emitOne();
            e.lget(L_ECX).i32(1).op(OP.i32_sub).lset(L_ECX);
            e.br(0);
            e.end().end();
          } else {
            emitOne();
          }
        } else if (op === 'SCASB') {
          // step = DF ? -1 : 1
          e.lget(L_EFLAGS).i32(0x400).op(OP.i32_and)
            .if_(VALTYPE.i32).i32(-1).else_().i32(1).end().lset(L_TMP0);

          const emitScanOne = () => {
            // b = safe_load8(edi); a = eax & 0xFF; res = (a - b) & 0xFF
            e.lget(L_EDI).call(fnSafeLoad8).lset(L_TMP1);
            e.lget(L_EAX).i32(0xFF).op(OP.i32_and).lget(L_TMP1).op(OP.i32_sub).i32(0xFF).op(OP.i32_and).lset(L_TMP2);
            e.lget(L_EAX).i32(0xFF).op(OP.i32_and).lget(L_TMP1).lget(L_TMP2).lget(L_EFLAGS);
            emitFlagsSub(8);
            e.lset(L_EFLAGS);
            e.lget(L_EDI).lget(L_TMP0).op(OP.i32_add).lset(L_EDI);
          };

          if (insn.rep) {
            e.block().loop();
            e.lget(L_ECX).op(OP.i32_eqz).brIf(1);
            emitScanOne();
            e.lget(L_ECX).i32(1).op(OP.i32_sub).lset(L_ECX);
            if (insn.rep === 'repne') {
              // Stop when ZF == 1
              e.lget(L_EFLAGS).i32(0x40).op(OP.i32_and).brIf(1);
            } else {
              // Stop when ZF == 0
              e.lget(L_EFLAGS).i32(0x40).op(OP.i32_and).op(OP.i32_eqz).brIf(1);
            }
            e.br(0);
            e.end().end();
          } else {
            emitScanOne();
          }
        } else if (op === 'SHRD') {
          const size = ops[0].size;
          emitReadOp(ops[0]);
          maskVal(size);
          e.lset(L_TMP0); // dst
          emitReadOp(ops[1]);
          maskVal(size);
          e.lset(L_TMP1); // src
          emitReadOp(ops[2]);
          e.i32(31).op(OP.i32_and).lset(L_TMP2); // cnt
          e.lget(L_TMP2).i32(0).op(OP.i32_ne).if_();
          if (size === 32) {
            // (dst >>> cnt) | (src << (32 - cnt))  (cnt is 1..31)
            e.lget(L_TMP0).lget(L_TMP2).op(OP.i32_shr_u)
              .lget(L_TMP1).i32(32).lget(L_TMP2).op(OP.i32_sub).op(OP.i32_shl)
              .op(OP.i32_or)
              .ltee(L_TMP0).lget(L_EFLAGS);
            emitFlagsLogic(32);
            e.lset(L_EFLAGS);
            emitWriteOpFromTmp(ops[0], L_TMP0);
          } else {
            // For 16-bit, handle cnt >= 16 gracefully via safe mask match with x86_interp.js
            e.lget(L_TMP0).lget(L_TMP2).op(OP.i32_shr_u)
              .lget(L_TMP1).i32(16).lget(L_TMP2).op(OP.i32_sub).op(OP.i32_shl)
              .op(OP.i32_or)
              .i32(0xFFFF).op(OP.i32_and)
              .ltee(L_TMP0).lget(L_EFLAGS);
            emitFlagsLogic(16);
            e.lset(L_EFLAGS);
            emitWriteOpFromTmp(ops[0], L_TMP0);
          }
          e.end();
        } else if (op === 'JMP') {
          if (blk.termKind === 'jmp') {
            const targetBlk = cfg.blockByVa.get(blk.jumpTargetVa);
            if (targetBlk && targetBlk.funcId === fn.id) {
              e.i32(targetBlk.startVa).lset(L_EIP);
              e.i32(targetBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth);
            }
          } else {
            // Indirect JMP
            emitReadOp(ops[0]);
            e.lset(L_EIP);
            e.br(baseExitDepth);
          }
          handledTerminator = true;
        } else if (op.startsWith('J') && blk.termKind === 'jcc') {
          const targetBlk = cfg.blockByVa.get(blk.jumpTargetVa);
          const fallBlk = cfg.blockByVa.get(blk.fallthroughVa);
          const tInFn = targetBlk && targetBlk.funcId === fn.id;
          const fInFn = fallBlk && fallBlk.funcId === fn.id;

          e.i32(insn.cc).lget(L_EFLAGS).call(fnCheckCC);
          if (tInFn && fInFn) {
            // Both targets in-function: branchless select for both L_BLK and L_EIP!
            e.lset(L_TMP0);
            e.i32(targetBlk.startVa).i32(fallBlk.startVa).lget(L_TMP0).op(OP.select).lset(L_EIP);
            e.i32(targetBlk.localIdx).i32(fallBlk.localIdx).lget(L_TMP0).op(OP.select).lset(L_BLK);
            e.br(baseDispatchDepth);
          } else {
            e.if_();
            if (tInFn) {
              e.i32(targetBlk.startVa).lset(L_EIP);
              e.i32(targetBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.else_();
            if (fInFn) {
              e.i32(fallBlk.startVa).lset(L_EIP);
              e.i32(fallBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else {
              e.i32(blk.fallthroughVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.end();
          }
          handledTerminator = true;
        } else if (op === 'LOOP') {
          const targetBlk = cfg.blockByVa.get(blk.jumpTargetVa);
          const fallBlk = cfg.blockByVa.get(blk.fallthroughVa);
          const tInFn = targetBlk && targetBlk.funcId === fn.id;
          const fInFn = fallBlk && fallBlk.funcId === fn.id;
          e.lget(L_ECX).i32(1).op(OP.i32_sub).ltee(L_ECX);
          e.i32(0).op(OP.i32_ne);
          if (tInFn && fInFn) {
            e.lset(L_TMP0);
            e.i32(targetBlk.startVa).i32(fallBlk.startVa).lget(L_TMP0).op(OP.select).lset(L_EIP);
            e.i32(targetBlk.localIdx).i32(fallBlk.localIdx).lget(L_TMP0).op(OP.select).lset(L_BLK);
            e.br(baseDispatchDepth);
          } else {
            e.if_();
            if (tInFn) {
              e.i32(targetBlk.startVa).lset(L_EIP);
              e.i32(targetBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.else_();
            if (fInFn) {
              e.i32(fallBlk.startVa).lset(L_EIP);
              e.i32(fallBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else {
              e.i32(blk.fallthroughVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.end();
          }
          handledTerminator = true;
        } else if (op === 'CALL') {
          if (blk.termKind === 'call') {
            e.i32(blk.fallthroughVa);
            emitPush32FromStack();
            e.i32(blk.jumpTargetVa).lset(L_EIP);
            e.br(baseExitDepth);
          } else {
            // Indirect CALL (IAT or COM vtable!)
            emitReadOp(ops[0]);
            e.lset(L_TMP2);
            e.i32(blk.fallthroughVa);
            emitPush32FromStack();
            e.lget(L_TMP2).lset(L_EIP);
            e.br(baseExitDepth);
          }
          handledTerminator = true;
        } else if (op === 'RET') {
          const imm = insn.imm || 0;
          emitPop32ToLocal(L_EIP);
          if (imm > 0) {
            e.lget(L_ESP).i32(imm).op(OP.i32_add).lset(L_ESP);
          }
          e.br(baseExitDepth);
          handledTerminator = true;
        } else if (op === 'MOV_SREG') {
          e.op(OP.nop);
        } else if (op === 'CLC') {
          e.lget(L_EFLAGS).i32(~1).op(OP.i32_and).lset(L_EFLAGS);
        } else if (op === 'STC') {
          e.lget(L_EFLAGS).i32(1).op(OP.i32_or).lset(L_EFLAGS);
        } else if (op === 'CMC') {
          e.lget(L_EFLAGS).i32(1).op(OP.i32_xor).lset(L_EFLAGS);
        } else if (op === 'X87') {
          emitFlushCpu();
          e.i32(insn.va).call(fnX87Exec).op(OP.drop);
          emitReloadCpu();
        } else if (FALLBACK_OPS.has(op)) {
          emitFlushCpu();
          e.i32(insn.va).call(fnInterpOne).op(OP.drop);
          emitReloadCpu();
          e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0).i32(CPU_STATUS.RUNNING).op(OP.i32_ne);
          e.if_();
          e.br(baseExitDepth + 1);
          e.end();
        } else if (op === 'LOOPNE' || op === 'LOOPE' || op === 'JECXZ' || blk.termKind === 'jcc_special') {
          emitFlushCpu();
          e.i32(insn.va).call(fnInterpOne).op(OP.drop);
          emitReloadCpu();
          e.br(baseExitDepth);
          handledTerminator = true;
        } else if (op === 'INT3' || op === 'UNKNOWN') {
          e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS)
            .i32(op === 'INT3' ? CPU_STATUS.HALTED : CPU_STATUS.UNIMPLEMENTED_OP)
            .store32(0);
          e.i32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA).i32(insn.va).store32(0);
          e.i32(insn.va).lset(L_EIP);
          e.br(baseExitDepth);
          handledTerminator = true;
        }
      }

      if (!handledTerminator) {
        if (blk.fallthroughVa !== null) {
          const fallBlk = cfg.blockByVa.get(blk.fallthroughVa);
          if (fallBlk && fallBlk.funcId === fn.id) {
            e.i32(fallBlk.startVa).lset(L_EIP);
            e.i32(fallBlk.localIdx).lset(L_BLK);
            e.br(baseDispatchDepth);
          } else {
            e.i32(blk.fallthroughVa).lset(L_EIP);
            e.br(baseExitDepth);
          }
        } else {
          e.i32(blk.endVa).lset(L_EIP);
          e.br(baseExitDepth);
        }
      }
      e.innerDepth = savedOuterDepth;
    }

    e.end(); // end $dispatch loop
    e.end(); // end $exit block

    // Epilogue: flush CPU state back to CPU_STATE_ADDR and return $budget
    emitFlushCpu();
    e.lget(L_BUDGET);

    if (emitWat) {
      watLines.push(`  ;; Epilogue: flush registers & return remaining budget`);
      watLines.push(`)`);
    }

    const funcIdx = mod.addFunction(
      [VALTYPE.i32, VALTYPE.i32],
      [VALTYPE.i32],
      [[14, VALTYPE.i32]],
      e.w.toUint8Array(),
    );
    compiledFuncIndices.push(funcIdx);
    if (emitWat) {
      watByFunction.push({
        id: fn.id,
        name: fn.name,
        entryVa: fn.entryVa,
        blockCount: fn.blocks.length,
        wat: watLines.join('\n'),
      });
    }
  }

  // Table for call_indirect over compiled guest functions
  const fnCount = compiledFuncIndices.length;
  const tableIdx = mod.addTable(Math.max(1, fnCount), Math.max(1, fnCount));
  if (fnCount > 0) {
    mod.addElement(tableIdx, 0, compiledFuncIndices);
  }

  // $lookup_block(va: i32) -> i32 (index in BLOCK_DIR_ADDR or -1)
  // Uses binary search over sorted `blockDirCount` 12-byte records
  const fnLookupBlock = (() => {
    const e = new FuncEmitter();
    // Locals: 1=lo, 2=hi, 3=mid, 4=midVa
    e.i32(0).lset(1);
    e.i32(blockDirCount - 1).lset(2);
    e.block(VALTYPE.void); // break on found/done
    e.loop(VALTYPE.void);
    e.lget(1).lget(2).op(OP.i32_gt_s).brIf(1);
    e.lget(1).lget(2).op(OP.i32_add).i32(1).op(OP.i32_shr_u).lset(3);
    e.i32(blockDirAddr).lget(3).i32(12).op(OP.i32_mul).op(OP.i32_add).load32(0).lset(4);
    e.lget(4).lget(0).op(OP.i32_eq).if_();
    e.lget(3).op(OP.return);
    e.end();
    e.lget(4).lget(0).op(OP.i32_lt_u).if_();
    e.lget(3).i32(1).op(OP.i32_add).lset(1);
    e.else_();
    e.lget(3).i32(1).op(OP.i32_sub).lset(2);
    e.end();
    e.br(0);
    e.end().end();
    e.i32(-1);
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [[4, VALTYPE.i32]], e.w.toUint8Array());
  })();

  // Exported $run_slice(max_blocks: i32) -> i32 (returns CPU STATUS)
  const fnRunSlice = (() => {
    const e = new FuncEmitter();
    // Locals: 1=eip, 2=idx, 3=funcId, 4=localBlk, 5=remBudget, 6=status
    e.lget(0).lset(5); // remBudget = max_blocks
    e.block(VALTYPE.void); // $done
    e.loop(VALTYPE.void);  // $step
    // Check status == RUNNING (0)
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0).ltee(6);
    e.i32(CPU_STATUS.RUNNING).op(OP.i32_ne).brIf(1);
    e.lget(5).i32(0).op(OP.i32_le_s).brIf(1);

    e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).load32(0).lset(1);

    // Check CALLBACK_RET_VA
    e.lget(1).i32(CALLBACK_RET_VA).op(OP.i32_eq).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.CALLBACK_DONE).store32(0);
    e.br(2);
    e.end();

    // Check ENTRY_RET_VA
    e.lget(1).i32(ENTRY_RET_VA).op(OP.i32_eq).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.EXIT_CODE).i32(CPU_STATE_ADDR + CPU_OFF.EAX).load32(0).store32(0);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.HALTED).store32(0);
    e.br(2);
    e.end();

    // Check Win32 / COM thunk range [THUNK_BASE, THUNK_END)
    e.lget(1).i32(THUNK_BASE).op(OP.i32_ge_u)
      .lget(1).i32(THUNK_END).op(OP.i32_lt_u)
      .op(OP.i32_and)
      .if_();
    e.lget(1).call(fnWin32Thunk).lset(6);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).lget(6).store32(0);
    e.lget(5).i32(1).op(OP.i32_sub).lset(5);
    e.br(1); // continue loop (which checks status == 0)
    e.end();

    // Lookup guest block in sorted directory
    e.lget(1).call(fnLookupBlock).ltee(2);
    e.i32(0).op(OP.i32_lt_s).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA).lget(1).store32(0);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.UNMAPPED_EIP).store32(0);
    e.br(2);
    e.end();

    // Dispatch localBlk & funcId via call_indirect
    e.i32(blockDirAddr).lget(2).i32(12).op(OP.i32_mul).op(OP.i32_add).lset(2);
    e.lget(2).load32(4).lset(3); // funcId
    e.lget(2).load32(8).lset(4); // localBlk
    e.lget(4).lget(5).lget(3).callIndirect(typeBlockFn).lset(5);
    e.br(0);
    e.end().end();
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0);
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [[6, VALTYPE.i32]], e.w.toUint8Array());
  })();

  mod.addExport('run_slice', 0x00, fnRunSlice);

  const wasmBytes = mod.build();
  const headerWat = emitWat
    ? [
        `(module`,
        `  (import "env" "memory" (memory ${INITIAL_WASM_PAGES} ${MAX_WASM_PAGES}))`,
        `  (import "env" "win32_thunk" (func $win32_thunk (param i32) (result i32)))`,
        `  (import "env" "x87_exec" (func $x87_exec (param i32) (result i32)))`,
        `  (import "env" "interp_one" (func $interp_one (param i32) (result i32)))`,
        `  ;; Block Directory: ${blockDirCount} entries at ${hex32(blockDirAddr)}`,
        `  ;; Functions lifted: ${cfg.functions.length}, Instructions: ${cfg.insnCount}`,
        ``,
        ...watByFunction.map((f) => f.wat),
        ``,
        `  (export "run_slice" (func $run_slice))`,
        `)`,
      ].join('\n')
    : '';

  return {
    wasmBytes,
    watText: headerWat,
    watByFunction,
    stats: {
      wasmSizeBytes: wasmBytes.length,
      blockCount: cfg.blocks.length,
      functionCount: cfg.functions.length,
      insnCount: cfg.insnCount,
      firstGuestFuncIdx,
    },
  };
}
