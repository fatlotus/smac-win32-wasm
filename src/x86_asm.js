/**
 * Clean IA-32 (x86-32) assembler used to build authentic Win32 PE32 sample binaries.
 */

export const REG = {
  EAX: 0, ECX: 1, EDX: 2, EBX: 3, ESP: 4, EBP: 5, ESI: 6, EDI: 7,
  AL: 0, CL: 1, DL: 2, BL: 3, AH: 4, CH: 5, DH: 6, BH: 7,
};

export const CC = {
  O: 0, NO: 1, B: 2, C: 2, AE: 3, NC: 3, E: 4, Z: 4, NE: 5, NZ: 5,
  BE: 6, NA: 6, A: 7, NBE: 7, S: 8, NS: 9, P: 10, NP: 11,
  L: 12, NGE: 12, GE: 13, NL: 13, LE: 14, NG: 14, G: 15, NLE: 15,
};

export function r(idx) {
  return { kind: 'reg', reg: idx & 7 };
}

export function mem({ base = -1, index = -1, scale = 1, disp = 0, dataLabel = null } = {}) {
  return { kind: 'mem', base, index, scale, disp: disp | 0, dataLabel };
}

export class X86Assembler {
  constructor(codeBaseVa = 0x00401000, resolveDataVa = () => 0, resolveIatVa = () => 0) {
    this.codeBaseVa = codeBaseVa >>> 0;
    this.resolveDataVa = resolveDataVa;
    this.resolveIatVa = resolveIatVa;
    this.bytes = [];
    this.labels = new Map();
    this.fixups = []; // { offset, type: 'rel32'|'abs32_data'|'abs32_iat'|'abs32_code', target, extra }
  }

  get pc() {
    return (this.codeBaseVa + this.bytes.length) >>> 0;
  }

  u8(v) { this.bytes.push(v & 0xFF); }
  u16(v) { this.bytes.push(v & 0xFF, (v >> 8) & 0xFF); }
  u32(v) {
    const x = v >>> 0;
    this.bytes.push(x & 0xFF, (x >> 8) & 0xFF, (x >> 16) & 0xFF, (x >> 24) & 0xFF);
  }

  label(name) {
    this.labels.set(name, this.bytes.length);
  }

  _emitModRM(regField, rmOp) {
    if (rmOp.kind === 'reg') {
      this.u8(0xC0 | ((regField & 7) << 3) | (rmOp.reg & 7));
      return;
    }

    const { base, index, scale, disp, dataLabel } = rmOp;
    const hasDisp = disp !== 0 || dataLabel !== null;
    const dispIs8 = !dataLabel && disp >= -128 && disp <= 127 && disp !== 0;

    // Pure [abs32]
    if (base < 0 && index < 0) {
      this.u8(((regField & 7) << 3) | 5);
      if (dataLabel) {
        this.fixups.push({ offset: this.bytes.length, type: 'abs32_data', target: dataLabel, extra: disp });
        this.u32(0);
      } else {
        this.u32(disp >>> 0);
      }
      return;
    }

    const needSib = index >= 0 || base === REG.ESP || base < 0;
    let mod = 0;
    if (dataLabel || (!dispIs8 && hasDisp) || base < 0) mod = 2;
    else if (dispIs8) mod = 1;
    else if (base === REG.EBP) mod = 1; // [ebp] requires disp8=0

    if (base < 0) mod = 0; // [index*scale + disp32]

    const rm = needSib ? 4 : base & 7;
    this.u8((mod << 6) | ((regField & 7) << 3) | rm);

    if (needSib) {
      const ss = scale === 8 ? 3 : scale === 4 ? 2 : scale === 2 ? 1 : 0;
      const idxField = index >= 0 ? index & 7 : 4;
      const baseField = base >= 0 ? base & 7 : 5;
      this.u8((ss << 6) | (idxField << 3) | baseField);
    }

    if (mod === 1) {
      this.u8(disp & 0xFF);
    } else if (mod === 2 || base < 0) {
      if (dataLabel) {
        this.fixups.push({ offset: this.bytes.length, type: 'abs32_data', target: dataLabel, extra: disp });
        this.u32(0);
      } else {
        this.u32(disp | 0);
      }
    }
  }

