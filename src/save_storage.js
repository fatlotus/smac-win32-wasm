/**
 * Browser localStorage persistence adapter for SMAC save files, Hall of Fame,
 * and Alpha Centauri.ini. Gracefully ignores QuotaExceededError or missing storage.
 */

const PREFIX = 'smac_saves_v1:';
const INDEX_KEY = `${PREFIX}__index__`;

function normalizeKey(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:\/*/, '')
    .replace(/^smac\//i, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .toLowerCase();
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
    if (!storage) return;
    try {
      storage.setItem(INDEX_KEY, JSON.stringify(index));
    } catch {
      // Ignore quota or privacy-mode storage failures
    }
  };

  const saveFile = (rawPath, bytes) => {
    if (!storage) return false;
    const key = normalizeKey(rawPath);
    if (!shouldPersistPath(key)) return false;
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    try {
      storage.setItem(PREFIX + key, bytesToBase64(u8));
      const index = readIndex();
      index[key] = { size: u8.length, updatedAt: Date.now() };
      writeIndex(index);
      return true;
    } catch {
      return false;
    }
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
        const b64 = storage.getItem(PREFIX + key);
        if (b64 !== null) {
          out[key] = base64ToBytes(b64);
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
    shouldPersistPath,
    saveFile,
    deleteFile,
    loadAll,
    listSaves,
  };
}
