/* global LightweightCharts, Calc */
'use strict';

const STOCKS = [
  { sym: 'HDFCBANK', name: 'HDFC Bank', w: 10.71, color: '#4e9bff' },
  { sym: 'ICICIBANK', name: 'ICICI Bank', w: 9.72, color: '#f48c42' },
  { sym: 'RELIANCE', name: 'Reliance Industries', w: 7.69, color: '#36c2a8' },
  { sym: 'BHARTIARTL', name: 'Bharti Airtel', w: 5.60, color: '#e2556b' },
  { sym: 'LT', name: 'Larsen & Toubro', w: 4.15, color: '#b38cff' },
  { sym: 'SBIN', name: 'State Bank of India', w: 3.86, color: '#5fd068' },
  { sym: 'INFY', name: 'Infosys', w: 3.46, color: '#ffd24d' },
  { sym: 'AXISBANK', name: 'Axis Bank', w: 3.30, color: '#ff7ac6' },
  { sym: 'KOTAKBANK', name: 'Kotak Mahindra Bank', w: 3.11, color: '#7fd7ff' },
  { sym: 'BAJFINANCE', name: 'Bajaj Finance', w: 2.59, color: '#c6a46b' },
  { sym: 'M&M', name: 'Mahindra & Mahindra', w: 2.55, color: '#9fb4c9' },
  { sym: 'ITC', name: 'ITC', w: 2.43, color: '#a3e05a' },
];
const SNAPSHOT = Object.fromEntries(STOCKS.map(s => [s.sym, s.w]));
const BASKET_COLOR = '#ffffff';
const MAX_DAYS = { '5minute': 100, '15minute': 200, '60minute': 400, day: 2000 * 3 }; // server chunks; UI soft caps intraday

const $ = s => document.querySelector(s);
const state = {
  view: 'basket', interval: 'day', type: 'line', focus: 'BASKET',
  on: load('on', Object.fromEntries(STOCKS.map(s => [s.sym, true]))),
  weights: load('weights', { ...SNAPSHOT }),
  data: null, quotes: {}, connected: false,
  dc: load('dc', { on: false, len: 20 }),
};
const DC_COLOR = '#2fb5c9';

function load(k, d) { try { const v = JSON.parse(localStorage.getItem('nb.' + k)); return v && typeof v === 'object' ? { ...d, ...v } : d; } catch { return d; } }
function save(k, v) { try { localStorage.setItem('nb.' + k, JSON.stringify(v)); } catch { /* ignore */ } }
const pct = (x, d = 2) => (x >= 0 ? '+' : '') + (x * 100).toFixed(d) + '%';
const cls = x => (x > 0 ? 'up' : x < 0 ? 'down' : '');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- chart ----------
const chart = LightweightCharts.createChart($('#chart'), {
  autoSize: true,
  layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
  grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
  rightPriceScale: { borderColor: '#232b3b' },
  timeScale: { borderColor: '#232b3b', timeVisible: true, secondsVisible: false },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  localization: { timeFormatter: t => fmtTime(t) },
});
let seriesRefs = {}; // key -> series
let volumeSeries = null;

function fmtTime(t) {
  const d = new Date((t + 19800) * 1000); // display in IST
  const date = d.toISOString().slice(0, 10);
  return state.interval === 'day' ? date : `${date} ${d.toISOString().slice(11, 16)} IST`;
}

// IST shift so the time axis shows exchange time.
const ist = t => t + 19800;

function clearSeries() {
  for (const s of Object.values(seriesRefs)) chart.removeSeries(s);
  if (volumeSeries) chart.removeSeries(volumeSeries);
  seriesRefs = {}; volumeSeries = null;
}

