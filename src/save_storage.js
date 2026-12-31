/**
 * Browser save persistence adapters for SMAC save files, Hall of Fame,
 * and Alpha Centauri.ini.
 *
 * Primary browser backend: IndexedDB (hundreds of MB quota, raw Uint8Array)
 * with automatic one-time migration from legacy localStorage entries.
 * Fallback / synchronous backend: localStorage with fast pure-JS LZ77
 * compression ('lz1:' prefix) and oldest-autosave eviction on QuotaExceededError
 * so rotating autosaves can never silently starve out regular saves.
 */

const PREFIX = 'smac_saves_v1:';
const INDEX_KEY = `${PREFIX}__index__`;
const LZ_PREFIX = 'lz1:';

function normalizeKey(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:\/*/, '')
    .replace(/^smac\//i, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .toLowerCase();
}

function isAutosaveKey(key) {
  return /^saves\/auto\//.test(key);
}

function autosaveSlotNumber(key) {
  const m = key.match(/autosave\s+(\d+)\.sav$/i);
  return m ? parseInt(m[1], 10) : 0;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Compact, lossless pure-JS LZ77 compressor (hash table, 16-bit offset up to
 * 65535, min match 3, max match 130). Prepends 4-byte LE uncompressed length.
 *
 * Token byte format:
 *   0xxxxxxx (0x00..0x7F): literal run of (token + 1) bytes (1..128)
 *   1xxxxxxx (0x80..0xFF): match of length ((token & 0x7F) + 3) bytes (3..130),
 *                          followed by uint16 LE back-reference offset (1..65535).
 */
export function compressBytes(input) {
  const src = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  const len = src.length;
  const out = [
    len & 0xFF,
    (len >>> 8) & 0xFF,
    (len >>> 16) & 0xFF,
    (len >>> 24) & 0xFF,
  ];
  if (len === 0) return new Uint8Array(out);

  const HASH_BITS = 14;
  const HASH_SIZE = 1 << HASH_BITS;
  const hashTable = new Int32Array(HASH_SIZE);
  hashTable.fill(-1);

  const MAX_DIST = 0xFFFF;
  const MIN_MATCH = 3;
  const MAX_MATCH = 130;

  let litStart = 0;
  const flushLiterals = (end) => {
    while (litStart < end) {
      const n = Math.min(128, end - litStart);
      out.push(n - 1);
      for (let k = 0; k < n; k++) out.push(src[litStart + k]);
      litStart += n;
    }
  };

  let i = 0;
  while (i <= len - MIN_MATCH) {
    const h = (((src[i] << 16) | (src[i + 1] << 8) | src[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
    const cand = hashTable[h];
    hashTable[h] = i;

    if (cand >= 0 && i - cand <= MAX_DIST && src[cand] === src[i] && src[cand + 1] === src[i + 1] && src[cand + 2] === src[i + 2]) {
      const limit = Math.min(MAX_MATCH, len - i);
      let mlen = 3;
      while (mlen < limit && src[cand + mlen] === src[i + mlen]) mlen++;
      flushLiterals(i);
      const dist = i - cand;
      out.push(0x80 | (mlen - MIN_MATCH), dist & 0xFF, (dist >>> 8) & 0xFF);
      // Populate hash entries for a couple of skipped positions on long matches
      if (mlen > 4) {
        const endPos = Math.min(i + mlen, len - MIN_MATCH);
        const step = mlen > 32 ? 2 : 1;
        for (let p = i + 1; p < endPos; p += step) {
          const hp = (((src[p] << 16) | (src[p + 1] << 8) | src[p + 2]) * 2654435761) >>> (32 - HASH_BITS);
          hashTable[hp] = p;
        }
      }
      i += mlen;
      litStart = i;
    } else {
      i++;
    }
  }
  flushLiterals(len);
  return new Uint8Array(out);
}

export function decompressBytes(compressed) {
  const src = compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed || 0);
  if (src.length < 4) throw new Error('Corrupt LZ77 header');
  const expectedLen = (src[0] | (src[1] << 8) | (src[2] << 16) | (src[3] << 24)) >>> 0;
  const out = new Uint8Array(expectedLen);
  let sp = 4;
  let dp = 0;
  while (sp < src.length) {
    const token = src[sp++];
    if ((token & 0x80) === 0) {
      const n = token + 1;
      if (sp + n > src.length || dp + n > expectedLen) {
        throw new Error('Corrupt LZ77 literal run');
      }
      out.set(src.subarray(sp, sp + n), dp);
      sp += n;
      dp += n;
    } else {
      const mlen = (token & 0x7F) + 3;
      if (sp + 2 > src.length) throw new Error('Corrupt LZ77 match offset');
      const dist = src[sp] | (src[sp + 1] << 8);
      sp += 2;
      if (dist <= 0 || dist > dp || dp + mlen > expectedLen) {
        throw new Error('Corrupt LZ77 back-reference');
      }
      for (let k = 0; k < mlen; k++) {
        out[dp] = out[dp - dist];
        dp++;
      }
    }
  }
  if (dp !== expectedLen) throw new Error('Truncated LZ77 stream');
  return out;
}

function encodeStoredBytes(u8) {
  if (u8.length >= 64) {
    const comp = compressBytes(u8);
    if (comp.length < u8.length) {
      return LZ_PREFIX + bytesToBase64(comp);
    }
  }
  return bytesToBase64(u8);
}

function decodeStoredBytes(stored) {
  if (stored.startsWith(LZ_PREFIX)) {
    return decompressBytes(base64ToBytes(stored.slice(LZ_PREFIX.length)));
  }
  return base64ToBytes(stored);
}

export function shouldPersistPath(rawPath) {
  const key = normalizeKey(rawPath);
  if (!key) return false;
  if (key.endsWith('.tmp')) return false;
  if (key.endsWith('.sav')) return true;
  if (key.startsWith('saves/')) return true;
  if (key.endsWith('.hof')) return true;
  if (key.includes('halloffame')) return true;
  if (key === 'alpha centauri.ini') return true;
  return false;
}

export function createLocalStorageSaveStore(storage = globalThis.localStorage) {
  const readIndex = () => {
    if (!storage) return {};
    try {
      const raw = storage.getItem(INDEX_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const writeIndex = (index) => {
    if (!storage) return false;
    try {
      storage.setItem(INDEX_KEY, JSON.stringify(index));
      return true;
    } catch {
      // Ignore quota or privacy-mode storage failures
      return false;
    }
  };

  const saveFile = (rawPath, bytes) => {
    if (!storage) return false;
    const key = normalizeKey(rawPath);
    if (!shouldPersistPath(key)) return false;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    const encoded = encodeStoredBytes(u8);
    const tryWriteWithIndex = (index) => {
      storage.setItem(PREFIX + key, encoded);
      index[key] = { size: u8.length, updatedAt: Date.now() };
      return writeIndex(index);
    };

    try {
      const index = readIndex();
      if (tryWriteWithIndex(index)) return true;
    } catch (err) {
      // Fall through to autosave eviction for non-autosave files
      if (isAutosaveKey(key)) {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[save_storage] Failed to persist', key, err);
        }
        return false;
      }
    }

    // Never silently lose a regular save / INI / Hall of Fame to autosave bloat.
    // Evict oldest autosaves (never regular saves) one by one until both payload and index fit.
    if (!isAutosaveKey(key)) {
      const index = readIndex();
      const victims = Object.keys(index)
        .filter((k) => k !== key && isAutosaveKey(k))
        .sort((a, b) => {
          const ta = index[a]?.updatedAt || 0;
          const tb = index[b]?.updatedAt || 0;
          if (ta !== tb) return ta - tb;
          return autosaveSlotNumber(b) - autosaveSlotNumber(a);
        });
      for (const victim of victims) {
        try {
          storage.removeItem(PREFIX + victim);
        } catch {
          // ignore
        }
        delete index[victim];
        writeIndex(index);
        try {
          if (tryWriteWithIndex(index)) return true;
        } catch {
          // Keep evicting older autosaves
        }
      }
    }
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[save_storage] Failed to persist', key, 'quota exceeded');
    }
    return false;
  };

  const deleteFile = (rawPath) => {
    if (!storage) return false;
    const key = normalizeKey(rawPath);
    try {
      storage.removeItem(PREFIX + key);
      const index = readIndex();
      if (key in index) {
        delete index[key];
        writeIndex(index);
      }
      return true;
    } catch {
      return false;
    }
  };

  const loadAll = () => {
    const out = {};
    if (!storage) return out;
    const index = readIndex();
    for (const key of Object.keys(index)) {
      try {
        const stored = storage.getItem(PREFIX + key);
        if (stored !== null) {
          out[key] = decodeStoredBytes(stored);
        }
      } catch {
        // Skip corrupt entries
      }
    }
    return out;
  };

  const listSaves = () => {
    const index = readIndex();
    return Object.entries(index)
      .filter(([key]) => /\.sav$/i.test(key))
      .map(([path, meta]) => ({ path, size: meta?.size || 0, updatedAt: meta?.updatedAt || 0 }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };

  return {
    backend: 'localStorage',
    shouldPersistPath,
    saveFile,
    deleteFile,
    loadAll,
    listSaves,
  };
}

function idbOpen(idbFactory, dbName, storeName) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = idbFactory.open(dbName, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, { keyPath: 'path' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error || new Error('IndexedDB getAll failed'));
    } catch (err) {
      reject(err);
    }
  });
}

function idbPut(db, storeName, record) {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB put failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB put aborted'));
    } catch (err) {
      reject(err);
    }
  });
}

