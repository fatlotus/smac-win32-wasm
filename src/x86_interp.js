import { CPU_OFF, CPU_STATE_ADDR, CPU_STATUS, EFLAGS, TEB_BASE } from './memory_layout.js';
import { execX87 } from './x87_fpu.js';
import { decodeInstruction } from './x86_decoder.js';

function getReg(dv, r) { return dv.getUint32(CPU_STATE_ADDR + r * 4, true); }
function setReg(dv, r, v) { dv.setUint32(CPU_STATE_ADDR + r * 4, v >>> 0, true); }

function getRegSz(dv, r, sz) {
  if (sz === 32) return getReg(dv, r);
  if (sz === 16) return getReg(dv, r) & 0xFFFF;
  return r < 4 ? (getReg(dv, r) & 0xFF) : ((getReg(dv, r - 4) >>> 8) & 0xFF);
}

function setRegSz(dv, r, sz, val) {
  if (sz === 32) { setReg(dv, r, val); return; }
  if (sz === 16) { setReg(dv, r, (getReg(dv, r) & 0xFFFF0000) | (val & 0xFFFF)); return; }
  if (r < 4) setReg(dv, r, (getReg(dv, r) & 0xFFFFFF00) | (val & 0xFF));
  else setReg(dv, r - 4, (getReg(dv, r - 4) & 0xFFFF00FF) | ((val & 0xFF) << 8));
}

function calcAddr(dv, m) {
  let addr = m.fs ? TEB_BASE : 0;
  if (m.base >= 0) addr += getReg(dv, m.base);
  if (m.index >= 0) addr += getReg(dv, m.index) * m.scale;
  return (addr + (m.disp | 0)) >>> 0;
}

function safeLoad(dv, addr, sz) {
  if (addr + (sz >> 3) > dv.byteLength) return 0;
  if (sz === 32) return dv.getUint32(addr, true);
  if (sz === 16) return dv.getUint16(addr, true);
  return dv.getUint8(addr);
}

function safeStore(dv, addr, sz, val) {
  if (addr < 0x100 || addr + (sz >> 3) > dv.byteLength) return;
  if (sz === 32) dv.setUint32(addr, val >>> 0, true);
  else if (sz === 16) dv.setUint16(addr, val & 0xFFFF, true);
  else dv.setUint8(addr, val & 0xFF);
}

function readOp(dv, op) {
  if (op.kind === 'reg') return getRegSz(dv, op.reg, op.size);
  if (op.kind === 'imm') return op.size === 8 ? (op.val & 0xFF) : op.size === 16 ? (op.val & 0xFFFF) : (op.val >>> 0);
  return safeLoad(dv, calcAddr(dv, op), op.size);
}

function writeOp(dv, op, val) {
  if (op.kind === 'reg') setRegSz(dv, op.reg, op.size, val);
  else if (op.kind === 'mem') safeStore(dv, calcAddr(dv, op), op.size, val);
}

function parity8(v) {
  let x = v & 0xFF;
  x ^= x >> 4;
  x ^= x >> 2;
  x ^= x >> 1;
  return (x & 1) === 0 ? EFLAGS.PF : 0;
}

function maskSz(v, sz) {
  return sz === 8 ? (v & 0xFF) : sz === 16 ? (v & 0xFFFF) : (v >>> 0);
}

function signBit(v, sz) {
  return sz === 8 ? ((v >>> 7) & 1) : sz === 16 ? ((v >>> 15) & 1) : ((v >>> 31) & 1);
}

function flagsAdd(old, a, b, res, sz) {
  const m = sz === 8 ? 0xFF : sz === 16 ? 0xFFFF : 0xFFFFFFFF;
  const ua = a & m, ub = b & m, ur = res & m;
  const cf = (ua + ub) > m ? EFLAGS.CF : 0;
  const of = (signBit(ua ^ ur, sz) & signBit(ub ^ ur, sz)) ? EFLAGS.OF : 0;
  return (old & EFLAGS.DF) | cf | of | (ur === 0 ? EFLAGS.ZF : 0) | (signBit(ur, sz) ? EFLAGS.SF : 0) | parity8(ur);
}

