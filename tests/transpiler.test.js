import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  ENTRY_RET_VA,
  FPU_OFF,
  FPU_STATE_ADDR,
  buildPrecompiledBundles,
  compileCFGToWasm,
  compressBytes,
  createLocalStorageSaveStore,
  createPlayMovieHook,
  createSmacSession,
  decodeInstruction,
  decompressBytes,
  drawBitmapText,
  execOneInstruction,
  execX87,
  initFpu,
  openBrowserSaveStore,
  parsePE32,
  parsePrecompiledBundle,
  recoverCFG,
  serializePrecompiledBundle,
  transpilePE,
  Win32Runtime,
  WM,
} from '../src/index.js';
import {
  computeClientProof,
  computeProofTable,
  createChallengeTicket,
  createSessionToken,
  formatSessionCookie,
  parseCookies,
  verifyChallengeProof,
  verifySessionToken,
} from '../src/auth_protocol.js';
import { packFiles, unpackFiles } from '../src/asset_pack.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const samplesDir = path.join(rootDir, 'samples');

function loadSample(name) {
  return new Uint8Array(fs.readFileSync(path.join(samplesDir, name)));
}

function hashBytes(u8) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

test('PE32 parsing and WebAssembly.validate() succeed for all 3 SMAC sample EXEs', () => {
  for (const file of ['smac_chiron_ddraw.exe', 'smac_gdi_dib.exe', 'smac_x86_selftest.exe']) {
    const bytes = loadSample(file);
    const pe = parsePE32(bytes);
    assert.equal(pe.machine, 0x014C);
    assert.equal(pe.sections.length, 3);
    assert.ok(pe.imports.length >= 10, `${file} should have >=10 imports`);

    const out = transpilePE(bytes);
    assert.equal(WebAssembly.validate(out.wasmBytes), true, `${file} produced invalid WASM`);
    assert.ok(out.watText.includes('(export "run_slice"'), `${file} WAT missing run_slice`);
    assert.ok(out.stats.blockCount >= 10, `${file} CFG too small`);
  }
});

test('smac_x86_selftest.exe passes all 12 IA-32 + Win32 ABI checks (mask=0xFFF)', async () => {
  const bytes = loadSample('smac_x86_selftest.exe');
  const session = await createSmacSession(bytes);

  const status = session.runFrame(300000);
  assert.equal(status, CPU_STATUS.YIELD_FRAME, 'Selftest should yield after Flip');

  const regs = session.getRegisters();
  assert.ok(regs.blocksExecuted > 20);
  assert.ok(
    session.runtime.debugLogs.some((l) => l.includes('ALL 12 TESTS PASSED')),
    `Unexpected debug logs: ${JSON.stringify(session.runtime.debugLogs)}`,
  );

  // Locate pass_count / pass_mask in .data section (we know pass_count precedes test_results & pal_entries)
  const memU8 = session.getMemoryU8();
  const dv = new DataView(memU8.buffer);
  const dataSec = session.transpiled.pe.sections.find((s) => s.name === '.data');
  const dataStart = session.transpiled.pe.imageBase + dataSec.virtualAddress;
  const dataEnd = dataStart + dataSec.virtualSize;

  let foundPass = false;
  for (let addr = dataStart; addr + 8 <= dataEnd; addr += 4) {
    if (dv.getUint32(addr, true) === 12 && dv.getUint32(addr + 4, true) === 0x0FFF) {
      foundPass = true;
      break;
    }
  }
  assert.equal(foundPass, true, 'Expected pass_count=12 and pass_mask=0x0FFF in guest .data');

  const frame = session.getLatestFrame();
  assert.ok(frame, 'Expected presented DirectDraw frame');
  assert.equal(frame.width, 320);
  assert.equal(frame.height, 200);
  const fb = memU8.subarray(frame.fbPtr, frame.fbPtr + 320 * 200);
  const greenCount = fb.filter((p) => p === 2).length;
  const redCount = fb.filter((p) => p === 3).length;
  assert.ok(greenCount > 20000, `Expected green pass tiles (>20000 px), got ${greenCount}`);
  assert.equal(redCount, 0, `Expected 0 red fail pixels, got ${redCount}`);
});

test('smac_chiron_ddraw.exe renders Chiron isometric terrain, animates palette, and handles mouse/keyboard input', async () => {
  const bytes = loadSample('smac_chiron_ddraw.exe');
  const session = await createSmacSession(bytes);

  // Run 5 frames
  for (let i = 0; i < 5; i++) {
    const st = session.runFrame(500000);
    assert.equal(st, CPU_STATUS.YIELD_FRAME, `Frame ${i} did not yield cleanly (status=${st})`);
  }

  const counts = session.runtime.apiCounts;
  assert.ok((counts.get('DDRAW.dll!DirectDrawCreate') || 0) >= 1);
  assert.ok((counts.get('COM!IDirectDraw::SetDisplayMode') || 0) >= 1);
  assert.ok((counts.get('COM!IDirectDrawSurface::Lock') || 0) >= 5);
  assert.ok((counts.get('COM!IDirectDrawSurface::Unlock') || 0) >= 5);
  assert.ok((counts.get('COM!IDirectDrawSurface::Flip') || 0) >= 5);
  assert.ok((counts.get('COM!IDirectDrawPalette::SetEntries') || 0) >= 5);

  const frame1 = session.getLatestFrame();
  assert.equal(frame1.width, 320);
  assert.equal(frame1.height, 200);
  assert.equal(frame1.bpp, 8);

  const u8 = session.getMemoryU8();
  const fbBefore = u8.slice(frame1.fbPtr, frame1.fbPtr + 320 * 200);
  const uniqueColors = new Set(fbBefore);
  assert.ok(uniqueColors.size >= 12, `Expected >=12 distinct terrain/palette colors, got ${uniqueColors.size}`);
  const hashBefore = hashBytes(fbBefore);
  const palBefore = hashBytes(session.runtime.ddPalette);

  // Advance 8 frames to verify animated ocean shimmer / Xenofungus palette
  for (let i = 0; i < 8; i++) session.runFrame(500000);
  const palAfter = hashBytes(session.runtime.ddPalette);
  assert.notEqual(palAfter, palBefore, 'Expected DirectDraw palette to animate across frames');

  // Inject left click to terraform tile near center + arrow key pan
  session.runtime.pushMouseButton(0, true, 160, 100);
  session.runtime.pushKey(0x27, true); // VK_RIGHT
  session.runFrame(500000);

  const frame2 = session.getLatestFrame();
  const fbAfter = session.getMemoryU8().slice(frame2.fbPtr, frame2.fbPtr + 320 * 200);
  assert.notEqual(hashBytes(fbAfter), hashBefore, 'Expected guest framebuffer to change after click/pan input');
});

test('smac_gdi_dib.exe executes GDI DirectDraw=0 CreateDIBSection + BitBlt pipeline', async () => {
  const bytes = loadSample('smac_gdi_dib.exe');
  const session = await createSmacSession(bytes, {
    vfsFiles: {
      'Alpha Centauri.ini': '[Alpha Centauri]\nDirectDraw=0\nWidth=320\nHeight=200\n',
    },
  });

  // Frame 1: CreateWindow + UpdateWindow (WM_PAINT) -> BitBlt -> yields at GetMessageA
  const st1 = session.runFrame(500000);
  assert.equal(st1, CPU_STATUS.YIELD_FRAME);

  const frame1 = session.getLatestFrame();
  assert.ok(frame1, 'Expected GDI BitBlt frame');
  assert.equal(frame1.width, 320);
  assert.equal(frame1.height, 200);

  const fb1 = session.getMemoryU8().slice(frame1.fbPtr, frame1.fbPtr + 320 * 200);
  const unique1 = new Set(fb1);
  assert.ok(unique1.size >= 8, `Expected rich GDI DIB frame, got ${unique1.size} colors`);

  // Frame 2: timer tick + click sonar ping -> changes framebuffer
  session.runtime.pushMouseButton(0, true, 90, 60);
  const st2 = session.runFrame(500000);
  assert.equal(st2, CPU_STATUS.YIELD_FRAME);
  const fb2 = session.getMemoryU8().slice(session.getLatestFrame().fbPtr, session.getLatestFrame().fbPtr + 320 * 200);
  assert.notEqual(hashBytes(fb2), hashBytes(fb1), 'Expected GDI orbital frame to animate & react to click');

  const counts = session.runtime.apiCounts;
  assert.ok((counts.get('GDI32.dll!CreateDIBSection') || 0) >= 1);
  assert.ok((counts.get('GDI32.dll!SetDIBColorTable') || 0) >= 1);
  assert.ok((counts.get('GDI32.dll!BitBlt') || 0) >= 2);
});

test('CLI smac-transpile emits valid .wasm, .wat, .runtime.js, and .report.json', () => {
  const outDir = '/tmp/smac_cli_test';
  fs.rmSync(outDir, { recursive: true, force: true });

  execFileSync(
    process.execPath,
    [path.join(rootDir, 'bin/smac-transpile.js'), path.join(samplesDir, 'smac_chiron_ddraw.exe'), '-o', outDir],
    { stdio: 'pipe' },
  );

  const wasmOut = new Uint8Array(fs.readFileSync(path.join(outDir, 'smac_chiron_ddraw.wasm')));
  assert.equal(WebAssembly.validate(wasmOut), true);
  assert.ok(fs.existsSync(path.join(outDir, 'smac_chiron_ddraw.wat')));
  assert.ok(fs.existsSync(path.join(outDir, 'smac_chiron_ddraw.runtime.js')));
  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'smac_chiron_ddraw.report.json'), 'utf8'));
  assert.equal(report.compatReport.coveragePct, 100);
});

test('x87 FPU executes FLD/FADD/FMUL/FISTP with MSVC chop control word (0x0F7F)', () => {
  const memory = new WebAssembly.Memory({ initial: 16, maximum: 16 });
  initFpu(memory);
  const dv = new DataView(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const codeBase = 0x2000;
  const dataBase = 0x3000;

  // Set CW = 0x0F7F (round toward zero / chop, like MSVC _ftol)
  dv.setUint32(FPU_STATE_ADDR + FPU_OFF.CW, 0x0F7F, true);
  // dataBase+0: float32(3.7), dataBase+4: float32(2.0), dataBase+8: float32(1.5)
  dv.setFloat32(dataBase + 0, 3.7, true);
  dv.setFloat32(dataBase + 4, 2.0, true);
  dv.setFloat32(dataBase + 8, 1.5, true);

  // FLD dword [dataBase+0] (D9 05 imm32)
  // FADD dword [dataBase+4] (D8 05 imm32) -> 5.7
  // FMUL dword [dataBase+8] (D8 0D imm32) -> 8.55
  // FISTP dword [dataBase+16] (DB 1D imm32) -> 8 (chopped!)
  const emitMem = (op1, modrm, addr, off) => {
    u8[off] = op1; u8[off + 1] = modrm; dv.setUint32(off + 2, addr, true);
    return off + 6;
  };
  let cur = codeBase;
  cur = emitMem(0xD9, 0x05, dataBase + 0, cur);
  cur = emitMem(0xD8, 0x05, dataBase + 4, cur);
  cur = emitMem(0xD8, 0x0D, dataBase + 8, cur);
  cur = emitMem(0xDB, 0x1D, dataBase + 16, cur);

  let va = codeBase;
  for (let i = 0; i < 4; i++) {
    const insn = decodeInstruction(u8, va);
    assert.equal(insn.op, 'X87');
    execX87(memory, insn);
    va += insn.len;
  }
  assert.equal(dv.getInt32(dataBase + 16, true), 8);
});

test('Interpreter fallback handles PUSHAD/POPAD, BSWAP, CPUID, and SCASB', () => {
  const memory = new WebAssembly.Memory({ initial: 16, maximum: 16 });
  const dv = new DataView(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const code = 0x2000;
  const strAddr = 0x3000;

  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, 0x8000, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0x12345678, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBX, 0xAABBCCDD, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, 0x202, true);

  // PUSHAD (60), BSWAP EAX (0F C8), POPAD (61), CPUID (0F A2) with EAX=0
  u8.set([0x60, 0x0F, 0xC8, 0x61, 0x0F, 0xA2], code);
  execOneInstruction(memory, code); // PUSHAD
  execOneInstruction(memory, code + 1); // BSWAP EAX -> 0x78563412
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true), 0x78563412);
  execOneInstruction(memory, code + 3); // POPAD restores EAX/EBX
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true), 0x12345678);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EBX, true), 0xAABBCCDD);

  // CPUID leaf 0 -> GenuineIntel
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0, true);
  execOneInstruction(memory, code + 4);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EBX, true), 0x756e6547);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDX, true), 0x49656e69);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true), 0x6c65746e);

  // REPNE SCASB to find NUL terminator of "SMAC\0"
  u8.set([0x53, 0x4D, 0x41, 0x43, 0x00], strAddr);
  u8.set([0xF2, 0xAE], code + 10);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDI, strAddr, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ECX, 32, true);
  execOneInstruction(memory, code + 10);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDI, true), strAddr + 5);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true), 27);
});

test('WasmJitEngine executes smac_x86_selftest.exe and smac_chiron_ddraw.exe', async () => {
  const selfSession = await createSmacSession(loadSample('smac_x86_selftest.exe'), { useJit: true });
  assert.equal(selfSession.runFrame(300000), CPU_STATUS.YIELD_FRAME);
  assert.ok(selfSession.jitEngine.stats.compiledRegions >= 1);
  assert.ok(selfSession.runtime.debugLogs.some((l) => l.includes('ALL 12 TESTS PASSED')));

  const chironSession = await createSmacSession(loadSample('smac_chiron_ddraw.exe'), { useJit: true });
  assert.equal(chironSession.runFrame(500000), CPU_STATUS.YIELD_FRAME);
  assert.ok(chironSession.runtime.frameCount >= 1);
  assert.equal(chironSession.getLatestFrame().width, 320);
  assert.equal(chironSession.getLatestFrame().height, 200);
});

const RETAIL_SMAC_DIR = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri";
const RETAIL_TERRAN_PATH = path.join(RETAIL_SMAC_DIR, 'terran.exe');