// ---------- computation ----------
function compute() {
  const d = state.data || { series: {}, errors: {} };
  const available = STOCKS.map(s => s.sym).filter(s => (d.series[s] || []).length);
  const selected = available.filter(s => state.on[s] && Number(state.weights[s]) > 0);
  const aligned = Calc.align(d.series, selected);
  const startT = aligned.common[0];
  const rebased = {};
  for (const s of available) rebased[s] = startT != null ? Calc.rebase(d.series[s], startT) : [];
  const w = state.view === 'basket'
    ? Calc.normalize(state.weights, selected)
    : Object.fromEntries(selected.map(s => [s, (Number(state.weights[s]) || 0) / 100]));
  const index = Calc.chainIndex(aligned, selected, w);
  const byT = new Map(index.map(p => [p.t, p]));
  return { available, selected, aligned, rebased, w, index, byT, startT };
}

function render() {
  const c = compute();
  clearSeries();
  renderLegend();
  renderTable(c);
  if (!state.data) { window.__last = null; return; }
  if (!c.available.length) return showState('No candles returned for this range and interval.');
  if (!c.selected.length) showState('Select at least one stock with a weight above 0 to build the basket.');
  else if (!c.index.length) showState('No timestamp where all selected stocks have data in this range.');
  else showState('');

  const basketTitle = state.view === 'basket' ? 'Top‑12 Basket' : 'Partial Nifty contribution';
  if (state.type === 'candle') {
    if (state.focus === 'BASKET') {
      const s = chart.addCandlestickSeries(candleOpts());
      s.setData(c.index.map(p => ({ time: ist(p.t), open: p.o, high: p.h, low: p.l, close: p.value })));
      seriesRefs.BASKET = s;
    } else {
      const raw = c.rebased[state.focus] || [];
      const s = chart.addCandlestickSeries(candleOpts());
      s.setData(raw.map(p => ({ time: ist(p.t), open: p.o, high: p.h, low: p.l, close: p.value })));
      seriesRefs[state.focus] = s;
      addVolume(raw);
    }
  } else {
    for (const st of STOCKS) {
      if (!state.on[st.sym] || !c.rebased[st.sym]?.length) continue;
      const s = chart.addLineSeries({ color: st.color, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, crosshairMarkerRadius: 3 });
      s.setData(c.rebased[st.sym].map(p => ({ time: ist(p.t), value: p.value })));
      seriesRefs[st.sym] = s;
    }
    if (c.index.length) {
      const s = chart.addLineSeries({ color: BASKET_COLOR, lineWidth: 3, title: basketTitle, priceLineVisible: false });
      s.setData(c.index.map(p => ({ time: ist(p.t), value: p.value })));
      seriesRefs.BASKET = s;
    }
  }
  addDonchian(c);
  chart.timeScale().fitContent();
  renderTable(c);
  renderNotes(c);
  window.__last = c;
}

// Donchian channel: on the candle series (its highs/lows) in candle view,
// or on the basket line (closes) in line view.
function donchianSource(c) {
  if (state.type === 'candle' && state.focus !== 'BASKET') {
    return { label: state.focus, pts: (c.rebased[state.focus] || []).map(p => ({ t: p.t, h: p.h, l: p.l })) };
  }
  if (state.type === 'candle') return { label: 'Basket', pts: c.index.map(p => ({ t: p.t, h: p.h, l: p.l })) };
  return { label: 'Basket (closes)', pts: c.index.map(p => ({ t: p.t, h: p.value, l: p.value })) };
}
function addDonchian(c) {
  window.__dc = null;
  if (!state.dc.on) return;
  const src = donchianSource(c);
  const dc = Calc.donchian(src.pts, state.dc.len);
  window.__dc = { label: src.label, byT: new Map(dc.map(p => [p.t, p])) };
  if (!dc.length) return;
  const base = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
  const up = chart.addLineSeries({ ...base, color: DC_COLOR, lineWidth: 1 });
  const lo = chart.addLineSeries({ ...base, color: DC_COLOR, lineWidth: 1 });
  const mid = chart.addLineSeries({ ...base, color: DC_COLOR, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed });
  up.setData(dc.map(p => ({ time: ist(p.t), value: p.upper })));
  lo.setData(dc.map(p => ({ time: ist(p.t), value: p.lower })));
  mid.setData(dc.map(p => ({ time: ist(p.t), value: p.middle })));
  Object.assign(seriesRefs, { DC_UP: up, DC_LO: lo, DC_MID: mid });
}

