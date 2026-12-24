import { REG16_NAMES, REG32_NAMES, REG8_NAMES } from './memory_layout.js';

export const CC_NAMES = [
  'o', 'no', 'b', 'ae', 'e', 'ne', 'be', 'a',
  's', 'ns', 'p', 'np', 'l', 'ge', 'le', 'g',
];

const ALU_OPS = ['add', 'or', 'adc', 'sbb', 'and', 'sub', 'xor', 'cmp'];
const SHIFT_OPS = ['rol', 'ror', 'rcl', 'rcr', 'shl', 'shr', 'sal', 'sar'];

function hex32(v) {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

function hex8(v) {
  return '0x' + (v & 0xFF).toString(16).padStart(2, '0');
}

function s8(v) {
  return v >= 0x80 ? v - 0x100 : v;
}

function s32(v) {
  return v | 0;
}

function regName(idx, size) {
  if (size === 8) return REG8_NAMES[idx & 7];
  if (size === 16) return REG16_NAMES[idx & 7];
  return REG32_NAMES[idx & 7];
}

function formatMem(m) {
  const parts = [];
  if (m.base >= 0) parts.push(REG32_NAMES[m.base]);
  if (m.index >= 0) {
    parts.push(m.scale > 1 ? `${REG32_NAMES[m.index]}*${m.scale}` : REG32_NAMES[m.index]);
  }
  if (m.disp !== 0 || parts.length === 0) {
    if (parts.length === 0) {
      parts.push(hex32(m.disp >>> 0));
    } else if (m.disp < 0) {
      parts.push(`-0x${(-m.disp).toString(16)}`);
    } else {
      parts.push(`0x${m.disp.toString(16)}`);
    }
  }
  const ptrPrefix = m.size === 8 ? 'byte ptr ' : m.size === 16 ? 'word ptr ' : 'dword ptr ';
  const seg = m.fs ? 'fs:' : '';
  return `${ptrPrefix}${seg}[${parts.join('+').replace('+-', '-')}]`;
}

function formatOp(op, importsByIatVa = null) {
  if (!op) return '';
  if (op.kind === 'reg') return regName(op.reg, op.size);
  if (op.kind === 'imm') {
    if (op.size === 8) return hex8(op.val);
    return `0x${(op.val >>> 0).toString(16)}`;
  }
  if (op.kind === 'rel') return hex32(op.target >>> 0);
  if (op.kind === 'mem') {
    const baseStr = formatMem(op);
    if (importsByIatVa && op.base < 0 && op.index < 0 && !op.fs) {
      const imp = importsByIatVa.get(op.disp >>> 0);
      if (imp) return `${baseStr} <${imp.fullName}>`;
    }
    return baseStr;
  }
  return '';
}

function decodeModRM(mem, cur, opSize, fsOverride) {
  const modrm = mem[cur++];
  const mod = (modrm >> 6) & 3;
  const reg = (modrm >> 3) & 7;
  const rm = modrm & 7;

  if (mod === 3) {
    return {
      reg,
      modrm,
      rmOp: { kind: 'reg', reg: rm, size: opSize },
      next: cur,
    };
  }

  let base = -1;
  let index = -1;
  let scale = 1;
  let disp = 0;

  if (rm === 4) {
    const sib = mem[cur++];
    const ss = (sib >> 6) & 3;
    const idx = (sib >> 3) & 7;
    const b = sib & 7;
    scale = 1 << ss;
    if (idx !== 4) index = idx;
    if (b === 5 && mod === 0) {
      disp = readI32(mem, cur);
      cur += 4;
    } else {
      base = b;
    }
  } else if (rm === 5 && mod === 0) {
    disp = readI32(mem, cur);
    cur += 4;
  } else {
    base = rm;
  }

  if (mod === 1) {
    disp = s8(mem[cur++]);
  } else if (mod === 2) {
    disp = readI32(mem, cur);
    cur += 4;
  }

  return {
    reg,
    modrm,
    rmOp: {
      kind: 'mem',
      size: opSize,
      base,
      index,
      scale,
      disp,
      fs: fsOverride,
    },
    next: cur,
  };
}

function readU16(mem, off) {
  return mem[off] | (mem[off + 1] << 8);
}

function readI16(mem, off) {
  const u = readU16(mem, off);
  return u >= 0x8000 ? u - 0x10000 : u;
}

function readU32(mem, off) {
  return (mem[off] | (mem[off + 1] << 8) | (mem[off + 2] << 16) | (mem[off + 3] << 24)) >>> 0;
}

function readI32(mem, off) {
  return (mem[off] | (mem[off + 1] << 8) | (mem[off + 2] << 16) | (mem[off + 3] << 24)) | 0;
}

/**
 * Decode a single IA-32 instruction at virtual address `va` inside `mem`.
 */
export function decodeInstruction(mem, va, importsByIatVa = null) {
  let cur = va >>> 0;
  if (cur + 1 >= mem.length) {
    return { va: cur, len: 1, op: 'UNKNOWN', ops: [], text: 'db 0x00', terminator: 'unknown' };
  }

  let opSize16 = false;
  let repPrefix = null;
  let fsOverride = false;

  // Decode prefixes (up to 4)
  for (let p = 0; p < 4 && cur < mem.length; p++) {
    const b = mem[cur];
    if (b === 0x66) {
      opSize16 = true;
      cur++;
    } else if (b === 0xF3) {
      repPrefix = 'rep';
      cur++;
    } else if (b === 0xF2) {
      repPrefix = 'repne';
      cur++;
    } else if (b === 0x64) {
      fsOverride = true;
      cur++;
    } else if (b === 0xF0 || b === 0x2E || b === 0x3E || b === 0x26 || b === 0x67) {
      cur++;
    } else {
      break;
    }
  }

  const wordSize = opSize16 ? 16 : 32;
  const op1 = mem[cur++];

  const mk = (mnemonic, ops = [], extra = {}) => {
    const len = cur - (va >>> 0);
    const rawBytes = mem.subarray(va >>> 0, cur);
    const opStr = ops.map((o) => formatOp(o, importsByIatVa)).join(', ');
    const prefixStr = extra.rep ? `${extra.rep} ` : '';
    const text = opStr ? `${prefixStr}${mnemonic} ${opStr}` : `${prefixStr}${mnemonic}`;
    return {
      va: va >>> 0,
      len,
      rawBytes,
      op: mnemonic.toUpperCase(),
      ops,
      opSize: wordSize,
      fsOverride,
      rep: extra.rep || null,
      text,
      terminator: extra.terminator || null,
      target: extra.target !== undefined ? extra.target >>> 0 : null,
      cc: extra.cc !== undefined ? extra.cc : null,
      imm: extra.imm !== undefined ? extra.imm : null,
    };
  };

  // 0x00..0x3D: Standard ALU (ADD, OR, ADC, SBB, AND, SUB, XOR, CMP)
  if (op1 < 0x40) {
    const group = (op1 >> 3) & 7;
    const sub = op1 & 7;
    if (sub <= 5) {
      const mnemonic = ALU_OPS[group];
      if (sub === 0) {
        const d = decodeModRM(mem, cur, 8, fsOverride);
        cur = d.next;
        return mk(mnemonic, [d.rmOp, { kind: 'reg', reg: d.reg, size: 8 }]);
      }
      if (sub === 1) {
        const d = decodeModRM(mem, cur, wordSize, fsOverride);
        cur = d.next;
        return mk(mnemonic, [d.rmOp, { kind: 'reg', reg: d.reg, size: wordSize }]);
      }
      if (sub === 2) {
        const d = decodeModRM(mem, cur, 8, fsOverride);
        cur = d.next;
        return mk(mnemonic, [{ kind: 'reg', reg: d.reg, size: 8 }, d.rmOp]);
      }
      if (sub === 3) {
        const d = decodeModRM(mem, cur, wordSize, fsOverride);
        cur = d.next;
        return mk(mnemonic, [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
      }
      if (sub === 4) {
        const imm = mem[cur++];
        return mk(mnemonic, [{ kind: 'reg', reg: 0, size: 8 }, { kind: 'imm', val: imm, size: 8 }]);
      }
      if (sub === 5) {
        const imm = opSize16 ? readU16(mem, cur) : readI32(mem, cur);
        cur += opSize16 ? 2 : 4;
        return mk(mnemonic, [{ kind: 'reg', reg: 0, size: wordSize }, { kind: 'imm', val: imm, size: wordSize }]);
      }
    }
  }

  // 0x40..0x4F: INC / DEC r32
  if (op1 >= 0x40 && op1 <= 0x47) {
    return mk('inc', [{ kind: 'reg', reg: op1 & 7, size: wordSize }]);
  }
  if (op1 >= 0x48 && op1 <= 0x4F) {
    return mk('dec', [{ kind: 'reg', reg: op1 & 7, size: wordSize }]);
  }

  // 0x50..0x5F: PUSH / POP r32
  if (op1 >= 0x50 && op1 <= 0x57) {
    return mk('push', [{ kind: 'reg', reg: op1 & 7, size: wordSize }]);
  }
  if (op1 >= 0x58 && op1 <= 0x5F) {
    return mk('pop', [{ kind: 'reg', reg: op1 & 7, size: wordSize }]);
  }

  // 0x60 / 0x61: PUSHAD / POPAD
  if (op1 === 0x60) return mk(opSize16 ? 'pusha' : 'pushad', []);
  if (op1 === 0x61) return mk(opSize16 ? 'popa' : 'popad', []);

  // 0x68 / 0x6A: PUSH imm32 / PUSH imm8
  if (op1 === 0x68) {
    const imm = opSize16 ? readI16(mem, cur) : readI32(mem, cur);
    cur += opSize16 ? 2 : 4;
    return mk('push', [{ kind: 'imm', val: imm, size: wordSize }]);
  }
  if (op1 === 0x6A) {
    const imm = s8(mem[cur++]);
    return mk('push', [{ kind: 'imm', val: imm, size: 32 }]);
  }

  // 0x69 / 0x6B: IMUL r, r/m, imm32/imm8
  if (op1 === 0x69 || op1 === 0x6B) {
    const d = decodeModRM(mem, cur, wordSize, fsOverride);
    cur = d.next;
    const imm = op1 === 0x6B ? s8(mem[cur++]) : opSize16 ? readI16(mem, cur) : readI32(mem, cur);
    if (op1 === 0x69) cur += opSize16 ? 2 : 4;
    return mk('imul', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp, { kind: 'imm', val: imm, size: wordSize }]);
  }

  // 0x70..0x7F: Jcc rel8
  if (op1 >= 0x70 && op1 <= 0x7F) {
    const cc = op1 & 0xF;
    const rel = s8(mem[cur++]);
    const target = (cur + rel) >>> 0;
    return mk(`j${CC_NAMES[cc]}`, [{ kind: 'rel', target }], { terminator: 'jcc', target, cc });
  }

  // 0x80..0x83: ALU Group 1
  if (op1 >= 0x80 && op1 <= 0x83) {
    const isByte = op1 === 0x80 || op1 === 0x82;
    const size = isByte ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    let imm;
    if (op1 === 0x80 || op1 === 0x82 || op1 === 0x83) {
      imm = op1 === 0x83 ? s8(mem[cur++]) : mem[cur++];
    } else {
      imm = opSize16 ? readU16(mem, cur) : readI32(mem, cur);
      cur += opSize16 ? 2 : 4;
    }
    return mk(ALU_OPS[d.reg], [d.rmOp, { kind: 'imm', val: imm, size }]);
  }

  // 0x84 / 0x85: TEST r/m, r
  if (op1 === 0x84 || op1 === 0x85) {
    const size = op1 === 0x84 ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    return mk('test', [d.rmOp, { kind: 'reg', reg: d.reg, size }]);
  }

  // 0x86 / 0x87: XCHG r/m, r
  if (op1 === 0x86 || op1 === 0x87) {
    const size = op1 === 0x86 ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    return mk('xchg', [d.rmOp, { kind: 'reg', reg: d.reg, size }]);
  }

  // 0x88..0x8B: MOV
  if (op1 >= 0x88 && op1 <= 0x8B) {
    const size = (op1 & 1) === 0 ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    if (op1 & 2) {
      return mk('mov', [{ kind: 'reg', reg: d.reg, size }, d.rmOp]);
    }
    return mk('mov', [d.rmOp, { kind: 'reg', reg: d.reg, size }]);
  }

  // 0x8C / 0x8E: MOV r/m16, Sreg / MOV Sreg, r/m16 (no-op in flat Win32 model)
  if (op1 === 0x8C || op1 === 0x8E) {
    const d = decodeModRM(mem, cur, 16, fsOverride);
    cur = d.next;
    return mk('mov_sreg', [d.rmOp, { kind: 'imm', val: d.reg, size: 8 }]);
  }

  // 0x8D: LEA r32, m
  if (op1 === 0x8D) {
    const d = decodeModRM(mem, cur, wordSize, fsOverride);
    cur = d.next;
    return mk('lea', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
  }

  // 0x8F /0: POP r/m32
  if (op1 === 0x8F) {
    const d = decodeModRM(mem, cur, wordSize, fsOverride);
    cur = d.next;
    if (d.reg === 0) return mk('pop', [d.rmOp]);
  }

  // 0x90: NOP, 0x91..0x97: XCHG EAX, r32
  if (op1 === 0x90) {
    return mk('nop', []);
  }
  if (op1 >= 0x91 && op1 <= 0x97) {
    return mk('xchg', [{ kind: 'reg', reg: 0, size: wordSize }, { kind: 'reg', reg: op1 & 7, size: wordSize }]);
  }

  // 0x98 / 0x99: CWDE / CDQ
  if (op1 === 0x98) return mk(opSize16 ? 'cbw' : 'cwde', []);
  if (op1 === 0x99) return mk(opSize16 ? 'cwd' : 'cdq', []);

  // 0x9B: FWAIT / WAIT
  if (op1 === 0x9B) return mk('nop', []);

  // 0x9C / 0x9D / 0x9E / 0x9F: PUSHFD / POPFD / SAHF / LAHF
  if (op1 === 0x9C) return mk('pushfd', []);
  if (op1 === 0x9D) return mk('popfd', []);
  if (op1 === 0x9E) return mk('sahf', []);
  if (op1 === 0x9F) return mk('lahf', []);

  // 0xA0..0xA3: MOV AL/EAX, [moffs32] and vice versa
  if (op1 >= 0xA0 && op1 <= 0xA3) {
    const size = (op1 & 1) === 0 ? 8 : wordSize;
    const addr = readU32(mem, cur);
    cur += 4;
    const m = { kind: 'mem', size, base: -1, index: -1, scale: 1, disp: addr, fs: fsOverride };
    const r = { kind: 'reg', reg: 0, size };
    return op1 <= 0xA1 ? mk('mov', [r, m]) : mk('mov', [m, r]);
  }

  // 0xA4..0xAF: String ops
  if (op1 === 0xA4) return mk('movsb', [], { rep: repPrefix });
  if (op1 === 0xA5) return mk(opSize16 ? 'movsw' : 'movsd', [], { rep: repPrefix });
  if (op1 === 0xA6) return mk('cmpsb', [], { rep: repPrefix });
  if (op1 === 0xA7) return mk(opSize16 ? 'cmpsw' : 'cmpsd', [], { rep: repPrefix });
  if (op1 === 0xAA) return mk('stosb', [], { rep: repPrefix });
  if (op1 === 0xAB) return mk(opSize16 ? 'stosw' : 'stosd', [], { rep: repPrefix });
  if (op1 === 0xAC) return mk('lodsb', [], { rep: repPrefix });
  if (op1 === 0xAD) return mk(opSize16 ? 'lodsw' : 'lodsd', [], { rep: repPrefix });
  if (op1 === 0xAE) return mk('scasb', [], { rep: repPrefix });
  if (op1 === 0xAF) return mk(opSize16 ? 'scasw' : 'scasd', [], { rep: repPrefix });

  // 0xA8 / 0xA9: TEST AL/EAX, imm
  if (op1 === 0xA8) {
    const imm = mem[cur++];
    return mk('test', [{ kind: 'reg', reg: 0, size: 8 }, { kind: 'imm', val: imm, size: 8 }]);
  }
  if (op1 === 0xA9) {
    const imm = opSize16 ? readU16(mem, cur) : readI32(mem, cur);
    cur += opSize16 ? 2 : 4;
    return mk('test', [{ kind: 'reg', reg: 0, size: wordSize }, { kind: 'imm', val: imm, size: wordSize }]);
  }

  // 0xB0..0xB7: MOV r8, imm8
  if (op1 >= 0xB0 && op1 <= 0xB7) {
    const imm = mem[cur++];
    return mk('mov', [{ kind: 'reg', reg: op1 & 7, size: 8 }, { kind: 'imm', val: imm, size: 8 }]);
  }

  // 0xB8..0xBF: MOV r32, imm32
  if (op1 >= 0xB8 && op1 <= 0xBF) {
    const imm = opSize16 ? readU16(mem, cur) : readU32(mem, cur);
    cur += opSize16 ? 2 : 4;
    return mk('mov', [{ kind: 'reg', reg: op1 & 7, size: wordSize }, { kind: 'imm', val: imm, size: wordSize }]);
  }

  // 0xC0 / 0xC1 / 0xD0..0xD3: Shifts & Rotates
  if (op1 === 0xC0 || op1 === 0xC1 || (op1 >= 0xD0 && op1 <= 0xD3)) {
    const isByte = op1 === 0xC0 || op1 === 0xD0 || op1 === 0xD2;
    const size = isByte ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    let countOp;
    if (op1 === 0xC0 || op1 === 0xC1) {
      countOp = { kind: 'imm', val: mem[cur++] & 0x1F, size: 8 };
    } else if (op1 === 0xD0 || op1 === 0xD1) {
      countOp = { kind: 'imm', val: 1, size: 8 };
    } else {
      countOp = { kind: 'reg', reg: 1, size: 8 }; // CL
    }
    return mk(SHIFT_OPS[d.reg], [d.rmOp, countOp]);
  }

  // 0xC2 / 0xC3: RET imm16 / RET
  if (op1 === 0xC2) {
    const imm = readU16(mem, cur);
    cur += 2;
    return mk('ret', [{ kind: 'imm', val: imm, size: 16 }], { terminator: 'ret', imm });
  }
  if (op1 === 0xC3) {
    return mk('ret', [], { terminator: 'ret', imm: 0 });
  }

  // 0xC6 / 0xC7: MOV r/m, imm
  if (op1 === 0xC6 || op1 === 0xC7) {
    const size = op1 === 0xC6 ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    if (d.reg === 0) {
      const imm = op1 === 0xC6 ? mem[cur++] : opSize16 ? readU16(mem, cur) : readI32(mem, cur);
      if (op1 === 0xC7) cur += opSize16 ? 2 : 4;
      return mk('mov', [d.rmOp, { kind: 'imm', val: imm, size }]);
    }
  }

  // 0xC8: ENTER imm16, imm8
  if (op1 === 0xC8) {
    const size = readU16(mem, cur);
    const level = mem[cur + 2];
    cur += 3;
    return mk('enter', [{ kind: 'imm', val: size, size: 16 }, { kind: 'imm', val: level, size: 8 }]);
  }

  // 0xC9: LEAVE
  if (op1 === 0xC9) return mk('leave', []);

  // 0xCC: INT3
  if (op1 === 0xCC) return mk('int3', [], { terminator: 'halt' });

  // 0xD6: SALC / 0xD7: XLAT
  if (op1 === 0xD6) return mk('salc', []);
  if (op1 === 0xD7) return mk('xlat', []);

  // 0xD8..0xDF: x87 FPU escape opcodes
  if (op1 >= 0xD8 && op1 <= 0xDF) {
    const modrm = mem[cur];
    const isReg = (modrm & 0xC0) === 0xC0;
    let rmOp = null;
    if (isReg) {
      cur++;
    } else {
      const d = decodeModRM(mem, cur, 32, fsOverride);
      cur = d.next;
      rmOp = d.rmOp;
    }
    const insn = mk('x87', rmOp ? [rmOp] : []);
    insn.rawOp1 = op1;
    insn.modrm = modrm;
    insn.text = `x87_${op1.toString(16)}_${modrm.toString(16).padStart(2, '0')}` + (rmOp ? ` ${formatMem(rmOp)}` : '');
    return insn;
  }

  // 0xE0 / 0xE1 / 0xE2 / 0xE3: LOOPNE / LOOPE / LOOP / JECXZ rel8
  if (op1 === 0xE0 || op1 === 0xE1 || op1 === 0xE2 || op1 === 0xE3) {
    const rel = s8(mem[cur++]);
    const target = (cur + rel) >>> 0;
    const mnem = op1 === 0xE0 ? 'loopne' : op1 === 0xE1 ? 'loope' : op1 === 0xE2 ? 'loop' : 'jecxz';
    return mk(mnem, [{ kind: 'rel', target }], { terminator: op1 === 0xE2 ? 'loop' : 'jcc_special', target });
  }

  // 0xE8: CALL rel32
  if (op1 === 0xE8) {
    const rel = readI32(mem, cur);
    cur += 4;
    const target = (cur + rel) >>> 0;
    return mk('call', [{ kind: 'rel', target }], { terminator: 'call', target });
  }

  // 0xE9: JMP rel32
  if (op1 === 0xE9) {
    const rel = readI32(mem, cur);
    cur += 4;
    const target = (cur + rel) >>> 0;
    return mk('jmp', [{ kind: 'rel', target }], { terminator: 'jmp', target });
  }

  // 0xEB: JMP rel8
  if (op1 === 0xEB) {
    const rel = s8(mem[cur++]);
    const target = (cur + rel) >>> 0;
    return mk('jmp', [{ kind: 'rel', target }], { terminator: 'jmp', target });
  }

  // 0xF5 / 0xF8 / 0xF9 / 0xFC / 0xFD: CMC / CLC / STC / CLD / STD
  if (op1 === 0xF5) return mk('cmc', []);
  if (op1 === 0xF8) return mk('clc', []);
  if (op1 === 0xF9) return mk('stc', []);
  if (op1 === 0xFC) return mk('cld', []);
  if (op1 === 0xFD) return mk('std', []);

  // 0xF6 / 0xF7: Unary / Mul / Div group 3
  if (op1 === 0xF6 || op1 === 0xF7) {
    const size = op1 === 0xF6 ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    if (d.reg === 0 || d.reg === 1) {
      const imm = op1 === 0xF6 ? mem[cur++] : opSize16 ? readU16(mem, cur) : readI32(mem, cur);
      if (op1 === 0xF7) cur += opSize16 ? 2 : 4;
      return mk('test', [d.rmOp, { kind: 'imm', val: imm, size }]);
    }
    const g3 = [null, null, 'not', 'neg', 'mul', 'imul', 'div', 'idiv'][d.reg];
    if (g3) return mk(g3, [d.rmOp]);
  }

  // 0xFE / 0xFF: INC / DEC / CALL r/m / JMP r/m / PUSH r/m
  if (op1 === 0xFE || op1 === 0xFF) {
    const size = op1 === 0xFE ? 8 : wordSize;
    const d = decodeModRM(mem, cur, size, fsOverride);
    cur = d.next;
    if (d.reg === 0) return mk('inc', [d.rmOp]);
    if (d.reg === 1) return mk('dec', [d.rmOp]);
    if (op1 === 0xFF && d.reg === 2) {
      return mk('call', [d.rmOp], { terminator: 'call_ind' });
    }
    if (op1 === 0xFF && d.reg === 4) {
      return mk('jmp', [d.rmOp], { terminator: 'jmp_ind' });
    }
    if (op1 === 0xFF && d.reg === 6) {
      return mk('push', [d.rmOp]);
    }
  }

  // 0x0F: Two-byte opcodes
  if (op1 === 0x0F) {
    const op2 = mem[cur++];

    // 0F 1F: multi-byte NOP
    if (op2 === 0x1F) {
      const d = decodeModRM(mem, cur, 32, fsOverride);
      cur = d.next;
      return mk('nop', []);
    }

    // 0F 40..4F: CMOVcc r32, r/m32
    if (op2 >= 0x40 && op2 <= 0x4F) {
      const cc = op2 & 0xF;
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      return mk(`cmov${CC_NAMES[cc]}`, [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp], { cc });
    }

    // 0F 80..8F: Jcc rel32
    if (op2 >= 0x80 && op2 <= 0x8F) {
      const cc = op2 & 0xF;
      const rel = readI32(mem, cur);
      cur += 4;
      const target = (cur + rel) >>> 0;
      return mk(`j${CC_NAMES[cc]}`, [{ kind: 'rel', target }], { terminator: 'jcc', target, cc });
    }

    // 0F 90..9F: SETcc r/m8
    if (op2 >= 0x90 && op2 <= 0x9F) {
      const cc = op2 & 0xF;
      const d = decodeModRM(mem, cur, 8, fsOverride);
      cur = d.next;
      return mk(`set${CC_NAMES[cc]}`, [d.rmOp], { cc });
    }

    // 0F A3 / AB / B3 / BB: BT / BTS / BTR / BTC r/m, r
    if (op2 === 0xA3 || op2 === 0xAB || op2 === 0xB3 || op2 === 0xBB) {
      const bops = { 0xA3: 'bt', 0xAB: 'bts', 0xB3: 'btr', 0xBB: 'btc' };
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      return mk(bops[op2], [d.rmOp, { kind: 'reg', reg: d.reg, size: wordSize }]);
    }

    // 0F AF: IMUL r32, r/m32
    if (op2 === 0xAF) {
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      return mk('imul', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
    }

    // 0F B6 / 0F B7: MOVZX
    if (op2 === 0xB6 || op2 === 0xB7) {
      const srcSize = op2 === 0xB6 ? 8 : 16;
      const d = decodeModRM(mem, cur, srcSize, fsOverride);
      cur = d.next;
      return mk('movzx', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
    }

    // 0F BA: BT/BTS/BTR/BTC r/m, imm8
    if (op2 === 0xBA) {
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      const imm = mem[cur++] & (wordSize - 1);
      const bops = { 4: 'bt', 5: 'bts', 6: 'btr', 7: 'btc' };
      if (bops[d.reg]) {
        return mk(bops[d.reg], [d.rmOp, { kind: 'imm', val: imm, size: 8 }]);
      }
    }

    // 0F BC / 0F BD: BSF / BSR
    if (op2 === 0xBC || op2 === 0xBD) {
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      return mk(op2 === 0xBC ? 'bsf' : 'bsr', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
    }

    // 0F 31: RDTSC
    if (op2 === 0x31) return mk('rdtsc', []);

    // 0F A2: CPUID
    if (op2 === 0xA2) return mk('cpuid', []);

    // 0F A4/A5: SHLD, 0F AC/AD: SHRD
    if (op2 === 0xA4 || op2 === 0xA5 || op2 === 0xAC || op2 === 0xAD) {
      const d = decodeModRM(mem, cur, wordSize, fsOverride);
      cur = d.next;
      const cntOp = (op2 === 0xA4 || op2 === 0xAC)
        ? { kind: 'imm', val: mem[cur++] & 31, size: 8 }
        : { kind: 'reg', reg: 1, size: 8 };
      return mk(op2 <= 0xA5 ? 'shld' : 'shrd', [d.rmOp, { kind: 'reg', reg: d.reg, size: wordSize }, cntOp]);
    }

    // 0F B0/B1: CMPXCHG, 0F C0/C1: XADD
    if (op2 === 0xB0 || op2 === 0xB1 || op2 === 0xC0 || op2 === 0xC1) {
      const sz = (op2 & 1) === 0 ? 8 : wordSize;
      const d = decodeModRM(mem, cur, sz, fsOverride);
      cur = d.next;
      return mk(op2 <= 0xB1 ? 'cmpxchg' : 'xadd', [d.rmOp, { kind: 'reg', reg: d.reg, size: sz }]);
    }

    // 0F C8..CF: BSWAP r32
    if (op2 >= 0xC8 && op2 <= 0xCF) {
      return mk('bswap', [{ kind: 'reg', reg: op2 & 7, size: 32 }]);
    }

    // 0F BE / 0F BF: MOVSX
    if (op2 === 0xBE || op2 === 0xBF) {
      const srcSize = op2 === 0xBE ? 8 : 16;
      const d = decodeModRM(mem, cur, srcSize, fsOverride);
      cur = d.next;
      return mk('movsx', [{ kind: 'reg', reg: d.reg, size: wordSize }, d.rmOp]);
    }
  }

  // Graceful fallback on unknown opcode: emit 1-byte db so large binaries never crash
  const raw = mem[va >>> 0];
  return {
    va: va >>> 0,
    len: 1,
    rawBytes: mem.subarray(va >>> 0, (va >>> 0) + 1),
    op: 'UNKNOWN',
    ops: [],
    opSize: 32,
    fsOverride: false,
    rep: null,
    text: `db ${hex8(raw)}`,
    terminator: 'unknown',
    target: null,
    cc: null,
    imm: null,
  };
}

/**
 * Scan executable sections for code-pointer immediates (e.g. `push offset WndProc`
 * or `mov [esp+...], offset WndProc`) to discover callback roots automatically.
 */
function discoverCallbackRoots(pe, mem) {
  const roots = [];
  const execRanges = pe.sections
    .filter((s) => s.isExecutable && !s.isWritable && s.virtualSize > 0)
    .map((s) => ({
      start: (pe.imageBase + s.virtualAddress) >>> 0,
      end: (pe.imageBase + s.virtualAddress + Math.max(s.virtualSize, s.rawSize)) >>> 0,
    }));

  const isInExec = (addr) => execRanges.some((r) => addr >= r.start && addr < r.end);

  for (const r of execRanges) {
    const scanEnd = Math.min(r.end, r.start + 512 * 1024);
    for (let va = r.start; va + 5 <= scanEnd; va++) {
      const b = mem[va];
      if (b === 0x68 || (b >= 0xB8 && b <= 0xBF)) {
        const imm = readU32(mem, va + 1);
        if (isInExec(imm)) roots.push(imm >>> 0);
      } else if (b === 0xC7 && va + 9 <= scanEnd) {
        const imm = readU32(mem, va + 3);
        const imm2 = readU32(mem, va + 4);
        if (isInExec(imm)) roots.push(imm >>> 0);
        if (isInExec(imm2)) roots.push(imm2 >>> 0);
      }
    }
  }
  return roots;
}

/**
 * Recover Control-Flow Graph (basic blocks + grouped functions) via bounded recursive descent.
 */
export function recoverCFG(pe, mem, options = {}) {
  const maxBlocks = options.maxBlocks ?? 4000;
  const maxBlockInsns = options.maxBlockInsns ?? 256;
  const skipCallbackScan = Boolean(options.skipCallbackScan);
  const excludeWritable = options.excludeWritable !== false;
  const hookVas = options.hookVas
    ? (options.hookVas instanceof Set ? options.hookVas : new Set([...options.hookVas].map((v) => v >>> 0)))
    : null;

  const execRanges = pe.sections
    .filter((s) => s.isExecutable && (!excludeWritable || !s.isWritable) && s.virtualSize > 0)
    .map((s) => ({
      start: (pe.imageBase + s.virtualAddress) >>> 0,
      end: (pe.imageBase + s.virtualAddress + Math.max(s.virtualSize, s.rawSize)) >>> 0,
    }));

  const isInExec = (va) => {
    const v = va >>> 0;
    if (hookVas && hookVas.has(v)) return false;
    return execRanges.some((r) => v >= r.start && v < r.end);
  };

  const initialRoots = options.entryRoots && options.entryRoots.length > 0
    ? options.entryRoots.map((v) => v >>> 0)
    : [pe.entryPointVa >>> 0];

  const functionEntries = new Set(initialRoots.filter(isInExec));
  for (const extra of options.extraRoots || []) {
    if (isInExec(extra >>> 0)) functionEntries.add(extra >>> 0);
  }

  // Pass 1: Recursive descent from function roots + call targets + optional callback roots
  const seedQueue = [...initialRoots];
  if (!skipCallbackScan) {
    for (const cb of discoverCallbackRoots(pe, mem)) {
      seedQueue.push(cb);
      functionEntries.add(cb);
    }
  }
  for (const extra of options.extraRoots || []) {
    seedQueue.push(extra >>> 0);
  }

  const leaders = new Set(seedQueue.filter(isInExec));
  const decodedAt = new Map();
  const blockExploreQueue = [...leaders];
  const exploredStarts = new Set();

  let insnTotal = 0;
  const maxDecodedInsns = maxBlocks * 24;

  const memDv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
  const readOnlyRanges = pe.sections
    .filter((s) => !s.isWritable && Math.max(s.virtualSize, s.rawSize) > 0)
    .map((s) => ({
      start: (pe.imageBase + s.virtualAddress) >>> 0,
      end: (pe.imageBase + s.virtualAddress + Math.max(s.virtualSize, s.rawSize)) >>> 0,
    }));
  const isInReadOnly = (va) => {
    const v = va >>> 0;
    for (let i = 0; i < readOnlyRanges.length; i++) {
      const r = readOnlyRanges[i];
      if (v >= r.start && v < r.end) return true;
    }
    return false;
  };
  const readJumpTableTargets = (insn) => {
    if (insn.terminator !== 'jmp_ind' || insn.ops.length !== 1) return null;
    const op0 = insn.ops[0];
    if (op0.kind !== 'mem' || op0.size !== 32 || op0.base !== -1 || op0.index < 0 || op0.scale !== 4 || op0.fs) {
      return null;
    }
    const tableVa = op0.disp >>> 0;
    if (!isInReadOnly(tableVa) || tableVa + 8 > mem.length) return null;
    const targets = [];
    for (let i = 0; i < 64; i++) {
      const entryAddr = (tableVa + i * 4) >>> 0;
      if (entryAddr + 4 > mem.length || !isInReadOnly(entryAddr)) break;
      const t = memDv.getUint32(entryAddr, true);
      if (t === 0 || !isInExec(t) || Math.abs(t - insn.va) > 0x10000) break;
      targets.push(t >>> 0);
    }
    return targets.length >= 2 ? { tableVa, indexReg: op0.index, targets } : null;
  };

  while (blockExploreQueue.length > 0 && leaders.size < maxBlocks && insnTotal < maxDecodedInsns) {
    const startVa = blockExploreQueue.shift();
    if (exploredStarts.has(startVa) || !isInExec(startVa)) continue;
    exploredStarts.add(startVa);

    let va = startVa;
    for (let step = 0; step < maxBlockInsns && isInExec(va); step++) {
      let insn = decodedAt.get(va);
      if (!insn) {
        insn = decodeInstruction(mem, va, pe.importsByIatVa);
        decodedAt.set(va, insn);
        insnTotal++;
      }

      const nextVa = (va + insn.len) >>> 0;
      if (insn.terminator === 'jmp') {
        if (isInExec(insn.target)) {
          leaders.add(insn.target);
          if (!exploredStarts.has(insn.target)) blockExploreQueue.push(insn.target);
        }
        break;
      }
      if (insn.terminator === 'jcc' || insn.terminator === 'loop' || insn.terminator === 'jcc_special') {
        if (isInExec(insn.target)) {
          leaders.add(insn.target);
          if (!exploredStarts.has(insn.target)) blockExploreQueue.push(insn.target);
        }
        if (isInExec(nextVa)) {
          leaders.add(nextVa);
          if (!exploredStarts.has(nextVa)) blockExploreQueue.push(nextVa);
        }
        break;
      }
      if (insn.terminator === 'call') {
        if (isInExec(insn.target)) {
          functionEntries.add(insn.target);
          leaders.add(insn.target);
          if (!exploredStarts.has(insn.target)) blockExploreQueue.push(insn.target);
        }
        if (isInExec(nextVa)) {
          leaders.add(nextVa);
          if (!exploredStarts.has(nextVa)) blockExploreQueue.push(nextVa);
        }
        break;
      }
      if (insn.terminator === 'call_ind') {
        if (isInExec(nextVa)) {
          leaders.add(nextVa);
          if (!exploredStarts.has(nextVa)) blockExploreQueue.push(nextVa);
        }
        break;
      }
      if (insn.terminator === 'jmp_ind') {
        const jt = readJumpTableTargets(insn);
        if (jt) {
          for (let i = 0; i < jt.targets.length; i++) {
            const t = jt.targets[i];
            if (leaders.size < maxBlocks) {
              leaders.add(t);
              if (!exploredStarts.has(t)) blockExploreQueue.push(t);
            }
          }
        }
        break;
      }
      if (insn.terminator === 'ret' || insn.terminator === 'halt' || insn.terminator === 'unknown') {
        break;
      }
      va = nextVa;
    }
  }

  // Pass 2: Build clean non-overlapping basic blocks sorted by VA
  const sortedLeaders = [...leaders].sort((a, b) => a - b);
  const leaderSet = new Set(sortedLeaders);
  const blocks = [];
  const blockByVa = new Map();

  for (let i = 0; i < sortedLeaders.length; i++) {
    const startVa = sortedLeaders[i];
    const nextLeaderVa = i + 1 < sortedLeaders.length ? sortedLeaders[i + 1] : 0xFFFFFFFF;
    const insns = [];
    let va = startVa;
    let termKind = 'fallthrough';
    let fallthroughVa = null;
    let jumpTargetVa = null;
    let jumpTable = null;
    let cc = null;

    while (isInExec(va) && insns.length < maxBlockInsns) {
      if (va !== startVa && leaderSet.has(va)) {
        termKind = 'fallthrough';
        fallthroughVa = va;
        break;
      }
      let insn = decodedAt.get(va);
      if (!insn) {
        insn = decodeInstruction(mem, va, pe.importsByIatVa);
        decodedAt.set(va, insn);
      }
      insns.push(insn);
      const nextVa = (va + insn.len) >>> 0;

      if (insn.terminator === 'jmp') {
        termKind = 'jmp';
        jumpTargetVa = insn.target;
        break;
      }
      if (insn.terminator === 'jcc' || insn.terminator === 'loop' || insn.terminator === 'jcc_special') {
        termKind = insn.terminator;
        jumpTargetVa = insn.target;
        fallthroughVa = nextVa;
        cc = insn.cc;
        break;
      }
      if (insn.terminator === 'call' || insn.terminator === 'call_ind') {
        termKind = insn.terminator;
        jumpTargetVa = insn.target;
        fallthroughVa = nextVa;
        break;
      }
      if (insn.terminator === 'jmp_ind') {
        termKind = 'jmp_ind';
        jumpTable = readJumpTableTargets(insn);
        break;
      }
      if (insn.terminator === 'ret' || insn.terminator === 'halt' || insn.terminator === 'unknown') {
        termKind = insn.terminator;
        break;
      }
      if (nextVa >= nextLeaderVa && nextLeaderVa !== 0xFFFFFFFF) {
        termKind = 'fallthrough';
        fallthroughVa = nextLeaderVa;
        break;
      }
      va = nextVa;
    }

    if (insns.length === 0) continue;
    const endVa = (insns[insns.length - 1].va + insns[insns.length - 1].len) >>> 0;
    const blk = {
      id: blocks.length,
      startVa,
      endVa,
      insns,
      termKind,
      fallthroughVa,
      jumpTargetVa,
      jumpTable,
      cc,
      funcId: -1,
      localIdx: -1,
    };
    blocks.push(blk);
    blockByVa.set(startVa, blk);
  }

  // Pass 3: Partition basic blocks into Functions (max 128 blocks per WASM function chunk)
  const MAX_BLOCKS_PER_FN = 128;
  const functions = [];
  const sortedEntries = [...functionEntries].filter((va) => blockByVa.has(va)).sort((a, b) => a - b);

  // Assign from explicit function entries first, then any remaining orphan blocks
  const assignFromEntry = (entryVa, baseName) => {
    if (!blockByVa.has(entryVa)) return;
    const entryBlk = blockByVa.get(entryVa);
    if (entryBlk.funcId !== -1) return;

    const component = [];
    const q = [entryBlk];
    const seen = new Set([entryBlk.startVa]);

    while (q.length > 0) {
      const b = q.shift();
      if (b.funcId !== -1) continue;
      component.push(b);

      // Intra-procedural successors: fallthrough, jcc target, jmp target, switch jump-table cases
      const nextTargets = [];
      if (b.fallthroughVa !== null) nextTargets.push(b.fallthroughVa);
      if ((b.termKind === 'jcc' || b.termKind === 'loop' || b.termKind === 'jmp') && b.jumpTargetVa !== null) {
        if (!functionEntries.has(b.jumpTargetVa) || b.jumpTargetVa === entryVa) {
          nextTargets.push(b.jumpTargetVa);
        }
      } else if (b.termKind === 'jmp_ind' && b.jumpTable) {
        for (let i = 0; i < b.jumpTable.targets.length; i++) {
          const jtTarget = b.jumpTable.targets[i];
          if (!functionEntries.has(jtTarget) || jtTarget === entryVa) {
            nextTargets.push(jtTarget);
          }
        }
      }
      for (const t of nextTargets) {
        if (!seen.has(t) && blockByVa.has(t) && blockByVa.get(t).funcId === -1) {
          seen.add(t);
          q.push(blockByVa.get(t));
        }
      }
    }

    component.sort((a, b) => a.startVa - b.startVa);
    // Split into <= 128-block chunks so WASM block nesting stays shallow
    for (let offset = 0; offset < component.length; offset += MAX_BLOCKS_PER_FN) {
      const chunk = component.slice(offset, offset + MAX_BLOCKS_PER_FN);
      const funcId = functions.length;
      const chunkSuffix = offset > 0 ? `_part${offset / MAX_BLOCKS_PER_FN}` : '';
      const fnName = `${baseName}${chunkSuffix}`;
      chunk.forEach((b, idx) => {
        b.funcId = funcId;
        b.localIdx = idx;
      });
      functions.push({
        id: funcId,
        name: fnName,
        entryVa: chunk[0].startVa,
        blocks: chunk,
      });
    }
  };

  for (const entryVa of sortedEntries) {
    const label = entryVa === pe.entryPointVa ? 'WinMain' : `sub_${entryVa.toString(16).padStart(8, '0')}`;
    assignFromEntry(entryVa, label);
  }
  for (const b of blocks) {
    if (b.funcId === -1) {
      assignFromEntry(b.startVa, `sub_${b.startVa.toString(16).padStart(8, '0')}`);
    }
  }

  return {
    blocks,
    blockByVa,
    functions,
    functionEntries,
    insnCount: blocks.reduce((acc, b) => acc + b.insns.length, 0),
    truncated: leaders.size >= maxBlocks,
  };
}
