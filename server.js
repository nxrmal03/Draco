// DRACO dashboard server — zero dependencies (Node >= 18).
// Runs as a local HTTP server (`node server.js`) or as one Vercel function (api/index.js → handler).
// Kite credentials and the access token stay on the server: in this process locally, in the
// server-side store (Upstash Redis) on Vercel. Nothing here logs secrets, request tokens or access tokens.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('./lib/store');
const { createScreenerProxy } = require('./lib/screener-proxy');

const SERVERLESS = Boolean(process.env.VERCEL);
if (!SERVERLESS) loadDotEnv(path.join(__dirname, '.env'));

const API_KEY = process.env.KITE_API_KEY || '';
const API_SECRET = process.env.KITE_API_SECRET || '';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const PORT = Number(process.env.PORT || 5180);
const HOST = process.env.HOST || '127.0.0.1';
const SCREENER_UPSTREAM = process.env.SCREENER_UPSTREAM || '';
const DRACO_INTERNAL_SECRET = process.env.DRACO_INTERNAL_SECRET || '';
const KITE_API = 'https://api.kite.trade';
const KITE_LOGIN = 'https://kite.zerodha.com/connect/login';

const store = createStore();

// Screener proxy — initialised after gateOk is defined (see bottom of section).
let proxyScreener;

const K = {
  session: 'draco:session', universe: 'draco:universe', wip: 'draco:universe:wip', lock: 'draco:universe:lock',
  oauth: s => 'draco:oauth:' + s, fail: ip => 'draco:gate:fail:' + crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16),
};
// A public deployment must have a shared store (serverless memory doesn't persist) and a password gate.
function configError(serverless, storeKind, password) {
  if (!serverless) return null;
  const miss = [];
  if (storeKind === 'memory') miss.push('connect an Upstash Redis store (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)');
  if (!password) miss.push('set APP_PASSWORD');
  return miss.length ? `Deployment not configured: ${miss.join(' and ')} in the Vercel project's environment variables, then redeploy.` : null;
}
const CONFIG_ERROR = configError(SERVERLESS, store.kind, APP_PASSWORD);

// Basket universe: the most liquid 50% of NSE stocks that have stock futures (F&O), ranked by average
// daily traded value (close × volume) over the last 63 sessions. Built from Kite's own instrument dumps
// (/instruments/NFO and /instruments/NSE) and historical candles — no scraping. Rebuilt once per day.
const UNIVERSE_FRACTION = 0.5;
const LIQ_SESSIONS = 63;
const INDEX_UNDERLYINGS = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'SENSEX', 'BANKEX', 'SENSEX50']);
const CACHE_DIR = process.env.DRACO_CACHE_DIR || path.join(__dirname, 'cache');
const UNIVERSE_FILE = path.join(CACHE_DIR, 'universe.json'); // local only; market data, no secrets
const SLICE_MS = Number(process.env.DRACO_SLICE_MS) || 25000; // one universe-build slice: fits a 60 s serverless limit
let SYMBOLS = [];
// Separate commodity basket: MCX futures (front contract). Day candles use Kite's continuous futures
// series (continuous=1, documented for day candles only); intraday uses the front contract itself.
// User-defined "futuristic" theme basket (NSE cash stocks: IT, power/renewables, electronics, automation).
const FUTURISTIC = ['PERSISTENT', 'COFORGE', 'TATAELXSI', 'INFY', 'HCLTECH', 'TATAPOWER', 'WAAREEENER', 'SUZLON', 'ADANIGREEN',
  'PREMIERENE', 'CGPOWER', 'KAYNES', 'MOSCHIP', 'DIXON', 'CYIENT', 'NETWEB', 'E2E', 'ANANTRAJ', 'TECHNOE', 'TATACOMM', 'ABB',
  'SIEMENS', 'HONAUT', 'SCHNEIDER', 'BBL'];
// NATURALGAS is loaded for charting (crude / natural gas analysis); its default basket weight is 0 in the UI.
const COMMODITIES = ['GOLD', 'SILVER', 'COPPER', 'ZINC', 'ALUMINIUM', 'CRUDEOIL', 'NATURALGAS'];
let universe = { status: 'idle' }, universeAt = 0; // { day, status, list:[{sym, adv}], total, progress, error }
if (!SERVERLESS && store.kind === 'memory') seedUniverseFromFile();
// Benchmark: the actual NIFTY 50 index (NSE "INDICES" segment), not an ETF or a synthetic proxy.
const BENCHMARK = 'NIFTY 50';

