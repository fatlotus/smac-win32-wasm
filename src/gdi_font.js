/**
 * Minimal built-in 8x8 ASCII bitmap font (0x20..0x7E) for GDI TextOutA rendering
 * onto 8-bit indexed or 32-bit BGRA/RGBA DIB and DirectDraw surfaces.
 */

// Classic crisp 8x8 bitmap glyphs encoded as 16-hex-char rows (8 bytes top-to-bottom)
const FONT_HEX = {
  32: '0000000000000000', // ' '
  33: '183c3c1818001800', // '!'
  34: '6c6c240000000000', // '"'
  35: '6c6cfe6cfe6c6c00', // '#'
  36: '183e603c067c1800', // '$'
  37: '00c6cc183066c600', // '%'
  38: '386c3876dccc7600', // '&'
  39: '1818300000000000', // '''
  40: '0c18303030180c00', // '('
  41: '30180c0c0c183000', // ')'
  42: '00663cff3c660000', // '*'
  43: '0018187e18180000', // '+'
  44: '0000000000181830', // ','
  45: '0000007e00000000', // '-'
  46: '0000000000181800', // '.'
  47: '060c183060c08000', // '/'
  48: '3c666e7666663c00', // '0'
  49: '1838181818187e00', // '1'
  50: '3c66061c30607e00', // '2'
  51: '3c66061c06663c00', // '3'
  52: '0c1c3c6cfe0c0c00', // '4'
  53: '7e607c0606663c00', // '5'
  54: '1c30607c66663c00', // '6'
  55: '7e060c1830303000', // '7'
  56: '3c66663c66663c00', // '8'
  57: '3c66663e060c3800', // '9'
  58: '0018180000181800', // ':'
  59: '0018180000181830', // ';'
  60: '0c18306030180c00', // '<'
  61: '00007e007e000000', // '='
  62: '30180c060c183000', // '>'
  63: '3c660c1818001800', // '?'
  64: '3c666e6e60623c00', // '@'
  65: '183c66667e666600', // 'A'
  66: '7c66667c66667c00', // 'B'
  67: '3c66606060663c00', // 'C'
  68: '786c6666666c7800', // 'D'
  69: '7e60607c60607e00', // 'E'
  70: '7e60607c60606000', // 'F'
  71: '3c66606e66663e00', // 'G'
  72: '6666667e66666600', // 'H'
  73: '3c18181818183c00', // 'I'
  74: '0606060666663c00', // 'J'
  75: '666c7870786c6600', // 'K'
  76: '6060606060607e00', // 'L'
  77: 'c6eefefed6c6c600', // 'M'
  78: '66767e7e6e666600', // 'N'
  79: '3c66666666663c00', // 'O'
  80: '7c66667c60606000', // 'P'
  81: '3c6666666e3c0600', // 'Q'
  82: '7c66667c786c6600', // 'R'
  83: '3c66603c06663c00', // 'S'
  84: '7e18181818181800', // 'T'
  85: '6666666666663c00', // 'U'
  86: '66666666663c1800', // 'V'
  87: 'c6c6c6d6fefec600', // 'W'
  88: '66663c183c666600', // 'X'
  89: '6666663c18181800', // 'Y'
  90: '7e060c1830607e00', // 'Z'
  91: '3c30303030303c00', // '['
  92: 'c06030180c060200', // '\'
  93: '3c0c0c0c0c0c3c00', // ']'
  94: '183c660000000000', // '^'
  95: '000000000000ff00', // '_'
  96: '30180c0000000000', // '`'
  97: '00003c063e663e00', // 'a'
  98: '60607c6666667c00', // 'b'
  99: '00003c6060603c00', // 'c'
  100: '06063e6666663e00', // 'd'
  101: '00003c667e603c00', // 'e'
  102: '1c307c3030303000', // 'f'
  103: '00003e66663e063c', // 'g'
  104: '60607c6666666600', // 'h'
  105: '1800381818183c00', // 'i'
  106: '0600060606663c00', // 'j'
  107: '6060666c786c6600', // 'k'
  108: '3818181818183c00', // 'l'
  109: '0000ecfed6c6c600', // 'm'
  110: '00007c6666666600', // 'n'
  111: '00003c6666663c00', // 'o'
  112: '00007c66667c6060', // 'p'
  113: '00003e66663e0606', // 'q'
  114: '00007c6660606000', // 'r'
  115: '00003e603c067c00', // 's'
  116: '30307c3030301c00', // 't'
  117: '0000666666663e00', // 'u'
  118: '00006666663c1800', // 'v'
  119: '0000c6c6d6fe6c00', // 'w'
  120: '0000663c183c6600', // 'x'
  121: '00006666663e063c', // 'y'
  122: '00007e0c18307e00', // 'z'
  123: '0e18187018180e00', // '{'
  124: '1818180018181800', // '|'
  125: '7018180e18187000', // '}'
  126: '76dc000000000000', // '~'
};

