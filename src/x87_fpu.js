import { CPU_OFF, CPU_STATE_ADDR, FPU_OFF, FPU_STATE_ADDR, TEB_BASE } from './memory_layout.js';

const L2E = Math.LOG2E;
const L2T = Math.log2(10);
const LG2 = Math.LOG10E * Math.LN2;
const LN2 = Math.LN2;

function getReg(dv, reg) {
  return dv.getUint32(CPU_STATE_ADDR + reg * 4, true);
}

function setReg(dv, reg, val) {
  dv.setUint32(CPU_STATE_ADDR + reg * 4, val >>> 0, true);
}

function calcMemAddr(dv, m) {
  let addr = m.fs ? TEB_BASE : 0;
  if (m.base >= 0) addr += getReg(dv, m.base);
  if (m.index >= 0) addr += getReg(dv, m.index) * m.scale;
  addr += m.disp | 0;
  return addr >>> 0;
}

function fpuTop(dv) {
  return dv.getUint32(FPU_STATE_ADDR + FPU_OFF.TOP, true) & 7;
}

function setFpuTop(dv, top) {
  const t = top & 7;
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.TOP, t, true);
  let sw = dv.getUint32(FPU_STATE_ADDR + FPU_OFF.SW, true);
  sw = (sw & ~0x3800) | (t << 11);
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.SW, sw, true);
}

function stGet(dv, i) {
  const phys = (fpuTop(dv) + (i & 7)) & 7;
  return dv.getFloat64(FPU_STATE_ADDR + FPU_OFF.REGS + phys * 8, true);
}

function stSet(dv, i, val) {
  const phys = (fpuTop(dv) + (i & 7)) & 7;
  dv.setFloat64(FPU_STATE_ADDR + FPU_OFF.REGS + phys * 8, val, true);
}

function stPush(dv, val) {
  const t = (fpuTop(dv) - 1) & 7;
  setFpuTop(dv, t);
  dv.setFloat64(FPU_STATE_ADDR + FPU_OFF.REGS + t * 8, val, true);
}

function stPop(dv) {
  const t = fpuTop(dv);
  const v = dv.getFloat64(FPU_STATE_ADDR + FPU_OFF.REGS + t * 8, true);
  setFpuTop(dv, (t + 1) & 7);
  return v;
}

function getCW(dv) {
  const cw = dv.getUint32(FPU_STATE_ADDR + FPU_OFF.CW, true);
  return cw === 0 ? 0x037F : cw;
}

function getSW(dv) {
  const t = fpuTop(dv);
  return (dv.getUint32(FPU_STATE_ADDR + FPU_OFF.SW, true) & ~0x3800) | (t << 11);
}

function setSW(dv, sw) {
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.SW, sw & 0xFFFF, true);
}

function setCompareFlags(dv, a, b) {
  let sw = getSW(dv) & ~0x4500; // clear C3, C2, C0
  if (Number.isNaN(a) || Number.isNaN(b)) {
    sw |= 0x4500;
  } else if (a > b) {
    // C3=0, C2=0, C0=0
  } else if (a < b) {
    sw |= 0x0100; // C0=1
  } else {
    sw |= 0x4000; // C3=1
  }
  setSW(dv, sw);
}

function roundByCW(val, cw) {
  if (!Number.isFinite(val)) return val;
  const rc = (cw >> 10) & 3;
  if (rc === 0) {
    // Round to nearest even
    const r = Math.round(val);
    if (Math.abs(val - Math.floor(val) - 0.5) === 0 && (Math.abs(Math.floor(val)) % 2 === 0)) {
      return Math.floor(val);
    }
    return r;
  }
  if (rc === 1) return Math.floor(val);
  if (rc === 2) return Math.ceil(val);
  return Math.trunc(val); // rc === 3: chop toward zero (MSVC _ftol!)
}

function readF80(dv, addr) {
  const lo = dv.getBigUint64(addr, true);
  const expSign = dv.getUint16(addr + 8, true);
  const sign = (expSign & 0x8000) ? -1 : 1;
  const exp = expSign & 0x7FFF;
  if (exp === 0 && lo === 0n) return sign * 0;
  if (exp === 0x7FFF) return sign * Infinity;
  const mant = Number(lo) * Math.pow(2, -63);
  return sign * mant * Math.pow(2, exp - 16383);
}

