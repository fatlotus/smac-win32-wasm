import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { computeClientProof, computeProofTable } from '../src/auth_protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sampleExe = new Uint8Array(fs.readFileSync(path.resolve(__dirname, '../samples/smac_chiron_ddraw.exe')));
const exeBytes = new Uint8Array(Math.max(8192, sampleExe.length));
exeBytes.set(sampleExe);

function makeMockEnv(storeMap, secret = 'worker-test-secret-0123456789abcdef') {
  return {
    SESSION_SECRET: secret,
    SMAC_ASSETS: {
      async get(key, type) {
        if (!storeMap.has(key)) return null;
        const val = storeMap.get(key);
        if (type === 'json') return JSON.parse(new TextDecoder().decode(val));
        if (type === 'text') return new TextDecoder().decode(val);
        if (type === 'arrayBuffer') return val.slice().buffer;
        return val;
      },
    },
    ASSETS: {
      async fetch() {
        return new Response('<html>static</html>', { headers: { 'Content-Type': 'text/html' } });
      },
    },
  };
}

test('Cloudflare Worker enforces Kerberos ownership auth and serves MP4 Range requests', async () => {
  const proofTable = await computeProofTable(exeBytes);
  const fakeMovie = new Uint8Array(512);
  for (let i = 0; i < fakeMovie.length; i++) fakeMovie[i] = i & 0xFF;

  const kv = new Map([
    ['__auth/proof_table.json', new TextEncoder().encode(JSON.stringify(proofTable))],
    ['manifest.json', new TextEncoder().encode(JSON.stringify({ version: 1, corePacks: [], wasmBundles: [], movies: [{ name: 'opening', file: 'opening.mp4', size: 512 }] }))],
    ['packs/core_0.smpk.gz', new Uint8Array([0x1F, 0x8B, 0x08, 0x00])],
    ['wasm/bundle_0.swpk.gz', new Uint8Array([0x1F, 0x8B, 0x08, 0x00])],
    ['movies/opening.mp4', fakeMovie],
  ]);
  const env = makeMockEnv(kv);
  const origin = 'https://smac-web.example.workers.dev';

  // Unauthenticated game routes -> 401
  assert.equal((await worker.fetch(new Request(`${origin}/api/game/manifest`), env)).status, 401);
  assert.equal((await worker.fetch(new Request(`${origin}/api/game/pack/core_0.smpk.gz`), env)).status, 401);
  assert.equal((await worker.fetch(new Request(`${origin}/api/game/wasm/bundle_0.swpk.gz`), env)).status, 401);
  assert.equal((await worker.fetch(new Request(`${origin}/api/game/movies/opening.mp4`), env)).status, 401);

  // Forged cookie -> 401
  assert.equal(
    (await worker.fetch(new Request(`${origin}/api/game/manifest`, {
      headers: { Cookie: '__Host-smac_session=v1.Zm9yZ2Vk.Zm9yZ2Vk' },
    }), env)).status,
    401,
  );

  // Status -> authenticated: false
  const st1 = await (await worker.fetch(new Request(`${origin}/api/auth/status`), env)).json();
  assert.equal(st1.authenticated, false);

  // Kerberos challenge + verify
  const chalResp = await worker.fetch(new Request(`${origin}/api/auth/challenge`, { method: 'POST' }), env);
  assert.equal(chalResp.status, 200);
  const challenge = await chalResp.json();
  const proof = await computeClientProof(exeBytes, challenge);

  // Tampered proof -> 403
  const badResp = await worker.fetch(new Request(`${origin}/api/auth/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...proof, authenticator: 'bad' }),
  }), env);
  assert.equal(badResp.status, 403);

  // Valid proof -> 200 + unforgeable HttpOnly Secure cookie
  const okResp = await worker.fetch(new Request(`${origin}/api/auth/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(proof),
  }), env);
  assert.equal(okResp.status, 200);
  const setCookie = okResp.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /^__Host-smac_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookiePair = setCookie.split(';')[0];

  // Authenticated status -> true
  const st2 = await (await worker.fetch(new Request(`${origin}/api/auth/status`, { headers: { Cookie: cookiePair } }), env)).json();
  assert.equal(st2.authenticated, true);

  // Authenticated manifest -> 200
  const manResp = await worker.fetch(new Request(`${origin}/api/game/manifest`, { headers: { Cookie: cookiePair } }), env);
  assert.equal(manResp.status, 200);

  // Path traversal rejected -> 400
  const travResp = await worker.fetch(new Request(`${origin}/api/game/pack/..%2F__auth%2Fproof_table.json`, { headers: { Cookie: cookiePair } }), env);
  assert.equal(travResp.status, 400);

  // Authenticated MP4 Range request -> 206 Partial Content
  const rangeResp = await worker.fetch(new Request(`${origin}/api/game/movies/opening.mp4`, {
    headers: { Cookie: cookiePair, Range: 'bytes=0-99' },
  }), env);
  assert.equal(rangeResp.status, 206);
  assert.equal(rangeResp.headers.get('Content-Range'), 'bytes 0-99/512');
  assert.equal(rangeResp.headers.get('Accept-Ranges'), 'bytes');
  const slice = new Uint8Array(await rangeResp.arrayBuffer());
  assert.equal(slice.length, 100);
  assert.equal(slice[99], 99);

  // Static fallback serves assets
  const staticResp = await worker.fetch(new Request(`${origin}/`), env);
  assert.equal(staticResp.status, 200);
});
