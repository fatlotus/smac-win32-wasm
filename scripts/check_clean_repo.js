#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FORBIDDEN_EXTS = new Set([
  '.wve', '.mp4', '.pcx', '.cvr', '.ttf', '.fot', '.flc',
  '.sav', '.icd', '.swpk', '.smacpack', '.smpk', '.wasmpack',
]);
const FORBIDDEN_NAMES = new Set([
  'proof_table.json',
  '.dev.vars',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const raw = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' });
const files = raw.split('\0').filter(Boolean);
const violations = [];

for (const rel of files) {
  const base = path.posix.basename(rel).toLowerCase();
  const ext = path.posix.extname(base);
  if (rel.toLowerCase().startsWith('smac_data/') || rel.toLowerCase().startsWith('public/')) {
    violations.push(`${rel}: forbidden directory`);
    continue;
  }
  if (/^terran.*\.exe$/i.test(base)) {
    violations.push(`${rel}: forbidden retail executable`);
    continue;
  }
  if (FORBIDDEN_NAMES.has(base) || rel.toLowerCase().endsWith('.swpk.gz') || rel.toLowerCase().endsWith('.smpk.gz') || rel.toLowerCase().endsWith('.smacpack.gz')) {
    violations.push(`${rel}: forbidden artifact/secret`);
    continue;
  }
  if (FORBIDDEN_EXTS.has(ext)) {
    violations.push(`${rel}: forbidden extension (${ext})`);
    continue;
  }
  if (fs.existsSync(rel)) {
    const st = fs.statSync(rel);
    if (st.size > MAX_FILE_BYTES) {
      violations.push(`${rel}: exceeds 2 MiB (${st.size} bytes)`);
    }
  }
}

if (violations.length) {
  console.error('Copyright/clean-repo guard FAILED:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}
console.log(`Clean-repo guard PASSED (${files.length} tracked files checked, 0 violations).`);