function flagsSub(old, a, b, res, sz) {
  const m = sz === 8 ? 0xFF : sz === 16 ? 0xFFFF : 0xFFFFFFFF;
  const ua = a >>> 0, ub = b >>> 0, ur = maskSz(res, sz);
  const cf = (ua & m) < (ub & m) ? EFLAGS.CF : 0;
  const of = (signBit(ua ^ ub, sz) & signBit(ua ^ ur, sz)) ? EFLAGS.OF : 0;
  return (old & EFLAGS.DF) | cf | of | (ur === 0 ? EFLAGS.ZF : 0) | (signBit(ur, sz) ? EFLAGS.SF : 0) | parity8(ur);
}

function flagsLogic(old, res, sz) {
  const ur = maskSz(res, sz);
  return (old & EFLAGS.DF) | (ur === 0 ? EFLAGS.ZF : 0) | (signBit(ur, sz) ? EFLAGS.SF : 0) | parity8(ur);
}

function checkCC(cc, f) {
  const cf = (f & EFLAGS.CF) !== 0;
  const pf = (f & EFLAGS.PF) !== 0;
  const zf = (f & EFLAGS.ZF) !== 0;
  const sf = (f & EFLAGS.SF) !== 0;
  const of = (f & EFLAGS.OF) !== 0;
  switch (cc & 15) {
    case 0: return of;
    case 1: return !of;
    case 2: return cf;
    case 3: return !cf;
    case 4: return zf;
    case 5: return !zf;
    case 6: return cf || zf;
    case 7: return !cf && !zf;
    case 8: return sf;
    case 9: return !sf;
    case 10: return pf;
    case 11: return !pf;
    case 12: return sf !== of;
    case 13: return sf === of;
    case 14: return zf || sf !== of;
    case 15: return !zf && sf === of;
  }
  return false;
}

function push32(dv, val) {
  const esp = (getReg(dv, 4) - 4) >>> 0;
  setReg(dv, 4, esp);
  safeStore(dv, esp, 32, val);
}

function pop32(dv) {
  const esp = getReg(dv, 4);
  const v = safeLoad(dv, esp, 32);
  setReg(dv, 4, (esp + 4) >>> 0);
  return v;
}

/**
 * Execute exactly one IA-32 instruction at `va` (used both for `_SELFMOD` sections
 * and as a WASM fallback helper for rare/complex instructions like PUSHAD, SCAS, CMPS, X87).
 * Returns next EIP.
 */
