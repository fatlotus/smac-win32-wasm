#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_SRC = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri/movies";
const DEFAULT_OUT = '/tmp/smac_cf_stage/movies';
const DEFAULT_CONCURRENCY = 4;
const MAX_BYTES = 15 * 1024 * 1024; // 15 MiB
const DEFAULT_CRF = 28;
const FALLBACK_CRF = 33;

function parseArgs(argv) {
  const opts = {
    src: DEFAULT_SRC,
    out: DEFAULT_OUT,
    concurrency: DEFAULT_CONCURRENCY,
    force: false,
  };

  for (const arg of argv) {
    if (arg === '--force') {
      opts.force = true;
    } else if (arg.startsWith('--src=')) {
      opts.src = arg.slice('--src='.length);
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (!Number.isFinite(n) || n < 1) {
        throw new Error(`Invalid --concurrency value: ${arg}`);
      }
      opts.concurrency = n;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/transcode_movies.js [options]',
          '',
          'Options:',
          `  --src=<dir>          Source directory with .wve files (default: ${DEFAULT_SRC})`,
          `  --out=<dir>          Output directory for .mp4 files (default: ${DEFAULT_OUT})`,
          `  --concurrency=<n>    Max parallel ffmpeg processes (default: ${DEFAULT_CONCURRENCY})`,
          '  --force              Re-transcode existing valid .mp4 files',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function runCommand(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });
    child.on('close', (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function isValidMp4(filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size >= MAX_BYTES) {
    return false;
  }
  const probe = await runCommand('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=codec_name',
    '-of',
    'csv=p=0',
    filePath,
  ]);
  return probe.code === 0 && probe.stdout.trim().length > 0;
}

async function transcodeOnce(inputPath, tempOutputPath, crf) {
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    String(crf),
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ac',
    '2',
    tempOutputPath,
  ];
  return runCommand('ffmpeg', args);
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing temp files
  }
}

