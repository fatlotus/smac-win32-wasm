import { CPU_OFF, CPU_STATE_ADDR, CPU_STATUS } from './memory_layout.js';

/**
 * Verified entry VA of SMAC retail terran.exe's `void __cdecl PlayMovie(const char *movieName)`.
 */
export const SMAC_PLAY_MOVIE_VA = 0x00407080;

/**
 * Prologue bytes at 0x00407080 in retail terran.exe used to avoid hooking unrelated PE binaries.
 */
export const SMAC_PLAY_MOVIE_SIG = [0x6A, 0xFF, 0x64, 0xA1, 0x00, 0x00, 0x00, 0x00];

/**
 * Placeholder files seeded into the VFS so SMAC's movie-presence check (0x0053f7d6) succeeds
 * and enables both opening and intermediate Secret Project / faction / victory cinematics.
 */
export const SMAC_MOVIE_SENTINEL_FILES = ['movies/virtualworld.wve'];

export function matchesSmacPlayMovieSignature(pe, memU8) {
  if (!pe || pe.imageBase !== 0x00400000) return false;
  if (!memU8 || SMAC_PLAY_MOVIE_VA + SMAC_PLAY_MOVIE_SIG.length > memU8.length) return false;
  for (let i = 0; i < SMAC_PLAY_MOVIE_SIG.length; i++) {
    if (memU8[SMAC_PLAY_MOVIE_VA + i] !== SMAC_PLAY_MOVIE_SIG[i]) return false;
  }
  return true;
}

export function normalizeMovieName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^movies\//i, '')
    .replace(/\.wve$/i, '')
    .replace(/\.mp4$/i, '');
  const base = cleaned.split('/').pop() || '';
  return base.toLowerCase();
}

/**
 * Create a __cdecl guest hook for `PlayMovie(const char *name)`.
 * Pops the return address (caller cleans cdecl stack arg), sets EAX = 1,
 * yields the frame so the browser can play the MP4 overlay, and calls `onPlayMovie(movieName)`.
 */
export function createPlayMovieHook(onPlayMovie) {
  return (runtime) => {
    const dv = runtime.dv;
    const esp = dv.getUint32(CPU_STATE_ADDR + CPU_OFF.ESP, true);
    const retVa = dv.getUint32(esp, true);
    const namePtr = dv.getUint32(esp + 4, true);
    const rawName = namePtr ? runtime.readCString(namePtr, 128) : '';
    const movieName = normalizeMovieName(rawName);

    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EAX, 1, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.ESP, (esp + 4) >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.EIP, retVa >>> 0, true);
    dv.setUint32(CPU_STATE_ADDR + CPU_OFF.STATUS, CPU_STATUS.YIELD_FRAME, true);

    if (runtime.onDebugPrint) {
      runtime.onDebugPrint(`[MOVIE] PlayMovie("${rawName}") -> "${movieName}"`);
    }
    if (movieName && typeof onPlayMovie === 'function') {
      onPlayMovie(movieName, rawName);
    }
    return CPU_STATUS.YIELD_FRAME;
  };
}