function candleOpts() {
  return { upColor: '#22c38e', downColor: '#f0505a', borderVisible: false, wickUpColor: '#22c38e', wickDownColor: '#f0505a', priceLineVisible: false };
}
function addVolume(raw) {
  if (!raw.some(p => p.v != null)) return;
  volumeSeries = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol', color: '#3a4560' });
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  volumeSeries.setData(raw.filter(p => p.v != null).map((p, i, a) => ({
    time: ist(p.t), value: p.v, color: i && p.value < a[i - 1].value ? 'rgba(240,80,90,.45)' : 'rgba(34,195,142,.45)',
  })));
}

function renderLegend() {
  const items = [`<label class="on"><span class="sw" style="background:${BASKET_COLOR};height:4px"></span>${state.view === 'basket' ? 'Basket' : 'Partial Nifty contrib.'}</label>`];
  if (state.dc.on) items.push(`<label class="on"><span class="sw" style="background:${DC_COLOR}"></span>Donchian ${state.dc.len}</label>`);
  for (const s of STOCKS) {
    items.push(`<label class="${state.on[s.sym] ? 'on' : ''}"><input type="checkbox" data-sym="${esc(s.sym)}" ${state.on[s.sym] ? 'checked' : ''}><span class="sw" style="background:${s.color}"></span>${esc(s.sym)}</label>`);
  }
  $('#legend').innerHTML = items.join('');
}

function renderTable(c) {
  const last = c.index[c.index.length - 1];
  const selSumNifty = c.selected.reduce((a, s) => a + Number(state.weights[s] || 0), 0);
  const normW = Calc.normalize(state.weights, c.selected);
  let sumContrib = 0;
  const rows = STOCKS.map(st => {
    const r = c.rebased[st.sym] || [];
    const sel = c.selected.includes(st.sym);
    // total return measured on the common timeline end, so it matches the basket period
    const endT = last ? last.t : null;
    const endPt = endT != null ? r.find(p => p.t === endT) || r[r.length - 1] : r[r.length - 1];
    const ret = endPt ? endPt.value / 100 - 1 : null;
    const wUsed = sel ? (state.view === 'basket' ? normW[st.sym] : Number(state.weights[st.sym]) / 100) : 0;
    const contrib = sel && ret != null ? wUsed * ret : null;
    if (contrib != null) sumContrib += contrib;
    const q = state.quotes[st.sym];
    const chg = q && q.prevClose ? q.ltp / q.prevClose - 1 : null;
    return `<tr>
      <td><input type="checkbox" data-sym="${esc(st.sym)}" ${state.on[st.sym] ? 'checked' : ''} aria-label="Show ${esc(st.name)}"></td>
      <td><span class="sw" style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${st.color}"></span> <span title="${esc(st.name)}">${esc(st.sym)}</span></td>
      <td class="num"><input type="number" step="0.01" min="0" data-w="${esc(st.sym)}" value="${Number(state.weights[st.sym])}"></td>
      <td class="num">${sel ? (normW[st.sym] * 100).toFixed(2) + '%' : '—'}</td>
      <td class="num ${cls(ret)}">${ret == null ? 'n/a' : pct(ret)}</td>
      <td class="num ${cls(contrib)}">${contrib == null ? '—' : pct(contrib)}</td>
      <td class="num">${q ? `${q.ltp.toFixed(2)} <span class="${cls(chg)}">${chg == null ? '' : pct(chg)}</span>` : '—'}</td>
    </tr>`;
  });
  $('#wtable tbody').innerHTML = rows.join('');
  $('#sumW').textContent = selSumNifty.toFixed(2) + '%';
  const br = last ? last.value / 100 - 1 : null;
  $('#basketRet').innerHTML = br == null ? '—' : `<span class="${cls(br)}">${pct(br)}</span>`;
  $('#sumContrib').innerHTML = `<span class="${cls(sumContrib)}" title="Buy‑and‑hold approximation: weight × period return">${pct(sumContrib)}</span>`;
}