// Kite historical API: max days per request for each interval (documented limits).
const INTERVALS = {
  minute: 60, '5minute': 100, '15minute': 200, '60minute': 400, day: 2000,
};

// ---- session (in the server-side store; Kite tokens expire ~06:00 IST next day) ----
// Single-user app: one Kite session. A found session is reused for 15 s per instance; "no session" is
// never cached, so a login on another instance shows up at once.
let session = null, sessionAt = 0; // { accessToken, userId, loginTime }
async function loadSession(force) {
  if (force || !session || Date.now() - sessionAt > 15000) { session = await store.get(K.session); sessionAt = Date.now(); }
  return session;
}
async function saveSession(s) {
  session = s; sessionAt = Date.now();
  if (s) await store.set(K.session, s, secondsToKiteExpiry());
  else await store.del(K.session);
}
// Seconds until the next 06:00 IST, when Kite flushes access tokens.
function secondsToKiteExpiry(now = Date.now()) {
  const ist = now + 19800000, d = new Date(ist);
  let next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6);
  if (next <= ist) next += 86400000;
  return Math.max(60, Math.round((next - ist) / 1000));
}

// ---- shared token file: written after OAuth, read by screener scripts ----
// DRACO_TOKEN_DIR overrides the default ~/.draco directory (used by tests to
// isolate from the real credential store; never set in production).
function tokenDir() {
  if (process.env.DRACO_TOKEN_DIR) return path.resolve(process.env.DRACO_TOKEN_DIR);
  return path.join(process.env.HOME || require('node:os').homedir(), '.draco');
}

async function writeKiteToken(accessToken) {
  if (SERVERLESS) return; // token file is local-only; not applicable on Vercel
  const dir = tokenDir();
  const file = path.join(dir, 'kite_token');
  const tmp  = file + '.tmp.' + process.pid;
  try {
    // Create directory with owner-only permissions (0o700)
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(dir, 0o700);

    // Refuse to write if the target path is a symlink (symlink-swap attack)
    try {
      const lstat = await fs.promises.lstat(file);
      if (lstat.isSymbolicLink()) { console.log('[auth] token file write refused: symlink at target'); return; }
    } catch { /* file does not exist yet — OK */ }

    // expires at next 6 AM IST (same window as session store)
    const expiresAt = new Date(Date.now() + secondsToKiteExpiry() * 1000).toISOString();
    // API key fingerprint lets screener scripts verify the token matches the current key
    const apiKeyHash = API_KEY ? crypto.createHash('sha256').update(API_KEY).digest('hex').slice(0, 16) : '';
    const payload = JSON.stringify({ access_token: accessToken, expires_at: expiresAt, api_key_hash: apiKeyHash });

    // Atomic write: write to a temp file then rename so readers never see a partial file
    await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
    await fs.promises.chmod(tmp, 0o600);
    await fs.promises.rename(tmp, file);
    console.log('[auth] token file written');
  } catch (err) {
    console.log(`[auth] token file write failed: ${err.message}`);
    try { await fs.promises.unlink(tmp); } catch { /* cleanup best-effort */ }
  }
}

async function deleteKiteToken() {
  if (SERVERLESS) return;
  try { await fs.promises.unlink(path.join(tokenDir(), 'kite_token')); } catch { /* absent is fine */ }
}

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
    await saveSession(null);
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
// Kept in the store. The build (~1 history request per F&O stock at 3/s, ~70 s) runs in slices of
// SLICE_MS; progress is saved after each slice, and a lock lets only one slice run at a time. Locally the
// slices run back to back in the background; on Vercel each /api/universe poll runs one slice.
function seedUniverseFromFile() {
  try {
    const u = JSON.parse(fs.readFileSync(UNIVERSE_FILE, 'utf8'));
    if (Array.isArray(u.list) && u.list.length) store.set(K.universe, { ...u, status: 'ready' });
  } catch { /* no cache yet */ }
}
async function loadUniverse(force) {
  if (force || Date.now() - universeAt > 15000) {
    universe = (await store.get(K.universe)) || { status: 'idle' }; universeAt = Date.now();
    SYMBOLS = Array.isArray(universe.list) ? universe.list.map(x => x.sym) : [];
  }
  return universe;
}
async function saveUniverse(u) {
  universe = u; universeAt = Date.now();
  SYMBOLS = Array.isArray(u.list) ? u.list.map(x => x.sym) : [];
  await store.set(K.universe, u);
  if (!SERVERLESS && u.status === 'ready' && !u.refreshing) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(UNIVERSE_FILE, JSON.stringify(u));
  }
}
const universeFresh = u => u.status === 'ready' && u.day === istDate(new Date());

