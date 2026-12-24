import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildChironDirectDrawExe,
  buildGdiDibExe,
  buildX86SelfTestExe,
} from '../src/samples_src.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplesDir = path.resolve(__dirname, '../samples');
fs.mkdirSync(samplesDir, { recursive: true });

const samples = [
  { name: 'smac_chiron_ddraw.exe', bytes: buildChironDirectDrawExe() },
  { name: 'smac_gdi_dib.exe', bytes: buildGdiDibExe() },
  { name: 'smac_x86_selftest.exe', bytes: buildX86SelfTestExe() },
];

for (const s of samples) {
  const outPath = path.join(samplesDir, s.name);
  fs.writeFileSync(outPath, s.bytes);
  console.log(`Generated ${outPath} (${s.bytes.length} bytes)`);
}