const GLYPH_BYTES = new Uint8Array(128 * 8);
for (const [codeStr, hex] of Object.entries(FONT_HEX)) {
  const code = Number(codeStr);
  for (let row = 0; row < 8; row++) {
    GLYPH_BYTES[code * 8 + row] = parseInt(hex.slice(row * 2, row * 2 + 2), 16);
  }
}

export function findNearestPaletteIndex(paletteRGBA, r, g, b) {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < 256; i++) {
    const dr = paletteRGBA[i * 4 + 0] - r;
    const dg = paletteRGBA[i * 4 + 1] - g;
    const db = paletteRGBA[i * 4 + 2] - b;
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      bestDist = d;
      best = i;
      if (d === 0) break;
    }
  }
  return best;
}

const _palLookupCache = new Map();
let _palCacheRef = null;
let _palCacheVersion = -1;

export function findNearestPaletteIndexCached(paletteRGBA, r, g, b, paletteVersion = -1) {
  if (!paletteRGBA || paletteVersion < 0) {
    return findNearestPaletteIndex(paletteRGBA, r, g, b);
  }
  if (_palCacheRef !== paletteRGBA || _palCacheVersion !== paletteVersion) {
    _palLookupCache.clear();
    _palCacheRef = paletteRGBA;
    _palCacheVersion = paletteVersion;
  }
  const key = ((r & 0xFF) << 16) | ((g & 0xFF) << 8) | (b & 0xFF);
  const hit = _palLookupCache.get(key);
  if (hit !== undefined) return hit;
  const idx = findNearestPaletteIndex(paletteRGBA, r, g, b);
  if (_palLookupCache.size >= 512) {
    _palLookupCache.delete(_palLookupCache.keys().next().value);
  }
  _palLookupCache.set(key, idx);
  return idx;
}

/**
 * Draw ASCII text onto a surface buffer in linear memory.
 * `colorRef` is a Win32 COLORREF (0x00BBGGRR).
 */