let localBuild = null;
function ensureUniverse() { // local server only
  if (localBuild || !session || universeFresh(universe)) return;
  localBuild = (async () => {
    for (let i = 0; i < 50 && session; i++) if ((await universeStep(SLICE_MS)) !== 'progress') break;
  })().catch(e => console.error('[universe]', e.message)).finally(() => { localBuild = null; });
}
async function advanceUniverse() {
  if (!SERVERLESS) return ensureUniverse();
  if (!universeFresh(await loadUniverse(true))) await universeStep(SLICE_MS);
}

// Returns 'progress' (more slices needed), 'done', 'busy' (another slice holds the lock), 'failed' or 'idle'.
async function universeStep(budgetMs) {
  if (!session) return 'idle';
  const lockId = crypto.randomBytes(8).toString('hex');
  if (!(await store.setNx(K.lock, lockId, Math.ceil(budgetMs / 1000) + 60))) return 'busy';
  const t0 = Date.now();
  let prev = universe;
  try {
    prev = await loadUniverse(true);
    if (universeFresh(prev)) return 'done';
    const today = istDate(new Date());
    let wip = await store.get(K.wip);
    if (!wip || wip.day !== today) {
      const { col, rows } = parseCsv(await kite('/instruments/NFO', { gate: quoteLimit }));
      const iName = col('name'), iType = col('instrument_type'), iSeg = col('segment');
      const names = new Set();
      for (const c of rows) if (c[iSeg] === 'NFO-FUT' && c[iType] === 'FUT') names.add(c[iName]);
      for (const x of INDEX_UNDERLYINGS) names.delete(x);
      const tokens = await instrumentTokens();
      wip = { day: today, from: istDate(new Date(Date.now() - 120 * 86400000)), fo: [...names].filter(n => tokens[n]).sort(), done: 0, ranked: [] };
    }
    const tokens = await instrumentTokens();
    // At least one batch per slice, so every slice makes progress.
    for (let first = true; wip.done < wip.fo.length && (first || Date.now() - t0 < budgetMs); first = false) {
      const batch = wip.fo.slice(wip.done, wip.done + 3);
      await Promise.all(batch.map(async sym => {
        try {
          const k = (await history(sym, tokens[sym], 'day', wip.from, wip.day)).slice(-LIQ_SESSIONS);
          const vals = k.filter(x => x.v != null).map(x => x.c * x.v);
          if (vals.length >= 20) wip.ranked.push({ sym, adv: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) });
        } catch (e) { if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED') throw e; }
      }));
      wip.done += batch.length;
    }
    if (wip.done < wip.fo.length) {
      await store.set(K.wip, wip, 86400);
      const base = prev.status === 'ready' ? prev : { status: 'building' };
      await saveUniverse({ ...base, refreshing: true, progress: { done: wip.done, total: wip.fo.length } });
      return 'progress';
    }
    const ranked = wip.ranked.sort((a, b) => b.adv - a.adv);
    const list = ranked.slice(0, Math.ceil(ranked.length * UNIVERSE_FRACTION));
    await saveUniverse({ day: today, status: 'ready', list, total: wip.fo.length, ranked: ranked.length, builtAt: new Date().toISOString() });
    await store.del(K.wip);
    histCache.clear();
    console.log(`[universe] ${list.length} of ${ranked.length} F&O stocks selected (top ${UNIVERSE_FRACTION * 100}% by ${LIQ_SESSIONS}-session traded value)`);
    return 'done';
  } catch (e) {
    console.error('[universe] build failed:', e.message);
    await store.del(K.wip).catch(() => {});
    const { refreshing, progress, ...last } = prev; // keep serving yesterday's list if there is one
    await saveUniverse(prev.status === 'ready' ? last : { status: 'error', error: e.message }).catch(() => {});
    return 'failed';
  } finally {
    if ((await store.get(K.lock).catch(() => null)) === lockId) await store.del(K.lock).catch(() => {});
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

// Same handler for the local server and the Vercel function. On Vercel, static files are served by the
// CDN from public/ and only /api, /auth and /gate reach this function (vercel.json routes).
async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // Route /screener and /screener/* to the Next.js upstream via the reverse proxy.
    if (p === '/screener' || p.startsWith('/screener/')) {
      return await proxyScreener(req, res, url);
    }
    const dynamic = p.startsWith('/api/') || p.startsWith('/auth/') || p.startsWith('/gate/');
    if (dynamic) {
      if (CONFIG_ERROR) throw new ApiError(503, 'NOT_CONFIGURED', CONFIG_ERROR);
      if (p === '/gate/login' && req.method === 'POST') return await gateLogin(req, res);
      if (p === '/gate/logout' && req.method === 'POST') return gateLogout(req, res);
      if (!gateOk(req)) {
        if (p.startsWith('/auth/') && req.method === 'GET') return redirectHome(res, 'locked'); // browser navigation
        throw new ApiError(401, 'LOCKED', 'Password required.');
      }
      await loadSession(p === '/api/status');
    }
    if (p === '/auth/login') return await login(res);
    if (p === '/auth/callback') return await callback(url, res);
    if (p === '/auth/logout' && req.method === 'POST') return await logout(res);
    if (p === '/api/status') return sendJson(res, 200, status());
    if (p === '/api/universe') { await advanceUniverse(); await loadUniverse(true); return sendJson(res, 200, { ...universe, connected: !!session }); }
    if (p === '/api/history') return await apiHistory(url, res);
    if (p === '/api/quote') return await apiQuote(url, res);
    if (dynamic) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
    return serveStatic(p, res);
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(502, 'API_ERROR', 'Upstream request failed.');
    if (!(e instanceof ApiError)) console.error('[error]', e.message); // message only, never headers
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
  }
}
const server = http.createServer(handler);

