#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STAGE_DIR = '/tmp/smac_cf_stage';
const DEFAULT_ACCOUNT_ID = 'a3215893bf2d0cda16dbd3849009420b';
const DEFAULT_NAMESPACE_ID = '8d8c7a2f006b4a67983b0d62198aad40';
const MAX_KV_VALUE_BYTES = 25 * 1024 * 1024;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const stageDir = path.resolve(args.dir || DEFAULT_STAGE_DIR);
const accountId = args.account || process.env.CLOUDFLARE_ACCOUNT_ID || DEFAULT_ACCOUNT_ID;
const namespaceId = args.namespace || process.env.CF_KV_NAMESPACE_ID || DEFAULT_NAMESPACE_ID;
const token = process.env.CLOUDFLARE_API_TOKEN || '';
const concurrency = Number(args.concurrency || 4);

if (!token) {
  console.error('Missing CLOUDFLARE_API_TOKEN environment variable');
  process.exit(1);
}

async function putKv(key, body, contentType = 'application/octet-stream') {
  const bytes = body instanceof Uint8Array ? body : Buffer.from(body);
  if (bytes.byteLength >= MAX_KV_VALUE_BYTES) {
    throw new Error(`KV value for "${key}" exceeds 25 MiB limit (${bytes.byteLength} bytes)`);
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': contentType,
        },
        body: bytes,
      });
      if (resp.ok) return;
      const txt = await resp.text();
      lastErr = new Error(`PUT ${key} HTTP ${resp.status}: ${txt.slice(0, 240)}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 800 * attempt));
  }
  throw lastErr;
}

async function getKvJson(key) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(key)}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`GET ${key} HTTP ${resp.status}: ${txt.slice(0, 240)}`);
  }
  return resp.json();
}

async function main() {
  const onlyMode = (args.only || '').toLowerCase();
  const packsManifestPath = path.join(stageDir, 'packs', 'manifest.json');
  const wasmManifest = JSON.parse(fs.readFileSync(path.join(stageDir, 'wasm', 'wasm_manifest.json'), 'utf8'));
  const moviesManifestPath = path.join(stageDir, 'movies', 'movies_manifest.json');

  let combinedManifest;
  let packsManifest = null;
  let moviesManifest = { count: 0, totalBytes: 0, movies: [] };

  if (onlyMode === 'wasm' && !fs.existsSync(packsManifestPath)) {
    const existing = await getKvJson('manifest.json');
    if (!existing?.pe || !Array.isArray(existing?.corePacks)) {
      throw new Error('Existing KV manifest.json is missing required pe/corePacks fields');
    }
    combinedManifest = {
      ...existing,
      wasmBundles: wasmManifest.bundles,
      wasmStats: {
        regionCount: wasmManifest.regionCount,
        blockCount: wasmManifest.blockCount,
        totalGzBytes: wasmManifest.totalGzBytes,
      },
    };
  } else {
    packsManifest = JSON.parse(fs.readFileSync(packsManifestPath, 'utf8'));
    moviesManifest = fs.existsSync(moviesManifestPath)
      ? JSON.parse(fs.readFileSync(moviesManifestPath, 'utf8'))
      : { count: 0, totalBytes: 0, movies: [] };
    combinedManifest = {
      version: 1,
      pe: packsManifest.pe,
      corePacks: packsManifest.corePacks,
      wasmBundles: wasmManifest.bundles,
      wasmStats: {
        regionCount: wasmManifest.regionCount,
        blockCount: wasmManifest.blockCount,
        totalGzBytes: wasmManifest.totalGzBytes,
      },
      movies: moviesManifest.movies,
      totalFiles: packsManifest.totalFiles,
      totalRawBytes: packsManifest.totalRawBytes,
    };
  }
  fs.writeFileSync(path.join(stageDir, 'manifest.json'), JSON.stringify(combinedManifest, null, 2));

  const uploads = [];
  if (onlyMode !== 'wasm') {
    uploads.push({
      key: '__auth/proof_table.json',
      file: path.join(stageDir, 'auth', 'proof_table.json'),
      contentType: 'application/json',
    });
    uploads.push({
      key: `packs/${packsManifest.pe.file}`,
      file: path.join(stageDir, 'packs', packsManifest.pe.file),
      contentType: 'application/gzip',
    });
    for (const p of packsManifest.corePacks) {
      uploads.push({
        key: `packs/${p.file}`,
        file: path.join(stageDir, 'packs', p.file),
        contentType: 'application/gzip',
      });
    }
  }
  for (const b of wasmManifest.bundles) {
    uploads.push({
      key: `wasm/${b.file}`,
      file: path.join(stageDir, 'wasm', b.file),
      contentType: 'application/gzip',
    });
  }
  if (onlyMode !== 'wasm') {
    for (const m of moviesManifest.movies) {
      uploads.push({
        key: `movies/${m.file}`,
        file: path.join(stageDir, 'movies', m.file),
        contentType: 'video/mp4',
      });
    }
  }

  const manifestUpload = {
    key: 'manifest.json',
    file: path.join(stageDir, 'manifest.json'),
    contentType: 'application/json',
  };

  let totalBytes = 0;
  for (const u of [...uploads, manifestUpload]) {
    const sz = fs.statSync(u.file).size;
    if (sz >= MAX_KV_VALUE_BYTES) {
      throw new Error(`Refusing to upload ${u.key}: ${sz} bytes >= 25 MiB KV limit`);
    }
    totalBytes += sz;
  }

  console.log(`Uploading ${uploads.length + 1} KV entries (${(totalBytes / 1048576).toFixed(2)} MiB total) to SMAC_ASSETS (${namespaceId})...`);
  let idx = 0;
  let done = 0;
  async function worker() {
    while (idx < uploads.length) {
      const u = uploads[idx++];
      const bytes = fs.readFileSync(u.file);
      await putKv(u.key, bytes, u.contentType);
      done++;
      if (done % 10 === 0 || done === uploads.length || !u.key.startsWith('movies/')) {
        console.log(`  [${done}/${uploads.length + 1}] ${u.key} (${(bytes.length / 1048576).toFixed(2)} MiB)`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const manifestBytes = fs.readFileSync(manifestUpload.file);
  await putKv(manifestUpload.key, manifestBytes, manifestUpload.contentType);
  console.log(`  [${uploads.length + 1}/${uploads.length + 1}] ${manifestUpload.key} (${(manifestBytes.length / 1048576).toFixed(2)} MiB)`);
  console.log('Upload complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
