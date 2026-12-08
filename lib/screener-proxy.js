// Screener reverse proxy — zero npm dependencies (Node >= 18 built-ins only).
// Routes /screener and /screener/* to a trusted local Next.js upstream.
// Security:
//   - Only loopback upstreams are permitted.
//   - Any client-supplied x-draco-internal header is stripped and re-injected
//     with the server-side secret before forwarding. The secret is never sent
//     to the browser.
//   - Path traversal and open-proxy patterns are rejected.
//   - Sensitive responses receive Cache-Control: private, no-store.
//   - Upstream Location headers are rewritten so the browser stays on DRACO's
//     origin rather than navigating directly to the Next.js upstream.
//   - 502 Bad Gateway on upstream connection failure.
//   - 504 Gateway Timeout when the upstream does not respond in time.
'use strict';
const http = require('node:http');
const https = require('node:https');

// Only loopback upstreams are trusted.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// RFC 7230 hop-by-hop headers plus x-draco-internal (always stripped from client).
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade',
  'x-draco-internal',
]);

// Upstream response headers that must not reach the browser.
const STRIP_RESPONSE = new Set(['x-draco-internal', 'transfer-encoding']);

/**
 * Validate that `upstream` is a loopback http/https URL.
 * Returns a URL object on success, null on failure.
 */
function validateUpstream(upstream) {
  if (!upstream || typeof upstream !== 'string') return null;
  let u;
  try { u = new URL(upstream); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!LOOPBACK.has(u.hostname)) return null;
  return u;
}

/**
 * Validate that `raw` is a safe /screener or /screener/* path:
 *   - No null bytes.
 *   - No path traversal sequences after percent-decoding.
 *   - No backslashes (Windows-style traversal).
 *   - Must be exactly '/screener' or start with '/screener/'.
 *
 * Returns the original (un-decoded) path string on success, null on failure.
 */
function safePath(raw) {
  if (!raw || raw.includes('\0')) return null;
  if (raw.includes('\\')) return null;

  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { return null; }

  // Reject traversal sequences in the decoded form.
  if (decoded.includes('/../') || decoded.endsWith('/..')) return null;
  if (decoded.includes('/./') || decoded.endsWith('/.')) return null;

  // Must be exactly /screener or /screener/…
  if (decoded !== '/screener' && !decoded.startsWith('/screener/')) return null;

  return raw; // forward original encoded path; upstream parses its own URL
}

/**
 * Rewrite an absolute Location header that points to the upstream origin so
 * that the browser stays on DRACO's origin.  Relative Location values are
 * passed through unchanged (the browser resolves them against DRACO's URL).
 */
function rewriteLocation(location, upstreamBase, reqHeaders) {
  if (!location) return location;
  try {
    const loc = new URL(location);
    if (loc.origin === upstreamBase.origin) {
      // Rewrite to DRACO's apparent origin.
      const proto = (reqHeaders['x-forwarded-proto'] || 'http').split(',')[0].trim();
      const host = reqHeaders['host'] || upstreamBase.host;
      return `${proto}://${host}${loc.pathname}${loc.search}`;
    }
  } catch { /* relative URL — pass through */ }
  return location;
}

/**
 * Factory: returns an async request handler for /screener routes.
 *
 * @param {object} opts
 *   getUpstream()  → string – SCREENER_UPSTREAM env var value
 *   getSecret()    → string – DRACO_INTERNAL_SECRET env var value
 *   gateOk(req)    → bool   – returns true if the DRACO password gate is satisfied
 *   timeoutMs      → number – upstream timeout (default 30 000 ms)
 */
function createScreenerProxy({ getUpstream, getSecret, gateOk, timeoutMs = 30000 }) {
  return async function proxyScreener(req, res, url) {
    const upstream = getUpstream();
    const secret = getSecret();

    // --- configuration guard ---
    const upstreamBase = validateUpstream(upstream);
    if (!upstreamBase || !secret) {
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return void res.end('Screener upstream not configured.');
    }

    // --- path safety ---
    const safe = safePath(url.pathname);
    if (safe === null) {
      res.writeHead(400, { 'Cache-Control': 'no-store' });
      return void res.end('Bad Request');
    }

    // --- DRACO gate ---
    if (!gateOk(req)) {
      // Browser navigation: redirect to the DRACO login screen.
      res.writeHead(302, { 'Location': '/?auth=locked', 'Cache-Control': 'no-store' });
      return void res.end();
    }

    // --- build upstream request headers ---
    const upHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) upHeaders[k] = v;
    }
    // Inject the server-to-server secret; always overwrite any client value.
    upHeaders['x-draco-internal'] = secret;
    upHeaders['host'] = upstreamBase.host;

    const targetPath = safe + (url.search || '');
    const targetUrl = `${upstreamBase.origin}${targetPath}`;
    const lib = upstreamBase.protocol === 'https:' ? https : http;

    return new Promise((resolve) => {
      const upReq = lib.request(targetUrl, { method: req.method, headers: upHeaders }, (upRes) => {
        // Strip hop-by-hop and sensitive headers from upstream response.
        const resHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (!STRIP_RESPONSE.has(k.toLowerCase())) resHeaders[k] = v;
        }
        // Ensure responses cannot be served from a public cache.
        if (!resHeaders['cache-control'] ||
            !resHeaders['cache-control'].includes('no-store')) {
          resHeaders['cache-control'] = resHeaders['cache-control']
            ? `${resHeaders['cache-control']}, no-store`
            : 'private, no-store';
        }
        // Rewrite upstream Location headers.
        if (upRes.headers.location) {
          resHeaders['location'] = rewriteLocation(upRes.headers.location, upstreamBase, req.headers);
        }

        res.writeHead(upRes.statusCode, resHeaders);
        upRes.pipe(res, { end: true });
        upRes.on('end', resolve);
        upRes.on('error', () => resolve());
      });

      upReq.setTimeout(timeoutMs, () => {
        upReq.destroy(new Error('upstream timeout'));
      });

      upReq.on('error', (err) => {
        if (!res.headersSent) {
          const isTimeout = err.message === 'upstream timeout';
          const status = isTimeout ? 504 : 502;
          const body = isTimeout ? 'Gateway Timeout' : 'Bad Gateway';
          res.writeHead(status, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end(body);
        }
        resolve();
      });

      req.pipe(upReq, { end: true });
    });
  };
}

module.exports = { createScreenerProxy, safePath, validateUpstream, rewriteLocation };
