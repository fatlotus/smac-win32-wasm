#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CPU_STATUS, createSmacSession, decodeInstruction } from '../src/index.js';

const DEFAULT_GAME_DIR = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const gameDir = args.dir || DEFAULT_GAME_DIR;
const exeName = args.exe || 'terran.exe';
const useDD = Number(args.dd ?? 0);
const maxFrames = Number(args.frames ?? 10);
const maxBlocks = Number(args.budget ?? 5000000);
const saveFrames = args.save !== '0';

// Pure-Node zlib PNG writer
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xEDB88320 : 0);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePNG(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0; // filter none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, rowStart + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function frameToRGBA(frame, memU8) {
  const { fbPtr, width, height, bpp, pitch, paletteRGBA, topDown = true } = frame;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : (height - 1 - y);
    const sOff = fbPtr + srcRow * pitch;
    for (let x = 0; x < width; x++) {
      const dOff = (y * width + x) * 4;
      if (bpp === 8) {
        const idx = memU8[sOff + x] * 4;
        rgba[dOff + 0] = paletteRGBA[idx + 0];
        rgba[dOff + 1] = paletteRGBA[idx + 1];
        rgba[dOff + 2] = paletteRGBA[idx + 2];
        rgba[dOff + 3] = 255;
      } else if (bpp === 16) {
        const v = memU8[sOff + x * 2] | (memU8[sOff + x * 2 + 1] << 8);
        rgba[dOff + 0] = ((v >> 11) & 0x1F) * 255 / 31;
        rgba[dOff + 1] = ((v >> 5) & 0x3F) * 255 / 63;
        rgba[dOff + 2] = (v & 0x1F) * 255 / 31;
        rgba[dOff + 3] = 255;
      } else {
        rgba[dOff + 0] = memU8[sOff + x * 4 + 2];
        rgba[dOff + 1] = memU8[sOff + x * 4 + 1];
        rgba[dOff + 2] = memU8[sOff + x * 4 + 0];
        rgba[dOff + 3] = 255;
      }
    }
  }
  return rgba;
}

// Build case-insensitive index of all files in gameDir
function buildDiskIndex(rootDir) {
  const byRel = new Map();
  const byBase = new Map();
  const walk = (dir, relPrefix = '') => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name.toLowerCase() === 'movies') continue; // skip large videos during boot probe
        walk(full, rel);
      } else {
        byRel.set(rel.toLowerCase(), full);
        const base = ent.name.toLowerCase();
        if (!byBase.has(base)) byBase.set(base, full);
      }
    }
  };
  walk(rootDir);
  return { byRel, byBase };
}

const exePath = path.join(gameDir, exeName);
if (!fs.existsSync(exePath)) {
  console.error(`Missing executable: ${exePath}`);
  process.exit(1);
}

const diskIndex = buildDiskIndex(gameDir);
console.log(`Indexed ${diskIndex.byRel.size} game files from ${gameDir}`);

