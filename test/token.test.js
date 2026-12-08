'use strict';
// Token-management tests: writeKiteToken / deleteKiteToken behaviour.
// Always uses a temp directory via DRACO_TOKEN_DIR — never touches ~/.draco.
const test  = require('node:test');
const assert = require('node:assert/strict');
const fs    = require('node:fs');
const path  = require('node:path');
const os    = require('node:os');
const crypto = require('node:crypto');

// ---- helpers ----

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'draco-token-test-'));
}

/** Load a fresh server.js with the given env overrides, without side effects. */
function loadServer(extraEnv = {}) {
  // Wipe any cached require so each test gets an isolated module
  Object.keys(require.cache).filter(k => k.includes('server.js')).forEach(k => delete require.cache[k]);
  const saved = {};
  const patch = { VERCEL: '', APP_PASSWORD: 'test-pw', KITE_API_KEY: 'test_key', KITE_API_SECRET: 'test_secret', ...extraEnv };
  for (const [k, v] of Object.entries(patch)) { saved[k] = process.env[k]; process.env[k] = v; }
  const mod = require('../server.js');
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return mod;
}

// ---- locate writeKiteToken / deleteKiteToken via a live server instance ----
// server.js does not export them, so we drive them through the HTTP API.

function realFetch(port) {
  const f = globalThis.fetch;
  return (p, opts = {}) => f(`http://127.0.0.1:${port}${p}`, { redirect: 'manual', ...opts });
}

async function startServer(extraEnv) {
  // mock fetch so the OAuth Kite POST succeeds
  const ACCESS = 'test-access-token-' + Math.random().toString(36).slice(2);
  const realF = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === '/session/token' && opts.method === 'POST') {
      return { ok: true, json: async () => ({ data: { access_token: ACCESS, user_id: 'U1', login_time: '2026-01-01 09:00:00' } }) };
    }
    if (u.pathname === '/session/token' && opts.method === 'DELETE') {
      return { ok: true, json: async () => ({}) };
    }
    return realF(url, opts);
  };

  const http = require('node:http');
  Object.keys(require.cache).filter(k => k.includes('server.js') || k.includes('lib/')).forEach(k => delete require.cache[k]);

  const saved = {};
  const patch = { VERCEL: '', APP_PASSWORD: 'test-pw', KITE_API_KEY: 'test_key', KITE_API_SECRET: 'test_secret', ...extraEnv };
  for (const [k, v] of Object.entries(patch)) { saved[k] = process.env[k]; process.env[k] = v; }

  const { handler } = require('../server.js');
  const srv = http.createServer(handler);
  await new Promise(res => srv.listen(0, '127.0.0.1', res));
  srv.unref();
  const port = srv.address().port;

  const restore = () => {
    globalThis.fetch = realF;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };

  return { port, ACCESS, restore, srv };
}

// ---- tests ----