  // Basic instructions
  nop() { this.u8(0x90); }
  cdq() { this.u8(0x99); }
  cwde() { this.u8(0x98); }
  cld() { this.u8(0xFC); }
  std() { this.u8(0xFD); }
  leave() { this.u8(0xC9); }
  int3() { this.u8(0xCC); }
  ret(imm16 = 0) {
    if (imm16 === 0) this.u8(0xC3);
    else { this.u8(0xC2); this.u16(imm16); }
  }

  repStosb() { this.u8(0xF3); this.u8(0xAA); }
  repStosd() { this.u8(0xF3); this.u8(0xAB); }
  repMovsb() { this.u8(0xF3); this.u8(0xA4); }
  repMovsd() { this.u8(0xF3); this.u8(0xA5); }

  pushReg(reg) { this.u8(0x50 + (reg & 7)); }
  popReg(reg) { this.u8(0x58 + (reg & 7)); }
  pushImm(imm32) {
    if (imm32 >= -128 && imm32 <= 127) {
      this.u8(0x6A);
      this.u8(imm32 & 0xFF);
    } else {
      this.u8(0x68);
      this.u32(imm32);
    }
  }
  pushData(dataLabel, extra = 0) {
    this.u8(0x68);
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_data', target: dataLabel, extra });
    this.u32(0);
  }
  pushCodeLabel(codeLabel) {
    this.u8(0x68);
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_code', target: codeLabel, extra: 0 });
    this.u32(0);
  }
  pushMem(m) { this.u8(0xFF); this._emitModRM(6, m); }
  popMem(m) { this.u8(0x8F); this._emitModRM(0, m); }

  movRR(dst, src) { this.u8(0x89); this._emitModRM(src, r(dst)); }
  movRM(dst, m) { this.u8(0x8B); this._emitModRM(dst, m); }
  movMR(m, src) { this.u8(0x89); this._emitModRM(src, m); }
  movRI(dst, imm32) { this.u8(0xB8 + (dst & 7)); this.u32(imm32); }
  movRData(dst, dataLabel, extra = 0) {
    this.u8(0xB8 + (dst & 7));
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_data', target: dataLabel, extra });
    this.u32(0);
  }
  movRCodeLabel(dst, codeLabel) {
    this.u8(0xB8 + (dst & 7));
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_code', target: codeLabel, extra: 0 });
    this.u32(0);
  }
  movMI(m, imm32) { this.u8(0xC7); this._emitModRM(0, m); this.u32(imm32); }
  movMData(m, dataLabel, extra = 0) {
    this.u8(0xC7);
    this._emitModRM(0, m);
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_data', target: dataLabel, extra });
    this.u32(0);
  }
  movMCodeLabel(m, codeLabel) {
    this.u8(0xC7);
    this._emitModRM(0, m);
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_code', target: codeLabel, extra: 0 });
    this.u32(0);
  }

  mov8MR(m, src8) { this.u8(0x88); this._emitModRM(src8, m); }
  mov8RM(dst8, m) { this.u8(0x8A); this._emitModRM(dst8, m); }
  mov8MI(m, imm8) { this.u8(0xC6); this._emitModRM(0, m); this.u8(imm8); }
  mov8RI(dst8, imm8) { this.u8(0xB0 + (dst8 & 7)); this.u8(imm8); }
  mov8RR(dst8, src8) { this.u8(0x88); this._emitModRM(src8, r(dst8)); }

  movzx8RM(dst32, m) { this.u8(0x0F); this.u8(0xB6); this._emitModRM(dst32, m); }
  movzx8RR(dst32, src8) { this.u8(0x0F); this.u8(0xB6); this._emitModRM(dst32, r(src8)); }
  movsx8RM(dst32, m) { this.u8(0x0F); this.u8(0xBE); this._emitModRM(dst32, m); }
  movsx8RR(dst32, src8) { this.u8(0x0F); this.u8(0xBE); this._emitModRM(dst32, r(src8)); }
  lea(dst32, m) { this.u8(0x8D); this._emitModRM(dst32, m); }

