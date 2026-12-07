'use strict';
// Reverse proxy tests: unit tests for path/upstream validation and
// integration tests using real in-process HTTP servers.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createScreenerProxy, safePath, validateUpstream, rewriteLocation } = require('../lib/screener-proxy');

// ─── unit: safePath ───────────────────────────────────────────────────────────
describe('safePath()', () => {
  test('accepts /screener exactly', () => assert.equal(safePath('/screener'), '/screener'));
  test('accepts /screener/ with trailing slash', () => assert.equal(safePath('/screener/'), '/screener/'));
  test('accepts /screener/page', () => assert.equal(safePath('/screener/page'), '/screener/page'));
  test('accepts /screener/_next/static/chunk.js', () =>
    assert.equal(safePath('/screener/_next/static/chunk.js'), '/screener/_next/static/chunk.js'));
  test('accepts percent-encoded safe path', () =>
    assert.equal(safePath('/screener/foo%20bar'), '/screener/foo%20bar'));

  test('rejects /screenermalicious', () => assert.equal(safePath('/screenermalicious'), null));
  test('rejects /screener/../etc/passwd', () => assert.equal(safePath('/screener/../etc/passwd'), null));
  test('rejects encoded traversal', () => assert.equal(safePath('/screener/%2e%2e/etc'), null));
  test('rejects null byte', () => assert.equal(safePath('/screener/foo\0bar'), null));
  test('rejects backslash traversal', () => assert.equal(safePath('/screener\\..\\etc'), null));
  test('rejects empty string', () => assert.equal(safePath(''), null));
  test('rejects null', () => assert.equal(safePath(null), null));
  test('rejects /api/anything', () => assert.equal(safePath('/api/anything'), null));
  test('rejects /screener/./dot', () => assert.equal(safePath('/screener/./dot'), null));
});

// ─── unit: validateUpstream ───────────────────────────────────────────────────
describe('validateUpstream()', () => {
  test('accepts http://127.0.0.1:3000', () => {
    const u = validateUpstream('http://127.0.0.1:3000');
    assert.ok(u && u.hostname === '127.0.0.1');
  });
  test('accepts http://localhost:3000', () => {
    const u = validateUpstream('http://localhost:3000');
    assert.ok(u && u.hostname === 'localhost');
  });
  test('rejects external host', () => assert.equal(validateUpstream('http://example.com:3000'), null));
  test('rejects non-loopback IP', () => assert.equal(validateUpstream('http://10.0.0.1:3000'), null));
  test('rejects non-http protocol', () => assert.equal(validateUpstream('ftp://127.0.0.1:3000'), null));
  test('rejects empty string', () => assert.equal(validateUpstream(''), null));
  test('rejects null', () => assert.equal(validateUpstream(null), null));
  test('rejects malformed URL', () => assert.equal(validateUpstream('not-a-url'), null));
});

// ─── unit: rewriteLocation ───────────────────────────────────────────────────
describe('rewriteLocation()', () => {
  const upstream = new URL('http://127.0.0.1:3000');

  test('rewrites absolute Location on upstream origin', () => {
    const result = rewriteLocation('http://127.0.0.1:3000/screener', upstream, { host: '127.0.0.1:5180' });
    assert.equal(result, 'http://127.0.0.1:5180/screener');
  });
  test('passes through relative Location unchanged', () => {
    const result = rewriteLocation('/screener', upstream, { host: '127.0.0.1:5180' });
    assert.equal(result, '/screener');
  });
  test('passes through external absolute Location unchanged', () => {
    const result = rewriteLocation('https://example.com/page', upstream, { host: '127.0.0.1:5180' });
    assert.equal(result, 'https://example.com/page');
  });
  test('uses x-forwarded-proto if present', () => {
    const result = rewriteLocation('http://127.0.0.1:3000/screener', upstream,
      { host: '127.0.0.1:5180', 'x-forwarded-proto': 'https' });
    assert.equal(result, 'https://127.0.0.1:5180/screener');
  });
});

// ─── integration helpers ──────────────────────────────────────────────────────
const SECRET = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

/** Start a server on a random loopback port; returns { port, close() }. */
function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      const close = () => new Promise((r) => {
        if (srv.closeAllConnections) srv.closeAllConnections();
        srv.close(r);
      });
      resolve({ port, close, server: srv });
    });
  });
}

