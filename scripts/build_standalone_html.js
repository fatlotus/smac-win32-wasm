import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const samplesDir = path.join(rootDir, 'samples');
const webDir = path.join(rootDir, 'web');

fs.mkdirSync(webDir, { recursive: true });

const moduleOrder = [
  'memory_layout.js',
  'pe32.js',
  'x86_decoder.js',
  'x87_fpu.js',
  'x86_interp.js',
  'gdi_font.js',
  'wasm_binary.js',
  'wasm_codegen.js',
  'win32_runtime.js',
  'jit_engine.js',
  'webgl_renderer.js',
  'index.js',
];

function wrapModule(fileName) {
  let code = fs.readFileSync(path.join(srcDir, fileName), 'utf8');
  const exportedNames = new Set();
  const reExports = [];

  // Replace `export * from './foo.js';`
  code = code.replace(/export\s+\*\s+from\s+['"]\.\/([^'"]+)['"];?\n?/g, (_, target) => {
    reExports.push(target);
    return '';
  });

  // Replace multi-line and single-line `import { ... } from './foo.js';`
  code = code.replace(
    /import\s+\{([\s\S]*?)\}\s+from\s+['"]\.\/([^'"]+)['"];?\n?/g,
    (_, specs, target) => {
      const cleaned = specs
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ');
      return `const { ${cleaned} } = __MODS['${target}'];\n`;
    },
  );

  // Collect and strip `export const|let|var|function|async function|class`
  code = code.replace(/export\s+const\s+([A-Za-z0-9_$]+)/g, (_, name) => {
    exportedNames.add(name);
    return `const ${name}`;
  });
  code = code.replace(/export\s+async\s+function\s+([A-Za-z0-9_$]+)/g, (_, name) => {
    exportedNames.add(name);
    return `async function ${name}`;
  });
  code = code.replace(/export\s+function\s+([A-Za-z0-9_$]+)/g, (_, name) => {
    exportedNames.add(name);
    return `function ${name}`;
  });
  code = code.replace(/export\s+class\s+([A-Za-z0-9_$]+)/g, (_, name) => {
    exportedNames.add(name);
    return `class ${name}`;
  });

  const reExportSpreads = reExports.map((t) => `...__MODS['${t}']`).join(', ');
  const directList = [...exportedNames].join(', ');
  const retObj = [reExportSpreads, directList].filter(Boolean).join(', ');

  return `__MODS['${fileName}'] = (function() {\n${code}\nreturn { ${retObj} };\n})();\n`;
}

const bundledSrc = `const __MODS = {};\n` + moduleOrder.map(wrapModule).join('\n') + `\nwindow.SmacTranspiler = __MODS['index.js'];\n`;

const samplesB64 = {
  chiron: {
    filename: 'smac_chiron_ddraw.exe',
    label: 'Chiron DirectDraw',
    b64: fs.readFileSync(path.join(samplesDir, 'smac_chiron_ddraw.exe')).toString('base64'),
  },
  gdi: {
    filename: 'smac_gdi_dib.exe',
    label: 'GDI DirectDraw=0',
    b64: fs.readFileSync(path.join(samplesDir, 'smac_gdi_dib.exe')).toString('base64'),
  },
  selftest: {
    filename: 'smac_x86_selftest.exe',
    label: 'x86 ABI Selftest',
    b64: fs.readFileSync(path.join(samplesDir, 'smac_x86_selftest.exe')).toString('base64'),
  },
};

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SMAC Win32 → WASM + WebGL2 Transpiler Workbench</title>
  <meta name="description" content="Interactive Win32 PE32 (IA-32) to WebAssembly and WebGL2 transpiler prototype for Sid Meier's Alpha Centauri." />
  <link rel="icon" href="data:," />
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <style>
    canvas.smac-screen {
      image-rendering: pixelated;
      cursor: crosshair;
      touch-action: none;
    }
    .tab-btn[aria-selected="true"] {
      background-color: var(--primary);
      color: var(--primary-foreground);
      border-color: var(--primary);
    }
    .mono-scroll {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.45;
    }
    .regs-auto-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
      gap: 0.375rem;
    }
  </style>