export function drawBitmapText({
  u8,
  bufPtr,
  width,
  height,
  bpp,
  pitch,
  topDown = true,
  x,
  y,
  text,
  colorRef = 0x00FFFFFF,
  paletteRGBA = null,
  opaque = false,
  bkColorRef = 0x00000000,
}) {
  if (!bufPtr || !text || width <= 0 || height <= 0) return;
  const uColor = colorRef >>> 0;
  const uBk = bkColorRef >>> 0;
  const isFgPalIdx = (uColor & 0xFFFF0000) === 0x10FF0000 || (uColor >>> 24) === 0x01;
  const isBgPalIdx = (uBk & 0xFFFF0000) === 0x10FF0000 || (uBk >>> 24) === 0x01;
  const fgPalIdx = uColor & 0xFF;
  const bgPalIdx = uBk & 0xFF;
  const r = isFgPalIdx && paletteRGBA ? paletteRGBA[fgPalIdx * 4 + 0] : (uColor & 0xFF);
  const g = isFgPalIdx && paletteRGBA ? paletteRGBA[fgPalIdx * 4 + 1] : ((uColor >> 8) & 0xFF);
  const b = isFgPalIdx && paletteRGBA ? paletteRGBA[fgPalIdx * 4 + 2] : ((uColor >> 16) & 0xFF);
  const br = isBgPalIdx && paletteRGBA ? paletteRGBA[bgPalIdx * 4 + 0] : (uBk & 0xFF);
  const bg = isBgPalIdx && paletteRGBA ? paletteRGBA[bgPalIdx * 4 + 1] : ((uBk >> 8) & 0xFF);
  const bb = isBgPalIdx && paletteRGBA ? paletteRGBA[bgPalIdx * 4 + 2] : ((uBk >> 16) & 0xFF);
  const fgIdx = bpp === 8 ? (isFgPalIdx ? fgPalIdx : (paletteRGBA ? findNearestPaletteIndex(paletteRGBA, r, g, b) : 15)) : 15;
  const bgIdx = bpp === 8 ? (isBgPalIdx ? bgPalIdx : (paletteRGBA ? findNearestPaletteIndex(paletteRGBA, br, bg, bb) : 0)) : 0;

  let curX = x | 0;
  const baseY = y | 0;
  for (let ci = 0; ci < text.length; ci++) {
    const rawCode = text.charCodeAt(ci);
    const code = rawCode >= 32 && rawCode <= 126 ? rawCode : 63; // '?'
    for (let row = 0; row < 8; row++) {
      const py = baseY + row;
      if (py < 0 || py >= height) continue;
      const memRow = topDown ? py : (height - 1 - py);
      const rowOff = bufPtr + memRow * pitch;
      const bits = GLYPH_BYTES[code * 8 + row];
      for (let col = 0; col < 8; col++) {
        const px = curX + col;
        if (px < 0 || px >= width) continue;
        const set = (bits & (0x80 >> col)) !== 0;
        if (!set && !opaque) continue;
        if (bpp === 8) {
          u8[rowOff + px] = set ? fgIdx : bgIdx;
        } else if (bpp === 16) {
          const cr = set ? r : br;
          const cg = set ? g : bg;
          const cb = set ? b : bb;
          const val = ((cr >> 3) << 11) | ((cg >> 2) << 5) | (cb >> 3);
          u8[rowOff + px * 2] = val & 0xFF;
          u8[rowOff + px * 2 + 1] = (val >> 8) & 0xFF;
        } else if (bpp === 32) {
          const off = rowOff + px * 4;
          u8[off + 0] = set ? b : bb;
          u8[off + 1] = set ? g : bg;
          u8[off + 2] = set ? r : br;
          u8[off + 3] = 255;
        }
      }
    }
    curX += 8;
  }
}

let _scratchCanvas = null;
let _scratchCtx = null;

function _getFontCtx(minW = 1024, minH = 128) {
  if (!_scratchCtx) {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      _scratchCanvas = document.createElement('canvas');
    } else if (typeof OffscreenCanvas !== 'undefined') {
      _scratchCanvas = new OffscreenCanvas(Math.max(1024, minW), Math.max(128, minH));
    } else {
      return null;
    }
    _scratchCanvas.width = Math.max(1024, minW);
    _scratchCanvas.height = Math.max(128, minH);
    _scratchCtx = _scratchCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (_scratchCanvas.width < minW) {
    _scratchCanvas.width = Math.min(2048, Math.max(minW, _scratchCanvas.width * 2));
  }
  if (_scratchCanvas.height < minH) {
    _scratchCanvas.height = Math.min(512, Math.max(minH, _scratchCanvas.height * 2));
  }
  return _scratchCtx;
}