  // ALU 32-bit: group 0=add, 1=or, 2=adc, 3=sbb, 4=and, 5=sub, 6=xor, 7=cmp
  _aluRR(g, dst, src) { this.u8((g << 3) | 1); this._emitModRM(src, r(dst)); }
  _aluRM(g, dst, m) { this.u8((g << 3) | 3); this._emitModRM(dst, m); }
  _aluMR(g, m, src) { this.u8((g << 3) | 1); this._emitModRM(src, m); }
  _aluRI(g, dst, imm) {
    if (imm >= -128 && imm <= 127) {
      this.u8(0x83);
      this._emitModRM(g, r(dst));
      this.u8(imm & 0xFF);
    } else {
      this.u8(0x81);
      this._emitModRM(g, r(dst));
      this.u32(imm);
    }
  }
  _aluMI(g, m, imm) {
    if (imm >= -128 && imm <= 127) {
      this.u8(0x83);
      this._emitModRM(g, m);
      this.u8(imm & 0xFF);
    } else {
      this.u8(0x81);
      this._emitModRM(g, m);
      this.u32(imm);
    }
  }

  addRR(d, s) { this._aluRR(0, d, s); }
  addRM(d, m) { this._aluRM(0, d, m); }
  addMR(m, s) { this._aluMR(0, m, s); }
  addRI(d, i) { this._aluRI(0, d, i); }
  addMI(m, i) { this._aluMI(0, m, i); }

  orRR(d, s) { this._aluRR(1, d, s); }
  orRM(d, m) { this._aluRM(1, d, m); }
  orRI(d, i) { this._aluRI(1, d, i); }
  adcRR(d, s) { this._aluRR(2, d, s); }
  sbbRR(d, s) { this._aluRR(3, d, s); }
  andRR(d, s) { this._aluRR(4, d, s); }
  andRM(d, m) { this._aluRM(4, d, m); }
  andRI(d, i) { this._aluRI(4, d, i); }

  subRR(d, s) { this._aluRR(5, d, s); }
  subRM(d, m) { this._aluRM(5, d, m); }
  subMR(m, s) { this._aluMR(5, m, s); }
  subRI(d, i) { this._aluRI(5, d, i); }

  xorRR(d, s) { this._aluRR(6, d, s); }
  xorRM(d, m) { this._aluRM(6, d, m); }
  xorRI(d, i) { this._aluRI(6, d, i); }
  xor8MI(m, i) { this.u8(0x80); this._emitModRM(6, m); this.u8(i); }

  cmpRR(d, s) { this._aluRR(7, d, s); }
  cmpRM(d, m) { this._aluRM(7, d, m); }
  cmpRI(d, i) { this._aluRI(7, d, i); }
  cmpMI(m, i) { this._aluMI(7, m, i); }
  cmp8RI(d, i) { this.u8(0x80); this._emitModRM(7, r(d)); this.u8(i); }

  testRR(d, s) { this.u8(0x85); this._emitModRM(s, r(d)); }
  testRI(d, imm) { this.u8(0xF7); this._emitModRM(0, r(d)); this.u32(imm); }

  incReg(reg) { this.u8(0x40 + (reg & 7)); }
  decReg(reg) { this.u8(0x48 + (reg & 7)); }
  incMem(m) { this.u8(0xFF); this._emitModRM(0, m); }
  decMem(m) { this.u8(0xFF); this._emitModRM(1, m); }
  negReg(reg) { this.u8(0xF7); this._emitModRM(3, r(reg)); }
  notReg(reg) { this.u8(0xF7); this._emitModRM(2, r(reg)); }

  imulRR(d, s) { this.u8(0x0F); this.u8(0xAF); this._emitModRM(d, r(s)); }
  imulRRI(d, s, imm) { this.u8(0x69); this._emitModRM(d, r(s)); this.u32(imm); }
  idivReg(reg) { this.u8(0xF7); this._emitModRM(7, r(reg)); }
  divReg(reg) { this.u8(0xF7); this._emitModRM(6, r(reg)); }