export function execOneInstruction(memory, va, importsByIatVa = null, cache = null) {
  const u8 = cache?.u8 || new Uint8Array(memory.buffer);
  const dv = cache?.dv || new DataView(memory.buffer);
  const insn = cache?.insn || decodeInstruction(u8, va >>> 0, importsByIatVa);
  const op = insn.op;
  const ops = insn.ops;
  let nextEip = ((va >>> 0) + insn.len) >>> 0;
  let ef = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true);

  switch (op) {
    case 'NOP':
    case 'MOV_SREG':
      break;
    case 'X87':
      execX87(memory, insn);
      break;
    case 'MOV':
    case 'MOVZX':
      writeOp(dv, ops[0], readOp(dv, ops[1]));
      break;
    case 'MOVSX': {
      let v = readOp(dv, ops[1]);
      if (ops[1].size === 8) v = (v << 24) >> 24;
      else if (ops[1].size === 16) v = (v << 16) >> 16;
      writeOp(dv, ops[0], v);
      break;
    }
    case 'LEA':
      writeOp(dv, ops[0], calcAddr(dv, ops[1]));
      break;
    case 'XCHG': {
      const a = readOp(dv, ops[0]), b = readOp(dv, ops[1]);
      writeOp(dv, ops[0], b); writeOp(dv, ops[1], a);
      break;
    }
    case 'BSWAP': {
      const v = readOp(dv, ops[0]);
      const swapped = ((v & 0xFF) << 24) | ((v & 0xFF00) << 8) | ((v >>> 8) & 0xFF00) | ((v >>> 24) & 0xFF);
      writeOp(dv, ops[0], swapped >>> 0);
      break;
    }
    case 'PUSH':
      if (ops[0].size === 16) {
        const esp = (getReg(dv, 4) - 2) >>> 0;
        setReg(dv, 4, esp);
        safeStore(dv, esp, 16, readOp(dv, ops[0]));
      } else {
        push32(dv, readOp(dv, ops[0]));
      }
      break;
    case 'POP':
      writeOp(dv, ops[0], pop32(dv));
      break;
    case 'PUSHAD': {
      const origEsp = getReg(dv, 4);
      for (let i = 0; i < 8; i++) push32(dv, i === 4 ? origEsp : getReg(dv, i));
      break;
    }
    case 'POPAD': {
      for (let i = 7; i >= 0; i--) {
        const v = pop32(dv);
        if (i !== 4) setReg(dv, i, v);
      }
      break;
    }
    case 'PUSHFD':
      push32(dv, ef);
      break;
    case 'POPFD':
      ef = pop32(dv);
      break;
    case 'SAHF': {
      const ah = (getReg(dv, 0) >>> 8) & 0xFF;
      ef = (ef & ~0xD5) | (ah & 0xD5);
      break;
    }
    case 'LAHF': {
      const val = (ef & 0xD5) | 0x02;
      setReg(dv, 0, (getReg(dv, 0) & 0xFFFF00FF) | (val << 8));
      break;
    }
    case 'CLC': ef &= ~EFLAGS.CF; break;
    case 'STC': ef |= EFLAGS.CF; break;
    case 'CMC': ef ^= EFLAGS.CF; break;
    case 'CLD': ef &= ~EFLAGS.DF; break;
    case 'STD': ef |= EFLAGS.DF; break;
    case 'SALC': setRegSz(dv, 0, 8, (ef & EFLAGS.CF) ? 0xFF : 0x00); break;
    case 'XLAT': {
      const addr = (getReg(dv, 3) + (getReg(dv, 0) & 0xFF)) >>> 0;
      setRegSz(dv, 0, 8, safeLoad(dv, addr, 8));
      break;
    }
    case 'CPUID': {
      const leaf = getReg(dv, 0);
      if (leaf === 0) {
        setReg(dv, 0, 1);
        setReg(dv, 3, 0x756e6547); // "Genu" -> EBX
        setReg(dv, 2, 0x49656e69); // "ineI" -> EDX
        setReg(dv, 1, 0x6c65746e); // "ntel" -> ECX
      } else {
        setReg(dv, 0, 0x00000543); // Pentium stepping
        setReg(dv, 3, 0);
        setReg(dv, 1, 0);
        setReg(dv, 2, 0x00000011); // FPU + TSC (no MMX/SSE)
      }
      break;
    }
    case 'RDTSC': {
      const t = BigInt(Date.now()) * 100000n;
      setReg(dv, 0, Number(t & 0xFFFFFFFFn));
      setReg(dv, 2, Number((t >> 32n) & 0xFFFFFFFFn));
      break;
    }
    case 'ENTER': {
      push32(dv, getReg(dv, 5));
      setReg(dv, 5, getReg(dv, 4));
      setReg(dv, 4, (getReg(dv, 4) - ops[0].val) >>> 0);
      break;
    }
    case 'LEAVE':
      setReg(dv, 4, getReg(dv, 5));
      setReg(dv, 5, pop32(dv));
      break;
    case 'CWDE': setReg(dv, 0, ((getReg(dv, 0) << 16) >> 16) >>> 0); break;
    case 'CDQ': setReg(dv, 2, (getReg(dv, 0) & 0x80000000) ? 0xFFFFFFFF : 0); break;
    case 'ADD':
    case 'SUB':
    case 'CMP': {
      const sz = ops[0].size;
      const a = readOp(dv, ops[0]), b = readOp(dv, ops[1]);
      const res = op === 'ADD' ? (a + b) : (a - b);
      ef = op === 'ADD' ? flagsAdd(ef, a, b, res, sz) : flagsSub(ef, a, b, res, sz);
      if (op !== 'CMP') writeOp(dv, ops[0], maskSz(res, sz));
      break;
    }
    case 'ADC':
    case 'SBB': {
      const sz = ops[0].size;
      const cin = ef & 1;
      const ua = maskSz(readOp(dv, ops[0]), sz);
      const ub = maskSz(readOp(dv, ops[1]), sz);
      const maxVal = sz === 8 ? 0xFF : sz === 16 ? 0xFFFF : 0xFFFFFFFF;
      const res = op === 'ADC' ? (ua + ub + cin) : (ua - ub - cin);
      const ur = maskSz(res, sz);
      ef = op === 'ADC' ? flagsAdd(ef, ua, ub + cin, ur, sz) : flagsSub(ef, ua, ub + cin, ur, sz);
      const cf = op === 'ADC'
        ? ((ua + ub + cin) > maxVal ? EFLAGS.CF : 0)
        : (ua < (ub + cin) ? EFLAGS.CF : 0);
      ef = (ef & ~EFLAGS.CF) | cf;
      writeOp(dv, ops[0], ur);
      break;
    }
    case 'INC':
    case 'DEC': {
      const sz = ops[0].size;
      const oldCf = ef & 1;
      const a = readOp(dv, ops[0]);
      const res = op === 'INC' ? (a + 1) : (a - 1);
      ef = (op === 'INC' ? flagsAdd(ef, a, 1, res, sz) : flagsSub(ef, a, 1, res, sz));
      ef = (ef & ~1) | oldCf;
      writeOp(dv, ops[0], maskSz(res, sz));
      break;
    }
    case 'AND':
    case 'OR':
    case 'XOR':
    case 'TEST': {
      const sz = ops[0].size;
      const a = readOp(dv, ops[0]), b = readOp(dv, ops[1]);
      const res = (op === 'AND' || op === 'TEST') ? (a & b) : op === 'OR' ? (a | b) : (a ^ b);
      ef = flagsLogic(ef, res, sz);
      if (op !== 'TEST') writeOp(dv, ops[0], maskSz(res, sz));
      break;
    }
    case 'NOT': writeOp(dv, ops[0], maskSz(~readOp(dv, ops[0]), ops[0].size)); break;
    case 'NEG': {
      const sz = ops[0].size, b = readOp(dv, ops[0]);
      const res = (0 - b) >>> 0;
      ef = flagsSub(ef, 0, b, res, sz);
      writeOp(dv, ops[0], maskSz(res, sz));
      break;
    }
    case 'SHL':
    case 'SAL':
    case 'SHR':
    case 'SAR':
    case 'ROL':
    case 'ROR': {
      const sz = ops[0].size;
      const v = readOp(dv, ops[0]);
      const cnt = readOp(dv, ops[1]) & 31;
      if (cnt > 0) {
        let res = v;
        if (op === 'SHL' || op === 'SAL') res = maskSz(v << cnt, sz);
        else if (op === 'SHR') res = maskSz(v >>> cnt, sz);
        else if (op === 'SAR') {
          const s = 32 - sz;
          res = maskSz(((v << s) >> s) >> cnt, sz);
        } else if (op === 'ROL') {
          const c = cnt % sz;
          res = maskSz((v << c) | (v >>> (sz - c)), sz);
        } else {
          const c = cnt % sz;
          res = maskSz((v >>> c) | (v << (sz - c)), sz);
        }
        ef = flagsLogic(ef, res, sz);
        writeOp(dv, ops[0], res);
      }
      break;
    }
    case 'SHLD':
    case 'SHRD': {
      const sz = ops[0].size;
      const dst = readOp(dv, ops[0]);
      const src = readOp(dv, ops[1]);
      const cnt = readOp(dv, ops[2]) & 31;
      if (cnt > 0) {
        let res;
        if (op === 'SHLD') res = maskSz((dst << cnt) | (src >>> (sz - cnt)), sz);
        else res = maskSz((dst >>> cnt) | (src << (sz - cnt)), sz);
        ef = flagsLogic(ef, res, sz);
        writeOp(dv, ops[0], res);
      }
      break;
    }
    case 'XADD': {
      const sz = ops[0].size;
      const dst = readOp(dv, ops[0]), src = readOp(dv, ops[1]);
      const sum = dst + src;
      ef = flagsAdd(ef, dst, src, sum, sz);
      writeOp(dv, ops[1], dst);
      writeOp(dv, ops[0], maskSz(sum, sz));
      break;
    }
    case 'CMPXCHG': {
      const sz = ops[0].size;
      const acc = getRegSz(dv, 0, sz);
      const dst = readOp(dv, ops[0]);
      ef = flagsSub(ef, acc, dst, acc - dst, sz);
      if (acc === dst) writeOp(dv, ops[0], readOp(dv, ops[1]));
      else setRegSz(dv, 0, sz, dst);
      break;
    }
    case 'MUL':
    case 'IMUL': {
      if (ops.length === 1) {
        const a = getReg(dv, 0), b = readOp(dv, ops[0]);
        const prod = op === 'MUL' ? (BigInt(a >>> 0) * BigInt(b >>> 0)) : (BigInt(a | 0) * BigInt(b | 0));
        setReg(dv, 0, Number(prod & 0xFFFFFFFFn));
        setReg(dv, 2, Number((prod >> 32n) & 0xFFFFFFFFn));
      } else if (ops.length === 2) {
        writeOp(dv, ops[0], Math.imul(readOp(dv, ops[0]), readOp(dv, ops[1])) >>> 0);
      } else {
        writeOp(dv, ops[0], Math.imul(readOp(dv, ops[1]), readOp(dv, ops[2])) >>> 0);
      }
      break;
    }
    case 'DIV':
    case 'IDIV': {
      const d = readOp(dv, ops[0]);
      if (d !== 0) {
        const dividend = (BigInt(getReg(dv, 2)) << 32n) | BigInt(getReg(dv, 0));
        if (op === 'DIV') {
          const bd = BigInt(d >>> 0);
          setReg(dv, 0, Number((dividend / bd) & 0xFFFFFFFFn));
          setReg(dv, 2, Number((dividend % bd) & 0xFFFFFFFFn));
        } else {
          const sd = BigInt.asIntN(64, dividend);
          const bd = BigInt(d | 0);
          setReg(dv, 0, Number((sd / bd) & 0xFFFFFFFFn));
          setReg(dv, 2, Number((sd % bd) & 0xFFFFFFFFn));
        }
      }
      break;
    }
    case 'MOVSB':
    case 'MOVSW':
    case 'MOVSD':
    case 'STOSB':
    case 'STOSW':
    case 'STOSD':
    case 'LODSB':
    case 'LODSW':
    case 'LODSD':
    case 'SCASB':
    case 'SCASW':
    case 'SCASD':
    case 'CMPSB':
    case 'CMPSW':
    case 'CMPSD': {
      const sz = op.endsWith('B') ? 8 : op.endsWith('W') ? 16 : 32;
      const step = (ef & EFLAGS.DF) ? -(sz >> 3) : (sz >> 3);
      let esi = getReg(dv, 6), edi = getReg(dv, 7), ecx = getReg(dv, 1);
      const runOne = () => {
        if (op.startsWith('MOVS')) {
          safeStore(dv, edi, sz, safeLoad(dv, esi, sz));
          esi = (esi + step) >>> 0; edi = (edi + step) >>> 0;
        } else if (op.startsWith('STOS')) {
          safeStore(dv, edi, sz, getRegSz(dv, 0, sz));
          edi = (edi + step) >>> 0;
        } else if (op.startsWith('LODS')) {
          setRegSz(dv, 0, sz, safeLoad(dv, esi, sz));
          esi = (esi + step) >>> 0;
        } else if (op.startsWith('SCAS')) {
          const a = getRegSz(dv, 0, sz), b = safeLoad(dv, edi, sz);
          ef = flagsSub(ef, a, b, a - b, sz);
          edi = (edi + step) >>> 0;
        } else {
          const a = safeLoad(dv, esi, sz), b = safeLoad(dv, edi, sz);
          ef = flagsSub(ef, a, b, a - b, sz);
          esi = (esi + step) >>> 0; edi = (edi + step) >>> 0;
        }
      };
      if (insn.rep) {
        while (ecx > 0) {
          runOne();
          ecx = (ecx - 1) >>> 0;
          if (op.startsWith('SCAS') || op.startsWith('CMPS')) {
            const zf = (ef & EFLAGS.ZF) !== 0;
            if (insn.rep === 'rep' && !zf) break;
            if (insn.rep === 'repne' && zf) break;
          }
        }
      } else {
        runOne();
      }
      setReg(dv, 6, esi); setReg(dv, 7, edi); setReg(dv, 1, ecx);
      break;
    }
    case 'BSF':
    case 'BSR': {
      const v = readOp(dv, ops[1]) >>> 0;
      if (v === 0) { ef |= EFLAGS.ZF; }
      else {
        ef &= ~EFLAGS.ZF;
        if (op === 'BSF') writeOp(dv, ops[0], 31 - Math.clz32(v & -v));
        else writeOp(dv, ops[0], 31 - Math.clz32(v));
      }
      break;
    }
    case 'BT':
    case 'BTS':
    case 'BTR':
    case 'BTC': {
      const is16 = ops[0].size === 16;
      const bitMask = is16 ? 15 : 31;
      if (ops[0].kind === 'mem' && ops[1].kind === 'reg') {
        const rawIdx = readOp(dv, ops[1]);
        const idx = is16 ? ((rawIdx << 16) >> 16) : (rawIdx | 0);
        const bit = idx & bitMask;
        const byteOff = (idx >> (is16 ? 4 : 5)) << (is16 ? 1 : 2);
        const addr = (calcAddr(dv, ops[0]) + byteOff) >>> 0;
        const v = safeLoad(dv, addr, ops[0].size);
        ef = (ef & ~1) | ((v >>> bit) & 1);
        if (op === 'BTS') safeStore(dv, addr, ops[0].size, v | (1 << bit));
        else if (op === 'BTR') safeStore(dv, addr, ops[0].size, v & ~(1 << bit));
        else if (op === 'BTC') safeStore(dv, addr, ops[0].size, v ^ (1 << bit));
      } else {
        const v = readOp(dv, ops[0]);
        const bit = readOp(dv, ops[1]) & bitMask;
        ef = (ef & ~1) | ((v >>> bit) & 1);
        if (op === 'BTS') writeOp(dv, ops[0], v | (1 << bit));
        else if (op === 'BTR') writeOp(dv, ops[0], v & ~(1 << bit));
        else if (op === 'BTC') writeOp(dv, ops[0], v ^ (1 << bit));
      }
      break;
    }
    case 'JMP':
      nextEip = insn.terminator === 'jmp' ? insn.target : readOp(dv, ops[0]);
      break;
    case 'CALL': {
      const tgt = insn.terminator === 'call' ? insn.target : readOp(dv, ops[0]);
      push32(dv, nextEip);
      nextEip = tgt;
      break;
    }
    case 'RET': {
      nextEip = pop32(dv);
      if (insn.imm) setReg(dv, 4, (getReg(dv, 4) + insn.imm) >>> 0);
      break;
    }
    case 'LOOP':
    case 'LOOPE':
    case 'LOOPNE': {
      const ecx = (getReg(dv, 1) - 1) >>> 0;
      setReg(dv, 1, ecx);
      const zf = (ef & EFLAGS.ZF) !== 0;
      if (ecx !== 0 && (op === 'LOOP' || (op === 'LOOPE' && zf) || (op === 'LOOPNE' && !zf))) {
        nextEip = insn.target;
      }
      break;
    }
    case 'JECXZ':
      if (getReg(dv, 1) === 0) nextEip = insn.target;
      break;
    case 'INT3':
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.HALTED, true);
      nextEip = va >>> 0;
      break;
    default:
      if (op.startsWith('SET') && insn.cc !== null) {
        writeOp(dv, ops[0], checkCC(insn.cc, ef) ? 1 : 0);
      } else if (op.startsWith('CMOV') && insn.cc !== null) {
        if (checkCC(insn.cc, ef)) writeOp(dv, ops[0], readOp(dv, ops[1]));
      } else if (op.startsWith('J') && insn.cc !== null) {
        if (checkCC(insn.cc, ef)) nextEip = insn.target;
      } else {
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.UNIMPLEMENTED_OP, true);
        dv.setUint32(CPU_STATE_ADDR + CPU_OFF.LAST_FAULT_VA, va >>> 0, true);
        nextEip = va >>> 0;
      }
      break;
  }

  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, ef >>> 0, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, nextEip >>> 0, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED, (dv.getUint32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED, true) + 1) >>> 0, true);
  return nextEip >>> 0;
}
