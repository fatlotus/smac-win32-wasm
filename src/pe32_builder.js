import { X86Assembler } from './x86_asm.js';

function alignUp(val, align) {
  return (val + align - 1) & ~(align - 1);
}

export class DataBuilder {
  constructor() {
    this.bytes = [];
    this.labels = new Map();
  }

  get offset() {
    return this.bytes.length;
  }

  align(n) {
    while (this.bytes.length % n !== 0) this.bytes.push(0);
  }

  label(name) {
    this.labels.set(name, this.bytes.length);
  }

  db(...vals) {
    for (const v of vals) this.bytes.push(v & 0xFF);
  }

  zeros(count) {
    for (let i = 0; i < count; i++) this.bytes.push(0);
  }

  dd(...vals) {
    for (const v of vals) {
      const x = v >>> 0;
      this.bytes.push(x & 0xFF, (x >> 8) & 0xFF, (x >> 16) & 0xFF, (x >> 24) & 0xFF);
    }
  }

  cstr(str) {
    for (let i = 0; i < str.length; i++) this.bytes.push(str.charCodeAt(i) & 0xFF);
    this.bytes.push(0);
  }

  u8Array(arr) {
    for (let i = 0; i < arr.length; i++) this.bytes.push(arr[i] & 0xFF);
  }

  toUint8Array() {
    return Uint8Array.from(this.bytes);
  }
}

function buildImportSection(idataRva, importsSpec) {
  // importsSpec: [{ dll: 'KERNEL32.dll', funcs: ['ExitProcess', ...] }, ...]
  const buf = [];
  const pushU16 = (v) => buf.push(v & 0xFF, (v >> 8) & 0xFF);
  const pushU32 = (v) => {
    const x = v >>> 0;
    buf.push(x & 0xFF, (x >> 8) & 0xFF, (x >> 16) & 0xFF, (x >> 24) & 0xFF);
  };
  const setU32 = (off, v) => {
    const x = v >>> 0;
    buf[off] = x & 0xFF;
    buf[off + 1] = (x >> 8) & 0xFF;
    buf[off + 2] = (x >> 16) & 0xFF;
    buf[off + 3] = (x >> 24) & 0xFF;
  };
  const pushCStr = (s) => {
    for (let i = 0; i < s.length; i++) buf.push(s.charCodeAt(i) & 0xFF);
    buf.push(0);
  };

  const descTableSize = (importsSpec.length + 1) * 20;
  for (let i = 0; i < descTableSize; i++) buf.push(0);

  const iltOffsets = [];
  const iatOffsets = [];
  const iatRvaByFullName = new Map();

  // Allocate ILTs
  for (const grp of importsSpec) {
    iltOffsets.push(buf.length);
    for (let i = 0; i <= grp.funcs.length; i++) pushU32(0);
  }

  // Allocate IATs
  const iatStartOffset = buf.length;
  for (const grp of importsSpec) {
    iatOffsets.push(buf.length);
    for (const fn of grp.funcs) {
      iatRvaByFullName.set(`${grp.dll}!${fn}`, (idataRva + buf.length) >>> 0);
      pushU32(0);
    }
    pushU32(0);
  }
  const iatTotalBytes = buf.length - iatStartOffset;

  // Write DLL names, Hint/Name entries, and patch descriptors + ILT + IAT
  for (let d = 0; d < importsSpec.length; d++) {
    const grp = importsSpec[d];
    const dllNameRva = (idataRva + buf.length) >>> 0;
    pushCStr(grp.dll);
    if (buf.length & 1) buf.push(0);

    const descOff = d * 20;
    setU32(descOff + 0, (idataRva + iltOffsets[d]) >>> 0); // OriginalFirstThunk
    setU32(descOff + 4, 0);
    setU32(descOff + 8, 0);
    setU32(descOff + 12, dllNameRva);
    setU32(descOff + 16, (idataRva + iatOffsets[d]) >>> 0); // FirstThunk

    for (let f = 0; f < grp.funcs.length; f++) {
      const hnRva = (idataRva + buf.length) >>> 0;
      pushU16(0); // Hint
      pushCStr(grp.funcs[f]);
      if (buf.length & 1) buf.push(0);

      setU32(iltOffsets[d] + f * 4, hnRva);
      setU32(iatOffsets[d] + f * 4, hnRva);
    }
  }

  return {
    bytes: Uint8Array.from(buf),
    iatStartRva: (idataRva + iatStartOffset) >>> 0,
    iatTotalBytes,
    iatRvaByFullName,
  };
}