</head>
<body class="bg-[var(--background)] text-[var(--foreground)] antialiased min-h-screen">
  <div id="dropOverlay" class="hidden fixed inset-0 z-50 bg-[var(--background)]/90 border-4 border-dashed border-[var(--primary)] flex items-center justify-center p-6">
    <div class="bg-[var(--card)] border border-[var(--border)] rounded-lg px-6 py-5 text-center max-w-md">
      <p class="text-base font-semibold">Drop Win32 PE32 (.exe) or SMAC Asset Files</p>
      <p class="text-xs text-[var(--muted-foreground)] mt-1">
        Drop <code>terran.exe</code> / <code>terranx.exe</code> to transpile &amp; analyze, or drop <code>Alpha Centauri.ini</code> / data files to mount in the Virtual Filesystem.
      </p>
    </div>
  </div>

  <header class="border-b border-[var(--border)] bg-[var(--card)] px-4 py-3">
    <div class="max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3 min-w-0">
        <div>
          <h1 class="text-sm font-semibold tracking-tight">SMAC Win32 → WASM + WebGL2 Transpiler</h1>
          <p id="activeBinarySubtitle" class="text-xs text-[var(--muted-foreground)]">Loading transpiled PE32 module...</p>
        </div>
        <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Sample Win32 Binaries">
          <button id="btnSampleChiron" data-sample="chiron" class="sample-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">Chiron DirectDraw</button>
          <button id="btnSampleGdi" data-sample="gdi" class="sample-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">GDI DirectDraw=0</button>
          <button id="btnSampleSelftest" data-sample="selftest" class="sample-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">x86 ABI Selftest</button>
          <label for="fileExeInput" class="cursor-pointer text-xs px-2.5 py-1.5 rounded border border-[var(--border)] bg-[var(--secondary)] text-[var(--secondary-foreground)] hover:opacity-90">
            Load .EXE
            <input id="fileExeInput" type="file" accept=".exe,.dll" class="hidden" />
          </label>
          <label for="folderMountInput" class="cursor-pointer text-xs px-2.5 py-1.5 rounded border border-[var(--primary)] text-[var(--primary)] hover:opacity-90">
            Mount SMAC Folder
            <input id="folderMountInput" type="file" webkitdirectory multiple class="hidden" />
          </label>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button id="btnRunPause" class="text-xs font-medium px-3 py-1.5 rounded bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90">Pause</button>
        <button id="btnStep" class="text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">Step Block</button>
        <button id="btnReset" class="text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">Reset</button>
        <button id="btnDlWasm" class="text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">.wasm</button>
        <button id="btnDlWat" class="text-xs px-2.5 py-1.5 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">.wat</button>
      </div>
    </div>

    <div class="max-w-[1440px] mx-auto mt-2.5 pt-2.5 border-t border-[var(--card-border)] flex flex-wrap items-center justify-between gap-2 text-xs">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums">
        <span>WASM: <strong id="statWasmSize" class="text-[var(--foreground)]">—</strong></span>
        <span>CFG: <strong id="statCfg" class="text-[var(--foreground)]">—</strong></span>
        <span>FPS: <strong id="statFps" class="text-[var(--success)]">0</strong></span>
        <span>Guest Insts: <strong id="statInsts" class="text-[var(--foreground)]">0</strong></span>
        <span>Status: <strong id="statStatus" class="text-[var(--foreground)]">INIT</strong></span>
      </div>
      <div id="compatBadge" class="text-xs text-[var(--muted-foreground)]"></div>
    </div>
  </header>

  <main class="max-w-[1440px] mx-auto p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
    <!-- Left Pane: WebGL2 Viewport, Palette LUT, Live Registers -->
    <section class="lg:col-span-6 space-y-3 min-w-0">
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-lg p-3 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-2">
            <span class="font-medium">WebGL2 Palettized Surface</span>
            <span id="fbResTag" class="font-mono text-[var(--muted-foreground)]">320×200 (8bpp)</span>
          </div>
          <div class="flex items-center gap-3">
            <label class="flex items-center gap-1.5 text-[var(--muted-foreground)] cursor-pointer">
              <input id="chkNearest" type="checkbox" checked class="accent-[var(--primary)]" />
              Nearest
            </label>
            <label class="flex items-center gap-1.5 text-[var(--muted-foreground)] cursor-pointer">
              <input id="chkScanlines" type="checkbox" class="accent-[var(--primary)]" />
              Scanlines
            </label>
          </div>
        </div>

        <div class="w-full bg-[var(--background)] border border-[var(--border)] rounded overflow-hidden">
          <canvas id="glCanvas" width="640" height="400" tabindex="0" class="smac-screen w-full aspect-[8/5] block outline-none"></canvas>
        </div>

        <div id="controlsHint" class="text-xs text-[var(--muted-foreground)] flex flex-wrap items-center justify-between gap-2">
          <span>Click: Terraform · Right-Click: Toggle Fungus · WASD/Arrows: Pan · P: Palette · R: New Map</span>
          <span id="cursorCoords" class="font-mono tabular-nums">x: 160, y: 100</span>
        </div>
      </div>

      <!-- 256-Color DirectDraw Palette LUT -->
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-lg p-3 space-y-1.5">
        <div class="flex items-center justify-between text-xs">
          <span class="font-medium">256-Entry GPU Palette LUT (<code>256×1 RGBA</code>)</span>
          <span id="palInfo" class="text-[var(--muted-foreground)] font-mono">DDPalette / DIBColorTable</span>
        </div>
        <canvas id="palCanvas" width="512" height="20" class="w-full h-5 rounded border border-[var(--border)] block"></canvas>
      </div>

      <!-- Live IA-32 Registers -->
      <div class="bg-[var(--card)] border border-[var(--border)] rounded-lg p-3 space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="font-medium">IA-32 Guest CPU State (<code>0x00000400</code>)</span>
          <span id="flagsReadout" class="font-mono text-[var(--muted-foreground)]">CF:0 ZF:0 SF:0 OF:0 DF:0</span>
        </div>
        <div id="regsGrid" class="regs-auto-grid font-mono text-xs tabular-nums"></div>
      </div>
    </section>

    <!-- Right Pane: 5 Inspection & Authoring Tabs -->
    <section class="lg:col-span-6 bg-[var(--card)] border border-[var(--border)] rounded-lg p-3 space-y-3 min-w-0">
      <div class="flex items-center gap-1.5 overflow-x-auto whitespace-nowrap pb-2 border-b border-[var(--card-border)]" role="tablist">
        <button class="tab-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)]" role="tab" aria-selected="true" data-tab="codegen">x86 ↔ WASM</button>
        <button class="tab-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)]" role="tab" aria-selected="false" data-tab="pe32">PE32 &amp; IAT</button>
        <button class="tab-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)]" role="tab" aria-selected="false" data-tab="trace">Win32 Trace</button>
        <button class="tab-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)]" role="tab" aria-selected="false" data-tab="vfs">VFS &amp; INI</button>
        <button class="tab-btn text-xs px-2.5 py-1.5 rounded border border-[var(--border)]" role="tab" aria-selected="false" data-tab="memory">Memory</button>
      </div>

      <!-- Tab 1: x86 <-> WASM -->
      <div id="tab-codegen" class="tab-panel space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <label class="flex items-center gap-2 min-w-0 flex-1">
            <span class="text-[var(--muted-foreground)] shrink-0">Function:</span>
            <select id="selFunction" class="bg-[var(--background)] border border-[var(--border)] rounded px-2 py-1 text-xs font-mono w-full max-w-[340px]"></select>
          </label>
          <span id="fnMeta" class="text-[var(--muted-foreground)] font-mono shrink-0"></span>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <div class="border border-[var(--border)] rounded bg-[var(--background)] p-2">
            <div class="text-xs font-medium text-[var(--muted-foreground)] mb-1.5">IA-32 Disassembly (CFG Blocks)</div>
            <pre id="x86View" class="mono-scroll overflow-auto max-h-[420px] whitespace-pre text-[var(--foreground)]"></pre>
          </div>
          <div class="border border-[var(--border)] rounded bg-[var(--background)] p-2">
            <div class="text-xs font-medium text-[var(--muted-foreground)] mb-1.5">Lifted WebAssembly (WAT)</div>
            <pre id="watView" class="mono-scroll overflow-auto max-h-[420px] whitespace-pre text-[var(--code-foreground)]"></pre>
          </div>
        </div>
      </div>

      <!-- Tab 2: PE32 & IAT -->
      <div id="tab-pe32" class="tab-panel hidden space-y-3">
        <div id="peSummaryBox" class="text-xs bg-[var(--background)] border border-[var(--border)] rounded p-2.5 space-y-1.5"></div>
        <div class="overflow-x-auto border border-[var(--border)] rounded">
          <table class="w-full text-left text-xs font-mono">
            <thead class="bg-[var(--background)] text-[var(--muted-foreground)] border-b border-[var(--border)]">
              <tr>
                <th class="px-2.5 py-1.5">Section</th>
                <th class="px-2.5 py-1.5">VA</th>
                <th class="px-2.5 py-1.5">VSize</th>
                <th class="px-2.5 py-1.5">Flags</th>
              </tr>
            </thead>
            <tbody id="peSectionsBody" class="divide-y divide-[var(--card-border)]"></tbody>
          </table>
        </div>
        <div class="space-y-1.5">
          <div class="text-xs font-medium">Win32 Import Compatibility Matrix</div>
          <div class="max-h-[260px] overflow-y-auto border border-[var(--border)] rounded">
            <table class="w-full text-left text-xs">
              <thead class="bg-[var(--background)] text-[var(--muted-foreground)] border-b border-[var(--border)] sticky top-0">
                <tr>
                  <th class="px-2.5 py-1.5">DLL</th>
                  <th class="px-2.5 py-1.5">Function</th>
                  <th class="px-2.5 py-1.5">IAT VA</th>
                  <th class="px-2.5 py-1.5">Status</th>
                </tr>
              </thead>
              <tbody id="peImportsBody" class="divide-y divide-[var(--card-border)] font-mono"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Tab 3: Win32 Trace -->
      <div id="tab-trace" class="tab-panel hidden space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <label class="flex items-center gap-1.5 text-[var(--muted-foreground)] cursor-pointer">
            <input id="chkFilterNoisy" type="checkbox" checked class="accent-[var(--primary)]" />
            Hide per-frame Lock/Unlock/Flip/PeekMsg/SetEntries
          </label>
          <button id="btnRefreshTrace" class="text-xs px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">Refresh</button>
        </div>
        <div id="debugLogsBox" class="text-xs font-mono bg-[var(--background)] border border-[var(--border)] rounded p-2 max-h-24 overflow-y-auto text-[var(--success)]"></div>
        <div id="apiCountsBox" class="flex flex-wrap gap-1.5 text-xs"></div>
        <div class="max-h-[280px] overflow-y-auto border border-[var(--border)] rounded">
          <table class="w-full text-left text-xs font-mono">
            <thead class="bg-[var(--background)] text-[var(--muted-foreground)] border-b border-[var(--border)] sticky top-0">
              <tr>
                <th class="px-2 py-1">#</th>
                <th class="px-2 py-1">API</th>
                <th class="px-2 py-1">Args</th>
                <th class="px-2 py-1">Ret</th>
              </tr>
            </thead>
            <tbody id="traceBody" class="divide-y divide-[var(--card-border)]"></tbody>
          </table>
        </div>
      </div>

      <!-- Tab 4: VFS & INI -->
      <div id="tab-vfs" class="tab-panel hidden space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="font-medium">Virtual <code>Alpha Centauri.ini</code></span>
          <div class="flex items-center gap-2">
            <label for="vfsAssetInput" class="cursor-pointer text-xs px-2.5 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">
              Add VFS File
              <input id="vfsAssetInput" type="file" multiple class="hidden" />
            </label>
            <button id="btnApplyIni" class="text-xs px-2.5 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)]">Apply &amp; Reset</button>
          </div>
        </div>
        <textarea id="iniEditor" rows="9" class="w-full mono-scroll bg-[var(--background)] border border-[var(--border)] rounded p-2 text-[var(--foreground)]"></textarea>
        <div class="text-xs text-[var(--muted-foreground)]">Mounted VFS Files:</div>
        <ul id="vfsList" class="text-xs font-mono space-y-1 bg-[var(--background)] border border-[var(--border)] rounded p-2"></ul>
      </div>

      <!-- Tab 5: Memory -->
      <div id="tab-memory" class="tab-panel hidden space-y-2.5">
        <div class="flex flex-wrap items-center gap-1.5 text-xs">
          <input id="memAddrInput" type="text" value="0x00402000" class="font-mono w-32 px-2 py-1 rounded bg-[var(--background)] border border-[var(--border)]" />
          <button id="btnMemRead" class="px-2.5 py-1 rounded bg-[var(--primary)] text-[var(--primary-foreground)]">Inspect</button>
          <button class="mem-jump px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]" data-addr="0x00401000">.text</button>
          <button class="mem-jump px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]" data-addr="0x00402000">.data</button>
          <button class="mem-jump px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]" data-addr="0x00000400">CPU State</button>
          <button class="mem-jump px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]" data-addr="0x003fef80">Stack</button>
          <button id="btnJumpFb" class="px-2 py-1 rounded border border-[var(--border)] hover:bg-[var(--secondary)]">Framebuffer</button>
        </div>
        <pre id="memHexView" class="mono-scroll bg-[var(--background)] border border-[var(--border)] rounded p-2.5 overflow-auto max-h-[380px] whitespace-pre"></pre>
      </div>
    </section>
  </main>

  <script>
