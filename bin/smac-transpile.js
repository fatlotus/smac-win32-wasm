#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { transpilePE } from '../src/index.js';

function printHelp() {
  console.log(`Usage: smac-transpile <input.exe> [-o <outDir>] [--max-blocks <N>]

Transpiles a Win32 PE32 IA-32 executable (e.g., SMAC terran.exe or sample binary)
into WebAssembly (.wasm), annotated WAT (.wat), browser glue (.runtime.js),
and compatibility report (.report.json).`);
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
  printHelp();
  process.exit(args.length === 0 ? 1 : 0);
}

let inputPath = null;
let outDir = null;
let maxBlocks = 4000;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o' && i + 1 < args.length) {
    outDir = args[++i];
  } else if (args[i] === '--max-blocks' && i + 1 < args.length) {
    maxBlocks = parseInt(args[++i], 10) || 4000;
  } else if (!inputPath) {
    inputPath = args[i];
  }
}

if (!inputPath || !fs.existsSync(inputPath)) {
  console.error(`Input PE32 file not found: ${inputPath}`);
  process.exit(1);
}

const baseName = path.basename(inputPath, path.extname(inputPath));
outDir = outDir || path.dirname(inputPath);
fs.mkdirSync(outDir, { recursive: true });

const peBytes = new Uint8Array(fs.readFileSync(inputPath));
const res = transpilePE(peBytes, { maxBlocks });

if (!WebAssembly.validate(res.wasmBytes)) {
  console.error('Generated WASM failed WebAssembly.validate()');
  process.exit(1);
}

const wasmPath = path.join(outDir, `${baseName}.wasm`);
const watPath = path.join(outDir, `${baseName}.wat`);
const jsPath = path.join(outDir, `${baseName}.runtime.js`);
const reportPath = path.join(outDir, `${baseName}.report.json`);

fs.writeFileSync(wasmPath, res.wasmBytes);
fs.writeFileSync(watPath, res.watText, 'utf8');
fs.writeFileSync(
  jsPath,
  `// Auto-generated browser loader stub for ${baseName}.wasm\n` +
  `export async function loadTranspiledModule(wasmUrl = './${baseName}.wasm', imports) {\n` +
  `  const resp = await fetch(wasmUrl);\n` +
  `  const bytes = await resp.arrayBuffer();\n` +
  `  return WebAssembly.instantiate(bytes, imports);\n` +
  `}\n`,
  'utf8',
);
fs.writeFileSync(
  reportPath,
  JSON.stringify(
    {
      inputFile: path.basename(inputPath),
      imageBase: '0x' + res.pe.imageBase.toString(16),
      entryPointVa: '0x' + res.pe.entryPointVa.toString(16),
      stats: res.stats,
      compatReport: res.compatReport,
      dlls: res.pe.dllGroups.map((g) => ({
        dll: g.dll,
        imports: g.functions.map((f) => ({ name: f.name, status: f.supportStatus })),
      })),
    },
    null,
    2,
  ),
  'utf8',
);

console.log(`Transpiled ${inputPath}:`);
console.log(`  WASM:   ${wasmPath} (${res.stats.wasmSizeBytes} bytes, WebAssembly.validate OK)`);
console.log(`  WAT:    ${watPath}`);
console.log(`  JS:     ${jsPath}`);
console.log(`  Report: ${reportPath}`);
console.log(`  CFG:    ${res.stats.functionCount} functions, ${res.stats.blockCount} blocks, ${res.stats.insnCount} x86 insns`);
console.log(`  SMAC Compatibility: ${res.compatReport.coveragePct}% (${res.compatReport.implemented} impl, ${res.compatReport.stubbed} stub, ${res.compatReport.missing} missing)`);
