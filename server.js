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

// Basket universe: the most liquid 50% of NSE stocks that have stock futures (F&O), ranked by average
// daily traded value (close × volume) over the last 63 sessions. Built from Kite's own instrument dumps
// (/instruments/NFO and /instruments/NSE) and historical candles — no scraping. Rebuilt once per day.
const UNIVERSE_FRACTION = 0.5;
const LIQ_SESSIONS = 63;
const INDEX_UNDERLYINGS = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'SENSEX', 'BANKEX', 'SENSEX50']);
const CACHE_DIR = path.join(__dirname, 'cache');
const UNIVERSE_FILE = path.join(CACHE_DIR, 'universe.json'); // market data only — no secrets
let SYMBOLS = [];
// Separate commodity basket: MCX futures (front contract). Day candles use Kite's continuous futures
// series (continuous=1, documented for day candles only); intraday uses the front contract itself.
// User-defined "futuristic" theme basket (NSE cash stocks: IT, power/renewables, electronics, automation).
const FUTURISTIC = ['PERSISTENT', 'COFORGE', 'TATAELXSI', 'INFY', 'HCLTECH', 'TATAPOWER', 'WAAREEENER', 'SUZLON', 'ADANIGREEN',
  'PREMIERENE', 'CGPOWER', 'KAYNES', 'MOSCHIP', 'DIXON', 'CYIENT', 'NETWEB', 'E2E', 'ANANTRAJ', 'TECHNOE', 'TATACOMM', 'ABB',
  'SIEMENS', 'HONAUT', 'SCHNEIDER', 'BBL'];
// NATURALGAS is loaded for charting (crude / natural gas analysis); its default basket weight is 0 in the UI.
const COMMODITIES = ['GOLD', 'SILVER', 'COPPER', 'ZINC', 'ALUMINIUM', 'CRUDEOIL', 'NATURALGAS'];
let universe = loadUniverseCache(); // { day, status, list:[{sym, adv}], total, progress, error }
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
// Quote-aware CSV line split (instrument names can contain commas inside quotes).
function splitCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === ',' && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur.replace(/\r$/, ''));
  return out;
}
function parseCsv(csv) {
  const lines = String(csv).split('\n').filter(Boolean);
  const header = splitCsvLine(lines[0]);
  return { col: name => header.indexOf(name), rows: lines.slice(1).map(splitCsvLine) };
}
let tokenCache = null; // { day, map: all NSE equities + benchmark }
async function instrumentTokens() {
  const today = istDate(new Date());
  if (tokenCache && tokenCache.day === today) return tokenCache.map;
  const { col, rows } = parseCsv(await kite('/instruments/NSE', { gate: quoteLimit }));
  const iTok = col('instrument_token'), iSym = col('tradingsymbol'), iSeg = col('segment'), iType = col('instrument_type');
  const map = {};
  for (const c of rows) {
    if (c[iSeg] === 'NSE' && c[iType] === 'EQ') map[c[iSym]] = Number(c[iTok]);
    else if (c[iSeg] === 'INDICES' && c[iSym] === BENCHMARK) map[BENCHMARK] = Number(c[iTok]);
  }
  tokenCache = { day: today, map };
  return map;
}

let mcxCache = null; // { day, map: name -> { token, tradingsymbol, expiry } }
async function mcxContracts() {
  const today = istDate(new Date());
  if (mcxCache && mcxCache.day === today) return mcxCache.map;
  const { col, rows } = parseCsv(await kite('/instruments/MCX', { gate: quoteLimit }));
  const iTok = col('instrument_token'), iSym = col('tradingsymbol'), iName = col('name'), iExp = col('expiry'), iType = col('instrument_type'), iSeg = col('segment');
  const map = {};
  for (const c of rows) {
    if (c[iSeg] !== 'MCX-FUT' || c[iType] !== 'FUT' || !COMMODITIES.includes(c[iName]) || !(c[iExp] >= today)) continue;
    const cur = map[c[iName]];
    if (!cur || c[iExp] < cur.expiry) map[c[iName]] = { token: Number(c[iTok]), tradingsymbol: c[iSym], expiry: c[iExp] };
  }
  mcxCache = { day: today, map };
  return map;
}

