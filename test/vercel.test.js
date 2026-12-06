'use strict';
// Serverless mode (VERCEL=1): state lives in a fake Upstash Redis, and every request can land on a fresh
// instance. Simulated by re-requiring server.js (empty memory) between requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

Object.assign(process.env, {
  VERCEL: '1', KITE_API_KEY: 'test_key', KITE_API_SECRET: 'test_secret', APP_PASSWORD: 'pw-123456',
  UPSTASH_REDIS_REST_URL: 'https://fake-upstash.test/', UPSTASH_REDIS_REST_TOKEN: 'store-token',
  KV_REST_API_URL: '', KV_REST_API_TOKEN: '', DRACO_SLICE_MS: '1',
});

// ---- fake Upstash (GET / SET [NX] [EX] / DEL / INCR / EXPIRE) ----
const redis = new Map(); // key -> { v, exp }
const alive = k => { const e = redis.get(k); if (e && e.exp && e.exp <= Date.now()) { redis.delete(k); return null; } return e; };
function upstash(args) {
  const [cmd, k, ...rest] = args;
  if (cmd === 'GET') return alive(k)?.v ?? null;
  if (cmd === 'DEL') return redis.delete(k) ? 1 : 0;
  if (cmd === 'INCR') { const n = Number(alive(k)?.v || 0) + 1; redis.set(k, { v: String(n), exp: alive(k)?.exp || 0 }); return n; }
  if (cmd === 'EXPIRE') { const e = alive(k); if (e) e.exp = Date.now() + Number(rest[0]) * 1000; return e ? 1 : 0; }
  if (cmd === 'SET') {
    const [v, ...opt] = rest;
    if (opt.includes('NX') && alive(k)) return null;
    const i = opt.indexOf('EX');
    redis.set(k, { v, exp: i >= 0 ? Date.now() + Number(opt[i + 1]) * 1000 : 0 });
    return 'OK';
  }
  throw new Error('unsupported ' + cmd);
}

// ---- fake Kite: 5 stock futures + an index future; daily candles whose traded value grows with the token ----
const ACCESS = 'SECRET_ACCESS_TOKEN_456';
const STOCKS = { AAA: 11, BBB: 12, CCC: 13, DDD: 14, EEE: 15 };
const NFO = ['instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
  ...Object.keys(STOCKS).map((s, i) => `${900 + i},1,${s}26DECFUT,${s},0,2026-12-31,0,0.05,100,FUT,NFO-FUT,NFO`),
  '999,1,NIFTY26DECFUT,NIFTY,0,2026-12-31,0,0.05,75,FUT,NFO-FUT,NFO',
  '998,1,AAA26DEC100CE,AAA,0,2026-12-31,100,0.05,100,CE,NFO-OPT,NFO'].join('\n');
const NSE = ['instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
  ...Object.entries(STOCKS).map(([s, t]) => `${t},1,${s},"${s} LTD",0,,0,0.05,1,EQ,NSE,NSE`),
  '256265,1,NIFTY 50,NIFTY 50,0,,0,0,0,EQ,INDICES,NSE'].join('\n');
const kiteAuth = [];
function kite(u, opts) {
  if (u.pathname === '/session/token') {
    return opts.method === 'DELETE' ? { status: 'success', data: true } : { status: 'success', data: { access_token: ACCESS, user_id: 'ZX9999', login_time: '2026-12-06 09:00:00' } };
  }
  kiteAuth.push(opts.headers.Authorization);
  if (u.pathname === '/instruments/NFO') return NFO;
  if (u.pathname === '/instruments/NSE') return NSE;
  const m = u.pathname.match(/^\/instruments\/historical\/(\d+)\/day$/);
  if (m) {
    const tok = Number(m[1]), start = Date.parse(u.searchParams.get('from').slice(0, 10) + 'T00:00:00+05:30');
    const candles = Array.from({ length: 30 }, (_, i) => [new Date(start + i * 86400000).toISOString(), 100, 101, 99, 100, tok * 1000]);
    return { status: 'success', data: { candles } };
  }
  throw new Error('unexpected Kite call ' + u.pathname);
}

const realFetch = globalThis.fetch;
const storeCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.origin === 'https://fake-upstash.test') {
    storeCalls.push({ auth: opts.headers.Authorization, args: JSON.parse(opts.body) });
    return Response.json({ result: upstash(JSON.parse(opts.body)) });
  }
  if (u.origin === 'https://api.kite.trade') {
    const out = kite(u, opts);
    return typeof out === 'string' ? new Response(out) : Response.json(out);
  }
  return realFetch(url, opts);
};

