import {
  BLOCK_DIR_ADDR,
  CALLBACK_RET_VA,
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  ENTRY_RET_VA,
  FAST_THUNK_OFF,
  FAST_THUNK_OP,
  FAST_THUNK_STATE_ADDR,
  FPU_OFF,
  FPU_STATE_ADDR,
  INITIAL_WASM_PAGES,
  MAX_WASM_PAGES,
  TEB_BASE,
  THUNK_BASE,
  THUNK_END,
  TLS_TABLE_ADDR,
  TLS_TABLE_SLOTS,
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
  f64(v) { this.w.u8(OP.f64_const).f64(v); return this; }
  lget(idx) { this.w.u8(OP.local_get).uleb(idx); return this; }
  lset(idx) { this.w.u8(OP.local_set).uleb(idx); return this; }
  ltee(idx) { this.w.u8(OP.local_tee).uleb(idx); return this; }
  gget(idx) { this.w.u8(OP.global_get).uleb(idx); return this; }
  gset(idx) { this.w.u8(OP.global_set).uleb(idx); return this; }
  call(fnIdx) { this.w.u8(OP.call).uleb(fnIdx); return this; }
  memCopy() { this.w.u8(0xFC).u8(0x0A).u8(0x00).u8(0x00); return this; }
  memFill() { this.w.u8(0xFC).u8(0x0B).u8(0x00); return this; }
  truncSatI32S() { this.w.u8(0xFC).u8(0x02); return this; }
  truncSatI64S() { this.w.u8(0xFC).u8(0x06); return this; }

  callIndirect(typeIdx) {
    this.w.u8(OP.call_indirect).uleb(typeIdx).u8(0x00);
    return this;
  }

  load32(offset = 0) { this.w.u8(OP.i32_load).uleb(2).uleb(offset >>> 0); return this; }
  load64(offset = 0) { this.w.u8(OP.i64_load).uleb(3).uleb(offset >>> 0); return this; }
  load16u(offset = 0) { this.w.u8(OP.i32_load16_u).uleb(1).uleb(offset >>> 0); return this; }
  load8u(offset = 0) { this.w.u8(OP.i32_load8_u).uleb(0).uleb(offset >>> 0); return this; }
  loadF32(offset = 0) { this.w.u8(OP.f32_load).uleb(2).uleb(offset >>> 0); return this; }
  loadF64(offset = 0) { this.w.u8(OP.f64_load).uleb(3).uleb(offset >>> 0); return this; }
  store32(offset = 0) { this.w.u8(OP.i32_store).uleb(2).uleb(offset >>> 0); return this; }
  store64(offset = 0) { this.w.u8(OP.i64_store).uleb(3).uleb(offset >>> 0); return this; }
  store16(offset = 0) { this.w.u8(OP.i32_store16).uleb(1).uleb(offset >>> 0); return this; }
  store8(offset = 0) { this.w.u8(OP.i32_store8).uleb(0).uleb(offset >>> 0); return this; }
  storeF32(offset = 0) { this.w.u8(OP.f32_store).uleb(2).uleb(offset >>> 0); return this; }
  storeF64(offset = 0) { this.w.u8(OP.f64_store).uleb(3).uleb(offset >>> 0); return this; }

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

  // Module-level mutable globals eliminate linear-memory CPU state traffic across functions & blocks
  const G_REG_BASE = mod.addGlobal(VALTYPE.i32, true, 0);
  for (let r = 1; r < 8; r++) mod.addGlobal(VALTYPE.i32, true, 0);
  const G_EIP = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_EFLAGS = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_MEM_BYTES = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_BLOCKS = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_INSTS = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_NEXT_FN = mod.addGlobal(VALTYPE.i32, true, -1);
  const G_NEXT_BLK = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_RET_VA = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_RET_FN = mod.addGlobal(VALTYPE.i32, true, -1);
  const G_RET_BLK = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_RET_VA2 = mod.addGlobal(VALTYPE.i32, true, 0);
  const G_RET_FN2 = mod.addGlobal(VALTYPE.i32, true, -1);
  const G_RET_BLK2 = mod.addGlobal(VALTYPE.i32, true, 0);

  const smStart = options.selfModRange ? (options.selfModRange.start >>> 0) : 0;
  const smSpan = options.selfModRange ? (((options.selfModRange.end >>> 0) - smStart) >>> 0) : 0;
  const hasSelfModWatch = smSpan > 0;
  const G_SELFMOD_WRITTEN = hasSelfModWatch ? mod.addGlobal(VALTYPE.i32, true, 0) : -1;

  const emitSelfModCheck = (e, sizeBytes) => {
    if (!hasSelfModWatch) return;
    e.lget(0).i32(smStart).op(OP.i32_sub).i32(smSpan).op(OP.i32_lt_u);
    if (sizeBytes > 1) {
      e.lget(0).i32((sizeBytes - 1 - smStart) | 0).op(OP.i32_add).i32(smSpan).op(OP.i32_lt_u).op(OP.i32_or);
    }
    e.if_().i32(1).gset(G_SELFMOD_WRITTEN).end();
  };

  let hasX87 = false;
  for (let bi = 0; bi < cfg.blocks.length && !hasX87; bi++) {
    const insns = cfg.blocks[bi].insns;
    for (let ii = 0; ii < insns.length; ii++) {
      if (insns[ii].op === 'X87') {
        hasX87 = true;
        break;
      }
    }
  }

  // Helper function signatures
  const typeBlockFn = mod.addType([VALTYPE.i32, VALTYPE.i32], [VALTYPE.i32]);

  // --- Internal helper functions (using cached G_MEM_BYTES instead of memory.size) ---

  const fnSafeLoad32 = (() => {
    const e = new FuncEmitter();
    e.lget(0).gget(G_MEM_BYTES).i32(4).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load32(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeLoad16 = (() => {
    const e = new FuncEmitter();
    e.lget(0).gget(G_MEM_BYTES).i32(2).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load16u(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeLoad8 = (() => {
    const e = new FuncEmitter();
    e.lget(0).gget(G_MEM_BYTES).i32(1).op(OP.i32_sub).op(OP.i32_le_u)
      .if_(VALTYPE.i32)
      .lget(0).load8u(0)
      .else_()
      .i32(0)
      .end();
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [], e.w.toUint8Array());
  })();

  const fnSafeStore32 = (() => {
    const e = new FuncEmitter();
    // Single unsigned range check: (addr - 0x100) <=u (memBytes - 0x104)
    e.lget(0).i32(0x100).op(OP.i32_sub)
      .gget(G_MEM_BYTES).i32(0x104).op(OP.i32_sub).op(OP.i32_le_u)
      .if_()
      .lget(0).lget(1).store32(0);
    emitSelfModCheck(e, 4);
    e.end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  const fnSafeStore16 = (() => {
    const e = new FuncEmitter();
    e.lget(0).i32(0x100).op(OP.i32_sub)
      .gget(G_MEM_BYTES).i32(0x102).op(OP.i32_sub).op(OP.i32_le_u)
      .if_()
      .lget(0).lget(1).store16(0);
    emitSelfModCheck(e, 2);
    e.end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  const fnSafeStore8 = (() => {
    const e = new FuncEmitter();
    e.lget(0).i32(0x100).op(OP.i32_sub)
      .gget(G_MEM_BYTES).i32(0x101).op(OP.i32_sub).op(OP.i32_le_u)
      .if_()
      .lget(0).lget(1).store8(0);
    emitSelfModCheck(e, 1);
    e.end();
    return mod.addFunction([VALTYPE.i32, VALTYPE.i32], [], [], e.w.toUint8Array());
  })();

  // --- Conditional native in-WASM x87 FPU helper functions ---
  let fnSafeLoadF32 = -1, fnSafeLoadF64 = -1, fnSafeStoreF32 = -1, fnSafeStoreF64 = -1;
  let fnSafeLoadI64 = -1, fnSafeStoreI64 = -1, fnFpuRoundI64 = -1;
  let fnFpuGet = -1, fnFpuSet = -1, fnFpuPush = -1, fnFpuPop = -1, fnFpuCmp = -1, fnFpuRoundI32 = -1;
  if (hasX87) {
    fnSafeLoadF32 = (() => {
      const e = new FuncEmitter();
      e.lget(0).gget(G_MEM_BYTES).i32(4).op(OP.i32_sub).op(OP.i32_le_u)
        .if_(VALTYPE.f64)
        .lget(0).loadF32(0).op(OP.f64_promote_f32)
        .else_()
        .f64(0)
        .end();
      return mod.addFunction([VALTYPE.i32], [VALTYPE.f64], [], e.w.toUint8Array());
    })();
    fnSafeLoadF64 = (() => {
      const e = new FuncEmitter();
      e.lget(0).gget(G_MEM_BYTES).i32(8).op(OP.i32_sub).op(OP.i32_le_u)
        .if_(VALTYPE.f64)
        .lget(0).loadF64(0)
        .else_()
        .f64(0)
        .end();
      return mod.addFunction([VALTYPE.i32], [VALTYPE.f64], [], e.w.toUint8Array());
    })();
    fnSafeStoreF32 = (() => {
      const e = new FuncEmitter();
      e.lget(0).i32(0x100).op(OP.i32_sub)
        .gget(G_MEM_BYTES).i32(0x104).op(OP.i32_sub).op(OP.i32_le_u)
        .if_()
        .lget(0).lget(1).op(OP.f32_demote_f64).storeF32(0)
        .end();
      return mod.addFunction([VALTYPE.i32, VALTYPE.f64], [], [], e.w.toUint8Array());
    })();
    fnSafeStoreF64 = (() => {
      const e = new FuncEmitter();
      e.lget(0).i32(0x100).op(OP.i32_sub)
        .gget(G_MEM_BYTES).i32(0x108).op(OP.i32_sub).op(OP.i32_le_u)
        .if_()
        .lget(0).lget(1).storeF64(0)
        .end();
      return mod.addFunction([VALTYPE.i32, VALTYPE.f64], [], [], e.w.toUint8Array());
    })();
    fnFpuGet = (() => {
      const e = new FuncEmitter();
      // param 0: i -> load FPU_STATE_ADDR + ((top + i) & 7) * 8
      e.i32(FPU_STATE_ADDR + FPU_OFF.REGS)
        .i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).lget(0).op(OP.i32_add).i32(7).op(OP.i32_and).i32(3).op(OP.i32_shl)
        .op(OP.i32_add).loadF64(0);
      return mod.addFunction([VALTYPE.i32], [VALTYPE.f64], [], e.w.toUint8Array());
    })();
    fnFpuSet = (() => {
      const e = new FuncEmitter();
      // param 0: i, param 1: val
      e.i32(FPU_STATE_ADDR + FPU_OFF.REGS)
        .i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).lget(0).op(OP.i32_add).i32(7).op(OP.i32_and).i32(3).op(OP.i32_shl)
        .op(OP.i32_add).lget(1).storeF64(0);
      return mod.addFunction([VALTYPE.i32, VALTYPE.f64], [], [], e.w.toUint8Array());
    })();
    fnFpuPush = (() => {
      const e = new FuncEmitter();
      // param 0: val; local 1: newTop
      e.i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).i32(1).op(OP.i32_sub).i32(7).op(OP.i32_and).lset(1);
      e.i32(FPU_STATE_ADDR + FPU_OFF.TOP).lget(1).store32(0);
      e.i32(FPU_STATE_ADDR + FPU_OFF.SW)
        .i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(~0x3800).op(OP.i32_and)
        .lget(1).i32(11).op(OP.i32_shl).op(OP.i32_or).store32(0);
      e.i32(FPU_STATE_ADDR + FPU_OFF.REGS).lget(1).i32(3).op(OP.i32_shl).op(OP.i32_add).lget(0).storeF64(0);
      return mod.addFunction([VALTYPE.f64], [], [[1, VALTYPE.i32]], e.w.toUint8Array());
    })();
    fnFpuPop = (() => {
      const e = new FuncEmitter();
      // local 0: oldTop, local 1: newTop, local 2: val (f64)
      e.i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).i32(7).op(OP.i32_and).lset(0);
      e.i32(FPU_STATE_ADDR + FPU_OFF.REGS).lget(0).i32(3).op(OP.i32_shl).op(OP.i32_add).loadF64(0).lset(2);
      e.lget(0).i32(1).op(OP.i32_add).i32(7).op(OP.i32_and).lset(1);
      e.i32(FPU_STATE_ADDR + FPU_OFF.TOP).lget(1).store32(0);
      e.i32(FPU_STATE_ADDR + FPU_OFF.SW)
        .i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(~0x3800).op(OP.i32_and)
        .lget(1).i32(11).op(OP.i32_shl).op(OP.i32_or).store32(0);
      e.lget(2);
      return mod.addFunction([], [VALTYPE.f64], [[2, VALTYPE.i32], [1, VALTYPE.f64]], e.w.toUint8Array());
    })();
    fnFpuCmp = (() => {
      const e = new FuncEmitter();
      // param 0: a (f64), param 1: b (f64); local 2: sw (i32)
      e.i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(~0x7D00).op(OP.i32_and)
        .i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).i32(7).op(OP.i32_and).i32(11).op(OP.i32_shl)
        .op(OP.i32_or).lset(2);
      e.lget(0).lget(0).op(OP.f64_ne).lget(1).lget(1).op(OP.f64_ne).op(OP.i32_or)
        .if_()
        .lget(2).i32(0x4500).op(OP.i32_or).lset(2)
        .else_()
        .lget(0).lget(1).op(OP.f64_lt)
        .if_()
        .lget(2).i32(0x0100).op(OP.i32_or).lset(2)
        .else_()
        .lget(0).lget(1).op(OP.f64_eq)
        .if_()
        .lget(2).i32(0x4000).op(OP.i32_or).lset(2)
        .end()
        .end()
        .end();
      e.i32(FPU_STATE_ADDR + FPU_OFF.SW).lget(2).i32(0xFFFF).op(OP.i32_and).store32(0);
      return mod.addFunction([VALTYPE.f64, VALTYPE.f64], [], [[1, VALTYPE.i32]], e.w.toUint8Array());
    })();
    fnFpuRoundI32 = (() => {
      const e = new FuncEmitter();
      // param 0: val (f64); local 1: rc (i32), local 2: cw (i32)
      e.i32(FPU_STATE_ADDR + FPU_OFF.CW).load32(0).ltee(2).op(OP.i32_eqz)
        .if_(VALTYPE.i32).i32(0x037F).else_().lget(2).end()
        .i32(10).op(OP.i32_shr_u).i32(3).op(OP.i32_and).lset(1);
      e.lget(1).op(OP.i32_eqz)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_nearest)
        .else_()
        .lget(1).i32(1).op(OP.i32_eq)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_floor)
        .else_()
        .lget(1).i32(2).op(OP.i32_eq)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_ceil)
        .else_()
        .lget(0).op(OP.f64_trunc)
        .end()
        .end()
        .end()
        .truncSatI32S();
      return mod.addFunction([VALTYPE.f64], [VALTYPE.i32], [[2, VALTYPE.i32]], e.w.toUint8Array());
    })();
    fnSafeLoadI64 = (() => {
      const e = new FuncEmitter();
      e.lget(0).gget(G_MEM_BYTES).i32(8).op(OP.i32_sub).op(OP.i32_le_u)
        .if_(VALTYPE.i64)
        .lget(0).load64(0)
        .else_()
        .i64(0)
        .end();
      return mod.addFunction([VALTYPE.i32], [VALTYPE.i64], [], e.w.toUint8Array());
    })();
    fnSafeStoreI64 = (() => {
      const e = new FuncEmitter();
      e.lget(0).i32(0x100).op(OP.i32_sub)
        .gget(G_MEM_BYTES).i32(0x108).op(OP.i32_sub).op(OP.i32_le_u)
        .if_()
        .lget(0).lget(1).store64(0);
      emitSelfModCheck(e, 8);
      e.end();
      return mod.addFunction([VALTYPE.i32, VALTYPE.i64], [], [], e.w.toUint8Array());
    })();
    fnFpuRoundI64 = (() => {
      const e = new FuncEmitter();
      // param 0: val (f64); local 1: rc (i32), local 2: cw (i32)
      e.i32(FPU_STATE_ADDR + FPU_OFF.CW).load32(0).ltee(2).op(OP.i32_eqz)
        .if_(VALTYPE.i32).i32(0x037F).else_().lget(2).end()
        .i32(10).op(OP.i32_shr_u).i32(3).op(OP.i32_and).lset(1);
      e.lget(1).op(OP.i32_eqz)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_nearest)
        .else_()
        .lget(1).i32(1).op(OP.i32_eq)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_floor)
        .else_()
        .lget(1).i32(2).op(OP.i32_eq)
        .if_(VALTYPE.f64)
        .lget(0).op(OP.f64_ceil)
        .else_()
        .lget(0).op(OP.f64_trunc)
        .end()
        .end()
        .end()
        .truncSatI64S();
      return mod.addFunction([VALTYPE.f64], [VALTYPE.i64], [[2, VALTYPE.i32]], e.w.toUint8Array());
    })();
  }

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

  const ALL_ARITH_FLAG_WRITERS = new Set(['ADD', 'SUB', 'CMP', 'AND', 'OR', 'XOR', 'TEST', 'NEG']);
  const FLAG_READERS = new Set([
    'ADC', 'SBB', 'PUSHFD', 'LAHF', 'SAHF',
    'CLC', 'STC', 'CMC', 'SCASB', 'SHRD',
    'INC', 'DEC', 'SHL', 'SAL', 'SHR', 'SAR', 'ROL', 'ROR',
    'BT', 'BTS', 'BTR', 'BTC', 'BSF', 'BSR',
    'LOOPNE', 'LOOPE', 'X87',
  ]);
  const isCondReadOp = (insn, blk) => {
    const op = insn.op;
    if (op.startsWith('SET') && insn.cc !== null) return true;
    if (op.startsWith('CMOV') && insn.cc !== null) return true;
    if (op.startsWith('J') && blk.termKind === 'jcc') return true;
    return false;
  };
  const readsFlagsConservatively = (insn, blk) => {
    const op = insn.op;
    if (isCondReadOp(insn, blk)) return true;
    if (FLAG_READERS.has(op) || FALLBACK_OPS.has(op)) return true;
    if (op === 'LOOPNE' || op === 'LOOPE' || op === 'JECXZ' || blk.termKind === 'jcc_special' && insn === blk.insns[blk.insns.length - 1]) return true;
    return false;
  };

  // Precompute whether each block may read incoming arithmetic flags (CF/OF/ZF/SF/PF) on entry.
  const entryReadsFlagsCache = new Map();
  const blockReadsFlagsOnEntry = (blk) => {
    const cached = entryReadsFlagsCache.get(blk.startVa);
    if (cached !== undefined) return cached;
    let reads = true;
    for (let i = 0; i < blk.insns.length; i++) {
      const insn = blk.insns[i];
      if (readsFlagsConservatively(insn, blk)) {
        reads = true;
        break;
      }
      if (ALL_ARITH_FLAG_WRITERS.has(insn.op)) {
        reads = false;
        break;
      }
      const op = insn.op;
      if (op === 'CALL' || op === 'RET' || op === 'JMP' || op === 'INT3' || op === 'UNKNOWN') {
        reads = true;
        break;
      }
    }
    entryReadsFlagsCache.set(blk.startVa, reads);
    return reads;
  };

  const computeFlagsLiveAfter = (blk) => {
    const n = blk.insns.length;
    const liveAfter = new Array(n);
    let live = true;
    if (blk.termKind === 'jcc') {
      const t = cfg.blockByVa.get(blk.jumpTargetVa);
      const f = cfg.blockByVa.get(blk.fallthroughVa);
      if (t && f && !blockReadsFlagsOnEntry(t) && !blockReadsFlagsOnEntry(f)) {
        live = false;
      }
    } else if (blk.termKind === 'jmp' && blk.jumpTargetVa !== null) {
      const t = cfg.blockByVa.get(blk.jumpTargetVa);
      if (t && !blockReadsFlagsOnEntry(t)) live = false;
    } else if (blk.termKind === 'fallthrough' && blk.fallthroughVa !== null) {
      const f = cfg.blockByVa.get(blk.fallthroughVa);
      if (f && !blockReadsFlagsOnEntry(f)) live = false;
    }
    for (let i = n - 1; i >= 0; i--) {
      const insn = blk.insns[i];
      liveAfter[i] = live;
      const op = insn.op;
      if (ALL_ARITH_FLAG_WRITERS.has(op)) {
        live = false;
      } else if (isCondReadOp(insn, blk) || op === 'ADC' || op === 'SBB' || op === 'PUSHFD' ||
                 op === 'LAHF' || op === 'SAHF' || op === 'CLC' || op === 'STC' || op === 'CMC' ||
                 op === 'SCASB' || op === 'SHRD' || op === 'X87' || FALLBACK_OPS.has(op) ||
                 op === 'LOOPNE' || op === 'LOOPE') {
        live = true;
      } else if ((op === 'INC' || op === 'DEC' || op === 'SHL' || op === 'SAL' || op === 'SHR' || op === 'SAR') && liveAfter[i]) {
        // When live, INC/DEC preserve CF and shifts with count 0 preserve all flags.
        live = true;
      } else if (op === 'ROL' || op === 'ROR' || op === 'BT' || op === 'BTS' || op === 'BTR' || op === 'BTC' || op === 'BSF' || op === 'BSR') {
        if (liveAfter[i]) live = true;
      }
    }
    return liveAfter;
  };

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
  const L_INSTS = 16;
  const L_INIT_BUDGET = 17;
  const L_FTMP0 = 18;
  const L_FTMP1 = 19;

  const REG_NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

  for (const fn of cfg.functions) {
    const K = fn.blocks.length;
    let fnHasX87 = false;
    if (hasX87) {
      for (let bi = 0; bi < K && !fnHasX87; bi++) {
        const insns = fn.blocks[bi].insns;
        for (let ii = 0; ii < insns.length; ii++) {
          if (insns[ii].op === 'X87') { fnHasX87 = true; break; }
        }
      }
    }
    const e = new FuncEmitter();
    const watLines = emitWat ? [] : null;
    if (emitWat) {
      watLines.push(`(func $${fn.name} (param $blk i32) (param $budget i32) (result i32)`);
      watLines.push(`  ;; Entry VA ${hex32(fn.entryVa)}, ${K} basic blocks`);
    }

    const emitReloadCpu = () => {
      for (let r = 0; r < 8; r++) {
        e.gget(G_REG_BASE + r).lset(L_REG_BASE + r);
      }
      e.gget(G_EIP).lset(L_EIP);
      e.gget(G_EFLAGS).lset(L_EFLAGS);
    };

    const emitFlushCpu = () => {
      for (let r = 0; r < 8; r++) {
        e.lget(L_REG_BASE + r).gset(G_REG_BASE + r);
      }
      e.lget(L_EIP).gset(G_EIP);
      e.lget(L_EFLAGS).gset(G_EFLAGS);
    };

    const emitFlushCounters = () => {
      e.gget(G_BLOCKS).lget(L_INIT_BUDGET).lget(L_BUDGET).op(OP.i32_sub).op(OP.i32_add).gset(G_BLOCKS);
      e.lget(L_BUDGET).lset(L_INIT_BUDGET);
      e.gget(G_INSTS).lget(L_INSTS).op(OP.i32_add).gset(G_INSTS);
      e.i32(0).lset(L_INSTS);
    };

    const emitFlushCpuToMem = () => {
      emitFlushCounters();
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).lget(L_REG_BASE + r).store32(0);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).lget(L_EIP).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).lget(L_EFLAGS).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED).gget(G_BLOCKS).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED).gget(G_INSTS).store32(0);
    };

    const emitReloadCpuFromMem = () => {
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).load32(0).lset(L_REG_BASE + r);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).load32(0).lset(L_EIP);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).load32(0).lset(L_EFLAGS);
      e.i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED).load32(0).gset(G_BLOCKS);
      e.i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED).load32(0).gset(G_INSTS);
    };

    // Inline condition code test leaving 0 or 1 on the WASM stack
    const emitInlineCheckCC = (cc) => {
      switch (cc & 15) {
        case 0: e.lget(L_EFLAGS).i32(11).op(OP.i32_shr_u).i32(1).op(OP.i32_and); break; // O
        case 1: e.lget(L_EFLAGS).i32(0x800).op(OP.i32_and).op(OP.i32_eqz); break; // NO
        case 2: e.lget(L_EFLAGS).i32(1).op(OP.i32_and); break; // B/C
        case 3: e.lget(L_EFLAGS).i32(1).op(OP.i32_and).op(OP.i32_eqz); break; // AE/NC
        case 4: e.lget(L_EFLAGS).i32(6).op(OP.i32_shr_u).i32(1).op(OP.i32_and); break; // E/Z
        case 5: e.lget(L_EFLAGS).i32(0x40).op(OP.i32_and).op(OP.i32_eqz); break; // NE/NZ
        case 6: // BE: CF | ZF
          e.lget(L_EFLAGS).i32(1).op(OP.i32_and)
            .lget(L_EFLAGS).i32(6).op(OP.i32_shr_u).i32(1).op(OP.i32_and)
            .op(OP.i32_or);
          break;
        case 7: // A: !(CF | ZF)
          e.lget(L_EFLAGS).i32(0x41).op(OP.i32_and).op(OP.i32_eqz);
          break;
        case 8: e.lget(L_EFLAGS).i32(7).op(OP.i32_shr_u).i32(1).op(OP.i32_and); break; // S
        case 9: e.lget(L_EFLAGS).i32(0x80).op(OP.i32_and).op(OP.i32_eqz); break; // NS
        case 10: e.lget(L_EFLAGS).i32(2).op(OP.i32_shr_u).i32(1).op(OP.i32_and); break; // P
        case 11: e.lget(L_EFLAGS).i32(0x04).op(OP.i32_and).op(OP.i32_eqz); break; // NP
        case 12: // L: SF ^ OF
          e.lget(L_EFLAGS).i32(7).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(11).op(OP.i32_shr_u)
            .op(OP.i32_xor).i32(1).op(OP.i32_and);
          break;
        case 13: // GE: !(SF ^ OF)
          e.lget(L_EFLAGS).i32(7).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(11).op(OP.i32_shr_u)
            .op(OP.i32_xor).i32(1).op(OP.i32_and).i32(1).op(OP.i32_xor);
          break;
        case 14: // LE: ZF | (SF ^ OF)
          e.lget(L_EFLAGS).i32(6).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(7).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(11).op(OP.i32_shr_u)
            .op(OP.i32_xor).op(OP.i32_or).i32(1).op(OP.i32_and);
          break;
        case 15: // G: !(ZF | (SF ^ OF))
          e.lget(L_EFLAGS).i32(6).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(7).op(OP.i32_shr_u)
            .lget(L_EFLAGS).i32(11).op(OP.i32_shr_u)
            .op(OP.i32_xor).op(OP.i32_or).i32(1).op(OP.i32_and).i32(1).op(OP.i32_xor);
          break;
      }
    };

    // Prologue: load CPU state from WASM globals
    emitReloadCpu();
    e.i32(0).lset(L_INSTS);
    e.lget(L_BUDGET).lset(L_INIT_BUDGET);
    if (emitWat) watLines.push(`  ;; Prologue: load EAX..EDI, EIP, EFLAGS from globals`);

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

    // Check $budget <= 0 (or self-modifying write) -> exit
    e.lget(L_BUDGET).i32(0).op(OP.i32_le_s);
    if (hasSelfModWatch) {
      e.gget(G_SELFMOD_WRITTEN).op(OP.i32_or);
    }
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

      // Decrement budget & accumulate instruction counter in locals (flushed on exit/fallback)
      e.lget(L_BUDGET).i32(1).op(OP.i32_sub).lset(L_BUDGET);
      e.lget(L_INSTS).i32(blk.insns.length).op(OP.i32_add).lset(L_INSTS);

      const flagsLiveAfter = computeFlagsLiveAfter(blk);
      let fusedJccPrev = null;
      if (blk.termKind === 'jcc' && blk.insns.length >= 2) {
        const jInsn = blk.insns[blk.insns.length - 1];
        const pInsn = blk.insns[blk.insns.length - 2];
        const flagsDeadAtEnd = !flagsLiveAfter[blk.insns.length - 1];
        if (flagsDeadAtEnd) {
          const cc = jInsn.cc & 15;
          if (pInsn.op === 'CMP' && (cc === 2 || cc === 3 || cc === 4 || cc === 5 || cc === 6 || cc === 7 || cc === 12 || cc === 13 || cc === 14 || cc === 15)) {
            fusedJccPrev = pInsn;
          } else if (pInsn.op === 'TEST' && (cc === 4 || cc === 5 || cc === 8 || cc === 9 || cc === 12 || cc === 13 || cc === 14 || cc === 15)) {
            fusedJccPrev = pInsn;
          } else if ((pInsn.op === 'DEC' || pInsn.op === 'INC' || pInsn.op === 'ADD' || pInsn.op === 'SUB') &&
                     (cc === 4 || cc === 5 || cc === 8 || cc === 9)) {
            fusedJccPrev = pInsn;
          } else if ((pInsn.op === 'AND' || pInsn.op === 'OR' || pInsn.op === 'XOR') &&
                     (cc === 4 || cc === 5 || cc === 8 || cc === 9 || cc === 12 || cc === 13 || cc === 14 || cc === 15)) {
            fusedJccPrev = pInsn;
          }
        }
      }

      const emitExitToBlock = (blkObj, exitDepth) => {
        e.i32(blkObj.startVa).lset(L_EIP);
        e.i32(blkObj.funcId).gset(G_NEXT_FN);
        e.i32(blkObj.localIdx).gset(G_NEXT_BLK);
        e.br(exitDepth);
      };

      const emitFusedCond = (pInsn, ccRaw) => {
        const cc = ccRaw & 15;
        const sz = pInsn.ops[0].size;
        if (pInsn.op === 'CMP') {
          const isSigned = cc >= 12;
          if (isSigned) {
            emitReadOp(pInsn.ops[0]);
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            emitReadOp(pInsn.ops[1]);
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            if (cc === 12) e.op(OP.i32_lt_s);
            else if (cc === 13) e.op(OP.i32_ge_s);
            else if (cc === 14) e.op(OP.i32_le_s);
            else e.op(OP.i32_gt_s);
          } else {
            emitReadOp(pInsn.ops[0]);
            maskVal(sz);
            emitReadOp(pInsn.ops[1]);
            maskVal(sz);
            if (cc === 2) e.op(OP.i32_lt_u);
            else if (cc === 3) e.op(OP.i32_ge_u);
            else if (cc === 4) e.op(OP.i32_eq);
            else if (cc === 5) e.op(OP.i32_ne);
            else if (cc === 6) e.op(OP.i32_le_u);
            else e.op(OP.i32_gt_u);
          }
        } else if (pInsn.op === 'TEST') {
          emitReadOp(pInsn.ops[0]);
          emitReadOp(pInsn.ops[1]);
          e.op(OP.i32_and);
          maskVal(sz);
          if (cc === 4) e.op(OP.i32_eqz);
          else if (cc === 5) e.i32(0).op(OP.i32_ne);
          else if (cc === 8 || cc === 12) e.i32(sz - 1).op(OP.i32_shr_u).i32(1).op(OP.i32_and);
          else if (cc === 9 || cc === 13) e.i32(sz - 1).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_eqz);
          else if (cc === 14) {
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            e.i32(0).op(OP.i32_le_s);
          } else {
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            e.i32(0).op(OP.i32_gt_s);
          }
        } else {
          // DEC/INC/ADD/SUB/AND/OR/XOR: compute result, store to ops[0], test result directly
          if (pInsn.op === 'DEC' || pInsn.op === 'INC') {
            emitReadOp(pInsn.ops[0]);
            e.i32(1).op(pInsn.op === 'INC' ? OP.i32_add : OP.i32_sub);
          } else {
            emitReadOp(pInsn.ops[0]);
            emitReadOp(pInsn.ops[1]);
            if (pInsn.op === 'ADD') e.op(OP.i32_add);
            else if (pInsn.op === 'SUB') e.op(OP.i32_sub);
            else if (pInsn.op === 'AND') e.op(OP.i32_and);
            else if (pInsn.op === 'OR') e.op(OP.i32_or);
            else e.op(OP.i32_xor);
          }
          maskVal(sz);
          e.lset(L_TMP2);
          emitWriteOpFromTmp(pInsn.ops[0], L_TMP2);
          e.lget(L_TMP2);
          if (cc === 4) e.op(OP.i32_eqz);
          else if (cc === 5) e.i32(0).op(OP.i32_ne);
          else if (cc === 8 || cc === 12) e.i32(sz - 1).op(OP.i32_shr_u).i32(1).op(OP.i32_and);
          else if (cc === 9 || cc === 13) e.i32(sz - 1).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_eqz);
          else if (cc === 14) {
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            e.i32(0).op(OP.i32_le_s);
          } else {
            if (sz < 32) e.i32(32 - sz).op(OP.i32_shl).i32(32 - sz).op(OP.i32_shr_s);
            e.i32(0).op(OP.i32_gt_s);
          }
        }
      };

      const tryEmitNativeX87 = (insn) => {
        if (!fnHasX87) return false;
        const op1 = insn.rawOp1;
        const modrm = insn.modrm;
        const isReg = (modrm & 0xC0) === 0xC0;
        const reg = (modrm >> 3) & 7;
        const rm = modrm & 7;

        const emitFpuArithOp = (r) => {
          if (r === 0) e.op(OP.f64_add);
          else if (r === 1) e.op(OP.f64_mul);
          else if (r === 4) e.op(OP.f64_sub);
          else if (r === 6) e.op(OP.f64_div);
        };

        if (!isReg) {
          if (op1 === 0xD8 || op1 === 0xDC) {
            emitCalcAddr(insn.ops[0]);
            e.call(op1 === 0xD8 ? fnSafeLoadF32 : fnSafeLoadF64).lset(L_FTMP0);
            e.i32(0).call(fnFpuGet).lset(L_FTMP1);
            if (reg === 2) {
              e.lget(L_FTMP1).lget(L_FTMP0).call(fnFpuCmp);
            } else if (reg === 3) {
              e.lget(L_FTMP1).lget(L_FTMP0).call(fnFpuCmp);
              e.call(fnFpuPop).op(OP.drop);
            } else if (reg === 5) {
              e.i32(0).lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_sub).call(fnFpuSet);
            } else if (reg === 7) {
              e.i32(0).lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_div).call(fnFpuSet);
            } else {
              e.i32(0).lget(L_FTMP1).lget(L_FTMP0);
              emitFpuArithOp(reg);
              e.call(fnFpuSet);
            }
            return true;
          }
          if (op1 === 0xD9) {
            if (reg === 0) { // FLD m32
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoadF32).call(fnFpuPush);
              return true;
            }
            if (reg === 2) { // FST m32
              emitCalcAddr(insn.ops[0]);
              e.i32(0).call(fnFpuGet).call(fnSafeStoreF32);
              return true;
            }
            if (reg === 3) { // FSTP m32
              emitCalcAddr(insn.ops[0]);
              e.call(fnFpuPop).call(fnSafeStoreF32);
              return true;
            }
            if (reg === 5) { // FLDCW m16
              e.i32(FPU_STATE_ADDR + FPU_OFF.CW);
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoad16).store32(0);
              return true;
            }
            if (reg === 7) { // FNSTCW m16
              emitCalcAddr(insn.ops[0]);
              e.i32(FPU_STATE_ADDR + FPU_OFF.CW).load32(0).ltee(L_TMP0).op(OP.i32_eqz)
                .if_(VALTYPE.i32).i32(0x037F).else_().lget(L_TMP0).end()
                .call(fnSafeStore16);
              return true;
            }
            return false;
          }
          if (op1 === 0xDA || op1 === 0xDE) {
            emitCalcAddr(insn.ops[0]);
            if (op1 === 0xDA) {
              e.call(fnSafeLoad32).op(OP.f64_convert_i32_s).lset(L_FTMP0);
            } else {
              e.call(fnSafeLoad16).i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s).op(OP.f64_convert_i32_s).lset(L_FTMP0);
            }
            e.i32(0).call(fnFpuGet).lset(L_FTMP1);
            if (reg === 2) {
              e.lget(L_FTMP1).lget(L_FTMP0).call(fnFpuCmp);
            } else if (reg === 3) {
              e.lget(L_FTMP1).lget(L_FTMP0).call(fnFpuCmp);
              e.call(fnFpuPop).op(OP.drop);
            } else if (reg === 5) {
              e.i32(0).lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_sub).call(fnFpuSet);
            } else if (reg === 7) {
              e.i32(0).lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_div).call(fnFpuSet);
            } else {
              e.i32(0).lget(L_FTMP1).lget(L_FTMP0);
              emitFpuArithOp(reg);
              e.call(fnFpuSet);
            }
            return true;
          }
          if (op1 === 0xDB) {
            if (reg === 0) { // FILD m32
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoad32).op(OP.f64_convert_i32_s).call(fnFpuPush);
              return true;
            }
            if (reg === 2) { // FIST m32
              emitCalcAddr(insn.ops[0]);
              e.i32(0).call(fnFpuGet).call(fnFpuRoundI32).call(fnSafeStore32);
              return true;
            }
            if (reg === 3) { // FISTP m32
              emitCalcAddr(insn.ops[0]);
              e.call(fnFpuPop).call(fnFpuRoundI32).call(fnSafeStore32);
              return true;
            }
            return false;
          }
          if (op1 === 0xDD) {
            if (reg === 0) { // FLD m64
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoadF64).call(fnFpuPush);
              return true;
            }
            if (reg === 2) { // FST m64
              emitCalcAddr(insn.ops[0]);
              e.i32(0).call(fnFpuGet).call(fnSafeStoreF64);
              return true;
            }
            if (reg === 3) { // FSTP m64
              emitCalcAddr(insn.ops[0]);
              e.call(fnFpuPop).call(fnSafeStoreF64);
              return true;
            }
            if (reg === 7) { // FNSTSW m16
              emitCalcAddr(insn.ops[0]);
              e.i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(~0x3800).op(OP.i32_and)
                .i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).i32(7).op(OP.i32_and).i32(11).op(OP.i32_shl)
                .op(OP.i32_or).call(fnSafeStore16);
              return true;
            }
            return false;
          }
          if (op1 === 0xDF) {
            if (reg === 0) { // FILD m16
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoad16).i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s).op(OP.f64_convert_i32_s).call(fnFpuPush);
              return true;
            }
            if (reg === 2) { // FIST m16
              emitCalcAddr(insn.ops[0]);
              e.i32(0).call(fnFpuGet).call(fnFpuRoundI32).call(fnSafeStore16);
              return true;
            }
            if (reg === 3) { // FISTP m16
              emitCalcAddr(insn.ops[0]);
              e.call(fnFpuPop).call(fnFpuRoundI32).call(fnSafeStore16);
              return true;
            }
            if (reg === 5) { // FILD m64int
              emitCalcAddr(insn.ops[0]);
              e.call(fnSafeLoadI64).op(OP.f64_convert_i64_s).call(fnFpuPush);
              return true;
            }
            if (reg === 7) { // FISTP m64int
              emitCalcAddr(insn.ops[0]);
              e.call(fnFpuPop).call(fnFpuRoundI64).call(fnSafeStoreI64);
              return true;
            }
            return false;
          }
          return false;
        }

        // Register-to-register x87 forms
        if (op1 === 0xD8) {
          e.i32(0).call(fnFpuGet).lset(L_FTMP0);
          e.i32(rm).call(fnFpuGet).lset(L_FTMP1);
          if (reg === 2) {
            e.lget(L_FTMP0).lget(L_FTMP1).call(fnFpuCmp);
          } else if (reg === 3) {
            e.lget(L_FTMP0).lget(L_FTMP1).call(fnFpuCmp);
            e.call(fnFpuPop).op(OP.drop);
          } else if (reg === 5) {
            e.i32(0).lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_sub).call(fnFpuSet);
          } else if (reg === 7) {
            e.i32(0).lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_div).call(fnFpuSet);
          } else {
            e.i32(0).lget(L_FTMP0).lget(L_FTMP1);
            emitFpuArithOp(reg);
            e.call(fnFpuSet);
          }
          return true;
        }
        if (op1 === 0xD9) {
          if (modrm >= 0xC0 && modrm <= 0xC7) { e.i32(rm).call(fnFpuGet).call(fnFpuPush); return true; } // FLD ST(i)
          if (modrm >= 0xC8 && modrm <= 0xCF) { // FXCH ST(i)
            e.i32(0).call(fnFpuGet).lset(L_FTMP0);
            e.i32(rm).call(fnFpuGet).lset(L_FTMP1);
            e.i32(0).lget(L_FTMP1).call(fnFpuSet);
            e.i32(rm).lget(L_FTMP0).call(fnFpuSet);
            return true;
          }
          if (modrm === 0xD0) { return true; } // FNOP
          if (modrm === 0xE0) { e.i32(0).i32(0).call(fnFpuGet).op(OP.f64_neg).call(fnFpuSet); return true; } // FCHS
          if (modrm === 0xE1) { e.i32(0).i32(0).call(fnFpuGet).op(OP.f64_abs).call(fnFpuSet); return true; } // FABS
          if (modrm === 0xE4) { e.i32(0).call(fnFpuGet).f64(0).call(fnFpuCmp); return true; } // FTST
          if (modrm === 0xE8) { e.f64(1.0).call(fnFpuPush); return true; } // FLD1
          if (modrm === 0xEE) { e.f64(0.0).call(fnFpuPush); return true; } // FLDZ
          if (modrm === 0xFA) { e.i32(0).i32(0).call(fnFpuGet).op(OP.f64_sqrt).call(fnFpuSet); return true; } // FSQRT
          if (modrm === 0xFC) { // FRNDINT
            e.i32(0).call(fnFpuGet).lset(L_FTMP0);
            e.i32(FPU_STATE_ADDR + FPU_OFF.CW).load32(0).ltee(L_TMP0).op(OP.i32_eqz)
              .if_(VALTYPE.i32).i32(0x037F).else_().lget(L_TMP0).end()
              .i32(10).op(OP.i32_shr_u).i32(3).op(OP.i32_and).lset(L_TMP0);
            e.i32(0);
            e.lget(L_TMP0).op(OP.i32_eqz).if_(VALTYPE.f64).lget(L_FTMP0).op(OP.f64_nearest)
              .else_().lget(L_TMP0).i32(1).op(OP.i32_eq).if_(VALTYPE.f64).lget(L_FTMP0).op(OP.f64_floor)
              .else_().lget(L_TMP0).i32(2).op(OP.i32_eq).if_(VALTYPE.f64).lget(L_FTMP0).op(OP.f64_ceil)
              .else_().lget(L_FTMP0).op(OP.f64_trunc).end().end().end();
            e.call(fnFpuSet);
            return true;
          }
          return false;
        }
        if (op1 === 0xDA && modrm === 0xE9) { // FUCOMPP
          e.i32(0).call(fnFpuGet).i32(1).call(fnFpuGet).call(fnFpuCmp);
          e.call(fnFpuPop).op(OP.drop);
          e.call(fnFpuPop).op(OP.drop);
          return true;
        }
        if (op1 === 0xDB && modrm === 0xE2) { // FNCLEX
          e.i32(FPU_STATE_ADDR + FPU_OFF.SW)
            .i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(0x7F00).op(OP.i32_and).store32(0);
          return true;
        }
        if (op1 === 0xDB && modrm === 0xE3) { // FNINIT
          e.i32(FPU_STATE_ADDR + FPU_OFF.TOP).i32(0).store32(0);
          e.i32(FPU_STATE_ADDR + FPU_OFF.SW).i32(0).store32(0);
          e.i32(FPU_STATE_ADDR + FPU_OFF.CW).i32(0x037F).store32(0);
          e.i32(FPU_STATE_ADDR + FPU_OFF.TW).i32(0xFFFF).store32(0);
          return true;
        }
        if (op1 === 0xDC && (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7)) {
          e.i32(rm).call(fnFpuGet).lset(L_FTMP0); // a = ST(i)
          e.i32(0).call(fnFpuGet).lset(L_FTMP1);  // b = ST(0)
          e.i32(rm);
          if (reg === 0) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_add);
          else if (reg === 1) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_mul);
          else if (reg === 4) e.lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_sub);
          else if (reg === 5) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_sub);
          else if (reg === 6) e.lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_div);
          else e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_div);
          e.call(fnFpuSet);
          return true;
        }
        if (op1 === 0xDD && (reg === 2 || reg === 3 || reg === 4 || reg === 5)) {
          if (reg === 2) { e.i32(rm).i32(0).call(fnFpuGet).call(fnFpuSet); return true; }
          if (reg === 3) { e.i32(rm).i32(0).call(fnFpuGet).call(fnFpuSet); e.call(fnFpuPop).op(OP.drop); return true; }
          if (reg === 4) { e.i32(0).call(fnFpuGet).i32(rm).call(fnFpuGet).call(fnFpuCmp); return true; }
          e.i32(0).call(fnFpuGet).i32(rm).call(fnFpuGet).call(fnFpuCmp);
          e.call(fnFpuPop).op(OP.drop);
          return true;
        }
        if (op1 === 0xDE) {
          if (modrm === 0xD9) { // FCOMPP
            e.i32(0).call(fnFpuGet).i32(1).call(fnFpuGet).call(fnFpuCmp);
            e.call(fnFpuPop).op(OP.drop);
            e.call(fnFpuPop).op(OP.drop);
            return true;
          }
          if (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7) {
            e.i32(rm).call(fnFpuGet).lset(L_FTMP0); // a = ST(i)
            e.i32(0).call(fnFpuGet).lset(L_FTMP1);  // b = ST(0)
            e.i32(rm);
            if (reg === 0) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_add);
            else if (reg === 1) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_mul);
            else if (reg === 4) e.lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_sub);
            else if (reg === 5) e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_sub);
            else if (reg === 6) e.lget(L_FTMP1).lget(L_FTMP0).op(OP.f64_div);
            else e.lget(L_FTMP0).lget(L_FTMP1).op(OP.f64_div);
            e.call(fnFpuSet);
            e.call(fnFpuPop).op(OP.drop);
            return true;
          }
          return false;
        }
        if (op1 === 0xDF && modrm === 0xE0) { // FNSTSW AX
          e.lget(L_EAX).i32(0xFFFF0000).op(OP.i32_and)
            .i32(FPU_STATE_ADDR + FPU_OFF.SW).load32(0).i32(~0x3800).op(OP.i32_and)
            .i32(FPU_STATE_ADDR + FPU_OFF.TOP).load32(0).i32(7).op(OP.i32_and).i32(11).op(OP.i32_shl)
            .op(OP.i32_or).i32(0xFFFF).op(OP.i32_and)
            .op(OP.i32_or).lset(L_EAX);
          return true;
        }
        return false;
      };

      let handledTerminator = false;

      for (let ii = 0; ii < blk.insns.length; ii++) {
        const insn = blk.insns[ii];
        const flagLive = flagsLiveAfter[ii];
        if (emitWat) watLines.push(`  ;; ${hex32(insn.va)}: ${insn.text}`);
        if (fusedJccPrev && ii === blk.insns.length - 2) continue;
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
          if (!flagLive) {
            e.i32(1).op(op === 'INC' ? OP.i32_add : OP.i32_sub);
            maskVal(size);
            e.lset(L_TMP1);
            emitWriteOpFromTmp(ops[0], L_TMP1);
          } else {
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
          }
        } else if (op === 'ADD' || op === 'SUB' || op === 'CMP') {
          if (op === 'CMP' && !flagLive) continue;
          const size = ops[0].size;
          emitReadOp(ops[0]);
          if (!flagLive) {
            emitReadOp(ops[1]);
            e.op(op === 'ADD' ? OP.i32_add : OP.i32_sub);
            maskVal(size);
            e.lset(L_TMP2);
            emitWriteOpFromTmp(ops[0], L_TMP2);
          } else {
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
          }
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
          if (flagLive) {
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
          }
          emitWriteOpFromTmp(ops[0], L_TMP2);
        } else if (op === 'AND' || op === 'OR' || op === 'XOR' || op === 'TEST') {
          if (op === 'TEST' && !flagLive) continue;
          const size = ops[0].size;
          emitReadOp(ops[0]);
          emitReadOp(ops[1]);
          if (op === 'AND' || op === 'TEST') e.op(OP.i32_and);
          else if (op === 'OR') e.op(OP.i32_or);
          else e.op(OP.i32_xor);
          maskVal(size);
          if (!flagLive) {
            e.lset(L_TMP2);
            emitWriteOpFromTmp(ops[0], L_TMP2);
          } else {
            e.ltee(L_TMP2);
            e.lget(L_EFLAGS);
            emitFlagsLogic(size);
            e.lset(L_EFLAGS);
            if (op !== 'TEST') emitWriteOpFromTmp(ops[0], L_TMP2);
          }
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
          if (flagLive) {
            e.i32(0).lget(L_TMP1).lget(L_TMP2).lget(L_EFLAGS);
            emitFlagsSub(size);
            e.lset(L_EFLAGS);
          }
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
            if (flagLive) {
              e.ltee(L_TMP2).lget(L_EFLAGS);
              emitFlagsLogic(size);
              // Set CF to bit shifted out: (val >> (size - cnt)) & 1
              e.lget(L_TMP0).i32(size).lget(L_TMP1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
            } else {
              e.lset(L_TMP2);
            }
          } else if (op === 'SHR') {
            e.lget(L_TMP0).lget(L_TMP1).op(OP.i32_shr_u);
            maskVal(size);
            if (flagLive) {
              e.ltee(L_TMP2).lget(L_EFLAGS);
              emitFlagsLogic(size);
              e.lget(L_TMP0).lget(L_TMP1).i32(1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
            } else {
              e.lset(L_TMP2);
            }
          } else if (op === 'SAR') {
            const shiftSign = 32 - size;
            e.lget(L_TMP0);
            if (shiftSign > 0) e.i32(shiftSign).op(OP.i32_shl).i32(shiftSign).op(OP.i32_shr_s);
            e.lget(L_TMP1).op(OP.i32_shr_s);
            maskVal(size);
            if (flagLive) {
              e.ltee(L_TMP2).lget(L_EFLAGS);
              emitFlagsLogic(size);
              e.lget(L_TMP0).lget(L_TMP1).i32(1).op(OP.i32_sub).op(OP.i32_shr_u).i32(1).op(OP.i32_and).op(OP.i32_or).lset(L_EFLAGS);
            } else {
              e.lset(L_TMP2);
            }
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
          emitInlineCheckCC(insn.cc);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
        } else if (op.startsWith('CMOV') && insn.cc !== null) {
          emitInlineCheckCC(insn.cc);
          e.if_();
          emitReadOp(ops[1]);
          e.lset(L_TMP0);
          emitWriteOpFromTmp(ops[0], L_TMP0);
          e.end();
        } else if (op === 'BT' || op === 'BTS' || op === 'BTR' || op === 'BTC') {
          const is16 = ops[0].size === 16;
          const bitMask = is16 ? 15 : 31;
          if (ops[0].kind === 'mem' && ops[1].kind === 'reg') {
            emitReadOp(ops[1]);
            if (is16) {
              e.i32(16).op(OP.i32_shl).i32(16).op(OP.i32_shr_s);
            }
            e.ltee(L_TMP2);
            e.i32(bitMask).op(OP.i32_and).lset(L_TMP1);
            emitCalcAddr(ops[0]);
            e.lget(L_TMP2).i32(is16 ? 4 : 5).op(OP.i32_shr_s)
              .i32(is16 ? 1 : 2).op(OP.i32_shl)
              .op(OP.i32_add).ltee(L_ADDR);
            e.call(is16 ? fnSafeLoad16 : fnSafeLoad32).lset(L_TMP0);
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
              e.lget(L_ADDR).lget(L_TMP0).call(is16 ? fnSafeStore16 : fnSafeStore32);
            }
          } else {
            emitReadOp(ops[0]);
            e.lset(L_TMP0);
            emitReadOp(ops[1]);
            e.i32(bitMask).op(OP.i32_and).lset(L_TMP1);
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
          const shift = stepSize === 4 ? 2 : 0;

          if (insn.rep) {
            // Bulk-memory fast path for DF==0, non-zero ECX, safe in-bounds, and non-repeating overlap
            e.lget(L_EFLAGS).i32(0x400).op(OP.i32_and).op(OP.i32_eqz)
              .lget(L_ECX).i32(0).op(OP.i32_ne).op(OP.i32_and)
              .lget(L_ECX).gget(G_MEM_BYTES);
            if (shift > 0) e.i32(shift).op(OP.i32_shr_u);
            e.op(OP.i32_le_u).op(OP.i32_and)
              .if_();
            if (shift > 0) e.lget(L_ECX).i32(shift).op(OP.i32_shl).lset(L_TMP1);
            else e.lget(L_ECX).lset(L_TMP1); // byteLen
            e.gget(G_MEM_BYTES).lget(L_TMP1).op(OP.i32_sub).lset(L_TMP2); // maxOff
            if (isStos) {
              e.lget(L_EDI).i32(0x100).op(OP.i32_ge_u)
                .lget(L_EDI).lget(L_TMP2).op(OP.i32_le_u).op(OP.i32_and)
                .if_();
              if (stepSize === 1) {
                e.lget(L_EDI).lget(L_EAX).lget(L_TMP1).memFill();
              } else {
                // Uniform-byte dword check: ((eax ^ (eax >>> 8)) & 0x00FFFFFF) == 0
                e.lget(L_EAX).lget(L_EAX).i32(8).op(OP.i32_shr_u).op(OP.i32_xor)
                  .i32(0x00FFFFFF).op(OP.i32_and).op(OP.i32_eqz)
                  .if_();
                e.lget(L_EDI).lget(L_EAX).lget(L_TMP1).memFill();
                e.else_();
                e.lget(L_EDI).lset(L_ADDR);
                e.lget(L_ECX).lset(L_TMP0);
                e.loop();
                e.lget(L_ADDR).lget(L_EAX).store32(0);
                e.lget(L_ADDR).i32(4).op(OP.i32_add).lset(L_ADDR);
                e.lget(L_TMP0).i32(1).op(OP.i32_sub).ltee(L_TMP0).brIf(0);
                e.end();
                e.end();
              }
              e.lget(L_EDI).lget(L_TMP1).op(OP.i32_add).lset(L_EDI);
              e.i32(0).lset(L_ECX);
              e.end();
            } else {
              // REP MOVSB / MOVSD: guard against forward-overlapping pattern repeat (esi < edi < esi + byteLen)
              e.lget(L_EDI).i32(0x100).op(OP.i32_ge_u)
                .lget(L_EDI).lget(L_TMP2).op(OP.i32_le_u).op(OP.i32_and)
                .lget(L_ESI).lget(L_TMP2).op(OP.i32_le_u).op(OP.i32_and)
                .lget(L_EDI).lget(L_ESI).op(OP.i32_le_u)
                .lget(L_EDI).lget(L_ESI).lget(L_TMP1).op(OP.i32_add).op(OP.i32_ge_u)
                .op(OP.i32_or).op(OP.i32_and)
                .if_();
              e.lget(L_EDI).lget(L_ESI).lget(L_TMP1).memCopy();
              e.lget(L_ESI).lget(L_TMP1).op(OP.i32_add).lset(L_ESI);
              e.lget(L_EDI).lget(L_TMP1).op(OP.i32_add).lset(L_EDI);
              e.i32(0).lset(L_ECX);
              e.end();
            }
            e.end();
          }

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
            } else if (targetBlk) {
              emitExitToBlock(targetBlk, baseExitDepth);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth);
            }
          } else if (blk.jumpTable && blk.jumpTable.targets.length >= 2) {
            const jt = blk.jumpTable;
            const N = jt.targets.length;
            e.lget(L_REG_BASE + jt.indexReg).ltee(L_TMP0);
            e.i32(N).op(OP.i32_lt_u).if_();
            for (let k = 0; k < N; k++) {
              e.block(VALTYPE.void);
            }
            e.lget(L_TMP0);
            e.w.u8(OP.br_table).uleb(N);
            for (let k = 0; k < N; k++) e.w.uleb(k);
            e.w.uleb(N); // out-of-bounds fallback -> exits if_
            for (let k = 0; k < N; k++) {
              e.end(); // lands here when index == k
              const targetVa = jt.targets[k];
              const targetBlk = cfg.blockByVa.get(targetVa);
              if (targetBlk && targetBlk.funcId === fn.id) {
                e.i32(targetBlk.startVa).lset(L_EIP);
                e.i32(targetBlk.localIdx).lset(L_BLK);
                e.br(baseDispatchDepth + e.innerDepth);
              } else if (targetBlk) {
                emitExitToBlock(targetBlk, baseExitDepth + e.innerDepth);
              } else {
                e.i32(targetVa).lset(L_EIP);
                e.br(baseExitDepth + e.innerDepth);
              }
            }
            e.end(); // end if_
            // Fallback for out-of-bounds index
            emitReadOp(ops[0]);
            e.lset(L_EIP);
            e.br(baseExitDepth);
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

          if (fusedJccPrev && ii === blk.insns.length - 1) {
            emitFusedCond(fusedJccPrev, insn.cc);
          } else {
            emitInlineCheckCC(insn.cc);
          }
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
            } else if (targetBlk) {
              emitExitToBlock(targetBlk, baseExitDepth + 1);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.else_();
            if (fInFn) {
              e.i32(fallBlk.startVa).lset(L_EIP);
              e.i32(fallBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else if (fallBlk) {
              emitExitToBlock(fallBlk, baseExitDepth + 1);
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
            } else if (targetBlk) {
              emitExitToBlock(targetBlk, baseExitDepth + 1);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.else_();
            if (fInFn) {
              e.i32(fallBlk.startVa).lset(L_EIP);
              e.i32(fallBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth + 1);
            } else if (fallBlk) {
              emitExitToBlock(fallBlk, baseExitDepth + 1);
            } else {
              e.i32(blk.fallthroughVa).lset(L_EIP);
              e.br(baseExitDepth + 1);
            }
            e.end();
          }
          handledTerminator = true;
        } else if (op === 'CALL') {
          const fallBlk = cfg.blockByVa.get(blk.fallthroughVa);
          if (fallBlk) {
            // 2-deep Return Address Stack push
            e.gget(G_RET_VA).gset(G_RET_VA2);
            e.gget(G_RET_FN).gset(G_RET_FN2);
            e.gget(G_RET_BLK).gset(G_RET_BLK2);
            e.i32(fallBlk.startVa).gset(G_RET_VA);
            e.i32(fallBlk.funcId).gset(G_RET_FN);
            e.i32(fallBlk.localIdx).gset(G_RET_BLK);
          }
          if (blk.termKind === 'call') {
            e.i32(blk.fallthroughVa);
            emitPush32FromStack();
            const targetBlk = cfg.blockByVa.get(blk.jumpTargetVa);
            if (targetBlk && targetBlk.funcId === fn.id) {
              e.i32(targetBlk.startVa).lset(L_EIP);
              e.i32(targetBlk.localIdx).lset(L_BLK);
              e.br(baseDispatchDepth);
            } else if (targetBlk) {
              emitExitToBlock(targetBlk, baseExitDepth);
            } else {
              e.i32(blk.jumpTargetVa).lset(L_EIP);
              e.br(baseExitDepth);
            }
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
          // 2-deep return address stack prediction
          e.lget(L_EIP).gget(G_RET_VA).op(OP.i32_eq)
            .gget(G_RET_FN).i32(0).op(OP.i32_ge_s)
            .op(OP.i32_and)
            .if_();
          e.gget(G_RET_FN).gset(G_NEXT_FN);
          e.gget(G_RET_BLK).gset(G_NEXT_BLK);
          e.gget(G_RET_VA2).gset(G_RET_VA);
          e.gget(G_RET_FN2).gset(G_RET_FN);
          e.gget(G_RET_BLK2).gset(G_RET_BLK);
          e.i32(-1).gset(G_RET_FN2);
          e.else_();
          e.lget(L_EIP).gget(G_RET_VA2).op(OP.i32_eq)
            .gget(G_RET_FN2).i32(0).op(OP.i32_ge_s)
            .op(OP.i32_and)
            .if_();
          e.gget(G_RET_FN2).gset(G_NEXT_FN);
          e.gget(G_RET_BLK2).gset(G_NEXT_BLK);
          e.i32(-1).gset(G_RET_FN2);
          e.end();
          e.end();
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
        } else if (op === 'SAHF') {
          e.lget(L_EFLAGS).i32(~0xD5).op(OP.i32_and)
            .lget(L_EAX).i32(8).op(OP.i32_shr_u).i32(0xD5).op(OP.i32_and)
            .op(OP.i32_or).lset(L_EFLAGS);
        } else if (op === 'LAHF') {
          e.lget(L_EAX).i32(0xFFFF00FF).op(OP.i32_and)
            .lget(L_EFLAGS).i32(0xD5).op(OP.i32_and).i32(0x02).op(OP.i32_or).i32(8).op(OP.i32_shl)
            .op(OP.i32_or).lset(L_EAX);
        } else if (op === 'X87') {
          if (!tryEmitNativeX87(insn)) {
            emitFlushCpuToMem();
            e.i32(insn.va).call(fnX87Exec).op(OP.drop);
            emitReloadCpuFromMem();
          }
        } else if (FALLBACK_OPS.has(op)) {
          emitFlushCpuToMem();
          e.i32(insn.va).call(fnInterpOne).op(OP.drop);
          emitReloadCpuFromMem();
          e.op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).gset(G_MEM_BYTES);
          e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0).i32(CPU_STATUS.RUNNING).op(OP.i32_ne);
          e.if_();
          e.br(baseExitDepth + 1);
          e.end();
        } else if (op === 'LOOPNE' || op === 'LOOPE' || op === 'JECXZ' || blk.termKind === 'jcc_special') {
          emitFlushCpuToMem();
          e.i32(insn.va).call(fnInterpOne).op(OP.drop);
          emitReloadCpuFromMem();
          e.op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).gset(G_MEM_BYTES);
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
          } else if (fallBlk) {
            emitExitToBlock(fallBlk, baseExitDepth);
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

    // Epilogue: flush batched counters & CPU state back to WASM globals and return $budget
    emitFlushCounters();
    emitFlushCpu();
    e.lget(L_BUDGET);

    if (emitWat) {
      watLines.push(`  ;; Epilogue: flush registers & return remaining budget`);
      watLines.push(`)`);
    }

    const localGroups = fnHasX87
      ? [[16, VALTYPE.i32], [2, VALTYPE.f64]]
      : [[16, VALTYPE.i32]];
    const funcIdx = mod.addFunction(
      [VALTYPE.i32, VALTYPE.i32],
      [VALTYPE.i32],
      localGroups,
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
    const emitLoadGlobals = () => {
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).load32(0).gset(G_REG_BASE + r);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).load32(0).gset(G_EIP);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).load32(0).gset(G_EFLAGS);
      e.i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED).load32(0).gset(G_BLOCKS);
      e.i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED).load32(0).gset(G_INSTS);
      e.op(OP.memory_size).u8(0x00).i32(16).op(OP.i32_shl).gset(G_MEM_BYTES);
    };
    const emitFlushGlobals = () => {
      for (let r = 0; r < 8; r++) {
        e.i32(CPU_STATE_ADDR + r * 4).gget(G_REG_BASE + r).store32(0);
      }
      e.i32(CPU_STATE_ADDR + CPU_OFF.EIP).gget(G_EIP).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.EFLAGS).gget(G_EFLAGS).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED).gget(G_BLOCKS).store32(0);
      e.i32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED).gget(G_INSTS).store32(0);
    };

    // Locals: 1=eip, 2=idx, 3=funcId, 4=localBlk, 5=remBudget, 6=status,
    //         7=fastOp, 8=esp, 9=p0, 10=p1, 11=p2, 12=v0, 13=v1, 14=v2
    const emitFastRet = (stackPopBytes, brToStepDepth) => {
      e.lget(8).call(fnSafeLoad32).gset(G_EIP);
      e.lget(8).i32(stackPopBytes).op(OP.i32_add).gset(G_REG_BASE + 4);
      // 2-deep return target prediction
      e.gget(G_EIP).gget(G_RET_VA).op(OP.i32_eq)
        .gget(G_RET_FN).i32(0).op(OP.i32_ge_s)
        .op(OP.i32_and)
        .if_();
      e.gget(G_RET_FN).gset(G_NEXT_FN);
      e.gget(G_RET_BLK).gset(G_NEXT_BLK);
      e.gget(G_RET_VA2).gset(G_RET_VA);
      e.gget(G_RET_FN2).gset(G_RET_FN);
      e.gget(G_RET_BLK2).gset(G_RET_BLK);
      e.i32(-1).gset(G_RET_FN2);
      e.else_();
      e.gget(G_EIP).gget(G_RET_VA2).op(OP.i32_eq)
        .gget(G_RET_FN2).i32(0).op(OP.i32_ge_s)
        .op(OP.i32_and)
        .if_();
      e.gget(G_RET_FN2).gset(G_NEXT_FN);
      e.gget(G_RET_BLK2).gset(G_NEXT_BLK);
      e.i32(-1).gset(G_RET_FN2);
      e.end();
      e.end();
      e.lget(5).i32(1).op(OP.i32_sub).lset(5);
      e.br(brToStepDepth);
    };

    e.lget(0).lset(5); // remBudget = max_blocks
    emitLoadGlobals();
    e.i32(-1).gset(G_NEXT_FN);
    e.i32(-1).gset(G_RET_FN);
    e.i32(-1).gset(G_RET_FN2);
    if (hasSelfModWatch) e.i32(0).gset(G_SELFMOD_WRITTEN);

    e.block(VALTYPE.void); // $done
    e.loop(VALTYPE.void);  // $step
    // Check status == RUNNING (0)
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0).ltee(6);
    e.i32(CPU_STATUS.RUNNING).op(OP.i32_ne).brIf(1);
    e.lget(5).i32(0).op(OP.i32_le_s).brIf(1);
    if (hasSelfModWatch) e.gget(G_SELFMOD_WRITTEN).brIf(1);

    // Fast-path intra-module predicted target before sentinel/thunk/binary-search checks
    e.gget(G_NEXT_FN).i32(0).op(OP.i32_ge_s).if_();
    e.gget(G_NEXT_FN).lset(3);
    e.gget(G_NEXT_BLK).lset(4);
    e.i32(-1).gset(G_NEXT_FN);
    e.lget(4).lget(5).lget(3).callIndirect(typeBlockFn).lset(5);
    e.br(1);
    e.end();

    e.gget(G_EIP).lset(1);

    // Check CALLBACK_RET_VA
    e.lget(1).i32(CALLBACK_RET_VA).op(OP.i32_eq).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.CALLBACK_DONE).store32(0);
    e.br(2);
    e.end();

    // Check ENTRY_RET_VA
    e.lget(1).i32(ENTRY_RET_VA).op(OP.i32_eq).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.EXIT_CODE).gget(G_REG_BASE).store32(0);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.HALTED).store32(0);
    e.br(2);
    e.end();

    // Check Win32 / COM thunk range [THUNK_BASE, THUNK_END)
    e.lget(1).i32(THUNK_BASE).op(OP.i32_ge_u)
      .lget(1).i32(THUNK_END).op(OP.i32_lt_u)
      .op(OP.i32_and)
      .if_();
    // Depth inside this if: 0=if, 1=$step, 2=$done
    e.lget(1).load32(0).ltee(7);
    e.i32(0).op(OP.i32_ne).if_();
    // Depth: 0=nzIf, 1=thunkIf, 2=$step, 3=$done
    e.block(VALTYPE.void); // $jsThunk (depth 0 inside block => nzIf=1, thunkIf=2, $step=3, $done=4)
    e.gget(G_REG_BASE + 4).lset(8); // esp

    // fastOp == 1: STDCALL1_RET0 (Enter/Leave/Initialize/DeleteCriticalSection)
    e.lget(7).i32(FAST_THUNK_OP.STDCALL1_RET0).op(OP.i32_eq).if_();
    e.i32(0).gset(G_REG_BASE);
    emitFastRet(8, 4); // depth: opIf=0, $jsThunk=1, nzIf=2, thunkIf=3, $step=4
    e.end();

    // fastOp == 2: GET_LAST_ERROR
    e.lget(7).i32(FAST_THUNK_OP.GET_LAST_ERROR).op(OP.i32_eq).if_();
    e.i32(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.LAST_ERROR).load32(0).gset(G_REG_BASE);
    emitFastRet(4, 4);
    e.end();

    // fastOp == 3: SET_LAST_ERROR
    e.lget(7).i32(FAST_THUNK_OP.SET_LAST_ERROR).op(OP.i32_eq).if_();
    e.i32(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.LAST_ERROR)
      .lget(8).i32(4).op(OP.i32_add).call(fnSafeLoad32)
      .store32(0);
    e.i32(0).gset(G_REG_BASE);
    emitFastRet(8, 4);
    e.end();

    // fastOp == 4: TLS_GET_VALUE (slots < TLS_TABLE_SLOTS)
    e.lget(7).i32(FAST_THUNK_OP.TLS_GET_VALUE).op(OP.i32_eq).if_();
    e.lget(8).i32(4).op(OP.i32_add).call(fnSafeLoad32).ltee(9);
    e.i32(TLS_TABLE_SLOTS).op(OP.i32_ge_u).brIf(1); // fallback to $jsThunk
    e.i32(TLS_TABLE_ADDR).lget(9).i32(2).op(OP.i32_shl).op(OP.i32_add).load32(0).gset(G_REG_BASE);
    emitFastRet(8, 4);
    e.end();

    // fastOp == 5: INTERSECT_RECT
    e.lget(7).i32(FAST_THUNK_OP.INTERSECT_RECT).op(OP.i32_eq).if_();
    e.lget(8).i32(4).op(OP.i32_add).call(fnSafeLoad32).lset(9);  // dst
    e.lget(8).i32(8).op(OP.i32_add).call(fnSafeLoad32).lset(10); // a
    e.lget(8).i32(12).op(OP.i32_add).call(fnSafeLoad32).lset(11); // b
    // If any pointer is NULL, return 0
    e.lget(9).op(OP.i32_eqz)
      .lget(10).op(OP.i32_eqz).op(OP.i32_or)
      .lget(11).op(OP.i32_eqz).op(OP.i32_or)
      .if_();
    e.i32(0).gset(G_REG_BASE);
    emitFastRet(16, 5); // innerIf=0, opIf=1, $jsThunk=2, nzIf=3, thunkIf=4, $step=5
    e.end();
    // Bounds check all three 16-byte RECTs in [0x100, G_MEM_BYTES - 16]; fallback to $jsThunk if out of range
    e.gget(G_MEM_BYTES).i32(0x110).op(OP.i32_sub).lset(12); // maxOff = memBytes - 0x110
    e.lget(9).i32(0x100).op(OP.i32_sub).lget(12).op(OP.i32_gt_u)
      .lget(10).i32(0x100).op(OP.i32_sub).lget(12).op(OP.i32_gt_u).op(OP.i32_or)
      .lget(11).i32(0x100).op(OP.i32_sub).lget(12).op(OP.i32_gt_u).op(OP.i32_or)
      .brIf(1); // fallback to $jsThunk
    // l = max_s(a[0], b[0]) -> local 12
    e.lget(10).load32(0).lset(12);
    e.lget(11).load32(0).lset(13);
    e.lget(12).lget(13).lget(12).lget(13).op(OP.i32_gt_s).op(OP.select).lset(12);
    // t = max_s(a[4], b[4]) -> local 13
    e.lget(10).load32(4).lset(13);
    e.lget(11).load32(4).lset(14);
    e.lget(13).lget(14).lget(13).lget(14).op(OP.i32_gt_s).op(OP.select).lset(13);
    // r = min_s(a[8], b[8]) -> local 14
    e.lget(10).load32(8).lset(14);
    e.lget(11).load32(8).lset(7); // reuse local 7 (no longer needed)
    e.lget(14).lget(7).lget(14).lget(7).op(OP.i32_lt_s).op(OP.select).lset(14);
    // bt = min_s(a[12], b[12]) -> local 7
    e.lget(10).load32(12).lset(10); // reuse local 10
    e.lget(11).load32(12).lset(11); // reuse local 11
    e.lget(10).lget(11).lget(10).lget(11).op(OP.i32_lt_s).op(OP.select).lset(7);
    // If l >= r || t >= bt -> zero rect, EAX=0; else store (l,t,r,bt), EAX=1
    e.lget(12).lget(14).op(OP.i32_ge_s)
      .lget(13).lget(7).op(OP.i32_ge_s).op(OP.i32_or)
      .if_();
    e.lget(9).i32(0).store32(0);
    e.lget(9).i32(0).store32(4);
    e.lget(9).i32(0).store32(8);
    e.lget(9).i32(0).store32(12);
    e.i32(0).gset(G_REG_BASE);
    e.else_();
    e.lget(9).lget(12).store32(0);
    e.lget(9).lget(13).store32(4);
    e.lget(9).lget(14).store32(8);
    e.lget(9).lget(7).store32(12);
    e.i32(1).gset(G_REG_BASE);
    e.end();
    emitFastRet(16, 4);
    e.end();

    // fastOp == 6: GET_TIME_MS (cached TIME_MS for 32 polls, then JS refresh)
    e.lget(7).i32(FAST_THUNK_OP.GET_TIME_MS).op(OP.i32_eq).if_();
    e.i32(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS).load32(0).ltee(12);
    e.op(OP.i32_eqz).brIf(1); // fallback to $jsThunk to refresh TIME_MS
    e.i32(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS)
      .lget(12).i32(1).op(OP.i32_sub)
      .store32(0);
    e.i32(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_MS).load32(0).gset(G_REG_BASE);
    emitFastRet(4, 4);
    e.end();

    e.end(); // end $jsThunk
    e.end(); // end nzIf

    emitFlushGlobals();
    e.lget(1).call(fnWin32Thunk).lset(6);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).lget(6).store32(0);
    emitLoadGlobals();
    e.i32(-1).gset(G_NEXT_FN);
    e.i32(-1).gset(G_RET_FN);
    e.i32(-1).gset(G_RET_FN2);
    e.lget(5).i32(1).op(OP.i32_sub).lset(5);
    e.br(1); // continue loop (which checks status == 0)
    e.end();

    // Binary search over block directory (G_NEXT_FN was already fast-pathed at loop top)
    e.lget(1).call(fnLookupBlock).ltee(2);
    e.i32(0).op(OP.i32_lt_s).if_();
    e.i32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA).lget(1).store32(0);
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).i32(CPU_STATUS.UNMAPPED_EIP).store32(0);
    e.br(2); // if -> $step -> $done
    e.end();
    e.i32(blockDirAddr).lget(2).i32(12).op(OP.i32_mul).op(OP.i32_add).lset(2);
    e.lget(2).load32(4).lset(3); // funcId
    e.lget(2).load32(8).lset(4); // localBlk

    // Dispatch localBlk & funcId via call_indirect
    e.lget(4).lget(5).lget(3).callIndirect(typeBlockFn).lset(5);
    e.br(0);
    e.end().end();
    emitFlushGlobals();
    e.i32(CPU_STATE_ADDR + CPU_OFF.STATUS).load32(0);
    return mod.addFunction([VALTYPE.i32], [VALTYPE.i32], [[14, VALTYPE.i32]], e.w.toUint8Array());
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