function status() {
  return {
    configured: Boolean(API_KEY && API_SECRET),
    connected: Boolean(session),
    userId: session?.userId ?? null,
    loginTime: session?.loginTime ?? null,
    gate: Boolean(APP_PASSWORD),
  };
}

// ---- password gate (on when APP_PASSWORD is set; required on Vercel) ----
// Cookie = expiry.HMAC(expiry), keyed by the password and the Kite secret, so changing APP_PASSWORD
// signs everyone out. HttpOnly, SameSite=Lax (sent on Kite's redirect back to /auth/callback).
const GATE_COOKIE = 'draco_gate', GATE_DAYS = 30, GATE_MAX_FAILS = 10, GATE_FAIL_WINDOW = 900;
const gateKey = crypto.createHash('sha256').update(`draco-gate\0${APP_PASSWORD}\0${API_SECRET}`).digest();
const gateSig = exp => `${exp}.${crypto.createHmac('sha256', gateKey).update(String(exp)).digest('base64url')}`;
function cookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function gateOk(req) {
  if (!APP_PASSWORD) return true;
  const c = cookie(req, GATE_COOKIE), exp = Number(c.split('.')[0]);
  if (!(exp > Date.now() / 1000)) return false;
  const want = Buffer.from(gateSig(exp)), got = Buffer.from(c);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
// Initialise the screener reverse proxy after gateOk is defined.
proxyScreener = createScreenerProxy({
  getUpstream: () => SCREENER_UPSTREAM,
  getSecret: () => DRACO_INTERNAL_SECRET,
  gateOk,
  timeoutMs: 30000,
});

const secureReq = req => SERVERLESS || req.headers['x-forwarded-proto'] === 'https';
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
async function gateLogin(req, res) {
  if (!APP_PASSWORD) return sendJson(res, 200, { ok: true });
  const failKey = K.fail(clientIp(req));
  if ((Number(await store.get(failKey)) || 0) >= GATE_MAX_FAILS) throw new ApiError(429, 'LOCKED_OUT', 'Too many wrong passwords. Try again in 15 minutes.');
  let pass = '';
  try { pass = String(JSON.parse(await readBody(req)).password ?? ''); } catch { /* treated as wrong */ }
  const a = crypto.createHash('sha256').update(pass).digest(), b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    await store.incr(failKey, GATE_FAIL_WINDOW);
    await new Promise(r => setTimeout(r, 400));
    console.log('[gate] wrong password');
    throw new ApiError(401, 'WRONG_PASSWORD', 'Wrong password.');
  }
  await store.del(failKey);
  const exp = Math.floor(Date.now() / 1000) + GATE_DAYS * 86400;
  res.setHeader('Set-Cookie', `${GATE_COOKIE}=${gateSig(exp)}; Path=/; Max-Age=${GATE_DAYS * 86400}; HttpOnly; SameSite=Lax${secureReq(req) ? '; Secure' : ''}`);
  sendJson(res, 200, { ok: true });
}
function gateLogout(req, res) {
  res.setHeader('Set-Cookie', `${GATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureReq(req) ? '; Secure' : ''}`);
  sendJson(res, 200, { ok: true });
}
async function readBody(req, limit = 4096) {
  if (req.readableEnded) return typeof req.body === 'string' ? req.body : req.body ? JSON.stringify(req.body) : '';
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new ApiError(413, 'BAD_INPUT', 'Request too large.');
  }
  return body;
}