// Each call = a cold serverless instance (fresh module state, same Redis).
async function instance() {
  for (const k of Object.keys(require.cache)) if (/[\\/](server|store)\.js$/.test(k)) delete require.cache[k];
  const srv = http.createServer(require('../server.js').handler);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  srv.unref();
  const base = `http://127.0.0.1:${srv.address().port}`;
  return (p, opts = {}) => realFetch(base + p, { redirect: 'manual', ...opts, headers: { Cookie: cookie, ...(opts.headers || {}) } });
}
let cookie = '';

test('serverless: gate cookie is Secure; Kite login state and session survive across cold instances', async () => {
  let req = await instance();
  const g = await req('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw-123456' }) });
  assert.equal(g.status, 200);
  assert.match(g.headers.get('set-cookie'), /; Secure/);
  cookie = g.headers.get('set-cookie').split(';')[0];

  const l = await req('/auth/login');
  const state = new URLSearchParams(new URL(l.headers.get('location')).searchParams.get('redirect_params')).get('state');

  req = await instance();
  const cb = await req(`/auth/callback?status=success&request_token=rt&state=${state}`);
  assert.equal(cb.headers.get('location'), '/?auth=connected');
  assert.ok(storeCalls.every(c => c.auth === 'Bearer store-token'));
  assert.ok(alive('draco:session').exp > Date.now(), 'session has a TTL (Kite token expiry)');
  assert.equal(JSON.parse(alive('draco:session').v).accessToken, ACCESS);

  req = await instance();
  const text = await (await req('/api/status')).text();
  assert.equal(JSON.parse(text).connected, true);
  assert.ok(!text.includes(ACCESS));
});

test('serverless: F&O universe builds in slices, one per /api/universe poll, then history uses it', async () => {
  let req = await instance();
  const h = await req('/api/history?interval=day&from=2026-11-01&to=2026-12-05');
  assert.equal(h.status, 503);
  assert.equal((await h.json()).error.code, 'UNIVERSE_BUILDING');

  const seen = [];
  for (let i = 0; i < 6; i++) {
    req = await instance();
    const u = await (await req('/api/universe')).json();
    seen.push(u.status === 'ready' ? 'ready' : `${u.progress.done}/${u.progress.total}`);
    if (u.status === 'ready') break;
  }
  assert.deepEqual(seen, ['3/5', 'ready']); // 3 stocks per batch, index future and options excluded
  assert.ok(!redis.has('draco:universe:lock') && !redis.has('draco:universe:wip'));
  assert.ok(kiteAuth.every(a => a === `token test_key:${ACCESS}`));

  req = await instance();
  const d = await (await req('/api/history?interval=day&from=2026-11-01&to=2026-12-05')).json();
  assert.deepEqual(d.symbols, ['EEE', 'DDD', 'CCC']); // top 50% (ceil 5 × 0.5) by traded value
  assert.equal(d.universeStale, false);
  assert.equal(d.benchmark.candles.length, 30);
});

test('serverless: logout deletes the session from the store', async () => {
  const req = await instance();
  assert.equal((await req('/auth/logout', { method: 'POST' })).status, 200);
  assert.equal(redis.has('draco:session'), false);
  assert.equal((await (await (await instance())('/api/status')).json()).connected, false);
});

test('configError: Vercel needs a shared store and APP_PASSWORD; local needs neither', () => {
  const { configError } = require('../server.js');
  assert.equal(configError(false, 'memory', ''), null);
  assert.equal(configError(true, 'upstash', 'x'), null);
  assert.match(configError(true, 'memory', 'x'), /Upstash/);
  assert.match(configError(true, 'upstash', ''), /APP_PASSWORD/);
  assert.match(configError(true, 'memory', ''), /Upstash.*APP_PASSWORD/);
});

test('secondsToKiteExpiry counts down to the next 06:00 IST', () => {
  const { secondsToKiteExpiry } = require('../server.js');
  assert.equal(secondsToKiteExpiry(Date.parse('2026-12-06T05:00:00+05:30')), 3600);
  assert.equal(secondsToKiteExpiry(Date.parse('2026-12-06T07:00:00+05:30')), 23 * 3600);
  assert.equal(secondsToKiteExpiry(Date.parse('2026-12-06T05:59:30+05:30')), 60); // floor of 60 s
});

test('memory store: TTL, setNx and incr', async () => {
  const { memoryStore } = require('../lib/store.js');
  const s = memoryStore();
  assert.equal(await s.setNx('k', 'a', 60), true);
  assert.equal(await s.setNx('k', 'b', 60), false);
  assert.equal(await s.get('k'), 'a');
  assert.equal(await s.incr('n', 60), 1);
  assert.equal(await s.incr('n', 60), 2);
  await s.set('t', { x: 1 }, 0.001);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(await s.get('t'), null);
});