export function buildCssFont(font) {
  if (font && typeof font === 'object' && font._cssFont) return font._cssFont;
  const px = Math.max(9, Math.min(64, Math.round(font?.pixelSize || 13)));
  const italic = font?.italic ? 'italic ' : '';
  const bold = (font?.weight || 400) >= 600 ? 'bold ' : '';
  const rawFace = (font?.faceName || '').trim();
  const low = rawFace.toLowerCase();
  let family = '"Arial Narrow", "Liberation Sans Narrow", Arial, sans-serif';
  if (low.includes('alpha centauri')) {
    family = '"Alpha Centauri", "Arial Narrow", "Liberation Sans Narrow", Arial, sans-serif';
  } else if (low.includes('times')) {
    family = '"Times New Roman", "Liberation Serif", Georgia, serif';
  } else if (low.includes('courier')) {
    family = '"Courier New", monospace';
  } else if (rawFace && !low.includes('arial narrow')) {
    family = `"${rawFace.replace(/"/g, '')}", "Arial Narrow", "Liberation Sans Narrow", Arial, sans-serif`;
  }
  const css = `${italic}${bold}${px}px ${family}`;
  if (font && typeof font === 'object') font._cssFont = css;
  return css;
}

const _metricsCache = new Map();

export function getGdiTextMetrics(font) {
  const cssFont = buildCssFont(font);
  const weight = (font?.weight || 400) >= 600 ? 700 : 400;
  const cached = _metricsCache.get(cssFont);
  if (cached) return cached;

  const px = Math.max(9, Math.min(64, Math.round(font?.pixelSize || 13)));
  const ctx = _getFontCtx(128, 64);
  if (!ctx) {
    const h = Math.max(10, Math.min(64, Math.round(font?.pixelSize || 12)));
    const tm = {
      tmHeight: h,
      tmAscent: Math.round(h * 0.75),
      tmDescent: Math.max(2, h - Math.round(h * 0.75)),
      tmAveCharWidth: Math.max(5, Math.round(h * 0.55)),
      tmMaxCharWidth: Math.max(7, Math.round(h * 0.85)),
      tmWeight: weight,
    };
    return tm;
  }

  ctx.font = cssFont;
  const ag = ctx.measureText('Ag');
  const mW = ctx.measureText('M').width;
  const xW = ctx.measureText('x').width;
  const rawAsc = Math.ceil(ag.actualBoundingBoxAscent || px * 0.78);
  const rawDesc = Math.ceil(ag.actualBoundingBoxDescent || px * 0.22);
  const tmAscent = Math.max(8, rawAsc + 1);
  const tmDescent = Math.max(2, rawDesc);
  const tmHeight = Math.max(10, tmAscent + tmDescent);
  const tm = {
    tmHeight,
    tmAscent,
    tmDescent,
    tmAveCharWidth: Math.max(4, Math.round(xW || px * 0.45)),
    tmMaxCharWidth: Math.max(6, Math.ceil(mW || px * 0.75)),
    tmWeight: weight,
  };
  _metricsCache.set(cssFont, tm);
  return tm;
}

const _measureCache = new Map();
const _maskCache = new Map();
const MAX_MEASURE_CACHE = 2048;
const MAX_MASK_CACHE = 2048;

export function clearGdiFontCaches() {
  _metricsCache.clear();
  _measureCache.clear();
  _maskCache.clear();
  _palLookupCache.clear();
  _palCacheRef = null;
  _palCacheVersion = -1;
}

export function measureGdiText(font, text) {
  const tm = getGdiTextMetrics(font);
  if (!text) return { cx: 0, cy: tm.tmHeight };
  const cssFont = buildCssFont(font);
  const key = `${cssFont}\0${text}`;
  const cached = _measureCache.get(key);
  if (cached !== undefined) {
    _measureCache.delete(key);
    _measureCache.set(key, cached);
    return { cx: cached, cy: tm.tmHeight };
  }
  const ctx = _getFontCtx(128, 64);
  if (!ctx) {
    return { cx: text.length * 8, cy: tm.tmHeight };
  }
  ctx.font = cssFont;
  const cx = Math.ceil(ctx.measureText(text).width);
  if (_measureCache.size >= MAX_MEASURE_CACHE) {
    _measureCache.delete(_measureCache.keys().next().value);
  }
  _measureCache.set(key, cx);
  return { cx, cy: tm.tmHeight };
}

