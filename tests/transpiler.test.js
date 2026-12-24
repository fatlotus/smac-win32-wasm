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
  FPU_OFF,
  FPU_STATE_ADDR,
  buildPrecompiledBundles,
  compileCFGToWasm,
  createLocalStorageSaveStore,
  createPlayMovieHook,
  createSmacSession,
  decodeInstruction,
  drawBitmapText,
  execOneInstruction,
  execX87,
  initFpu,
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