/**
 * Build a valid Win32 PE32 (i386 GUI) executable from an import table,
 * data builder function, and x86 assembler callback.
 */
export function buildPE32Executable({
  importsSpec,
  buildData,
  buildCode,
  entryLabel = 'WinMain',
  imageBase = 0x00400000,
}) {
  const SECTION_ALIGN = 0x1000;
  const FILE_ALIGN = 0x200;
  const HEADERS_SIZE = 0x400;
  const TEXT_RVA = 0x1000;

  // Build data once (data layout doesn't depend on text size)
  const db = new DataBuilder();
  buildData(db);
  const dataBytesRaw = db.toUint8Array();
  const textRawPlaceholder = (() => {
    const a = new X86Assembler(
      imageBase + TEXT_RVA,
      () => imageBase + 0x2000,
      () => imageBase + 0x3000,
    );
    buildCode(a, db);
    return a.finalize();
  })();

  const textVSize = Math.max(SECTION_ALIGN, alignUp(textRawPlaceholder.length, SECTION_ALIGN));
  const dataRva = TEXT_RVA + textVSize;
  const dataVSize = Math.max(SECTION_ALIGN, alignUp(dataBytesRaw.length, SECTION_ALIGN));
  const idataRva = dataRva + dataVSize;

  const idata = buildImportSection(idataRva, importsSpec);
  const idataVSize = Math.max(SECTION_ALIGN, alignUp(idata.bytes.length, SECTION_ALIGN));
  const sizeOfImage = idataRva + idataVSize;

  // Pass 2: assemble .text with exact .data and .idata VAs
  const a = new X86Assembler(
    imageBase + TEXT_RVA,
    (label) => {
      const off = db.labels.get(label);
      if (off === undefined) throw new Error(`Unknown data label: ${label}`);
      return (imageBase + dataRva + off) >>> 0;
    },
    (fullName) => {
      const rva = idata.iatRvaByFullName.get(fullName);
      if (rva === undefined) throw new Error(`Unknown IAT import: ${fullName}`);
      return (imageBase + rva) >>> 0;
    },
  );
  buildCode(a, db);
  const textBytesRaw = a.finalize();

  const entryOff = a.labels.get(entryLabel);
  if (entryOff === undefined) throw new Error(`Missing entry label ${entryLabel}`);
  const entryRva = (TEXT_RVA + entryOff) >>> 0;

  const textRawAligned = alignUp(Math.max(1, textBytesRaw.length), FILE_ALIGN);
  const dataRawAligned = alignUp(Math.max(1, dataBytesRaw.length), FILE_ALIGN);
  const idataRawAligned = alignUp(Math.max(1, idata.bytes.length), FILE_ALIGN);

  const textPtr = HEADERS_SIZE;
  const dataPtr = textPtr + textRawAligned;
  const idataPtr = dataPtr + dataRawAligned;
  const totalFileSize = idataPtr + idataRawAligned;

  const pe = new Uint8Array(totalFileSize);
  const dv = new DataView(pe.buffer);

  // DOS Header
  pe[0] = 0x4D; // 'M'
  pe[1] = 0x5A; // 'Z'
  dv.setUint16(0x04, 0x0001, true);
  dv.setUint16(0x08, 0x0004, true);
  dv.setUint16(0x10, 0x00B8, true);
  const e_lfanew = 0x80;
  dv.setUint32(0x3C, e_lfanew, true);

  // PE Signature
  pe[e_lfanew + 0] = 0x50;
  pe[e_lfanew + 1] = 0x45;
  pe[e_lfanew + 2] = 0x00;
  pe[e_lfanew + 3] = 0x00;

  // COFF File Header (20 bytes)
  const coff = e_lfanew + 4;
  dv.setUint16(coff + 0, 0x014C, true); // i386
  dv.setUint16(coff + 2, 3, true);      // NumberOfSections (.text, .data, .idata)
  dv.setUint32(coff + 4, 0x36D40000, true); // 1999 SMAC era timestamp
  dv.setUint16(coff + 16, 224, true);   // SizeOfOptionalHeader
  dv.setUint16(coff + 18, 0x0103, true); // RELOCS_STRIPPED | EXECUTABLE_IMAGE | 32BIT_MACHINE

  // Optional Header PE32 (224 bytes)
  const opt = coff + 20;
  dv.setUint16(opt + 0, 0x010B, true); // PE32 magic
  pe[opt + 2] = 6; // Linker major (MSVC 6.0 era)
  pe[opt + 3] = 0;
  dv.setUint32(opt + 4, textRawAligned, true); // SizeOfCode
  dv.setUint32(opt + 8, dataRawAligned + idataRawAligned, true); // SizeOfInitializedData
  dv.setUint32(opt + 16, entryRva, true); // AddressOfEntryPoint
  dv.setUint32(opt + 20, TEXT_RVA, true); // BaseOfCode
  dv.setUint32(opt + 24, dataRva, true);  // BaseOfData
  dv.setUint32(opt + 28, imageBase >>> 0, true);
  dv.setUint32(opt + 32, SECTION_ALIGN, true);
  dv.setUint32(opt + 36, FILE_ALIGN, true);
  dv.setUint16(opt + 40, 4, true); // MajorOperatingSystemVersion
  dv.setUint16(opt + 48, 4, true); // MajorSubsystemVersion
  dv.setUint32(opt + 56, sizeOfImage, true);
  dv.setUint32(opt + 60, HEADERS_SIZE, true);
  dv.setUint16(opt + 68, 2, true); // IMAGE_SUBSYSTEM_WINDOWS_GUI
  dv.setUint32(opt + 72, 0x00100000, true); // SizeOfStackReserve
  dv.setUint32(opt + 76, 0x00010000, true); // SizeOfStackCommit
  dv.setUint32(opt + 80, 0x00100000, true); // SizeOfHeapReserve
  dv.setUint32(opt + 84, 0x00010000, true); // SizeOfHeapCommit
  dv.setUint32(opt + 92, 16, true); // NumberOfRvaAndSizes

  // DataDirectory[1]: Import Table
  dv.setUint32(opt + 96 + 1 * 8 + 0, idataRva, true);
  dv.setUint32(opt + 96 + 1 * 8 + 4, idata.bytes.length, true);
  // DataDirectory[12]: IAT
  dv.setUint32(opt + 96 + 12 * 8 + 0, idata.iatStartRva, true);
  dv.setUint32(opt + 96 + 12 * 8 + 4, idata.iatTotalBytes, true);

  // Section Headers
  const writeSection = (idx, name, vsize, rva, rawSize, rawPtr, chars) => {
    const off = opt + 224 + idx * 40;
    for (let i = 0; i < 8 && i < name.length; i++) pe[off + i] = name.charCodeAt(i);
    dv.setUint32(off + 8, vsize, true);
    dv.setUint32(off + 12, rva, true);
    dv.setUint32(off + 16, rawSize, true);
    dv.setUint32(off + 20, rawPtr, true);
    dv.setUint32(off + 36, chars >>> 0, true);
  };

  writeSection(0, '.text', Math.max(1, textBytesRaw.length), TEXT_RVA, textRawAligned, textPtr, 0x60000020);
  writeSection(1, '.data', Math.max(1, dataBytesRaw.length), dataRva, dataRawAligned, dataPtr, 0xC0000040);
  writeSection(2, '.idata', Math.max(1, idata.bytes.length), idataRva, idataRawAligned, idataPtr, 0xC0000040);

  // Copy section payloads
  pe.set(textBytesRaw, textPtr);
  pe.set(dataBytesRaw, dataPtr);
  pe.set(idata.bytes, idataPtr);

  return pe;
}
