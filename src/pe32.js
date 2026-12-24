import {
  DEFAULT_IMAGE_BASE,
  STACK_BASE,
  STACK_INIT_ESP,
  TEB_BASE,
  THUNK_BASE,
  WIN32_API_CATALOG,
} from './memory_layout.js';

function readCString(bytes, offset, maxLen = 256) {
  if (offset < 0 || offset >= bytes.length) return '';
  let out = '';
  const limit = Math.min(bytes.length, offset + maxLen);
  for (let i = offset; i < limit; i++) {
    const ch = bytes[i];
    if (ch === 0) break;
    out += String.fromCharCode(ch);
  }
  return out;
}

function readSectionName(bytes, offset) {
  let out = '';
  for (let i = 0; i < 8; i++) {
    const ch = bytes[offset + i];
    if (ch === 0) break;
    out += String.fromCharCode(ch);
  }
  return out;
}

// Build case-insensitive lookup map for WIN32_API_CATALOG
const CATALOG_LOWER = new Map();
for (const [dll, funcs] of Object.entries(WIN32_API_CATALOG)) {
  const fnMap = new Map();
  for (const [fn, status] of Object.entries(funcs)) {
    fnMap.set(fn.toLowerCase(), { canonicalName: fn, status });
  }
  CATALOG_LOWER.set(dll.toLowerCase(), { canonicalDll: dll, fnMap });
}

export function classifyWin32Import(dllName, funcName) {
  const dllEntry = CATALOG_LOWER.get((dllName || '').toLowerCase());
  if (!dllEntry) {
    return { status: 'missing', canonicalDll: dllName, canonicalName: funcName };
  }
  if (!funcName) {
    return { status: 'missing', canonicalDll: dllEntry.canonicalDll, canonicalName: '<ordinal>' };
  }
  const fnEntry = dllEntry.fnMap.get(funcName.toLowerCase());
  if (!fnEntry) {
    return { status: 'missing', canonicalDll: dllEntry.canonicalDll, canonicalName: funcName };
  }
  return {
    status: fnEntry.status,
    canonicalDll: dllEntry.canonicalDll,
    canonicalName: fnEntry.canonicalName,
  };
}

/**
 * Parse a Win32 PE32 (IA-32 / i386) executable from raw bytes.
 */
