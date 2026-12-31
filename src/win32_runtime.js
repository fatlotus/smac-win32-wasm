import {
  CALLBACK_RET_VA,
  COM_THUNK_BASE,
  CPU_OFF,
  CPU_STATE_ADDR,
  CPU_STATUS,
  FAST_THUNK_OFF,
  FAST_THUNK_OP,
  FAST_THUNK_STATE_ADDR,
  HEAP_BASE,
  MAX_WASM_PAGES,
  TLS_TABLE_ADDR,
  TLS_TABLE_SLOTS,
  WASM_PAGE_SIZE,
} from './memory_layout.js';
import { drawBitmapText, drawGdiText, findNearestPaletteIndex, getGdiTextMetrics, measureGdiText } from './gdi_font.js';

export const WM = {
  NULL: 0x0000,
  CREATE: 0x0001,
  DESTROY: 0x0002,
  PAINT: 0x000F,
  CLOSE: 0x0010,
  QUIT: 0x0012,
  KEYDOWN: 0x0100,
  KEYUP: 0x0101,
  CHAR: 0x0102,
  TIMER: 0x0113,
  MOUSEMOVE: 0x0200,
  LBUTTONDOWN: 0x0201,
  LBUTTONUP: 0x0202,
  RBUTTONDOWN: 0x0204,
  RBUTTONUP: 0x0205,
  MOUSEWHEEL: 0x020A,
};

export const DEFAULT_ALPHA_CENTAURI_INI = `[Alpha Centauri]
DirectDraw=1
Width=320
Height=200
ColorDepth=8
ds3d=0
eax=0
DisableOpeningMovie=1
FactionTheme=Chiron
ShowGrid=1
`;

export function createDefaultPaletteRGBA() {
  const pal = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    pal[i * 4 + 0] = i;
    pal[i * 4 + 1] = i;
    pal[i * 4 + 2] = i;
    pal[i * 4 + 3] = 255;
  }
  return pal;
}

