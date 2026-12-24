#!/usr/bin/env node
/**
 * Pack local SMAC installation files into sharded SMPK v1 gzipped archives
 * and generate the server-side challenge-response proof table.
 *
 * Output directory layout:
 *   <out>/auth/proof_table.json
 *   <out>/packs/terran_pe.bin.gz
 *   <out>/packs/core_0.smpk.gz, core_1.smpk.gz, ...
 *   <out>/packs/manifest.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { computeProofTable } from '../src/auth_protocol.js';
import { packFiles } from '../src/asset_pack.js';

const DEFAULT_SRC = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri";
const DEFAULT_OUT = '/tmp/smac_cf_stage';

const SKIP_DIRS = new Set([
  'movies',
  'fx',
  'fx_old',
  'voices',
  'color blind palette',
  'alternative art',
]);

const SKIP_FILES = new Set([
  'terranx.exe',
  'terranx.icd',
  'terran.icd',
  'unins000.exe',
  'unins000.dat',
  'goggame-1207658932.dll',
]);

const SKIP_EXTS = new Set(['.pdf', '.doc', '.hlp', '.exe', '.dll', '.icd']);

const TARGET_SHARD_RAW_BYTES = 14 * 1024 * 1024; // ~14 MiB raw per shard
const MAX_SHARD_GZ_BYTES = 15 * 1024 * 1024; // strictly < 15 MiB gzipped for Cloudflare KV

function parseArgs(argv) {
  let src = DEFAULT_SRC;
  let out = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--src' && i + 1 < argv.length) {
      src = argv[++i];
    } else if (arg.startsWith('--src=')) {
      src = arg.slice('--src='.length);
    } else if (arg === '--out' && i + 1 < argv.length) {
      out = argv[++i];
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { src: path.resolve(src), out: path.resolve(out) };
}

function shouldSkipFile(relPath, fileName) {
  const lowerRel = relPath.toLowerCase();
  const lowerName = fileName.toLowerCase();
  if (lowerRel === 'terran.exe') {
    return false;
  }
  if (SKIP_FILES.has(lowerName)) {
    return true;
  }
  const ext = path.extname(lowerName);
  if (SKIP_EXTS.has(ext)) {
    return true;
  }
  return false;
}

function collectFiles(rootDir) {
  const results = [];
  const walk = (dir, relPrefix = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        walk(fullPath, rel);
      } else if (ent.isFile()) {
        if (shouldSkipFile(rel, ent.name)) continue;
        results.push({ rel, fullPath });
      }
    }
  };
  walk(rootDir);
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

function writeShard(packsDir, index, shardEntries) {
  const file = `core_${index}.smpk.gz`;
  const rawPack = packFiles(shardEntries);
  const gzPack = gzipSync(rawPack, { level: 9 });
  if (gzPack.length >= MAX_SHARD_GZ_BYTES) {
    throw new Error(
      `Shard ${file} exceeds 15 MiB gzipped limit (${gzPack.length} >= ${MAX_SHARD_GZ_BYTES})`,
    );
  }
  fs.writeFileSync(path.join(packsDir, file), gzPack);
  return {
    file,
    count: shardEntries.length,
    size: gzPack.length,
    rawSize: rawPack.length,
  };
}

async function main() {
  const { src, out } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
    throw new Error(`Source directory does not exist: ${src}`);
  }

  const authDir = path.join(out, 'auth');
  const packsDir = path.join(out, 'packs');
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(packsDir, { recursive: true });

  // Remove any stale core shards from previous runs.
  for (const existing of fs.readdirSync(packsDir)) {
    if (/^core_\d+\.smpk\.gz$/.test(existing)) {
      fs.unlinkSync(path.join(packsDir, existing));
    }
  }

  const allFiles = collectFiles(src);
  const peItem = allFiles.find((f) => f.rel.toLowerCase() === 'terran.exe');
  if (!peItem) {
    throw new Error(`terran.exe not found in ${src}`);
  }

  const terranExeBytes = new Uint8Array(fs.readFileSync(peItem.fullPath));
  const proofTable = await computeProofTable(terranExeBytes);
  fs.writeFileSync(
    path.join(authDir, 'proof_table.json'),
    JSON.stringify(proofTable, null, 2) + '\n',
  );

  const peGz = gzipSync(terranExeBytes, { level: 9 });
  if (peGz.length >= MAX_SHARD_GZ_BYTES) {
    throw new Error(`terran_pe.bin.gz exceeds 15 MiB gzipped limit (${peGz.length})`);
  }
  fs.writeFileSync(path.join(packsDir, 'terran_pe.bin.gz'), peGz);

  const runtimeItems = allFiles.filter((f) => f !== peItem);
  const corePacks = [];
  let shardEntries = [];
  let shardRawEstimate = 12; // SMPK header
  let runtimeRawBytes = 0;

  for (const item of runtimeItems) {
    const bytes = new Uint8Array(fs.readFileSync(item.fullPath));
    const entryOverhead = 6 + Buffer.byteLength(item.rel, 'utf8') + bytes.length;
    runtimeRawBytes += bytes.length;

    if (shardEntries.length > 0 && shardRawEstimate + entryOverhead > TARGET_SHARD_RAW_BYTES) {
      corePacks.push(writeShard(packsDir, corePacks.length, shardEntries));
      shardEntries = [];
      shardRawEstimate = 12;
    }

    shardEntries.push({ path: item.rel, bytes });
    shardRawEstimate += entryOverhead;
  }

  if (shardEntries.length > 0) {
    corePacks.push(writeShard(packsDir, corePacks.length, shardEntries));
  }

  const manifest = {
    pe: {
      file: 'terran_pe.bin.gz',
      size: peGz.length,
      rawSize: terranExeBytes.length,
    },
    corePacks,
    totalFiles: runtimeItems.length + 1,
    totalRawBytes: runtimeRawBytes + terranExeBytes.length,
  };

  fs.writeFileSync(path.join(packsDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  console.log(`Packed SMAC assets from: ${src}`);
  console.log(`Output stage: ${out}`);
  console.log(
    `proof_table.json: size=${proofTable.size}, chunks=${proofTable.chunkCount}, masterHash=${proofTable.masterHash}`,
  );
  console.log(`terran_pe.bin.gz: raw=${manifest.pe.rawSize}, gz=${manifest.pe.size}`);
  for (const p of corePacks) {
    console.log(`${p.file}: files=${p.count}, raw=${p.rawSize}, gz=${p.size}`);
  }
  console.log(
    `Total: files=${manifest.totalFiles} (pe=1, core=${runtimeItems.length}), rawBytes=${manifest.totalRawBytes}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