function _decodeColorRef(colorRef, paletteRGBA) {
  const u = colorRef >>> 0;
  const isPalIdx = (u & 0xFFFF0000) === 0x10FF0000 || (u >>> 24) === 0x01;
  const palIdx = u & 0xFF;
  const r = isPalIdx && paletteRGBA ? paletteRGBA[palIdx * 4 + 0] : (u & 0xFF);
  const g = isPalIdx && paletteRGBA ? paletteRGBA[palIdx * 4 + 1] : ((u >> 8) & 0xFF);
  const b = isPalIdx && paletteRGBA ? paletteRGBA[palIdx * 4 + 2] : ((u >> 16) & 0xFF);
  return { isPalIdx, palIdx, r, g, b };
}

/**
 * Draw Win32 GDI text using authentic Canvas2D TrueType fonts when available
 * (with single-channel alpha mask LRU caching to avoid mobile GPU readback stalls),
 * falling back to crisp bitmap font in headless Node.
 */
export function drawGdiText({
  u8,
  bufPtr,
  width,
  height,
  bpp,
  pitch,
  topDown = true,
  x,
  y,
  text,
  colorRef = 0x00FFFFFF,
  paletteRGBA = null,
  paletteVersion = -1,
  opaque = false,
  bkColorRef = 0x00000000,
  font = null,
  textAlign = 0,
  clipRect = null,
}) {
  if (!bufPtr || !text || width <= 0 || height <= 0) return;

  const tm = getGdiTextMetrics(font);
  const { cx } = measureGdiText(font, text);

  let drawX = x | 0;
  if ((textAlign & 0x06) === 0x06) drawX = (x | 0) - Math.floor(cx / 2); // TA_CENTER
  else if ((textAlign & 0x02) !== 0) drawX = (x | 0) - cx; // TA_RIGHT

  let baselineY = (y | 0) + tm.tmAscent;
  if ((textAlign & 0x18) === 0x18) baselineY = y | 0; // TA_BASELINE
  else if ((textAlign & 0x08) !== 0) baselineY = (y | 0) - tm.tmDescent; // TA_BOTTOM

  const ctx = _getFontCtx(cx + 12, tm.tmHeight + 12);
  if (!ctx) {
    // Headless Node fallback
    drawBitmapText({
      u8,
      bufPtr,
      width,
      height,
      bpp,
      pitch,
      topDown,
      x: drawX,
      y: baselineY - 8,
      text,
      colorRef,
      paletteRGBA,
      opaque,
      bkColorRef,
    });
    return;
  }

  const fg = _decodeColorRef(colorRef, paletteRGBA);
  const fgIdx = bpp === 8
    ? (fg.isPalIdx ? fg.palIdx : (paletteRGBA ? findNearestPaletteIndexCached(paletteRGBA, fg.r, fg.g, fg.b, paletteVersion) : 15))
    : 15;
  let bg = null;
  let bgIdx = 0;
  if (opaque) {
    bg = _decodeColorRef(bkColorRef, paletteRGBA);
    bgIdx = bpp === 8
      ? (bg.isPalIdx ? bg.palIdx : (paletteRGBA ? findNearestPaletteIndexCached(paletteRGBA, bg.r, bg.g, bg.b, paletteVersion) : 0))
      : 0;
  }

  const clipL = clipRect ? Math.max(0, clipRect.left | 0) : 0;
  const clipT = clipRect ? Math.max(0, clipRect.top | 0) : 0;
  const clipR = clipRect ? Math.min(width, clipRect.right | 0) : width;
  const clipB = clipRect ? Math.min(height, clipRect.bottom | 0) : height;
  if (clipR <= clipL || clipB <= clipT) return;

  const padX = 4;
  const padY = 4;
  const topY = baselineY - tm.tmAscent;

  if (opaque) {
    const ox0 = Math.max(clipL, drawX);
    const ox1 = Math.min(clipR, drawX + cx);
    const oy0 = Math.max(clipT, topY);
    const oy1 = Math.min(clipB, baselineY + tm.tmDescent);
    for (let py = oy0; py < oy1; py++) {
      const memRow = topDown ? py : (height - 1 - py);
      const rowOff = bufPtr + memRow * pitch;
      if (bpp === 8) {
        if (ox1 > ox0) u8.fill(bgIdx, rowOff + ox0, rowOff + ox1);
      } else if (bpp === 16) {
        const val = ((bg.r >> 3) << 11) | ((bg.g >> 2) << 5) | (bg.b >> 3);
        const lo = val & 0xFF, hi = (val >> 8) & 0xFF;
        for (let px = ox0; px < ox1; px++) {
          u8[rowOff + px * 2] = lo;
          u8[rowOff + px * 2 + 1] = hi;
        }
      } else if (bpp === 32) {
        for (let px = ox0; px < ox1; px++) {
          const off = rowOff + px * 4;
          u8[off + 0] = bg.b;
          u8[off + 1] = bg.g;
          u8[off + 2] = bg.r;
          u8[off + 3] = 255;
        }
      }
    }
  }

  const cssFont = buildCssFont(font);
  const maskKey = `${cssFont}\0${font?.underline ? 1 : 0}\0${text}`;
  let mask = _maskCache.get(maskKey);
  if (mask) {
    _maskCache.delete(maskKey);
    _maskCache.set(maskKey, mask);
  } else {
    const boxW = Math.min(_scratchCanvas.width, Math.max(1, cx + padX * 2));
    const boxH = Math.min(_scratchCanvas.height, Math.max(1, tm.tmHeight + padY * 2));
    ctx.clearRect(0, 0, boxW, boxH);
    ctx.font = cssFont;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, padX, padY + tm.tmAscent);
    if (font?.underline) {
      ctx.fillRect(padX, padY + tm.tmAscent + 1, Math.max(1, cx), 1);
    }
    const imgData = ctx.getImageData(0, 0, boxW, boxH).data;
    const alpha = new Uint8Array(boxW * boxH);
    for (let i = 0; i < alpha.length; i++) alpha[i] = imgData[i * 4 + 3];
    mask = { boxW, boxH, alpha };
    if (_maskCache.size >= MAX_MASK_CACHE) {
      _maskCache.delete(_maskCache.keys().next().value);
    }
    _maskCache.set(maskKey, mask);
  }

  const { boxW, boxH, alpha } = mask;
  const fg565 = ((fg.r >> 3) << 11) | ((fg.g >> 2) << 5) | (fg.b >> 3);
  const fg565Lo = fg565 & 0xFF, fg565Hi = (fg565 >> 8) & 0xFF;
  const pxSize = Math.round(font?.pixelSize || 13);
  const isBold = (font?.weight || 400) >= 600;
  const alphaThresh = (pxSize <= 12 && !isBold) ? 124 : (isBold || pxSize >= 15) ? 144 : 132;
  const originX = drawX - padX;
  const originY = topY - padY;

  for (let sy = 0; sy < boxH; sy++) {
    const py = originY + sy;
    if (py < clipT || py >= clipB) continue;
    const memRow = topDown ? py : (height - 1 - py);
    const rowOff = bufPtr + memRow * pitch;
    const srcRowOff = sy * boxW;
    for (let sx = 0; sx < boxW; sx++) {
      const a = alpha[srcRowOff + sx];
      if (a === 0) continue;
      const px = originX + sx;
      if (px < clipL || px >= clipR) continue;
      if (bpp === 8) {
        if (a >= alphaThresh) u8[rowOff + px] = fgIdx;
      } else if (bpp === 16) {
        if (a >= alphaThresh) {
          u8[rowOff + px * 2] = fg565Lo;
          u8[rowOff + px * 2 + 1] = fg565Hi;
        }
      } else if (bpp === 32) {
        const off = rowOff + px * 4;
        const af = a / 255;
        const inv = 1 - af;
        u8[off + 0] = Math.round(fg.b * af + u8[off + 0] * inv);
        u8[off + 1] = Math.round(fg.g * af + u8[off + 1] * inv);
        u8[off + 2] = Math.round(fg.r * af + u8[off + 2] * inv);
        u8[off + 3] = 255;
      }
    }
  }
}
