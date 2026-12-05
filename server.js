// Nifty basket dashboard server — zero dependencies (Node >= 18).
// All Kite credentials and the access token live only in this process.
// Nothing here logs secrets, request tokens or access tokens.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

loadDotEnv(path.join(__dirname, '.env'));

const API_KEY = process.env.KITE_API_KEY || '';
const API_SECRET = process.env.KITE_API_SECRET || '';
const PORT = Number(process.env.PORT || 5180);
const HOST = process.env.HOST || '127.0.0.1';
const KITE_API = 'https://api.kite.trade';
const KITE_LOGIN = 'https://kite.zerodha.com/connect/login';

// NSE trading symbols for the 3 basket constituents.
const SYMBOLS = ['HDFCBANK', 'ICICIBANK', 'RELIANCE'];
// Benchmark: the actual NIFTY 50 index (NSE "INDICES" segment), not an ETF or a synthetic proxy.
const BENCHMARK = 'NIFTY 50';

// Kite historical API: max days per request for each interval (documented limits).
const INTERVALS = {
  minute: 60, '5minute': 100, '15minute': 200, '60minute': 400, day: 2000,
};

// ---- session (in memory only; Kite tokens expire ~06:00 IST next day) ----
let session = null; // { accessToken, userId, loginTime }
let oauthState = null;

// ---- rate limiting: historical 3 req/s, quote 1 req/s (Kite docs) ----
function limiter(perSec) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const wait = Math.max(0, next - now);
    next = Math.max(now, next) + Math.ceil(1000 / perSec) + 20;
    if (wait) await new Promise(r => setTimeout(r, wait));
  };
}
const histLimit = limiter(3);
const quoteLimit = limiter(1);

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function kite(pathname, { method = 'GET', body, gate } = {}) {
  if (!session) throw new ApiError(401, 'DISCONNECTED', 'Zerodha account not connected.');
  if (gate) await gate();
  const res = await fetch(KITE_API + pathname, {
    method,
    headers: {
      'X-Kite-Version': '3',
      Authorization: `token ${API_KEY}:${session.accessToken}`,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body,
  });
  return handleKiteResponse(res);
}

async function handleKiteResponse(res) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV or HTML */ }
  if (res.ok && (!json || json.status !== 'error')) return json ?? text;
  const errType = json?.error_type || '';
  const msg = json?.message || `Kite API error (HTTP ${res.status})`;
  if (res.status === 429) throw new ApiError(429, 'RATE_LIMITED', 'Kite rate limit hit. Wait a few seconds and retry.');
  if (errType === 'PermissionException') throw new ApiError(403, 'PERMISSION', `${msg} (historical data needs the Kite Connect historical-data add-on)`);
  if (errType === 'TokenException' || res.status === 403) {
    session = null;
    throw new ApiError(401, 'SESSION_EXPIRED', 'Kite session expired or invalid. Log in again.');
  }
  if (errType === 'InputException') throw new ApiError(400, 'BAD_INPUT', msg);
  throw new ApiError(502, 'API_ERROR', msg);
}

// ---- instrument tokens (from the documented /instruments/NSE CSV dump) ----
let tokenCache = null; // { day, map }
async function instrumentTokens() {
  const today = istDate(new Date());
  if (tokenCache && tokenCache.day === today) return tokenCache.map;
  const csv = await kite('/instruments/NSE', { gate: quoteLimit });
  const lines = String(csv).split('\n');
  const header = lines[0].split(',');
  const iTok = header.indexOf('instrument_token');
  const iSym = header.indexOf('tradingsymbol');
  const iSeg = header.indexOf('segment');
  const map = {};
  for (const line of lines.slice(1)) {
    const c = line.split(',');
    if (c[iSeg] === 'NSE' && SYMBOLS.includes(c[iSym])) map[c[iSym]] = Number(c[iTok]);
    else if (c[iSeg] === 'INDICES' && c[iSym] === BENCHMARK) map[BENCHMARK] = Number(c[iTok]);
  }
  const missing = SYMBOLS.filter(s => !map[s]);
  if (missing.length) throw new ApiError(502, 'UNAVAILABLE', `Instrument not found: ${missing.join(', ')}`);
  tokenCache = { day: today, map };
  return map;
}

// ---- historical candles, chunked to respect per-interval range limits ----
async function history(symbol, token, interval, from, to) {
  const maxDays = INTERVALS[interval];
  const out = [];
  let start = new Date(from + 'T00:00:00+05:30');
  const end = new Date(to + 'T23:59:59+05:30');
  while (start <= end) {
    const chunkEnd = new Date(Math.min(end.getTime(), start.getTime() + (maxDays - 1) * 86400000 + 86399000));
    const q = new URLSearchParams({ from: kiteTs(start), to: kiteTs(chunkEnd), oi: '0' });
    const json = await kite(`/instruments/historical/${token}/${interval}?${q}`, { gate: histLimit });
    for (const [ts, o, h, l, c, v] of json.data.candles) {
      // Validate: drop malformed candles instead of guessing values.
      if (![o, h, l, c].every(Number.isFinite) || c <= 0 || h < l) continue;
      out.push({ t: Math.floor(new Date(ts).getTime() / 1000), o, h, l, c, v: Number.isFinite(v) ? v : null });
    }
    start = new Date(chunkEnd.getTime() + 1000);
  }
  // de-duplicate on timestamp, keep sorted
  const seen = new Map();
  for (const k of out) seen.set(k.t, k);
  return [...seen.values()].sort((a, b) => a.t - b.t);
}

