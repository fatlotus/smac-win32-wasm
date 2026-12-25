#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  buildPrecompiledBundles,
  createSmacSession,
  CPU_STATUS,
  SMAC_PLAY_MOVIE_VA,
} from '../src/index.js';

const DEFAULT_GAME_DIR = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri";
const DEFAULT_OUT_DIR = '/tmp/smac_cf_stage/wasm';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const gameDir = path.resolve(args.src || DEFAULT_GAME_DIR);
const outDir = path.resolve(args.out || DEFAULT_OUT_DIR);
const maxPrologues = Number(args.maxPrologues || 50000);
const maxTotalRawBytes = Number(args.maxTotalRawBytes || 108 * 1024 * 1024);

function buildFsIndex(rootDir) {
  const byRel = new Map();
  const byBase = new Map();
  const fileList = [];
  const skip = new Set(['movies', 'fx', 'fx_old', 'voices', 'color blind palette', 'alternative art']);
  const walk = (d, pref = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      const rel = pref ? `${pref}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (skip.has(e.name.toLowerCase())) continue;
        walk(full, rel);
      } else if (e.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        const relLow = rel.toLowerCase();
        byRel.set(relLow, full);
        if (!byBase.has(e.name.toLowerCase())) byBase.set(e.name.toLowerCase(), full);
        fileList.push({ path: relLow, name: e.name, size });
      }
    }
  };
  walk(rootDir);
  return { byRel, byBase, fileList };
}

async function collectHotSeeds(peBytes) {
  const { byRel, byBase, fileList } = buildFsIndex(gameDir);
  const maxRegionBlocks = Number(args.maxRegionBlocks || 768);
  const session = await createSmacSession(peBytes, {
    useJit: true,
    maxRegionBlocks,
    traceEnabled: false,
    onPlayMovie: () => {},
    fsProvider: {
      readFile(winPath) {
        const cleaned = (winPath || '')
          .replace(/\\/g, '/')
          .replace(/^[A-Za-z]:\/*/, '')
          .replace(/^smac\//i, '')
          .replace(/^\.\//, '')
          .toLowerCase();
        const full = byRel.get(cleaned) || byBase.get(path.posix.basename(cleaned));
        if (!full) return null;
        try {
          return new Uint8Array(fs.readFileSync(full));
        } catch {
          return null;
        }
      },
      listFiles() {
        return fileList;
      },
    },
    vfsFiles: {
      'Alpha Centauri.ini': '[Alpha Centauri]\nDirectDraw=1\nds3d=0\neax=0\nVideo Mode=1024\nDisableOpeningMovie=0\n',
    },
  });

  // Boot through Main Menu -> Quick Start -> Planetfall -> click OK / open map
  const runSteps = (maxSteps, budget, stopPred) => {
    for (let i = 0; i < maxSteps; i++) {
      const st = session.runFrame(budget);
      if (st === CPU_STATUS.HALTED || st === CPU_STATUS.UNMAPPED_EIP || st === CPU_STATUS.UNIMPLEMENTED_OP) break;
      if (stopPred && stopPred()) break;
    }
  };

  // Phase 1: Main Menu
  for (let i = 0; i < 300 && session.runtime.frameCount < 14; i++) {
    session.runtime.startTimeMs -= 20;
    for (const t of session.runtime.timers) t.lastFired = (t.lastFired || 0) - 20;
    for (const m of session.runtime.mmTimers.values()) m.lastFired = (m.lastFired || 0) - 20;
    const st = session.runFrame(8000000);
    if (st === CPU_STATUS.HALTED || st === CPU_STATUS.UNMAPPED_EIP || st === CPU_STATUS.UNIMPLEMENTED_OP) break;
  }
  runSteps(8, 2000000);
  console.log(`  [phase 1 menu] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  const advance = (steps, msPerStep = 25, budget = 3000000) => {
    for (let i = 0; i < steps; i++) {
      session.runtime.startTimeMs -= msPerStep;
      for (const t of session.runtime.timers) t.lastFired = (t.lastFired || 0) - msPerStep;
      for (const m of session.runtime.mmTimers.values()) m.lastFired = (m.lastFired || 0) - msPerStep;
      const st = session.runFrame(budget);
      if (st === CPU_STATUS.HALTED || st === CPU_STATUS.UNMAPPED_EIP || st === CPU_STATUS.UNIMPLEMENTED_OP) break;
    }
  };

  // Phase 2: Quick Start -> PLANETFALL!
  session.runtime.pushMouseMove(825, 355, 0);
  advance(4, 20, 2000000);
  session.runtime.pushMouseButton(0, true, 825, 355);
  advance(2, 20, 2000000);
  session.runtime.pushMouseButton(0, false, 825, 355);
  for (let i = 0; i < 200 && session.runtime.frameCount < 24; i++) advance(1, 20, 10000000);
  console.log(`  [phase 2 planetfall] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Phase 3: Dismiss PLANETFALL! -> colony pod landing -> Base Name -> Tour -> live map
  session.runtime.pushKey(0x0D, true);
  session.runtime.pushMessage(0x0102, 0x0D, 1);
  session.runtime.pushKey(0x0D, false);
  advance(140, 40, 3000000);
  session.runtime.pushMouseMove(500, 333, 0);
  session.runtime.pushMouseButton(0, true, 500, 333);
  advance(2, 20, 2000000);
  session.runtime.pushMouseButton(0, false, 500, 333);
  advance(40, 30, 3000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(18, 30, 3000000);
  console.log(`  [phase 3 post-dismiss] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Idle soak with 16ms timer steps so SMAC finishes crossing fc=22 -> live map
  advance(40, 16, 2000000);
  console.log(`  [phase 3b soak] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Phase 4: Interactive hotspots (10-point mouse sweep, click, Escape, right-click, wheel zoom, MENU, B/Enter, F1)
  const sweepPts = [
    [160, 260], [260, 300], [375, 315], [500, 300], [625, 330],
    [720, 300], [820, 280], [280, 560], [450, 560], [640, 560],
  ];
  for (const [sx, sy] of sweepPts) {
    session.runtime.pushMouseMove(sx, sy, 0);
    advance(2, 16, 2000000);
  }
  console.log(`  [phase 4a sweep] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Left-click center map + advance -> Escape
  session.runtime.pushMouseMove(512, 300, 0);
  session.runtime.pushMouseButton(0, true, 512, 300);
  session.runtime.pushMouseButton(0, false, 512, 300);
  advance(25, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(20, 16, 2000000);
  console.log(`  [phase 4b click] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Right-click context menu + advance -> Escape
  session.runtime.pushMouseButton(2, true, 512, 300);
  session.runtime.pushMouseButton(2, false, 512, 300);
  advance(25, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(15, 16, 2000000);
  console.log(`  [phase 4c rclick] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Wheel zoom in / out
  session.runtime.pushMouseWheel(120, 512, 300, 0);
  advance(15, 16, 2000000);
  session.runtime.pushMouseWheel(-120, 512, 300, 0);
  advance(15, 16, 2000000);
  console.log(`  [phase 4d wheel] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // MENU button + Escape
  session.runtime.pushMouseMove(128, 560, 0);
  session.runtime.pushMouseButton(0, true, 128, 560);
  session.runtime.pushMouseButton(0, false, 128, 560);
  advance(15, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(15, 16, 2000000);
  console.log(`  [phase 4e menu] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Press B (found base with colony pod) -> Enter (accept name) -> Escape (close base screen)
  session.runtime.pushKey(0x42, true);
  session.runtime.pushMessage(0x0102, 0x62, 1);
  session.runtime.pushKey(0x42, false);
  advance(20, 16, 2000000);
  session.runtime.pushKey(0x0D, true);
  session.runtime.pushMessage(0x0102, 0x0D, 1);
  session.runtime.pushKey(0x0D, false);
  advance(25, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(15, 16, 2000000);
  console.log(`  [phase 4f base] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Click center (512, 384) to select unit/base -> Escape
  session.runtime.pushMouseMove(512, 384, 0);
  session.runtime.pushMouseButton(0, true, 512, 384);
  session.runtime.pushMouseButton(0, false, 512, 384);
  advance(15, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(10, 16, 2000000);
  console.log(`  [phase 4g select] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Press F1 (Datalinks / help) -> Escape
  session.runtime.pushKey(0x70, true);
  session.runtime.pushKey(0x70, false);
  advance(10, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(10, 16, 2000000);
  console.log(`  [phase 4h f1] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Phase 5: Post-fc=23 live-map gameplay (advances into fc=35+ to capture live UI & rendering)
  advance(30, 16, 2000000);
  console.log(`  [phase 5a live-idle] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // MENU + Escape
  session.runtime.pushMouseMove(128, 560, 0);
  session.runtime.pushMouseButton(0, true, 128, 560);
  session.runtime.pushMouseButton(0, false, 128, 560);
  advance(20, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(20, 16, 2000000);
  console.log(`  [phase 5b menu] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // F1 + Escape
  session.runtime.pushKey(0x70, true);
  session.runtime.pushKey(0x70, false);
  advance(20, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(20, 16, 2000000);
  console.log(`  [phase 5c f1] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Live-map mouse sweep + left-click + right-click + Escape
  for (const [sx, sy] of [[250, 280], [400, 320], [512, 300], [650, 340], [780, 280]]) {
    session.runtime.pushMouseMove(sx, sy, 0);
    advance(2, 16, 2000000);
  }
  session.runtime.pushMouseMove(512, 300, 0);
  session.runtime.pushMouseButton(0, true, 512, 300);
  session.runtime.pushMouseButton(0, false, 512, 300);
  advance(15, 16, 2000000);
  session.runtime.pushMouseButton(2, true, 512, 300);
  session.runtime.pushMouseButton(2, false, 512, 300);
  advance(15, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(10, 16, 2000000);
  console.log(`  [phase 5d map-clicks] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Live-map wheel zoom in/out
  session.runtime.pushMouseWheel(120, 512, 300, 0);
  advance(15, 16, 2000000);
  session.runtime.pushMouseWheel(-120, 512, 300, 0);
  advance(15, 16, 2000000);
  console.log(`  [phase 5e wheel] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Space / Enter + Escape
  session.runtime.pushKey(0x20, true);
  session.runtime.pushMessage(0x0102, 0x20, 1);
  session.runtime.pushKey(0x20, false);
  advance(10, 16, 2000000);
  session.runtime.pushKey(0x0D, true);
  session.runtime.pushMessage(0x0102, 0x0D, 1);
  session.runtime.pushKey(0x0D, false);
  advance(20, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(10, 16, 2000000);
  console.log(`  [phase 5f space-enter] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // Phase 6: Additional dialogs & multi-turn soak (Social Eng E, Design U, Tech F2, Base Ops F4, Projects F5, Save Ctrl+S, End Turns)
  for (const [label, vk, ch] of [
    ['social_E', 0x45, 0x65],
    ['design_U', 0x55, 0x75],
    ['tech_F2', 0x71, 0],
    ['status_F4', 0x73, 0],
    ['projects_F5', 0x74, 0],
  ]) {
    session.runtime.pushKey(vk, true);
    if (ch) session.runtime.pushMessage(0x0102, ch, 1);
    session.runtime.pushKey(vk, false);
    advance(25, 16, 2000000);
    session.runtime.pushKey(0x1B, true);
    session.runtime.pushMessage(0x0102, 0x1B, 1);
    session.runtime.pushKey(0x1B, false);
    advance(15, 16, 2000000);
    console.log(`  [phase 6 ${label}] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);
  }

  // Save dialog Ctrl+S -> Esc
  session.runtime.keyState[0x11] = 0x80;
  session.runtime.pushKey(0x53, true);
  session.runtime.pushMessage(0x0102, 0x13, 1);
  session.runtime.pushKey(0x53, false);
  session.runtime.keyState[0x11] = 0;
  advance(25, 16, 2000000);
  session.runtime.pushKey(0x1B, true);
  session.runtime.pushMessage(0x0102, 0x1B, 1);
  session.runtime.pushKey(0x1B, false);
  advance(15, 16, 2000000);
  console.log(`  [phase 6 save] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  // 5 End Turns (Ctrl+Enter)
  for (let turn = 1; turn <= 5; turn++) {
    session.runtime.keyState[0x11] = 0x80;
    session.runtime.pushKey(0x0D, true);
    session.runtime.pushMessage(0x0102, 0x0D, 1);
    session.runtime.pushKey(0x0D, false);
    session.runtime.keyState[0x11] = 0;
    advance(40, 20, 4000000);
  }
  console.log(`  [phase 6 turns] fc=${session.runtime.frameCount} regions=${session.jitEngine.regions.length}`);

  const seedEntryVas = session.jitEngine.regions
    .filter((r) => !r.isSelfMod && session.jitEngine.isExecutableVa(r.entryVa) && !session.jitEngine.isWritableExecVa(r.entryVa))
    .map((r) => r.entryVa >>> 0);
  console.log(`Captured ${seedEntryVas.length} hot entry VAs across ${session.runtime.frameCount} frames (hookCalls=${session.jitEngine.stats.hookCalls}, selfModCompiled=${session.jitEngine.stats.selfModRegionsCompiled}, selfModSteps=${session.jitEngine.stats.selfModSteps})`);
  return seedEntryVas;
}

async function main() {
  const exePath = path.join(gameDir, 'terran.exe');
  if (!fs.existsSync(exePath)) {
    throw new Error(`terran.exe not found at ${exePath}`);
  }
  const peBytes = new Uint8Array(fs.readFileSync(exePath));
  const seedEntryVas = await collectHotSeeds(peBytes);

  const maxRegionBlocks = Number(args.maxRegionBlocks || 768);
  console.log(`Building monolith disjoint SWPK bundle (maxPrologues=${maxPrologues})...`);
  const { shards, stats } = await buildPrecompiledBundles(peBytes, {
    seedEntryVas,
    hookVas: new Set([SMAC_PLAY_MOVIE_VA]),
    monolith: true,
    maxRegionBlocks,
    maxRawShardBytes: 12 * 1024 * 1024,
    maxTotalRawBytes,
    sweepPrologues: true,
    maxPrologues,
    validate: false,
  });

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const manifestBundles = [];
  for (let i = 0; i < shards.length; i++) {
    const raw = shards[i];
    const gz = zlib.gzipSync(raw, { level: 9 });
    const sha8 = crypto.createHash('sha256').update(gz).digest('hex').slice(0, 8);
    const file = `bundle_v2_${sha8}_${i}.swpk.gz`;
    fs.writeFileSync(path.join(outDir, file), gz);
    manifestBundles.push({ file, size: gz.length, rawSize: raw.length });
    console.log(`  wrote ${file}: ${(gz.length / 1e6).toFixed(2)} MB gz (${(raw.length / 1e6).toFixed(2)} MB raw)`);
  }

  const manifest = {
    version: 1,
    peSha256: stats.peSha256Hex,
    regionCount: stats.regionCount,
    blockCount: stats.blockCount,
    insnCount: stats.insnCount,
    totalRawBytes: stats.totalRawBytes,
    totalGzBytes: manifestBundles.reduce((s, b) => s + b.size, 0),
    dirCursorEnd: stats.dirCursorEnd,
    bundles: manifestBundles,
  };
  fs.writeFileSync(path.join(outDir, 'wasm_manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Done: ${stats.regionCount} regions, ${stats.blockCount} blocks, ${(manifest.totalGzBytes / 1e6).toFixed(2)} MB total gz -> ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