async function login(res) {
  if (!API_KEY || !API_SECRET) return sendJson(res, 500, { error: { code: 'NOT_CONFIGURED', message: 'Set KITE_API_KEY and KITE_API_SECRET in .env (or in the Vercel project settings)' } });
  const state = crypto.randomBytes(16).toString('hex');
  await store.set(K.oauth(state), 1, 600);
  console.log('[auth] redirecting to Kite login');
  // Kite echoes redirect_params back to the redirect URL; used as CSRF state.
  const q = new URLSearchParams({ v: '3', api_key: API_KEY, redirect_params: `state=${state}` });
  res.writeHead(302, { Location: `${KITE_LOGIN}?${q}` }).end();
}

async function callback(url, res) {
  const requestToken = url.searchParams.get('request_token');
  const state = url.searchParams.get('state') || '';
  const stateOk = /^[0-9a-f]{32}$/.test(state) && Boolean(await store.get(K.oauth(state)));
  if (stateOk) await store.del(K.oauth(state));
  console.log(`[auth] callback status=${url.searchParams.get('status')} hasToken=${Boolean(requestToken)} stateOk=${stateOk}`);
  if (url.searchParams.get('status') !== 'success' || !requestToken) return redirectHome(res, 'login_failed');
  if (!stateOk) return redirectHome(res, 'bad_state');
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
  await writeKiteToken(json.data.access_token);
  await saveSession({ accessToken: json.data.access_token, userId: json.data.user_id, loginTime: json.data.login_time });
  if (!SERVERLESS) ensureUniverse();
  redirectHome(res, 'connected');
}

async function logout(res) {
  if (session) {
    const q = new URLSearchParams({ api_key: API_KEY, access_token: session.accessToken });
    await fetch(`${KITE_API}/session/token?${q}`, { method: 'DELETE', headers: { 'X-Kite-Version': '3' } }).catch(() => {});
  }
  await saveSession(null);
  await deleteKiteToken();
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
    await loadUniverse();
    if (!SYMBOLS.length) await loadUniverse(true); // another instance may have just finished the build
    if (!universeFresh(universe) && !SERVERLESS) ensureUniverse();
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
  // universeStale: yesterday's list was used; the page then polls /api/universe so it refreshes.
  const universeStale = !commod && !future && !universeFresh(universe);
  sendJson(res, 200, { interval, from, to, basket: commod ? 'commod' : future ? 'future' : 'fo', symbols, contracts, warnings, series, benchmark, errors, universeStale, source: 'Zerodha Kite Connect /instruments/historical', fetchedAt: new Date().toISOString() });
}

async function apiQuote(url, res) {
  // key = instrument the dashboard calls it; value = Kite exchange:tradingsymbol
  const inst = {};
  if (url.searchParams.get('basket') === 'commod') {
    const m = await mcxContracts();
    for (const s of COMMODITIES) if (m[s]) inst[s] = 'MCX:' + m[s].tradingsymbol;
  } else if (url.searchParams.get('basket') === 'future') for (const s of FUTURISTIC) inst[s] = 'NSE:' + s;
  else { await loadUniverse(); for (const s of SYMBOLS) inst[s] = 'NSE:' + s; }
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
    console.log(`DRACO dashboard on http://${HOST}:${PORT}${APP_PASSWORD ? ' (password gate on)' : ''}`);
    if (!API_KEY || !API_SECRET) console.log('KITE_API_KEY / KITE_API_SECRET not set — see .env.example');
  });
}
module.exports = { server, handler, configError, secondsToKiteExpiry };