// ---- F&O universe ----
function loadUniverseCache() {
  try {
    const u = JSON.parse(fs.readFileSync(UNIVERSE_FILE, 'utf8'));
    if (Array.isArray(u.list) && u.list.length) { SYMBOLS = u.list.map(x => x.sym); return { ...u, status: 'ready' }; }
  } catch { /* no cache yet */ }
  return { status: 'idle' };
}
let building = null;
function ensureUniverse() {
  const today = istDate(new Date());
  if (universe.status === 'ready' && universe.day === today) return;
  if (!building && session) building = buildUniverse().finally(() => { building = null; });
}
async function buildUniverse() {
  const prev = universe;
  universe = { ...prev, status: prev.status === 'ready' ? 'ready' : 'building', refreshing: true, progress: { done: 0, total: 0 } };
  try {
    const { col, rows } = parseCsv(await kite('/instruments/NFO', { gate: quoteLimit }));
    const iName = col('name'), iType = col('instrument_type'), iSeg = col('segment');
    const names = new Set();
    for (const c of rows) if (c[iSeg] === 'NFO-FUT' && c[iType] === 'FUT') names.add(c[iName]);
    for (const x of INDEX_UNDERLYINGS) names.delete(x);
    const tokens = await instrumentTokens();
    const fo = [...names].filter(n => tokens[n]).sort();
    universe.progress = { done: 0, total: fo.length };
    const to = istDate(new Date()), from = istDate(new Date(Date.now() - 120 * 86400000));
    const ranked = [];
    await pool(fo, 3, async sym => {
      try {
        const k = (await history(sym, tokens[sym], 'day', from, to)).slice(-LIQ_SESSIONS);
        const vals = k.filter(x => x.v != null).map(x => x.c * x.v);
        if (vals.length >= 20) ranked.push({ sym, adv: vals.reduce((a, b) => a + b, 0) / vals.length });
      } catch (e) { if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED') throw e; }
      universe.progress.done++;
    });
    ranked.sort((a, b) => b.adv - a.adv);
    const list = ranked.slice(0, Math.ceil(ranked.length * UNIVERSE_FRACTION)).map(x => ({ sym: x.sym, adv: Math.round(x.adv) }));
    universe = { day: to, status: 'ready', list, total: fo.length, ranked: ranked.length, builtAt: new Date().toISOString() };
    SYMBOLS = list.map(x => x.sym);
    histCache.clear();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(UNIVERSE_FILE, JSON.stringify(universe));
    console.log(`[universe] ${list.length} of ${ranked.length} F&O stocks selected (top ${UNIVERSE_FRACTION * 100}% by ${LIQ_SESSIONS}-session traded value)`);
  } catch (e) {
    console.error('[universe] build failed:', e.message);
    universe = prev.status === 'ready' ? prev : { status: 'error', error: e.message };
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// In-memory candle cache (10 min) so re-renders and range changes don't refetch ~100 stocks.
const histCache = new Map();
async function cachedHistory(sym, token, interval, from, to, continuous = false) {
  const key = `${token}|${interval}|${from}|${to}|${continuous ? 1 : 0}`, hit = histCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.data;
  const data = await history(sym, token, interval, from, to, continuous);
  histCache.set(key, { at: Date.now(), data });
  if (histCache.size > 2000) histCache.delete(histCache.keys().next().value);
  return data;
}

// ---- historical candles, chunked to respect per-interval range limits ----
async function history(symbol, token, interval, from, to, continuous = false) {
  const maxDays = INTERVALS[interval];
  const out = [];
  let start = new Date(from + 'T00:00:00+05:30');
  const end = new Date(to + 'T23:59:59+05:30');
  while (start <= end) {
    const chunkEnd = new Date(Math.min(end.getTime(), start.getTime() + (maxDays - 1) * 86400000 + 86399000));
    const q = new URLSearchParams({ from: kiteTs(start), to: kiteTs(chunkEnd), oi: '0', ...(continuous ? { continuous: '1' } : {}) });
    const json = await kite(`/instruments/historical/${token}/${interval}?${q}`, { gate: histLimit });
    for (const [ts, o, h, l, c, v] of json.data.candles) {
      // Validate: drop malformed candles instead of guessing values.
      if (![o, h, l, c].every(Number.isFinite) || c <= 0 || h < l) continue;
      let t = Math.floor(new Date(ts).getTime() / 1000);
      // Day candles: stamp at 00:00 IST (some older MCX day candles carry an intraday time), so every
      // instrument's day lines up on the same timestamp.
      if (interval === 'day') t = Math.floor((t + 19800) / 86400) * 86400 - 19800;
      out.push({ t, o, h, l, c, v: Number.isFinite(v) ? v : null });
    }
    start = new Date(chunkEnd.getTime() + 1000);
  }
  // de-duplicate on timestamp, keep sorted
  const seen = new Map();
  for (const k of out) seen.set(k.t, k);
  const sorted = [...seen.values()].sort((a, b) => a.t - b.t);
  return continuous ? dropRollSpikes(sorted) : sorted;
}

// Continuous futures: drop a single candle whose close collapses to < 20% of BOTH neighbours' closes
// (e.g. MCX crude on 20 Apr 2020, when the expiring contract settled negative and Kite shows ₹1).
// Such a candle can't be chain-linked; dropping it leaves that period out (the basket re-weights).
function dropRollSpikes(k) {
  const out = [];
  for (let i = 0; i < k.length; i++) {
    const p = k[i - 1], n = k[i + 1];
    if (p && n && k[i].c < 0.2 * p.c && k[i].c < 0.2 * n.c) { out.dropped = (out.dropped || 0) + 1; continue; }
    out.push(k[i]);
  }
  return out;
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
    if (url.pathname === '/api/universe') { ensureUniverse(); return sendJson(res, 200, { ...universe, connected: !!session }); }
    if (url.pathname === '/api/history') return await apiHistory(url, res);
    if (url.pathname === '/api/quote') return await apiQuote(url, res);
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
  ensureUniverse();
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
  const basket = url.searchParams.get('basket');
  const commod = basket === 'commod', future = basket === 'future';
  let symbols, tokOf, contracts = null;
  const continuous = commod && interval === 'day';
  if (commod) {
    const m = await mcxContracts();
    symbols = COMMODITIES.slice();
    tokOf = s => m[s] && m[s].token;
    contracts = Object.fromEntries(symbols.filter(s => m[s]).map(s => [s, { tradingsymbol: m[s].tradingsymbol, expiry: m[s].expiry, continuous }]));
  } else if (future) {
    const tk = await instrumentTokens();
    symbols = FUTURISTIC.slice();
    tokOf = s => tk[s];
  } else {
    ensureUniverse();
    if (!SYMBOLS.length) throw new ApiError(503, 'UNIVERSE_BUILDING', 'Building the F&O universe (ranking stocks by liquidity)…');
    const tk = await instrumentTokens();
    symbols = SYMBOLS.slice();
    tokOf = s => tk[s];
  }
  const tokens = await instrumentTokens();
  const series = {};
  const errors = {};
  const warnings = {};
  await pool(symbols, 3, async s => {
    const tok = tokOf(s);
    if (!tok) { errors[s] = commod ? 'No active MCX futures contract found' : 'Instrument not found'; return; }
    try {
      series[s] = await cachedHistory(s, tok, interval, from, to, continuous);
      if (series[s].dropped) warnings[s] = `${series[s].dropped} anomalous candle(s) dropped (price collapsed near zero at a contract expiry)`;
    }
    catch (e) {
      if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED' || e.code === 'PERMISSION') throw e;
      errors[s] = e.message;
    }
  });
  // Benchmark failure is reported but doesn't block the stock data.
  let benchmark = null;
  if (!tokens[BENCHMARK]) benchmark = { symbol: BENCHMARK, candles: [], error: 'NIFTY 50 index not found in the Kite instrument list' };
  else {
    try { benchmark = { symbol: BENCHMARK, candles: await cachedHistory(BENCHMARK, tokens[BENCHMARK], interval, from, to) }; }
    catch (e) {
      if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED') throw e;
      benchmark = { symbol: BENCHMARK, candles: [], error: e.message };
    }
  }
  sendJson(res, 200, { interval, from, to, basket: commod ? 'commod' : future ? 'future' : 'fo', symbols, contracts, warnings, series, benchmark, errors, source: 'Zerodha Kite Connect /instruments/historical', fetchedAt: new Date().toISOString() });
}

async function apiQuote(url, res) {
  // key = instrument the dashboard calls it; value = Kite exchange:tradingsymbol
  const inst = {};
  if (url.searchParams.get('basket') === 'commod') {
    const m = await mcxContracts();
    for (const s of COMMODITIES) if (m[s]) inst[s] = 'MCX:' + m[s].tradingsymbol;
  } else for (const s of (url.searchParams.get('basket') === 'future' ? FUTURISTIC : SYMBOLS)) inst[s] = 'NSE:' + s;
  inst[BENCHMARK] = 'NSE:' + BENCHMARK;
  const q = Object.values(inst).map(i => 'i=' + encodeURIComponent(i)).join('&');
  const json = await kite(`/quote/ohlc?${q}`, { gate: quoteLimit });
  const quotes = {};
  for (const [s, i] of Object.entries(inst)) {
    const d = json.data[i];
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