export function parsePE32(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length < 0x100) {
    throw new Error('File too small to be a valid PE32 executable.');
  }
  if (bytes[0] !== 0x4D || bytes[1] !== 0x5A) {
    throw new Error('Missing MZ DOS signature.');
  }

  const e_lfanew = dv.getUint32(0x3C, true);
  if (e_lfanew + 24 > bytes.length) {
    throw new Error(`Invalid e_lfanew offset 0x${e_lfanew.toString(16)}.`);
  }
  if (
    bytes[e_lfanew] !== 0x50 ||
    bytes[e_lfanew + 1] !== 0x45 ||
    bytes[e_lfanew + 2] !== 0x00 ||
    bytes[e_lfanew + 3] !== 0x00
  ) {
    throw new Error('Missing PE\\0\\0 signature.');
  }

  const coffOffset = e_lfanew + 4;
  const machine = dv.getUint16(coffOffset + 0, true);
  if (machine !== 0x014C) {
    throw new Error(`Unsupported COFF machine 0x${machine.toString(16)} (expected 0x014C i386).`);
  }
  const numberOfSections = dv.getUint16(coffOffset + 2, true);
  const timeDateStamp = dv.getUint32(coffOffset + 4, true);
  const sizeOfOptionalHeader = dv.getUint16(coffOffset + 16, true);
  const characteristics = dv.getUint16(coffOffset + 18, true);

  const optOffset = coffOffset + 20;
  if (optOffset + sizeOfOptionalHeader > bytes.length || sizeOfOptionalHeader < 96) {
    throw new Error('Invalid Optional Header size.');
  }

  const magic = dv.getUint16(optOffset + 0, true);
  if (magic !== 0x010B) {
    throw new Error(`Unsupported Optional Header magic 0x${magic.toString(16)} (expected 0x010B PE32).`);
  }

  const entryPointRva = dv.getUint32(optOffset + 16, true);
  const baseOfCode = dv.getUint32(optOffset + 20, true);
  const baseOfData = dv.getUint32(optOffset + 24, true);
  const imageBase = dv.getUint32(optOffset + 28, true) || DEFAULT_IMAGE_BASE;
  const sectionAlignment = dv.getUint32(optOffset + 32, true);
  const fileAlignment = dv.getUint32(optOffset + 36, true);
  const sizeOfImage = dv.getUint32(optOffset + 56, true);
  const sizeOfHeaders = dv.getUint32(optOffset + 60, true);
  const subsystem = dv.getUint16(optOffset + 68, true);
  const numberOfRvaAndSizes = dv.getUint32(optOffset + 92, true);

  const dirCount = Math.min(numberOfRvaAndSizes, 16);
  const dataDirectories = [];
  for (let i = 0; i < dirCount; i++) {
    const off = optOffset + 96 + i * 8;
    if (off + 8 <= bytes.length) {
      dataDirectories.push({
        index: i,
        virtualAddress: dv.getUint32(off, true),
        size: dv.getUint32(off + 4, true),
      });
    }
  }

  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  const sections = [];
  for (let i = 0; i < numberOfSections; i++) {
    const off = sectionTableOffset + i * 40;
    if (off + 40 > bytes.length) break;
    const name = readSectionName(bytes, off);
    const virtualSize = dv.getUint32(off + 8, true);
    const virtualAddress = dv.getUint32(off + 12, true);
    const rawSize = dv.getUint32(off + 16, true);
    const rawPtr = dv.getUint32(off + 20, true);
    const secChars = dv.getUint32(off + 36, true);
    sections.push({
      name,
      virtualSize,
      virtualAddress,
      va: (imageBase + virtualAddress) >>> 0,
      rawSize,
      rawPtr,
      characteristics: secChars,
      isExecutable: Boolean(secChars & 0x20000020),
      isReadable: Boolean(secChars & 0x40000000),
      isWritable: Boolean(secChars & 0x80000000),
    });
  }

  function rvaToFileOffset(rva) {
    if (rva < sizeOfHeaders) return rva;
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.rawSize);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        const delta = rva - sec.virtualAddress;
        if (delta < sec.rawSize && sec.rawPtr + delta < bytes.length) {
          return sec.rawPtr + delta;
        }
        return -1;
      }
    }
    return -1;
  }

  // Parse Import Directory Table (DataDirectory[1])
  const imports = [];
  const importsByIatVa = new Map();
  const importsByThunkVa = new Map();
  const dllGroups = [];

  const importDir = dataDirectories[1];
  let nextThunkVa = THUNK_BASE;
  if (importDir && importDir.virtualAddress !== 0) {
    let descOff = rvaToFileOffset(importDir.virtualAddress);
    while (descOff >= 0 && descOff + 20 <= bytes.length) {
      const originalFirstThunk = dv.getUint32(descOff + 0, true);
      const tdStamp = dv.getUint32(descOff + 4, true);
      const forwarderChain = dv.getUint32(descOff + 8, true);
      const nameRva = dv.getUint32(descOff + 12, true);
      const firstThunk = dv.getUint32(descOff + 16, true);
      descOff += 20;

      if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
      if (nameRva === 0 || firstThunk === 0) continue;

      const nameOff = rvaToFileOffset(nameRva);
      const dllName = nameOff >= 0 ? readCString(bytes, nameOff, 128) : 'UNKNOWN.dll';
      const lookupRva = originalFirstThunk !== 0 ? originalFirstThunk : firstThunk;
      let iltOff = rvaToFileOffset(lookupRva);

      const dllFuncs = [];
      let slotIdx = 0;
      while (iltOff >= 0 && iltOff + 4 <= bytes.length) {
        const entry = dv.getUint32(iltOff, true);
        iltOff += 4;
        if (entry === 0) break;

        const isOrdinal = Boolean(entry & 0x80000000);
        let funcName = null;
        let ordinal = null;
        let hint = 0;
        if (isOrdinal) {
          ordinal = entry & 0xFFFF;
          funcName = `#${ordinal}`;
        } else {
          const hintNameOff = rvaToFileOffset(entry & 0x7FFFFFFF);
          if (hintNameOff >= 0 && hintNameOff + 2 < bytes.length) {
            hint = dv.getUint16(hintNameOff, true);
            funcName = readCString(bytes, hintNameOff + 2, 192);
          }
        }

        const iatRva = (firstThunk + slotIdx * 4) >>> 0;
        const iatVa = (imageBase + iatRva) >>> 0;
        const thunkVa = nextThunkVa >>> 0;
        nextThunkVa += 4;

        const classified = classifyWin32Import(dllName, funcName);
        const rec = {
          dll: dllName,
          canonicalDll: classified.canonicalDll,
          name: funcName || `#${ordinal ?? 0}`,
          canonicalName: classified.canonicalName,
          ordinal,
          hint,
          isOrdinal,
          iatRva,
          iatVa,
          thunkVa,
          supportStatus: classified.status,
          fullName: `${dllName}!${funcName || `#${ordinal ?? 0}`}`,
        };

        imports.push(rec);
        dllFuncs.push(rec);
        importsByIatVa.set(iatVa, rec);
        importsByThunkVa.set(thunkVa, rec);
        slotIdx++;
      }

      dllGroups.push({
        dll: dllName,
        timeDateStamp: tdStamp,
        forwarderChain,
        firstThunk,
        functions: dllFuncs,
      });
    }
  }

  // Detect SMAC / Win32 signatures & build compatibility report
  const compatReport = buildCompatibilityReport(bytes, sections, imports, dllGroups);

  return {
    rawBytes: bytes,
    machine,
    numberOfSections,
    timeDateStamp,
    characteristics,
    entryPointRva,
    entryPointVa: (imageBase + entryPointRva) >>> 0,
    baseOfCode,
    baseOfData,
    imageBase,
    sectionAlignment,
    fileAlignment,
    sizeOfImage,
    sizeOfHeaders,
    subsystem,
    dataDirectories,
    sections,
    imports,
    dllGroups,
    importsByIatVa,
    importsByThunkVa,
    compatReport,
    rvaToFileOffset,
  };
}

