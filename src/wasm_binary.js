/**
 * Minimal, zero-dependency WebAssembly 1.0 MVP binary encoder.
 */

export const VALTYPE = {
  i32: 0x7F,
  i64: 0x7E,
  f32: 0x7D,
  f64: 0x7C,
  funcref: 0x70,
  void: 0x40,
};

export const SECTION = {
  TYPE: 1,
  IMPORT: 2,
  FUNCTION: 3,
  TABLE: 4,
  MEMORY: 5,
  GLOBAL: 6,
  EXPORT: 7,
  START: 8,
  ELEMENT: 9,
  CODE: 10,
  DATA: 11,
};

export const OP = {
  unreachable: 0x00,
  nop: 0x01,
  block: 0x02,
  loop: 0x03,
  if: 0x04,
  else: 0x05,
  end: 0x0B,
  br: 0x0C,
  br_if: 0x0D,
  br_table: 0x0E,
  return: 0x0F,
  call: 0x10,
  call_indirect: 0x11,
  drop: 0x1A,
  select: 0x1B,

  local_get: 0x20,
  local_set: 0x21,
  local_tee: 0x22,
  global_get: 0x23,
  global_set: 0x24,

  i32_load: 0x28,
  i64_load: 0x29,
  f32_load: 0x2A,
  f64_load: 0x2B,
  i32_load8_s: 0x2C,
  i32_load8_u: 0x2D,
  i32_load16_s: 0x2E,
  i32_load16_u: 0x2F,
  i32_store: 0x36,
  i64_store: 0x37,
  f32_store: 0x38,
  f64_store: 0x39,
  i32_store8: 0x3A,
  i32_store16: 0x3B,

  memory_size: 0x3F,
  memory_grow: 0x40,

  i32_const: 0x41,
  i64_const: 0x42,
  f64_const: 0x44,

  i32_eqz: 0x45,
  i32_eq: 0x46,
  i32_ne: 0x47,
  i32_lt_s: 0x48,
  i32_lt_u: 0x49,
  i32_gt_s: 0x4A,
  i32_gt_u: 0x4B,
  i32_le_s: 0x4C,
  i32_le_u: 0x4D,
  i32_ge_s: 0x4E,
  i32_ge_u: 0x4F,

  i64_eqz: 0x50,
  i64_eq: 0x51,
  i64_ne: 0x52,
  i64_lt_s: 0x53,
  i64_lt_u: 0x54,
  i64_gt_s: 0x55,
  i64_gt_u: 0x56,
  i64_le_s: 0x57,
  i64_le_u: 0x58,
  i64_ge_s: 0x59,
  i64_ge_u: 0x5A,

  f64_eq: 0x61,
  f64_ne: 0x62,
  f64_lt: 0x63,
  f64_gt: 0x64,
  f64_le: 0x65,
  f64_ge: 0x66,

  i32_clz: 0x67,
  i32_ctz: 0x68,
  i32_popcnt: 0x69,
  i32_add: 0x6A,
  i32_sub: 0x6B,
  i32_mul: 0x6C,
  i32_div_s: 0x6D,
  i32_div_u: 0x6E,
  i32_rem_s: 0x6F,
  i32_rem_u: 0x70,
  i32_and: 0x71,
  i32_or: 0x72,
  i32_xor: 0x73,
  i32_shl: 0x74,
  i32_shr_s: 0x75,
  i32_shr_u: 0x76,
  i32_rotl: 0x77,
  i32_rotr: 0x78,

  i64_add: 0x7C,
  i64_sub: 0x7D,
  i64_mul: 0x7E,
  i64_div_s: 0x7F,
  i64_div_u: 0x80,
  i64_rem_s: 0x81,
  i64_rem_u: 0x82,
  i64_and: 0x83,
  i64_or: 0x84,
  i64_xor: 0x85,
  i64_shl: 0x86,
  i64_shr_s: 0x87,
  i64_shr_u: 0x88,

  f64_abs: 0x99,
  f64_neg: 0x9A,
  f64_ceil: 0x9B,
  f64_floor: 0x9C,
  f64_trunc: 0x9D,
  f64_nearest: 0x9E,
  f64_sqrt: 0x9F,
  f64_add: 0xA0,
  f64_sub: 0xA1,
  f64_mul: 0xA2,
  f64_div: 0xA3,

  i32_wrap_i64: 0xA7,
  i64_extend_i32_s: 0xAC,
  i64_extend_i32_u: 0xAD,
  f32_demote_f64: 0xB6,
  f64_convert_i32_s: 0xB7,
  f64_convert_i64_s: 0xB9,
  f64_promote_f32: 0xBB,
};