function renderNotes(c) {
  $('#viewNote').innerHTML = state.view === 'basket'
    ? `<b>Top 12 Weighted Basket</b> — weights normalized to 100% across ${c.selected.length} selected stock(s); constant weights, chain‑linked from 100.`
    : `<b>Nifty 50 Contribution View</b> — raw Nifty weights (selected sum ${c.selected.reduce((a, s) => a + Number(state.weights[s] || 0), 0).toFixed(2)}%). Line = cumulative estimated contribution of these stocks to Nifty’s return. <b>Partial view, not a Nifty 50 replication.</b>`;
  const dropped = c.aligned.dropped.length;
  const errs = Object.keys(state.data.errors || {});
  $('#dataNote').textContent = [
    `${c.aligned.common.length} aligned candles`,
    dropped ? `${dropped} timestamp(s) skipped (a selected stock had no candle)` : '',
    errs.length ? `unavailable: ${errs.join(', ')}` : '',
    `source: Kite Connect · ${new Date(state.data.fetchedAt).toLocaleString()}`,
  ].filter(Boolean).join(' · ');
}

// ---------- tooltip ----------
chart.subscribeCrosshairMove(param => {
  const tip = $('#tooltip');
  const c = window.__last;
  if (!c || !param.time || !param.point || param.point.x < 0) { tip.hidden = true; return; }
  const t = param.time - 19800;
  const b = c.byT.get(t);
  const rows = [];
  rows.push(`<tr class="h"><td>${esc(fmtTime(param.time))}</td><td class="num">Price</td><td class="num">Rebased</td><td class="num">Wt</td><td class="num">Contrib</td></tr>`);
  if (b) {
    rows.push(`<tr><td><b>${state.view === 'basket' ? 'Basket' : 'Partial Nifty'}</b></td><td class="num">—</td><td class="num">${b.value.toFixed(2)} <span class="${cls(b.value - 100)}">${pct(b.value / 100 - 1)}</span></td><td class="num">${state.view === 'basket' ? '100%' : (Object.values(c.w).reduce((a, x) => a + x, 0) * 100).toFixed(2) + '%'}</td><td class="num ${cls(b.ret)}">${pct(b.ret, 3)}</td></tr>`);
  } else {
    rows.push(`<tr><td colspan="5" class="muted">Basket: no aligned candle at this time</td></tr>`);
  }
  const dcp = window.__dc && window.__dc.byT.get(t);
  if (dcp) rows.push(`<tr><td><span style="color:${DC_COLOR}">▬</span> DC ${state.dc.len} · ${esc(window.__dc.label)}</td><td class="num" colspan="4">U ${dcp.upper.toFixed(2)} · M ${dcp.middle.toFixed(2)} · L ${dcp.lower.toFixed(2)}</td></tr>`);
  for (const st of STOCKS) {
    if (!state.on[st.sym]) continue;
    const p = (c.rebased[st.sym] || []).find(x => x.t === t);
    const w = c.w[st.sym];
    const contrib = b && b.contrib[st.sym] != null ? b.contrib[st.sym] : null;
    rows.push(`<tr><td><span style="color:${st.color}">●</span> ${esc(st.sym)}</td>
      <td class="num">${p ? p.close.toFixed(2) : '<span class="muted">no candle</span>'}</td>
      <td class="num">${p ? `${p.value.toFixed(2)} <span class="${cls(p.value - 100)}">${pct(p.value / 100 - 1)}</span>` : ''}</td>
      <td class="num">${w != null ? (w * 100).toFixed(2) + '%' : '—'}</td>
      <td class="num ${cls(contrib)}">${contrib == null ? '—' : pct(contrib, 3)}</td></tr>`);
  }
  tip.innerHTML = `<table>${rows.join('')}</table><div class="h" style="margin-top:4px">Contrib = weight × period return at this candle</div>`;
  tip.hidden = false;
  const box = $('#chart').getBoundingClientRect();
  const w = tip.offsetWidth;
  let x = param.point.x + 18; if (x + w > box.width) x = param.point.x - w - 18;
  tip.style.left = Math.max(4, x) + 'px';
  tip.style.top = (40 + Math.min(param.point.y, Math.max(0, box.height - tip.offsetHeight))) + 'px';
});