  shlRI(reg, cnt) { this.u8(0xC1); this._emitModRM(4, r(reg)); this.u8(cnt & 31); }
  shrRI(reg, cnt) { this.u8(0xC1); this._emitModRM(5, r(reg)); this.u8(cnt & 31); }
  sarRI(reg, cnt) { this.u8(0xC1); this._emitModRM(7, r(reg)); this.u8(cnt & 31); }
  rolRI(reg, cnt) { this.u8(0xC1); this._emitModRM(0, r(reg)); this.u8(cnt & 31); }
  rorRI(reg, cnt) { this.u8(0xC1); this._emitModRM(1, r(reg)); this.u8(cnt & 31); }

  bsfRR(d, s) { this.u8(0x0F); this.u8(0xBC); this._emitModRM(d, r(s)); }
  bsrRR(d, s) { this.u8(0x0F); this.u8(0xBD); this._emitModRM(d, r(s)); }
  setcc(cc, dst8) { this.u8(0x0F); this.u8(0x90 + (cc & 15)); this._emitModRM(0, r(dst8)); }

  // Control flow (always 32-bit rel32 so pass1/pass2 sizes are invariant!)
  jmp(label) {
    this.u8(0xE9);
    this.fixups.push({ offset: this.bytes.length, type: 'rel32', target: label, extra: 0 });
    this.u32(0);
  }
  jcc(cc, label) {
    this.u8(0x0F);
    this.u8(0x80 + (cc & 15));
    this.fixups.push({ offset: this.bytes.length, type: 'rel32', target: label, extra: 0 });
    this.u32(0);
  }
  call(label) {
    this.u8(0xE8);
    this.fixups.push({ offset: this.bytes.length, type: 'rel32', target: label, extra: 0 });
    this.u32(0);
  }
  callMem(m) {
    this.u8(0xFF);
    this._emitModRM(2, m);
  }
  callIat(dll, fn) {
    this.u8(0xFF);
    this.u8(0x15);
    this.fixups.push({ offset: this.bytes.length, type: 'abs32_iat', target: `${dll}!${fn}`, extra: 0 });
    this.u32(0);
  }
  loop(label) {
    const targetOff = this.labels.get(label);
    if (targetOff === undefined) throw new Error(`loop backward label missing: ${label}`);
    const rel = targetOff - (this.bytes.length + 2);
    this.u8(0xE2);
    this.u8(rel & 0xFF);
  }

  // Convenience shorthands for common condition jumps
  je(l) { this.jcc(CC.E, l); }
  jz(l) { this.jcc(CC.Z, l); }
  jne(l) { this.jcc(CC.NE, l); }
  jnz(l) { this.jcc(CC.NZ, l); }
  jl(l) { this.jcc(CC.L, l); }
  jle(l) { this.jcc(CC.LE, l); }
  jg(l) { this.jcc(CC.G, l); }
  jge(l) { this.jcc(CC.GE, l); }
  jb(l) { this.jcc(CC.B, l); }
  jae(l) { this.jcc(CC.AE, l); }
  jbe(l) { this.jcc(CC.BE, l); }
  ja(l) { this.jcc(CC.A, l); }
  js(l) { this.jcc(CC.S, l); }
  jns(l) { this.jcc(CC.NS, l); }

  finalize() {
    const out = Uint8Array.from(this.bytes);
    const dv = new DataView(out.buffer);
    for (const f of this.fixups) {
      if (f.type === 'rel32') {
        const targetOff = this.labels.get(f.target);
        if (targetOff === undefined) throw new Error(`Unresolved code label: ${f.target}`);
        const rel = targetOff - (f.offset + 4);
        dv.setInt32(f.offset, rel, true);
      } else if (f.type === 'abs32_code') {
        const targetOff = this.labels.get(f.target);
        if (targetOff === undefined) throw new Error(`Unresolved code label: ${f.target}`);
        dv.setUint32(f.offset, (this.codeBaseVa + targetOff + f.extra) >>> 0, true);
      } else if (f.type === 'abs32_data') {
        const va = this.resolveDataVa(f.target);
        dv.setUint32(f.offset, (va + f.extra) >>> 0, true);
      } else if (f.type === 'abs32_iat') {
        const va = this.resolveIatVa(f.target);
        dv.setUint32(f.offset, va >>> 0, true);
      }
    }
    return out;
  }
}