function writeF80(dv, addr, val) {
  if (val === 0) {
    dv.setBigUint64(addr, 0n, true);
    dv.setUint16(addr + 8, Object.is(val, -0) ? 0x8000 : 0, true);
    return;
  }
  const sign = val < 0 ? 0x8000 : 0;
  let abs = Math.abs(val);
  if (!Number.isFinite(abs)) {
    dv.setBigUint64(addr, 0x8000000000000000n, true);
    dv.setUint16(addr + 8, sign | 0x7FFF, true);
    return;
  }
  const e = Math.floor(Math.log2(abs));
  const scaled = abs * Math.pow(2, 63 - e);
  const expBits = e + 16383;
  dv.setBigUint64(addr, BigInt(Math.round(scaled)), true);
  dv.setUint16(addr + 8, sign | (expBits & 0x7FFF), true);
}

export function initFpu(memory) {
  const dv = new DataView(memory.buffer);
  for (let i = 0; i < 8; i++) {
    dv.setFloat64(FPU_STATE_ADDR + FPU_OFF.REGS + i * 8, 0, true);
  }
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.TOP, 0, true);
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.SW, 0, true);
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.CW, 0x037F, true);
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.TW, 0xFFFF, true);
}

function readMemInt(dv, addr, op1) {
  if (op1 === 0xDA || op1 === 0xDB) return dv.getInt32(addr, true);
  return dv.getInt16(addr, true);
}

function readMemFloat(dv, addr, op1) {
  if (op1 === 0xD8 || op1 === 0xD9) return dv.getFloat32(addr, true);
  return dv.getFloat64(addr, true);
}

/**
 * Execute a decoded x87 FPU instruction (`insn.op === 'X87'`).
 */