export class Win32Runtime {
  constructor({ memory, pe, fsProvider = null, onPresent = null, onDebugPrint = null, onVfsWrite = null, onVfsDelete = null, traceEnabled = true }) {
    this.memory = memory;
    this._buf = null;
    this._u8 = null;
    this._dv = null;
    this._u32 = null;
    this.pe = pe;
    this.fsProvider = fsProvider;
    this.onPresent = onPresent;
    this.onDebugPrint = onDebugPrint;
    this.onVfsWrite = onVfsWrite;
    this.onVfsDelete = onVfsDelete;
    this.traceEnabled = traceEnabled !== false;
    this.wasmExports = null;
    this.execEngine = null;

    this.heapPtr = HEAP_BASE;
    this.nextHandle = 0x1000;
    this.lastError = 0;
    this.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS) >>> 2] = 0;
    this.startTimeMs = Date.now();
    this.frameCount = 0;

    // Virtual File System + directories + mappings + mmio
    this.vfs = new Map();
    this.vfsDirs = new Map([
      ['', ''],
      ['saves', 'saves'],
      ['saves/auto', 'auto'],
      ['maps', 'maps'],
      ['scenarios', 'scenarios'],
    ]);
    this._fsProviderDirsIndexed = false;
    this.openFiles = new Map();
    this.fileMappings = new Map();
    this.mmioHandles = new Map();
    this.currentDir = 'C:\\SMAC';
    this.envVars = new Map();
    this.setVfsText('Alpha Centauri.ini', DEFAULT_ALPHA_CENTAURI_INI);
    this.setVfsText('README_VFS.txt', 'Virtual SMAC filesystem mounted at C:\\SMAC\\');

    // Window / GDI / DirectDraw state
    this.windowClasses = new Map();
    this.windows = new Map();
    this.primaryHwnd = 0;
    this.focusedHwnd = 0;
    this.dcs = new Map();
    this.gdiObjects = new Map();
    this.msgQueue = [];
    this.dirtyPaint = false;
    this.timers = [];
    this.mmTimers = new Map();
    this.keyState = new Uint8Array(256);
    this.asyncKeyState = new Uint8Array(256);
    this.mouseX = 160;
    this.mouseY = 100;
    this.cursorShowCount = 0;
    this.inCallbackDepth = 0;

    this.lastTimePollInsts = 0;
    this.timeSpinStreak = 0;
    this.lastYieldReason = null;

    // DirectDraw surfaces & palette
    this.ddPalette = createDefaultPaletteRGBA();
    this._paletteDirty = true;
    this.paletteVersion = 1;
    this.ddDisplayWidth = 320;
    this.ddDisplayHeight = 200;
    this.ddDisplayBpp = 8;
    this.ddSurfaces = new Map();
    this.ddPrimarySurface = 0;
    this.ddBackSurface = 0;
    this.ddPalettes = new Map();
    this.ddAllocations = new Map();
    this._freeBlocks = new Map();
    this._freeBlockCount = 0;
    this._fsProviderFileList = null;

    // Window presentation surface (used by GDI BitBlt)
    this.hasDisplayMode = false;
    this.gdiScreenPtr = 0;
    this.gdiScreenW = 320;
    this.gdiScreenH = 200;
    this.gdiScreenBpp = 32;
    this.gdiScreenAllocBytes = 640 * 480 * 4;
    this.lastPresentedSurf = null;

    // Dynamic library loading & synthetic thunks
    this.loadedLibs = new Map();
    this.syntheticLibCounter = 0x70000000;
    this.syntheticProcMap = new Map();

    // Trace telemetry
    this.trace = [];
    this.importantTrace = [];
    this.traceSeq = 0;
    this.maxTrace = 300;
    this.apiCounts = new Map();
    this.debugLogs = [];
    this.tlsSlots = new Map();
    this.nextTls = 1;

    // Thunk dispatch table
    this.thunks = new Map();
    this.comMethodMap = new Map();
    this.nextComThunkVa = COM_THUNK_BASE;

    this._stockWhiteBrush = this._allocHandle({ kind: 'brush', color: 0x00FFFFFF, stock: true });
    this._stockBlackBrush = this._allocHandle({ kind: 'brush', color: 0x00000000, stock: true });

    this._installImportThunks();
    this._setupPreallocatedBuffers();
  }

  attachWasmExports(exports) {
    this.wasmExports = exports;
  }

  attachExecutionEngine(engine) {
    this.execEngine = engine;
  }

  _syncViews() {
    const buf = this.memory.buffer;
    if (this._buf !== buf) {
      this._buf = buf;
      this._u8 = new Uint8Array(buf);
      this._dv = new DataView(buf);
      this._u32 = new Uint32Array(buf);
    }
  }

  get u8() {
    this._syncViews();
    return this._u8;
  }

  get dv() {
    this._syncViews();
    return this._dv;
  }

  get u32() {
    this._syncViews();
    return this._u32;
  }

  get lastError() {
    return this.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.LAST_ERROR) >>> 2] >>> 0;
  }

  set lastError(val) {
    this.u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.LAST_ERROR) >>> 2] = val >>> 0;
  }

  get paletteDirty() {
    return this._paletteDirty;
  }

  set paletteDirty(val) {
    const b = Boolean(val);
    this._paletteDirty = b;
    if (b) this.paletteVersion++;
  }

  syncFastTime() {
    const now = (Date.now() - this.startTimeMs) >>> 0;
    const u32 = this.u32;
    u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_MS) >>> 2] = now;
    u32[(FAST_THUNK_STATE_ADDR + FAST_THUNK_OFF.TIME_POLLS) >>> 2] = 32;
    return now;
  }

  _handleTimePoll() {
    const now = this.syncFastTime();
    this.returnStdcall(0, now);
    const instsNow = this.getReg(CPU_OFF.INSTS_EXECUTED);
    const dInsts = (instsNow - this.lastTimePollInsts) >>> 0;
    this.lastTimePollInsts = instsNow;
    if (dInsts < 2000) {
      this.timeSpinStreak++;
      const threshold = this.traceEnabled ? 32 : 2;
      if (this.timeSpinStreak >= threshold && this.inCallbackDepth === 0) {
        this.timeSpinStreak = 0;
        this.lastYieldReason = 'time_spin';
        return CPU_STATUS.YIELD_FRAME;
      }
    } else {
      this.timeSpinStreak = 0;
    }
    return CPU_STATUS.RUNNING;
  }

  ensureCapacity(endAddr) {
    const currentBytes = this.memory.buffer.byteLength;
    if (endAddr <= currentBytes) return;
    const neededPages = Math.ceil((endAddr - currentBytes) / WASM_PAGE_SIZE);
    const currentPages = currentBytes / WASM_PAGE_SIZE;
    const targetGrow = Math.min(Math.max(neededPages, 128), Math.max(neededPages, MAX_WASM_PAGES - currentPages));
    try {
      this.memory.grow(targetGrow);
    } catch {
      this.memory.grow(neededPages);
    }
    this._syncViews();
  }

  _freeBlock(ptr, size) {
    const sz = size | 0;
    if (!ptr || sz < 4096 || this._freeBlockCount >= 128) return;
    let bucket = this._freeBlocks.get(sz);
    if (!bucket) {
      bucket = [];
      this._freeBlocks.set(sz, bucket);
    }
    bucket.push(ptr >>> 0);
    this._freeBlockCount++;
  }

  alloc(size, align = 16) {
    const sz = Math.max(4, size | 0);
    if (sz >= 4096 && align <= 16) {
      let bucket = this._freeBlocks.get(sz);
      let bucketKey = sz;
      if (!bucket || bucket.length === 0) {
        const maxReuse = Math.ceil(sz * 1.25);
        for (const [bSize, bList] of this._freeBlocks.entries()) {
          if (bSize >= sz && bSize <= maxReuse && bList.length > 0) {
            bucket = bList;
            bucketKey = bSize;
            break;
          }
        }
      }
      if (bucket && bucket.length > 0) {
        const ptr = bucket.pop();
        this._freeBlockCount--;
        if (bucket.length === 0) this._freeBlocks.delete(bucketKey);
        this.u8.fill(0, ptr, ptr + sz);
        return ptr >>> 0;
      }
    }
    const aligned = (this.heapPtr + align - 1) & ~(align - 1);
    const end = aligned + sz;
    this.ensureCapacity(end + 4096);
    this.heapPtr = end;
    this.u8.fill(0, aligned, aligned + sz);
    return aligned >>> 0;
  }

  writeCString(addr, str) {
    const u8 = this.u8;
    const enc = new TextEncoder().encode(str);
    u8.set(enc, addr);
    u8[addr + enc.length] = 0;
    return enc.length;
  }

  allocCString(str) {
    const enc = new TextEncoder().encode(str);
    const ptr = this.alloc(enc.length + 1, 4);
    this.u8.set(enc, ptr);
    this.u8[ptr + enc.length] = 0;
    return ptr;
  }

  readCString(addr, maxLen = 512) {
    if (!addr || addr >= this.memory.buffer.byteLength) return '';
    const u8 = this.u8;
    let out = '';
    const limit = Math.min(u8.length, (addr >>> 0) + maxLen);
    for (let i = addr >>> 0; i < limit; i++) {
      const b = u8[i];
      if (b === 0) break;
      out += String.fromCharCode(b);
    }
    return out;
  }

  readArg(n) {
    const u32 = this.u32;
    const esp = u32[(CPU_STATE_ADDR + CPU_OFF.ESP) >>> 2];
    const addr = (esp + 4 + n * 4) >>> 0;
    if (addr + 4 > this._buf.byteLength) return 0;
    return (addr & 3) === 0 ? u32[addr >>> 2] : this._dv.getUint32(addr, true);
  }

  getReg(off) {
    return this.u32[(CPU_STATE_ADDR + off) >>> 2];
  }

  setReg(off, val) {
    this.u32[(CPU_STATE_ADDR + off) >>> 2] = val >>> 0;
  }

  // Standard __stdcall return: pop return VA, clean argCount * 4 bytes, write EAX & EIP
  returnStdcall(argCount, retVal) {
    const u32 = this.u32;
    const base = CPU_STATE_ADDR >>> 2;
    const esp = u32[base + (CPU_OFF.ESP >>> 2)];
    const retVa = (esp & 3) === 0 ? u32[esp >>> 2] : this._dv.getUint32(esp, true);
    u32[base + (CPU_OFF.EAX >>> 2)] = retVal >>> 0;
    u32[base + (CPU_OFF.ESP >>> 2)] = (esp + 4 + argCount * 4) >>> 0;
    u32[base + (CPU_OFF.EIP >>> 2)] = retVa >>> 0;
    return CPU_STATUS.RUNNING;
  }

  returnCdecl(retVal) {
    const u32 = this.u32;
    const base = CPU_STATE_ADDR >>> 2;
    const esp = u32[base + (CPU_OFF.ESP >>> 2)];
    const retVa = (esp & 3) === 0 ? u32[esp >>> 2] : this._dv.getUint32(esp, true);
    u32[base + (CPU_OFF.EAX >>> 2)] = retVal >>> 0;
    u32[base + (CPU_OFF.ESP >>> 2)] = (esp + 4) >>> 0;
    u32[base + (CPU_OFF.EIP >>> 2)] = retVa >>> 0;
    return CPU_STATUS.RUNNING;
  }

  // --- VFS Helpers ---

  getCurrentDirRel() {
    const cleaned = String(this.currentDir || 'C:\\SMAC')
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:\/*/, '')
      .replace(/^smac(?:\/|$)/i, '')
      .replace(/^\/+|\/+$/g, '');
    return cleaned.toLowerCase();
  }

  resolveVfsRel(pathStr) {
    const raw = String(pathStr || '').trim().replace(/\\/g, '/');
    if (!raw) return this.getCurrentDirRel();
    const isAbs = /^[A-Za-z]:/.test(raw) || raw.startsWith('/');
    let work = raw.replace(/^[A-Za-z]:\/*/, '').replace(/^\/+/, '');
    if (isAbs) {
      work = work.replace(/^smac(?:\/|$)/i, '');
    } else {
      const cwd = this.getCurrentDirRel();
      if (cwd) work = `${cwd}/${work}`;
    }
    const stack = [];
    for (const seg of work.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(seg.toLowerCase());
    }
    return stack.join('/');
  }

  _registerVfsDir(relDir, rawDisplayPath = '') {
    const normRel = String(relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!normRel) {
      this.vfsDirs.set('', '');
      return;
    }
    const rawCleaned = String(rawDisplayPath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:\/*/, '')
      .replace(/^smac(?:\/|$)/i, '')
      .replace(/^\/+|\/+$/g, '');
    const rawSegs = rawCleaned.split('/').filter((s) => s && s !== '.' && s !== '..');
    const relSegs = normRel.split('/').filter(Boolean);
    const useRaw = rawSegs.length === relSegs.length;
    let prefix = '';
    for (let i = 0; i < relSegs.length; i++) {
      prefix = prefix ? `${prefix}/${relSegs[i]}` : relSegs[i];
      if (!this.vfsDirs.has(prefix)) {
        const display = useRaw ? rawSegs[i] : relSegs[i];
        this.vfsDirs.set(prefix, display || relSegs[i]);
      }
    }
  }

  _registerVfsParents(relFilePath, rawPath = '') {
    const norm = String(relFilePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const slash = norm.lastIndexOf('/');
    if (slash <= 0) return;
    const relDir = norm.slice(0, slash);
    const rawNorm = String(rawPath || '').replace(/\\/g, '/');
    const rawSlash = rawNorm.lastIndexOf('/');
    const rawDir = rawSlash > 0 ? rawNorm.slice(0, rawSlash) : '';
    this._registerVfsDir(relDir, rawDir);
  }

  _ensureProviderFileList() {
    if (this._fsProviderFileList) return this._fsProviderFileList;
    if (!this.fsProvider || typeof this.fsProvider.listFiles !== 'function') {
      this._fsProviderFileList = [];
      this._fsProviderDirsIndexed = true;
      return this._fsProviderFileList;
    }
    this._fsProviderFileList = this.fsProvider.listFiles().map((f) => {
      const rawPath = String(f.path || f.name || '').replace(/\\/g, '/');
      const fPath = rawPath.toLowerCase();
      const slash = fPath.lastIndexOf('/');
      const dir = slash >= 0 ? fPath.slice(0, slash) : '';
      if (dir) {
        const rawSlash = rawPath.lastIndexOf('/');
        this._registerVfsDir(dir, rawSlash >= 0 ? rawPath.slice(0, rawSlash) : '');
      }
      return {
        name: f.name,
        nameLower: f.name.toLowerCase(),
        dir,
        size: f.size || 0,
      };
    });
    this._fsProviderDirsIndexed = true;
    return this._fsProviderFileList;
  }

  _hasVfsDir(relDir) {
    this._ensureProviderFileList();
    return this.vfsDirs.has(String(relDir || '').replace(/^\/+|\/+$/g, '').toLowerCase());
  }

  _listChildDirs(parentRelDir) {
    this._ensureProviderFileList();
    const parent = String(parentRelDir || '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const out = [];
    for (const [rel, displayName] of this.vfsDirs.entries()) {
      if (!rel) continue;
      if (parent === '') {
        if (!rel.includes('/')) out.push({ rel, name: displayName });
      } else if (rel.startsWith(`${parent}/`)) {
        const rest = rel.slice(parent.length + 1);
        if (rest && !rest.includes('/')) out.push({ rel, name: displayName });
      }
    }
    out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return out;
  }

  normalizeVfsRel(pathStr) {
    const cleaned = (pathStr || '')
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:\/*/, '')
      .replace(/^smac\//i, '')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '');
    return cleaned.split('/').filter((p) => p && p !== '.').join('/').toLowerCase();
  }

  normalizeVfsName(pathStr) {
    const cleaned = (pathStr || '').replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
    const parts = cleaned.split('/').filter((p) => p && p !== '.');
    return (parts[parts.length - 1] || cleaned).toLowerCase();
  }

  _setVfsFileResolved(relPath, displayPath, bytes) {
    const normRel = this.normalizeVfsRel(relPath) || this.normalizeVfsName(displayPath || relPath);
    const norm = this.normalizeVfsName(normRel || displayPath);
    const baseName = String(displayPath || relPath || '').split(/[\\/]/).pop() || norm;
    this._registerVfsParents(normRel, displayPath || normRel);
    this.vfs.set(norm, { name: baseName, rel: normRel, bytes: new Uint8Array(bytes) });
  }

  setVfsFile(name, bytes) {
    const norm = this.normalizeVfsName(name);
    const rel = this.resolveVfsRel(name) || norm;
    this._registerVfsParents(rel, name);
    this.vfs.set(norm, { name: name.split(/[\\/]/).pop() || name, rel, bytes: new Uint8Array(bytes) });
  }

  setVfsText(name, text) {
    this.setVfsFile(name, new TextEncoder().encode(text));
  }

  getVfsFile(name) {
    const norm = this.normalizeVfsName(name);
    const hit = this.vfs.get(norm);
    if (hit) return hit;
    if (this.fsProvider && typeof this.fsProvider.readFile === 'function') {
      const bytes = this.fsProvider.readFile(name);
      if (bytes) {
        const rel = this.normalizeVfsRel(name) || norm;
        const entry = { name: (name || '').split(/[\\/]/).pop() || name, rel, bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes) };
        this.vfs.set(norm, entry);
        return entry;
      }
    }
    return null;
  }

  listVfsFiles() {
    return [...this.vfs.values()].map((f) => ({ name: f.name, size: f.bytes.length }));
  }

  readIniValue(filename, section, key) {
    const file = this.getVfsFile(filename);
    if (!file) return null;
    const text = new TextDecoder().decode(file.bytes);
    let curSec = '';
    const targetSec = (section || '').trim().toLowerCase();
    const targetKey = (key || '').trim().toLowerCase();
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) continue;
      if (line.startsWith('[') && line.endsWith(']')) {
        curSec = line.slice(1, -1).trim().toLowerCase();
        continue;
      }
      if (curSec === targetSec) {
        const eq = line.indexOf('=');
        if (eq > 0) {
          const k = line.slice(0, eq).trim().toLowerCase();
          if (k === targetKey) return line.slice(eq + 1).trim();
        }
      }
    }
    return null;
  }

  writeIniValue(filename, section, key, value) {
    const file = this.getVfsFile(filename);
    const text = file ? new TextDecoder().decode(file.bytes) : '';
    const lines = text ? text.split(/\r?\n/) : [];
    const targetSec = (section || '').trim().toLowerCase();
    const targetKey = (key || '').trim().toLowerCase();
    let curSec = '';
    let secIdx = -1;
    let keyIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('[') && line.endsWith(']')) {
        curSec = line.slice(1, -1).trim().toLowerCase();
        if (curSec === targetSec) secIdx = i;
        continue;
      }
      if (curSec === targetSec) {
        const eq = line.indexOf('=');
        if (eq > 0 && line.slice(0, eq).trim().toLowerCase() === targetKey) {
          keyIdx = i;
          break;
        }
      }
    }
    if (keyIdx >= 0) {
      if (value === null) lines.splice(keyIdx, 1);
      else lines[keyIdx] = `${key}=${value}`;
    } else if (value !== null) {
      if (secIdx >= 0) {
        lines.splice(secIdx + 1, 0, `${key}=${value}`);
      } else {
        lines.push(`[${section}]`, `${key}=${value}`);
      }
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const targetRel = file?.rel || this.normalizeVfsRel(filename) || this.normalizeVfsName(filename);
    this._setVfsFileResolved(
      targetRel,
      file?.name || filename,
      new TextEncoder().encode(lines.join('\r\n') + '\r\n'),
    );
    if (typeof this.onVfsWrite === 'function') {
      const norm = this.normalizeVfsName(filename);
      const v = this.vfs.get(norm);
      if (v) this.onVfsWrite(v.rel || norm, v.bytes);
    }
  }

  // --- Input & Timer Injection ---

  pushMessage(message, wParam = 0, lParam = 0, hwnd = this.primaryHwnd) {
    this.msgQueue.push({
      hwnd: hwnd || this.primaryHwnd || 0x1001,
      message: message >>> 0,
      wParam: wParam >>> 0,
      lParam: lParam >>> 0,
      time: (Date.now() - this.startTimeMs) >>> 0,
      x: this.mouseX | 0,
      y: this.mouseY | 0,
    });
  }

  pushMouseMove(x, y, buttons = 0) {
    this.mouseX = x | 0;
    this.mouseY = y | 0;
    const wp = buttons >>> 0;
    const lParam = (((this.mouseY & 0xFFFF) << 16) | (this.mouseX & 0xFFFF)) >>> 0;
    for (let i = this.msgQueue.length - 1; i >= 0; i--) {
      const m = this.msgQueue[i];
      if (m.message === WM.TIMER) continue;
      if (m.message === WM.MOUSEMOVE && m.wParam === wp) {
        m.lParam = lParam;
        m.x = this.mouseX;
        m.y = this.mouseY;
        m.time = (Date.now() - this.startTimeMs) >>> 0;
        return;
      }
      break;
    }
    this.pushMessage(WM.MOUSEMOVE, wp, lParam);
  }

  pushMouseButton(button, down, x, y) {
    this.mouseX = x | 0;
    this.mouseY = y | 0;
    const lParam = ((this.mouseY & 0xFFFF) << 16) | (this.mouseX & 0xFFFF);
    if (button === 0) {
      this.keyState[0x01] = down ? 0x80 : 0;
      this.asyncKeyState[0x01] = down ? 0x80 : 0;
      this.pushMessage(down ? WM.LBUTTONDOWN : WM.LBUTTONUP, down ? 1 : 0, lParam);
    } else if (button === 2) {
      this.keyState[0x02] = down ? 0x80 : 0;
      this.asyncKeyState[0x02] = down ? 0x80 : 0;
      this.pushMessage(down ? WM.RBUTTONDOWN : WM.RBUTTONUP, down ? 2 : 0, lParam);
    }
  }

  pushMouseWheel(delta, x, y, buttons = 0) {
    this.mouseX = x | 0;
    this.mouseY = y | 0;
    const wParam = ((((delta | 0) & 0xFFFF) << 16) | (buttons & 0xFFFF)) >>> 0;
    const lParam = (((this.mouseY & 0xFFFF) << 16) | (this.mouseX & 0xFFFF)) >>> 0;
    this.pushMessage(WM.MOUSEWHEEL, wParam, lParam);
  }

  _hasPendingKeyDownOrChar() {
    const q = this.msgQueue;
    for (let i = 0; i < q.length; i++) {
      const m = q[i].message;
      if (m === WM.KEYDOWN || m === WM.CHAR) return true;
    }
    return false;
  }

  syncModifiers(shift, ctrl, alt) {
    const hasPending = this._hasPendingKeyDownOrChar();
    const mods = [
      [0x10, Boolean(shift)],
      [0x11, Boolean(ctrl)],
      [0x12, Boolean(alt)],
    ];
    for (const [vk, isDown] of mods) {
      this.asyncKeyState[vk] = isDown ? 0x80 : 0;
      if (isDown || !hasPending) {
        this.keyState[vk] = isDown ? 0x80 : 0;
      }
    }
  }

  clearInputState() {
    this.keyState.fill(0);
    this.asyncKeyState.fill(0);
  }

  pushKey(vk, down) {
    const idx = vk & 0xFF;
    const isDown = Boolean(down);
    this.asyncKeyState[idx] = isDown ? 0x80 : 0;
    if (isDown) {
      this.keyState[idx] = 0x80;
    } else if (!this._hasPendingKeyDownOrChar()) {
      this.keyState[idx] = 0;
    }
    this.pushMessage(isDown ? WM.KEYDOWN : WM.KEYUP, idx, isDown ? 1 : (0xC0000001 >>> 0));
  }

  tickTimers() {
    const now = Date.now();
    for (const t of this.timers) {
      if (t.lastFired === undefined) t.lastFired = 0;
      const interval = Math.max(10, t.ms || 16);
      if (now - t.lastFired >= interval) {
        t.lastFired = now;
        const alreadyQueued = this.msgQueue.some(
          (m) => m.message === WM.TIMER && (m.wParam >>> 0) === (t.id >>> 0),
        );
        if (!alreadyQueued) {
          this.pushMessage(WM.TIMER, t.id, t.proc || 0, t.hwnd);
        }
      }
    }
    if (this.mmTimers.size > 0 && this.inCallbackDepth === 0) {
      for (const m of [...this.mmTimers.values()]) {
        if (!m.cb) continue;
        const delay = Math.max(10, m.delay || 16);
        if (now - (m.lastFired || 0) >= delay) {
          m.lastFired = now;
          if ((m.flags & 1) === 0) { // TIME_ONESHOT
            this.mmTimers.delete(m.id);
          }
          this.invokeGuestCallbackN(m.cb, [m.id, 0, m.user, 0, 0]);
        }
      }
    }
  }

  // --- Re-entrant Guest Callback (WndProc / TIMECALLBACK) Execution ---

  invokeGuestCallback(funcVa, arg0, arg1, arg2, arg3) {
    return this.invokeGuestCallbackN(funcVa, [arg0, arg1, arg2, arg3]);
  }

  invokeGuestCallbackN(funcVa, args = []) {
    if (!funcVa || (!this.wasmExports && !this.execEngine)) return 0;
    let dv = this.dv;

    // Snapshot outer CPU state
    const saved = [];
    for (let off = 0; off <= 0x28; off += 4) {
      saved.push(dv.getUint32(CPU_STATE_ADDR + off, true));
    }

    const outerEsp = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ESP, true);
    const frameBytes = 4 + args.length * 4;
    let sp = (outerEsp - frameBytes) >>> 0;
    dv.setUint32(sp + 0, CALLBACK_RET_VA, true);
    for (let i = 0; i < args.length; i++) {
      dv.setUint32(sp + 4 + i * 4, args[i] >>> 0, true);
    }

    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, sp, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, funcVa >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.RUNNING, true);

    this.inCallbackDepth++;
    try {
      if (this.execEngine) this.execEngine.runSlice(2000000);
      else this.wasmExports.run_slice(2000000);
    } finally {
      this.inCallbackDepth--;
    }

    dv = this.dv;
    const result = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.EAX, true);

    // Restore outer registers
    for (let i = 0; i < saved.length; i++) {
      dv.setUint32(CPU_STATE_ADDR + i * 4, saved[i], true);
    }
    return result >>> 0;
  }

  // --- Pre-allocated buffers & COM Vtables ---

  _setupPreallocatedBuffers() {
    this.cmdLinePtr = this.allocCString('terran.exe');
    this.moduleNamePtr = this.allocCString('C:\\SMAC\\terran.exe');
    this.curDirPtr = this.allocCString('C:\\SMAC');
    this.gdiScreenPtr = this.alloc(640 * 480 * 4, 16);
  }

  _allocComObject(ifaceName, methodSpecs) {
    // methodSpecs: [{ offset, name, fn }]
    const maxOff = methodSpecs.reduce((m, s) => Math.max(m, s.offset), 0x80);
    const vtblPtr = this.alloc(maxOff + 16, 16);
    const objPtr = this.alloc(32, 16);
    this.dv.setUint32(objPtr, vtblPtr, true);

    for (const spec of methodSpecs) {
      const thunkVa = this.nextComThunkVa >>> 0;
      this.nextComThunkVa += 4;
      this.dv.setUint32(vtblPtr + spec.offset, thunkVa, true);
      const fullName = `${ifaceName}::${spec.name}`;
      this.comMethodMap.set(thunkVa, {
        dll: 'COM',
        name: fullName,
        handler: spec.fn,
      });
    }
    return objPtr;
  }

  _createDirectDrawObject() {
    const rt = this;
    return this._allocComObject('IDirectDraw', [
      { offset: 0x00, name: 'QueryInterface', fn: () => {
        const thisPtr = rt.readArg(0);
        const lplpOut = rt.readArg(2);
        if (lplpOut) rt.dv.setUint32(lplpOut, thisPtr, true);
        return rt.returnStdcall(3, 0);
      }},
      { offset: 0x04, name: 'AddRef', fn: () => rt.returnStdcall(1, 1) },
      { offset: 0x08, name: 'Release', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x0C, name: 'Compact', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x10, name: 'CreateClipper', fn: () => {
        const lplp = rt.readArg(2);
        const clipperPtr = rt._allocComObject('IDirectDrawClipper', [
          { offset: 0x00, name: 'QueryInterface', fn: () => {
            const p = rt.readArg(2);
            if (p) rt.dv.setUint32(p, rt.readArg(0), true);
            return rt.returnStdcall(3, 0);
          }},
          { offset: 0x04, name: 'AddRef', fn: () => rt.returnStdcall(1, 1) },
          { offset: 0x08, name: 'Release', fn: () => rt.returnStdcall(1, 0) },
          { offset: 0x20, name: 'SetHWnd', fn: () => rt.returnStdcall(3, 0) },
        ]);
        if (lplp) rt.dv.setUint32(lplp, clipperPtr, true);
        return rt.returnStdcall(4, 0);
      }},
      { offset: 0x14, name: 'CreatePalette', fn: () => {
        const lpColorTable = rt.readArg(2);
        const lplpPal = rt.readArg(3);
        const palPtr = rt._createDirectDrawPalette(lpColorTable);
        if (lplpPal) rt.dv.setUint32(lplpPal, palPtr, true);
        return rt.returnStdcall(5, 0);
      }},
      { offset: 0x18, name: 'CreateSurface', fn: () => {
        const lpDesc = rt.readArg(1);
        const lplpSurf = rt.readArg(2);
        const surfPtr = rt._createDirectDrawSurface(lpDesc);
        if (lplpSurf) rt.dv.setUint32(lplpSurf, surfPtr, true);
        return rt.returnStdcall(4, 0);
      }},
      { offset: 0x20, name: 'EnumDisplayModes', fn: () => rt.returnStdcall(5, 0) },
      { offset: 0x28, name: 'FlipToGDISurface', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x2C, name: 'GetCaps', fn: () => {
        const lpDriverCaps = rt.readArg(1);
        const lpHelCaps = rt.readArg(2);
        const writeCaps = (ptr) => {
          if (!ptr) return;
          const sz = rt.dv.getUint32(ptr, true) || 316;
          rt.u8.fill(0, ptr + 4, ptr + Math.min(sz, 380));
          rt.dv.setUint32(ptr + 0x04, 0x00400000 | 0x00000040, true); // DDCAPS_PALETTE | DDCAPS_BLT
          if (sz >= 0x3C) rt.dv.setUint32(ptr + 0x38, 16 * 1024 * 1024, true); // dwVidMemTotal
          if (sz >= 0x40) rt.dv.setUint32(ptr + 0x3C, 16 * 1024 * 1024, true); // dwVidMemFree
        };
        writeCaps(lpDriverCaps);
        writeCaps(lpHelCaps);
        return rt.returnStdcall(3, 0);
      }},
      { offset: 0x30, name: 'GetDisplayMode', fn: () => {
        const lpDesc = rt.readArg(1);
        if (lpDesc) {
          rt.dv.setUint32(lpDesc + 0x00, 108, true);
          rt.dv.setUint32(lpDesc + 0x04, 0x100F, true);
          rt.dv.setUint32(lpDesc + 0x08, rt.ddDisplayHeight, true);
          rt.dv.setUint32(lpDesc + 0x0C, rt.ddDisplayWidth, true);
          rt.dv.setUint32(lpDesc + 0x10, rt.ddDisplayWidth * (rt.ddDisplayBpp >> 3), true);
          rt.dv.setUint32(lpDesc + 0x48, 32, true); // DDPIXELFORMAT.dwSize
          rt.dv.setUint32(lpDesc + 0x4C, rt.ddDisplayBpp === 8 ? 0x20 : 0x40, true); // PAL8 or RGB
          rt.dv.setUint32(lpDesc + 0x54, rt.ddDisplayBpp, true);
        }
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x4C, name: 'RestoreDisplayMode', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x50, name: 'SetCooperativeLevel', fn: () => rt.returnStdcall(3, 0) },
      { offset: 0x54, name: 'SetDisplayMode', fn: () => {
        const w = rt.readArg(1);
        const h = rt.readArg(2);
        const bpp = rt.readArg(3);
        if (w > 0 && w <= 2048) rt.ddDisplayWidth = w;
        if (h > 0 && h <= 2048) rt.ddDisplayHeight = h;
        if (bpp > 0 && (bpp === 8 || bpp === 16 || bpp === 32)) rt.ddDisplayBpp = bpp;
        rt.hasDisplayMode = true;
        rt.gdiScreenW = rt.ddDisplayWidth;
        rt.gdiScreenH = rt.ddDisplayHeight;
        const needed = rt.gdiScreenW * rt.gdiScreenH * 4;
        if (needed > rt.gdiScreenAllocBytes) {
          rt.gdiScreenPtr = rt.alloc(needed, 16);
          rt.gdiScreenAllocBytes = needed;
        }
        return rt.returnStdcall(4, 0);
      }},
      { offset: 0x58, name: 'WaitForVerticalBlank', fn: () => rt.returnStdcall(3, 0) },
      { offset: 0x5C, name: 'GetAvailableVidMem', fn: () => {
        const lpTotal = rt.readArg(2);
        const lpFree = rt.readArg(3);
        if (lpTotal) rt.dv.setUint32(lpTotal, 16 * 1024 * 1024, true);
        if (lpFree) rt.dv.setUint32(lpFree, 16 * 1024 * 1024, true);
        return rt.returnStdcall(4, 0);
      }},
    ]);
  }

  _createDirectDrawPalette(lpColorTable) {
    const rt = this;
    if (lpColorTable) {
      const u8 = rt.u8;
      for (let i = 0; i < 256; i++) {
        rt.ddPalette[i * 4 + 0] = u8[lpColorTable + i * 4 + 0];
        rt.ddPalette[i * 4 + 1] = u8[lpColorTable + i * 4 + 1];
        rt.ddPalette[i * 4 + 2] = u8[lpColorTable + i * 4 + 2];
        rt.ddPalette[i * 4 + 3] = 255;
      }
      rt.paletteDirty = true;
    }
    const palObj = this._allocComObject('IDirectDrawPalette', [
      { offset: 0x00, name: 'QueryInterface', fn: () => {
        const p = rt.readArg(2);
        if (p) rt.dv.setUint32(p, rt.readArg(0), true);
        return rt.returnStdcall(3, 0);
      }},
      { offset: 0x04, name: 'AddRef', fn: () => rt.returnStdcall(1, 1) },
      { offset: 0x08, name: 'Release', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x10, name: 'GetEntries', fn: () => {
        const base = rt.readArg(2);
        const count = rt.readArg(3);
        const outPtr = rt.readArg(4);
        if (outPtr) {
          const u8 = rt.u8;
          for (let i = 0; i < count && base + i < 256; i++) {
            const idx = (base + i) * 4;
            u8[outPtr + i * 4 + 0] = rt.ddPalette[idx + 0];
            u8[outPtr + i * 4 + 1] = rt.ddPalette[idx + 1];
            u8[outPtr + i * 4 + 2] = rt.ddPalette[idx + 2];
            u8[outPtr + i * 4 + 3] = 0;
          }
        }
        return rt.returnStdcall(5, 0);
      }},
      { offset: 0x18, name: 'SetEntries', fn: () => {
        const start = rt.readArg(2);
        const count = rt.readArg(3);
        const entriesPtr = rt.readArg(4);
        if (entriesPtr) {
          const u8 = rt.u8;
          for (let i = 0; i < count && start + i < 256; i++) {
            const idx = (start + i) * 4;
            rt.ddPalette[idx + 0] = u8[entriesPtr + i * 4 + 0];
            rt.ddPalette[idx + 1] = u8[entriesPtr + i * 4 + 1];
            rt.ddPalette[idx + 2] = u8[entriesPtr + i * 4 + 2];
            rt.ddPalette[idx + 3] = 255;
          }
          rt.paletteDirty = true;
        }
        return rt.returnStdcall(5, 0);
      }},
    ]);
    this.ddPalettes.set(palObj, true);
    return palObj;
  }

  _writeSurfaceDesc(ptr, s) {
    if (!ptr) return;
    const dv2 = this.dv;
    dv2.setUint32(ptr + 0x00, 108, true);
    dv2.setUint32(ptr + 0x04, 0x0000100F, true); // CAPS | HEIGHT | WIDTH | PITCH | PIXELFORMAT
    dv2.setUint32(ptr + 0x08, s.height, true);
    dv2.setUint32(ptr + 0x0C, s.width, true);
    dv2.setUint32(ptr + 0x10, s.pitch, true);
    dv2.setUint32(ptr + 0x24, s.bufPtr, true);
    dv2.setUint32(ptr + 0x48, 32, true); // ddpfPixelFormat.dwSize
    dv2.setUint32(ptr + 0x4C, s.bpp === 8 ? 0x20 : 0x40, true); // DDPF_PALETTEINDEXED8 / DDPF_RGB
    dv2.setUint32(ptr + 0x54, s.bpp, true);
    if (s.bpp === 16) {
      dv2.setUint32(ptr + 0x58, 0xF800, true);
      dv2.setUint32(ptr + 0x5C, 0x07E0, true);
      dv2.setUint32(ptr + 0x60, 0x001F, true);
    } else if (s.bpp === 32) {
      dv2.setUint32(ptr + 0x58, 0x00FF0000, true);
      dv2.setUint32(ptr + 0x5C, 0x0000FF00, true);
      dv2.setUint32(ptr + 0x60, 0x000000FF, true);
    }
    dv2.setUint32(ptr + 0x68, s.caps || 0x00000200, true);
  }

  _blitSurfaceRect(dst, dx, dy, dw, dh, src, sx, sy, sw, sh, rop = 0x00CC0020) {
    if (!dst || !dst.bufPtr) return;
    const u8 = this.u8;
    const dstBpp = dst.bpp || 8;
    const dstBytes = dstBpp === 32 ? 4 : dstBpp === 16 ? 2 : 1;
    const dstTopDown = dst.topDown !== false;

    if (rop === 0x00000042 || rop === 0x00FF0062) { // BLACKNESS / WHITENESS
      const fill = rop === 0x00FF0062 ? 0xFF : 0x00;
      for (let y = 0; y < dh; y++) {
        const py = dy + y;
        if (py < 0 || py >= dst.height) continue;
        const row = dstTopDown ? py : (dst.height - 1 - py);
        const x0 = Math.max(0, dx);
        const x1 = Math.min(dst.width, dx + dw);
        if (x1 > x0) {
          u8.fill(fill, dst.bufPtr + row * dst.pitch + x0 * dstBytes, dst.bufPtr + row * dst.pitch + x1 * dstBytes);
        }
      }
      return;
    }

    if (!src || !src.bufPtr) return;
    const srcBpp = src.bpp || 8;
    const srcBytes = srcBpp === 32 ? 4 : srcBpp === 16 ? 2 : 1;
    const srcTopDown = src.topDown !== false;

    const copyW = Math.min(dw, sw);
    const copyH = Math.min(dh, sh);
    if (copyW === dst.width && copyH === dst.height && dst.width === src.width && dst.height === src.height &&
        dx === 0 && dy === 0 && sx === 0 && sy === 0 && dstBpp === srcBpp && dstTopDown === srcTopDown) {
      const len = Math.min(dst.pitch * dst.height, src.pitch * src.height);
      u8.set(u8.subarray(src.bufPtr, src.bufPtr + len), dst.bufPtr);
      return;
    }

    for (let y = 0; y < dh; y++) {
      const py = dy + y;
      if (py < 0 || py >= dst.height) continue;
      const srcY = sy + Math.floor((y * sh) / Math.max(1, dh));
      if (srcY < 0 || srcY >= src.height) continue;
      const dRow = dstTopDown ? py : (dst.height - 1 - py);
      const sRow = srcTopDown ? srcY : (src.height - 1 - srcY);
      const dOff = dst.bufPtr + dRow * dst.pitch;
      const sOff = src.bufPtr + sRow * src.pitch;
      if (dw === sw && dstBpp === srcBpp) {
        const startX = Math.max(0, Math.max(-dx, -sx));
        const endX = Math.min(dw, Math.min(dst.width - dx, src.width - sx));
        if (endX > startX) {
          const byteLen = (endX - startX) * dstBytes;
          const sStart = sOff + (sx + startX) * srcBytes;
          const dStart = dOff + (dx + startX) * dstBytes;
          u8.copyWithin ? (dst.bufPtr === src.bufPtr ? u8.copyWithin(dStart, sStart, sStart + byteLen) : u8.set(u8.subarray(sStart, sStart + byteLen), dStart))
                        : u8.set(u8.subarray(sStart, sStart + byteLen), dStart);
        }
      } else {
        for (let x = 0; x < dw; x++) {
          const px = dx + x;
          if (px < 0 || px >= dst.width) continue;
          const srcX = sx + Math.floor((x * sw) / Math.max(1, dw));
          if (srcX < 0 || srcX >= src.width) continue;
          if (dstBpp === srcBpp) {
            for (let b = 0; b < dstBytes; b++) u8[dOff + px * dstBytes + b] = u8[sOff + srcX * srcBytes + b];
          } else if (srcBpp === 8 && dstBpp === 32) {
            const idx = u8[sOff + srcX] * 4;
            u8[dOff + px * 4 + 0] = this.ddPalette[idx + 2];
            u8[dOff + px * 4 + 1] = this.ddPalette[idx + 1];
            u8[dOff + px * 4 + 2] = this.ddPalette[idx + 0];
            u8[dOff + px * 4 + 3] = 255;
          }
        }
      }
    }
  }

  _fillSurfaceRect(surf, x0, y0, x1, y1, colorVal) {
    if (!surf || !surf.bufPtr) return;
    const u8 = this.u8;
    const bpp = surf.bpp || 8;
    const bytes = bpp === 32 ? 4 : bpp === 16 ? 2 : 1;
    const topDown = surf.topDown !== false;
    const lx0 = Math.max(0, x0 | 0);
    const ly0 = Math.max(0, y0 | 0);
    const lx1 = Math.min(surf.width, x1 | 0);
    const ly1 = Math.min(surf.height, y1 | 0);
    if (lx1 <= lx0 || ly1 <= ly0) return;
    for (let y = ly0; y < ly1; y++) {
      const row = topDown ? y : (surf.height - 1 - y);
      const off = surf.bufPtr + row * surf.pitch;
      if (bytes === 1) {
        u8.fill(colorVal & 0xFF, off + lx0, off + lx1);
      } else if (bytes === 2) {
        for (let x = lx0; x < lx1; x++) {
          u8[off + x * 2] = colorVal & 0xFF;
          u8[off + x * 2 + 1] = (colorVal >> 8) & 0xFF;
        }
      } else {
        for (let x = lx0; x < lx1; x++) {
          u8[off + x * 4 + 0] = colorVal & 0xFF;
          u8[off + x * 4 + 1] = (colorVal >> 8) & 0xFF;
          u8[off + x * 4 + 2] = (colorVal >> 16) & 0xFF;
          u8[off + x * 4 + 3] = 255;
        }
      }
    }
  }

  _colorRefToPixel(surf, colorRef) {
    const u = colorRef >>> 0;
    const isPalIdx = (u & 0xFFFF0000) === 0x10FF0000 || (u >>> 24) === 0x01;
    const pal = surf?.paletteRGBA || this.ddPalette;
    if (isPalIdx) {
      const idx = u & 0xFF;
      if (surf.bpp === 8) return idx;
      const r = pal[idx * 4 + 0];
      const g = pal[idx * 4 + 1];
      const b = pal[idx * 4 + 2];
      if (surf.bpp === 16) return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
      return (0xFF << 24) | (r << 16) | (g << 8) | b;
    }
    const r = u & 0xFF;
    const g = (u >> 8) & 0xFF;
    const b = (u >> 16) & 0xFF;
    if (surf.bpp === 8) return findNearestPaletteIndex(pal, r, g, b);
    if (surf.bpp === 16) return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
    return (0xFF << 24) | (r << 16) | (g << 8) | b; // BGRA in LE memory
  }

  _resolveDcSurface(hDc) {
    const dc = this.gdiObjects.get(hDc);
    if (!dc) return null;
    if (dc.kind === 'dd_dc' && dc.surface) return dc.surface;
    if (dc.kind === 'mem_dc' && dc.bitmap) {
      const bmp = this.gdiObjects.get(dc.bitmap);
      if (bmp && bmp.kind === 'dib') {
        return {
          bufPtr: bmp.bitsPtr,
          width: bmp.width,
          height: bmp.height,
          bpp: bmp.bpp,
          pitch: bmp.pitch,
          topDown: bmp.topDown,
          paletteRGBA: bmp.paletteRGBA || this.ddPalette,
        };
      }
    }
    if (dc.kind === 'win_dc') {
      return {
        bufPtr: this.gdiScreenPtr,
        width: this.gdiScreenW,
        height: this.gdiScreenH,
        bpp: this.gdiScreenBpp || 32,
        pitch: this.gdiScreenW * 4,
        topDown: true,
        isScreen: true,
      };
    }
    return null;
  }

  _createDirectDrawSurface(lpDesc) {
    const rt = this;
    const dv = this.dv;
    let flags = 0;
    let w = this.ddDisplayWidth || 320;
    let h = this.ddDisplayHeight || 200;
    let bpp = this.ddDisplayBpp || 8;
    let caps = 0;
    if (lpDesc) {
      flags = dv.getUint32(lpDesc + 0x04, true);
      const dh = dv.getUint32(lpDesc + 0x08, true);
      const dw = dv.getUint32(lpDesc + 0x0C, true);
      caps = dv.getUint32(lpDesc + 0x68, true);
      if (flags & 0x02 && dw > 0 && dw <= 2048) w = dw;
      if (flags & 0x04 && dh > 0 && dh <= 2048) h = dh;
      if (flags & 0x1000) {
        const pfBpp = dv.getUint32(lpDesc + 0x54, true);
        if (pfBpp === 8 || pfBpp === 16 || pfBpp === 32) bpp = pfBpp;
      }
    }

    const bytesPerPx = bpp === 32 ? 4 : bpp === 16 ? 2 : 1;
    const pitch = (w * bytesPerPx + 3) & ~3;
    const bufPtr = this.alloc(pitch * h + 64, 16);

    const surfState = {
      width: w,
      height: h,
      bpp,
      pitch,
      bufPtr,
      caps,
      topDown: true,
      palettePtr: 0,
      attachedBack: 0,
      clipperPtr: 0,
      dcHandle: 0,
    };

    const surfObj = this._allocComObject('IDirectDrawSurface', [
      { offset: 0x00, name: 'QueryInterface', fn: () => {
        const p = rt.readArg(2);
        if (p) rt.dv.setUint32(p, rt.readArg(0), true);
        return rt.returnStdcall(3, 0);
      }},
      { offset: 0x04, name: 'AddRef', fn: () => rt.returnStdcall(1, 1) },
      { offset: 0x08, name: 'Release', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x14, name: 'Blt', fn: () => {
        const thisPtr = rt.readArg(0);
        const lpDestRect = rt.readArg(1);
        const lpSrcSurf = rt.readArg(2);
        const lpSrcRect = rt.readArg(3);
        const dwFlags = rt.readArg(4);
        const lpBltFx = rt.readArg(5);
        const dst = rt.ddSurfaces.get(thisPtr);
        if (dst) {
          const dx = lpDestRect ? rt.dv.getInt32(lpDestRect, true) : 0;
          const dy = lpDestRect ? rt.dv.getInt32(lpDestRect + 4, true) : 0;
          const dx2 = lpDestRect ? rt.dv.getInt32(lpDestRect + 8, true) : dst.width;
          const dy2 = lpDestRect ? rt.dv.getInt32(lpDestRect + 12, true) : dst.height;
          if ((dwFlags & 0x00000400) && lpBltFx) { // DDBLT_COLORFILL
            const color = rt.dv.getUint32(lpBltFx + 0x50, true);
            rt._fillSurfaceRect(dst, dx, dy, dx2, dy2, color);
          } else {
            const src = rt.ddSurfaces.get(lpSrcSurf);
            if (src) {
              const sx = lpSrcRect ? rt.dv.getInt32(lpSrcRect, true) : 0;
              const sy = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 4, true) : 0;
              const sx2 = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 8, true) : src.width;
              const sy2 = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 12, true) : src.height;
              rt._blitSurfaceRect(dst, dx, dy, dx2 - dx, dy2 - dy, src, sx, sy, sx2 - sx, sy2 - sy);
            }
          }
          if (thisPtr === rt.ddPrimarySurface) rt._emitPresent(dst);
        }
        return rt.returnStdcall(6, 0);
      }},
      { offset: 0x1C, name: 'BltFast', fn: () => {
        const thisPtr = rt.readArg(0);
        const dx = rt.readArg(1) | 0;
        const dy = rt.readArg(2) | 0;
        const lpSrcSurf = rt.readArg(3);
        const lpSrcRect = rt.readArg(4);
        const dst = rt.ddSurfaces.get(thisPtr);
        const src = rt.ddSurfaces.get(lpSrcSurf);
        if (dst && src) {
          const sx = lpSrcRect ? rt.dv.getInt32(lpSrcRect, true) : 0;
          const sy = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 4, true) : 0;
          const sx2 = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 8, true) : src.width;
          const sy2 = lpSrcRect ? rt.dv.getInt32(lpSrcRect + 12, true) : src.height;
          rt._blitSurfaceRect(dst, dx, dy, sx2 - sx, sy2 - sy, src, sx, sy, sx2 - sx, sy2 - sy);
          if (thisPtr === rt.ddPrimarySurface) rt._emitPresent(dst);
        }
        return rt.returnStdcall(6, 0);
      }},
      { offset: 0x2C, name: 'Flip', fn: () => {
        const thisPtr = rt.readArg(0);
        const s = rt.ddSurfaces.get(thisPtr) || surfState;
        const presentSurf = s.attachedBack ? rt.ddSurfaces.get(s.attachedBack) || s : s;
        if (s.attachedBack) {
          const back = rt.ddSurfaces.get(s.attachedBack);
          if (back) {
            const tmp = s.bufPtr;
            s.bufPtr = back.bufPtr;
            back.bufPtr = tmp;
            rt._emitPresent(s);
            rt.returnStdcall(3, 0);
            rt.lastYieldReason = 'present';
            return CPU_STATUS.YIELD_FRAME;
          }
        }
        rt._emitPresent(presentSurf);
        rt.returnStdcall(3, 0);
        rt.lastYieldReason = 'present';
        return CPU_STATUS.YIELD_FRAME;
      }},
      { offset: 0x30, name: 'GetAttachedSurface', fn: () => {
        const thisPtr = rt.readArg(0);
        const lplpAttached = rt.readArg(2);
        const s = rt.ddSurfaces.get(thisPtr);
        if (lplpAttached && s) {
          if (!s.attachedBack) {
            s.attachedBack = rt._createDirectDrawSurface(lpDesc);
          }
          rt.dv.setUint32(lplpAttached, s.attachedBack, true);
        }
        return rt.returnStdcall(3, 0);
      }},
      { offset: 0x38, name: 'GetCaps', fn: () => {
        const lpCaps = rt.readArg(1);
        const s = rt.ddSurfaces.get(rt.readArg(0)) || surfState;
        if (lpCaps) rt.dv.setUint32(lpCaps, s.caps || 0x00000200, true);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x44, name: 'GetDC', fn: () => {
        const thisPtr = rt.readArg(0);
        const lphDC = rt.readArg(1);
        const s = rt.ddSurfaces.get(thisPtr);
        const hDc = rt._allocHandle({ kind: 'dd_dc', surfPtr: thisPtr, surface: s, textColor: 0x00FFFFFF, bkColor: 0, bkMode: 1 });
        if (lphDC) rt.dv.setUint32(lphDC, hDc, true);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x50, name: 'GetPalette', fn: () => {
        const thisPtr = rt.readArg(0);
        const lplpPal = rt.readArg(1);
        const s = rt.ddSurfaces.get(thisPtr);
        if (lplpPal) rt.dv.setUint32(lplpPal, s?.palettePtr || 0, true);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x54, name: 'GetPixelFormat', fn: () => {
        const s = rt.ddSurfaces.get(rt.readArg(0)) || surfState;
        const p = rt.readArg(1);
        if (p) {
          rt.dv.setUint32(p + 0x00, 32, true);
          rt.dv.setUint32(p + 0x04, s.bpp === 8 ? 0x20 : 0x40, true);
          rt.dv.setUint32(p + 0x0C, s.bpp, true);
        }
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x58, name: 'GetSurfaceDesc', fn: () => {
        const s = rt.ddSurfaces.get(rt.readArg(0)) || surfState;
        rt._writeSurfaceDesc(rt.readArg(1), s);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x60, name: 'IsLost', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x64, name: 'Lock', fn: () => {
        const thisPtr = rt.readArg(0);
        const lpOutDesc = rt.readArg(2);
        const s = rt.ddSurfaces.get(thisPtr) || surfState;
        rt._writeSurfaceDesc(lpOutDesc, s);
        return rt.returnStdcall(5, 0);
      }},
      { offset: 0x68, name: 'ReleaseDC', fn: () => {
        const hDc = rt.readArg(1);
        const obj = rt.gdiObjects.get(hDc);
        if (obj && obj.kind === 'dd_dc') rt.gdiObjects.delete(hDc);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x6C, name: 'Restore', fn: () => rt.returnStdcall(1, 0) },
      { offset: 0x70, name: 'SetClipper', fn: () => {
        const s = rt.ddSurfaces.get(rt.readArg(0));
        if (s) s.clipperPtr = rt.readArg(1);
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x74, name: 'SetColorKey', fn: () => rt.returnStdcall(3, 0) },
      { offset: 0x7C, name: 'SetPalette', fn: () => {
        const thisPtr = rt.readArg(0);
        const lpPal = rt.readArg(1);
        const s = rt.ddSurfaces.get(thisPtr);
        if (s) s.palettePtr = lpPal;
        rt.paletteDirty = true;
        return rt.returnStdcall(2, 0);
      }},
      { offset: 0x80, name: 'Unlock', fn: () => rt.returnStdcall(2, 0) },
    ]);

    this.ddSurfaces.set(surfObj, surfState);
    if (!this.ddPrimarySurface) this.ddPrimarySurface = surfObj;
    return surfObj;
  }

  _emitPresent(surf) {
    this.frameCount++;
    if (surf) this.lastPresentedSurf = surf;
    if (this.onPresent && surf) {
      this.onPresent({
        fbPtr: surf.bufPtr,
        width: surf.width,
        height: surf.height,
        bpp: surf.bpp,
        pitch: surf.pitch,
        topDown: surf.topDown !== false,
        paletteRGBA: this.ddPalette,
        paletteDirty: this.paletteDirty,
        frameCount: this.frameCount,
      });
      this.paletteDirty = false;
    }
  }

  _allocHandle(obj) {
    const h = (this.nextHandle += 4);
    this.gdiObjects.set(h, obj);
    return h;
  }

  // --- Win32 Import Registry ---

  _installImportThunks() {
    const handlers = this._buildWin32Handlers();
    const fastOps = new Map([
      ['kernel32.dll!entercriticalsection', FAST_THUNK_OP.STDCALL1_RET0],
      ['kernel32.dll!leavecriticalsection', FAST_THUNK_OP.STDCALL1_RET0],
      ['kernel32.dll!initializecriticalsection', FAST_THUNK_OP.STDCALL1_RET0],
      ['kernel32.dll!deletecriticalsection', FAST_THUNK_OP.STDCALL1_RET0],
      ['kernel32.dll!getlasterror', FAST_THUNK_OP.GET_LAST_ERROR],
      ['kernel32.dll!setlasterror', FAST_THUNK_OP.SET_LAST_ERROR],
      ['kernel32.dll!tlsgetvalue', FAST_THUNK_OP.TLS_GET_VALUE],
      ['user32.dll!intersectrect', FAST_THUNK_OP.INTERSECT_RECT],
      ['winmm.dll!timegettime', FAST_THUNK_OP.GET_TIME_MS],
      ['kernel32.dll!gettickcount', FAST_THUNK_OP.GET_TIME_MS],
    ]);
    const u32 = this.u32;
    for (const imp of this.pe.imports) {
      const dllKey = imp.canonicalDll.toLowerCase();
      const fnKey = imp.canonicalName.toLowerCase();
      const canonKey = `${dllKey}!${fnKey}`;
      const handler = handlers.get(canonKey) || handlers.get(`${dllKey}!${imp.name.toLowerCase()}`);
      this.thunks.set(imp.thunkVa, {
        imp,
        dll: imp.dll,
        name: imp.name,
        handler: handler || ((rt) => {
          // Safe fallback stub for unimplemented imports
          return rt.returnStdcall(0, 0);
        }),
      });
      u32[imp.thunkVa >>> 2] = this.traceEnabled ? FAST_THUNK_OP.JS : (fastOps.get(canonKey) || FAST_THUNK_OP.JS);
    }
  }

  dispatchThunk(thunkVa) {
    const va = thunkVa >>> 0;
    const entry = this.thunks.get(va) || this.comMethodMap.get(va);
    if (!entry) {
      this.setReg(CPU_OFF.LAST_FAULT_VA, va);
      return CPU_STATUS.UNMAPPED_EIP;
    }

    if (!this.traceEnabled) {
      return entry.handler(this);
    }

    const arg0 = this.readArg(0);
    const arg1 = this.readArg(1);
    const arg2 = this.readArg(2);
    const arg3 = this.readArg(3);

    const status = entry.handler(this);
    const eax = this.getReg(CPU_OFF.EAX);

    const key = `${entry.dll}!${entry.name}`;
    this.apiCounts.set(key, (this.apiCounts.get(key) || 0) + 1);
    const seq = ++this.traceSeq;
    const rec = {
      seq,
      frame: this.frameCount,
      dll: entry.dll,
      name: entry.name,
      args: [arg0, arg1, arg2, arg3].map((x) => '0x' + (x >>> 0).toString(16)),
      ret: '0x' + (eax >>> 0).toString(16),
    };
    this.trace.push(rec);
    if (this.trace.length > this.maxTrace) this.trace.shift();

    const noisy =
      entry.name === 'IDirectDrawSurface::Lock' ||
      entry.name === 'IDirectDrawSurface::Unlock' ||
      entry.name === 'IDirectDrawSurface::Flip' ||
      entry.name === 'IDirectDrawPalette::SetEntries' ||
      entry.name === 'PeekMessageA' ||
      entry.name === 'TranslateMessage' ||
      entry.name === 'DispatchMessageA' ||
      entry.name === 'GetMessageA' ||
      entry.name === 'DefWindowProcA' ||
      entry.name === 'InvalidateRect' ||
      entry.name === 'BeginPaint' ||
      entry.name === 'EndPaint' ||
      entry.name === 'BitBlt';
    if (!noisy) {
      this.importantTrace.push(rec);
      if (this.importantTrace.length > 200) this.importantTrace.shift();
    }

    return status;
  }

  _buildWin32Handlers() {
    const map = new Map();
    const reg = (dll, name, fn) => map.set(`${dll.toLowerCase()}!${name.toLowerCase()}`, fn);

    // === KERNEL32.dll ===
    reg('KERNEL32.dll', 'GetModuleHandleA', (rt) => rt.returnStdcall(1, rt.pe.imageBase));
    reg('KERNEL32.dll', 'GetCommandLineA', (rt) => rt.returnStdcall(0, rt.cmdLinePtr));
    reg('KERNEL32.dll', 'GetVersion', (rt) => rt.returnStdcall(0, 0x0A280105)); // Win2K/XP 5.1
    reg('KERNEL32.dll', 'GetVersionExA', (rt) => {
      const p = rt.readArg(0);
      if (p) {
        rt.dv.setUint32(p + 4, 5, true);
        rt.dv.setUint32(p + 8, 1, true);
        rt.dv.setUint32(p + 12, 2600, true);
        rt.dv.setUint32(p + 16, 2, true);
      }
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'GetStartupInfoA', (rt) => {
      const p = rt.readArg(0);
      if (p) rt.dv.setUint32(p, 68, true);
      return rt.returnStdcall(1, 0);
    });
    reg('KERNEL32.dll', 'GetTickCount', (rt) => rt._handleTimePoll());
    reg('KERNEL32.dll', 'QueryPerformanceCounter', (rt) => {
      const p = rt.readArg(0);
      const us = BigInt(Math.floor((Date.now() - rt.startTimeMs) * 1000));
      if (p) rt.dv.setBigUint64(p, us, true);
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'QueryPerformanceFrequency', (rt) => {
      const p = rt.readArg(0);
      if (p) rt.dv.setBigUint64(p, 1000000n, true);
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'Sleep', (rt) => {
      rt.returnStdcall(1, 0);
      rt.lastYieldReason = 'sleep';
      return CPU_STATUS.YIELD_FRAME;
    });
    reg('KERNEL32.dll', 'VirtualAlloc', (rt) => {
      const size = rt.readArg(1) || 4096;
      return rt.returnStdcall(4, rt.alloc(size, 4096));
    });
    reg('KERNEL32.dll', 'VirtualFree', (rt) => rt.returnStdcall(3, 1));
    reg('KERNEL32.dll', 'GetProcessHeap', (rt) => rt.returnStdcall(0, 0x00090001));
    reg('KERNEL32.dll', 'HeapCreate', (rt) => rt.returnStdcall(3, 0x00090002));
    reg('KERNEL32.dll', 'HeapAlloc', (rt) => {
      const size = rt.readArg(2) || 4;
      const ptr = rt.alloc(size, 16);
      rt.ddAllocations.set(ptr, size);
      return rt.returnStdcall(3, ptr);
    });
    reg('KERNEL32.dll', 'HeapReAlloc', (rt) => {
      const oldPtr = rt.readArg(2);
      const newSize = rt.readArg(3) || 4;
      const newPtr = rt.alloc(newSize, 16);
      if (oldPtr) {
        const oldSz = rt.ddAllocations.get(oldPtr) || newSize;
        const copyLen = Math.min(oldSz, newSize);
        rt.u8.set(rt.u8.subarray(oldPtr, oldPtr + copyLen), newPtr);
      }
      rt.ddAllocations.set(newPtr, newSize);
      return rt.returnStdcall(4, newPtr);
    });
    reg('KERNEL32.dll', 'HeapFree', (rt) => {
      const ptr = rt.readArg(2);
      const sz = rt.ddAllocations.get(ptr);
      if (sz !== undefined) {
        rt.ddAllocations.delete(ptr);
        if (sz >= 4096) rt._freeBlock(ptr, sz);
      }
      return rt.returnStdcall(3, 1);
    });
    reg('KERNEL32.dll', 'HeapSize', (rt) => {
      const ptr = rt.readArg(2);
      return rt.returnStdcall(3, rt.ddAllocations.get(ptr) || 0);
    });
    reg('KERNEL32.dll', 'GlobalAlloc', (rt) => rt.returnStdcall(2, rt.alloc(rt.readArg(1) || 4, 16)));
    reg('KERNEL32.dll', 'GlobalLock', (rt) => rt.returnStdcall(1, rt.readArg(0)));
    reg('KERNEL32.dll', 'GlobalUnlock', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'GlobalFree', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'LocalAlloc', (rt) => rt.returnStdcall(2, rt.alloc(rt.readArg(1) || 4, 16)));
    reg('KERNEL32.dll', 'LocalFree', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'GetLastError', (rt) => rt.returnStdcall(0, rt.lastError));
    reg('KERNEL32.dll', 'SetLastError', (rt) => {
      rt.lastError = rt.readArg(0);
      return rt.returnStdcall(1, 0);
    });
    reg('KERNEL32.dll', 'OutputDebugStringA', (rt) => {
      const msg = rt.readCString(rt.readArg(0), 512);
      rt.debugLogs.push(msg);
      if (rt.onDebugPrint) rt.onDebugPrint(msg);
      return rt.returnStdcall(1, 0);
    });
    reg('KERNEL32.dll', 'lstrlenA', (rt) => {
      const s = rt.readCString(rt.readArg(0), 65536);
      return rt.returnStdcall(1, s.length);
    });
    reg('KERNEL32.dll', 'lstrcpyA', (rt) => {
      const dst = rt.readArg(0);
      const src = rt.readCString(rt.readArg(1), 65536);
      if (dst) rt.writeCString(dst, src);
      return rt.returnStdcall(2, dst);
    });
    reg('KERNEL32.dll', 'lstrcmpiA', (rt) => {
      const a = rt.readCString(rt.readArg(0), 4096).toLowerCase();
      const b = rt.readCString(rt.readArg(1), 4096).toLowerCase();
      return rt.returnStdcall(2, a < b ? -1 : a > b ? 1 : 0);
    });
    reg('KERNEL32.dll', 'GetCurrentDirectoryA', (rt) => {
      const nBufferLength = rt.readArg(0);
      const lpBuffer = rt.readArg(1);
      const dir = rt.currentDir || 'C:\\SMAC';
      if (lpBuffer && nBufferLength > dir.length) {
        rt.writeCString(lpBuffer, dir);
        return rt.returnStdcall(2, dir.length);
      }
      return rt.returnStdcall(2, dir.length + 1);
    });
    reg('KERNEL32.dll', 'GetModuleFileNameA', (rt) => {
      const lpFilename = rt.readArg(1);
      const nSize = rt.readArg(2);
      const name = 'C:\\SMAC\\terran.exe';
      if (lpFilename && nSize > name.length) rt.writeCString(lpFilename, name);
      return rt.returnStdcall(3, Math.min(name.length, Math.max(0, nSize - 1)));
    });
    reg('KERNEL32.dll', 'GetModuleFileNameW', (rt) => rt.returnStdcall(3, 0));
    reg('KERNEL32.dll', 'TlsAlloc', (rt) => {
      const idx = rt.nextTls++;
      rt.tlsSlots.set(idx, 0);
      if (idx < TLS_TABLE_SLOTS) rt.u32[(TLS_TABLE_ADDR >>> 2) + idx] = 0;
      return rt.returnStdcall(0, idx);
    });
    reg('KERNEL32.dll', 'TlsGetValue', (rt) => rt.returnStdcall(1, rt.tlsSlots.get(rt.readArg(0)) || 0));
    reg('KERNEL32.dll', 'TlsSetValue', (rt) => {
      const idx = rt.readArg(0);
      const val = rt.readArg(1);
      rt.tlsSlots.set(idx, val);
      if (idx < TLS_TABLE_SLOTS) rt.u32[(TLS_TABLE_ADDR >>> 2) + idx] = val >>> 0;
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'InitializeCriticalSection', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'EnterCriticalSection', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'LeaveCriticalSection', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'DeleteCriticalSection', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'GetACP', (rt) => rt.returnStdcall(0, 1252));
    reg('KERNEL32.dll', 'GetCPInfo', (rt) => {
      const p = rt.readArg(1);
      if (p) rt.dv.setUint32(p, 1, true);
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'IsProcessorFeaturePresent', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'GetStdHandle', (rt) => rt.returnStdcall(1, 0x00000101));
    reg('KERNEL32.dll', 'GetFileType', (rt) => rt.returnStdcall(1, 2));

    // File I/O against VFS
    reg('KERNEL32.dll', 'CreateFileA', (rt) => {
      const path = rt.readCString(rt.readArg(0), 260);
      const access = rt.readArg(1);
      const creation = rt.readArg(4);
      const resolvedRel = rt.resolveVfsRel(path);
      const baseName = path.split(/[\\/]/).pop() || path;
      let file = rt.getVfsFile(path);
      let dirty = false;
      if (!file) {
        if (creation === 2 || creation === 4 || (access & 0x40000000)) {
          rt._setVfsFileResolved(resolvedRel || rt.normalizeVfsRel(path), path, new Uint8Array(0));
          file = rt.getVfsFile(path);
          if (file) {
            file.name = baseName;
            file.rel = resolvedRel || file.rel;
            rt._registerVfsParents(file.rel, path);
          }
          dirty = true;
        } else {
          rt.lastError = 2; // ERROR_FILE_NOT_FOUND
          return rt.returnStdcall(7, 0xFFFFFFFF);
        }
      } else if (creation === 2 || creation === 5) {
        // CREATE_ALWAYS (2) or TRUNCATE_EXISTING (5)
        file.bytes = new Uint8Array(0);
        file.rel = resolvedRel || file.rel;
        file.name = baseName || file.name;
        rt._registerVfsParents(file.rel, path);
        dirty = true;
      }
      const handle = (rt.nextHandle += 4);
      rt.openFiles.set(handle, { key: rt.normalizeVfsName(path), pos: 0, dirty });
      return rt.returnStdcall(7, handle);
    });
    reg('KERNEL32.dll', 'ReadFile', (rt) => {
      const h = rt.readArg(0);
      const buf = rt.readArg(1);
      const toRead = rt.readArg(2);
      const readOut = rt.readArg(3);
      const f = rt.openFiles.get(h);
      if (!f) return rt.returnStdcall(5, 0);
      const v = rt.vfs.get(f.key);
      if (!v) return rt.returnStdcall(5, 0);
      const avail = Math.max(0, v.bytes.length - f.pos);
      const n = Math.min(toRead, avail);
      if (n > 0 && buf) {
        rt.u8.set(v.bytes.subarray(f.pos, f.pos + n), buf);
        f.pos += n;
      }
      if (readOut) rt.dv.setUint32(readOut, n, true);
      return rt.returnStdcall(5, 1);
    });
    reg('KERNEL32.dll', 'WriteFile', (rt) => {
      const h = rt.readArg(0);
      const buf = rt.readArg(1);
      const toWrite = rt.readArg(2);
      const writtenOut = rt.readArg(3);
      if (h === 0x101) {
        const txt = rt.readCString(buf, toWrite);
        rt.debugLogs.push(txt);
        if (writtenOut) rt.dv.setUint32(writtenOut, toWrite, true);
        return rt.returnStdcall(5, 1);
      }
      const f = rt.openFiles.get(h);
      if (!f) return rt.returnStdcall(5, 0);
      const v = rt.vfs.get(f.key);
      if (!v) return rt.returnStdcall(5, 0);
      const endPos = f.pos + toWrite;
      const next = new Uint8Array(Math.max(v.bytes.length, endPos));
      next.set(v.bytes);
      next.set(rt.u8.subarray(buf, buf + toWrite), f.pos);
      v.bytes = next;
      f.pos = endPos;
      f.dirty = true;
      if (writtenOut) rt.dv.setUint32(writtenOut, toWrite, true);
      return rt.returnStdcall(5, 1);
    });
    reg('KERNEL32.dll', 'SetFilePointer', (rt) => {
      const h = rt.readArg(0);
      const dist = rt.readArg(1) | 0;
      const method = rt.readArg(3);
      const f = rt.openFiles.get(h);
      if (!f) return rt.returnStdcall(4, 0xFFFFFFFF);
      const v = rt.vfs.get(f.key);
      const len = v ? v.bytes.length : 0;
      if (method === 0) f.pos = Math.max(0, dist);
      else if (method === 1) f.pos = Math.max(0, f.pos + dist);
      else if (method === 2) f.pos = Math.max(0, len + dist);
      return rt.returnStdcall(4, f.pos);
    });
    reg('KERNEL32.dll', 'GetFileSize', (rt) => {
      const h = rt.readArg(0);
      const hiOut = rt.readArg(1);
      const f = rt.openFiles.get(h);
      if (!f) return rt.returnStdcall(2, 0xFFFFFFFF);
      const v = rt.vfs.get(f.key);
      if (hiOut) rt.dv.setUint32(hiOut, 0, true);
      return rt.returnStdcall(2, v ? v.bytes.length : 0);
    });
    reg('KERNEL32.dll', 'CloseHandle', (rt) => {
      const h = rt.readArg(0);
      const f = rt.openFiles.get(h);
      if (f) {
        rt.openFiles.delete(h);
        if (f.dirty && typeof rt.onVfsWrite === 'function') {
          const v = rt.vfs.get(f.key);
          if (v) rt.onVfsWrite(v.rel || f.key, v.bytes);
        }
      }
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'GetPrivateProfileIntA', (rt) => {
      const sec = rt.readCString(rt.readArg(0), 128);
      const key = rt.readCString(rt.readArg(1), 128);
      const def = rt.readArg(2) | 0;
      const file = rt.readCString(rt.readArg(3), 260);
      const val = rt.readIniValue(file, sec, key);
      const parsed = val !== null ? parseInt(val, 10) : NaN;
      return rt.returnStdcall(4, Number.isNaN(parsed) ? def : parsed);
    });
    reg('KERNEL32.dll', 'GetPrivateProfileStringA', (rt) => {
      const sec = rt.readCString(rt.readArg(0), 128);
      const key = rt.readCString(rt.readArg(1), 128);
      const def = rt.readCString(rt.readArg(2), 256);
      const outPtr = rt.readArg(3);
      const size = rt.readArg(4);
      const file = rt.readCString(rt.readArg(5), 260);
      const val = rt.readIniValue(file, sec, key);
      const str = (val !== null ? val : def).slice(0, Math.max(0, size - 1));
      if (outPtr && size > 0) rt.writeCString(outPtr, str);
      return rt.returnStdcall(6, str.length);
    });
    reg('KERNEL32.dll', 'ExitProcess', (rt) => {
      const code = rt.readArg(0);
      rt.setReg(CPU_OFF.EXIT_CODE, code);
      rt.returnStdcall(1, code);
      return CPU_STATUS.HALTED;
    });

    // === USER32.dll ===
    reg('USER32.dll', 'RegisterClassA', (rt) => {
      const p = rt.readArg(0);
      const wndProc = rt.dv.getUint32(p + 4, true);
      const className = rt.readCString(rt.dv.getUint32(p + 36, true), 128);
      rt.windowClasses.set(className.toLowerCase(), { wndProc, className });
      return rt.returnStdcall(1, 0xC001 + rt.windowClasses.size);
    });
    reg('USER32.dll', 'RegisterClassExA', (rt) => {
      const p = rt.readArg(0);
      const wndProc = rt.dv.getUint32(p + 8, true);
      const className = rt.readCString(rt.dv.getUint32(p + 40, true), 128);
      rt.windowClasses.set(className.toLowerCase(), { wndProc, className });
      return rt.returnStdcall(1, 0xC001 + rt.windowClasses.size);
    });
    reg('USER32.dll', 'CreateWindowExA', (rt) => {
      const clsName = rt.readCString(rt.readArg(1), 128);
      const title = rt.readCString(rt.readArg(2), 128);
      const w = rt.readArg(6) | 0;
      const h = rt.readArg(7) | 0;
      const parentHwnd = rt.readArg(8);
      const controlId = rt.readArg(9);
      const width = w > 0 && w < 4096 ? w : (rt.ddDisplayWidth || 320);
      const height = h > 0 && h < 4096 ? h : (rt.ddDisplayHeight || 200);
      const cls = rt.windowClasses.get(clsName.toLowerCase());
      const isListBox = clsName.toLowerCase() === 'listbox';
      const hwnd = (rt.nextHandle += 4);
      const win = {
        hwnd,
        className: clsName,
        title,
        wndProc: cls?.wndProc || 0,
        width,
        height,
        parentHwnd,
        controlId,
        isListBox,
        items: isListBox ? [] : null,
      };
      rt.windows.set(hwnd, win);
      if (!rt.primaryHwnd) rt.primaryHwnd = hwnd;
      rt.dirtyPaint = true;
      rt.returnStdcall(12, hwnd);
      // Dispatch WM_CREATE synchronously before returning to caller? Or queue it!
      if (win.wndProc) {
        rt.invokeGuestCallback(win.wndProc, hwnd, WM.CREATE, 0, 0);
      }
      return CPU_STATUS.RUNNING;
    });
    reg('USER32.dll', 'ShowWindow', (rt) => rt.returnStdcall(2, 1));
    reg('USER32.dll', 'UpdateWindow', (rt) => {
      const hwnd = rt.readArg(0);
      rt.dirtyPaint = false;
      const win = rt.windows.get(hwnd);
      rt.returnStdcall(1, 1);
      if (win?.wndProc) {
        rt.invokeGuestCallback(win.wndProc, hwnd, WM.PAINT, 0, 0);
      }
      return CPU_STATUS.RUNNING;
    });
    reg('USER32.dll', 'DestroyWindow', (rt) => {
      const hwnd = rt.readArg(0);
      if (hwnd && hwnd !== rt.primaryHwnd) rt.windows.delete(hwnd);
      return rt.returnStdcall(1, 1);
    });
    reg('USER32.dll', 'InvalidateRect', (rt) => {
      rt.dirtyPaint = true;
      return rt.returnStdcall(3, 1);
    });
    reg('USER32.dll', 'PeekMessageA', (rt) => {
      const lpMsg = rt.readArg(0);
      const filterMin = rt.readArg(2) >>> 0;
      const filterMax = rt.readArg(3) >>> 0;
      const remove = rt.readArg(4);
      const noFilter = filterMin === 0 && filterMax === 0;
      let msg = null;
      const q = rt.msgQueue;
      const charOnlyFilter = !noFilter && filterMin === WM.CHAR && filterMax === WM.CHAR;
      let idx = -1;
      for (let i = 0; i < q.length; i++) {
        const m = q[i].message;
        if (charOnlyFilter && m === WM.KEYDOWN) break;
        if (noFilter || (m >= filterMin && m <= filterMax)) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        msg = (remove & 1) ? q.splice(idx, 1)[0] : q[idx];
        if ((remove & 1) && msg) {
          if (msg.message === WM.KEYDOWN) rt.keyState[msg.wParam & 0xFF] = 0x80;
          else if (msg.message === WM.KEYUP) rt.keyState[msg.wParam & 0xFF] = 0;
        }
      } else if (rt.dirtyPaint && (noFilter || (WM.PAINT >= filterMin && WM.PAINT <= filterMax))) {
        if (remove & 1) rt.dirtyPaint = false;
        msg = { hwnd: rt.primaryHwnd || 0x1001, message: WM.PAINT, wParam: 0, lParam: 0, time: 0, x: rt.mouseX, y: rt.mouseY };
      }
      if (!msg) {
        rt.returnStdcall(5, 0);
        const instsNow = rt.getReg(CPU_OFF.INSTS_EXECUTED);
        const dInsts = (instsNow - (rt.lastEmptyPeekInsts || 0)) >>> 0;
        rt.lastEmptyPeekInsts = instsNow;
        if (dInsts > 5000) {
          rt.emptyPeekStreak = 0;
          return CPU_STATUS.RUNNING;
        }
        rt.emptyPeekStreak = (rt.emptyPeekStreak || 0) + 1;
        if (rt.emptyPeekStreak >= 12 && rt.inCallbackDepth === 0) {
          rt.emptyPeekStreak = 0;
          rt.lastYieldReason = 'idle_peek';
          return CPU_STATUS.YIELD_FRAME;
        }
        return CPU_STATUS.RUNNING;
      }
      rt.emptyPeekStreak = 0;
      if (lpMsg) {
        const dv = rt.dv;
        dv.setUint32(lpMsg + 0x00, msg.hwnd, true);
        dv.setUint32(lpMsg + 0x04, msg.message, true);
        dv.setUint32(lpMsg + 0x08, msg.wParam, true);
        dv.setUint32(lpMsg + 0x0C, msg.lParam, true);
        dv.setUint32(lpMsg + 0x10, msg.time, true);
        dv.setInt32(lpMsg + 0x14, msg.x, true);
        dv.setInt32(lpMsg + 0x18, msg.y, true);
      }
      return rt.returnStdcall(5, 1);
    });
    reg('USER32.dll', 'GetMessageA', (rt) => {
      const lpMsg = rt.readArg(0);
      const filterMin = rt.readArg(2) >>> 0;
      const filterMax = rt.readArg(3) >>> 0;
      const noFilter = filterMin === 0 && filterMax === 0;
      let msg = null;
      const q = rt.msgQueue;
      const charOnlyFilter = !noFilter && filterMin === WM.CHAR && filterMax === WM.CHAR;
      let idx = -1;
      for (let i = 0; i < q.length; i++) {
        const m = q[i].message;
        if (charOnlyFilter && m === WM.KEYDOWN) break;
        if (noFilter || (m >= filterMin && m <= filterMax)) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        msg = q.splice(idx, 1)[0];
        if (msg.message === WM.KEYDOWN) rt.keyState[msg.wParam & 0xFF] = 0x80;
        else if (msg.message === WM.KEYUP) rt.keyState[msg.wParam & 0xFF] = 0;
      } else if (rt.dirtyPaint && (noFilter || (WM.PAINT >= filterMin && WM.PAINT <= filterMax))) {
        rt.dirtyPaint = false;
        msg = { hwnd: rt.primaryHwnd || 0x1001, message: WM.PAINT, wParam: 0, lParam: 0, time: 0, x: rt.mouseX, y: rt.mouseY };
      }
      if (!msg) {
        // Yield cleanly without advancing EIP/ESP so next frame resumes GetMessageA!
        rt.lastYieldReason = 'get_msg';
        return CPU_STATUS.YIELD_FRAME;
      }
      if (lpMsg) {
        const dv = rt.dv;
        dv.setUint32(lpMsg + 0x00, msg.hwnd, true);
        dv.setUint32(lpMsg + 0x04, msg.message, true);
        dv.setUint32(lpMsg + 0x08, msg.wParam, true);
        dv.setUint32(lpMsg + 0x0C, msg.lParam, true);
        dv.setUint32(lpMsg + 0x10, msg.time, true);
        dv.setInt32(lpMsg + 0x14, msg.x, true);
        dv.setInt32(lpMsg + 0x18, msg.y, true);
      }
      return rt.returnStdcall(4, msg.message === WM.QUIT ? 0 : 1);
    });
    reg('USER32.dll', 'TranslateMessage', (rt) => rt.returnStdcall(1, 1));
    reg('USER32.dll', 'DispatchMessageA', (rt) => {
      const dv = rt.dv;
      const esp = rt.getReg(CPU_OFF.ESP);
      const retAddr = dv.getUint32(esp, true);
      const lpMsg = dv.getUint32(esp + 4, true);
      if (!lpMsg) return rt.returnStdcall(1, 0);
      const hwnd = dv.getUint32(lpMsg + 0x00, true);
      const message = dv.getUint32(lpMsg + 0x04, true);
      const wParam = dv.getUint32(lpMsg + 0x08, true);
      const lParam = dv.getUint32(lpMsg + 0x0C, true);

      let targetProc = 0;
      let arg3 = lParam >>> 0;
      if (message === WM.TIMER && lParam !== 0) {
        // Win32 TIMERPROC(hwnd, WM_TIMER, idEvent, dwTime)
        targetProc = lParam >>> 0;
        arg3 = (Date.now() - rt.startTimeMs) >>> 0;
      } else {
        const win = rt.windows.get(hwnd) || rt.windows.get(rt.primaryHwnd);
        targetProc = win?.wndProc || 0;
      }

      if (targetProc) {
        // Tail-call directly on guest stack so nested modal loops (Base Screen, popups) can yield cleanly
        const callerEsp = (esp + 8) >>> 0;
        const sp = (callerEsp - 20) >>> 0;
        dv.setUint32(sp + 0, retAddr, true);
        dv.setUint32(sp + 4, hwnd >>> 0, true);
        dv.setUint32(sp + 8, message >>> 0, true);
        dv.setUint32(sp + 12, wParam >>> 0, true);
        dv.setUint32(sp + 16, arg3 >>> 0, true);
        rt.setReg(CPU_OFF.ESP, sp);
        rt.setReg(CPU_OFF.EIP, targetProc);
        return CPU_STATUS.RUNNING;
      }
      return rt.returnStdcall(1, 0);
    });
    reg('USER32.dll', 'DefWindowProcA', (rt) => {
      const msg = rt.readArg(1);
      if (msg === WM.DESTROY) rt.pushMessage(WM.QUIT, 0, 0);
      return rt.returnStdcall(4, 0);
    });
    reg('USER32.dll', 'PostQuitMessage', (rt) => {
      rt.pushMessage(WM.QUIT, rt.readArg(0), 0);
      return rt.returnStdcall(1, 0);
    });
    reg('USER32.dll', 'PostMessageA', (rt) => {
      rt.pushMessage(rt.readArg(1), rt.readArg(2), rt.readArg(3), rt.readArg(0));
      return rt.returnStdcall(4, 1);
    });
    reg('USER32.dll', 'SendMessageA', (rt) => {
      const hwnd = rt.readArg(0);
      const exactWin = rt.windows.get(hwnd);
      if (exactWin?.isListBox) {
        const msg = rt.readArg(1);
        const wp = rt.readArg(2);
        const lp = rt.readArg(3);
        const items = exactWin.items;
        if (msg === 0x0180) { // LB_ADDSTRING
          items.push(rt.readCString(lp, 512));
          return rt.returnStdcall(4, items.length - 1);
        }
        if (msg === 0x0181) { // LB_INSERTSTRING
          const s = rt.readCString(lp, 512);
          const idx = (wp | 0) < 0 || wp > items.length ? items.length : wp;
          items.splice(idx, 0, s);
          return rt.returnStdcall(4, idx);
        }
        if (msg === 0x0182) { // LB_DELETESTRING
          if (wp < items.length) {
            items.splice(wp, 1);
            return rt.returnStdcall(4, items.length);
          }
          return rt.returnStdcall(4, 0xFFFFFFFF);
        }
        if (msg === 0x0184) { // LB_RESETCONTENT
          items.length = 0;
          return rt.returnStdcall(4, 0);
        }
        if (msg === 0x0189) { // LB_GETTEXT
          if (wp < items.length) {
            const s = items[wp];
            if (lp) rt.writeCString(lp, s);
            return rt.returnStdcall(4, s.length);
          }
          return rt.returnStdcall(4, 0xFFFFFFFF);
        }
        if (msg === 0x018A) { // LB_GETTEXTLEN
          if (wp < items.length) return rt.returnStdcall(4, items[wp].length);
          return rt.returnStdcall(4, 0xFFFFFFFF);
        }
        if (msg === 0x018B) { // LB_GETCOUNT
          return rt.returnStdcall(4, items.length);
        }
        return rt.returnStdcall(4, 0);
      }
      const win = exactWin || rt.windows.get(rt.primaryHwnd);
      if (win?.wndProc) {
        // Stack already contains [retAddr, hwnd, msg, wp, lp] in exact WndProc stdcall layout
        rt.setReg(CPU_OFF.EIP, win.wndProc);
        return CPU_STATUS.RUNNING;
      }
      return rt.returnStdcall(4, 0);
    });
    reg('USER32.dll', 'BeginPaint', (rt) => {
      const hwnd = rt.readArg(0);
      const lpPaint = rt.readArg(1);
      const hDc = rt._allocHandle({ kind: 'win_dc', hwnd });
      if (lpPaint) {
        rt.dv.setUint32(lpPaint + 0, hDc, true);
        rt.dv.setUint32(lpPaint + 4, 1, true);
        rt.dv.setInt32(lpPaint + 8, 0, true);
        rt.dv.setInt32(lpPaint + 12, 0, true);
        rt.dv.setInt32(lpPaint + 16, rt.gdiScreenW, true);
        rt.dv.setInt32(lpPaint + 20, rt.gdiScreenH, true);
      }
      return rt.returnStdcall(2, hDc);
    });
    reg('USER32.dll', 'EndPaint', (rt) => rt.returnStdcall(2, 1));
    reg('USER32.dll', 'GetDC', (rt) => rt.returnStdcall(1, rt._allocHandle({ kind: 'win_dc', hwnd: rt.readArg(0) })));
    reg('USER32.dll', 'ReleaseDC', (rt) => {
      const hDc = rt.readArg(1);
      const obj = rt.gdiObjects.get(hDc);
      if (obj && (obj.kind === 'win_dc' || obj.kind === 'mem_dc' || obj.kind === 'dd_dc')) {
        rt.gdiObjects.delete(hDc);
      }
      return rt.returnStdcall(2, 1);
    });
    reg('USER32.dll', 'GetClientRect', (rt) => {
      const p = rt.readArg(1);
      if (p) {
        rt.dv.setInt32(p + 0, 0, true);
        rt.dv.setInt32(p + 4, 0, true);
        rt.dv.setInt32(p + 8, rt.ddDisplayWidth || 320, true);
        rt.dv.setInt32(p + 12, rt.ddDisplayHeight || 200, true);
      }
      return rt.returnStdcall(2, 1);
    });
    reg('USER32.dll', 'GetWindowRect', (rt) => {
      const p = rt.readArg(1);
      if (p) {
        rt.dv.setInt32(p + 0, 0, true);
        rt.dv.setInt32(p + 4, 0, true);
        rt.dv.setInt32(p + 8, rt.ddDisplayWidth || 320, true);
        rt.dv.setInt32(p + 12, rt.ddDisplayHeight || 200, true);
      }
      return rt.returnStdcall(2, 1);
    });
    reg('USER32.dll', 'SetWindowPos', (rt) => rt.returnStdcall(7, 1));
    reg('USER32.dll', 'MoveWindow', (rt) => rt.returnStdcall(6, 1));
    reg('USER32.dll', 'GetSystemMetrics', (rt) => {
      const idx = rt.readArg(0);
      if (idx === 0) return rt.returnStdcall(1, rt.ddDisplayWidth || 320);
      if (idx === 1) return rt.returnStdcall(1, rt.ddDisplayHeight || 200);
      return rt.returnStdcall(1, 0);
    });
    reg('USER32.dll', 'GetCursorPos', (rt) => {
      const p = rt.readArg(0);
      if (p) {
        rt.dv.setInt32(p + 0, rt.mouseX, true);
        rt.dv.setInt32(p + 4, rt.mouseY, true);
      }
      return rt.returnStdcall(1, 1);
    });
    reg('USER32.dll', 'ScreenToClient', (rt) => rt.returnStdcall(2, 1));
    reg('USER32.dll', 'SetCursor', (rt) => rt.returnStdcall(1, 1));
    reg('USER32.dll', 'ShowCursor', (rt) => {
      const bShow = rt.readArg(0);
      rt.cursorShowCount = ((rt.cursorShowCount | 0) + (bShow ? 1 : -1)) | 0;
      return rt.returnStdcall(1, rt.cursorShowCount | 0);
    });
    reg('USER32.dll', 'LoadCursorA', (rt) => rt.returnStdcall(2, 0x10001));
    reg('USER32.dll', 'LoadIconA', (rt) => rt.returnStdcall(2, 0x10002));
    reg('USER32.dll', 'GetAsyncKeyState', (rt) => {
      const vk = rt.readArg(0) & 0xFF;
      return rt.returnStdcall(1, rt.asyncKeyState[vk] ? 0xFFFF8000 : 0);
    });
    reg('USER32.dll', 'GetKeyState', (rt) => {
      const vk = rt.readArg(0) & 0xFF;
      return rt.returnStdcall(1, rt.keyState[vk] ? 0xFFFF8000 : 0);
    });
    reg('USER32.dll', 'SetTimer', (rt) => {
      const hwnd = rt.readArg(0);
      const id = rt.readArg(1) || (rt.nextHandle += 4);
      const ms = Math.max(10, rt.readArg(2) || 16);
      const proc = rt.readArg(3);
      const now = Date.now();
      const existing = rt.timers.find((t) => (t.id >>> 0) === (id >>> 0));
      if (existing) {
        existing.hwnd = hwnd;
        existing.ms = ms;
        existing.proc = proc;
        existing.lastFired = now;
      } else {
        rt.timers.push({ hwnd, id, ms, proc, lastFired: now });
      }
      return rt.returnStdcall(4, id);
    });
    reg('USER32.dll', 'KillTimer', (rt) => {
      const id = rt.readArg(1) >>> 0;
      rt.timers = rt.timers.filter((t) => (t.id >>> 0) !== id);
      rt.msgQueue = rt.msgQueue.filter((m) => !(m.message === WM.TIMER && (m.wParam >>> 0) === id));
      return rt.returnStdcall(2, 1);
    });
    reg('USER32.dll', 'MessageBoxA', (rt) => {
      const text = rt.readCString(rt.readArg(1), 512);
      const title = rt.readCString(rt.readArg(2), 128);
      rt.debugLogs.push(`[MessageBox: ${title}] ${text}`);
      return rt.returnStdcall(4, 1); // IDOK
    });
    reg('USER32.dll', 'FillRect', (rt) => {
      const hDc = rt.readArg(0);
      const lpRect = rt.readArg(1);
      const hBrush = rt.readArg(2);
      const surf = rt._resolveDcSurface(hDc);
      if (surf && lpRect) {
        const br = rt.gdiObjects.get(hBrush);
        const colorRef = br?.color ?? 0;
        const l = rt.dv.getInt32(lpRect + 0, true);
        const t = rt.dv.getInt32(lpRect + 4, true);
        const r = rt.dv.getInt32(lpRect + 8, true);
        const b = rt.dv.getInt32(lpRect + 12, true);
        rt._fillSurfaceRect(surf, l, t, r, b, rt._colorRefToPixel(surf, colorRef));
      }
      return rt.returnStdcall(3, 1);
    });

    // === GDI32.dll ===
    reg('GDI32.dll', 'CreateCompatibleDC', (rt) => {
      return rt.returnStdcall(1, rt._allocHandle({ kind: 'mem_dc', bitmap: 0 }));
    });
    reg('GDI32.dll', 'DeleteDC', (rt) => {
      const hDc = rt.readArg(0);
      const obj = rt.gdiObjects.get(hDc);
      if (obj && (obj.kind === 'mem_dc' || obj.kind === 'win_dc' || obj.kind === 'dd_dc')) {
        rt.gdiObjects.delete(hDc);
      }
      return rt.returnStdcall(1, 1);
    });
    reg('GDI32.dll', 'CreateDIBSection', (rt) => {
      const pbmi = rt.readArg(1);
      const iUsage = rt.readArg(2);
      const ppvBits = rt.readArg(3);
      const w = rt.dv.getInt32(pbmi + 4, true) || 320;
      const hRaw = rt.dv.getInt32(pbmi + 8, true) || 200;
      const h = Math.abs(hRaw);
      const bpp = rt.dv.getUint16(pbmi + 14, true) || 8;
      const bytesPerPx = bpp === 32 ? 4 : bpp === 16 ? 2 : 1;
      const pitch = (w * bytesPerPx + 3) & ~3;
      const allocSize = (pitch * h + 64 + 4095) & ~4095;
      const bitsPtr = rt.alloc(allocSize, 16);
      // Re-fetch rt.dv / rt.u8 because rt.alloc() may grow WebAssembly.Memory and detach old views
      if (ppvBits) rt.dv.setUint32(ppvBits, bitsPtr, true);

      // Load embedded BMI palette into the DIB's private color table (8-bit DIB).
      // Never mutate the primary display/DirectDraw palette (rt.ddPalette) here:
      // creating an offscreen DIB in Win32 never changes the hardware/screen palette,
      // and SMAC allocates 1024x768 offscreen DIBs with arbitrary bmiColors entries.
      let dibPalette = null;
      if (bpp === 8) {
        dibPalette = new Uint8Array(256 * 4);
        const biSize = rt.dv.getUint32(pbmi, true) || 40;
        const biClrUsed = biSize >= 36 ? rt.dv.getUint32(pbmi + 32, true) : 0;
        const clrCount = biClrUsed > 0 ? Math.min(256, biClrUsed) : 256;
        const colorsOff = pbmi + biSize;
        const u8 = rt.u8;
        if (iUsage === 0) {
          // DIB_RGB_COLORS: RGBQUAD is B, G, R, Reserved
          for (let i = 0; i < clrCount; i++) {
            const b = u8[colorsOff + i * 4 + 0];
            const g = u8[colorsOff + i * 4 + 1];
            const r = u8[colorsOff + i * 4 + 2];
            dibPalette[i * 4 + 0] = r;
            dibPalette[i * 4 + 1] = g;
            dibPalette[i * 4 + 2] = b;
            dibPalette[i * 4 + 3] = 255;
          }
        } else {
          // DIB_PAL_COLORS: 16-bit indices into the logical/system palette
          for (let i = 0; i < clrCount; i++) {
            const palIdx = (rt.dv.getUint16(colorsOff + i * 2, true) & 0xFF) * 4;
            dibPalette[i * 4 + 0] = rt.ddPalette[palIdx + 0];
            dibPalette[i * 4 + 1] = rt.ddPalette[palIdx + 1];
            dibPalette[i * 4 + 2] = rt.ddPalette[palIdx + 2];
            dibPalette[i * 4 + 3] = 255;
          }
        }
        for (let i = clrCount; i < 256; i++) {
          dibPalette[i * 4 + 3] = 255;
        }
      }

      if (!rt.hasDisplayMode && w >= rt.gdiScreenW && h >= rt.gdiScreenH) {
        rt.gdiScreenW = w;
        rt.gdiScreenH = h;
      }
      const hBmp = rt._allocHandle({
        kind: 'dib',
        width: w,
        height: h,
        bpp,
        pitch,
        bitsPtr,
        allocSize,
        topDown: hRaw < 0,
        paletteRGBA: dibPalette,
      });
      return rt.returnStdcall(6, hBmp);
    });
    reg('GDI32.dll', 'SelectObject', (rt) => {
      const hDc = rt.readArg(0);
      const hObj = rt.readArg(1);
      const dc = rt.gdiObjects.get(hDc);
      const obj = rt.gdiObjects.get(hObj);
      if (dc) {
        if (obj?.kind === 'pen') {
          const prev = dc.pen || 0x30001;
          dc.pen = hObj;
          return rt.returnStdcall(2, prev);
        }
        if (obj?.kind === 'brush') {
          const prev = dc.brush || 0x30002;
          dc.brush = hObj;
          return rt.returnStdcall(2, prev);
        }
        if (obj?.kind === 'font') {
          const prev = dc.font || 0x30003;
          dc.font = hObj;
          return rt.returnStdcall(2, prev);
        }
        if (obj?.kind === 'dib' || obj?.kind === 'bmp') {
          const prev = dc.bitmap || 0;
          dc.bitmap = hObj;
          return rt.returnStdcall(2, prev);
        }
        // Unknown or stock handle (e.g. 0x30001) — never clobber dc.bitmap!
        return rt.returnStdcall(2, hObj);
      }
      return rt.returnStdcall(2, 0);
    });
    reg('GDI32.dll', 'DeleteObject', (rt) => {
      const hObj = rt.readArg(0);
      const obj = rt.gdiObjects.get(hObj);
      if (obj && !obj.stock) {
        rt.gdiObjects.delete(hObj);
        if (obj.kind === 'dib' && obj.bitsPtr && obj.allocSize >= 4096) {
          rt._freeBlock(obj.bitsPtr, obj.allocSize);
        }
      }
      return rt.returnStdcall(1, 1);
    });
    reg('GDI32.dll', 'SetDIBColorTable', (rt) => {
      const hDc = rt.readArg(0);
      const start = rt.readArg(1);
      const count = rt.readArg(2);
      const prgbq = rt.readArg(3);
      if (prgbq) {
        const dc = rt.gdiObjects.get(hDc);
        const dib = dc?.bitmap ? rt.gdiObjects.get(dc.bitmap) : null;
        if (dib && !dib.paletteRGBA) dib.paletteRGBA = new Uint8Array(256 * 4);
        const isFullScreen = !dib || (dib.width >= rt.ddDisplayWidth && dib.height >= rt.ddDisplayHeight);
        const u8 = rt.u8;
        for (let i = 0; i < count && start + i < 256; i++) {
          const idx = (start + i) * 4;
          const b = u8[prgbq + i * 4 + 0];
          const g = u8[prgbq + i * 4 + 1];
          const r = u8[prgbq + i * 4 + 2];
          if (dib?.paletteRGBA) {
            dib.paletteRGBA[idx + 0] = r;
            dib.paletteRGBA[idx + 1] = g;
            dib.paletteRGBA[idx + 2] = b;
            dib.paletteRGBA[idx + 3] = 255;
          }
          if (isFullScreen) {
            rt.ddPalette[idx + 0] = r;
            rt.ddPalette[idx + 1] = g;
            rt.ddPalette[idx + 2] = b;
            rt.ddPalette[idx + 3] = 255;
          }
        }
        if (isFullScreen) rt.paletteDirty = true;
      }
      return rt.returnStdcall(4, count);
    });
    reg('GDI32.dll', 'SetDIBits', (rt) => {
      const hBmp = rt.readArg(1);
      const startScan = rt.readArg(2);
      const scanLines = rt.readArg(3);
      const lpBits = rt.readArg(4);
      const lpBmi = rt.readArg(5);
      const bmp = rt.gdiObjects.get(hBmp);
      if (bmp && bmp.kind === 'dib' && lpBits && lpBmi) {
        const w = rt.dv.getInt32(lpBmi + 4, true) || bmp.width;
        const bpp = rt.dv.getUint16(lpBmi + 14, true) || bmp.bpp;
        const bytesPerPx = bpp === 32 ? 4 : bpp === 16 ? 2 : 1;
        const srcPitch = (w * bytesPerPx + 3) & ~3;
        const count = Math.min(scanLines, Math.max(0, bmp.height - startScan));
        for (let i = 0; i < count; i++) {
          const dstRow = startScan + i;
          const copyBytes = Math.min(srcPitch, bmp.pitch);
          rt.u8.set(rt.u8.subarray(lpBits + i * srcPitch, lpBits + i * srcPitch + copyBytes), bmp.bitsPtr + dstRow * bmp.pitch);
        }
        return rt.returnStdcall(7, count);
      }
      return rt.returnStdcall(7, scanLines);
    });
    reg('GDI32.dll', 'BitBlt', (rt) => {
      const hDcDst = rt.readArg(0);
      const dx = rt.readArg(1) | 0;
      const dy = rt.readArg(2) | 0;
      const w = rt.readArg(3) | 0;
      const h = rt.readArg(4) | 0;
      const hDcSrc = rt.readArg(5);
      const sx = rt.readArg(6) | 0;
      const sy = rt.readArg(7) | 0;
      const rop = rt.readArg(8) >>> 0;
      const dstDc = rt.gdiObjects.get(hDcDst);
      const srcDc = rt.gdiObjects.get(hDcSrc);
      const dstSurf = rt._resolveDcSurface(hDcDst);
      const srcSurf = rt._resolveDcSurface(hDcSrc);

      const dib = srcDc ? rt.gdiObjects.get(srcDc.bitmap) : null;
      const zeroCopyDib = dstDc?.kind === 'win_dc' && dib && dib.kind === 'dib' && (
        (dx === 0 && dy === 0 && sx === 0 && sy === 0) ||
        (rop === 0x00CC0020 && dx === sx && dy === sy && dstSurf && dib.width === dstSurf.width && dib.height === dstSurf.height)
      );
      if (zeroCopyDib) {
        rt._emitPresent({
          bufPtr: dib.bitsPtr,
          width: dib.width,
          height: dib.height,
          bpp: dib.bpp,
          pitch: dib.pitch,
          topDown: dib.topDown,
        });
      } else if (dstSurf) {
        if (rop === 0x00F00021) { // PATCOPY
          const br = dstDc?.brush ? rt.gdiObjects.get(dstDc.brush) : null;
          const color = rt._colorRefToPixel(dstSurf, br?.color || 0);
          rt._fillSurfaceRect(dstSurf, dx, dy, dx + w, dy + h, color);
        } else {
          rt._blitSurfaceRect(dstSurf, dx, dy, w, h, srcSurf, sx, sy, w, h, rop);
        }
        if (dstDc?.kind === 'win_dc' && dib && dib.kind === 'dib') {
          rt._emitPresent({
            bufPtr: dib.bitsPtr,
            width: dib.width,
            height: dib.height,
            bpp: dib.bpp,
            pitch: dib.pitch,
            topDown: dib.topDown,
          });
        } else if (dstDc?.kind === 'win_dc') {
          rt._emitPresent(dstSurf);
        } else if (dstDc?.kind === 'dd_dc' && dstDc.surface) {
          rt._emitPresent(dstDc.surface);
        }
      } else if (dstDc?.kind === 'dd_dc' && dstDc.surface) {
        rt._emitPresent(dstDc.surface);
      }
      rt.returnStdcall(9, 1);
      if (rt.inCallbackDepth === 0 && dstDc?.kind === 'win_dc') {
        rt.lastYieldReason = 'present';
        return CPU_STATUS.YIELD_FRAME;
      }
      return CPU_STATUS.RUNNING;
    });
    reg('GDI32.dll', 'StretchBlt', (rt) => {
      const hDcDst = rt.readArg(0);
      const dx = rt.readArg(1) | 0;
      const dy = rt.readArg(2) | 0;
      const dw = rt.readArg(3) | 0;
      const dh = rt.readArg(4) | 0;
      const hDcSrc = rt.readArg(5);
      const sx = rt.readArg(6) | 0;
      const sy = rt.readArg(7) | 0;
      const sw = rt.readArg(8) | 0;
      const sh = rt.readArg(9) | 0;
      const rop = rt.readArg(10) >>> 0;
      const dstDc = rt.gdiObjects.get(hDcDst);
      const srcDc = rt.gdiObjects.get(hDcSrc);
      const dstSurf = rt._resolveDcSurface(hDcDst);
      const srcSurf = rt._resolveDcSurface(hDcSrc);
      if (dstSurf && srcSurf) {
        rt._blitSurfaceRect(dstSurf, dx, dy, dw, dh, srcSurf, sx, sy, sw, sh, rop);
      }
      const dib = srcDc ? rt.gdiObjects.get(srcDc.bitmap) : null;
      if (dstDc?.kind === 'win_dc' && dib && dib.kind === 'dib') {
        rt._emitPresent({
          bufPtr: dib.bitsPtr,
          width: dib.width,
          height: dib.height,
          bpp: dib.bpp,
          pitch: dib.pitch,
          topDown: dib.topDown,
        });
      }
      return rt.returnStdcall(11, 1);
    });
    reg('GDI32.dll', 'CreatePalette', (rt) => {
      const pLogPal = rt.readArg(0);
      const entries = [];
      if (pLogPal) {
        const count = Math.min(256, rt.dv.getUint16(pLogPal + 2, true));
        for (let i = 0; i < count; i++) {
          entries.push([
            rt.u8[pLogPal + 4 + i * 4 + 0],
            rt.u8[pLogPal + 4 + i * 4 + 1],
            rt.u8[pLogPal + 4 + i * 4 + 2],
            rt.u8[pLogPal + 4 + i * 4 + 3],
          ]);
          rt.ddPalette[i * 4 + 0] = entries[i][0];
          rt.ddPalette[i * 4 + 1] = entries[i][1];
          rt.ddPalette[i * 4 + 2] = entries[i][2];
          rt.ddPalette[i * 4 + 3] = 255;
        }
        rt.paletteDirty = true;
      }
      return rt.returnStdcall(1, rt._allocHandle({ kind: 'hpal', entries }));
    });
    reg('GDI32.dll', 'GetPaletteEntries', (rt) => {
      const start = rt.readArg(1);
      const count = rt.readArg(2);
      const outPtr = rt.readArg(3);
      let n = 0;
      if (outPtr) {
        for (let i = 0; i < count && start + i < 256; i++) {
          const idx = (start + i) * 4;
          rt.u8[outPtr + i * 4 + 0] = rt.ddPalette[idx + 0];
          rt.u8[outPtr + i * 4 + 1] = rt.ddPalette[idx + 1];
          rt.u8[outPtr + i * 4 + 2] = rt.ddPalette[idx + 2];
          rt.u8[outPtr + i * 4 + 3] = 0;
          n++;
        }
      }
      return rt.returnStdcall(4, n || Math.min(count, 256));
    });
    reg('GDI32.dll', 'GetSystemPaletteEntries', (rt) => {
      const start = rt.readArg(1);
      const count = rt.readArg(2);
      const outPtr = rt.readArg(3);
      let n = 0;
      if (outPtr) {
        for (let i = 0; i < count && start + i < 256; i++) {
          const idx = (start + i) * 4;
          rt.u8[outPtr + i * 4 + 0] = rt.ddPalette[idx + 0];
          rt.u8[outPtr + i * 4 + 1] = rt.ddPalette[idx + 1];
          rt.u8[outPtr + i * 4 + 2] = rt.ddPalette[idx + 2];
          rt.u8[outPtr + i * 4 + 3] = 0;
          n++;
        }
      }
      return rt.returnStdcall(4, n || Math.min(count, 256));
    });
    reg('GDI32.dll', 'AnimatePalette', (rt) => {
      const start = rt.readArg(1);
      const count = rt.readArg(2);
      const pe = rt.readArg(3);
      if (pe) {
        for (let i = 0; i < count && start + i < 256; i++) {
          const idx = (start + i) * 4;
          rt.ddPalette[idx + 0] = rt.u8[pe + i * 4 + 0];
          rt.ddPalette[idx + 1] = rt.u8[pe + i * 4 + 1];
          rt.ddPalette[idx + 2] = rt.u8[pe + i * 4 + 2];
          rt.ddPalette[idx + 3] = 255;
        }
        rt.paletteDirty = true;
        if (rt.lastPresentedSurf) rt._emitPresent(rt.lastPresentedSurf);
      }
      return rt.returnStdcall(4, 1);
    });
    reg('GDI32.dll', 'SetSystemPaletteUse', (rt) => rt.returnStdcall(2, 1));
    reg('GDI32.dll', 'SelectPalette', (rt) => rt.returnStdcall(3, 0x20001));
    reg('GDI32.dll', 'RealizePalette', (rt) => rt.returnStdcall(1, 0));
    reg('GDI32.dll', 'GetStockObject', (rt) => {
      const idx = rt.readArg(0);
      if (idx === 0) return rt.returnStdcall(1, rt._stockWhiteBrush);
      if (idx === 4) return rt.returnStdcall(1, rt._stockBlackBrush);
      return rt.returnStdcall(1, 0x30001);
    });
    reg('GDI32.dll', 'CreateSolidBrush', (rt) => {
      const color = rt.readArg(0);
      return rt.returnStdcall(1, rt._allocHandle({ kind: 'brush', color }));
    });
    reg('GDI32.dll', 'CreatePenIndirect', (rt) => {
      const pLogPen = rt.readArg(0);
      const color = pLogPen ? rt.dv.getUint32(pLogPen + 12, true) : 0x00FFFFFF;
      return rt.returnStdcall(1, rt._allocHandle({ kind: 'pen', color }));
    });
    reg('GDI32.dll', 'MoveToEx', (rt) => {
      const dc = rt.gdiObjects.get(rt.readArg(0));
      const x = rt.readArg(1) | 0;
      const y = rt.readArg(2) | 0;
      const lpPrev = rt.readArg(3);
      if (lpPrev && dc) {
        rt.dv.setInt32(lpPrev, dc.curX || 0, true);
        rt.dv.setInt32(lpPrev + 4, dc.curY || 0, true);
      }
      if (dc) { dc.curX = x; dc.curY = y; }
      return rt.returnStdcall(4, 1);
    });
    reg('GDI32.dll', 'LineTo', (rt) => {
      const hDc = rt.readArg(0);
      const x1 = rt.readArg(1) | 0;
      const y1 = rt.readArg(2) | 0;
      const dc = rt.gdiObjects.get(hDc);
      const surf = rt._resolveDcSurface(hDc);
      if (dc && surf && surf.bufPtr) {
        const pen = dc.pen ? rt.gdiObjects.get(dc.pen) : null;
        const pix = rt._colorRefToPixel(surf, pen?.color ?? 0x00FFFFFF);
        let x0 = dc.curX || 0, y0 = dc.curY || 0;
        const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
        const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
        let err = dx + dy;
        for (let step = 0; step < 4096; step++) {
          rt._fillSurfaceRect(surf, x0, y0, x0 + 1, y0 + 1, pix);
          if (x0 === x1 && y0 === y1) break;
          const e2 = 2 * err;
          if (e2 >= dy) { err += dy; x0 += sx; }
          if (e2 <= dx) { err += dx; y0 += sy; }
        }
        dc.curX = x1; dc.curY = y1;
      }
      return rt.returnStdcall(3, 1);
    });
    reg('GDI32.dll', 'Ellipse', (rt) => {
      const hDc = rt.readArg(0);
      const l = rt.readArg(1) | 0, t = rt.readArg(2) | 0, r = rt.readArg(3) | 0, b = rt.readArg(4) | 0;
      const dc = rt.gdiObjects.get(hDc);
      const surf = rt._resolveDcSurface(hDc);
      if (surf) {
        const br = dc?.brush ? rt.gdiObjects.get(dc.brush) : null;
        rt._fillSurfaceRect(surf, l, t, r, b, rt._colorRefToPixel(surf, br?.color ?? 0x00808080));
      }
      return rt.returnStdcall(5, 1);
    });
    reg('GDI32.dll', 'Pie', (rt) => rt.returnStdcall(9, 1));
    reg('GDI32.dll', 'SetArcDirection', (rt) => rt.returnStdcall(2, 1));
    reg('GDI32.dll', 'SetTextColor', (rt) => {
      const dc = rt.gdiObjects.get(rt.readArg(0));
      const prev = dc?.textColor ?? 0;
      if (dc) dc.textColor = rt.readArg(1);
      return rt.returnStdcall(2, prev);
    });
    reg('GDI32.dll', 'SetBkMode', (rt) => {
      const dc = rt.gdiObjects.get(rt.readArg(0));
      const prev = dc?.bkMode ?? 1;
      if (dc) dc.bkMode = rt.readArg(1);
      return rt.returnStdcall(2, prev);
    });
    reg('GDI32.dll', 'SetTextAlign', (rt) => {
      const dc = rt.gdiObjects.get(rt.readArg(0));
      const prev = dc?.textAlign ?? 0;
      if (dc) dc.textAlign = rt.readArg(1);
      return rt.returnStdcall(2, prev);
    });
    reg('GDI32.dll', 'TextOutA', (rt) => {
      const hDc = rt.readArg(0);
      const x = rt.readArg(1) | 0;
      const y = rt.readArg(2) | 0;
      const strPtr = rt.readArg(3);
      const len = rt.readArg(4) | 0;
      const dc = rt.gdiObjects.get(hDc);
      const surf = rt._resolveDcSurface(hDc);
      const text = rt.readCString(strPtr, Math.max(0, Math.min(len, 512)));
      if (surf && text) {
        const font = dc?.font ? rt.gdiObjects.get(dc.font) : null;
        drawGdiText({
          u8: rt.u8,
          bufPtr: surf.bufPtr,
          width: surf.width,
          height: surf.height,
          bpp: surf.bpp,
          pitch: surf.pitch,
          topDown: surf.topDown !== false,
          x,
          y,
          text,
          colorRef: dc?.textColor ?? 0x00FFFFFF,
          paletteRGBA: surf.paletteRGBA || rt.ddPalette,
          paletteVersion: surf.paletteRGBA ? -1 : rt.paletteVersion,
          opaque: dc?.bkMode === 2,
          bkColorRef: dc?.bkColor ?? 0,
          font,
          textAlign: dc?.textAlign || 0,
          clipRect: dc?.clipRect || null,
        });
      }
      return rt.returnStdcall(5, 1);
    });
    reg('GDI32.dll', 'GetTextExtentPoint32A', (rt) => {
      const hDc = rt.readArg(0);
      const strPtr = rt.readArg(1);
      const len = rt.readArg(2) | 0;
      const lpSize = rt.readArg(3);
      if (lpSize) {
        const dc = rt.gdiObjects.get(hDc);
        const font = dc?.font ? rt.gdiObjects.get(dc.font) : null;
        const text = rt.readCString(strPtr, Math.max(0, Math.min(len, 512)));
        const { cx, cy } = measureGdiText(font, text);
        rt.dv.setInt32(lpSize, cx, true);
        rt.dv.setInt32(lpSize + 4, cy, true);
      }
      return rt.returnStdcall(4, 1);
    });
    reg('GDI32.dll', 'GetTextMetricsA', (rt) => {
      const hDc = rt.readArg(0);
      const lpTm = rt.readArg(1);
      if (lpTm) {
        const dc = rt.gdiObjects.get(hDc);
        const font = dc?.font ? rt.gdiObjects.get(dc.font) : null;
        const tm = getGdiTextMetrics(font);
        rt.u8.fill(0, lpTm, lpTm + 56);
        rt.dv.setInt32(lpTm + 0, tm.tmHeight, true);        // tmHeight
        rt.dv.setInt32(lpTm + 4, tm.tmAscent, true);        // tmAscent
        rt.dv.setInt32(lpTm + 8, tm.tmDescent, true);       // tmDescent
        rt.dv.setInt32(lpTm + 20, tm.tmAveCharWidth, true); // tmAveCharWidth
        rt.dv.setInt32(lpTm + 24, tm.tmMaxCharWidth, true); // tmMaxCharWidth
        rt.dv.setInt32(lpTm + 28, tm.tmWeight, true);       // tmWeight
        rt.u8[lpTm + 48] = 32; // tmFirstChar
        rt.u8[lpTm + 49] = 126;// tmLastChar
        rt.u8[lpTm + 50] = 63; // tmDefaultChar
      }
      return rt.returnStdcall(2, 1);
    });
    const toPixelSize = (lfHeight) => {
      if (!lfHeight) return 13;
      const px = lfHeight < 0 ? Math.abs(lfHeight) : Math.round(lfHeight * 0.85);
      return Math.max(9, Math.min(64, px));
    };
    reg('GDI32.dll', 'CreateFontA', (rt) => {
      const cHeight = rt.readArg(0) | 0;
      const cWeight = rt.readArg(4) | 0;
      const bItalic = (rt.readArg(5) & 0xFF) !== 0;
      const bUnderline = (rt.readArg(6) & 0xFF) !== 0;
      const facePtr = rt.readArg(13);
      const faceName = facePtr ? rt.readCString(facePtr, 32) : '';
      return rt.returnStdcall(14, rt._allocHandle({
        kind: 'font',
        pixelSize: toPixelSize(cHeight),
        weight: cWeight || 400,
        italic: bItalic,
        underline: bUnderline,
        faceName,
      }));
    });
    reg('GDI32.dll', 'CreateFontIndirectA', (rt) => {
      const lpLf = rt.readArg(0);
      let desc = { kind: 'font', pixelSize: 13, weight: 400, italic: false, underline: false, faceName: '' };
      if (lpLf) {
        const dv = rt.dv;
        const u8 = rt.u8;
        const lfHeight = dv.getInt32(lpLf + 0, true);
        const lfWeight = dv.getInt32(lpLf + 16, true);
        const lfItalic = u8[lpLf + 20] !== 0;
        const lfUnderline = u8[lpLf + 21] !== 0;
        const faceName = rt.readCString(lpLf + 28, 32);
        desc = {
          kind: 'font',
          pixelSize: toPixelSize(lfHeight),
          weight: lfWeight || 400,
          italic: lfItalic,
          underline: lfUnderline,
          faceName,
        };
      }
      return rt.returnStdcall(1, rt._allocHandle(desc));
    });
    reg('GDI32.dll', 'AddFontResourceA', (rt) => rt.returnStdcall(1, 1));
    reg('GDI32.dll', 'RemoveFontResourceA', (rt) => rt.returnStdcall(1, 1));
    reg('GDI32.dll', 'CreateScalableFontResourceA', (rt) => rt.returnStdcall(4, 1));
    reg('GDI32.dll', 'CreateRectRgnIndirect', (rt) => {
      const lpRect = rt.readArg(0);
      let rgn = { kind: 'rgn', left: 0, top: 0, right: 4096, bottom: 4096 };
      if (lpRect) {
        rgn = {
          kind: 'rgn',
          left: rt.dv.getInt32(lpRect + 0, true),
          top: rt.dv.getInt32(lpRect + 4, true),
          right: rt.dv.getInt32(lpRect + 8, true),
          bottom: rt.dv.getInt32(lpRect + 12, true),
        };
      }
      return rt.returnStdcall(1, rt._allocHandle(rgn));
    });
    reg('GDI32.dll', 'SelectClipRgn', (rt) => {
      const hDc = rt.readArg(0);
      const hRgn = rt.readArg(1);
      const dc = rt.gdiObjects.get(hDc);
      if (dc) {
        const obj = hRgn ? rt.gdiObjects.get(hRgn) : null;
        dc.clipRect = obj?.kind === 'rgn' ? obj : null;
      }
      return rt.returnStdcall(2, 1);
    });
    reg('GDI32.dll', 'GdiFlush', (rt) => rt.returnStdcall(0, 1));
    reg('GDI32.dll', 'CreateDCA', (rt) => rt.returnStdcall(4, rt._allocHandle({ kind: 'win_dc', hwnd: rt.primaryHwnd })));
    reg('GDI32.dll', 'SetStretchBltMode', (rt) => rt.returnStdcall(2, 3));
    reg('GDI32.dll', 'GetDeviceCaps', (rt) => {
      const idx = rt.readArg(1);
      if (idx === 12) return rt.returnStdcall(2, rt.ddDisplayBpp || 8); // BITSPIXEL
      if (idx === 14) return rt.returnStdcall(2, 1); // PLANES
      if (idx === 8) return rt.returnStdcall(2, rt.ddDisplayWidth || 320); // HORZRES
      if (idx === 10) return rt.returnStdcall(2, rt.ddDisplayHeight || 200); // VERTRES
      if (idx === 38) return rt.returnStdcall(2, 0x0100); // RASTERCAPS (RC_PALETTE)
      if (idx === 104) return rt.returnStdcall(2, 256); // SIZEPALETTE
      if (idx === 106) return rt.returnStdcall(2, 20);  // NUMRESERVED
      if (idx === 108) return rt.returnStdcall(2, 24);  // COLORRES
      return rt.returnStdcall(2, 0);
    });

    // === DDRAW.dll ===
    reg('DDRAW.dll', 'DirectDrawCreate', (rt) => {
      const lplpDD = rt.readArg(1);
      const ddObj = rt._createDirectDrawObject();
      if (lplpDD) rt.dv.setUint32(lplpDD, ddObj, true);
      return rt.returnStdcall(3, 0);
    });
    reg('DDRAW.dll', 'DirectDrawCreateEx', (rt) => {
      const lplpDD = rt.readArg(1);
      const ddObj = rt._createDirectDrawObject();
      if (lplpDD) rt.dv.setUint32(lplpDD, ddObj, true);
      return rt.returnStdcall(4, 0);
    });
    reg('DDRAW.dll', 'DirectDrawEnumerateA', (rt) => {
      const cb = rt.readArg(0);
      const ctx = rt.readArg(1);
      const desc = rt.allocCString('SMAC WebGL2 DirectDraw HAL');
      const name = rt.allocCString('display');
      rt.returnStdcall(2, 0);
      if (cb) rt.invokeGuestCallback(cb, 0, desc, name, ctx);
      return CPU_STATUS.RUNNING;
    });

    // === WINMM.dll ===
    reg('WINMM.dll', 'timeGetTime', (rt) => rt._handleTimePoll());
    reg('WINMM.dll', 'timeBeginPeriod', (rt) => rt.returnStdcall(1, 0));
    reg('WINMM.dll', 'timeEndPeriod', (rt) => rt.returnStdcall(1, 0));
    reg('WINMM.dll', 'timeSetEvent', (rt) => {
      const id = (rt.nextHandle += 4);
      rt.mmTimers.set(id, {
        id,
        delay: Math.max(10, rt.readArg(0) || 16),
        cb: rt.readArg(2),
        user: rt.readArg(3),
        flags: rt.readArg(4),
        lastFired: Date.now(),
      });
      return rt.returnStdcall(5, id);
    });
    reg('WINMM.dll', 'timeKillEvent', (rt) => {
      rt.mmTimers.delete(rt.readArg(0));
      return rt.returnStdcall(1, 0);
    });
    reg('WINMM.dll', 'PlaySoundA', (rt) => rt.returnStdcall(3, 1));
    reg('WINMM.dll', 'mciSendCommandA', (rt) => rt.returnStdcall(4, 0));
    reg('WINMM.dll', 'mmioOpenA', (rt) => {
      const path = rt.readCString(rt.readArg(0), 260);
      const file = rt.getVfsFile(path);
      if (!file) return rt.returnStdcall(3, 0);
      const h = (rt.nextHandle += 4);
      rt.mmioHandles.set(h, { key: rt.normalizeVfsName(path), pos: 0, file });
      return rt.returnStdcall(3, h);
    });
    reg('WINMM.dll', 'mmioClose', (rt) => {
      rt.mmioHandles.delete(rt.readArg(0));
      return rt.returnStdcall(2, 0);
    });
    reg('WINMM.dll', 'mmioRead', (rt) => {
      const m = rt.mmioHandles.get(rt.readArg(0));
      const buf = rt.readArg(1);
      const len = rt.readArg(2) | 0;
      if (!m || !m.file) return rt.returnStdcall(3, -1);
      const avail = Math.max(0, m.file.bytes.length - m.pos);
      const n = Math.min(Math.max(0, len), avail);
      if (n > 0 && buf) { rt.u8.set(m.file.bytes.subarray(m.pos, m.pos + n), buf); m.pos += n; }
      return rt.returnStdcall(3, n);
    });
    reg('WINMM.dll', 'mmioSeek', (rt) => {
      const m = rt.mmioHandles.get(rt.readArg(0));
      const off = rt.readArg(1) | 0;
      const orig = rt.readArg(2);
      if (!m || !m.file) return rt.returnStdcall(3, -1);
      if (orig === 0) m.pos = Math.max(0, off);
      else if (orig === 1) m.pos = Math.max(0, m.pos + off);
      else if (orig === 2) m.pos = Math.max(0, m.file.bytes.length + off);
      return rt.returnStdcall(3, m.pos);
    });
    reg('WINMM.dll', 'mmioDescend', (rt) => rt.returnStdcall(4, 0));
    reg('WINMM.dll', 'mmioAscend', (rt) => rt.returnStdcall(3, 0));
    reg('WINMM.dll', 'mmioSetBuffer', (rt) => rt.returnStdcall(4, 0));

    // === DSOUND.dll / DPLAYX.dll (named + ordinal aliases) ===
    const dsCreate = (rt) => {
      const lplpDS = rt.readArg(1);
      const dsPtr = rt._allocComObject('IDirectSound', [
        { offset: 0x00, name: 'QueryInterface', fn: () => {
          const p = rt.readArg(2);
          if (p) rt.dv.setUint32(p, rt.readArg(0), true);
          return rt.returnStdcall(3, 0);
        }},
        { offset: 0x04, name: 'AddRef', fn: () => rt.returnStdcall(1, 1) },
        { offset: 0x08, name: 'Release', fn: () => rt.returnStdcall(1, 0) },
        { offset: 0x0C, name: 'CreateSoundBuffer', fn: () => rt.returnStdcall(4, 0x80004005) },
        { offset: 0x10, name: 'GetCaps', fn: () => rt.returnStdcall(2, 0) },
        { offset: 0x18, name: 'SetCooperativeLevel', fn: () => rt.returnStdcall(3, 0) },
      ]);
      if (lplpDS) rt.dv.setUint32(lplpDS, dsPtr, true);
      return rt.returnStdcall(3, 0);
    };
    reg('DSOUND.dll', 'DirectSoundCreate', dsCreate);
    reg('DSOUND.dll', '#1', dsCreate);
    reg('DPLAYX.dll', 'DirectPlayCreate', (rt) => rt.returnStdcall(3, 0x80004005));
    reg('DPLAYX.dll', '#1', (rt) => rt.returnStdcall(3, 0x80004005));
    reg('DPLAYX.dll', '#2', (rt) => rt.returnStdcall(2, 0x80004005));
    // DirectPlayLobbyCreateA takes 5 args: (lpguidSP, lplpDPL, lpUnk, lpData, dwDataSize)
    reg('DPLAYX.dll', '#4', (rt) => rt.returnStdcall(5, 0x80004005));

    // === MSVFW32.dll / comdlg32.dll / SHELL32.dll / ADVAPI32.dll / COMCTL32.dll ===
    reg('MSVFW32.dll', 'ICOpen', (rt) => rt.returnStdcall(3, 0));
    reg('MSVFW32.dll', 'ICSendMessage', (rt) => rt.returnStdcall(4, 0));
    reg('MSVFW32.dll', 'ICClose', (rt) => rt.returnStdcall(1, 0));
    reg('comdlg32.dll', 'GetOpenFileNameA', (rt) => rt.returnStdcall(1, 0));
    reg('comdlg32.dll', 'GetSaveFileNameA', (rt) => rt.returnStdcall(1, 0));
    reg('SHELL32.dll', 'ShellExecuteA', (rt) => rt.returnStdcall(6, 33));
    reg('ADVAPI32.dll', 'RegOpenKeyExA', (rt) => rt.returnStdcall(5, 2));
    reg('ADVAPI32.dll', 'RegCreateKeyExA', (rt) => rt.returnStdcall(9, 2));
    reg('ADVAPI32.dll', 'RegSetValueExA', (rt) => rt.returnStdcall(6, 0));
    reg('ADVAPI32.dll', 'RegQueryValueExA', (rt) => rt.returnStdcall(6, 2));
    reg('ADVAPI32.dll', 'RegCloseKey', (rt) => rt.returnStdcall(1, 0));
    reg('COMCTL32.dll', 'InitCommonControls', (rt) => rt.returnStdcall(0, 0));

    // === Additional KERNEL32.dll APIs required by retail terran.exe ===
    reg('KERNEL32.dll', 'LoadLibraryA', (rt) => {
      const name = rt.readCString(rt.readArg(0), 260);
      const key = name.toLowerCase();
      if (!key || key.includes('clcd') || key.includes('drvmgt')) return rt.returnStdcall(1, 0);
      let h = rt.loadedLibs.get(key);
      if (!h) {
        h = (rt.syntheticLibCounter += 0x10000) >>> 0;
        rt.loadedLibs.set(key, h);
      }
      return rt.returnStdcall(1, h);
    });
    reg('KERNEL32.dll', 'FreeLibrary', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'GetProcAddress', (rt) => {
      const hMod = rt.readArg(0);
      const nameOrOrd = rt.readArg(1);
      const procName = (nameOrOrd >>> 0) < 0x10000 ? `#${nameOrOrd}` : rt.readCString(nameOrOrd, 128);
      // Match against loaded lib name -> map handler if known
      let dllName = '';
      for (const [k, v] of rt.loadedLibs.entries()) {
        if (v === hMod) { dllName = k; break; }
      }
      if (!dllName) return rt.returnStdcall(2, 0);
      const fnKey = `${dllName}!${procName.toLowerCase()}`;
      const existing = rt.syntheticProcMap.get(fnKey);
      if (existing) return rt.returnStdcall(2, existing);
      const handler = map.get(fnKey);
      if (handler) {
        const thunkVa = rt.nextComThunkVa >>> 0;
        rt.nextComThunkVa += 4;
        rt.comMethodMap.set(thunkVa, { dll: dllName, name: procName, handler });
        rt.syntheticProcMap.set(fnKey, thunkVa);
        return rt.returnStdcall(2, thunkVa);
      }
      return rt.returnStdcall(2, 0);
    });
    reg('KERNEL32.dll', 'SetCurrentDirectoryA', (rt) => {
      const rawPath = rt.readCString(rt.readArg(0), 260).trim();
      if (!rawPath) {
        rt.lastError = 3; // ERROR_PATH_NOT_FOUND
        return rt.returnStdcall(1, 0);
      }
      const targetRel = rt.resolveVfsRel(rawPath);
      if (!rt._hasVfsDir(targetRel)) {
        rt.lastError = 3; // ERROR_PATH_NOT_FOUND
        return rt.returnStdcall(1, 0);
      }
      rt.currentDir = targetRel ? `C:\\SMAC\\${targetRel.replace(/\//g, '\\')}` : 'C:\\SMAC';
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'GetSystemTime', (rt) => {
      const p = rt.readArg(0);
      if (p) {
        const d = new Date();
        rt.dv.setUint16(p + 0, d.getUTCFullYear(), true);
        rt.dv.setUint16(p + 2, d.getUTCMonth() + 1, true);
        rt.dv.setUint16(p + 4, d.getUTCDay(), true);
        rt.dv.setUint16(p + 6, d.getUTCDate(), true);
        rt.dv.setUint16(p + 8, d.getUTCHours(), true);
        rt.dv.setUint16(p + 10, d.getUTCMinutes(), true);
        rt.dv.setUint16(p + 12, d.getUTCSeconds(), true);
        rt.dv.setUint16(p + 14, d.getUTCMilliseconds(), true);
      }
      return rt.returnStdcall(1, 0);
    });
    reg('KERNEL32.dll', 'WritePrivateProfileStringA', (rt) => {
      const sec = rt.readCString(rt.readArg(0), 128);
      const key = rt.readCString(rt.readArg(1), 128);
      const valPtr = rt.readArg(2);
      const val = valPtr ? rt.readCString(valPtr, 512) : null;
      const file = rt.readCString(rt.readArg(3), 260);
      rt.writeIniValue(file, sec, key, val);
      return rt.returnStdcall(4, 1);
    });
    reg('KERNEL32.dll', 'InterlockedExchange', (rt) => {
      const ptr = rt.readArg(0);
      const val = rt.readArg(1);
      const prev = ptr ? rt.dv.getUint32(ptr, true) : 0;
      if (ptr) rt.dv.setUint32(ptr, val >>> 0, true);
      return rt.returnStdcall(2, prev);
    });
    reg('KERNEL32.dll', 'InterlockedIncrement', (rt) => {
      const ptr = rt.readArg(0);
      const next = ptr ? ((rt.dv.getInt32(ptr, true) + 1) | 0) : 1;
      if (ptr) rt.dv.setInt32(ptr, next, true);
      return rt.returnStdcall(1, next);
    });
    reg('KERNEL32.dll', 'InterlockedDecrement', (rt) => {
      const ptr = rt.readArg(0);
      const next = ptr ? ((rt.dv.getInt32(ptr, true) - 1) | 0) : 0;
      if (ptr) rt.dv.setInt32(ptr, next, true);
      return rt.returnStdcall(1, next);
    });
    reg('KERNEL32.dll', 'SetThreadPriority', (rt) => rt.returnStdcall(2, 1));
    reg('KERNEL32.dll', 'GetCurrentThread', (rt) => rt.returnStdcall(0, 0xFFFFFFFE));
    reg('KERNEL32.dll', 'GetCurrentThreadId', (rt) => rt.returnStdcall(0, 1));
    reg('KERNEL32.dll', 'GetCurrentProcess', (rt) => rt.returnStdcall(0, 0xFFFFFFFF));
    reg('KERNEL32.dll', 'TerminateProcess', (rt) => {
      rt.setReg(CPU_OFF.EXIT_CODE, rt.readArg(1));
      rt.returnStdcall(2, 1);
      return CPU_STATUS.HALTED;
    });
    reg('KERNEL32.dll', 'GetDriveTypeA', (rt) => rt.returnStdcall(1, 3)); // DRIVE_FIXED
    reg('KERNEL32.dll', 'CreateFileMappingA', (rt) => {
      const hFile = rt.readArg(0);
      const size = rt.readArg(4);
      const hMap = (rt.nextHandle += 4);
      rt.fileMappings.set(hMap, { hFile, size, viewPtr: 0 });
      return rt.returnStdcall(6, hMap);
    });
    reg('KERNEL32.dll', 'MapViewOfFile', (rt) => {
      const hMap = rt.readArg(0);
      const offLo = rt.readArg(3);
      const bytesToMap = rt.readArg(4);
      const m = rt.fileMappings.get(hMap);
      if (!m) return rt.returnStdcall(5, 0);
      const f = rt.openFiles.get(m.hFile);
      const v = f ? rt.vfs.get(f.key) : null;
      const len = bytesToMap || (v ? Math.max(0, v.bytes.length - offLo) : m.size || 4096);
      const ptr = rt.alloc(Math.max(4096, len), 4096);
      if (v && offLo < v.bytes.length) {
        const copyLen = Math.min(len, v.bytes.length - offLo);
        rt.u8.set(v.bytes.subarray(offLo, offLo + copyLen), ptr);
      }
      m.viewPtr = ptr;
      return rt.returnStdcall(5, ptr);
    });
    reg('KERNEL32.dll', 'UnmapViewOfFile', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'SetEndOfFile', (rt) => {
      const f = rt.openFiles.get(rt.readArg(0));
      if (!f) return rt.returnStdcall(1, 0);
      const v = rt.vfs.get(f.key);
      if (!v) return rt.returnStdcall(1, 0);
      if (f.pos < v.bytes.length) {
        v.bytes = v.bytes.slice(0, f.pos);
        f.dirty = true;
      } else if (f.pos > v.bytes.length) {
        const next = new Uint8Array(f.pos);
        next.set(v.bytes);
        v.bytes = next;
        f.dirty = true;
      }
      return rt.returnStdcall(1, 1);
    });
    reg('KERNEL32.dll', 'FlushFileBuffers', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'CreateEventA', (rt) => rt.returnStdcall(4, (rt.nextHandle += 4)));
    reg('KERNEL32.dll', 'SetEvent', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'ResetEvent', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'WaitForMultipleObjects', (rt) => rt.returnStdcall(4, 0));
    reg('KERNEL32.dll', 'CreateThread', (rt) => rt.returnStdcall(6, 0));
    reg('KERNEL32.dll', 'ResumeThread', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'ExitThread', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'WinExec', (rt) => rt.returnStdcall(2, 33));
    reg('KERNEL32.dll', 'CreateDirectoryA', (rt) => {
      const rawPath = rt.readCString(rt.readArg(0), 260).trim();
      if (!rawPath) {
        rt.lastError = 3; // ERROR_PATH_NOT_FOUND
        return rt.returnStdcall(2, 0);
      }
      const targetRel = rt.resolveVfsRel(rawPath);
      rt._registerVfsDir(targetRel, rawPath);
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'DeleteFileA', (rt) => {
      const rawPath = rt.readCString(rt.readArg(0), 260);
      const key = rt.normalizeVfsName(rawPath);
      const resolvedRel = rt.resolveVfsRel(rawPath);
      const existing = rt.vfs.get(key);
      if (existing) {
        rt.vfs.delete(key);
        if (typeof rt.onVfsDelete === 'function') {
          rt.onVfsDelete(existing.rel || resolvedRel || key);
        }
        return rt.returnStdcall(1, 1);
      }
      rt.lastError = 2; // ERROR_FILE_NOT_FOUND
      return rt.returnStdcall(1, 0);
    });
    reg('KERNEL32.dll', 'MoveFileA', (rt) => {
      const srcRaw = rt.readCString(rt.readArg(0), 260);
      const dstRaw = rt.readCString(rt.readArg(1), 260);
      const srcKey = rt.normalizeVfsName(srcRaw);
      const existing = rt.vfs.get(srcKey);
      if (!existing) {
        rt.lastError = 2; // ERROR_FILE_NOT_FOUND
        return rt.returnStdcall(2, 0);
      }
      const oldRel = existing.rel || rt.resolveVfsRel(srcRaw) || srcKey;
      const dstKey = rt.normalizeVfsName(dstRaw);
      const newRel = rt.resolveVfsRel(dstRaw) || dstKey;
      const newName = dstRaw.split(/[\\/]/).pop() || dstRaw;
      rt.vfs.delete(srcKey);
      rt.vfs.set(dstKey, { name: newName, rel: newRel, bytes: existing.bytes });
      rt._registerVfsParents(newRel, dstRaw);
      if (oldRel !== newRel && typeof rt.onVfsDelete === 'function') {
        rt.onVfsDelete(oldRel);
      }
      if (typeof rt.onVfsWrite === 'function') {
        rt.onVfsWrite(newRel, existing.bytes);
      }
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'FatalAppExitA', (rt) => {
      rt.debugLogs.push(`[FatalAppExit] ${rt.readCString(rt.readArg(1), 512)}`);
      rt.returnStdcall(2, 0);
      return CPU_STATUS.HALTED;
    });
    reg('KERNEL32.dll', 'SetEnvironmentVariableA', (rt) => {
      const k = rt.readCString(rt.readArg(0), 128);
      const v = rt.readCString(rt.readArg(1), 512);
      rt.envVars.set(k.toLowerCase(), v);
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'GetEnvironmentVariableA', (rt) => {
      const k = rt.readCString(rt.readArg(0), 128).toLowerCase();
      const out = rt.readArg(1);
      const sz = rt.readArg(2);
      const val = rt.envVars.get(k);
      if (val === undefined) { rt.lastError = 203; return rt.returnStdcall(3, 0); }
      if (out && sz > val.length) rt.writeCString(out, val);
      return rt.returnStdcall(3, val.length);
    });
    reg('KERNEL32.dll', 'GetEnvironmentStringsW', (rt) => rt.returnStdcall(0, rt.alloc(4, 4)));
    reg('KERNEL32.dll', 'FreeEnvironmentStringsW', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'HeapDestroy', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'TlsFree', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'SetHandleCount', (rt) => rt.returnStdcall(1, rt.readArg(0)));
    reg('KERNEL32.dll', 'SetStdHandle', (rt) => rt.returnStdcall(2, 1));
    reg('KERNEL32.dll', 'SetConsoleCtrlHandler', (rt) => rt.returnStdcall(2, 1));
    reg('KERNEL32.dll', 'UnhandledExceptionFilter', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'RaiseException', (rt) => rt.returnStdcall(4, 0));
    reg('KERNEL32.dll', 'RtlUnwind', (rt) => rt.returnStdcall(4, 0));
    reg('KERNEL32.dll', 'IsBadWritePtr', (rt) => rt.returnStdcall(2, 0));
    reg('KERNEL32.dll', 'IsBadReadPtr', (rt) => rt.returnStdcall(2, 0));
    reg('KERNEL32.dll', 'IsBadCodePtr', (rt) => rt.returnStdcall(1, 0));
    reg('KERNEL32.dll', 'CompareStringA', (rt) => {
      const a = rt.readCString(rt.readArg(2), Math.max(0, rt.readArg(3) === 0xFFFFFFFF ? 4096 : rt.readArg(3)));
      const b = rt.readCString(rt.readArg(4), Math.max(0, rt.readArg(5) === 0xFFFFFFFF ? 4096 : rt.readArg(5)));
      const cmp = (rt.readArg(1) & 1) ? a.toLowerCase().localeCompare(b.toLowerCase()) : a.localeCompare(b);
      return rt.returnStdcall(6, cmp < 0 ? 1 : cmp > 0 ? 3 : 2);
    });
    reg('KERNEL32.dll', 'CompareStringW', (rt) => rt.returnStdcall(6, 2));
    reg('KERNEL32.dll', 'IsValidLocale', (rt) => rt.returnStdcall(2, 1));
    reg('KERNEL32.dll', 'IsValidCodePage', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'GetUserDefaultLCID', (rt) => rt.returnStdcall(0, 0x0409));
    reg('KERNEL32.dll', 'GetOEMCP', (rt) => rt.returnStdcall(0, 437));
    reg('KERNEL32.dll', 'GetLocaleInfoA', (rt) => {
      const out = rt.readArg(2);
      const sz = rt.readArg(3);
      if (out && sz > 0) rt.writeCString(out, '1');
      return rt.returnStdcall(4, 2);
    });
    reg('KERNEL32.dll', 'GetLocaleInfoW', (rt) => {
      const out = rt.readArg(2);
      const sz = rt.readArg(3);
      if (out && sz >= 2) { rt.dv.setUint16(out, 0x31, true); rt.dv.setUint16(out + 2, 0, true); }
      return rt.returnStdcall(4, 2);
    });
    reg('KERNEL32.dll', 'EnumSystemLocalesA', (rt) => rt.returnStdcall(2, 1));
    reg('KERNEL32.dll', 'GetTimeZoneInformation', (rt) => {
      const p = rt.readArg(0);
      if (p) rt.u8.fill(0, p, p + 172);
      return rt.returnStdcall(1, 0);
    });

    // === Additional USER32.dll APIs required by retail terran.exe ===
    reg('USER32.dll', 'SetRect', (rt) => {
      const p = rt.readArg(0);
      if (p) {
        rt.dv.setInt32(p + 0, rt.readArg(1) | 0, true);
        rt.dv.setInt32(p + 4, rt.readArg(2) | 0, true);
        rt.dv.setInt32(p + 8, rt.readArg(3) | 0, true);
        rt.dv.setInt32(p + 12, rt.readArg(4) | 0, true);
      }
      return rt.returnStdcall(5, 1);
    });
    reg('USER32.dll', 'EqualRect', (rt) => {
      const a = rt.readArg(0), b = rt.readArg(1);
      if (!a || !b) return rt.returnStdcall(2, 0);
      const eq = rt.dv.getInt32(a, true) === rt.dv.getInt32(b, true) &&
                 rt.dv.getInt32(a + 4, true) === rt.dv.getInt32(b + 4, true) &&
                 rt.dv.getInt32(a + 8, true) === rt.dv.getInt32(b + 8, true) &&
                 rt.dv.getInt32(a + 12, true) === rt.dv.getInt32(b + 12, true);
      return rt.returnStdcall(2, eq ? 1 : 0);
    });
    reg('USER32.dll', 'IsRectEmpty', (rt) => {
      const p = rt.readArg(0);
      if (!p) return rt.returnStdcall(1, 1);
      const empty = rt.dv.getInt32(p + 8, true) <= rt.dv.getInt32(p + 0, true) ||
                    rt.dv.getInt32(p + 12, true) <= rt.dv.getInt32(p + 4, true);
      return rt.returnStdcall(1, empty ? 1 : 0);
    });
    reg('USER32.dll', 'PtInRect', (rt) => {
      const p = rt.readArg(0), x = rt.readArg(1) | 0, y = rt.readArg(2) | 0;
      if (!p) return rt.returnStdcall(3, 0);
      const inside = x >= rt.dv.getInt32(p, true) && x < rt.dv.getInt32(p + 8, true) &&
                     y >= rt.dv.getInt32(p + 4, true) && y < rt.dv.getInt32(p + 12, true);
      return rt.returnStdcall(3, inside ? 1 : 0);
    });
    reg('USER32.dll', 'IntersectRect', (rt) => {
      const dst = rt.readArg(0), a = rt.readArg(1), b = rt.readArg(2);
      if (!dst || !a || !b) return rt.returnStdcall(3, 0);
      const l = Math.max(rt.dv.getInt32(a, true), rt.dv.getInt32(b, true));
      const t = Math.max(rt.dv.getInt32(a + 4, true), rt.dv.getInt32(b + 4, true));
      const r = Math.min(rt.dv.getInt32(a + 8, true), rt.dv.getInt32(b + 8, true));
      const bt = Math.min(rt.dv.getInt32(a + 12, true), rt.dv.getInt32(b + 12, true));
      if (l >= r || t >= bt) {
        rt.u8.fill(0, dst, dst + 16);
        return rt.returnStdcall(3, 0);
      }
      rt.dv.setInt32(dst, l, true); rt.dv.setInt32(dst + 4, t, true);
      rt.dv.setInt32(dst + 8, r, true); rt.dv.setInt32(dst + 12, bt, true);
      return rt.returnStdcall(3, 1);
    });
    reg('USER32.dll', 'UnionRect', (rt) => {
      const dst = rt.readArg(0), a = rt.readArg(1), b = rt.readArg(2);
      if (!dst || !a || !b) return rt.returnStdcall(3, 0);
      rt.dv.setInt32(dst, Math.min(rt.dv.getInt32(a, true), rt.dv.getInt32(b, true)), true);
      rt.dv.setInt32(dst + 4, Math.min(rt.dv.getInt32(a + 4, true), rt.dv.getInt32(b + 4, true)), true);
      rt.dv.setInt32(dst + 8, Math.max(rt.dv.getInt32(a + 8, true), rt.dv.getInt32(b + 8, true)), true);
      rt.dv.setInt32(dst + 12, Math.max(rt.dv.getInt32(a + 12, true), rt.dv.getInt32(b + 12, true)), true);
      return rt.returnStdcall(3, 1);
    });
    reg('USER32.dll', 'ValidateRect', (rt) => rt.returnStdcall(2, 1));
    reg('USER32.dll', 'ClientToScreen', (rt) => rt.returnStdcall(2, 1));
    const MAPVK_OEM_TO_CHAR = {
      0xBA: 0x3B, // ';'
      0xBB: 0x3D, // '='
      0xBC: 0x2C, // ','
      0xBD: 0x2D, // '-'
      0xBE: 0x2E, // '.'
      0xBF: 0x2F, // '/'
      0xC0: 0x60, // '`'
      0xDB: 0x5B, // '['
      0xDC: 0x5C, // '\\'
      0xDD: 0x5D, // ']'
      0xDE: 0x27, // '\''
      0x6A: 0x2A, // numpad '*'
      0x6B: 0x2B, // numpad '+'
      0x6D: 0x2D, // numpad '-'
      0x6E: 0x2E, // numpad '.'
      0x6F: 0x2F, // numpad '/'
    };
    reg('USER32.dll', 'MapVirtualKeyA', (rt) => {
      const uCode = rt.readArg(0) >>> 0;
      const uMapType = rt.readArg(1) >>> 0;
      if (uMapType === 2) { // MAPVK_VK_TO_CHAR
        if (
          (uCode >= 0x30 && uCode <= 0x39) ||
          (uCode >= 0x41 && uCode <= 0x5A) ||
          uCode === 0x20 || uCode === 0x0D || uCode === 0x08 || uCode === 0x09 || uCode === 0x1B
        ) {
          return rt.returnStdcall(2, uCode);
        }
        if (uCode >= 0x60 && uCode <= 0x69) {
          return rt.returnStdcall(2, 0x30 + (uCode - 0x60));
        }
        if (uCode in MAPVK_OEM_TO_CHAR) {
          return rt.returnStdcall(2, MAPVK_OEM_TO_CHAR[uCode]);
        }
        return rt.returnStdcall(2, 0);
      }
      return rt.returnStdcall(2, uCode);
    });
    reg('USER32.dll', 'UnregisterClassA', (rt) => rt.returnStdcall(2, 1));
    reg('USER32.dll', 'EnumThreadWindows', (rt) => rt.returnStdcall(3, 1));
    reg('USER32.dll', 'IsZoomed', (rt) => rt.returnStdcall(1, 0));
    reg('USER32.dll', 'IsWindow', (rt) => rt.returnStdcall(1, rt.windows.has(rt.readArg(0)) ? 1 : 0));
    reg('USER32.dll', 'IsChild', (rt) => rt.returnStdcall(2, 0));
    reg('USER32.dll', 'SetParent', (rt) => rt.returnStdcall(2, rt.primaryHwnd));
    reg('USER32.dll', 'GetParent', (rt) => rt.returnStdcall(1, 0));
    reg('USER32.dll', 'GetFocus', (rt) => rt.returnStdcall(0, rt.focusedHwnd || rt.primaryHwnd));
    reg('USER32.dll', 'ReleaseCapture', (rt) => rt.returnStdcall(0, 1));
    reg('USER32.dll', 'SetCursorPos', (rt) => {
      rt.mouseX = rt.readArg(0) | 0;
      rt.mouseY = rt.readArg(1) | 0;
      return rt.returnStdcall(2, 1);
    });
    const compileWin32Wildcard = (pattern) => {
      const pat = (pattern || '*').trim() || '*';
      if (pat === '*.*' || pat === '*') return () => true;
      if (!/[*?]/.test(pat)) {
        const lower = pat.toLowerCase();
        return (nameLower) => nameLower === lower;
      }
      const esc = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      const re = new RegExp(`^${esc}$`, 'i');
      return (nameLower) => re.test(nameLower);
    };
    reg('USER32.dll', 'DlgDirListA', (rt) => {
      const hDlg = rt.readArg(0);
      const lpPathSpec = rt.readArg(1);
      const nIDListBox = rt.readArg(2);
      const uFileType = rt.readArg(4);
      let lb = null;
      for (const w of rt.windows.values()) {
        if (!w.isListBox) continue;
        if (w.parentHwnd === hDlg && w.controlId === nIDListBox) {
          lb = w;
          break;
        }
        if (!lb && w.controlId === nIDListBox) lb = w;
      }
      const rawSpec = (lpPathSpec ? rt.readCString(lpPathSpec, 260) : '').trim() || '*.*';
      const cleaned = rawSpec.replace(/\\/g, '/');
      const hasWild = /[*?]/.test(cleaned);
      let targetDir = rt.getCurrentDirRel();
      let basePat = '*';
      if (!hasWild) {
        const candDir = rt.resolveVfsRel(cleaned);
        if (rt._hasVfsDir(candDir)) {
          targetDir = candDir;
          basePat = '*';
          rt.currentDir = targetDir ? `C:\\SMAC\\${targetDir.replace(/\//g, '\\')}` : 'C:\\SMAC';
        } else {
          const slash = cleaned.lastIndexOf('/');
          if (slash >= 0) {
            const dirPart = cleaned.slice(0, slash) || (cleaned.startsWith('/') ? '/' : '');
            targetDir = rt.resolveVfsRel(dirPart);
            basePat = cleaned.slice(slash + 1) || '*';
          } else {
            targetDir = rt.getCurrentDirRel();
            basePat = cleaned;
          }
        }
      } else {
        const slash = cleaned.lastIndexOf('/');
        if (slash >= 0) {
          const dirPart = cleaned.slice(0, slash) || (cleaned.startsWith('/') ? '/' : '');
          targetDir = rt.resolveVfsRel(dirPart);
          basePat = cleaned.slice(slash + 1) || '*';
          if (rt._hasVfsDir(targetDir)) {
            rt.currentDir = targetDir ? `C:\\SMAC\\${targetDir.replace(/\//g, '\\')}` : 'C:\\SMAC';
          }
        } else {
          targetDir = rt.getCurrentDirRel();
          basePat = cleaned;
        }
      }
      if (!rt._hasVfsDir(targetDir)) {
        rt.lastError = 3; // ERROR_PATH_NOT_FOUND
        return rt.returnStdcall(5, 0);
      }
      const items = [];
      if ((uFileType & 0x0010) !== 0) { // DDL_DIRECTORY
        if (targetDir !== '') items.push('[..]');
        for (const d of rt._listChildDirs(targetDir)) {
          items.push(`[${d.name}]`);
        }
      }
      const includeFiles = (uFileType & 0x8000) === 0 || (uFileType & 0x0027) !== 0;
      if (includeFiles) {
        const matcher = compileWin32Wildcard(basePat);
        const seen = new Set();
        const fileNames = [];
        for (const f of rt.vfs.values()) {
          const fPath = (f.rel || f.name || '').replace(/\\/g, '/').toLowerCase();
          const slash = fPath.lastIndexOf('/');
          const fDir = slash >= 0 ? fPath.slice(0, slash) : '';
          if (fDir !== targetDir) continue;
          const nameLower = f.name.toLowerCase();
          if (matcher(nameLower) && !seen.has(nameLower)) {
            seen.add(nameLower);
            fileNames.push(f.name);
          }
        }
        const providerList = rt._ensureProviderFileList();
        for (let i = 0; i < providerList.length; i++) {
          const f = providerList[i];
          if (f.dir !== targetDir) continue;
          if (matcher(f.nameLower) && !seen.has(f.nameLower)) {
            seen.add(f.nameLower);
            fileNames.push(f.name);
          }
        }
        fileNames.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
        for (const name of fileNames) items.push(name);
      }
      if (lb) lb.items = items;
      return rt.returnStdcall(5, 1);
    });
    reg('USER32.dll', 'MessageBeep', (rt) => rt.returnStdcall(1, 1));
    reg('USER32.dll', 'PostThreadMessageA', (rt) => rt.returnStdcall(4, 1));
    reg('USER32.dll', 'CreateIconIndirect', (rt) => rt.returnStdcall(1, 0x10003));
    reg('USER32.dll', 'DestroyCursor', (rt) => rt.returnStdcall(1, 1));
    reg('USER32.dll', 'CharUpperA', (rt) => {
      const p = rt.readArg(0);
      if ((p >>> 0) < 0x10000) return rt.returnStdcall(1, String.fromCharCode(p & 0xFF).toUpperCase().charCodeAt(0));
      const s = rt.readCString(p, 4096).toUpperCase();
      rt.writeCString(p, s);
      return rt.returnStdcall(1, p);
    });
    reg('USER32.dll', 'CharLowerA', (rt) => {
      const p = rt.readArg(0);
      if ((p >>> 0) < 0x10000) return rt.returnStdcall(1, String.fromCharCode(p & 0xFF).toLowerCase().charCodeAt(0));
      const s = rt.readCString(p, 4096).toLowerCase();
      rt.writeCString(p, s);
      return rt.returnStdcall(1, p);
    });
    reg('USER32.dll', 'GetWindowLongA', (rt) => {
      const win = rt.windows.get(rt.readArg(0));
      const idx = rt.readArg(1) | 0;
      if (win && idx === -4) return rt.returnStdcall(2, win.wndProc || 0);
      return rt.returnStdcall(2, win?.longs?.get(idx) || 0);
    });
    reg('USER32.dll', 'SetWindowLongA', (rt) => {
      const win = rt.windows.get(rt.readArg(0));
      const idx = rt.readArg(1) | 0;
      const val = rt.readArg(2);
      if (win) {
        if (!win.longs) win.longs = new Map();
        const prev = idx === -4 ? (win.wndProc || 0) : (win.longs.get(idx) || 0);
        if (idx === -4) win.wndProc = val;
        else win.longs.set(idx, val);
        return rt.returnStdcall(3, prev);
      }
      return rt.returnStdcall(3, 0);
    });
    reg('USER32.dll', 'CallWindowProcA', (rt) => {
      const dv = rt.dv;
      const esp = rt.getReg(CPU_OFF.ESP);
      const proc = dv.getUint32(esp + 4, true);
      if (proc && proc >= 0x400000) {
        const retAddr = dv.getUint32(esp, true);
        dv.setUint32(esp + 4, retAddr, true);
        rt.setReg(CPU_OFF.ESP, (esp + 4) >>> 0);
        rt.setReg(CPU_OFF.EIP, proc >>> 0);
        return CPU_STATUS.RUNNING;
      }
      return rt.returnStdcall(5, 0);
    });

    // === Missing KERNEL32.dll CRT/Unicode/FindFile handlers ===
    reg('KERNEL32.dll', 'GetEnvironmentStrings', (rt) => rt.returnStdcall(0, rt.alloc(4, 4)));
    reg('KERNEL32.dll', 'FreeEnvironmentStringsA', (rt) => rt.returnStdcall(1, 1));
    reg('KERNEL32.dll', 'SetUnhandledExceptionFilter', (rt) => rt.returnStdcall(1, 0));

    reg('KERNEL32.dll', 'MultiByteToWideChar', (rt) => {
      const lpSrc = rt.readArg(2);
      const cbSrc = rt.readArg(3) | 0;
      const lpDst = rt.readArg(4);
      const cchDst = rt.readArg(5) | 0;
      if (!lpSrc) return rt.returnStdcall(6, 0);
      const u8 = rt.u8;
      let len = 0;
      if (cbSrc < 0) {
        while (lpSrc + len < u8.length && u8[lpSrc + len] !== 0 && len < 65536) len++;
        len++; // include NUL
      } else {
        len = Math.max(0, Math.min(cbSrc, u8.length - lpSrc));
      }
      if (cchDst === 0 || !lpDst) return rt.returnStdcall(6, len);
      const n = Math.min(len, cchDst);
      const dv = rt.dv;
      for (let i = 0; i < n; i++) dv.setUint16(lpDst + i * 2, u8[lpSrc + i], true);
      return rt.returnStdcall(6, n);
    });

    reg('KERNEL32.dll', 'WideCharToMultiByte', (rt) => {
      const lpSrc = rt.readArg(2);
      const cchSrc = rt.readArg(3) | 0;
      const lpDst = rt.readArg(4);
      const cbDst = rt.readArg(5) | 0;
      if (!lpSrc) return rt.returnStdcall(8, 0);
      const dv = rt.dv;
      let len = 0;
      if (cchSrc < 0) {
        while (lpSrc + len * 2 + 1 < dv.byteLength && dv.getUint16(lpSrc + len * 2, true) !== 0 && len < 65536) len++;
        len++; // include NUL
      } else {
        len = Math.max(0, Math.min(cchSrc, (dv.byteLength - lpSrc) >> 1));
      }
      if (cbDst === 0 || !lpDst) return rt.returnStdcall(8, len);
      const n = Math.min(len, cbDst);
      const u8 = rt.u8;
      for (let i = 0; i < n; i++) {
        const ch = dv.getUint16(lpSrc + i * 2, true);
        u8[lpDst + i] = ch < 0x100 ? ch : 0x3F;
      }
      return rt.returnStdcall(8, n);
    });

    const charClassC1 = (ch) => {
      let mask = 0;
      if (ch >= 0x41 && ch <= 0x5A) mask |= 0x0001 | 0x0100; // C1_UPPER | C1_ALPHA
      else if (ch >= 0x61 && ch <= 0x7A) mask |= 0x0002 | 0x0100; // C1_LOWER | C1_ALPHA
      if (ch >= 0x30 && ch <= 0x39) mask |= 0x0004; // C1_DIGIT
      if (ch === 0x20 || ch === 0x09 || ch === 0x0A || ch === 0x0D || ch === 0x0B || ch === 0x0C) mask |= 0x0008; // C1_SPACE
      if ((ch >= 0x21 && ch <= 0x2F) || (ch >= 0x3A && ch <= 0x40) || (ch >= 0x5B && ch <= 0x60) || (ch >= 0x7B && ch <= 0x7E)) mask |= 0x0010; // C1_PUNCT
      if (ch < 0x20 || ch === 0x7F) mask |= 0x0020; // C1_CNTRL
      if (ch === 0x20 || ch === 0x09) mask |= 0x0040; // C1_BLANK
      if ((ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66)) mask |= 0x0080; // C1_XDIGIT
      return mask;
    };

    reg('KERNEL32.dll', 'GetStringTypeA', (rt) => {
      const dwInfoType = rt.readArg(1);
      const lpSrc = rt.readArg(2);
      const cchSrc = rt.readArg(3) | 0;
      const lpCharType = rt.readArg(4);
      if (!lpSrc || !lpCharType) return rt.returnStdcall(5, 0);
      const u8 = rt.u8;
      let len = cchSrc < 0 ? 0 : cchSrc;
      if (cchSrc < 0) { while (lpSrc + len < u8.length && u8[lpSrc + len] !== 0 && len < 65536) len++; len++; }
      const dv = rt.dv;
      for (let i = 0; i < len; i++) {
        dv.setUint16(lpCharType + i * 2, dwInfoType === 1 ? charClassC1(u8[lpSrc + i]) : 0, true);
      }
      return rt.returnStdcall(5, 1);
    });

    reg('KERNEL32.dll', 'GetStringTypeW', (rt) => {
      const dwInfoType = rt.readArg(0);
      const lpSrc = rt.readArg(1);
      const cchSrc = rt.readArg(2) | 0;
      const lpCharType = rt.readArg(3);
      if (!lpSrc || !lpCharType) return rt.returnStdcall(4, 0);
      const dv = rt.dv;
      let len = cchSrc < 0 ? 0 : cchSrc;
      if (cchSrc < 0) { while (lpSrc + len * 2 + 1 < dv.byteLength && dv.getUint16(lpSrc + len * 2, true) !== 0 && len < 65536) len++; len++; }
      for (let i = 0; i < len; i++) {
        dv.setUint16(lpCharType + i * 2, dwInfoType === 1 ? charClassC1(dv.getUint16(lpSrc + i * 2, true)) : 0, true);
      }
      return rt.returnStdcall(4, 1);
    });

    reg('KERNEL32.dll', 'LCMapStringA', (rt) => {
      const flags = rt.readArg(1);
      const lpSrc = rt.readArg(2);
      const cchSrc = rt.readArg(3) | 0;
      const lpDst = rt.readArg(4);
      const cchDst = rt.readArg(5) | 0;
      if (!lpSrc) return rt.returnStdcall(6, 0);
      const u8 = rt.u8;
      let len = cchSrc < 0 ? 0 : cchSrc;
      if (cchSrc < 0) { while (lpSrc + len < u8.length && u8[lpSrc + len] !== 0 && len < 65536) len++; len++; }
      if (cchDst === 0 || !lpDst) return rt.returnStdcall(6, len);
      const n = Math.min(len, cchDst);
      for (let i = 0; i < n; i++) {
        let ch = u8[lpSrc + i];
        if (flags & 0x100) { if (ch >= 0x41 && ch <= 0x5A) ch += 32; }
        else if (flags & 0x200) { if (ch >= 0x61 && ch <= 0x7A) ch -= 32; }
        u8[lpDst + i] = ch;
      }
      return rt.returnStdcall(6, n);
    });

    reg('KERNEL32.dll', 'LCMapStringW', (rt) => {
      const flags = rt.readArg(1);
      const lpSrc = rt.readArg(2);
      const cchSrc = rt.readArg(3) | 0;
      const lpDst = rt.readArg(4);
      const cchDst = rt.readArg(5) | 0;
      if (!lpSrc) return rt.returnStdcall(6, 0);
      const dv = rt.dv;
      let len = cchSrc < 0 ? 0 : cchSrc;
      if (cchSrc < 0) { while (lpSrc + len * 2 + 1 < dv.byteLength && dv.getUint16(lpSrc + len * 2, true) !== 0 && len < 65536) len++; len++; }
      if (cchDst === 0 || !lpDst) return rt.returnStdcall(6, len);
      const n = Math.min(len, cchDst);
      for (let i = 0; i < n; i++) {
        let ch = dv.getUint16(lpSrc + i * 2, true);
        if (flags & 0x100) { if (ch >= 0x41 && ch <= 0x5A) ch += 32; }
        else if (flags & 0x200) { if (ch >= 0x61 && ch <= 0x7A) ch -= 32; }
        dv.setUint16(lpDst + i * 2, ch, true);
      }
      return rt.returnStdcall(6, n);
    });

    const writeFindData = (rt, ptr, item) => {
      rt.u8.fill(0, ptr, ptr + 320);
      rt.dv.setUint32(ptr + 0, item.attributes ?? 0x80, true);
      rt.dv.setUint32(ptr + 32, item.size >>> 0, true); // nFileSizeLow
      const fname = (item.name || '').slice(0, 259);
      rt.writeCString(ptr + 44, fname);
    };
    reg('KERNEL32.dll', 'FindFirstFileA', (rt) => {
      const rawPat = rt.readCString(rt.readArg(0), 260);
      const lpFind = rt.readArg(1);
      let cleaned = (rawPat || '').trim().replace(/\\/g, '/');
      if (cleaned.length > 1 && cleaned.endsWith('/') && !/^[A-Za-z]:\/$/.test(cleaned)) {
        cleaned = cleaned.replace(/\/+$/, '');
      }
      let dirPat;
      let basePat;
      const lastSlash = cleaned.lastIndexOf('/');
      if (lastSlash >= 0) {
        const dirPart = cleaned.slice(0, lastSlash) || (cleaned.startsWith('/') ? '/' : '');
        dirPat = rt.resolveVfsRel(dirPart);
        basePat = cleaned.slice(lastSlash + 1) || '*';
      } else if (/^[A-Za-z]:$/.test(cleaned)) {
        dirPat = '';
        basePat = '*';
      } else {
        dirPat = rt.getCurrentDirRel();
        basePat = cleaned || '*';
      }
      const matcher = compileWin32Wildcard(basePat);
      const seen = new Set();
      const matches = [];
      for (const f of rt.vfs.values()) {
        const fPath = (f.rel || f.name || '').replace(/\\/g, '/').toLowerCase();
        const slash = fPath.lastIndexOf('/');
        const fDir = slash >= 0 ? fPath.slice(0, slash) : '';
        if (fDir !== dirPat) continue;
        const nameLower = f.name.toLowerCase();
        if (matcher(nameLower) && !seen.has(nameLower)) {
          seen.add(nameLower);
          matches.push({ name: f.name, size: f.bytes.length, attributes: 0x80 });
        }
      }
      for (const d of rt._listChildDirs(dirPat)) {
        const nameLower = d.name.toLowerCase();
        if (matcher(nameLower) && !seen.has(nameLower)) {
          seen.add(nameLower);
          matches.push({ name: d.name, size: 0, attributes: 0x10 });
        }
      }
      const list = rt._ensureProviderFileList();
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (f.dir !== dirPat) continue;
        if (matcher(f.nameLower) && !seen.has(f.nameLower)) {
          seen.add(f.nameLower);
          matches.push({ name: f.name, size: f.size, attributes: 0x80 });
        }
      }
      if (matches.length === 0 && dirPat === '') {
        for (let i = 0; i < list.length; i++) {
          const f = list[i];
          if (matcher(f.nameLower) && !seen.has(f.nameLower)) {
            seen.add(f.nameLower);
            matches.push({ name: f.name, size: f.size, attributes: 0x80 });
          }
        }
      }
      if (!matches.length) {
        rt.lastError = 2; // ERROR_FILE_NOT_FOUND
        return rt.returnStdcall(2, 0xFFFFFFFF);
      }
      if (!rt.findHandles) rt.findHandles = new Map();
      const h = (rt.nextHandle += 4);
      if (lpFind) writeFindData(rt, lpFind, matches[0]);
      rt.findHandles.set(h, { matches, idx: 1 });
      return rt.returnStdcall(2, h);
    });
    reg('KERNEL32.dll', 'FindNextFileA', (rt) => {
      const h = rt.readArg(0);
      const lpFind = rt.readArg(1);
      const st = rt.findHandles?.get(h);
      if (!st || st.idx >= st.matches.length) {
        rt.lastError = 18; // ERROR_NO_MORE_FILES
        return rt.returnStdcall(2, 0);
      }
      if (lpFind) writeFindData(rt, lpFind, st.matches[st.idx++]);
      return rt.returnStdcall(2, 1);
    });
    reg('KERNEL32.dll', 'FindClose', (rt) => {
      rt.findHandles?.delete(rt.readArg(0));
      return rt.returnStdcall(1, 1);
    });

    return map;
  }
}