const fsProvider = {
  readFile(winPath) {
    const cleaned = (winPath || '')
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:\/*/, '')
      .replace(/^smac\//i, '')
      .replace(/^\.\//, '')
      .toLowerCase();
    const base = path.posix.basename(cleaned);
    const full = diskIndex.byRel.get(cleaned) || diskIndex.byBase.get(base);
    if (!full) return null;
    try {
      return new Uint8Array(fs.readFileSync(full));
    } catch {
      return null;
    }
  },
  listFiles() {
    const out = [];
    for (const [rel, full] of diskIndex.byRel.entries()) {
      try {
        const st = fs.statSync(full);
        out.push({ path: rel, name: path.basename(full), size: st.size });
      } catch {
        // ignore unreadable entries
      }
    }
    return out;
  },
};

const iniOverride = `[Alpha Centauri]
DirectDraw=${useDD}
ds3d=0
eax=0
Video Mode=1024
DisableOpeningMovie=1
`;

const peBytes = new Uint8Array(fs.readFileSync(exePath));
let savedCount = 0;

const session = await createSmacSession(peBytes, {
  useJit: true,
  maxRegionBlocks: Number(args.regionBlocks ?? 192),
  fsProvider,
  vfsFiles: { 'Alpha Centauri.ini': iniOverride },
  onDebugPrint: (msg) => console.log(`[DBG] ${msg}`),
  onPresent: (frame, memU8) => {
    if (saveFrames && savedCount < 12) {
      const rgba = frameToRGBA(frame, memU8);
      const outPath = `/tmp/smac_frame_${savedCount}.png`;
      fs.writeFileSync(outPath, encodePNG(frame.width, frame.height, rgba));
      console.log(`[FRAME ${frame.frameCount}] ${frame.width}x${frame.height}x${frame.bpp} -> ${outPath}`);
      savedCount++;
    }
  },
});

const rep = session.transpiled.compatReport;
const missingImports = session.transpiled.pe.imports.filter((i) => i.supportStatus === 'missing');
console.log(`PE ${exeName}: entry=0x${session.transpiled.pe.entryPointVa.toString(16)} base=0x${session.transpiled.pe.imageBase.toString(16)} sizeOfImage=0x${session.transpiled.pe.sizeOfImage.toString(16)}`);
console.log(`Imports: total=${rep.totalImports} implemented=${rep.implemented} stubbed=${rep.stubbed} missing=${rep.missing} (${rep.coveragePct}%)`);
if (missingImports.length) {
  console.log('Missing imports:', missingImports.map((m) => `${m.dll}!${m.name}`).join(', '));
}

const tStart = Date.now();
let status = CPU_STATUS.RUNNING;
for (let f = 0; f < maxFrames; f++) {
  status = session.runFrame(maxBlocks);
  const r = session.getRegisters();
  console.log(`[SLICE ${f}] status=${status} eip=0x${r.eip.toString(16)} blocks=${r.blocksExecuted} insts=${r.instsExecuted} frames=${session.runtime.frameCount} regions=${session.jitEngine.stats.compiledRegions}`);
  if (status !== CPU_STATUS.YIELD_FRAME && status !== CPU_STATUS.RUNNING) break;
}
const elapsed = ((Date.now() - tStart) / 1000).toFixed(2);
const regs = session.getRegisters();
const statusNames = ['RUNNING', 'YIELD_FRAME', 'HALTED', 'UNMAPPED_EIP', 'UNIMPLEMENTED_OP', 'CALLBACK_DONE'];
console.log(`\n=== RESULT (${elapsed}s) ===`);
console.log(`STATUS=${status} (${statusNames[status] || '?'}) EIP=0x${regs.eip.toString(16)} FAULT_VA=0x${regs.lastFaultVa.toString(16)} EXIT=0x${regs.exitCode.toString(16)}`);
console.log(`REGS: EAX=0x${regs.eax.toString(16)} ECX=0x${regs.ecx.toString(16)} EDX=0x${regs.edx.toString(16)} EBX=0x${regs.ebx.toString(16)} ESP=0x${regs.esp.toString(16)} EBP=0x${regs.ebp.toString(16)} ESI=0x${regs.esi.toString(16)} EDI=0x${regs.edi.toString(16)} EFLAGS=0x${regs.eflags.toString(16)}`);
console.log('JIT STATS:', session.jitEngine.stats);

if (status === CPU_STATUS.UNIMPLEMENTED_OP || status === CPU_STATUS.UNMAPPED_EIP || status === CPU_STATUS.HALTED) {
  const mem = session.getMemoryU8();
  const va = regs.lastFaultVa || regs.eip;
  if (va + 16 < mem.length) {
    const bytesHex = [...mem.subarray(va, va + 16)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const insn = decodeInstruction(mem, va, session.transpiled.pe.importsByIatVa);
    console.log(`FAULT @ 0x${va.toString(16)}: [${bytesHex}] -> ${insn.text} (op=${insn.op}, len=${insn.len})`);
  }
}

console.log('\n=== LAST 40 IMPORTANT WIN32 CALLS ===');
for (const c of session.runtime.importantTrace.slice(-40)) {
  console.log(`  #${c.seq} ${c.dll}!${c.name}(${c.args.join(', ')}) => ${c.ret}`);
}

console.log('\n=== LAST 20 ALL WIN32 CALLS ===');
for (const c of session.runtime.trace.slice(-20)) {
  console.log(`  #${c.seq} ${c.dll}!${c.name}(${c.args.join(', ')}) => ${c.ret}`);
}

if (session.runtime.debugLogs.length) {
  console.log('\n=== DEBUG LOGS / MESSAGEBOXES ===');
  for (const l of session.runtime.debugLogs.slice(-30)) console.log(' ', l);
}

console.log('\n=== UNIMPLEMENTED HANDLERS HIT ===');
for (const [key, count] of session.runtime.apiCounts.entries()) {
  const [dll, name] = key.split('!');
  const isMissing = missingImports.some((m) => m.dll === dll && m.name === name);
  if (isMissing) console.log(`  MISSING HIT: ${key} x${count}`);
}