// ---------- state / banners ----------
function showState(msg) { const el = $('#chartState'); el.textContent = msg; el.classList.toggle('show', !!msg); }
function banner(kind, html) { const b = $('#banner'); if (!kind) { b.hidden = true; return; } b.className = 'banner ' + kind; b.innerHTML = html; b.hidden = false; }

function handleError(err) {
  const code = err?.code;
  const msg = esc(err?.message || 'Unknown error');
  if (code === 'DISCONNECTED') { setConn(false); banner('info', 'Zerodha account not connected. Click <b>Connect Zerodha</b> to log in through Kite’s official login page.'); showState('Connect your Zerodha account to load market data. No prices are shown until real data arrives.'); }
  else if (code === 'SESSION_EXPIRED') { setConn(false, true); banner('warn', 'Your Kite session has expired (sessions end daily around 6 AM IST). Click <b>Connect Zerodha</b> to log in again.'); showState('Session expired.'); }
  else if (code === 'RATE_LIMITED') banner('warn', 'Kite rate limit reached. Wait a few seconds and press <b>Load</b> again.');
  else if (code === 'PERMISSION') banner('error', `Permission denied by Kite: ${msg}`);
  else if (code === 'NOT_CONFIGURED') (setConn(false), $('#loginBtn').hidden = true, showState('Server not configured — no market data.'), banner('error', 'Server is missing KITE_API_KEY / KITE_API_SECRET. See README → Configure credentials.'));
  else if (code === 'BAD_INPUT') banner('warn', msg);
  else { banner('error', `Data unavailable: ${msg}`); showState('Data unavailable.'); }
}

async function api(path) {
  let res;
  try { res = await fetch(path, { cache: 'no-store' }); } catch { throw { code: 'API_ERROR', message: 'Cannot reach the dashboard server.' }; }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw json.error || { code: 'API_ERROR', message: `HTTP ${res.status}` };
  return json;
}

function setConn(ok, expired) {
  state.connected = ok;
  $('#connDot').className = 'dot ' + (ok ? 'ok' : expired ? 'bad' : '');
  $('#connText').textContent = ok ? 'Kite connected' : expired ? 'Session expired' : 'Not connected';
  $('#loginBtn').hidden = ok; $('#logoutBtn').hidden = !ok;
}

async function loadData() {
  const from = $('#fromDate').value, to = $('#toDate').value;
  if (!from || !to || from > to) return banner('warn', 'Choose a valid date range.');
  const days = (new Date(to) - new Date(from)) / 864e5;
  if (days > MAX_DAYS[state.interval]) return banner('warn', `Range too long for ${state.interval} candles (max ${MAX_DAYS[state.interval]} days in this dashboard). Shorten the range or use 1D.`);
  showState('Loading candles from Kite… (historical API is limited to 3 requests/second)');
  try {
    const d = await api(`/api/history?interval=${state.interval}&from=${from}&to=${to}`);
    state.data = d;
    const errs = Object.entries(d.errors || {});
    if (errs.length) banner('warn', `Some data unavailable — ${errs.map(([s, m]) => `${esc(s)}: ${esc(m)}`).join('; ')}. These stocks are excluded; nothing is filled in.`);
    else banner(null);
    render();
  } catch (e) { state.data = null; clearSeries(); handleError(e); }
}

async function refreshQuotes() {
  if (!state.connected) return;
  try { state.quotes = (await api('/api/quote')).quotes; if (window.__last) renderTable(window.__last); }
  catch (e) { if (e.code === 'SESSION_EXPIRED' || e.code === 'DISCONNECTED') handleError(e); }
}