${bundledSrc}
  </script>

  <script>
    const SAMPLES = ${JSON.stringify(samplesB64)};

    function decodeBase64Bytes(b64) {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    const { createSmacSession, WebGLPresenter, CPU_STATUS, DEFAULT_ALPHA_CENTAURI_INI } = window.SmacTranspiler;

    const STATUS_LABELS = {
      0: 'RUNNING',
      1: 'YIELD_FRAME',
      2: 'HALTED',
      3: 'UNMAPPED_EIP',
      4: 'UNIMPLEMENTED_OP',
      5: 'CALLBACK_DONE',
    };

    const el = (id) => document.getElementById(id);
    const glCanvas = el('glCanvas');
    const palCanvas = el('palCanvas');
    const palCtx = palCanvas.getContext('2d');
    const presenter = new WebGLPresenter(glCanvas);

    let session = null;
    let currentExeBytes = null;
    let currentExeName = '';
    let running = true;
    let rafId = null;
    let framesInWindow = 0;
    let fpsTimerStart = performance.now();
    let activeTab = 'codegen';
    let extraVfsFiles = {};

    el('iniEditor').value = DEFAULT_ALPHA_CENTAURI_INI;

    function hex32(v) {
      return '0x' + (v >>> 0).toString(16).padStart(8, '0');
    }

    function drawPaletteBar() {
      if (!session) return;
      const pal = session.runtime.ddPalette;
      const w = palCanvas.width;
      const h = palCanvas.height;
      const cellW = w / 256;
      for (let i = 0; i < 256; i++) {
        const r = pal[i * 4 + 0];
        const g = pal[i * 4 + 1];
        const b = pal[i * 4 + 2];
        palCtx.fillStyle = \`rgb(\${r},\${g},\${b})\`;
        palCtx.fillRect(Math.floor(i * cellW), 0, Math.ceil(cellW), h);
      }
    }

    function updateRegistersUI() {
      if (!session) return;
      const r = session.getRegisters();
      const items = [
        ['EAX', r.eax], ['ECX', r.ecx], ['EDX', r.edx], ['EBX', r.ebx], ['ESP', r.esp],
        ['EBP', r.ebp], ['ESI', r.esi], ['EDI', r.edi], ['EIP', r.eip], ['EFLAGS', r.eflags],
      ];
      el('regsGrid').innerHTML = items.map(([k, v]) =>
        \`<div class="bg-[var(--background)] border border-[var(--border)] rounded px-2 py-1 flex items-center justify-between gap-2 min-w-0"><span class="text-[var(--muted-foreground)] shrink-0">\${k}</span><span class="truncate">\${hex32(v)}</span></div>\`
      ).join('');
      const f = r.eflags;
      el('flagsReadout').textContent =
        \`CF:\${f & 1 ? 1 : 0} PF:\${f & 4 ? 1 : 0} ZF:\${f & 0x40 ? 1 : 0} SF:\${f & 0x80 ? 1 : 0} DF:\${f & 0x400 ? 1 : 0} OF:\${f & 0x800 ? 1 : 0}\`;
      el('statInsts').textContent = r.instsExecuted.toLocaleString();
      const stLabel = STATUS_LABELS[r.status] || String(r.status);
      el('statStatus').textContent = r.status === 3 || r.status === 4 ? \`\${stLabel} @ \${hex32(r.lastFaultVa || r.eip)}\` : stLabel;
      el('statStatus').className = r.status >= 3 && r.status !== 5 ? 'text-[var(--error)]' : 'text-[var(--foreground)]';
    }

    function renderFunctionView() {
      if (!session) return;
      if (!session.transpiled.cfg) {
        const js = session.jitEngine?.stats || {};
        el('fnMeta').textContent = \`Demand-Driven WASM JIT · \${js.compiledRegions || 0} regions\`;
        el('x86View').textContent = \`JIT Mode active (retail PE32 > 256 KB).\\n\\nCompiled regions: \${js.compiledRegions || 0}\\nCompiled blocks: \${js.compiledBlocks || 0}\\nCompiled insns: \${js.compiledInsns || 0}\\nx87 FPU calls: \${js.x87Calls || 0}\\nInterp fallback calls: \${js.interpCalls || 0}\\n_SELFMOD steps: \${js.selfModSteps || 0}\\nTotal WASM bytes: \${((js.wasmBytesTotal || 0) / 1024).toFixed(1)} KB\`;
        el('watView').textContent = '; Regions are lifted on demand by WasmJitEngine.\\n; Switch to a sample EXE (Chiron / GDI / Selftest) to browse static CFG + WAT.';
        return;
      }
      const fnId = parseInt(el('selFunction').value, 10) || 0;
      const fn = session.transpiled.cfg.functions[fnId];
      const watFn = session.transpiled.watByFunction[fnId];
      if (!fn || !watFn) return;

      const curEip = session.getRegisters().eip >>> 0;
      el('fnMeta').textContent = \`VA \${hex32(fn.entryVa)} · \${fn.blocks.length} blocks\`;

      const lines = [];
      for (const blk of fn.blocks) {
        lines.push(\`; block_\${blk.localIdx} [\${hex32(blk.startVa)}..\${hex32(blk.endVa)}] -> \${blk.termKind}\`);
        for (const insn of blk.insns) {
          const marker = insn.va === curEip ? '► ' : '  ';
          lines.push(\`\${marker}\${hex32(insn.va)}: \${insn.text}\`);
        }
      }
      el('x86View').textContent = lines.join('\\n');
      el('watView').textContent = watFn.wat;
    }

    function populateStaticViews() {
      const { pe, cfg, stats, compatReport } = session.transpiled;
      if (cfg) {
        el('statWasmSize').textContent = \`\${(stats.wasmSizeBytes / 1024).toFixed(1)} KB\`;
        el('statCfg').textContent = \`\${stats.functionCount} fns · \${stats.blockCount} blks · \${stats.insnCount} ops\`;
        el('selFunction').innerHTML = cfg.functions.map((f) =>
          \`<option value="\${f.id}">\${f.name} (\${hex32(f.entryVa)}, \${f.blocks.length} blks)</option>\`
        ).join('');
      } else {
        el('statWasmSize').textContent = 'JIT';
        el('statCfg').textContent = 'Demand-driven regions';
        el('selFunction').innerHTML = '<option value="0">(WasmJitEngine active)</option>';
      }

      const covClass = compatReport.missing === 0 ? 'text-[var(--success)]' : 'text-[var(--warning)]';
      el('compatBadge').innerHTML =
        \`SMAC Win32 API Coverage: <strong class="\${covClass}">\${compatReport.coveragePct}%</strong> (\${compatReport.implemented} impl, \${compatReport.stubbed} stub, \${compatReport.missing} missing)\`;

      renderFunctionView();

      // PE32 summary & sections
      el('peSummaryBox').innerHTML = \`
        <div class="flex flex-wrap gap-x-4 gap-y-1 font-mono">
          <span>File: <strong>\${currentExeName}</strong></span>
          <span>ImageBase: <strong>\${hex32(pe.imageBase)}</strong></span>
          <span>EntryPoint: <strong>\${hex32(pe.entryPointVa)}</strong></span>
          <span>SizeOfImage: <strong>\${hex32(pe.sizeOfImage)}</strong></span>
        </div>
        <div class="text-[var(--muted-foreground)]">
          \${compatReport.smacMarkers.length ? compatReport.smacMarkers.join(' · ') : 'Generic Win32 i386 GUI executable'}
        </div>\`;

      el('peSectionsBody').innerHTML = pe.sections.map((s) => \`
        <tr>
          <td class="px-2.5 py-1">\${s.name}</td>
          <td class="px-2.5 py-1">\${hex32(s.va)}</td>
          <td class="px-2.5 py-1">0x\${s.virtualSize.toString(16)}</td>
          <td class="px-2.5 py-1 text-[var(--muted-foreground)]">\${[s.isExecutable ? 'X' : '', s.isReadable ? 'R' : '', s.isWritable ? 'W' : ''].filter(Boolean).join('')}</td>
        </tr>\`).join('');

      el('peImportsBody').innerHTML = pe.imports.map((imp) => {
        const badgeCls = imp.supportStatus === 'implemented'
          ? 'text-[var(--success)]'
          : imp.supportStatus === 'stubbed'
            ? 'text-[var(--warning)]'
            : 'text-[var(--error)]';
        return \`<tr>
          <td class="px-2.5 py-1">\${imp.dll}</td>
          <td class="px-2.5 py-1">\${imp.name}</td>
          <td class="px-2.5 py-1 text-[var(--muted-foreground)]">\${hex32(imp.iatVa)}</td>
          <td class="px-2.5 py-1 \${badgeCls}">\${imp.supportStatus}</td>
        </tr>\`;
      }).join('');

      refreshVfsList();
    }

    function refreshTraceUI() {
      if (!session) return;
      const hideNoisy = el('chkFilterNoisy').checked;
      const logs = session.runtime.debugLogs;
      el('debugLogsBox').textContent = logs.length ? logs.map((l) => \`[OutputDebugStringA] \${l}\`).join('\\n') : 'No OutputDebugStringA messages yet.';

      const counts = [...session.runtime.apiCounts.entries()].sort((a, b) => b[1] - a[1]);
      el('apiCountsBox').innerHTML = counts.slice(0, 14).map(([k, c]) =>
        \`<span class="px-2 py-0.5 rounded bg-[var(--background)] border border-[var(--border)] font-mono">\${k.replace(/^.*!/, '')}: <strong>\${c}</strong></span>\`
      ).join('');

      const rows = (hideNoisy ? session.runtime.importantTrace : session.runtime.trace).slice(-80).reverse();
      el('traceBody').innerHTML = rows.map((t) => \`
        <tr>
          <td class="px-2 py-1 text-[var(--muted-foreground)]">\${t.seq}</td>
          <td class="px-2 py-1">\${t.dll}!\${t.name}</td>
          <td class="px-2 py-1 text-[var(--muted-foreground)]">\${t.args.slice(0, 3).join(', ')}</td>
          <td class="px-2 py-1">\${t.ret}</td>
        </tr>\`).join('');
    }

    function refreshVfsList() {
      if (!session) return;
      el('vfsList').innerHTML = session.runtime.listVfsFiles().map((f) =>
        \`<li class="flex justify-between"><span>C:\\\\SMAC\\\\\${f.name}</span><span class="text-[var(--muted-foreground)]">\${f.size} bytes</span></li>\`
      ).join('');
    }

    function refreshMemoryDump() {
      if (!session) return;
      const raw = el('memAddrInput').value.trim();
      const addr = (raw.startsWith('0x') ? parseInt(raw, 16) : parseInt(raw, 10)) >>> 0;
      const u8 = session.getMemoryU8();
      const lines = [];
      for (let row = 0; row < 16; row++) {
        const rowAddr = (addr + row * 16) >>> 0;
        if (rowAddr + 16 > u8.length) break;
        const hexParts = [];
        let ascii = '';
        for (let col = 0; col < 16; col++) {
          const b = u8[rowAddr + col];
          hexParts.push(b.toString(16).padStart(2, '0'));
          ascii += b >= 32 && b < 127 ? String.fromCharCode(b) : '.';
        }
        lines.push(\`\${hex32(rowAddr)}  \${hexParts.slice(0, 8).join(' ')}  \${hexParts.slice(8).join(' ')}  |\${ascii}|\`);
      }
      el('memHexView').textContent = lines.join('\\n') || '(address out of linear memory bounds)';
    }

    async function loadBinary(bytes, filename, sampleKey = null, mountedFsProvider = null) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      currentExeBytes = bytes;
      currentExeName = filename;
      const useJit = bytes.length > 262144;

      document.querySelectorAll('.sample-btn').forEach((btn) => {
        const active = btn.dataset.sample === sampleKey;
        btn.classList.toggle('bg-[var(--primary)]', active);
        btn.classList.toggle('text-[var(--primary-foreground)]', active);
      });

      if (sampleKey === 'chiron') {
        el('controlsHint').firstElementChild.textContent =
          'Click: Terraform · Right-Click: Toggle Fungus · WASD/Arrows: Pan · P: Palette · R: New Map';
      } else if (sampleKey === 'gdi') {
        el('controlsHint').firstElementChild.textContent =
          'GDI DirectDraw=0 Orbital Radar · Click anywhere on canvas to trigger sonar ping';
      } else if (sampleKey === 'selftest') {
        el('controlsHint').firstElementChild.textContent =
          '12-Case IA-32 & Win32 ABI Verification Suite (Green = PASS, Red = FAIL)';
      } else {
        el('controlsHint').firstElementChild.textContent =
          useJit ? 'Retail PE32 running in demand-driven WASM JIT mode — mouse & keyboard forwarded to Win32 queue' : 'Custom Win32 PE32 binary loaded — inspect Compatibility Matrix, CFG, and live execution';
      }

      const vfsFiles = {
        ...extraVfsFiles,
        'Alpha Centauri.ini': el('iniEditor').value,
      };

      session = await createSmacSession(bytes, {
        useJit,
        fsProvider: mountedFsProvider,
        maxBlocks: 4000,
        vfsFiles,
        onPresent: (frame, memU8) => {
          if (glCanvas.width !== frame.width || glCanvas.height !== frame.height) {
            glCanvas.width = frame.width;
            glCanvas.height = frame.height;
            glCanvas.style.aspectRatio = \`\${frame.width} / \${frame.height}\`;
          }
          el('fbResTag').textContent = \`\${frame.width}×\${frame.height} (\${frame.bpp}bpp)\`;
          presenter.present(memU8, frame);
          drawPaletteBar();
        },
      });

      el('activeBinarySubtitle').textContent = useJit
        ? \`\${filename} · PE32 i386 @ \${hex32(session.transpiled.pe.imageBase)} → WasmJitEngine (demand-driven)\`
        : \`\${filename} · PE32 i386 @ \${hex32(session.transpiled.pe.imageBase)} → \${session.transpiled.stats.functionCount} WASM funcs\`;
      populateStaticViews();

      // Run initial frame immediately so first render is visible on frame 0
      const initStatus = session.runFrame(useJit ? 1500000 : 2000000);
      updateRegistersUI();
      refreshTraceUI();
      refreshMemoryDump();

      running = initStatus === CPU_STATUS.YIELD_FRAME || initStatus === CPU_STATUS.RUNNING;
      el('btnRunPause').textContent = running ? 'Pause' : 'Run';
      framesInWindow = 0;
      fpsTimerStart = performance.now();
      scheduleTick();
    }

    function scheduleTick() {
      if (!running || !session) return;
      rafId = requestAnimationFrame(() => {
        if (!running || !session) return;
        const st = session.runFrame();
        framesInWindow++;
        const now = performance.now();
        if (now - fpsTimerStart >= 450) {
          const fps = Math.round((framesInWindow * 1000) / (now - fpsTimerStart));
          el('statFps').textContent = String(fps);
          framesInWindow = 0;
          fpsTimerStart = now;
          updateRegistersUI();
          if (activeTab === 'trace') refreshTraceUI();
          if (activeTab === 'memory') refreshMemoryDump();
        }
        if (st === CPU_STATUS.HALTED || st === CPU_STATUS.UNMAPPED_EIP || st === CPU_STATUS.UNIMPLEMENTED_OP) {
          running = false;
          el('btnRunPause').textContent = 'Run';
          updateRegistersUI();
          refreshTraceUI();
          return;
        }
        scheduleTick();
      });
    }

    // Event Wiring
    document.querySelectorAll('.sample-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = SAMPLES[btn.dataset.sample];
        loadBinary(decodeBase64Bytes(s.b64), s.filename, btn.dataset.sample);
      });
    });

    el('fileExeInput').addEventListener('change', async (ev) => {
      const file = ev.target.files?.[0];
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      await loadBinary(bytes, file.name, null);
    });

    el('folderMountInput').addEventListener('change', async (ev) => {
      const list = [...(ev.target.files || [])];
      if (!list.length) return;
      const fileMap = new Map();
      const byBase = new Map();
      let exeBytes = null;
      let exeName = 'terran.exe';
      for (const f of list) {
        const rel = (f.webkitRelativePath || f.name).replace(/^[^/]+\\//, '').toLowerCase();
        if (rel.startsWith('movies/')) continue;
        const bytes = new Uint8Array(await f.arrayBuffer());
        fileMap.set(rel, bytes);
        const base = rel.split('/').pop();
        if (!byBase.has(base)) byBase.set(base, bytes);
        if (base === 'terran.exe') { exeBytes = bytes; exeName = 'terran.exe'; }
        else if (!exeBytes && base === 'terranx.exe') { exeBytes = bytes; exeName = 'terranx.exe'; }
      }
      if (!exeBytes) {
        el('activeBinarySubtitle').textContent = 'No terran.exe found in selected folder';
        return;
      }
      const mountedFs = {
        readFile(winPath) {
          const cleaned = (winPath || '').replace(/\\\\/g, '/').replace(/^[A-Za-z]:\\/*/,'').replace(/^smac\\//i, '').replace(/^\\.\\//, '').toLowerCase();
          return fileMap.get(cleaned) || byBase.get(cleaned.split('/').pop()) || null;
        },
        listFiles() {
          return [...fileMap.entries()].map(([p, b]) => ({ path: p, name: p.split('/').pop(), size: b.length }));
        },
      };
      await loadBinary(exeBytes, exeName, null, mountedFs);
    });

    el('vfsAssetInput').addEventListener('change', async (ev) => {
      for (const file of ev.target.files || []) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        extraVfsFiles[file.name] = bytes;
        if (session) session.runtime.setVfsFile(file.name, bytes);
      }
      refreshVfsList();
    });

    el('btnApplyIni').addEventListener('click', async () => {
      if (currentExeBytes) await loadBinary(currentExeBytes, currentExeName, null);
    });

    el('btnRunPause').addEventListener('click', () => {
      if (!session) return;
      running = !running;
      el('btnRunPause').textContent = running ? 'Pause' : 'Run';
      if (running) scheduleTick();
    });

    el('btnStep').addEventListener('click', () => {
      if (!session) return;
      running = false;
      el('btnRunPause').textContent = 'Run';
      session.stepBlock();
      updateRegistersUI();
      renderFunctionView();
      refreshTraceUI();
      refreshMemoryDump();
    });

    el('btnReset').addEventListener('click', () => {
      if (!session) return;
      session.reset();
      session.runFrame();
      updateRegistersUI();
      refreshTraceUI();
      refreshMemoryDump();
    });

    el('btnDlWasm').addEventListener('click', () => {
      if (!session || !session.transpiled.wasmBytes) return;
      const blob = new Blob([session.transpiled.wasmBytes], { type: 'application/wasm' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = currentExeName.replace(/\\.exe$/i, '') + '.wasm';
      a.click();
    });

    el('btnDlWat').addEventListener('click', () => {
      if (!session || !session.transpiled.watText) return;
      const blob = new Blob([session.transpiled.watText], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = currentExeName.replace(/\\.exe$/i, '') + '.wat';
      a.click();
    });

    el('chkNearest').addEventListener('change', (e) => {
      presenter.setFilter(e.target.checked);
      presenter.draw();
    });
    el('chkScanlines').addEventListener('change', (e) => {
      presenter.setScanlines(e.target.checked ? 1.0 : 0.0);
      presenter.draw();
    });

    // Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach((b) => b.setAttribute('aria-selected', b === btn ? 'true' : 'false'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
        el(\`tab-\${activeTab}\`).classList.remove('hidden');
        if (activeTab === 'trace') refreshTraceUI();
        if (activeTab === 'memory') refreshMemoryDump();
        if (activeTab === 'codegen') renderFunctionView();
      });
    });

    el('selFunction').addEventListener('change', renderFunctionView);
    el('chkFilterNoisy').addEventListener('change', refreshTraceUI);
    el('btnRefreshTrace').addEventListener('click', refreshTraceUI);
    el('btnMemRead').addEventListener('click', refreshMemoryDump);
    document.querySelectorAll('.mem-jump').forEach((btn) => {
      btn.addEventListener('click', () => {
        el('memAddrInput').value = btn.dataset.addr;
        refreshMemoryDump();
      });
    });
    el('btnJumpFb').addEventListener('click', () => {
      const f = session?.getLatestFrame();
      if (f?.fbPtr) {
        el('memAddrInput').value = hex32(f.fbPtr);
        refreshMemoryDump();
      }
    });

    // Canvas Mouse & Keyboard -> Win32 WM_* queue
    function canvasToGuestXY(ev) {
      const rect = glCanvas.getBoundingClientRect();
      const fw = session?.getLatestFrame()?.width || 320;
      const fh = session?.getLatestFrame()?.height || 200;
      const x = Math.max(0, Math.min(fw - 1, Math.floor(((ev.clientX - rect.left) / rect.width) * fw)));
      const y = Math.max(0, Math.min(fh - 1, Math.floor(((ev.clientY - rect.top) / rect.height) * fh)));
      el('cursorCoords').textContent = \`x: \${x}, y: \${y}\`;
      return [x, y];
    }

    glCanvas.addEventListener('mousemove', (ev) => {
      if (!session) return;
      const [x, y] = canvasToGuestXY(ev);
      session.runtime.pushMouseMove(x, y);
    });
    glCanvas.addEventListener('mousedown', (ev) => {
      if (!session) return;
      glCanvas.focus();
      const [x, y] = canvasToGuestXY(ev);
      session.runtime.pushMouseButton(ev.button, true, x, y);
      if (!running) session.runFrame();
    });
    glCanvas.addEventListener('mouseup', (ev) => {
      if (!session) return;
      const [x, y] = canvasToGuestXY(ev);
      session.runtime.pushMouseButton(ev.button, false, x, y);
    });
    glCanvas.addEventListener('contextmenu', (ev) => ev.preventDefault());

    glCanvas.addEventListener('keydown', (ev) => {
      if (!session) return;
      const vk = ev.keyCode || 0;
      if (vk) {
        if ([37, 38, 39, 40].includes(vk)) ev.preventDefault();
        session.runtime.pushKey(vk, true);
        if (!running) session.runFrame();
      }
    });
    glCanvas.addEventListener('keyup', (ev) => {
      if (!session) return;
      if (ev.keyCode) session.runtime.pushKey(ev.keyCode, false);
    });

    // Global Drag-and-Drop for .exe or VFS assets
    window.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      el('dropOverlay').classList.remove('hidden');
    });
    window.addEventListener('dragleave', (ev) => {
      if (ev.target === el('dropOverlay')) el('dropOverlay').classList.add('hidden');
    });
    window.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      el('dropOverlay').classList.add('hidden');
      for (const file of ev.dataTransfer?.files || []) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (/\\.exe$/i.test(file.name)) {
          await loadBinary(bytes, file.name, null);
        } else {
          extraVfsFiles[file.name] = bytes;
          if (/\\.ini$/i.test(file.name)) {
            el('iniEditor').value = new TextDecoder().decode(bytes);
          }
          if (session) session.runtime.setVfsFile(file.name, bytes);
          refreshVfsList();
        }
      }
    });

    window.addEventListener('themechange', () => {
      drawPaletteBar();
      presenter.draw();
    });

    // Boot default sample: Planet Chiron DirectDraw!
    loadBinary(decodeBase64Bytes(SAMPLES.chiron.b64), SAMPLES.chiron.filename, 'chiron');
  </script>
</body>
</html>
`;

const webOut = path.join(webDir, 'workbench.html');
fs.writeFileSync(webOut, html, 'utf8');
console.log(`Built standalone workbench: ${webOut} (${(html.length / 1024).toFixed(1)} KB)`);
