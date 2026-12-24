#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const DEFAULT_GAME_DIR = "/home/antigravity/smac_data/game/Sid Meier's Alpha Centauri";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const PORT = Number(args.port || process.env.PORT || 8787);
const gameDir = path.resolve(args.dir || DEFAULT_GAME_DIR);
const SKIP_DIRS = new Set(['movies', 'fx', 'fx_old', 'voices', 'color blind palette', 'alternative art']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
};

function scanGameFiles(rootDir, includeHeavy = false) {
  const files = [];
  if (!fs.existsSync(rootDir)) return files;
  const walk = (dir, relPrefix = '') => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!includeHeavy && SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        if (ent.name.toLowerCase() === 'movies') continue;
        walk(full, rel);
      } else {
        try {
          const st = fs.statSync(full);
          files.push({ rel, name: ent.name, size: st.size });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(rootDir);
  return files;
}

function safeJoin(base, reqPath) {
  const decoded = decodeURIComponent(reqPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(base, decoded);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) return null;
  return resolved;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = url.pathname;

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (pathname === '/api/smac/manifest') {
    const includeHeavy = url.searchParams.get('all') === '1';
    const available = fs.existsSync(gameDir);
    const files = available ? scanGameFiles(gameDir, includeHeavy) : [];
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ available, gameDirName: path.basename(gameDir), count: files.length, totalBytes, files }));
    return;
  }

  if (pathname.startsWith('/smac_files/')) {
    const rel = pathname.slice('/smac_files/'.length);
    const target = safeJoin(gameDir, rel);
    if (!target || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    fs.createReadStream(target).pipe(res);
    return;
  }

  // Redirect root so relative module imports (../src/index.js) resolve cleanly
  if (pathname === '/') {
    res.writeHead(302, { Location: '/web/smac_player.html' });
    res.end();
    return;
  }

  // Static repo files
  const relPath = pathname.slice(1);
  const filePath = safeJoin(repoRoot, relPath);
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`SMAC local dev server listening on http://localhost:${PORT}/web/smac_player.html`);
  console.log(`Game data mount: ${gameDir} (exists=${fs.existsSync(gameDir)})`);
});