export function execX87(memory, insn, cachedDv = null) {
  const dv = cachedDv || new DataView(memory.buffer);
  const op1 = insn.rawOp1;
  const modrm = insn.modrm;
  const isReg = (modrm & 0xC0) === 0xC0;
  const reg = (modrm >> 3) & 7;
  const rm = modrm & 7;

  if (!isReg) {
    const addr = calcMemAddr(dv, insn.ops[0]);
    if (op1 === 0xD8 || op1 === 0xDC) {
      const src = readMemFloat(dv, addr, op1);
      const st0 = stGet(dv, 0);
      switch (reg) {
        case 0: stSet(dv, 0, st0 + src); break; // FADD
        case 1: stSet(dv, 0, st0 * src); break; // FMUL
        case 2: setCompareFlags(dv, st0, src); break; // FCOM
        case 3: setCompareFlags(dv, st0, src); stPop(dv); break; // FCOMP
        case 4: stSet(dv, 0, st0 - src); break; // FSUB
        case 5: stSet(dv, 0, src - st0); break; // FSUBR
        case 6: stSet(dv, 0, st0 / src); break; // FDIV
        case 7: stSet(dv, 0, src / st0); break; // FDIVR
      }
      return;
    }
    if (op1 === 0xD9) {
      switch (reg) {
        case 0: stPush(dv, dv.getFloat32(addr, true)); break; // FLD m32
        case 2: dv.setFloat32(addr, stGet(dv, 0), true); break; // FST m32
        case 3: dv.setFloat32(addr, stPop(dv), true); break; // FSTP m32
        case 5: dv.setUint32(FPU_STATE_ADDR + FPU_OFF.CW, dv.getUint16(addr, true), true); break; // FLDCW
        case 7: dv.setUint16(addr, getCW(dv), true); break; // FNSTCW
        default: break; // FLDENV / FNSTENV
      }
      return;
    }
    if (op1 === 0xDA || op1 === 0xDE) {
      const src = readMemInt(dv, addr, op1);
      const st0 = stGet(dv, 0);
      switch (reg) {
        case 0: stSet(dv, 0, st0 + src); break; // FIADD
        case 1: stSet(dv, 0, st0 * src); break; // FIMUL
        case 2: setCompareFlags(dv, st0, src); break; // FICOM
        case 3: setCompareFlags(dv, st0, src); stPop(dv); break; // FICOMP
        case 4: stSet(dv, 0, st0 - src); break; // FISUB
        case 5: stSet(dv, 0, src - st0); break; // FISUBR
        case 6: stSet(dv, 0, st0 / src); break; // FIDIV
        case 7: stSet(dv, 0, src / st0); break; // FIDIVR
      }
      return;
    }
    if (op1 === 0xDB) {
      const cw = getCW(dv);
      switch (reg) {
        case 0: stPush(dv, dv.getInt32(addr, true)); break; // FILD m32
        case 2: dv.setInt32(addr, roundByCW(stGet(dv, 0), cw) | 0, true); break; // FIST m32
        case 3: dv.setInt32(addr, roundByCW(stPop(dv), cw) | 0, true); break; // FISTP m32
        case 5: stPush(dv, readF80(dv, addr)); break; // FLD m80
        case 7: writeF80(dv, addr, stPop(dv)); break; // FSTP m80
      }
      return;
    }
    if (op1 === 0xDD) {
      switch (reg) {
        case 0: stPush(dv, dv.getFloat64(addr, true)); break; // FLD m64
        case 2: dv.setFloat64(addr, stGet(dv, 0), true); break; // FST m64
        case 3: dv.setFloat64(addr, stPop(dv), true); break; // FSTP m64
        case 7: dv.setUint16(addr, getSW(dv), true); break; // FNSTSW m16
        default: break; // FRSTOR / FNSAVE
      }
      return;
    }
    if (op1 === 0xDF) {
      const cw = getCW(dv);
      switch (reg) {
        case 0: stPush(dv, dv.getInt16(addr, true)); break; // FILD m16
        case 2: dv.setInt16(addr, roundByCW(stGet(dv, 0), cw), true); break; // FIST m16
        case 3: dv.setInt16(addr, roundByCW(stPop(dv), cw), true); break; // FISTP m16
        case 5: stPush(dv, Number(dv.getBigInt64(addr, true))); break; // FILD m64
        case 7: {
          const v = roundByCW(stPop(dv), cw);
          dv.setBigInt64(addr, BigInt(Math.trunc(Number.isFinite(v) ? v : 0)), true);
          break;
        }
      }
      return;
    }
    return;
  }

  // Register-to-register x87 forms
  if (op1 === 0xD8) {
    const a = stGet(dv, 0), b = stGet(dv, rm);
    switch (reg) {
      case 0: stSet(dv, 0, a + b); break;
      case 1: stSet(dv, 0, a * b); break;
      case 2: setCompareFlags(dv, a, b); break;
      case 3: setCompareFlags(dv, a, b); stPop(dv); break;
      case 4: stSet(dv, 0, a - b); break;
      case 5: stSet(dv, 0, b - a); break;
      case 6: stSet(dv, 0, a / b); break;
      case 7: stSet(dv, 0, b / a); break;
    }
    return;
  }
  if (op1 === 0xD9) {
    if (modrm >= 0xC0 && modrm <= 0xC7) { stPush(dv, stGet(dv, rm)); return; } // FLD ST(i)
    if (modrm >= 0xC8 && modrm <= 0xCF) { // FXCH ST(i)
      const a = stGet(dv, 0), b = stGet(dv, rm);
      stSet(dv, 0, b);
      stSet(dv, rm, a);
      return;
    }
    switch (modrm) {
      case 0xD0: return; // FNOP
      case 0xE0: stSet(dv, 0, -stGet(dv, 0)); return; // FCHS
      case 0xE1: stSet(dv, 0, Math.abs(stGet(dv, 0))); return; // FABS
      case 0xE4: setCompareFlags(dv, stGet(dv, 0), 0); return; // FTST
      case 0xE5: { // FXAM
        const v = stGet(dv, 0);
        let sw = getSW(dv) & ~0x4700;
        if (v < 0 || Object.is(v, -0)) sw |= 0x0200;
        if (Number.isNaN(v)) sw |= 0x0100;
        else if (!Number.isFinite(v)) sw |= 0x0500;
        else if (v === 0) sw |= 0x4000;
        else sw |= 0x0400;
        setSW(dv, sw);
        return;
      }
      case 0xE8: stPush(dv, 1.0); return; // FLD1
      case 0xE9: stPush(dv, L2T); return; // FLDL2T
      case 0xEA: stPush(dv, L2E); return; // FLDL2E
      case 0xEB: stPush(dv, Math.PI); return; // FLDPI
      case 0xEC: stPush(dv, LG2); return; // FLDLG2
      case 0xED: stPush(dv, LN2); return; // FLDLN2
      case 0xEE: stPush(dv, 0.0); return; // FLDZ
      case 0xF0: stSet(dv, 0, Math.pow(2, stGet(dv, 0)) - 1); return; // F2XM1
      case 0xF1: { const x = stPop(dv); stSet(dv, 0, stGet(dv, 0) * Math.log2(x)); return; } // FYL2X
      case 0xF2: stSet(dv, 0, Math.tan(stGet(dv, 0))); stPush(dv, 1.0); return; // FPTAN
      case 0xF3: { const x = stPop(dv); stSet(dv, 0, Math.atan2(stGet(dv, 0), x)); return; } // FPATAN
      case 0xF6: setFpuTop(dv, fpuTop(dv) - 1); return; // FDECSTP
      case 0xF7: setFpuTop(dv, fpuTop(dv) + 1); return; // FINCSTP
      case 0xF8: stSet(dv, 0, stGet(dv, 0) % stGet(dv, 1)); return; // FPREM
      case 0xFA: stSet(dv, 0, Math.sqrt(stGet(dv, 0))); return; // FSQRT
      case 0xFB: { const v = stGet(dv, 0); stSet(dv, 0, Math.sin(v)); stPush(dv, Math.cos(v)); return; } // FSINCOS
      case 0xFC: stSet(dv, 0, roundByCW(stGet(dv, 0), getCW(dv))); return; // FRNDINT
      case 0xFD: stSet(dv, 0, stGet(dv, 0) * Math.pow(2, Math.trunc(stGet(dv, 1)))); return; // FSCALE
      case 0xFE: stSet(dv, 0, Math.sin(stGet(dv, 0))); return; // FSIN
      case 0xFF: stSet(dv, 0, Math.cos(stGet(dv, 0))); return; // FCOS
    }
    return;
  }
  if (op1 === 0xDA) {
    if (modrm === 0xE9) { setCompareFlags(dv, stGet(dv, 0), stGet(dv, 1)); stPop(dv); stPop(dv); } // FUCOMPP
    return;
  }
  if (op1 === 0xDB) {
    if (modrm === 0xE2) { setSW(dv, getSW(dv) & 0x7F00); return; } // FNCLEX
    if (modrm === 0xE3) { initFpu(memory); return; } // FNINIT
    return;
  }
  if (op1 === 0xDC) {
    const a = stGet(dv, rm), b = stGet(dv, 0);
    switch (reg) {
      case 0: stSet(dv, rm, a + b); break;
      case 1: stSet(dv, rm, a * b); break;
      case 4: stSet(dv, rm, b - a); break; // FSUBR ST(i), ST(0)
      case 5: stSet(dv, rm, a - b); break; // FSUB ST(i), ST(0)
      case 6: stSet(dv, rm, b / a); break; // FDIVR ST(i), ST(0)
      case 7: stSet(dv, rm, a / b); break; // FDIV ST(i), ST(0)
    }
    return;
  }
  if (op1 === 0xDD) {
    switch (reg) {
      case 2: stSet(dv, rm, stGet(dv, 0)); break; // FST ST(i)
      case 3: stSet(dv, rm, stGet(dv, 0)); stPop(dv); break; // FSTP ST(i)
      case 4: setCompareFlags(dv, stGet(dv, 0), stGet(dv, rm)); break; // FUCOM
      case 5: setCompareFlags(dv, stGet(dv, 0), stGet(dv, rm)); stPop(dv); break; // FUCOMP
    }
    return;
  }
  if (op1 === 0xDE) {
    if (modrm === 0xD9) { setCompareFlags(dv, stGet(dv, 0), stGet(dv, 1)); stPop(dv); stPop(dv); return; } // FCOMPP
    const a = stGet(dv, rm), b = stGet(dv, 0);
    switch (reg) {
      case 0: stSet(dv, rm, a + b); stPop(dv); break; // FADDP
      case 1: stSet(dv, rm, a * b); stPop(dv); break; // FMULP
      case 4: stSet(dv, rm, b - a); stPop(dv); break; // FSUBRP
      case 5: stSet(dv, rm, a - b); stPop(dv); break; // FSUBP
      case 6: stSet(dv, rm, b / a); stPop(dv); break; // FDIVRP
      case 7: stSet(dv, rm, a / b); stPop(dv); break; // FDIVP
    }
    return;
  }
  if (op1 === 0xDF) {
    if (modrm === 0xE0) { // FNSTSW AX
      const eax = getReg(dv, 0);
      setReg(dv, 0, (eax & 0xFFFF0000) | (getSW(dv) & 0xFFFF));
    }
  }
}
