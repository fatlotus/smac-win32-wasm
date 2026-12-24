import {
  createChallengeTicket,
  createSessionToken,
  formatLogoutCookie,
  formatSessionCookie,
  parseCookies,
  verifyChallengeProof,
  verifySessionToken,
} from '../../src/auth_protocol.js';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function isSecureRequest(request, url) {
  return url.protocol === 'https:' || request.headers.get('X-Forwarded-Proto') === 'https';
}

function getSessionTokenFromRequest(request, secure) {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  return cookies['__Host-smac_session'] || (!secure ? cookies['smac_session'] : '') || '';
}

function sanitizeAssetName(name) {
  if (!name || typeof name !== 'string') return null;
  const decoded = decodeURIComponent(name);
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('..')) return null;
  if (!/^[a-zA-Z0-9._-]+$/.test(decoded)) return null;
  return decoded;
}

function parseRangeHeader(rangeHeader, totalLength) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) return null;
  let start;
  let end;
  if (match[1] === '' && match[2] === '') return null;
  if (match[1] === '') {
    const suffix = parseInt(match[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = parseInt(match[1], 10);
    end = match[2] === '' ? totalLength - 1 : Math.min(totalLength - 1, parseInt(match[2], 10));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalLength) {
    return { invalid: true };
  }
  return { start, end };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();
    const secure = isSecureRequest(request, url);
    const secret = env.SESSION_SECRET || '';

    if (pathname.startsWith('/api/')) {
      // --- Auth routes ---
      if (pathname === '/api/auth/status' && method === 'GET') {
        if (!secret) return jsonResponse({ authenticated: false });
        const token = getSessionTokenFromRequest(request, secure);
        const check = await verifySessionToken(token, secret);
        return jsonResponse({ authenticated: Boolean(check.valid) });
      }

      if (pathname === '/api/auth/challenge' && method === 'POST') {
        if (!secret) return jsonResponse({ error: 'Server auth secret not configured' }, 500);
        const tableJson = await env.SMAC_ASSETS.get('__auth/proof_table.json', 'json');
        if (!tableJson) return jsonResponse({ error: 'Verification table unavailable' }, 503);
        const challenge = await createChallengeTicket(tableJson, secret);
        return jsonResponse(challenge, 200);
      }

      if (pathname === '/api/auth/verify' && method === 'POST') {
        if (!secret) return jsonResponse({ error: 'Server auth secret not configured' }, 500);
        const tableJson = await env.SMAC_ASSETS.get('__auth/proof_table.json', 'json');
        if (!tableJson) return jsonResponse({ error: 'Verification table unavailable' }, 503);
        let proof;
        try {
          proof = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON payload' }, 400);
        }
        const check = await verifyChallengeProof(proof, tableJson, secret);
        if (!check.ok) {
          return jsonResponse({ error: 'Ownership verification failed', reason: check.reason }, 403);
        }
        const token = await createSessionToken(tableJson, secret);
        return jsonResponse(
          { authenticated: true },
          200,
          { 'Set-Cookie': formatSessionCookie(token, { secure }) },
        );
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        return jsonResponse(
          { authenticated: false },
          200,
          { 'Set-Cookie': formatLogoutCookie({ secure }) },
        );
      }

      // --- Strictly auth-gated game assets ---
      if (pathname.startsWith('/api/game/')) {
        if (!secret) return jsonResponse({ error: 'Ownership proof required' }, 401);
        const token = getSessionTokenFromRequest(request, secure);
        const sess = await verifySessionToken(token, secret);
        if (!sess.valid) {
          return jsonResponse({ error: 'Ownership proof required' }, 401);
        }

        if (pathname === '/api/game/manifest' && (method === 'GET' || method === 'HEAD')) {
          const manifest = await env.SMAC_ASSETS.get('manifest.json', 'text');
          if (!manifest) return jsonResponse({ error: 'Manifest not found' }, 404);
          return new Response(method === 'HEAD' ? null : manifest, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'private, max-age=300',
              ...SECURITY_HEADERS,
            },
          });
        }

        if (pathname.startsWith('/api/game/pack/') && (method === 'GET' || method === 'HEAD')) {
          const name = sanitizeAssetName(pathname.slice('/api/game/pack/'.length));
          if (!name) return jsonResponse({ error: 'Invalid pack name' }, 400);
          const data = await env.SMAC_ASSETS.get(`packs/${name}`, 'arrayBuffer');
          if (!data) return jsonResponse({ error: 'Pack not found' }, 404);
          return new Response(method === 'HEAD' ? null : data, {
            status: 200,
            headers: {
              'Content-Type': 'application/gzip',
              'Content-Length': String(data.byteLength),
              'Cache-Control': 'private, max-age=86400',
              ...SECURITY_HEADERS,
            },
          });
        }

        if (pathname.startsWith('/api/game/wasm/') && (method === 'GET' || method === 'HEAD')) {
          const name = sanitizeAssetName(pathname.slice('/api/game/wasm/'.length));
          if (!name) return jsonResponse({ error: 'Invalid wasm bundle name' }, 400);
          const data = await env.SMAC_ASSETS.get(`wasm/${name}`, 'arrayBuffer');
          if (!data) return jsonResponse({ error: 'Bundle not found' }, 404);
          return new Response(method === 'HEAD' ? null : data, {
            status: 200,
            headers: {
              'Content-Type': 'application/gzip',
              'Content-Length': String(data.byteLength),
              'Cache-Control': 'private, max-age=86400',
              ...SECURITY_HEADERS,
            },
          });
        }

        if (pathname.startsWith('/api/game/movies/') && (method === 'GET' || method === 'HEAD')) {
          const rawName = sanitizeAssetName(pathname.slice('/api/game/movies/'.length));
          if (!rawName || !rawName.toLowerCase().endsWith('.mp4')) {
            return jsonResponse({ error: 'Invalid movie name' }, 400);
          }
          const name = rawName.toLowerCase();
          const data = await env.SMAC_ASSETS.get(`movies/${name}`, 'arrayBuffer');
          if (!data) return jsonResponse({ error: 'Movie not found' }, 404);
          const total = data.byteLength;
          const rangeHeader = request.headers.get('Range');
          if (rangeHeader) {
            const r = parseRangeHeader(rangeHeader, total);
            if (!r || r.invalid) {
              return new Response(null, {
                status: 416,
                headers: { 'Content-Range': `bytes */${total}`, ...SECURITY_HEADERS },
              });
            }
            const slice = data.slice(r.start, r.end + 1);
            return new Response(method === 'HEAD' ? null : slice, {
              status: 206,
              headers: {
                'Content-Type': 'video/mp4',
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${r.start}-${r.end}/${total}`,
                'Content-Length': String(slice.byteLength),
                'Cache-Control': 'private, max-age=86400',
                ...SECURITY_HEADERS,
              },
            });
          }
          return new Response(method === 'HEAD' ? null : data, {
            status: 200,
            headers: {
              'Content-Type': 'video/mp4',
              'Accept-Ranges': 'bytes',
              'Content-Length': String(total),
              'Cache-Control': 'private, max-age=86400',
              ...SECURITY_HEADERS,
            },
          });
        }

        return jsonResponse({ error: 'Not found' }, 404);
      }

      return jsonResponse({ error: 'Not found' }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404, headers: SECURITY_HEADERS });
  },
};