function idbApplyBatch(db, storeName, batch) {
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const [key, entry] of batch) {
        if (entry.op === 'put') store.put(entry.record);
        else store.delete(key);
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB batch failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB batch aborted'));
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Open an IndexedDB-backed save store with synchronous read/write cache matching
 * createLocalStorageSaveStore's API, plus automatic migration of legacy
 * localStorage entries and graceful fallback when IndexedDB is unavailable.
 */
export async function openBrowserSaveStore({
  indexedDB = globalThis.indexedDB,
  localStorage = globalThis.localStorage,
  dbName = 'smac_saves_db',
  storeName = 'files',
} = {}) {
  if (!indexedDB || typeof indexedDB.open !== 'function') {
    return createLocalStorageSaveStore(localStorage);
  }

  let db;
  try {
    db = await idbOpen(indexedDB, dbName, storeName);
  } catch (err) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[save_storage] IndexedDB unavailable, falling back to localStorage:', err);
    }
    return createLocalStorageSaveStore(localStorage);
  }

  const cache = new Map();
  const dirtyOps = new Map();
  let flushPromise = null;
  const scheduleFlush = () => {
    if (flushPromise) return flushPromise;
    flushPromise = Promise.resolve().then(async () => {
      try {
        while (dirtyOps.size > 0) {
          const batch = [...dirtyOps.entries()];
          dirtyOps.clear();
          try {
            await idbApplyBatch(db, storeName, batch);
          } catch (err) {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[save_storage] IndexedDB operation failed:', err);
            }
          }
        }
      } finally {
        flushPromise = null;
      }
    });
    return flushPromise;
  };

  try {
    const existing = await idbGetAll(db, storeName);
    for (const rec of existing) {
      if (!rec || !rec.path) continue;
      const key = normalizeKey(rec.path);
      const u8 = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes || 0);
      cache.set(key, {
        bytes: u8,
        size: rec.size ?? u8.length,
        updatedAt: rec.updatedAt || 0,
      });
    }
  } catch (err) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[save_storage] Failed reading IndexedDB records, falling back to localStorage:', err);
    }
    return createLocalStorageSaveStore(localStorage);
  }

  // One-time / incremental migration from legacy localStorage entries
  if (localStorage) {
    try {
      const legacy = createLocalStorageSaveStore(localStorage);
      const legacyRawIndex = localStorage.getItem(INDEX_KEY);
      const legacyIndex = legacyRawIndex ? JSON.parse(legacyRawIndex) : {};
      const legacyFiles = legacy.loadAll();
      let indexChanged = false;
      for (const [key, bytes] of Object.entries(legacyFiles)) {
        const legacyMeta = legacyIndex && typeof legacyIndex === 'object' ? legacyIndex[key] : null;
        const legacyUpdatedAt = legacyMeta?.updatedAt || 0;
        const cur = cache.get(key);
        const shouldCopy = !cur || legacyUpdatedAt > cur.updatedAt;
        if (shouldCopy) {
          const copy = new Uint8Array(bytes);
          const rec = { path: key, bytes: copy, size: copy.length, updatedAt: legacyUpdatedAt || Date.now() };
          await idbPut(db, storeName, rec);
          cache.set(key, { bytes: copy, size: rec.size, updatedAt: rec.updatedAt });
        }
        // Reclaim legacy localStorage space for migrated saves
        if (/\.sav$/i.test(key)) {
          try {
            localStorage.removeItem(PREFIX + key);
          } catch {
            // ignore
          }
          if (legacyIndex && key in legacyIndex) {
            delete legacyIndex[key];
            indexChanged = true;
          }
        }
      }
      if (indexChanged && legacyIndex) {
        try {
          if (Object.keys(legacyIndex).length === 0) {
            localStorage.removeItem(INDEX_KEY);
          } else {
            localStorage.setItem(INDEX_KEY, JSON.stringify(legacyIndex));
          }
        } catch {
          // ignore
        }
      }
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[save_storage] Legacy localStorage migration warning:', err);
      }
    }
  }

  const saveFile = (rawPath, bytes) => {
    const key = normalizeKey(rawPath);
    if (!shouldPersistPath(key)) return false;
    const copy = new Uint8Array(bytes instanceof Uint8Array ? bytes : (bytes || 0));
    const updatedAt = Date.now();
    cache.set(key, { bytes: copy, size: copy.length, updatedAt });
    dirtyOps.set(key, { op: 'put', record: { path: key, bytes: copy, size: copy.length, updatedAt } });
    scheduleFlush();
    return true;
  };

  const deleteFile = (rawPath) => {
    const key = normalizeKey(rawPath);
    if (!key) return false;
    cache.delete(key);
    if (localStorage) {
      try {
        localStorage.removeItem(PREFIX + key);
      } catch {
        // ignore
      }
    }
    dirtyOps.set(key, { op: 'delete' });
    scheduleFlush();
    return true;
  };

  const loadAll = () => {
    const out = {};
    for (const [key, rec] of cache.entries()) {
      out[key] = rec.bytes.slice();
    }
    return out;
  };

  const listSaves = () => {
    const out = [];
    for (const [path, rec] of cache.entries()) {
      if (/\.sav$/i.test(path)) {
        out.push({ path, size: rec.size || 0, updatedAt: rec.updatedAt || 0 });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  };

  const flush = () => (dirtyOps.size > 0 ? scheduleFlush() : (flushPromise || Promise.resolve()));

  return {
    backend: 'indexeddb',
    shouldPersistPath,
    saveFile,
    deleteFile,
    loadAll,
    listSaves,
    flush,
  };
}