export class ByteWriter {
  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(initialCap);
    this.len = 0;
  }

  ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let newCap = this.buf.length * 2;
    while (newCap < this.len + extra) newCap *= 2;
    const next = new Uint8Array(newCap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  u8(v) {
    this.ensure(1);
    this.buf[this.len++] = v & 0xFF;
    return this;
  }

  bytes(arr) {
    const u8 = arr instanceof Uint8Array ? arr : new Uint8Array(arr);
    this.ensure(u8.length);
    this.buf.set(u8, this.len);
    this.len += u8.length;
    return this;
  }

  u32(v) {
    this.ensure(4);
    const x = v >>> 0;
    this.buf[this.len++] = x & 0xFF;
    this.buf[this.len++] = (x >>> 8) & 0xFF;
    this.buf[this.len++] = (x >>> 16) & 0xFF;
    this.buf[this.len++] = (x >>> 24) & 0xFF;
    return this;
  }

  uleb(value) {
    let v = value >>> 0;
    do {
      let byte = v & 0x7F;
      v >>>= 7;
      if (v !== 0) byte |= 0x80;
      this.u8(byte);
    } while (v !== 0);
    return this;
  }

  sleb(value) {
    let v = value | 0;
    let more = true;
    while (more) {
      let byte = v & 0x7F;
      v >>= 7;
      const signBit = (byte & 0x40) !== 0;
      if ((v === 0 && !signBit) || (v === -1 && signBit)) {
        more = false;
      } else {
        byte |= 0x80;
      }
      this.u8(byte);
    }
    return this;
  }

  sleb64(valueBig) {
    let v = typeof valueBig === 'bigint' ? valueBig : BigInt(valueBig);
    let more = true;
    while (more) {
      let byte = Number(v & 0x7Fn);
      v >>= 7n;
      const signBit = (byte & 0x40) !== 0;
      if ((v === 0n && !signBit) || (v === -1n && signBit)) {
        more = false;
      } else {
        byte |= 0x80;
      }
      this.u8(byte);
    }
    return this;
  }

  f64(val) {
    this.ensure(8);
    if (!this._f64Scratch) {
      this._f64Buf = new ArrayBuffer(8);
      this._f64Scratch = new DataView(this._f64Buf);
      this._f64U8 = new Uint8Array(this._f64Buf);
    }
    this._f64Scratch.setFloat64(0, val, true);
    this.buf.set(this._f64U8, this.len);
    this.len += 8;
    return this;
  }

  str(s) {
    const encoded = new TextEncoder().encode(s);
    this.uleb(encoded.length);
    this.bytes(encoded);
    return this;
  }

  toUint8Array() {
    return this.buf.slice(0, this.len);
  }
}

export class WasmModuleBuilder {
  constructor() {
    this.types = [];
    this.imports = [];
    this.functions = []; // { typeIdx, locals: [[count, type], ...], body: ByteWriter }
    this.tables = [];    // { elemType, min, max }
    this.globals = [];   // { valType, mutable, initI32 }
    this.exports = [];   // { name, kind, idx }
    this.elements = [];  // { tableIdx, offsetExpr, funcIndices }
    this.data = [];      // { memIdx, offset, bytes }
    this.numImportedFuncs = 0;
  }

  addType(params, results) {
    const key = `${params.join(',')}=>${results.join(',')}`;
    const existing = this.types.findIndex((t) => t.key === key);
    if (existing !== -1) return existing;
    const idx = this.types.length;
    this.types.push({ key, params, results });
    return idx;
  }

  addImportedFunc(module, name, params, results) {
    const typeIdx = this.addType(params, results);
    const funcIdx = this.numImportedFuncs++;
    this.imports.push({ module, name, kind: 0x00, typeIdx });
    return funcIdx;
  }

  addImportedMemory(module, name, minPages, maxPages = null) {
    this.imports.push({ module, name, kind: 0x02, minPages, maxPages });
  }

  addTable(min, max = null) {
    const idx = this.tables.length;
    this.tables.push({ elemType: VALTYPE.funcref, min, max });
    return idx;
  }

  addGlobal(valType, mutable, initI32 = 0) {
    const idx = this.globals.length;
    this.globals.push({ valType, mutable: Boolean(mutable), initI32: initI32 | 0 });
    return idx;
  }

  addFunction(params, results, localGroups, bodyBytes) {
    const typeIdx = this.addType(params, results);
    const funcIdx = this.numImportedFuncs + this.functions.length;
    this.functions.push({ typeIdx, localGroups, bodyBytes });
    return funcIdx;
  }

  addExport(name, kind, idx) {
    this.exports.push({ name, kind, idx });
  }