// ---- HTTP ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/auth/login') return login(res);
    if (url.pathname === '/auth/callback') return await callback(url, res);
    if (url.pathname === '/auth/logout' && req.method === 'POST') return await logout(res);
    if (url.pathname === '/api/status') return sendJson(res, 200, status());
    if (url.pathname === '/api/history') return await apiHistory(url, res);
    if (url.pathname === '/api/quote') return await apiQuote(res);
    return serveStatic(url.pathname, res);
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(502, 'API_ERROR', 'Upstream request failed.');
    if (!(e instanceof ApiError)) console.error('[error]', e.message); // message only, never headers
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
  }
});

function status() {
  return {
    configured: Boolean(API_KEY && API_SECRET),
    connected: Boolean(session),
    userId: session?.userId ?? null,
    loginTime: session?.loginTime ?? null,
  };
}

function login(res) {
  if (!API_KEY || !API_SECRET) return sendJson(res, 500, { error: { code: 'NOT_CONFIGURED', message: 'Set KITE_API_KEY and KITE_API_SECRET in .env' } });
  oauthState = crypto.randomBytes(16).toString('hex');
  console.log('[auth] redirecting to Kite login');
  // Kite echoes redirect_params back to the redirect URL; used as CSRF state.
  const q = new URLSearchParams({ v: '3', api_key: API_KEY, redirect_params: `state=${oauthState}` });
  res.writeHead(302, { Location: `${KITE_LOGIN}?${q}` }).end();
}

async function callback(url, res) {
  const requestToken = url.searchParams.get('request_token');
  const state = url.searchParams.get('state');
  console.log(`[auth] callback status=${url.searchParams.get('status')} hasToken=${Boolean(requestToken)} stateOk=${Boolean(oauthState) && state === oauthState}`);
  if (url.searchParams.get('status') !== 'success' || !requestToken) return redirectHome(res, 'login_failed');
  if (!oauthState || state !== oauthState) return redirectHome(res, 'bad_state');
  oauthState = null;
  const checksum = crypto.createHash('sha256').update(API_KEY + requestToken + API_SECRET).digest('hex');
  const r = await fetch(`${KITE_API}/session/token`, {
    method: 'POST',
    headers: { 'X-Kite-Version': '3', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ api_key: API_KEY, request_token: requestToken, checksum }),
  });
  const json = await r.json().catch(() => null);
  if (!r.ok || !json?.data?.access_token) {
    console.log(`[auth] session/token failed: HTTP ${r.status} ${json?.error_type || ''} ${json?.message || ''}`);
    return redirectHome(res, 'session_failed');
  }
  console.log('[auth] connected');
  session = { accessToken: json.data.access_token, userId: json.data.user_id, loginTime: json.data.login_time };
  redirectHome(res, 'connected');
}

async function logout(res) {
  if (session) {
    const q = new URLSearchParams({ api_key: API_KEY, access_token: session.accessToken });
    await fetch(`${KITE_API}/session/token?${q}`, { method: 'DELETE', headers: { 'X-Kite-Version': '3' } }).catch(() => {});
  }
  session = null;
  sendJson(res, 200, { ok: true });
}

async function apiHistory(url, res) {
  const interval = url.searchParams.get('interval') || 'day';
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!INTERVALS[interval]) throw new ApiError(400, 'BAD_INPUT', 'Unsupported interval');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) {
    throw new ApiError(400, 'BAD_INPUT', 'from/to must be YYYY-MM-DD and from <= to');
  }
  const tokens = await instrumentTokens();
  const series = {};
  const errors = {};
  for (const s of SYMBOLS) {
    try { series[s] = await history(s, tokens[s], interval, from, to); }
    catch (e) {
      if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED' || e.code === 'PERMISSION') throw e;
      errors[s] = e.message;
    }
  }
  // Benchmark failure is reported but doesn't block the stock data.
  let benchmark = null;
  if (!tokens[BENCHMARK]) benchmark = { symbol: BENCHMARK, candles: [], error: 'NIFTY 50 index not found in the Kite instrument list' };
  else {
    try { benchmark = { symbol: BENCHMARK, candles: await history(BENCHMARK, tokens[BENCHMARK], interval, from, to) }; }
    catch (e) {
      if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED') throw e;
      benchmark = { symbol: BENCHMARK, candles: [], error: e.message };
    }
  }
  sendJson(res, 200, { interval, from, to, series, benchmark, errors, source: 'Zerodha Kite Connect /instruments/historical', fetchedAt: new Date().toISOString() });
}

async function apiQuote(res) {
  const q = [...SYMBOLS, BENCHMARK].map(s => 'i=' + encodeURIComponent('NSE:' + s)).join('&');
  const json = await kite(`/quote/ohlc?${q}`, { gate: quoteLimit });
  const quotes = {};
  for (const s of [...SYMBOLS, BENCHMARK]) {
    const d = json.data['NSE:' + s];
    if (d && Number.isFinite(d.last_price)) quotes[s] = { ltp: d.last_price, prevClose: d.ohlc?.close ?? null };
  }
  sendJson(res, 200, { quotes, fetchedAt: new Date().toISOString() });
}

function serveStatic(p, res) {
  const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
  const file = path.normalize(path.join(__dirname, 'public', rel));
  if (!file.startsWith(path.join(__dirname, 'public'))) return res.writeHead(403).end();
  fs.readFile(file, (err, buf) => {
    if (err) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(buf);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj));
}
function redirectHome(res, flag) { res.writeHead(302, { Location: `/?auth=${flag}` }).end(); }
function istDate(d) { return new Date(d.getTime() + 19800000).toISOString().slice(0, 10); }
function kiteTs(d) { return new Date(d.getTime() + 19800000).toISOString().slice(0, 19).replace('T', ' '); }

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Nifty basket dashboard on http://${HOST}:${PORT}`);
    if (!API_KEY || !API_SECRET) console.log('KITE_API_KEY / KITE_API_SECRET not set — see .env.example');
  });
}
module.exports = { server };