function setRange(days) {
  const to = new Date(Date.now() + 19800000);
  const from = new Date(to.getTime() - days * 864e5);
  $('#toDate').value = to.toISOString().slice(0, 10);
  $('#fromDate').value = from.toISOString().slice(0, 10);
}

// ---------- events ----------
function segs(attr, cb) {
  document.querySelectorAll(`[data-${attr}]`).forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll(`[data-${attr}]`).forEach(x => x.classList.toggle('active', x === b));
    cb(b.dataset[attr]);
  }));
}
segs('view', v => { state.view = v; render(); });
segs('interval', v => {
  state.interval = v;
  const cap = MAX_DAYS[v];
  const cur = (new Date($('#toDate').value) - new Date($('#fromDate').value)) / 864e5;
  if (cur > cap) { setRange(Math.min(cap, 30)); document.querySelectorAll('[data-range]').forEach(x => x.classList.remove('active')); }
  if (state.connected) loadData();
});
segs('range', v => { setRange(Number(v)); if (state.connected) loadData(); });
segs('type', v => { state.type = v; $('#focusSel').hidden = v !== 'candle'; render(); });
$('#focusSel').innerHTML = `<option value="BASKET">Basket (approx.)</option>` + STOCKS.map(s => `<option value="${esc(s.sym)}">${esc(s.sym)}</option>`).join('');
$('#focusSel').addEventListener('change', e => { state.focus = e.target.value; render(); });
$('#dcOn').checked = state.dc.on;
$('#dcLen').value = state.dc.len;
$('#dcOn').addEventListener('change', e => { state.dc.on = e.target.checked; save('dc', state.dc); render(); });
$('#dcLen').addEventListener('change', e => {
  const n = Math.round(Number(e.target.value));
  state.dc.len = Number.isFinite(n) ? Math.min(500, Math.max(2, n)) : 20;
  e.target.value = state.dc.len; save('dc', state.dc); render();
});
$('#applyRange').addEventListener('click', () => { document.querySelectorAll('[data-range]').forEach(x => x.classList.remove('active')); loadData(); });

document.addEventListener('change', e => {
  const sym = e.target.dataset?.sym;
  if (sym) { state.on[sym] = e.target.checked; save('on', state.on); render(); }
  const ws = e.target.dataset?.w;
  if (ws) {
    const v = Number(e.target.value);
    state.weights[ws] = Number.isFinite(v) && v >= 0 ? v : 0;
    save('weights', state.weights); render();
  }
});
$('#allOn').addEventListener('click', () => { STOCKS.forEach(s => (state.on[s.sym] = true)); save('on', state.on); render(); });
$('#allOff').addEventListener('click', () => { STOCKS.forEach(s => (state.on[s.sym] = false)); save('on', state.on); render(); });
$('#resetW').addEventListener('click', () => { state.weights = { ...SNAPSHOT }; save('weights', state.weights); render(); });
$('#logoutBtn').addEventListener('click', async () => {
  await fetch('/auth/logout', { method: 'POST' }).catch(() => {});
  state.data = null; state.quotes = {}; clearSeries(); render();
  handleError({ code: 'DISCONNECTED' });
});

// ---------- boot ----------
(async function boot() {
  setRange(365);
  render();
  const auth = new URLSearchParams(location.search).get('auth');
  if (auth) history.replaceState(null, '', '/');
  if (auth && auth !== 'connected') banner('error', `Zerodha login did not complete (${esc(auth)}). Try again.`);
  try {
    const s = await api('/api/status');
    if (!s.configured) return handleError({ code: 'NOT_CONFIGURED' });
    setConn(s.connected);
    if (!s.connected) return handleError({ code: 'DISCONNECTED' });
    await loadData();
    refreshQuotes();
    setInterval(refreshQuotes, 30000);
  } catch (e) { handleError(e); }
})();