test('Retail terran.exe boots via WasmJitEngine to 1024x768 with 100% import coverage', {
  skip: !fs.existsSync(RETAIL_TERRAN_PATH),
}, async () => {
  const byRel = new Map();
  const byBase = new Map();
  const walk = (dir, prefix = '') => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name.toLowerCase() !== 'movies') walk(full, rel);
      } else {
        byRel.set(rel.toLowerCase(), full);
        if (!byBase.has(ent.name.toLowerCase())) byBase.set(ent.name.toLowerCase(), full);
      }
    }
  };
  walk(RETAIL_SMAC_DIR);

  const peBytes = new Uint8Array(fs.readFileSync(RETAIL_TERRAN_PATH));
  const session = await createSmacSession(peBytes, {
    useJit: true,
    fsProvider: {
      readFile(winPath) {
        const cleaned = (winPath || '').replace(/\\/g, '/').replace(/^[A-Za-z]:\/*/, '').replace(/^smac\//i, '').replace(/^\.\//, '').toLowerCase();
        const full = byRel.get(cleaned) || byBase.get(path.posix.basename(cleaned));
        return full ? new Uint8Array(fs.readFileSync(full)) : null;
      },
      listFiles() {
        return [...byRel.entries()].map(([rel, full]) => ({ path: rel, name: path.basename(full), size: fs.statSync(full).size }));
      },
    },
    vfsFiles: {
      'Alpha Centauri.ini': '[Alpha Centauri]\nDirectDraw=1\nds3d=0\neax=0\nVideo Mode=1024\nDisableOpeningMovie=1\n',
    },
  });

  const rep = session.transpiled.compatReport;
  assert.equal(rep.missing, 0, `Expected 0 missing imports, got ${rep.missing}`);
  assert.equal(rep.coveragePct, 100);

  const st = session.runFrame(5000000);
  assert.ok(st === CPU_STATUS.YIELD_FRAME || st === CPU_STATUS.RUNNING, `Unexpected fault status=${st}`);
  assert.equal(session.jitEngine.stats.compileErrors, 0);
  assert.ok(session.runtime.frameCount >= 1, 'Expected at least 1 presented frame');
  const frame = session.getLatestFrame();
  assert.equal(frame.width, 1024);
  assert.equal(frame.height, 768);

  // Confirm MSVC _stricmp works accurately while parsing alpha.txt (tech #0 at 0x9b7bb0 == "Biogen")
  const mem = session.getMemoryU8();
  let tech0 = '';
  for (let i = 0; i < 16; i++) {
    const ch = mem[0x9b7bb0 + i];
    if (!ch) break;
    tech0 += String.fromCharCode(ch);
  }
  if (tech0.length > 0) {
    assert.equal(tech0, 'Biogen', `Expected alpha.txt tech #0 to be 'Biogen', got '${tech0}'`);
  }
});

test('8-bit and 16-bit ADC/SBB carry propagation matches x86 semantics (incl. MSVC _stricmp idiom) in WASM & interpreter', async () => {
  // Raw x86 sequence: cmp al, ah (38 E0); sbb al, al (18 C0); sbb al, 0xFF (1C FF); ret (C3)
  // On real x86: al < ah -> CF=1, 0xFF - 0xFF - 1 = 0xFF (-1); al >= ah -> CF=0, 0x00 - 0xFF - 0 = 0x01 (+1)
  // (MSVC _stricmp skips the second sbb when ZF=1 via jne.)
  const cases = [
    [0x41, 0x42, 0xFF], // 'a' < 'b' -> -1 (0xFF)
    [0x41, 0x41, 0x01], // 'a' == 'a' -> CF=0, 0x00 - 0xFF = 0x01
    [0x42, 0x41, 0x01], // 'b' > 'a' -> +1
    [0x00, 0xFF, 0xFF], // 0 < 255 -> -1
    [0xFF, 0x00, 0x01], // 255 > 0 -> +1
  ];

  const code = 0x401000;
  // Build minimal fake PE descriptor for recoverCFG/compileCFGToWasm
  const fakePe = {
    entryPointVa: code,
    imageBase: 0x400000,
    sizeOfImage: 0x2000,
    sections: [{ name: '.text', va: code, virtualAddress: 0x1000, virtualSize: 0x100, rawSize: 0x100, isExecutable: true, isWritable: false }],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };

  for (const [a, b, expectedAl] of cases) {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    u8.set([0x38, 0xE0, 0x18, 0xC0, 0x1C, 0xFF, 0xC3], code);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, (a | (b << 8)) >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, 0x003F0000, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, code, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

    // 1. Test interpreter
    execOneInstruction(memory, code);     // cmp al, ah
    execOneInstruction(memory, code + 2); // sbb al, al
    execOneInstruction(memory, code + 4); // sbb al, 0xFF
    assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFF, expectedAl, `interp _stricmp(${a},${b})`);

    // 2. Test compiled WASM
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, (a | (b << 8)) >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, 0x202, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, code, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    const cfg = recoverCFG(fakePe, u8, { entryRoots: [code], maxBlocks: 8, skipCallbackScan: true });
    assert.ok(cfg.blocks.length >= 1, 'Expected recoverCFG to decode _stricmp test block');
    const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x1000 });
    const mod = await WebAssembly.compile(compiled.wasmBytes);
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        memory,
        win32_thunk: () => 0,
        x87_exec: () => 0,
        interp_one: (va) => execOneInstruction(memory, va >>> 0),
      },
    });
    inst.exports.run_slice(16);
    assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFF, expectedAl, `wasm _stricmp(${a},${b})`);
  }

  // Test 8-bit ADC and 16-bit ADC/SBB carry-out in interpreter
  const mem2 = new WebAssembly.Memory({ initial: 16, maximum: 16 });
  const u8b = new Uint8Array(mem2.buffer);
  const dvb = new DataView(mem2.buffer);
  const c2 = 0x2000;
  // 8-bit: STC (F9); ADC AL, 0x00 (14 00) with AL=0xFF -> AL=0x00, CF=1
  u8b.set([0xF9, 0x14, 0x00], c2);
  dvb.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0xFF, true);
  execOneInstruction(mem2, c2);
  execOneInstruction(mem2, c2 + 1);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFF, 0x00);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true) & 1, 1);

  // 16-bit: STC (F9); ADC AX, 0x0000 (66 15 00 00) with AX=0xFFFF -> AX=0x0000, CF=1
  u8b.set([0xF9, 0x66, 0x15, 0x00, 0x00], c2 + 16);
  dvb.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0xFFFF, true);
  execOneInstruction(mem2, c2 + 16);
  execOneInstruction(mem2, c2 + 17);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFFFF, 0x0000);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true) & 1, 1);

  // 16-bit SBB: STC (F9); SBB AX, 0x0000 (66 1D 00 00) with AX=0x0000 -> AX=0xFFFF, CF=1
  u8b.set([0xF9, 0x66, 0x1D, 0x00, 0x00], c2 + 32);
  dvb.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0x0000, true);
  execOneInstruction(mem2, c2 + 32);
  execOneInstruction(mem2, c2 + 33);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFFFF, 0xFFFF);
  assert.equal(dvb.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true) & 1, 1);
});

test('drawBitmapText honors direct Win9x DIB palette indices (0x10FF00XX) and PALETTEINDEX (0x010000XX)', () => {
  const base = 16;
  const u8 = new Uint8Array(base + 64 * 16);
  const pal = new Uint8Array(256 * 4);
  // Fill palette with identical RGB so nearest-match would always pick index 0
  pal[0] = 0; pal[1] = 0; pal[2] = 0; pal[3] = 255;
  pal[0x65 * 4 + 0] = 0; pal[0x65 * 4 + 1] = 0; pal[0x65 * 4 + 2] = 0; pal[0x65 * 4 + 3] = 255;
  pal[0xDE * 4 + 0] = 0; pal[0xDE * 4 + 1] = 0; pal[0xDE * 4 + 2] = 0; pal[0xDE * 4 + 3] = 255;

  drawBitmapText({ u8, bufPtr: base, width: 64, height: 16, bpp: 8, pitch: 64, x: 0, y: 0, text: 'A', colorRef: 0x10FF0065, paletteRGBA: pal });
  assert.ok(u8.subarray(base).includes(0x65), 'Expected direct DIB palette index 0x65 to be written');

  u8.fill(0);
  drawBitmapText({ u8, bufPtr: base, width: 64, height: 16, bpp: 8, pitch: 64, x: 0, y: 0, text: 'A', colorRef: 0x010000DE, paletteRGBA: pal });
  assert.ok(u8.subarray(base).includes(0xDE), 'Expected PALETTEINDEX 0xDE to be written');
});

test('Win32Runtime DispatchMessageA tail-calls TIMERPROC on WM_TIMER and SetTimer/KillTimer respect intervals & purge queue', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'SetTimer', canonicalName: 'SetTimer', thunkVa: 0x00010000 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'KillTimer', canonicalName: 'KillTimer', thunkVa: 0x00010004 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'DispatchMessageA', canonicalName: 'DispatchMessageA', thunkVa: 0x00010008 },
    ],
  };
  const rt = new Win32Runtime({ memory, pe: fakePe });
  const dv = rt.dv;
  const esp = 0x003F0000;
  const retAddr = 0x00401234;
  const lpMsg = 0x003E0000;
  const timerProc = 0x006302F0;
  const hwnd = 0x1014;

  // SetTimer(hwnd, 0x91F338, 250, timerProc)
  dv.setUint32(esp + 0, retAddr, true);
  dv.setUint32(esp + 4, hwnd, true);
  dv.setUint32(esp + 8, 0x91F338, true);
  dv.setUint32(esp + 12, 250, true);
  dv.setUint32(esp + 16, timerProc, true);
  rt.setReg(CPU_OFF.ESP, esp);
  rt.dispatchThunk(0x00010000);
  assert.equal(rt.getReg(CPU_OFF.EAX), 0x91F338);
  assert.equal(rt.timers.length, 1);

  // Too early: tickTimers() should NOT enqueue WM_TIMER
  rt.tickTimers();
  assert.equal(rt.msgQueue.length, 0);

  // Simulate 300ms elapsed: tickTimers() enqueues exactly one WM_TIMER
  rt.timers[0].lastFired = Date.now() - 300;
  rt.tickTimers();
  assert.equal(rt.msgQueue.length, 1);
  assert.equal(rt.msgQueue[0].message, WM.TIMER);
  assert.equal(rt.msgQueue[0].wParam, 0x91F338);
  assert.equal(rt.msgQueue[0].lParam, timerProc);

  // DispatchMessageA tail-calls timerProc(hwnd, WM_TIMER, 0x91F338, dwTime)
  dv.setUint32(lpMsg + 0x00, hwnd, true);
  dv.setUint32(lpMsg + 0x04, WM.TIMER, true);
  dv.setUint32(lpMsg + 0x08, 0x91F338, true);
  dv.setUint32(lpMsg + 0x0C, timerProc, true);
  dv.setUint32(esp + 0, retAddr, true);
  dv.setUint32(esp + 4, lpMsg, true);
  rt.setReg(CPU_OFF.ESP, esp);
  const st = rt.dispatchThunk(0x00010008);
  assert.equal(st, CPU_STATUS.RUNNING);
  assert.equal(rt.getReg(CPU_OFF.EIP), timerProc);
  assert.equal(rt.inCallbackDepth, 0, 'DispatchMessageA must tail-call without bumping inCallbackDepth');
  const newEsp = rt.getReg(CPU_OFF.ESP);
  assert.equal(dv.getUint32(newEsp + 0, true), retAddr);
  assert.equal(dv.getUint32(newEsp + 4, true), hwnd);
  assert.equal(dv.getUint32(newEsp + 8, true), WM.TIMER);
  assert.equal(dv.getUint32(newEsp + 12, true), 0x91F338);

  // KillTimer purges queued WM_TIMER
  dv.setUint32(esp + 0, retAddr, true);
  dv.setUint32(esp + 4, hwnd, true);
  dv.setUint32(esp + 8, 0x91F338, true);
  rt.setReg(CPU_OFF.ESP, esp);
  rt.dispatchThunk(0x00010004);
  assert.equal(rt.timers.length, 0);
  assert.equal(rt.msgQueue.length, 0);
});

test('Win32Runtime ShowCursor tracks display counter so while(ShowCursor(FALSE) >= 0) terminates', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'ShowCursor', canonicalName: 'ShowCursor', thunkVa: 0x00010000 },
    ],
  };
  const rt = new Win32Runtime({ memory, pe: fakePe });
  const dv = rt.dv;
  const esp = 0x003F0000;
  const retAddr = 0x00401234;
  const callShowCursor = (bShow) => {
    dv.setUint32(esp + 0, retAddr, true);
    dv.setUint32(esp + 4, bShow ? 1 : 0, true);
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(0x00010000);
    return rt.getReg(CPU_OFF.EAX) | 0;
  };
  assert.equal(callShowCursor(false), -1);
  assert.equal(callShowCursor(false), -2);
  assert.equal(callShowCursor(true), -1);
  assert.equal(callShowCursor(true), 0);
  assert.equal(callShowCursor(true), 1);
  // Classic SMAC hide loop: while (ShowCursor(FALSE) >= 0) {}
  let iters = 0;
  while (callShowCursor(false) >= 0 && ++iters < 10) {}
  assert.equal(iters, 1); // loop body runs once when first call returns 0; second call returns -1 and exits
  assert.equal(rt.cursorShowCount, -1);
});

test('SWPK precompiled WASM region bundle executes smac_chiron_ddraw.exe with zero JIT recompilation', async () => {
  const peBytes = loadSample('smac_chiron_ddraw.exe');
  const { shards, stats } = await buildPrecompiledBundles(peBytes, {
    maxRegionBlocks: 192,
    skipCallbackScan: false,
    sweepPrologues: true,
    validate: true,
  });
  assert.ok(shards.length >= 1, 'Expected at least 1 SWPK shard');
  assert.ok(stats.regionCount >= 1, 'Expected compiled regions');
  const parsed = parsePrecompiledBundle(shards[0]);
  assert.equal(parsed.regions.length, stats.regionCount);
  const reserialized = serializePrecompiledBundle(parsed.regions, {
    dirCursorEnd: parsed.dirCursorEnd,
    peSha256: parsed.peSha256,
  });
  assert.equal(reserialized.length, shards[0].length);

  const session = await createSmacSession(peBytes, {
    useJit: true,
    precompiledBundles: shards,
  });
  const st = session.runFrame(500000);
  assert.ok(st === CPU_STATUS.YIELD_FRAME || st === CPU_STATUS.RUNNING || st === CPU_STATUS.HALTED);
  assert.ok(session.jitEngine.stats.precompiledHits > 0, 'Expected precompiled region hits');
  assert.equal(session.jitEngine.stats.compiledRegions, 0, 'Expected zero runtime JIT compilations');
  assert.ok(session.runtime.frameCount >= 1, 'Expected presented frame from precompiled bundle');
});

test('localStorage save store and Win32Runtime VFS round-trip saves/*.sav with truncation and DeleteFileA', () => {
  const backing = new Map();
  const mockStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };
  const store = createLocalStorageSaveStore(mockStorage);
  assert.equal(store.shouldPersistPath('saves/test.sav'), true);
  assert.equal(store.shouldPersistPath('fade.tmp'), false);
  assert.equal(store.shouldPersistPath('Alpha Centauri.ini'), true);

  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CreateFileA', canonicalName: 'CreateFileA', thunkVa: 0x00010000 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'WriteFile', canonicalName: 'WriteFile', thunkVa: 0x00010004 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CloseHandle', canonicalName: 'CloseHandle', thunkVa: 0x00010008 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'FindFirstFileA', canonicalName: 'FindFirstFileA', thunkVa: 0x0001000C },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'ReadFile', canonicalName: 'ReadFile', thunkVa: 0x00010010 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'DeleteFileA', canonicalName: 'DeleteFileA', thunkVa: 0x00010014 },
    ],
  };

  const mem1 = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt1 = new Win32Runtime({
    memory: mem1,
    pe: fakePe,
    onVfsWrite: (rel, bytes) => store.saveFile(rel, bytes),
    onVfsDelete: (rel) => store.deleteFile(rel),
  });
  const callStd = (rt, thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  const pathPtr = rt1.allocCString('saves\\gaia.sav');
  const dataPtr = rt1.alloc(16, 4);
  const outPtr = rt1.alloc(4, 4);
  const payload = new Uint8Array([0x53, 0x4D, 0x41, 0x43, 0xDE, 0xAD, 0xBE, 0xEF]);
  rt1.u8.set(payload, dataPtr);

  const h1 = callStd(rt1, 0x00010000, [pathPtr, 0x40000000, 0, 0, 2, 0x80, 0]);
  assert.ok(h1 && h1 !== 0xFFFFFFFF);
  assert.equal(callStd(rt1, 0x00010004, [h1, dataPtr, payload.length, outPtr, 0]), 1);
  assert.equal(callStd(rt1, 0x00010008, [h1]), 1);

  // Overwrite with shorter payload via CREATE_ALWAYS (2) to confirm truncation
  const shortPayload = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
  rt1.u8.set(shortPayload, dataPtr);
  const h2 = callStd(rt1, 0x00010000, [pathPtr, 0x40000000, 0, 0, 2, 0x80, 0]);
  callStd(rt1, 0x00010004, [h2, dataPtr, shortPayload.length, outPtr, 0]);
  callStd(rt1, 0x00010008, [h2]);
  assert.equal(store.listSaves().length, 1);

  // Reload into a brand-new runtime
  const loaded = store.loadAll();
  const mem2 = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt2 = new Win32Runtime({
    memory: mem2,
    pe: fakePe,
    onVfsWrite: (rel, bytes) => store.saveFile(rel, bytes),
    onVfsDelete: (rel) => store.deleteFile(rel),
  });
  for (const [k, v] of Object.entries(loaded)) rt2.setVfsFile(k, v);

  const patPtr = rt2.allocCString('saves\\*.sav');
  const findBuf = rt2.alloc(320, 4);
  const hFind = callStd(rt2, 0x0001000C, [patPtr, findBuf]);
  assert.ok(hFind && hFind !== 0xFFFFFFFF, 'FindFirstFileA should find saves/gaia.sav');
  assert.equal(rt2.readCString(findBuf + 44, 64), 'gaia.sav');
  assert.equal(rt2.dv.getUint32(findBuf + 32, true), 4);

  const p2 = rt2.allocCString('saves\\gaia.sav');
  const hRead = callStd(rt2, 0x00010000, [p2, 0x80000000, 0, 0, 3, 0x80, 0]);
  const rBuf = rt2.alloc(16, 4);
  const rOut = rt2.alloc(4, 4);
  callStd(rt2, 0x00010010, [hRead, rBuf, 16, rOut, 0]);
  assert.deepEqual([...rt2.u8.subarray(rBuf, rBuf + 4)], [1, 2, 3, 4]);
  callStd(rt2, 0x00010008, [hRead]);

  // DeleteFileA removes from VFS and localStorage
  assert.equal(callStd(rt2, 0x00010014, [p2]), 1);
  assert.equal(store.listSaves().length, 0);
});

test('createPlayMovieHook intercepts cdecl movie call, yields frame, and returns cleanly', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({ memory, pe: { imageBase: 0x400000, sizeOfImage: 0x10000, imports: [] } });
  const played = [];
  const hook = createPlayMovieHook((name, raw) => played.push({ name, raw }));

  const strPtr = rt.allocCString('movies\\Opening.wve');
  const esp = 0x003F0000;
  const retVa = 0x0053F827;
  rt.dv.setUint32(esp + 0, retVa, true);
  rt.dv.setUint32(esp + 4, strPtr, true);
  rt.setReg(CPU_OFF.ESP, esp);
  rt.setReg(CPU_OFF.EIP, 0x00407080);

  const st = hook(rt);
  assert.equal(st, CPU_STATUS.YIELD_FRAME);
  assert.equal(rt.getReg(CPU_OFF.EIP), retVa);
  assert.equal(rt.getReg(CPU_OFF.ESP), esp + 4);
  assert.equal(rt.getReg(CPU_OFF.EAX), 1);
  assert.deepEqual(played, [{ name: 'opening', raw: 'movies\\Opening.wve' }]);
});

test('Kerberos-style ownership proof and SMPK pack enforce strict verification', async () => {
  const fakeExe = loadSample('smac_chiron_ddraw.exe');
  // Pad to >= 4096 bytes for chunk slicing
  const exeBytes = new Uint8Array(Math.max(8192, fakeExe.length));
  exeBytes.set(fakeExe);
  const secret = 'test-secret-key-0123456789abcdef';
  const wrongSecret = 'different-secret-0123456789abcdef';
  const now = 1_700_000_000;

  const table = await computeProofTable(exeBytes);
  const challenge = await createChallengeTicket(table, secret, now);
  const proof = await computeClientProof(exeBytes, challenge);

  // Valid proof succeeds
  const okRes = await verifyChallengeProof(proof, table, secret, now + 10);
  assert.equal(okRes.ok, true);

  // Flipped single byte fails
  const flipped = exeBytes.slice();
  flipped[challenge.chunks[0].offset + 7] ^= 0x01;
  const badProof = await computeClientProof(flipped, challenge);
  assert.equal((await verifyChallengeProof(badProof, table, secret, now + 10)).ok, false);

  // Wrong authenticator fails
  assert.equal((await verifyChallengeProof({ ...proof, authenticator: 'AAAA' }, table, secret, now + 10)).ok, false);
  // Expired ticket fails
  assert.equal((await verifyChallengeProof(proof, table, secret, now + 999)).ok, false);
  // Wrong secret fails
  assert.equal((await verifyChallengeProof(proof, table, wrongSecret, now + 10)).ok, false);

  // Session cookie token round-trip & tamper rejection
  const token = await createSessionToken(table, secret, now);
  assert.equal((await verifySessionToken(token, secret, now + 60)).valid, true);
  assert.equal((await verifySessionToken(token, wrongSecret, now + 60)).valid, false);
  assert.equal((await verifySessionToken(token.slice(0, -2) + 'xx', secret, now + 60)).valid, false);
  const cookieHeader = formatSessionCookie(token, { secure: true });
  assert.match(cookieHeader, /^__Host-smac_session=/);
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /Secure/);
  assert.equal(parseCookies(cookieHeader.split(';')[0])['__Host-smac_session'], token);

  // SMPK pack round-trip
  const entries = [
    { path: 'alpha.txt', bytes: new TextEncoder().encode('Biogen') },
    { path: 'fonts/test.bin', bytes: new Uint8Array([0, 1, 2, 254, 255]) },
  ];
  const packed = packFiles(entries);
  const unpacked = unpackFiles(packed);
  assert.equal(unpacked.length, 2);
  assert.equal(unpacked[0].path, 'alpha.txt');
  assert.equal(new TextDecoder().decode(unpacked[0].bytes), 'Biogen');
  assert.deepEqual([...unpacked[1].bytes], [0, 1, 2, 254, 255]);
});

test('Native WASM REPNE SCASB and SHRD match x86 interpreter semantics bit-for-bit', async () => {
  const code = 0x401000;
  const fakePe = {
    entryPointVa: code,
    imageBase: 0x400000,
    sizeOfImage: 0x2000,
    sections: [{ name: '.text', va: code, virtualAddress: 0x1000, virtualSize: 0x100, rawSize: 0x100, isExecutable: true, isWritable: false }],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };

  const runPair = async (bytes, init) => {
    const runOne = async (mode) => {
      const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
      const u8 = new Uint8Array(memory.buffer);
      const dv = new DataView(memory.buffer);
      u8.set(bytes, code);
      if (init.mem) {
        for (const [addr, data] of init.mem) u8.set(data, addr);
      }
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, init.eax ?? 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ECX, init.ecx ?? 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDX, init.edx ?? 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDI, init.edi ?? 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, init.eflags ?? 0x202, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, 0x003F0000, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, code, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

      if (mode === 'interp') {
        execOneInstruction(memory, code);
      } else {
        const cfg = recoverCFG(fakePe, u8, { entryRoots: [code], maxBlocks: 8, skipCallbackScan: true });
        const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x1000, emitWat: false });
        assert.equal(compiled.watText, '');
        assert.ok(WebAssembly.validate(compiled.wasmBytes));
        const mod = await WebAssembly.compile(compiled.wasmBytes);
        const inst = await WebAssembly.instantiate(mod, {
          env: {
            memory,
            win32_thunk: () => 0,
            x87_exec: () => 0,
            interp_one: () => { throw new Error('Expected native WASM, not interp_one fallback'); },
          },
        });
        inst.exports.run_slice(8);
      }
      return {
        eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true),
        ecx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true),
        edx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDX, true),
        edi: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDI, true),
        eflags: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true) & 0xCD5,
      };
    };
    const a = await runOne('interp');
    const b = await runOne('wasm');
    assert.deepEqual(b, a);
  };

  // REPNE SCASB (F2 AE) + RET (C3): matching null terminator (strlen), non-match, ECX=0, DF=1
  const strBuf = new TextEncoder().encode('Biogen\0');
  await runPair([0xF2, 0xAE, 0xC3], { eax: 0, ecx: 32, edi: 0x401800, mem: [[0x401800, strBuf]] });
  await runPair([0xF2, 0xAE, 0xC3], { eax: 0x5A, ecx: 4, edi: 0x401800, mem: [[0x401800, strBuf]] });
  await runPair([0xF2, 0xAE, 0xC3], { eax: 0, ecx: 0, edi: 0x401800, mem: [[0x401800, strBuf]] });
  await runPair([0xF2, 0xAE, 0xC3], { eax: 0x42, ecx: 8, edi: 0x401806, eflags: 0x602, mem: [[0x401800, strBuf]] }); // DF=1

  // SHRD EAX, EDX, CL (0F AD D0) + RET (C3)
  await runPair([0x0F, 0xAD, 0xD0, 0xC3], { eax: 0x12345678, edx: 0xABCDEF01, ecx: 0 });
  await runPair([0x0F, 0xAD, 0xD0, 0xC3], { eax: 0x12345678, edx: 0xABCDEF01, ecx: 8 });
  await runPair([0x0F, 0xAD, 0xD0, 0xC3], { eax: 0x80000001, edx: 0x0000FFFF, ecx: 15 });
  // SHRD EAX, EDX, imm8 (0F AC D0 04) + RET (C3)
  await runPair([0x0F, 0xAC, 0xD0, 0x04, 0xC3], { eax: 0xDEADBEEF, edx: 0x12345678, ecx: 0 });
  // 16-bit SHRD AX, DX, imm8 (66 0F AC D0 04) + RET (C3)
  await runPair([0x66, 0x0F, 0xAC, 0xD0, 0x04, 0xC3], { eax: 0x1111BEEF, edx: 0x22225678, ecx: 0 });
});

test('WASM globals, dead-flag elimination, fused CMP/TEST+Jcc, 3-way branches, and inline SETcc/CMOVcc', async () => {
  const code = 0x401000;
  const runAsm = async (bytes, init = {}, maxBlocks = 64) => {
    const fakePe = {
      entryPointVa: code,
      imageBase: 0x400000,
      sizeOfImage: 0x2000,
      sections: [{ name: '.text', va: code, virtualAddress: 0x1000, virtualSize: 0x400, rawSize: 0x400, isExecutable: true, isWritable: false }],
      imports: [],
      importsByIatVa: new Map(),
      importsByThunkVa: new Map(),
    };
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    u8.set(bytes, code);
    if (init.mem) {
      for (const [addr, data] of init.mem) u8.set(data, addr);
    }
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, init.eax ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ECX, init.ecx ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDX, init.edx ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBX, init.ebx ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESI, init.esi ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDI, init.edi ?? 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, init.eflags ?? 0x202, true);
    const esp = init.esp ?? 0x003F0000;
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, esp, true);
    dv.setUint32(esp, ENTRY_RET_VA, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, code, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

    const cfg = recoverCFG(fakePe, u8, { entryRoots: [code], maxBlocks: 64, skipCallbackScan: true });
    const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x1000, emitWat: false });
    assert.ok(WebAssembly.validate(compiled.wasmBytes));
    const mod = await WebAssembly.compile(compiled.wasmBytes);
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        memory,
        win32_thunk: () => 0,
        x87_exec: () => 0,
        interp_one: () => { throw new Error('Unexpected interp_one fallback'); },
      },
    });
    const status = inst.exports.run_slice(maxBlocks);
    return {
      status,
      u8,
      eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true),
      ecx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true),
      edx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDX, true),
      ebx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EBX, true),
      esi: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ESI, true),
      edi: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EDI, true),
      eflags: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true),
      blocks: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.BLOCKS_EXECUTED, true),
      insts: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.INSTS_EXECUTED, true),
    };
  };

  // 1) 3-way branch: CMP EAX, EBX; JL less (+6); JE equal (+6); MOV EAX, 3; RET; less: MOV EAX, 1; RET; equal: MOV EAX, 2; RET
  const threeWay = [
    0x39, 0xD8,             // cmp eax, ebx
    0x7C, 0x08,             // jl +8 -> less
    0x74, 0x0C,             // je +12 -> equal
    0xB8, 0x03, 0x00, 0x00, 0x00, // mov eax, 3
    0xC3,                   // ret
    // less:
    0xB8, 0x01, 0x00, 0x00, 0x00, // mov eax, 1
    0xC3,                   // ret
    // equal:
    0xB8, 0x02, 0x00, 0x00, 0x00, // mov eax, 2
    0xC3,                   // ret
  ];
  assert.equal((await runAsm(threeWay, { eax: -5, ebx: 2 })).eax, 1);
  assert.equal((await runAsm(threeWay, { eax: 7, ebx: 7 })).eax, 2);
  assert.equal((await runAsm(threeWay, { eax: 9, ebx: 2 })).eax, 3);

  // 2) Fused signed 8-bit CMP AL, BL; JL taken (+6); MOV EAX, 0; RET; MOV EAX, 1; RET
  const cmp8Signed = [
    0x38, 0xD8, // cmp al, bl
    0x7C, 0x06, // jl +6
    0xB8, 0x00, 0x00, 0x00, 0x00,
    0xC3,
    0xB8, 0x01, 0x00, 0x00, 0x00,
    0xC3,
  ];
  assert.equal((await runAsm(cmp8Signed, { eax: 0xFF, ebx: 0x01 })).eax, 1); // -1 < 1
  assert.equal((await runAsm(cmp8Signed, { eax: 0x7F, ebx: 0x80 })).eax, 0); // 127 < -128 is false

  // 3) Fused TEST AL, AL; JLE taken (+6); MOV EAX, 0; RET; MOV EAX, 1; RET
  const test8Jle = [
    0x84, 0xC0, // test al, al
    0x7E, 0x06, // jle +6
    0xB8, 0x00, 0x00, 0x00, 0x00,
    0xC3,
    0xB8, 0x01, 0x00, 0x00, 0x00,
    0xC3,
  ];
  assert.equal((await runAsm(test8Jle, { eax: 0x00 })).eax, 1);
  assert.equal((await runAsm(test8Jle, { eax: 0x80 })).eax, 1); // -128 <= 0
  assert.equal((await runAsm(test8Jle, { eax: 0x05 })).eax, 0);

  // 4) Inline SETcc for all 16 CCs (verify against classic EFLAGS combos)
  for (let cc = 0; cc < 16; cc++) {
    const prog = [0x0F, 0x90 | cc, 0xC0, 0xC3]; // set<cc> al; ret
    for (const eflags of [0x202, 0x203, 0x242, 0x282, 0x286, 0xA02, 0xA42, 0xA82]) {
      const r = await runAsm(prog, { eax: 0, eflags });
      const cf = eflags & 1;
      const pf = (eflags >> 2) & 1;
      const zf = (eflags >> 6) & 1;
      const sf = (eflags >> 7) & 1;
      const of = (eflags >> 11) & 1;
      const expected = [
        of, of ^ 1, cf, cf ^ 1, zf, zf ^ 1, cf | zf, (cf | zf) ^ 1,
        sf, sf ^ 1, pf, pf ^ 1, sf ^ of, (sf ^ of) ^ 1, zf | (sf ^ of), (zf | (sf ^ of)) ^ 1,
      ][cc];
      assert.equal(r.eax & 0xFF, expected, `SETcc ${cc} with eflags=0x${eflags.toString(16)}`);
    }
  }

  // 5) Bulk-memory REP STOSB, REP STOSD (uniform + non-uniform), REP MOVSB (normal, forward overlap, DF=1)
  const rStosB = await runAsm([0xF3, 0xAA, 0xC3], { eax: 0xAB, ecx: 10, edi: 0x401500 });
  assert.equal(rStosB.ecx, 0);
  assert.equal(rStosB.edi, 0x40150A);
  assert.deepEqual([...rStosB.u8.subarray(0x401500, 0x40150A)], Array(10).fill(0xAB));

  const rStosDUni = await runAsm([0xF3, 0xAB, 0xC3], { eax: 0x5A5A5A5A, ecx: 4, edi: 0x401500 });
  assert.equal(rStosDUni.edi, 0x401510);
  assert.deepEqual([...rStosDUni.u8.subarray(0x401500, 0x401510)], Array(16).fill(0x5A));

  const rStosDPat = await runAsm([0xF3, 0xAB, 0xC3], { eax: 0x11223344, ecx: 3, edi: 0x401500 });
  assert.equal(rStosDPat.edi, 0x40150C);
  assert.deepEqual([...rStosDPat.u8.subarray(0x401500, 0x40150C)], [0x44,0x33,0x22,0x11, 0x44,0x33,0x22,0x11, 0x44,0x33,0x22,0x11]);

  const srcBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const rMovs = await runAsm([0xF3, 0xA4, 0xC3], { esi: 0x401500, edi: 0x401600, ecx: 8, mem: [[0x401500, srcBytes]] });
  assert.equal(rMovs.ecx, 0);
  assert.deepEqual([...rMovs.u8.subarray(0x401600, 0x401608)], [...srcBytes]);

  // Forward overlap: esi=0x401500, edi=0x401502, ecx=6 -> must repeat 2-byte pattern [0xAA, 0xBB]!
  const rOverlap = await runAsm([0xF3, 0xA4, 0xC3], { esi: 0x401500, edi: 0x401502, ecx: 6, mem: [[0x401500, new Uint8Array([0xAA, 0xBB])]] });
  assert.deepEqual([...rOverlap.u8.subarray(0x401500, 0x401508)], [0xAA, 0xBB, 0xAA, 0xBB, 0xAA, 0xBB, 0xAA, 0xBB]);

  // DF=1 backward REP MOVSB
  const rBack = await runAsm([0xF3, 0xA4, 0xC3], { esi: 0x401503, edi: 0x401603, ecx: 4, eflags: 0x602, mem: [[0x401500, new Uint8Array([10, 20, 30, 40])]] });
  assert.deepEqual([...rBack.u8.subarray(0x401600, 0x401604)], [10, 20, 30, 40]);

  // 6) Direct intra-module CALL + RET updates G_BLOCKS/G_INSTS accurately
  const callRet = [
    0xE8, 0x01, 0x00, 0x00, 0x00, // call +1 -> callee
    0xC3,                         // ret (exit)
    // callee:
    0xB8, 0x2A, 0x00, 0x00, 0x00, // mov eax, 42
    0xC3,                         // ret
  ];
  const rCall = await runAsm(callRet);
  assert.equal(rCall.status, CPU_STATUS.HALTED);
  assert.equal(rCall.eax, 42);
  assert.equal(rCall.blocks, 3);
  assert.equal(rCall.insts, 4);
});

test('Win32Runtime coalesces WM_MOUSEMOVE, caches FindFirstFileA, and recycles freed large blocks', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  let listFilesCalls = 0;
  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: 0x401000,
    sizeOfImage: 0x1000,
    sections: [],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };
  const rt = new Win32Runtime({
    memory,
    pe: fakePe,
    traceEnabled: false,
    fsProvider: {
      readFile: () => null,
      listFiles: () => {
        listFilesCalls++;
        return [
          { path: 'alpha.txt', name: 'alpha.txt', size: 123 },
          { path: 'sub/beta.pcx', name: 'beta.pcx', size: 456 },
        ];
      },
    },
  });

  // WM_MOUSEMOVE coalescing preserves clicks and flag changes
  rt.pushMouseMove(10, 20, 0);
  rt.pushMouseMove(30, 40, 0);
  assert.equal(rt.msgQueue.length, 1);
  assert.equal(rt.msgQueue[0].x, 30);
  assert.equal(rt.msgQueue[0].y, 40);
  rt.pushMouseMove(50, 60, 1); // different buttons -> do not coalesce
  assert.equal(rt.msgQueue.length, 2);
  rt.pushMouseButton(0, true, 50, 60);
  rt.pushMouseMove(70, 80, 1); // separated by button down -> do not coalesce
  assert.equal(rt.msgQueue.length, 4);

  // Large block recycling
  const p1 = rt.alloc(8192, 16);
  rt.ddAllocations.set(p1, 8192);
  rt._freeBlock(p1, 8192);
  const p2 = rt.alloc(8192, 16);
  assert.equal(p2, p1);

  // FindFirstFileA caches fsProvider.listFiles() across calls
  const handlers = rt._buildWin32Handlers();
  const findFirst = handlers.get('kernel32.dll!findfirstfilea');
  const patPtr = rt.allocCString('*.pcx');
  const outPtr = rt.alloc(320, 4);
  const esp = 0x3F0000;
  rt.dv.setUint32(esp + 0, 0x401000, true);
  rt.dv.setUint32(esp + 4, patPtr, true);
  rt.dv.setUint32(esp + 8, outPtr, true);
  rt.setReg(CPU_OFF.ESP, esp);
  findFirst(rt);
  assert.notEqual(rt.getReg(CPU_OFF.EAX), 0xFFFFFFFF);
  assert.equal(rt.readCString(outPtr + 44, 64), 'beta.pcx');
  // Second literal call reuses cached listFiles()
  const patPtr2 = rt.allocCString('alpha.txt');
  rt.dv.setUint32(esp + 4, patPtr2, true);
  rt.setReg(CPU_OFF.ESP, esp);
  findFirst(rt);
  assert.notEqual(rt.getReg(CPU_OFF.EAX), 0xFFFFFFFF);
  assert.equal(rt.readCString(outPtr + 44, 64), 'alpha.txt');
  assert.equal(listFilesCalls, 1);
});

test('in-WASM fast thunks bypass JS dispatchThunk and preserve exact Win32 semantics', async () => {
  const {
    FAST_THUNK_OFF,
    FAST_THUNK_STATE_ADDR,
    THUNK_BASE,
  } = await import('../src/memory_layout.js');

  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096 });
  const mkImp = (idx, dll, name) => ({
    dll,
    canonicalDll: dll,
    name,
    canonicalName: name,
    ordinal: null,
    hint: 0,
    isOrdinal: false,
    iatRva: 0x2000 + idx * 4,
    iatVa: 0x402000 + idx * 4,
    thunkVa: THUNK_BASE + idx * 4,
    supportStatus: 'implemented',
    fullName: `${dll}!${name}`,
  });

  const imports = [
    mkImp(0, 'KERNEL32.dll', 'EnterCriticalSection'),
    mkImp(1, 'KERNEL32.dll', 'LeaveCriticalSection'),
    mkImp(2, 'KERNEL32.dll', 'SetLastError'),
    mkImp(3, 'KERNEL32.dll', 'GetLastError'),
    mkImp(4, 'KERNEL32.dll', 'TlsGetValue'),
    mkImp(5, 'USER32.dll', 'IntersectRect'),
    mkImp(6, 'WINMM.dll', 'timeGetTime'),
  ];
  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: 0x401000,
    sizeOfImage: 0x4000,
    sections: [],
    imports,
    importsByIatVa: new Map(imports.map((i) => [i.iatVa, i])),
    importsByThunkVa: new Map(imports.map((i) => [i.thunkVa, i])),
  };

  const rt = new Win32Runtime({ memory, pe: fakePe, traceEnabled: false });
  const handlers = rt._buildWin32Handlers();
  let jsThunkCalls = 0;
  const origDispatch = rt.dispatchThunk.bind(rt);
  rt.dispatchThunk = (va) => {
    jsThunkCalls++;
    return origDispatch(va);
  };

  // Seed a TLS slot via TlsAlloc/TlsSetValue
  const espBase = 0x3F0000;
  rt.dv.setUint32(espBase + 0, ENTRY_RET_VA, true);
  rt.setReg(CPU_OFF.ESP, espBase);
  handlers.get('kernel32.dll!tlsalloc')(rt);
  const slot = rt.getReg(CPU_OFF.EAX);
  rt.dv.setUint32(espBase + 0, ENTRY_RET_VA, true);
  rt.dv.setUint32(espBase + 4, slot, true);
  rt.dv.setUint32(espBase + 8, 0xCAFEBABE, true);
  rt.setReg(CPU_OFF.ESP, espBase);
  handlers.get('kernel32.dll!tlssetvalue')(rt);

  const entry = 0x401000;
  fakePe.sections = [{ va: entry, virtualSize: 0x100, rawSize: 0x100, isExecutable: true, isWritable: false }];
  rt.u8[entry] = 0xC3; // ret
  const cfg = recoverCFG(fakePe, rt.u8, { entryRoots: [entry], maxBlocks: 8, skipCallbackScan: true });
  const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x30000, emitWat: false });
  const mod = await WebAssembly.compile(compiled.wasmBytes);
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      memory,
      win32_thunk: (va) => rt.dispatchThunk(va),
      x87_exec: () => 0,
      interp_one: () => 0,
    },
  });
  const runSlice = inst.exports.run_slice;
  const callFast = (thunkIdx, args = []) => {
    const sp = espBase;
    rt.dv.setUint32(sp, ENTRY_RET_VA, true);
    for (let i = 0; i < args.length; i++) rt.dv.setUint32(sp + 4 + i * 4, args[i] >>> 0, true);
    rt.setReg(CPU_OFF.ESP, sp);
    rt.setReg(CPU_OFF.EAX, 0x12345678);
    rt.setReg(CPU_OFF.EIP, THUNK_BASE + thunkIdx * 4);
    rt.dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    const st = runSlice(16);
    assert.equal(st, CPU_STATUS.HALTED);
    assert.equal(rt.getReg(CPU_OFF.ESP), (sp + 4 + args.length * 4) >>> 0);
    return rt.getReg(CPU_OFF.EAX);
  };

  // EnterCriticalSection & LeaveCriticalSection
  assert.equal(callFast(0, [0x410000]), 0);
  assert.equal(callFast(1, [0x410000]), 0);

  // SetLastError & GetLastError (linear-memory synced)
  assert.equal(callFast(2, [0x1337]), 0);
  assert.equal(rt.lastError, 0x1337);
  assert.equal(callFast(3, []), 0x1337);

  // TlsGetValue
  assert.equal(callFast(4, [slot]), 0xCAFEBABE);

  // IntersectRect (overlapping, non-overlapping, NULL)
  const rectDst = rt.alloc(16, 4);
  const rectA = rt.alloc(16, 4);
  const rectB = rt.alloc(16, 4);
  const writeRect = (p, [l, t, r, b]) => {
    rt.dv.setInt32(p, l, true); rt.dv.setInt32(p + 4, t, true);
    rt.dv.setInt32(p + 8, r, true); rt.dv.setInt32(p + 12, b, true);
  };
  const readRect = (p) => [
    rt.dv.getInt32(p, true), rt.dv.getInt32(p + 4, true),
    rt.dv.getInt32(p + 8, true), rt.dv.getInt32(p + 12, true),
  ];
  writeRect(rectA, [10, 20, 100, 80]);
  writeRect(rectB, [50, 10, 150, 60]);
  assert.equal(callFast(5, [rectDst, rectA, rectB]), 1);
  assert.deepEqual(readRect(rectDst), [50, 20, 100, 60]);
  writeRect(rectB, [200, 200, 250, 250]);
  assert.equal(callFast(5, [rectDst, rectA, rectB]), 0);
  assert.deepEqual(readRect(rectDst), [0, 0, 0, 0]);
  assert.equal(callFast(5, [0, rectA, rectB]), 0);

  // timeGetTime hits cache when TIME_POLLS > 0, zero JS calls so far
  rt.syncFastTime();
  const cachedMs = rt.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_MS) >>> 2];
  assert.equal(callFast(6, []), cachedMs);
  assert.equal(jsThunkCalls, 0);

  // When TIME_POLLS hits 0, falls back cleanly to JS dispatchThunk and refills cache
  rt.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS) >>> 2] = 0;
  callFast(6, []);
  assert.equal(jsThunkCalls, 1);
  assert.equal(rt.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS) >>> 2], 32);
});

test('static switch jump-table recovery and inline br_table dispatch (in-bounds & out-of-bounds)', async () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096 });
  const u8 = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const entry = 0x401000;
  const tableVa = 0x402000;
  const case0 = 0x401020;
  const case1 = 0x401030;
  const case2 = 0x401040;
  const oobTarget = 0x401050;

  // jmp dword ptr [edx*4 + 0x00402000]  => FF 24 95 00 20 40 00
  u8.set([0xFF, 0x24, 0x95, 0x00, 0x20, 0x40, 0x00], entry);
  // case0: mov eax, 11; ret
  u8.set([0xB8, 11, 0, 0, 0, 0xC3], case0);
  // case1: mov eax, 22; ret
  u8.set([0xB8, 22, 0, 0, 0, 0xC3], case1);
  // case2: mov eax, 33; ret
  u8.set([0xB8, 33, 0, 0, 0, 0xC3], case2);
  // oob: mov eax, 99; ret
  u8.set([0xB8, 99, 0, 0, 0, 0xC3], oobTarget);

  dv.setUint32(tableVa + 0, case0, true);
  dv.setUint32(tableVa + 4, case1, true);
  dv.setUint32(tableVa + 8, case2, true);
  dv.setUint32(tableVa + 12, 0, true); // terminator

  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: entry,
    sizeOfImage: 0x3000,
    sections: [
      { va: 0x401000, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false },
      { va: 0x402000, virtualAddress: 0x2000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: false, isWritable: false },
    ],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };

  const cfg = recoverCFG(fakePe, u8, { entryRoots: [entry], maxBlocks: 16, skipCallbackScan: true });
  const entryBlk = cfg.blockByVa.get(entry);
  assert.ok(entryBlk?.jumpTable, 'Expected jumpTable metadata on indirect switch jump');
  assert.deepEqual(entryBlk.jumpTable.targets, [case0, case1, case2]);
  assert.equal(cfg.blockByVa.get(case0).funcId, entryBlk.funcId, 'Switch cases should stay in same function');

  const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x30000, emitWat: false });
  assert.equal(WebAssembly.validate(compiled.wasmBytes), true);
  const inst = await WebAssembly.instantiate(await WebAssembly.compile(compiled.wasmBytes), {
    env: { memory, win32_thunk: () => 0, x87_exec: () => 0, interp_one: () => 0 },
  });

  const runCase = (edx) => {
    const sp = 0x3F0000;
    dv.setUint32(sp, ENTRY_RET_VA, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, entry, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EDX, edx, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    const st = inst.exports.run_slice(32);
    return { st, eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true), eip: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EIP, true) };
  };

  assert.deepEqual(runCase(0), { st: CPU_STATUS.HALTED, eax: 11, eip: ENTRY_RET_VA });
  assert.deepEqual(runCase(1), { st: CPU_STATUS.HALTED, eax: 22, eip: ENTRY_RET_VA });
  assert.deepEqual(runCase(2), { st: CPU_STATUS.HALTED, eax: 33, eip: ENTRY_RET_VA });

  // Out-of-bounds index falls back to loading table[3] (0) and returning UNMAPPED_EIP
  dv.setUint32(tableVa + 12, oobTarget, true); // write past recovered 3-entry table? Test with edx=3 pointing to 0
  dv.setUint32(tableVa + 12, 0, true);
  const oob = runCase(3);
  assert.equal(oob.st, CPU_STATUS.UNMAPPED_EIP);
  assert.equal(oob.eip, 0);
});

test('native in-WASM x87 FPU matches x87_fpu.js with zero x87_exec JS crossings', async () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096 });
  const u8 = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const entry = 0x401000;
  const data = 0x401500;
  const f32Addr = data + 0;
  const i32InAddr = data + 4;
  const f64InAddr = data + 8;
  const f32OutAddr = data + 16;
  const i32OutAddr = data + 20;
  const cwAddr = data + 24;
  const f64BAddr = data + 32;

  dv.setFloat32(f32Addr, 2.5, true);
  dv.setInt32(i32InAddr, 7, true);
  dv.setFloat64(f64InAddr, 1.25, true);
  dv.setFloat64(f64BAddr, 10.0, true);
  dv.setUint16(cwAddr, 0x0F7F, true); // MSVC chop toward zero

  const le32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
  // Program:
  //   fldcw [cwAddr]            ; D9 2D imm32
  //   fild dword [i32InAddr]    ; DB 05 imm32  -> st0 = 7
  //   fld dword [f32Addr]       ; D9 05 imm32  -> st0 = 2.5, st1 = 7
  //   fmulp st(1), st(0)        ; DE C9        -> st0 = 17.5
  //   fadd qword [f64InAddr]    ; DC 05 imm32  -> st0 = 18.75
  //   fld qword [f64BAddr]      ; DD 05 imm32  -> st0 = 10, st1 = 18.75
  //   fxch st(1)                ; D9 C9        -> st0 = 18.75, st1 = 10
  //   fsub st(0), st(1)         ; D8 E1        -> st0 = 8.75, st1 = 10
  //   fdivr st(0), st(1)        ; D8 F9        -> st0 = 10 / 8.75 = 1.142857...
  //   fst dword [f32OutAddr]    ; D9 15 imm32
  //   fcomp st(1)               ; D8 D9        -> 1.142857 < 10 -> C0=1 (0x0100)
  //   fnstsw ax                 ; DF E0
  //   fistp dword [i32OutAddr]  ; DB 1D imm32  -> chop(10) = 10
  //   ret                       ; C3
  const code = [
    0xD9, 0x2D, ...le32(cwAddr),
    0xDB, 0x05, ...le32(i32InAddr),
    0xD9, 0x05, ...le32(f32Addr),
    0xDE, 0xC9,
    0xDC, 0x05, ...le32(f64InAddr),
    0xDD, 0x05, ...le32(f64BAddr),
    0xD9, 0xC9,
    0xD8, 0xE1,
    0xD8, 0xF9,
    0xD9, 0x15, ...le32(f32OutAddr),
    0xD8, 0xD9,
    0xDF, 0xE0,
    0xDB, 0x1D, ...le32(i32OutAddr),
    0xC3,
  ];
  u8.set(code, entry);

  // Compute reference via JS x87_fpu.js first
  initFpu(memory);
  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: entry,
    sizeOfImage: 0x2000,
    sections: [{ va: entry, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false }],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };
  let va = entry;
  while (va < entry + code.length - 1) {
    const insn = decodeInstruction(u8, va, fakePe.importsByIatVa);
    if (insn.op === 'X87') execX87(memory, insn, dv);
    va += insn.len;
  }
  const refF32 = dv.getFloat32(f32OutAddr, true);
  const refI32 = dv.getInt32(i32OutAddr, true);
  const refAx = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true) & 0xFFFF;

  // Reset outputs & run via native WASM x87 codegen
  initFpu(memory);
  dv.setFloat32(f32OutAddr, 0, true);
  dv.setInt32(i32OutAddr, 0, true);
  const sp = 0x3F0000;
  dv.setUint32(sp, ENTRY_RET_VA, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0xABCD0000, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, entry, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

  let x87Calls = 0;
  const cfg = recoverCFG(fakePe, u8, { entryRoots: [entry], maxBlocks: 8, skipCallbackScan: true });
  const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x30000, emitWat: false });
  assert.equal(WebAssembly.validate(compiled.wasmBytes), true);
  const inst = await WebAssembly.instantiate(await WebAssembly.compile(compiled.wasmBytes), {
    env: {
      memory,
      win32_thunk: () => 0,
      x87_exec: () => { x87Calls++; return 0; },
      interp_one: () => 0,
    },
  });
  const st = inst.exports.run_slice(16);
  assert.equal(st, CPU_STATUS.HALTED);
  assert.equal(x87Calls, 0, 'Expected zero JS x87_exec fallback calls');
  assert.equal(dv.getFloat32(f32OutAddr, true), refF32);
  assert.equal(dv.getInt32(i32OutAddr, true), refI32);
  assert.equal(dv.getInt32(i32OutAddr, true), 10);
  const wasmEax = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true);
  assert.equal(wasmEax >>> 16, 0xABCD, 'FNSTSW AX must preserve upper 16 bits of EAX');
  assert.equal(wasmEax & 0x4500, refAx & 0x4500, 'FPU condition bits C3/C2/C0 must match');
  assert.equal(wasmEax & 0x0100, 0x0100, 'Expected C0=1 for 1.14 < 10');

  // Verify FISTP chop rounding on negative & positive fractional values
  const chopCode = [
    0xD9, 0x2D, ...le32(cwAddr),
    0xDD, 0x05, ...le32(f64InAddr), // 1.25 -> chop 1
    0xDB, 0x1D, ...le32(i32OutAddr),
    0xC3,
  ];
  u8.set(chopCode, entry + 0x100);
  dv.setFloat64(f64InAddr, -3.9, true);
  dv.setUint32(sp, ENTRY_RET_VA, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, entry + 0x100, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
  const cfg2 = recoverCFG(fakePe, u8, { entryRoots: [entry + 0x100], maxBlocks: 8, skipCallbackScan: true });
  const comp2 = compileCFGToWasm(cfg2, { blockDirAddr: 0x30200, emitWat: false });
  const inst2 = await WebAssembly.instantiate(await WebAssembly.compile(comp2.wasmBytes), {
    env: { memory, win32_thunk: () => 0, x87_exec: () => { x87Calls++; return 0; }, interp_one: () => 0 },
  });
  assert.equal(inst2.exports.run_slice(8), CPU_STATUS.HALTED);
  assert.equal(x87Calls, 0);
  assert.equal(dv.getInt32(i32OutAddr, true), -3);
});

test('fused DEC/INC/AND/OR/XOR + Jcc dead-flag branches match x86 semantics', async () => {
  const runAsm = async (code, { eax = 0, ebx = 0, ecx = 0 } = {}) => {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    const entry = 0x401000;
    u8.set(code, entry);
    const fakePe = {
      imageBase: 0x400000,
      entryPointVa: entry,
      sizeOfImage: 0x2000,
      sections: [{ va: entry, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false }],
      imports: [],
      importsByIatVa: new Map(),
      importsByThunkVa: new Map(),
    };
    const cfg = recoverCFG(fakePe, u8, { entryRoots: [entry], maxBlocks: 16, skipCallbackScan: true });
    const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x30000, emitWat: false });
    assert.equal(WebAssembly.validate(compiled.wasmBytes), true);
    const inst = await WebAssembly.instantiate(await WebAssembly.compile(compiled.wasmBytes), {
      env: { memory, win32_thunk: () => 0, x87_exec: () => 0, interp_one: () => 0 },
    });
    const sp = 0x3F0000;
    dv.setUint32(sp, ENTRY_RET_VA, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, eax >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBX, ebx >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ECX, ecx >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, entry, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    assert.equal(inst.exports.run_slice(1000), CPU_STATUS.HALTED);
    return {
      eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true),
      ecx: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true),
    };
  };

  // Fused DEC ECX; JNZ loop (adds 3 to EAX per iteration)
  const decLoop = [
    0x83, 0xC0, 0x03, // add eax, 3
    0x49,             // dec ecx
    0x75, 0xFA,       // jnz -6
    0xC3,             // ret
  ];
  assert.deepEqual(await runAsm(decLoop, { eax: 0, ecx: 10 }), { eax: 30, ecx: 0 });

  // Fused INC EAX; JS neg
  const incJs = [0x40, 0x78, 0x03, 0x31, 0xC9, 0xC3, 0x41, 0xC3]; // inc eax; js +3; xor ecx, ecx; ret; inc ecx; ret
  assert.deepEqual(await runAsm(incJs, { eax: -2, ecx: 0 }), { eax: 0xFFFFFFFF, ecx: 1 });
  assert.deepEqual(await runAsm(incJs, { eax: -1, ecx: 0 }), { eax: 0, ecx: 0 });

  // Fused AND EAX, EBX; JZ taken
  const andJz = [0x21, 0xD8, 0x74, 0x03, 0x31, 0xC9, 0xC3, 0x41, 0xC3];
  assert.deepEqual(await runAsm(andJz, { eax: 0x0F, ebx: 0xF0, ecx: 0 }), { eax: 0, ecx: 1 });
  assert.deepEqual(await runAsm(andJz, { eax: 0x0F, ebx: 0x03, ecx: 0 }), { eax: 3, ecx: 0 });

  // Fused OR EAX, EBX; JG taken (signed > 0)
  const orJg = [0x09, 0xD8, 0x7F, 0x03, 0x31, 0xC9, 0xC3, 0x41, 0xC3];
  assert.deepEqual(await runAsm(orJg, { eax: 0, ebx: 5, ecx: 0 }), { eax: 5, ecx: 1 });
  assert.deepEqual(await runAsm(orJg, { eax: -1, ebx: 0, ecx: 0 }), { eax: 0xFFFFFFFF, ecx: 0 });

  // Fused XOR EAX, EBX; JLE taken (signed <= 0)
  const xorJle = [0x31, 0xD8, 0x7E, 0x03, 0x31, 0xC9, 0xC3, 0x41, 0xC3];
  assert.deepEqual(await runAsm(xorJle, { eax: 7, ebx: 7, ecx: 0 }), { eax: 0, ecx: 1 });
  assert.deepEqual(await runAsm(xorJle, { eax: 7, ebx: 3, ecx: 0 }), { eax: 4, ecx: 0 });
});

test('Win32Runtime time_spin yield, BitBlt full-screen DIB fast path, GetStockObject reuse, and WM_TIMER coalescing', () => {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: 0x401000,
    sizeOfImage: 0x1000,
    sections: [],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };
  let presentedFrame = null;
  const rt = new Win32Runtime({
    memory,
    pe: fakePe,
    traceEnabled: false,
    onPresent: (f) => { presentedFrame = f; },
  });
  const handlers = rt._buildWin32Handlers();
  const esp = 0x3F0000;

  // 1) timeGetTime tight spin yields with lastYieldReason === 'time_spin'
  const timeGetTime = handlers.get('winmm.dll!timegettime');
  rt.setReg(CPU_OFF.INSTS_EXECUTED, 10000);
  rt.dv.setUint32(esp, 0x401000, true);
  rt.setReg(CPU_OFF.ESP, esp);
  assert.equal(timeGetTime(rt), CPU_STATUS.RUNNING);
  rt.setReg(CPU_OFF.INSTS_EXECUTED, 10050);
  rt.dv.setUint32(esp, 0x401000, true);
  rt.setReg(CPU_OFF.ESP, esp);
  assert.equal(timeGetTime(rt), CPU_STATUS.RUNNING);
  rt.setReg(CPU_OFF.INSTS_EXECUTED, 10100);
  rt.dv.setUint32(esp, 0x401000, true);
  rt.setReg(CPU_OFF.ESP, esp);
  assert.equal(timeGetTime(rt), CPU_STATUS.YIELD_FRAME);
  assert.equal(rt.lastYieldReason, 'time_spin');

  // 2) BitBlt partial-rect SRCCOPY from matching full-screen DIB skips CPU conversion into gdiScreenPtr
  rt.gdiScreenW = 64;
  rt.gdiScreenH = 64;
  rt.gdiScreenBpp = 32;
  const hWinDc = rt._allocHandle({ kind: 'win_dc', hwnd: 1 });
  const hMemDc = rt._allocHandle({ kind: 'mem_dc', bitmap: 0 });
  const bitsPtr = rt.alloc(64 * 64, 16);
  rt.u8[bitsPtr] = 0x42;
  const hDib = rt._allocHandle({ kind: 'dib', width: 64, height: 64, bpp: 8, pitch: 64, bitsPtr, allocSize: 4096, topDown: true });
  rt.gdiObjects.get(hMemDc).bitmap = hDib;
  const origBlit = rt._blitSurfaceRect.bind(rt);
  let blitCalls = 0;
  rt._blitSurfaceRect = (...args) => { blitCalls++; return origBlit(...args); };
  const bitBlt = handlers.get('gdi32.dll!bitblt');
  rt.dv.setUint32(esp + 0, 0x401000, true);
  rt.dv.setUint32(esp + 4, hWinDc, true);
  rt.dv.setInt32(esp + 8, 10, true);
  rt.dv.setInt32(esp + 12, 12, true);
  rt.dv.setInt32(esp + 16, 20, true);
  rt.dv.setInt32(esp + 20, 24, true);
  rt.dv.setUint32(esp + 24, hMemDc, true);
  rt.dv.setInt32(esp + 28, 10, true);
  rt.dv.setInt32(esp + 32, 12, true);
  rt.dv.setUint32(esp + 36, 0x00CC0020, true);
  rt.setReg(CPU_OFF.ESP, esp);
  assert.equal(bitBlt(rt), CPU_STATUS.YIELD_FRAME);
  assert.equal(rt.lastYieldReason, 'present');
  assert.equal(blitCalls, 0, 'Partial-rect full-screen DIB BitBlt should take zero-copy path');
  assert.equal(presentedFrame.fbPtr, bitsPtr);

  // 3) GetStockObject reuses pre-allocated handles and DeleteObject does not remove them
  const getStock = handlers.get('gdi32.dll!getstockobject');
  const delObj = handlers.get('gdi32.dll!deleteobject');
  const countBefore = rt.gdiObjects.size;
  rt.dv.setUint32(esp + 0, 0x401000, true);
  rt.dv.setUint32(esp + 4, 0, true);
  rt.setReg(CPU_OFF.ESP, esp);
  getStock(rt);
  const hWhite1 = rt.getReg(CPU_OFF.EAX);
  rt.dv.setUint32(esp + 0, 0x401000, true);
  rt.dv.setUint32(esp + 4, hWhite1, true);
  rt.setReg(CPU_OFF.ESP, esp);
  delObj(rt);
  rt.dv.setUint32(esp + 0, 0x401000, true);
  rt.dv.setUint32(esp + 4, 0, true);
  rt.setReg(CPU_OFF.ESP, esp);
  getStock(rt);
  assert.equal(rt.getReg(CPU_OFF.EAX), hWhite1);
  assert.equal(rt.gdiObjects.size, countBefore);

  // 4) pushMouseMove coalesces backwards across trailing WM_TIMER messages
  rt.msgQueue.length = 0;
  rt.pushMouseMove(10, 10, 0);
  rt.pushMessage(WM.TIMER, 1, 0);
  rt.pushMouseMove(25, 30, 0);
  assert.equal(rt.msgQueue.length, 2);
  assert.equal(rt.msgQueue[0].message, WM.MOUSEMOVE);
  assert.equal(rt.msgQueue[0].x, 25);
  assert.equal(rt.msgQueue[0].y, 30);
  assert.equal(rt.msgQueue[1].message, WM.TIMER);
});

test('WasmJitEngine coalesces hot cross-region edges into super-region and precompiles AOT batches', async () => {
  const { WasmJitEngine } = await import('../src/jit_engine.js');
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096 });
  const u8 = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);

  // Region A @ 0x401000: dec ecx; jz done; jmp eax (eax=0x401200)
  // Region B @ 0x401200: jmp ebx (ebx=0x401000)
  // (indirect jmp keeps them in separate regions on initial compile!)
  const vaA = 0x401000;
  const vaB = 0x401200;
  const vaDone = 0x401010;
  u8.set([0x49, 0x74, 0x0D, 0xFF, 0xE0], vaA); // dec ecx; jz +13 (0x401010); jmp eax
  u8.set([0xC3], vaDone);                      // ret
  u8.set([0xFF, 0xE3], vaB);                   // jmp ebx

  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: vaA,
    sizeOfImage: 0x2000,
    sections: [{ va: 0x401000, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false }],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };
  const rt = new Win32Runtime({ memory, pe: fakePe, traceEnabled: false });
  const jit = new WasmJitEngine({ pe: fakePe, memory, runtime: rt, maxRegionBlocks: 16 });
  const sp = 0x3F0000;
  dv.setUint32(sp, ENTRY_RET_VA, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, vaB, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBX, vaA, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ECX, 400, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, vaA, true);
  dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

  const st = jit.runSlice(10000);
  assert.equal(st, CPU_STATUS.HALTED);
  assert.equal(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ECX, true), 0);
  assert.ok(jit.stats.superRegionsCompiled >= 1, `Expected superRegionsCompiled >= 1, got ${jit.stats.superRegionsCompiled}`);
  assert.equal(jit.blockToRegion.get(vaA), jit.blockToRegion.get(vaB), 'Hot pair should share coalesced super-region');

  // Verify async precompileNextAotBatch compiles SWPK region asynchronously
  const cfgA = recoverCFG(fakePe, u8, { entryRoots: [vaA], maxBlocks: 8, skipCallbackScan: true });
  const compA = compileCFGToWasm(cfgA, { blockDirAddr: 0x01000000, emitWat: false });
  const bundle = serializePrecompiledBundle([{
    entryVa: vaA,
    blockDirAddr: 0x01000000,
    blockCount: cfgA.blocks.length,
    insnCount: cfgA.insnCount,
    blockStartVas: new Uint32Array(cfgA.blocks.map((b) => b.startVa)),
    wasmBytes: compA.wasmBytes,
  }], { dirCursorEnd: 0x01000100 });
  const jit2 = new WasmJitEngine({ pe: fakePe, memory, runtime: rt, maxRegionBlocks: 16 });
  jit2.loadPrecompiledBundle(bundle);
  assert.equal(jit2.precompileNextAotBatch(4, 10), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(jit2.precompiledRegions[0].module instanceof WebAssembly.Module);
  assert.equal(jit2.precompiledRegions[0].wasmBytes, null);
});

test('Win32Runtime tracks currentDir, rejects filenames in SetCurrentDirectoryA, and supports CreateDirectoryA', () => {
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'GetCurrentDirectoryA', canonicalName: 'GetCurrentDirectoryA', thunkVa: 0x00010000 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'SetCurrentDirectoryA', canonicalName: 'SetCurrentDirectoryA', thunkVa: 0x00010004 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CreateDirectoryA', canonicalName: 'CreateDirectoryA', thunkVa: 0x00010008 },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({ memory, pe: fakePe });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };
  const buf = rt.alloc(260, 4);
  const getCwd = () => {
    callStd(0x00010000, [260, buf]);
    return rt.readCString(buf, 260);
  };

  assert.equal(getCwd(), 'C:\\SMAC');
  assert.equal(callStd(0x00010004, [rt.allocCString('saves')]), 1);
  assert.equal(getCwd(), 'C:\\SMAC\\saves');

  // Filename must NOT be treated as a directory (core Save Game bug!)
  assert.equal(callStd(0x00010004, [rt.allocCString('Deirdre of the Gaians, 2101.SAV')]), 0);
  assert.equal(rt.lastError, 3);
  assert.equal(getCwd(), 'C:\\SMAC\\saves');

  // Navigate into auto and back out with ..
  assert.equal(callStd(0x00010004, [rt.allocCString('auto')]), 1);
  assert.equal(getCwd(), 'C:\\SMAC\\saves\\auto');
  assert.equal(callStd(0x00010004, [rt.allocCString('..')]), 1);
  assert.equal(getCwd(), 'C:\\SMAC\\saves');

  // CreateDirectoryA registers relative subdirectory
  assert.equal(callStd(0x00010008, [rt.allocCString('custom'), 0]), 1);
  assert.equal(callStd(0x00010004, [rt.allocCString('custom')]), 1);
  assert.equal(getCwd(), 'C:\\SMAC\\saves\\custom');
});

test('Win32Runtime supports hidden LISTBOX, DlgDirListA, FindFirstFileA dirs, and relative saves', () => {
  const backing = new Map();
  const mockStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };
  const store = createLocalStorageSaveStore(mockStorage);
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'CreateWindowExA', canonicalName: 'CreateWindowExA', thunkVa: 0x00010000 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'DlgDirListA', canonicalName: 'DlgDirListA', thunkVa: 0x00010004 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'SendMessageA', canonicalName: 'SendMessageA', thunkVa: 0x00010008 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'SetCurrentDirectoryA', canonicalName: 'SetCurrentDirectoryA', thunkVa: 0x0001000C },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'FindFirstFileA', canonicalName: 'FindFirstFileA', thunkVa: 0x00010010 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CreateFileA', canonicalName: 'CreateFileA', thunkVa: 0x00010014 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'WriteFile', canonicalName: 'WriteFile', thunkVa: 0x00010018 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CloseHandle', canonicalName: 'CloseHandle', thunkVa: 0x0001001C },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({
    memory,
    pe: fakePe,
    onVfsWrite: (rel, bytes) => store.saveFile(rel, bytes),
    onVfsDelete: (rel) => store.deleteFile(rel),
  });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  const hMain = callStd(0x00010000, [0, rt.allocCString('MainWnd'), rt.allocCString('SMAC'), 0, 0, 0, 1024, 768, 0, 0, 0, 0]);
  const hLB = callStd(0x00010000, [0, rt.allocCString('LISTBOX'), rt.allocCString(''), 0x40000040, 0, 0, 0, 0, hMain, 1, 0, 0]);
  assert.ok(hLB && hLB !== hMain);

  const readLbItems = () => {
    const count = callStd(0x00010008, [hLB, 0x018B, 0, 0]); // LB_GETCOUNT
    const out = [];
    const txtBuf = rt.alloc(260, 4);
    for (let i = 0; i < count; i++) {
      callStd(0x00010008, [hLB, 0x0189, i, txtBuf]); // LB_GETTEXT
      out.push(rt.readCString(txtBuf, 260));
    }
    return out;
  };

  assert.equal(callStd(0x0001000C, [rt.allocCString('saves')]), 1);
  assert.equal(callStd(0x00010004, [hMain, rt.allocCString('.'), 1, 0, 0x8010]), 1);
  assert.deepEqual(readLbItems(), ['[..]', '[auto]']);

  // FindFirstFileA("auto", &wfd) inside C:\SMAC\saves returns directory attribute 0x10
  const wfd = rt.alloc(320, 4);
  const hFind = callStd(0x00010010, [rt.allocCString('auto'), wfd]);
  assert.ok(hFind && hFind !== 0xFFFFFFFF);
  assert.equal(rt.dv.getUint32(wfd + 0, true), 0x10);
  assert.equal(rt.readCString(wfd + 44, 64), 'auto');

  // Saving relative "test.sav" inside C:\SMAC\saves stores saves/test.sav and persists to localStorage
  const payload = new Uint8Array([0x53, 0x4D, 0x41, 0x43]);
  const dataPtr = rt.alloc(16, 4);
  const writtenPtr = rt.alloc(4, 4);
  rt.u8.set(payload, dataPtr);
  const hFile = callStd(0x00010014, [rt.allocCString('test.sav'), 0x40000000, 0, 0, 2, 0x80, 0]);
  assert.ok(hFile && hFile !== 0xFFFFFFFF);
  assert.equal(callStd(0x00010018, [hFile, dataPtr, payload.length, writtenPtr, 0]), 1);
  assert.equal(callStd(0x0001001C, [hFile]), 1);
  assert.equal(rt.vfs.get('test.sav')?.rel, 'saves/test.sav');
  assert.equal(store.listSaves().length, 1);
  assert.equal(store.listSaves()[0].path, 'saves/test.sav');

  assert.equal(callStd(0x00010004, [hMain, rt.allocCString('.'), 1, 0, 0x20]), 1);
  assert.deepEqual(readLbItems(), ['test.sav']);
});

test('Win32Runtime MoveFileA rotates autosaves and syncs persistence callbacks', () => {
  const writes = [];
  const deletes = [];
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'MoveFileA', canonicalName: 'MoveFileA', thunkVa: 0x00010000 },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({
    memory,
    pe: fakePe,
    onVfsWrite: (rel, bytes) => writes.push({ rel, len: bytes.length }),
    onVfsDelete: (rel) => deletes.push(rel),
  });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  // Missing source returns 0 with ERROR_FILE_NOT_FOUND
  assert.equal(callStd(0x00010000, [rt.allocCString('saves\\auto\\missing.sav'), rt.allocCString('saves\\auto\\dst.sav')]), 0);
  assert.equal(rt.lastError, 2);

  rt.setVfsFile('saves\\auto\\Alpha Centauri Autosave 1.SAV', new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(
    callStd(0x00010000, [
      rt.allocCString('saves\\auto\\Alpha Centauri Autosave 1.SAV'),
      rt.allocCString('saves\\auto\\Alpha Centauri Autosave 2.SAV'),
    ]),
    1,
  );
  assert.equal(rt.vfs.has('alpha centauri autosave 1.sav'), false);
  assert.equal(rt.vfs.get('alpha centauri autosave 2.sav')?.rel, 'saves/auto/alpha centauri autosave 2.sav');
  assert.deepEqual(deletes, ['saves/auto/alpha centauri autosave 1.sav']);
  assert.deepEqual(writes, [{ rel: 'saves/auto/alpha centauri autosave 2.sav', len: 5 }]);
});

test('Player pages register beforeunload confirmation gated on active gameplay and wire save persistence', () => {
  for (const rel of ['web/index.html', 'web/smac_player.html']) {
    const html = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.match(html, /addEventListener\(['"]beforeunload['"]/, `${rel} should listen for beforeunload`);
    assert.match(html, /if \(!gameActive\) return;/, `${rel} should gate beforeunload on gameActive`);
    assert.match(html, /ev\.preventDefault\(\)/, `${rel} should call ev.preventDefault()`);
    assert.match(html, /ev\.returnValue\s*=\s*['"]['"]/, `${rel} should set ev.returnValue = ''`);
    assert.match(html, /openBrowserSaveStore\(/, `${rel} should initialize openBrowserSaveStore`);
    assert.match(html, /onVfsWrite:\s*\(rel,\s*bytes\)\s*=>\s*saveStore\.saveFile\(rel,\s*bytes\)/, `${rel} should wire onVfsWrite`);
    assert.match(html, /onVfsDelete:\s*\(rel\)\s*=>\s*saveStore\.deleteFile\(rel\)/, `${rel} should wire onVfsDelete`);
  }
});

test('x86 decoder, WASM codegen, and interpreter agree on BT/BTS/BTR/BTC memory bit indexing', async () => {
  // Verify decoding of 0F A3/AB/B3/BB r/m, r, 66 0F AB r/m16, r16, and 66 0F BA imm8 mask
  const sample = new Uint8Array([
    0x0F, 0xAB, 0x04, 0x24,             // bts dword ptr [esp], eax
    0x0F, 0xA3, 0x04, 0x24,             // bt  dword ptr [esp], eax
    0x0F, 0xB3, 0x04, 0x24,             // btr dword ptr [esp], eax
    0x0F, 0xBB, 0x04, 0x24,             // btc dword ptr [esp], eax
    0x66, 0x0F, 0xAB, 0x04, 0x24,       // bts word ptr [esp], ax
    0x66, 0x0F, 0xBA, 0x24, 0x24, 0x15, // bt word ptr [esp], 0x15 -> masked to 0x05
  ]);
  const d0 = decodeInstruction(sample, 0);
  const d1 = decodeInstruction(sample, 4);
  const d2 = decodeInstruction(sample, 8);
  const d3 = decodeInstruction(sample, 12);
  const d4 = decodeInstruction(sample, 16);
  const d5 = decodeInstruction(sample, 21);
  assert.equal(d0.op, 'BTS');
  assert.equal(d0.ops[0].size, 32);
  assert.equal(d0.ops[1].size, 32);
  assert.equal(d1.op, 'BT');
  assert.equal(d2.op, 'BTR');
  assert.equal(d3.op, 'BTC');
  assert.equal(d4.op, 'BTS');
  assert.equal(d4.ops[0].size, 16);
  assert.equal(d4.ops[1].size, 16);
  assert.equal(d5.op, 'BT');
  assert.equal(d5.ops[0].size, 16);
  assert.equal(d5.ops[1].val, 0x05);

  // Execute a cumulative sequence mirroring MSVC strcspn 256-bit stack bitmap,
  // negative bit offset, and 16-bit signed bit offset.
  const ops = [
    { bytes: [0x0F, 0xAB, 0x04, 0x24], eax: 92 },           // bts [esp], 92 ('\\') -> dword +2, bit 28
    { bytes: [0x0F, 0xAB, 0x04, 0x24], eax: 58 },           // bts [esp], 58 (':')  -> dword +1, bit 26
    { bytes: [0x0F, 0xAB, 0x04, 0x24], eax: 34 },           // bts [esp], 34 ('"')  -> dword +1, bit 2
    { bytes: [0x0F, 0xAB, 0x04, 0x24], eax: -1 },           // bts [esp], -1        -> dword -1, bit 31
    { bytes: [0x0F, 0xA3, 0x04, 0x24], eax: 92 },           // bt  [esp], 92 -> CF=1
    { bytes: [0x0F, 0xA3, 0x04, 0x24], eax: 68 },           // bt  [esp], 68 ('D')  -> CF=0
    { bytes: [0x0F, 0xA3, 0x04, 0x24], eax: -1 },           // bt  [esp], -1 -> CF=1
    { bytes: [0x0F, 0xB3, 0x04, 0x24], eax: 58 },           // btr [esp], 58 -> CF=1, clears bit 58
    { bytes: [0x0F, 0xBB, 0x04, 0x24], eax: 34 },           // btc [esp], 34 -> CF=1, flips bit 34 to 0
    { bytes: [0x0F, 0xBB, 0x04, 0x24], eax: 68 },           // btc [esp], 68 -> CF=0, flips bit 68 to 1
    { bytes: [0x66, 0x0F, 0xAB, 0x04, 0x24], eax: 0xFFFF }, // bts word [esp], -1 -> word -1, bit 15
    { bytes: [0x66, 0x0F, 0xAB, 0x04, 0x24], eax: 18 },     // bts word [esp], 18 -> word +1, bit 2
  ];

  const runSequence = async (useWasm) => {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    const baseSp = 0x3F0040;
    const retSp = 0x3F0100;
    const entry = 0x401000;
    const cfs = [];

    for (const tc of ops) {
      u8.set(tc.bytes, entry);
      u8.set([0x89, 0xEC, 0xC3], entry + tc.bytes.length); // mov esp, ebp; ret
      dv.setUint32(retSp, ENTRY_RET_VA, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, tc.eax >>> 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, baseSp, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EBP, retSp, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, entry, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, 0x202, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

      if (useWasm) {
        const fakePe = {
          imageBase: 0x400000,
          entryPointVa: entry,
          sizeOfImage: 0x10000,
          sections: [{ name: '.text', virtualAddress: 0x1000, virtualSize: 0x100, rawSize: 0x100, isExecutable: true, isWritable: false }],
          imports: [],
          importsByIatVa: new Map(),
          importsByThunkVa: new Map(),
        };
        const cfg = recoverCFG(fakePe, u8, { entryRoots: [entry], maxBlocks: 8, skipCallbackScan: true });
        const compiled = compileCFGToWasm(cfg, { blockDirAddr: 0x30000, emitWat: false });
        const mod = await WebAssembly.compile(compiled.wasmBytes);
        const inst = await WebAssembly.instantiate(mod, {
          env: { memory, win32_thunk: () => 0, x87_exec: () => 0, interp_one: () => 0 },
        });
        assert.equal(inst.exports.run_slice(16), CPU_STATUS.HALTED);
      } else {
        execOneInstruction(memory, entry);
      }
      cfs.push(dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true) & 1);
    }
    return { cfs, mem: Array.from(u8.slice(baseSp - 8, baseSp + 32)) };
  };

  const wasmRes = await runSequence(true);
  const interpRes = await runSequence(false);
  assert.deepEqual(wasmRes.cfs, [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1, 0]);
  assert.deepEqual(interpRes.cfs, wasmRes.cfs);
  assert.deepEqual(interpRes.mem, wasmRes.mem);

  // Spot-check bitmap bytes relative to baseSp (offset +8 in slice):
  // bit -1 / word -1 bit 15 -> byte -1 (slice idx 7) = 0x80
  // word +1 bit 2 (bit 18)  -> byte +2 (slice idx 10) = 0x04
  // bit 34 ('"')            -> cleared by BTC
  // bit 58 (':')            -> cleared by BTR
  // bit 68 ('D')            -> byte +8 (slice idx 16) = 0x10
  // bit 92 ('\\')           -> byte +11 (slice idx 19) = 0x10
  assert.equal(wasmRes.mem[7], 0x80);
  assert.equal(wasmRes.mem[10], 0x04);
  assert.equal(wasmRes.mem[12], 0x00);
  assert.equal(wasmRes.mem[15], 0x00);
  assert.equal(wasmRes.mem[16], 0x10);
  assert.equal(wasmRes.mem[19], 0x10);
});

test('Native in-WASM FILD/FISTP m64int, FNINIT, SAHF, and LAHF match reference semantics with zero JS fallbacks', async () => {
  const { WasmJitEngine } = await import('../src/jit_engine.js');
  const dataAddr = 0x00500000;
  const codeAddr = 0x00401000;

  // Test FILD m64int [dataAddr]; FISTP m64int [dataAddr+8]; FNINIT; LAHF; modify EAX; SAHF; RET
  const code = new Uint8Array([
    0xDF, 0x2D, 0x00, 0x00, 0x50, 0x00, // fild qword ptr [0x00500000]
    0xDF, 0x3D, 0x08, 0x00, 0x50, 0x00, // fistp qword ptr [0x00500008]
    0xDB, 0xE3,                         // fninit
    0x9F,                               // lahf
    0xB4, 0xC5,                         // mov ah, 0xC5 (SF=1, ZF=1, PF=1, CF=1)
    0x9E,                               // sahf
    0xC3,                               // ret
  ]);

  const runCase = async (useWasm) => {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    initFpu(memory);
    // Dirty FPU state before FNINIT check
    dv.setUint32(FPU_STATE_ADDR + FPU_OFF.TOP, 3, true);
    dv.setUint32(FPU_STATE_ADDR + FPU_OFF.SW, 0x1900, true);
    dv.setUint32(FPU_STATE_ADDR + FPU_OFF.CW, 0x0C7F, true);
    dv.setUint32(FPU_STATE_ADDR + FPU_OFF.TW, 0x0000, true);
    dv.setBigInt64(dataAddr, -123456789012n, true);
    dv.setBigInt64(dataAddr + 8, 0n, true);

    u8.set(code, codeAddr);
    const sp = 0x003F0000;
    dv.setUint32(sp, ENTRY_RET_VA, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, codeAddr, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0x11220033, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, 0x00000241, true); // ZF=1, CF=1
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

    let x87Calls = 0;
    let interpCalls = 0;
    if (useWasm) {
      const fakePe = {
        imageBase: 0x400000,
        entryPointVa: codeAddr,
        sizeOfImage: 0x10000,
        sections: [{ name: '.text', va: 0x401000, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false }],
        imports: [],
        importsByIatVa: new Map(),
        importsByThunkVa: new Map(),
      };
      const rt = new Win32Runtime({ memory, pe: fakePe, traceEnabled: false });
      const jit = new WasmJitEngine({ pe: fakePe, memory, runtime: rt, maxRegionBlocks: 32 });
      const st = jit.runSlice(100);
      assert.equal(st, CPU_STATUS.HALTED);
      x87Calls = jit.stats.x87Calls;
      interpCalls = jit.stats.interpCalls;
    } else {
      let cur = codeAddr;
      for (let i = 0; i < 10 && cur !== ENTRY_RET_VA; i++) {
        cur = execOneInstruction(memory, cur);
      }
    }
    return {
      outI64: dv.getBigInt64(dataAddr + 8, true),
      top: dv.getUint32(FPU_STATE_ADDR + FPU_OFF.TOP, true),
      sw: dv.getUint32(FPU_STATE_ADDR + FPU_OFF.SW, true),
      cw: dv.getUint32(FPU_STATE_ADDR + FPU_OFF.CW, true),
      tw: dv.getUint32(FPU_STATE_ADDR + FPU_OFF.TW, true),
      eax: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true),
      eflags: dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EFLAGS, true),
      x87Calls,
      interpCalls,
    };
  };

  const w = await runCase(true);
  const r = await runCase(false);
  assert.equal(w.x87Calls, 0);
  assert.equal(w.interpCalls, 0);
  assert.equal(w.outI64, -123456789012n);
  assert.equal(w.outI64, r.outI64);
  assert.equal(w.top, 0);
  assert.equal(w.sw, 0);
  assert.equal(w.cw, 0x037F);
  assert.equal(w.tw, 0xFFFF);
  assert.equal(w.eax, r.eax);
  assert.equal(w.eflags & 0xD5, r.eflags & 0xD5);
  assert.equal(w.eflags & 0xD5, 0xC5);
});

test('WasmJitEngine compiles _SELFMOD writable executable sections to WASM with snapshot & write-watch validation', async () => {
  const { WasmJitEngine } = await import('../src/jit_engine.js');
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const u8 = new Uint8Array(memory.buffer);
  const dv = new DataView(memory.buffer);
  const smBase = 0x00686000;
  const fakePe = {
    imageBase: 0x400000,
    entryPointVa: smBase,
    sizeOfImage: 0x300000,
    sections: [
      { name: '_SELFMOD', va: smBase, virtualAddress: 0x286000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: true },
    ],
    imports: [],
    importsByIatVa: new Map(),
    importsByThunkVa: new Map(),
  };
  const rt = new Win32Runtime({ memory, pe: fakePe, traceEnabled: false });
  const jit = new WasmJitEngine({ pe: fakePe, memory, runtime: rt, maxRegionBlocks: 32 });

  // mov eax, imm32 (0x00000007); ret
  u8.set([0xB8, 0x07, 0x00, 0x00, 0x00, 0xC3], smBase);

  const runAt = (va) => {
    const sp = 0x003F0000;
    dv.setUint32(sp, ENTRY_RET_VA, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, va, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
    const st = jit.runSlice(100);
    assert.equal(st, CPU_STATUS.HALTED);
    return dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true);
  };

  assert.equal(runAt(smBase), 7);
  assert.equal(jit.stats.selfModRegionsCompiled, 1);
  assert.equal(jit.stats.selfModSteps, 0);

  // Repeat hits cached WASM region
  assert.equal(runAt(smBase), 7);
  assert.equal(jit.stats.selfModRegionsCompiled, 1);
  assert.equal(jit.stats.selfModHits, 2);

  // External patch of imm32 -> 42 triggers snapshot mismatch and recompilation
  dv.setUint32(smBase + 1, 42, true);
  assert.equal(runAt(smBase), 42);
  assert.equal(jit.stats.selfModRegionsCompiled, 2);
  assert.equal(jit.stats.selfModSteps, 0);

  // In-section self-modification: patch imm32 at 0x68602d from 1 to 99, jump to next block, verify write-watch re-validates
  // 0x686020: mov dword ptr [0x68602d], 99; jmp +0 (0x68602c); mov eax, 1 (patched to 99!); ret
  const sm2 = smBase + 0x20;
  u8.set([
    0xC7, 0x05, 0x2D, 0x60, 0x68, 0x00, 0x63, 0x00, 0x00, 0x00, // mov dword [0x68602d], 99 (len 10 -> ends 0x68602a)
    0xEB, 0x00,                                                 // jmp 0x68602c (len 2 -> block boundary triggers G_SELFMOD_WRITTEN exit)
    0xB8, 0x01, 0x00, 0x00, 0x00,                               // mov eax, 1 (imm at 0x68602d)
    0xC3,                                                       // ret
  ], sm2);
  assert.equal(runAt(sm2), 99);
  assert.equal(jit.stats.selfModSteps, 0);
});

test('buildPrecompiledBundles monolith mode produces 1 disjoint SWPK region prepared asynchronously', async () => {
  const peBytes = loadSample('smac_chiron_ddraw.exe');
  const { shards, stats } = await buildPrecompiledBundles(peBytes, {
    monolith: true,
    skipCallbackScan: false,
    sweepPrologues: true,
    validate: true,
  });
  assert.equal(shards.length, 1);
  assert.equal(stats.regionCount, 1);
  const parsed = parsePrecompiledBundle(shards[0]);
  assert.equal(parsed.regions.length, 1);
  const uniqueVas = new Set(parsed.regions[0].blockStartVas);
  assert.equal(uniqueVas.size, parsed.regions[0].blockStartVas.length, 'Monolith SWPK must have zero duplicate blocks');

  const session = await createSmacSession(peBytes, {
    useJit: true,
    precompiledBundles: shards,
  });
  await session.jitEngine.preparePrecompiledRegions({ instantiate: true, concurrency: 4 });
  assert.equal(session.jitEngine.stats.precompiledInstantiations, 1);
  const st = session.runFrame(500000);
  assert.ok(st === CPU_STATUS.YIELD_FRAME || st === CPU_STATUS.RUNNING || st === CPU_STATUS.HALTED);
  assert.ok(session.jitEngine.stats.precompiledHits > 0);
  assert.equal(session.jitEngine.stats.compiledRegions, 0);
  assert.equal(session.jitEngine.stats.precompiledInstantiations, 1);
});

test('WasmJitEngine evicts failed precompiled regions so fallback JIT is cached', async () => {
  const { WasmJitEngine } = await import('../src/jit_engine.js');
  const codeAddr = 0x00401000;
  // mov eax, 123; ret
  const code = new Uint8Array([0xB8, 0x7B, 0x00, 0x00, 0x00, 0xC3]);
  const badWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xFF]);
  const bundle = serializePrecompiledBundle([
    {
      entryVa: codeAddr,
      blockDirAddr: 0x01000000,
      blockCount: 1,
      insnCount: 2,
      blockStartVas: [codeAddr],
      wasmBytes: badWasm,
    },
  ]);

  const setup = () => {
    const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
    const u8 = new Uint8Array(memory.buffer);
    const dv = new DataView(memory.buffer);
    u8.set(code, codeAddr);
    const fakePe = {
      imageBase: 0x400000,
      entryPointVa: codeAddr,
      sizeOfImage: 0x10000,
      sections: [
        { name: '.text', va: codeAddr, virtualAddress: 0x1000, virtualSize: 0x1000, rawSize: 0x1000, isExecutable: true, isWritable: false },
      ],
      imports: [],
      importsByIatVa: new Map(),
      importsByThunkVa: new Map(),
    };
    const rt = new Win32Runtime({ memory, pe: fakePe, traceEnabled: false });
    const jit = new WasmJitEngine({ pe: fakePe, memory, runtime: rt, maxRegionBlocks: 32 });
    jit.loadPrecompiledBundle(bundle);
    const run = () => {
      const sp = 0x003F0000;
      dv.setUint32(sp, ENTRY_RET_VA, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, codeAddr, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 0, true);
      dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);
      const st = jit.runSlice(100);
      assert.equal(st, CPU_STATUS.HALTED);
      return dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true);
    };
    return { jit, run };
  };

  // Case 1: direct runSlice without preparePrecompiledRegions
  const direct = setup();
  assert.equal(direct.run(), 123);
  assert.equal(direct.jit.stats.compileErrors, 1);
  assert.equal(direct.jit.stats.compiledRegions, 1);
  assert.equal(direct.jit.precompiledRegions[0].failed, true);
  assert.equal(direct.run(), 123);
  assert.equal(direct.jit.stats.compileErrors, 1);
  assert.equal(direct.jit.stats.compiledRegions, 1);
  direct.jit.reset();
  assert.equal(direct.jit.blockToRegion.has(codeAddr), false);

  // Case 2: preparePrecompiledRegions encounters invalid WASM first
  const asyncPrep = setup();
  await asyncPrep.jit.preparePrecompiledRegions({ instantiate: true });
  assert.equal(asyncPrep.jit.blockToRegion.has(codeAddr), false);
  assert.equal(asyncPrep.jit.precompiledRegions[0].failed, true);
  assert.equal(asyncPrep.run(), 123);
  assert.equal(asyncPrep.jit.stats.compileErrors, 0);
  assert.equal(asyncPrep.jit.stats.compiledRegions, 1);
  assert.equal(asyncPrep.run(), 123);
  assert.equal(asyncPrep.jit.stats.compileErrors, 0);
  assert.equal(asyncPrep.jit.stats.compiledRegions, 1);
});

test('save_storage compresses saves, decodes legacy base64, and evicts oldest autosaves instead of dropping regular saves', () => {
  // Round-trip edge cases: empty, small, random incompressible, repetitive 286 KB save-like buffer
  const empty = new Uint8Array(0);
  assert.deepEqual(decompressBytes(compressBytes(empty)), empty);

  const small = new Uint8Array([1, 2, 3, 4, 5]);
  assert.deepEqual(decompressBytes(compressBytes(small)), small);

  const rand = new Uint8Array(4096);
  let seed = 0x12345678;
  for (let i = 0; i < rand.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    rand[i] = seed >>> 24;
  }
  assert.deepEqual(decompressBytes(compressBytes(rand)), rand);

  const savLike = new Uint8Array(286680);
  for (let i = 0; i < savLike.length; i++) {
    if (i % 1024 < 32) savLike[i] = (i * 7 + (i >>> 10)) & 0xFF;
    else savLike[i] = 0;
  }
  const comp = compressBytes(savLike);
  assert.ok(comp.length < savLike.length / 8, `Expected >=8x compression, got ${comp.length} / ${savLike.length}`);
  assert.deepEqual(decompressBytes(comp), savLike);

  // Quota eviction test with mock localStorage capped tightly
  const backing = new Map();
  let maxChars = Infinity;
  const totalChars = () => [...backing.entries()].reduce((s, [k, v]) => s + k.length + v.length, 0);
  const mockStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => {
      const sv = String(v);
      const prev = backing.has(k) ? backing.get(k).length + k.length : 0;
      const next = totalChars() - prev + k.length + sv.length;
      if (next > maxChars) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      backing.set(k, sv);
    },
    removeItem: (k) => backing.delete(k),
  };

  // Verify backward compatibility with legacy uncompressed base64 entry
  const legacyBytes = new Uint8Array([0x53, 0x4D, 0x41, 0x43, 0x00, 0x01, 0x02, 0x03]);
  const legacyB64 = btoa(String.fromCharCode(...legacyBytes));
  backing.set('smac_saves_v1:saves/legacy.sav', legacyB64);
  backing.set('smac_saves_v1:__index__', JSON.stringify({ 'saves/legacy.sav': { size: legacyBytes.length, updatedAt: 100 } }));

  const store = createLocalStorageSaveStore(mockStorage);
  assert.deepEqual(store.loadAll()['saves/legacy.sav'], legacyBytes);

  // Fill storage with 8 incompressible-ish autosaves near quota, then save a regular game
  const makeChunk = (tag, len) => {
    const out = new Uint8Array(len);
    let s = (tag * 2654435761) >>> 0;
    for (let i = 0; i < len; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      out[i] = s >>> 24;
    }
    return out;
  };
  for (const n of [1, 2, 3, 4, 5, 10, 20, 30]) {
    assert.equal(store.saveFile(`saves/auto/alpha centauri autosave ${n}.sav`, makeChunk(n, 2000)), true);
  }
  maxChars = totalChars() + 500; // Room for almost nothing extra

  const regularBytes = makeChunk(99, 2400);
  assert.equal(store.saveFile('saves/deirdre of the gaians, 2101.sav', regularBytes), true);
  const loaded = store.loadAll();
  assert.deepEqual(loaded['saves/deirdre of the gaians, 2101.sav'], regularBytes);
  assert.deepEqual(loaded['saves/legacy.sav'], legacyBytes, 'Must never evict regular saves');
  assert.ok(store.listSaves().some((s) => s.path === 'saves/deirdre of the gaians, 2101.sav'));
  assert.ok(store.listSaves().length < 10, 'Should have evicted at least one old autosave');

  // Verify autosave write does NOT evict regular saves when full
  const fullNow = totalChars();
  maxChars = fullNow + 10;
  assert.equal(store.saveFile('saves/auto/alpha centauri autosave 99.sav', makeChunk(123, 5000)), false);
  assert.deepEqual(store.loadAll()['saves/deirdre of the gaians, 2101.sav'], regularBytes);
});

test('openBrowserSaveStore uses IndexedDB, migrates legacy localStorage saves, and falls back cleanly', async () => {
  const createMockIndexedDB = () => {
    const dbs = new Map();
    const fireAsync = (fn) => queueMicrotask(fn);
    const stats = { readwriteTx: 0, puts: 0, deletes: 0 };
    return {
      stats,
      open(name) {
        const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        fireAsync(() => {
          let dbState = dbs.get(name);
          const isNew = !dbState;
          if (isNew) {
            dbState = { stores: new Map() };
            dbs.set(name, dbState);
          }
          const db = {
            objectStoreNames: { contains: (s) => dbState.stores.has(s) },
            createObjectStore(s) {
              if (!dbState.stores.has(s)) dbState.stores.set(s, new Map());
              return {};
            },
            transaction(s, mode) {
              if (mode === 'readwrite') stats.readwriteTx++;
              const storeMap = dbState.stores.get(s);
              const tx = { oncomplete: null, onerror: null, onabort: null };
              let doneScheduled = false;
              const done = () => {
                if (doneScheduled) return;
                doneScheduled = true;
                fireAsync(() => tx.oncomplete?.());
              };
              tx.objectStore = () => ({
                getAll() {
                  const r = { result: null, onsuccess: null, onerror: null };
                  fireAsync(() => {
                    r.result = [...storeMap.values()].map((v) => ({ ...v, bytes: new Uint8Array(v.bytes) }));
                    r.onsuccess?.();
                    done();
                  });
                  return r;
                },
                put(rec) {
                  stats.puts++;
                  storeMap.set(rec.path, { ...rec, bytes: new Uint8Array(rec.bytes) });
                  done();
                  return {};
                },
                delete(key) {
                  stats.deletes++;
                  storeMap.delete(key);
                  done();
                  return {};
                },
              });
              return tx;
            },
          };
          req.result = db;
          if (isNew && req.onupgradeneeded) req.onupgradeneeded();
          req.onsuccess?.();
        });
        return req;
      },
    };
  };

  // Seed legacy localStorage with an autosave, a regular save, and INI
  const lsMap = new Map();
  const mockLs = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };
  const legacyStore = createLocalStorageSaveStore(mockLs);
  const autoBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const regBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
  const iniBytes = new TextEncoder().encode('[Alpha Centauri]\r\nVideo Mode=1024\r\n');
  legacyStore.saveFile('saves/auto/alpha centauri autosave 1.sav', autoBytes);
  legacyStore.saveFile('saves/my regular.sav', regBytes);
  legacyStore.saveFile('alpha centauri.ini', iniBytes);

  const mockIdb = createMockIndexedDB();
  const store1 = await openBrowserSaveStore({ indexedDB: mockIdb, localStorage: mockLs });
  assert.equal(store1.backend, 'indexeddb');
  assert.deepEqual(store1.loadAll()['saves/my regular.sav'], regBytes);
  assert.deepEqual(store1.loadAll()['saves/auto/alpha centauri autosave 1.sav'], autoBytes);
  assert.deepEqual(store1.loadAll()['alpha centauri.ini'], iniBytes);
  // Migrated .sav keys should be cleared from localStorage to free quota
  assert.equal(mockLs.getItem('smac_saves_v1:saves/my regular.sav'), null);
  assert.equal(mockLs.getItem('smac_saves_v1:saves/auto/alpha centauri autosave 1.sav'), null);

  // Rapid burst writes (20 consecutive INI updates + a large regular save + delete) must coalesce into 1 tx
  const txBefore = mockIdb.stats.readwriteTx;
  const putsBefore = mockIdb.stats.puts;
  let lastIniBytes = null;
  for (let i = 0; i < 20; i++) {
    lastIniBytes = new TextEncoder().encode(`[Alpha Centauri]\r\nVideo Mode=1024\r\nTick=${i}\r\n`);
    assert.equal(store1.saveFile('alpha centauri.ini', lastIniBytes), true);
  }
  const bigSave = new Uint8Array(300 * 1024);
  bigSave.fill(0x5A);
  bigSave[0] = 0x42;
  bigSave[bigSave.length - 1] = 0x99;
  assert.equal(store1.saveFile('saves/turn 120.sav', bigSave), true);
  assert.equal(store1.deleteFile('saves/auto/alpha centauri autosave 1.sav'), true);
  await store1.flush();
  assert.equal(mockIdb.stats.readwriteTx - txBefore, 1, 'Expected burst writes to coalesce into 1 readwrite transaction');
  assert.equal(mockIdb.stats.puts - putsBefore, 2, 'Expected 20 INI puts + 1 save put to coalesce into 2 puts');

  // Reopen in a fresh store instance simulating page reload
  const store2 = await openBrowserSaveStore({ indexedDB: mockIdb, localStorage: mockLs });
  assert.equal(store2.backend, 'indexeddb');
  const reloaded = store2.loadAll();
  assert.deepEqual(reloaded['saves/my regular.sav'], regBytes);
  assert.deepEqual(reloaded['saves/turn 120.sav'], bigSave);
  assert.deepEqual(reloaded['alpha centauri.ini'], lastIniBytes);
  assert.equal(reloaded['saves/auto/alpha centauri autosave 1.sav'], undefined);
  assert.equal(store2.listSaves().length, 2);

  // Fallback to localStorage when indexedDB is unavailable
  const fallback = await openBrowserSaveStore({ indexedDB: undefined, localStorage: mockLs });
  assert.equal(fallback.backend, 'localStorage');
});

test('Win32Runtime MapVirtualKeyA returns 0 for non-char keys and preserves fast-tap Ctrl+S modifier state', () => {
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'MapVirtualKeyA', canonicalName: 'MapVirtualKeyA', thunkVa: 0x00010000 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'PeekMessageA', canonicalName: 'PeekMessageA', thunkVa: 0x00010004 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'GetKeyState', canonicalName: 'GetKeyState', thunkVa: 0x00010008 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'GetAsyncKeyState', canonicalName: 'GetAsyncKeyState', thunkVa: 0x0001000C },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({ memory, pe: fakePe });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  // MAPVK_VK_TO_CHAR (uMapType = 2): non-character keys return 0
  for (const vk of [0x10, 0x11, 0x12, 0x21, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x70, 0x7B]) {
    assert.equal(callStd(0x00010000, [vk, 2]), 0, `Expected MapVirtualKeyA(0x${vk.toString(16)}, 2) === 0`);
  }
  // Character keys return expected character codes
  assert.equal(callStd(0x00010000, [0x53, 2]), 0x53); // 'S'
  assert.equal(callStd(0x00010000, [0x30, 2]), 0x30); // '0'
  assert.equal(callStd(0x00010000, [0x0D, 2]), 0x0D); // Enter
  assert.equal(callStd(0x00010000, [0xBC, 2]), 0x2C); // ','
  assert.equal(callStd(0x00010000, [0x65, 2]), 0x35); // Numpad 5 -> '5'

  // Fast-tap Ctrl+S queued completely before any PeekMessageA runs
  rt.syncModifiers(false, true, false);
  rt.pushKey(0x11, true);
  rt.pushKey(0x53, true);
  rt.pushMessage(WM.CHAR, 0x13, 1);
  rt.syncModifiers(false, true, false);
  rt.pushKey(0x53, false);
  rt.syncModifiers(false, false, false);
  rt.pushKey(0x11, false);

  // Live async state reflects physical release, queued GetKeyState still sees Ctrl pressed
  assert.equal(callStd(0x0001000C, [0x11]), 0);
  assert.equal(callStd(0x00010008, [0x11]), 0xFFFF8000);

  const lpMsg = rt.alloc(32, 4);
  const nextMsg = () => {
    assert.equal(callStd(0x00010004, [lpMsg, 0, 0, 0, 1]), 1);
    return {
      msg: rt.dv.getUint32(lpMsg + 4, true),
      wp: rt.dv.getUint32(lpMsg + 8, true),
    };
  };

  assert.deepEqual(nextMsg(), { msg: WM.KEYDOWN, wp: 0x11 });
  assert.equal(callStd(0x00010008, [0x11]), 0xFFFF8000);
  // Strict WM_CHAR peek must NOT steal WM_CHAR(0x13) past queued WM_KEYDOWN(0x53)
  assert.equal(callStd(0x00010004, [lpMsg, 0, WM.CHAR, WM.CHAR, 1]), 0);
  assert.deepEqual(nextMsg(), { msg: WM.KEYDOWN, wp: 0x53 });
  assert.equal(callStd(0x00010008, [0x11]), 0xFFFF8000);
  // Once WM_KEYDOWN(0x53) is dequeued, strict WM_CHAR peek returns WM_CHAR(0x13) with Ctrl still down
  assert.equal(callStd(0x00010004, [lpMsg, 0, WM.CHAR, WM.CHAR, 1]), 1);
  assert.equal(rt.dv.getUint32(lpMsg + 4, true), WM.CHAR);
  assert.equal(rt.dv.getUint32(lpMsg + 8, true), 0x13);
  assert.equal(callStd(0x00010008, [0x11]), 0xFFFF8000);
  assert.deepEqual(nextMsg(), { msg: WM.KEYUP, wp: 0x53 });
  assert.equal(callStd(0x00010008, [0x11]), 0xFFFF8000);
  assert.deepEqual(nextMsg(), { msg: WM.KEYUP, wp: 0x11 });
  assert.equal(callStd(0x00010008, [0x11]), 0);
});

test('Win32Runtime CreateFileA and WritePrivateProfileStringA inside subdirectories do not corrupt vfsDirs or INI rel paths', () => {
  const writes = [];
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'SetCurrentDirectoryA', canonicalName: 'SetCurrentDirectoryA', thunkVa: 0x00010000 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CreateFileA', canonicalName: 'CreateFileA', thunkVa: 0x00010004 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'CloseHandle', canonicalName: 'CloseHandle', thunkVa: 0x00010008 },
      { dll: 'KERNEL32.dll', canonicalDll: 'KERNEL32.dll', name: 'WritePrivateProfileStringA', canonicalName: 'WritePrivateProfileStringA', thunkVa: 0x0001000C },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'CreateWindowExA', canonicalName: 'CreateWindowExA', thunkVa: 0x00010010 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'DlgDirListA', canonicalName: 'DlgDirListA', thunkVa: 0x00010014 },
      { dll: 'USER32.dll', canonicalDll: 'USER32.dll', name: 'SendMessageA', canonicalName: 'SendMessageA', thunkVa: 0x00010018 },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({
    memory,
    pe: fakePe,
    onVfsWrite: (rel) => writes.push(rel),
  });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  assert.equal(callStd(0x00010000, [rt.allocCString('saves')]), 1);

  // Create relative file inside C:\SMAC\saves -> must NOT register saves/saves dir
  const hFile = callStd(0x00010004, [rt.allocCString('regular.sav'), 0x40000000, 0, 0, 2, 0x80, 0]);
  assert.ok(hFile && hFile !== 0xFFFFFFFF);
  assert.equal(callStd(0x00010008, [hFile]), 1);
  assert.equal(rt.vfs.get('regular.sav')?.rel, 'saves/regular.sav');
  assert.equal(rt.vfsDirs.has('saves/saves'), false);

  const hMain = callStd(0x00010010, [0, rt.allocCString('MainWnd'), rt.allocCString('SMAC'), 0, 0, 0, 1024, 768, 0, 0, 0, 0]);
  const hLB = callStd(0x00010010, [0, rt.allocCString('LISTBOX'), rt.allocCString(''), 0x40000040, 0, 0, 0, 0, hMain, 1, 0, 0]);
  assert.equal(callStd(0x00010014, [hMain, rt.allocCString('.'), 1, 0, 0x8010]), 1);
  const count = callStd(0x00010018, [hLB, 0x018B, 0, 0]);
  const items = [];
  const txtBuf = rt.alloc(260, 4);
  for (let i = 0; i < count; i++) {
    callStd(0x00010018, [hLB, 0x0189, i, txtBuf]);
    items.push(rt.readCString(txtBuf, 260));
  }
  assert.deepEqual(items, ['[..]', '[auto]']);

  // Writing Alpha Centauri.ini while cwd = C:\SMAC\saves keeps root rel path
  assert.equal(
    callStd(0x0001000C, [
      rt.allocCString('Alpha Centauri'),
      rt.allocCString('Latest Save'),
      rt.allocCString('C:\\SMAC\\saves\\regular'),
      rt.allocCString('.\\Alpha Centauri.Ini'),
    ]),
    1,
  );
  assert.equal(rt.vfs.get('alpha centauri.ini')?.rel, 'alpha centauri.ini');
  assert.equal(writes[writes.length - 1], 'alpha centauri.ini');
});

test('Win32Runtime CreateDIBSection keeps bmiColors private and never clobbers rt.ddPalette', () => {
  const fakePe = {
    imageBase: 0x400000,
    sizeOfImage: 0x10000,
    imports: [
      { dll: 'GDI32.dll', canonicalDll: 'GDI32.dll', name: 'CreateCompatibleDC', canonicalName: 'CreateCompatibleDC', thunkVa: 0x00010000 },
      { dll: 'GDI32.dll', canonicalDll: 'GDI32.dll', name: 'CreateDIBSection', canonicalName: 'CreateDIBSection', thunkVa: 0x00010004 },
      { dll: 'GDI32.dll', canonicalDll: 'GDI32.dll', name: 'SelectObject', canonicalName: 'SelectObject', thunkVa: 0x00010008 },
      { dll: 'GDI32.dll', canonicalDll: 'GDI32.dll', name: 'SetDIBColorTable', canonicalName: 'SetDIBColorTable', thunkVa: 0x0001000C },
      { dll: 'GDI32.dll', canonicalDll: 'GDI32.dll', name: 'CreatePalette', canonicalName: 'CreatePalette', thunkVa: 0x00010010 },
    ],
  };
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1024 });
  const rt = new Win32Runtime({ memory, pe: fakePe });
  const callStd = (thunk, args) => {
    const esp = 0x003F0000;
    rt.dv.setUint32(esp, 0x00401000, true);
    args.forEach((a, idx) => rt.dv.setUint32(esp + 4 + idx * 4, a >>> 0, true));
    rt.setReg(CPU_OFF.ESP, esp);
    rt.dispatchThunk(thunk);
    return rt.getReg(CPU_OFF.EAX);
  };

  rt.ddDisplayWidth = 1024;
  rt.ddDisplayHeight = 768;

  // Initialize display palette via CreatePalette (entry 0 black, entry 255 white)
  const logPal = rt.alloc(4 + 256 * 4, 4);
  rt.dv.setUint16(logPal + 0, 0x0300, true);
  rt.dv.setUint16(logPal + 2, 256, true);
  rt.u8[logPal + 4 + 0] = 0; rt.u8[logPal + 4 + 1] = 0; rt.u8[logPal + 4 + 2] = 0;
  rt.u8[logPal + 4 + 10 * 4 + 0] = 172; rt.u8[logPal + 4 + 10 * 4 + 1] = 129; rt.u8[logPal + 4 + 10 * 4 + 2] = 81;
  rt.u8[logPal + 4 + 255 * 4 + 0] = 255; rt.u8[logPal + 4 + 255 * 4 + 1] = 255; rt.u8[logPal + 4 + 255 * 4 + 2] = 255;
  callStd(0x00010010, [logPal]);
  rt.paletteDirty = false;
  const palSnapshot = new Uint8Array(rt.ddPalette);
  const verBefore = rt.paletteVersion;

  // Create a full-screen 1024x768 8-bit DIB with SMAC-style offscreen bmiColors:
  // index 0 = bright orange-red (247, 66, 0), index 255 = pure blue (0, 0, 255)
  const bmi = rt.alloc(40 + 256 * 4, 4);
  rt.dv.setUint32(bmi + 0, 40, true);
  rt.dv.setInt32(bmi + 4, 1024, true);
  rt.dv.setInt32(bmi + 8, -768, true);
  rt.dv.setUint16(bmi + 12, 1, true);
  rt.dv.setUint16(bmi + 14, 8, true);
  rt.dv.setUint32(bmi + 32, 256, true);
  // RGBQUAD layout: B, G, R, Reserved
  rt.u8[bmi + 40 + 0] = 0; rt.u8[bmi + 40 + 1] = 66; rt.u8[bmi + 40 + 2] = 247;
  rt.u8[bmi + 40 + 255 * 4 + 0] = 255; rt.u8[bmi + 40 + 255 * 4 + 1] = 0; rt.u8[bmi + 40 + 255 * 4 + 2] = 0;
  const ppvBits = rt.alloc(4, 4);
  const hDc = callStd(0x00010000, [0]);
  const hDib = callStd(0x00010004, [hDc, bmi, 0, ppvBits, 0, 0]);
  assert.ok(hDib);

  // Display palette must remain untouched and clean
  assert.deepEqual(rt.ddPalette, palSnapshot);
  assert.equal(rt.paletteDirty, false);
  assert.equal(rt.paletteVersion, verBefore);

  // DIB's own color table still carries its embedded bmiColors
  const dibObj = rt.gdiObjects.get(hDib);
  assert.deepEqual([...dibObj.paletteRGBA.subarray(0, 4)], [247, 66, 0, 255]);
  assert.deepEqual([...dibObj.paletteRGBA.subarray(255 * 4, 255 * 4 + 4)], [0, 0, 255, 255]);

  // DIB_PAL_COLORS (iUsage = 1) with biClrUsed = 2 reads 16-bit palette indices from rt.ddPalette
  const palBmi = rt.alloc(40 + 4, 4);
  rt.dv.setUint32(palBmi + 0, 40, true);
  rt.dv.setInt32(palBmi + 4, 1024, true);
  rt.dv.setInt32(palBmi + 8, -768, true);
  rt.dv.setUint16(palBmi + 12, 1, true);
  rt.dv.setUint16(palBmi + 14, 8, true);
  rt.dv.setUint32(palBmi + 32, 2, true);
  rt.dv.setUint16(palBmi + 40, 10, true);
  rt.dv.setUint16(palBmi + 42, 255, true);
  const hPalDib = callStd(0x00010004, [hDc, palBmi, 1, ppvBits, 0, 0]);
  const palDibObj = rt.gdiObjects.get(hPalDib);
  assert.deepEqual([...palDibObj.paletteRGBA.subarray(0, 4)], [172, 129, 81, 255]);
  assert.deepEqual([...palDibObj.paletteRGBA.subarray(4, 8)], [255, 255, 255, 255]);
  assert.equal(palDibObj.paletteRGBA[2 * 4 + 3], 255);
  assert.deepEqual(rt.ddPalette, palSnapshot);
  assert.equal(rt.paletteDirty, false);

  // Explicit SetDIBColorTable on a full-screen DIB still updates rt.ddPalette and marks it dirty
  callStd(0x00010008, [hDc, hDib]);
  const newColors = rt.alloc(4, 4);
  rt.u8[newColors + 0] = 33; rt.u8[newColors + 1] = 44; rt.u8[newColors + 2] = 55;
  callStd(0x0001000C, [hDc, 10, 1, newColors]);
  assert.deepEqual([...rt.ddPalette.subarray(10 * 4, 10 * 4 + 4)], [55, 44, 33, 255]);
  assert.equal(rt.paletteDirty, true);
});