async function transcodeMovie(job, force) {
  const { inputPath, outputPath, name, file } = job;
  const tempOutputPath = path.join(path.dirname(outputPath), `.${name}.tmp.${process.pid}.mp4`);

  if (!force && (await isValidMp4(outputPath))) {
    const stat = await fs.promises.stat(outputPath);
    return { status: 'skipped', name, file, size: stat.size };
  }

  try {
    let result = await transcodeOnce(inputPath, tempOutputPath, DEFAULT_CRF);
    if (result.code !== 0) {
      safeUnlink(tempOutputPath);
      return {
        status: 'failed',
        name,
        file,
        error: result.stderr.trim() || `ffmpeg exited with code ${result.code}`,
      };
    }

    let stat = await fs.promises.stat(tempOutputPath);
    if (stat.size <= 0) {
      safeUnlink(tempOutputPath);
      return { status: 'failed', name, file, error: 'Output .mp4 is empty' };
    }

    let usedCrf = DEFAULT_CRF;
    if (stat.size >= MAX_BYTES) {
      console.warn(
        `[warn] ${file} at CRF ${DEFAULT_CRF} is ${(stat.size / (1024 * 1024)).toFixed(2)} MiB (>= 15 MiB); re-encoding with CRF ${FALLBACK_CRF}`,
      );
      safeUnlink(tempOutputPath);
      result = await transcodeOnce(inputPath, tempOutputPath, FALLBACK_CRF);
      if (result.code !== 0) {
        safeUnlink(tempOutputPath);
        return {
          status: 'failed',
          name,
          file,
          error: `CRF ${FALLBACK_CRF} re-encode failed: ${result.stderr.trim() || `exit ${result.code}`}`,
        };
      }
      stat = await fs.promises.stat(tempOutputPath);
      usedCrf = FALLBACK_CRF;
      if (stat.size <= 0) {
        safeUnlink(tempOutputPath);
        return { status: 'failed', name, file, error: `Output .mp4 is empty after CRF ${FALLBACK_CRF}` };
      }
      if (stat.size >= MAX_BYTES) {
        safeUnlink(tempOutputPath);
        return {
          status: 'failed',
          name,
          file,
          error: `Output .mp4 still exceeds 15 MiB after CRF ${FALLBACK_CRF} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB)`,
        };
      }
    }

    const probe = await runCommand('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name',
      '-of',
      'csv=p=0',
      tempOutputPath,
    ]);
    if (probe.code !== 0 || !probe.stdout.trim()) {
      safeUnlink(tempOutputPath);
      return {
        status: 'failed',
        name,
        file,
        error: `ffprobe validation failed: ${probe.stderr.trim() || 'no video stream'}`,
      };
    }

    await fs.promises.rename(tempOutputPath, outputPath);
    return { status: 'ok', name, file, size: stat.size, crf: usedCrf };
  } catch (err) {
    safeUnlink(tempOutputPath);
    return { status: 'failed', name, file, error: err.message || String(err) };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srcDir = path.resolve(opts.src);
  const outDir = path.resolve(opts.out);

  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    console.error(`Source directory does not exist: ${srcDir}`);
    process.exit(1);
  }

  await fs.promises.mkdir(outDir, { recursive: true });

  const entries = await fs.promises.readdir(srcDir, { withFileTypes: true });
  const wveEntries = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.wve'))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  const seenNames = new Set();
  const jobs = [];
  for (const entry of wveEntries) {
    const rawBase = path.basename(entry.name, path.extname(entry.name));
    const name = rawBase.toLowerCase();
    if (seenNames.has(name)) {
      console.warn(`[warn] Duplicate lowercase output name "${name}" from ${entry.name}; skipping`);
      continue;
    }
    seenNames.add(name);
    const file = `${name}.mp4`;
    jobs.push({
      srcName: entry.name,
      inputPath: path.join(srcDir, entry.name),
      outputPath: path.join(outDir, file),
      name,
      file,
    });
  }

  console.log(`Found ${jobs.length} .wve movies in ${srcDir}`);
  console.log(`Output directory: ${outDir} (concurrency=${opts.concurrency}, force=${opts.force})`);

  const results = new Array(jobs.length);
  let nextIdx = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= jobs.length) return;
      const job = jobs[idx];
      const res = await transcodeMovie(job, opts.force);
      results[idx] = res;
      completed += 1;
      if (res.status === 'ok') {
        const mb = (res.size / (1024 * 1024)).toFixed(2);
        const crfTag = res.crf !== DEFAULT_CRF ? ` (crf=${res.crf})` : '';
        console.log(`[${completed}/${jobs.length}] ok      ${job.srcName} -> ${res.file} (${mb} MiB)${crfTag}`);
      } else if (res.status === 'skipped') {
        const mb = (res.size / (1024 * 1024)).toFixed(2);
        console.log(`[${completed}/${jobs.length}] skipped ${job.srcName} -> ${res.file} (${mb} MiB)`);
      } else {
        console.warn(`[${completed}/${jobs.length}] WARN    FAILED ${job.srcName} -> ${res.file}: ${res.error}`);
      }
    }
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, jobs.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const succeeded = results.filter((r) => r.status === 'ok' || r.status === 'skipped');
  const transcoded = results.filter((r) => r.status === 'ok');
  const skipped = results.filter((r) => r.status === 'skipped');
  const failed = results.filter((r) => r.status === 'failed');

  const movies = succeeded
    .map((r) => ({ name: r.name, file: r.file, size: r.size }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const totalBytes = movies.reduce((sum, m) => sum + m.size, 0);
  const manifest = {
    count: movies.length,
    totalBytes,
    movies,
  };

  const manifestPath = path.join(outDir, 'movies_manifest.json');
  await fs.promises.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const largest = movies.reduce((max, m) => (!max || m.size > max.size ? m : max), null);
  console.log('');
  console.log(`Manifest written: ${manifestPath}`);
  console.log(
    `Summary: ${succeeded.length} succeeded (${transcoded.length} transcoded, ${skipped.length} skipped), ${failed.length} failed`,
  );
  console.log(`Total size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB (${totalBytes} bytes)`);
  if (largest) {
    console.log(`Largest file: ${largest.file} (${(largest.size / (1024 * 1024)).toFixed(2)} MiB, ${largest.size} bytes)`);
  }
  if (failed.length > 0) {
    console.warn('Failed movies:');
    for (const f of failed) {
      console.warn(`  - ${f.file}: ${f.error}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
