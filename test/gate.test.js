'use strict';
// Local server with the password gate on (APP_PASSWORD set), memory store, fake Kite API.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.VERCEL;
Object.assign(process.env, {
  KITE_API_KEY: 'test_key', KITE_API_SECRET: 'test_secret', APP_PASSWORD: 'correct horse battery',
  UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '', KV_REST_API_URL: '', KV_REST_API_TOKEN: '',
  DRACO_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'draco-test-')),
});

// Fake Kite: session token exchange + logout. Anything else under api.kite.trade fails with a generic
// error, so the background universe build stops without touching the session or the network.
const realFetch = globalThis.fetch;
const ACCESS = 'SECRET_ACCESS_TOKEN_123';
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.kite.trade/session/token')) {
    if (opts.method === 'DELETE') return Response.json({ status: 'success', data: true });
    return Response.json({ status: 'success', data: { access_token: ACCESS, user_id: 'AB1234', login_time: '2026-12-06 10:00:00' } });
  }
  if (u.startsWith('https://api.kite.trade/')) return Response.json({ status: 'error', error_type: 'GeneralException', message: 'offline test' }, { status: 500 });
  return realFetch(url, opts);
};

const { handler } = require('../server.js');
let base;
test.before(async () => {
  const srv = http.createServer(handler);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  srv.unref();
  base = `http://127.0.0.1:${srv.address().port}`;
});
const get = (p, opts = {}) => realFetch(base + p, { redirect: 'manual', ...opts });
const login = (password, ip = '10.0.0.1') => get('/gate/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ password }),
});
const cookieOf = r => (r.headers.get('set-cookie') || '').split(';')[0];

test('gate: API and Kite login are locked without the cookie; the page shell is not', async () => {
  const s = await get('/api/status');
  assert.equal(s.status, 401);
  assert.equal((await s.json()).error.code, 'LOCKED');
  const l = await get('/auth/login');
  assert.equal(l.status, 302);
  assert.equal(l.headers.get('location'), '/?auth=locked');
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="gateForm"/);
});

test('gate: wrong password is refused, right password sets an HttpOnly cookie that unlocks the API', async () => {
  const bad = await login('nope');
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error.code, 'WRONG_PASSWORD');
  assert.equal(bad.headers.get('set-cookie'), null);

  const ok = await login('correct horse battery');
  assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie');
  assert.match(sc, /^draco_gate=\d+\.[\w-]+;/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Lax/);
  assert.doesNotMatch(sc, /Secure/); // plain http on localhost

  const s = await get('/api/status', { headers: { Cookie: cookieOf(ok) } });
  assert.equal(s.status, 200);
  assert.deepEqual(await s.json(), { configured: true, connected: false, userId: null, loginTime: null, gate: true });
});

test('gate: a tampered or expired cookie is rejected', async () => {
  const c = cookieOf(await login('correct horse battery'));
  const [name, val] = c.split('=');
  const [exp, sig] = val.split('.');
  const tampered = `${name}=${Number(exp) + 1}.${sig}`;
  assert.equal((await get('/api/status', { headers: { Cookie: tampered } })).status, 401);
  assert.equal((await get('/api/status', { headers: { Cookie: `${name}=1.${sig}` } })).status, 401);
});

test('gate: 10 wrong passwords from one IP lock that IP out, other IPs still work', async () => {
  await Promise.all(Array.from({ length: 10 }, () => login('wrong', '10.9.9.9')));
  const r = await login('correct horse battery', '10.9.9.9');
  assert.equal(r.status, 429);
  assert.equal((await r.json()).error.code, 'LOCKED_OUT');
  assert.equal((await login('correct horse battery', '10.9.9.10')).status, 200);
});

test('Kite login: state is checked, the access token stays on the server, logout clears it', async () => {
  const cookie = cookieOf(await login('correct horse battery'));
  const h = { headers: { Cookie: cookie } };
  const l = await get('/auth/login', h);
  assert.equal(l.status, 302);
  const loc = new URL(l.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://kite.zerodha.com/connect/login');
  const state = new URLSearchParams(loc.searchParams.get('redirect_params')).get('state');
  assert.match(state, /^[0-9a-f]{32}$/);

  const forged = await get(`/auth/callback?status=success&request_token=rt&state=${'0'.repeat(32)}`, h);
  assert.equal(forged.headers.get('location'), '/?auth=bad_state');

  const cb = await get(`/auth/callback?status=success&request_token=rt&state=${state}`, h);
  assert.equal(cb.headers.get('location'), '/?auth=connected');
  const replay = await get(`/auth/callback?status=success&request_token=rt&state=${state}`, h);
  assert.equal(replay.headers.get('location'), '/?auth=bad_state'); // state is single-use

  const s = await get('/api/status', h);
  const text = await s.text();
  assert.equal(JSON.parse(text).connected, true);
  assert.equal(JSON.parse(text).userId, 'AB1234');
  assert.ok(!text.includes(ACCESS));

  assert.equal((await get('/auth/logout', { method: 'POST', ...h })).status, 200);
  assert.equal((await (await get('/api/status', h)).json()).connected, false);
});

test('unknown API paths are 404 JSON, and Lock clears the cookie', async () => {
  const cookie = cookieOf(await login('correct horse battery'));
  const r = await get('/api/nope', { headers: { Cookie: cookie } });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'NOT_FOUND');
  const out = await get('/gate/logout', { method: 'POST' });
  assert.match(out.headers.get('set-cookie'), /^draco_gate=; .*Max-Age=0/);
});