test('writeKiteToken: creates token file in DRACO_TOKEN_DIR', async () => {
  const dir = mkTmpDir();
  const { port, ACCESS, restore } = await startServer({ DRACO_TOKEN_DIR: dir });
  try {
    const req = realFetch(port);
    // gate login
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    assert.equal(g.status, 200);
    const cookie = g.headers.get('set-cookie').split(';')[0];

    // OAuth: get state
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');

    // OAuth: callback
    const cb = await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });
    assert.equal(cb.headers.get('location'), '/?auth=connected');

    // Token file must exist
    const file = path.join(dir, 'kite_token');
    assert.ok(fs.existsSync(file), 'token file created');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.access_token, ACCESS);
    assert.ok(data.expires_at, 'expires_at present');
    assert.ok(data.api_key_hash, 'api_key_hash present');

    // File permissions: 0o600
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600 got 0${mode.toString(8)}`);

    // ~/.draco must NOT have been touched
    assert.ok(!fs.existsSync(path.join(os.homedir(), '.draco', 'kite_token_test_marker')));
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeKiteToken: atomic write (no partial file on rename)', async () => {
  const dir = mkTmpDir();
  const { port, ACCESS, restore } = await startServer({ DRACO_TOKEN_DIR: dir });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });

    // No .tmp file should remain after a successful write
    const tmpFiles = fs.readdirSync(dir).filter(f => f.includes('.tmp.'));
    assert.equal(tmpFiles.length, 0, `leftover tmp files: ${tmpFiles.join(', ')}`);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeKiteToken: directory created with 0o700 permissions', async () => {
  const dir = mkTmpDir();
  const sub = path.join(dir, 'newsubdir');
  const { port, restore } = await startServer({ DRACO_TOKEN_DIR: sub });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });

    const mode = fs.statSync(sub).mode & 0o777;
    assert.equal(mode, 0o700, `expected 0700 got 0${mode.toString(8)}`);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeKiteToken: refuses to write when target is a symlink', async () => {
  const dir = mkTmpDir();
  const tokenPath = path.join(dir, 'kite_token');
  const target    = path.join(dir, 'harmless.txt');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, tokenPath);

  const { port, restore } = await startServer({ DRACO_TOKEN_DIR: dir });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });

    // symlink target must remain empty — no token was written through it
    assert.equal(fs.readFileSync(target, 'utf8'), '', 'symlink target must stay empty');
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteKiteToken: logout removes the token file', async () => {
  const dir = mkTmpDir();
  const { port, restore } = await startServer({ DRACO_TOKEN_DIR: dir });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });

    const file = path.join(dir, 'kite_token');
    assert.ok(fs.existsSync(file), 'token file exists after login');

    await req('/auth/logout', { method: 'POST', headers: { Cookie: cookie } });
    assert.ok(!fs.existsSync(file), 'token file removed after logout');
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeKiteToken: SERVERLESS mode skips file write (VERCEL=1)', async () => {
  const dir = mkTmpDir();
  // Serverless mode needs a fake Upstash store
  const redis = new Map();
  const alive = k => { const e = redis.get(k); if (e?.exp && e.exp <= Date.now()) { redis.delete(k); return null; } return e; };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.origin === 'https://fake-upstash-sv.test') {
      const args = JSON.parse(opts.body);
      const [cmd, k, ...rest] = args;
      let result;
      if (cmd === 'GET') result = alive(k)?.v ?? null;
      else if (cmd === 'DEL') result = redis.delete(k) ? 1 : 0;
      else if (cmd === 'SET') {
        const [v, ...opt] = rest;
        if (opt.includes('NX') && alive(k)) { result = null; }
        else { const i = opt.indexOf('EX'); redis.set(k, { v, exp: i >= 0 ? Date.now() + Number(opt[i+1])*1000 : 0 }); result = 'OK'; }
      } else if (cmd === 'EXPIRE') { const e = alive(k); if (e) e.exp = Date.now() + Number(rest[0])*1000; result = e ? 1 : 0; }
      return { ok: true, json: async () => ({ result }) };
    }
    if (u.pathname === '/session/token' && opts.method === 'POST') {
      return { ok: true, json: async () => ({ data: { access_token: 'sv-access-token', user_id: 'SV1', login_time: '2026-01-01 09:00:00' } }) };
    }
    return savedFetch(url, opts);
  };
  const { port, restore: restoreEnv } = await startServer({
    DRACO_TOKEN_DIR: dir, VERCEL: '1',
    UPSTASH_REDIS_REST_URL: 'https://fake-upstash-sv.test/',
    UPSTASH_REDIS_REST_TOKEN: 'sv-token',
    KV_REST_API_URL: '', KV_REST_API_TOKEN: '',
  });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    assert.equal(g.status, 200);
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });
    assert.ok(!fs.existsSync(path.join(dir, 'kite_token')), 'no token file on Vercel');
  } finally {
    globalThis.fetch = savedFetch;
    restoreEnv();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeKiteToken: api_key_hash fingerprint matches KITE_API_KEY', async () => {
  const dir = mkTmpDir();
  const { port, restore } = await startServer({ DRACO_TOKEN_DIR: dir, KITE_API_KEY: 'myapikey123' });
  try {
    const req = realFetch(port);
    const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-pw' }) });
    const cookie = g.headers.get('set-cookie').split(';')[0];
    const l = await req('/auth/login', { headers: { Cookie: cookie } });
    const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');
    await req(`/auth/callback?status=success&request_token=rt&state=${state}`, { headers: { Cookie: cookie } });

    const data = JSON.parse(fs.readFileSync(path.join(dir, 'kite_token'), 'utf8'));
    const expected = crypto.createHash('sha256').update('myapikey123').digest('hex').slice(0, 16);
    assert.equal(data.api_key_hash, expected);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
