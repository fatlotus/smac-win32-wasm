#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outDir = path.join(repoRoot, 'public');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'src'), { recursive: true });

// Rewrite ../src/ imports -> ./src/ in deployed index.html
const html = fs.readFileSync(path.join(repoRoot, 'web', 'index.html'), 'utf8');
const rewritten = html.replace(/\.\.\/src\//g, './src/');
fs.writeFileSync(path.join(outDir, 'index.html'), rewritten, 'utf8');

// Copy clean-room JS modules only (never copyrighted assets)
const srcDir = path.join(repoRoot, 'src');
let count = 0;
for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
  if (!ent.isFile() || !ent.name.endsWith('.js')) continue;
  fs.copyFileSync(path.join(srcDir, ent.name), path.join(outDir, 'src', ent.name));
  count++;
}

console.log(`Built Cloudflare Worker static site -> ${outDir} (index.html + ${count} src/*.js modules)`);