  addElement(tableIdx, offset, funcIndices) {
    this.elements.push({ tableIdx, offset, funcIndices });
  }

  addData(offset, bytes) {
    this.data.push({ memIdx: 0, offset, bytes });
  }

  emitSection(out, id, writePayload) {
    const payload = new ByteWriter();
    writePayload(payload);
    out.u8(id);
    out.uleb(payload.len);
    out.bytes(payload.toUint8Array());
  }

  build() {
    const out = new ByteWriter(16384);
    // Magic + version 1
    out.u8(0x00).u8(0x61).u8(0x73).u8(0x6D);
    out.u8(0x01).u8(0x00).u8(0x00).u8(0x00);

    // 1. Type Section
    if (this.types.length > 0) {
      this.emitSection(out, SECTION.TYPE, (w) => {
        w.uleb(this.types.length);
        for (const t of this.types) {
          w.u8(0x60);
          w.uleb(t.params.length);
          for (const p of t.params) w.u8(p);
          w.uleb(t.results.length);
          for (const r of t.results) w.u8(r);
        }
      });
    }

    // 2. Import Section
    if (this.imports.length > 0) {
      this.emitSection(out, SECTION.IMPORT, (w) => {
        w.uleb(this.imports.length);
        for (const imp of this.imports) {
          w.str(imp.module);
          w.str(imp.name);
          w.u8(imp.kind);
          if (imp.kind === 0x00) {
            w.uleb(imp.typeIdx);
          } else if (imp.kind === 0x02) {
            if (imp.maxPages !== null) {
              w.u8(0x01);
              w.uleb(imp.minPages);
              w.uleb(imp.maxPages);
            } else {
              w.u8(0x00);
              w.uleb(imp.minPages);
            }
          }
        }
      });
    }

    // 3. Function Section
    if (this.functions.length > 0) {
      this.emitSection(out, SECTION.FUNCTION, (w) => {
        w.uleb(this.functions.length);
        for (const f of this.functions) w.uleb(f.typeIdx);
      });
    }

    // 4. Table Section
    if (this.tables.length > 0) {
      this.emitSection(out, SECTION.TABLE, (w) => {
        w.uleb(this.tables.length);
        for (const t of this.tables) {
          w.u8(t.elemType);
          if (t.max !== null) {
            w.u8(0x01).uleb(t.min).uleb(t.max);
          } else {
            w.u8(0x00).uleb(t.min);
          }
        }
      });
    }

    // 6. Global Section
    if (this.globals.length > 0) {
      this.emitSection(out, SECTION.GLOBAL, (w) => {
        w.uleb(this.globals.length);
        for (const g of this.globals) {
          w.u8(g.valType);
          w.u8(g.mutable ? 1 : 0);
          w.u8(OP.i32_const).sleb(g.initI32).u8(OP.end);
        }
      });
    }

    // 7. Export Section
    if (this.exports.length > 0) {
      this.emitSection(out, SECTION.EXPORT, (w) => {
        w.uleb(this.exports.length);
        for (const exp of this.exports) {
          w.str(exp.name);
          w.u8(exp.kind);
          w.uleb(exp.idx);
        }
      });
    }

    // 9. Element Section
    if (this.elements.length > 0) {
      this.emitSection(out, SECTION.ELEMENT, (w) => {
        w.uleb(this.elements.length);
        for (const el of this.elements) {
          w.uleb(el.tableIdx);
          w.u8(OP.i32_const).sleb(el.offset).u8(OP.end);
          w.uleb(el.funcIndices.length);
          for (const fi of el.funcIndices) w.uleb(fi);
        }
      });
    }

    // 10. Code Section
    if (this.functions.length > 0) {
      this.emitSection(out, SECTION.CODE, (w) => {
        w.uleb(this.functions.length);
        for (const f of this.functions) {
          const fnBuf = new ByteWriter();
          fnBuf.uleb(f.localGroups.length);
          for (const [count, type] of f.localGroups) {
            fnBuf.uleb(count).u8(type);
          }
          fnBuf.bytes(f.bodyBytes);
          fnBuf.u8(OP.end);
          w.uleb(fnBuf.len);
          w.bytes(fnBuf.toUint8Array());
        }
      });
    }

    // 11. Data Section
    if (this.data.length > 0) {
      this.emitSection(out, SECTION.DATA, (w) => {
        w.uleb(this.data.length);
        for (const d of this.data) {
          w.uleb(d.memIdx);
          w.u8(OP.i32_const).sleb(d.offset).u8(OP.end);
          w.uleb(d.bytes.length);
          w.bytes(d.bytes);
        }
      });
    }

    return out.toUint8Array();
  }
}