/** HTTP GET/request helper. Returns { status, headers, body }. */
function req(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers };
    const r = http.request(opts, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (body !== null) r.write(body);
    r.end();
  });
}

/**
 * Wrap a createScreenerProxy handler in a real HTTP server.
 * The gate is satisfied when the request carries an `x-test-gate: valid` header.
 */
async function proxyServer(upstreamPort, overrides = {}) {
  const proxyFn = createScreenerProxy({
    getUpstream: () => `http://127.0.0.1:${upstreamPort}`,
    getSecret: () => SECRET,
    gateOk: (r) => r.headers['x-test-gate'] === 'valid',
    timeoutMs: 3000,
    ...overrides,
  });

  return startServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try { await proxyFn(request, response, url); }
    catch (e) {
      if (!response.headersSent) {
        response.writeHead(500).end('internal error: ' + e.message);
      }
    }
  });
}

// ─── integration: proxy handler ──────────────────────────────────────────────
describe('proxy integration', async () => {
  // Single shared upstream that echoes details of received request.
  const upstream = await startServer((upReq, upRes) => {
    const internal = upReq.headers['x-draco-internal'] || '';
    if (internal !== SECRET) {
      upRes.writeHead(403, { 'content-type': 'text/plain' });
      return void upRes.end('Forbidden from upstream');
    }
    upRes.writeHead(200, { 'content-type': 'application/json' });
    upRes.end(JSON.stringify({
      path: upReq.url,
      method: upReq.method,
      internal,
    }));
  });

  const proxy = await proxyServer(upstream.port);

  test.after(async () => {
    await proxy.close();
    await upstream.close();
  });

  // ── authentication ─────────────────────────────────────────────────────────
  test('unauthenticated request redirects to login', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`);
    assert.equal(r.status, 302);
    assert.match(r.headers['location'] || '', /auth=locked/);
  });

  test('authenticated request reaches upstream and returns 200', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.internal, SECRET);
  });

  // ── x-draco-internal spoofing ─────────────────────────────────────────────
  test('client-supplied x-draco-internal is stripped and replaced', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`, {
      headers: { 'x-test-gate': 'valid', 'x-draco-internal': 'spoofed-value' },
    });
    // Upstream should see the real secret and return 200, not 403.
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.internal, SECRET, 'upstream must receive the real secret');
  });

  test('x-draco-internal is never echoed in response to browser', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
    assert.ok(!r.headers['x-draco-internal'], 'secret must not appear in browser response');
  });

  // ── direct upstream authentication bypass ────────────────────────────────
  test('direct request to upstream without x-draco-internal returns 403', async () => {
    const r = await req(`http://127.0.0.1:${upstream.port}/screener`);
    assert.equal(r.status, 403);
  });

  // ── query parameters ──────────────────────────────────────────────────────
  test('query parameters are preserved', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener/page?foo=bar&baz=1`, {
      headers: { 'x-test-gate': 'valid' },
    });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.match(body.path, /foo=bar/);
  });

  // ── path safety ───────────────────────────────────────────────────────────
  test('path traversal is rejected 400', async () => {
    // We encode the traversal so curl/http doesn't normalize it
    const r = await req(`http://127.0.0.1:${proxy.port}/screener/..%2Fetc%2Fpasswd`, {
      headers: { 'x-test-gate': 'valid' },
    });
    assert.equal(r.status, 400);
  });

  test('path outside /screener is rejected 400', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screenermalicious`, {
      headers: { 'x-test-gate': 'valid' },
    });
    assert.equal(r.status, 400);
  });

  // ── cache headers ─────────────────────────────────────────────────────────
  test('response includes no-store cache-control', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
    assert.ok((r.headers['cache-control'] || '').includes('no-store'), 'must have no-store');
  });

  // ── static assets ─────────────────────────────────────────────────────────
  test('static asset path is forwarded with x-draco-internal', async () => {
    const r = await req(`http://127.0.0.1:${proxy.port}/screener/_next/static/chunk.js`, {
      headers: { 'x-test-gate': 'valid' },
    });
    // Upstream echo server returns 200 for authenticated requests.
    assert.equal(r.status, 200);
  });

  // ── upstream failures ─────────────────────────────────────────────────────
  test('upstream connection refused returns 502', async () => {
    const badProxy = await proxyServer(19999); // nothing on this port
    try {
      const r = await req(`http://127.0.0.1:${badProxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
      assert.equal(r.status, 502);
    } finally { await badProxy.close(); }
  });

  test('upstream timeout returns 504', async () => {
    const slow = await startServer((_rq, _rs) => { /* never responds */ });
    const slowProxy = await proxyServer(slow.port, { timeoutMs: 300 });
    try {
      const r = await req(`http://127.0.0.1:${slowProxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
      assert.equal(r.status, 504);
    } finally {
      await slowProxy.close();
      await slow.close();
    }
  });

  // ── unconfigured proxy ────────────────────────────────────────────────────
  test('missing secret returns 503', async () => {
    const noSecret = await startServer(async (rq, rs) => {
      const pf = createScreenerProxy({ getUpstream: () => `http://127.0.0.1:${upstream.port}`, getSecret: () => '', gateOk: () => true });
      await pf(rq, rs, new URL(rq.url, 'http://localhost'));
    });
    try {
      const r = await req(`http://127.0.0.1:${noSecret.port}/screener`);
      assert.equal(r.status, 503);
    } finally { await noSecret.close(); }
  });

  test('external upstream returns 503', async () => {
    const extProxy = await startServer(async (rq, rs) => {
      const pf = createScreenerProxy({ getUpstream: () => 'http://evil.com:3000', getSecret: () => SECRET, gateOk: () => true });
      await pf(rq, rs, new URL(rq.url, 'http://localhost'));
    });
    try {
      const r = await req(`http://127.0.0.1:${extProxy.port}/screener`);
      assert.equal(r.status, 503);
    } finally { await extProxy.close(); }
  });

  // ── redirect handling ─────────────────────────────────────────────────────
  test('upstream redirect Location is rewritten to DRACO origin', async () => {
    const redirectUp = await startServer((rq, rs) => {
      rs.writeHead(308, { location: `http://127.0.0.1:${redirectUp.port}/screener` });
      rs.end();
    });
    const rProxy = await proxyServer(redirectUp.port);
    try {
      const r = await req(`http://127.0.0.1:${rProxy.port}/screener/`, {
        headers: { 'x-test-gate': 'valid', host: `127.0.0.1:${rProxy.port}` },
      });
      assert.equal(r.status, 308);
      assert.ok(!(r.headers['location'] || '').includes(`:${redirectUp.port}`), 'must not leak upstream port');
      assert.match(r.headers['location'] || '', new RegExp(`:${rProxy.port}`));
    } finally {
      await rProxy.close();
      await redirectUp.close();
    }
  });

  // ── sensitive response caching ────────────────────────────────────────────
  test('upstream cache-control without no-store is tightened', async () => {
    const cachyUp = await startServer((rq, rs) => {
      rs.writeHead(200, { 'cache-control': 'public, max-age=3600', 'content-type': 'text/plain' });
      rs.end('hello');
    });
    const cachyProxy = await proxyServer(cachyUp.port, {
      getUpstream: () => `http://127.0.0.1:${cachyUp.port}`,
      getSecret: () => SECRET,
      gateOk: () => true,
    });
    try {
      const r = await req(`http://127.0.0.1:${cachyProxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
      assert.ok((r.headers['cache-control'] || '').includes('no-store'), 'must add no-store');
    } finally {
      await cachyProxy.close();
      await cachyUp.close();
    }
  });

  // ── credential leakage ────────────────────────────────────────────────────
  test('internal secret does not appear in 403 response body', async () => {
    // Unauthenticated request (gate fails)
    const r = await req(`http://127.0.0.1:${proxy.port}/screener`);
    assert.ok(!r.body.includes(SECRET), 'secret must not appear in 403 body');
    assert.ok(!r.body.includes('x-draco'), 'header name must not appear in 403 body');
  });

  test('internal secret does not appear in 502 response body', async () => {
    const badProxy = await proxyServer(19998);
    try {
      const r = await req(`http://127.0.0.1:${badProxy.port}/screener`, { headers: { 'x-test-gate': 'valid' } });
      assert.ok(!r.body.includes(SECRET), 'secret must not appear in 502 body');
    } finally { await badProxy.close(); }
  });
});