function buildCompatibilityReport(bytes, sections, imports, dllGroups) {
  let implemented = 0;
  let stubbed = 0;
  let missing = 0;
  for (const imp of imports) {
    if (imp.supportStatus === 'implemented') implemented++;
    else if (imp.supportStatus === 'stubbed') stubbed++;
    else missing++;
  }

  const dllNames = new Set(dllGroups.map((g) => g.dll.toLowerCase()));
  const textSampleLen = Math.min(bytes.length, 4 * 1024 * 1024);
  let asciiWindow = '';
  for (let i = 0; i < textSampleLen; i++) {
    const b = bytes[i];
    asciiWindow += b >= 32 && b < 127 ? String.fromCharCode(b) : ' ';
  }

  const smacMarkers = [];
  if (dllNames.has('ddraw.dll')) smacMarkers.push('Imports DDRAW.dll (DirectDraw 2D surface/palette pipeline)');
  if (dllNames.has('gdi32.dll')) smacMarkers.push('Imports GDI32.dll (DIBSection / BitBlt fallback pipeline)');
  if (dllNames.has('dplayx.dll')) smacMarkers.push('Imports DPLAYX.dll (DirectPlay multiplayer interface)');
  if (dllNames.has('dsound.dll')) smacMarkers.push('Imports DSOUND.dll (DirectSound audio mixer)');
  if (/Alpha Centauri/i.test(asciiWindow)) smacMarkers.push('String signature: "Alpha Centauri"');
  if (/Firaxis/i.test(asciiWindow)) smacMarkers.push('String signature: "Firaxis"');
  if (/terranx?/i.test(asciiWindow)) smacMarkers.push('String signature: "terran/terranx"');
  if (/DDSURFACEDESC|DirectDrawCreate|Chiron|Xenofungus/i.test(asciiWindow)) {
    smacMarkers.push('SMAC graphics/world markers detected');
  }

  const total = imports.length;
  const supported = implemented + stubbed;
  const coveragePct = total > 0 ? Math.round((supported / total) * 100) : 100;

  return {
    totalImports: total,
    implemented,
    stubbed,
    missing,
    coveragePct,
    isLikelySmac: smacMarkers.length >= 2 || (dllNames.has('ddraw.dll') && dllNames.has('user32.dll')),
    smacMarkers,
    sectionCount: sections.length,
  };
}

/**
 * Map a parsed PE32 image into WASM linear memory, wire IAT slots to thunks,
 * and initialize the synthetic Win32 TEB/TIB at TEB_BASE.
 */
export function mapPE32IntoMemory(pe, memU8) {
  const bytes = pe.rawBytes;
  const dv = new DataView(memU8.buffer, memU8.byteOffset, memU8.byteLength);

  // Copy headers
  const headerCopyLen = Math.min(pe.sizeOfHeaders || 0x400, bytes.length);
  if (pe.imageBase + headerCopyLen <= memU8.length) {
    memU8.set(bytes.subarray(0, headerCopyLen), pe.imageBase);
  }

  // Copy sections
  for (const sec of pe.sections) {
    const dest = (pe.imageBase + sec.virtualAddress) >>> 0;
    const vsize = Math.max(sec.virtualSize, sec.rawSize);
    if (dest + vsize > memU8.length) continue;
    memU8.fill(0, dest, dest + vsize);
    if (sec.rawPtr < bytes.length && sec.rawSize > 0) {
      const copyLen = Math.min(sec.rawSize, bytes.length - sec.rawPtr);
      memU8.set(bytes.subarray(sec.rawPtr, sec.rawPtr + copyLen), dest);
    }
  }

  // Populate IAT slots with Win32 thunk VAs
  for (const imp of pe.imports) {
    if (imp.iatVa + 4 <= memU8.length) {
      dv.setUint32(imp.iatVa, imp.thunkVa >>> 0, true);
    }
  }

  // Initialize synthetic Win32 TEB/TIB at TEB_BASE (for FS:[0], FS:[4], FS:[8], FS:[0x18])
  dv.setUint32(TEB_BASE + 0x00, 0xFFFFFFFF, true); // SEH chain end
  dv.setUint32(TEB_BASE + 0x04, STACK_INIT_ESP >>> 0, true); // StackBase
  dv.setUint32(TEB_BASE + 0x08, STACK_BASE >>> 0, true); // StackLimit
  dv.setUint32(TEB_BASE + 0x18, TEB_BASE >>> 0, true); // Self pointer (NtCurrentTeb)
  dv.setUint32(TEB_BASE + 0x20, 0x00001001, true); // ProcessId
  dv.setUint32(TEB_BASE + 0x24, 0x00001002, true); // ThreadId
}
