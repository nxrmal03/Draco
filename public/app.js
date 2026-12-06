/* global LightweightCharts, Calc */
'use strict';

// Basket members come from the server: the most liquid 50% of F&O stocks (rebuilt daily).
// Arrays/objects are mutated in place so other scripts that captured them stay in sync.
const STOCKS = [];
const SNAPSHOT = {}; // equal weight: 1 per stock (normalized to 1/N)
// Loaded for its own chart but kept out of the basket unless the user gives it a weight.
const DEFAULT_W = { NATURALGAS: 0 };
function setUniverse(syms) {
  if (!Array.isArray(syms) || (syms.length === STOCKS.length && syms.every((s, i) => STOCKS[i].sym === s))) return;
  STOCKS.length = 0;
  for (const k of Object.keys(SNAPSHOT)) delete SNAPSHOT[k];
  syms.forEach((sym, i) => {
    STOCKS.push({ sym, name: sym, w: 1, color: `hsl(${Math.round((i * 137.5) % 360)} 65% 60%)` });
    SNAPSHOT[sym] = DEFAULT_W[sym] ?? 1;
    if (state.on[sym] === undefined) state.on[sym] = true;
    if (!(Number(state.weights[sym]) >= 0)) state.weights[sym] = SNAPSHOT[sym];
  });
  const opts = sel => STOCKS.map(s => `<option value="${esc(s.sym)}">${esc(s.sym)}</option>`).join('');
  const fs = $('#focusSel'), fv = fs.value;
  fs.innerHTML = `<option value="BASKET">Basket (approx.)</option>` + opts();
  fs.value = STOCKS.some(s => s.sym === fv) ? fv : 'BASKET';
  if (state.focus !== 'BASKET' && !SNAPSHOT[state.focus]) state.focus = 'BASKET';
  if (typeof BT !== 'undefined' && BT.refreshInstruments) BT.refreshInstruments();
  syncEnergyButtons();
}
// Quick charts for options analysis: crude oil / natural gas candles (commodity basket only).
function syncEnergyButtons() {
  const box = $('#energyBtns');
  box.hidden = state.scope !== 'commod';
  box.querySelectorAll('[data-focus]').forEach(b => b.classList.toggle('active', state.type === 'candle' && state.focus === b.dataset.focus));
}
// Chart-type buttons: Line | Candles | Heikin Ashi (state.type stays 'candle' for both candle styles).
function markTypeButtons() {
  const on = state.type === 'line' ? 'line' : state.ha ? 'ha' : 'candle';
  document.querySelectorAll('[data-type]').forEach(b => b.classList.toggle('active', b.dataset.type === on));
}
function showFocus(sym) {
  state.type = 'candle'; state.focus = sym;
  markTypeButtons();
  $('#focusSel').hidden = false; $('#focusSel').value = sym;
  render(); syncEnergyButtons();
}
const BASKET_COLOR = '#00d47e'; // green
const SCOPE_NAME = { fo: 'F&O basket', commod: 'Commodity basket', future: 'Futuristic basket' };
// Calendar-day caps per interval. Daily/weekly allow ~25 years (> 6,000 daily candles); the server chunks requests.
const MAX_DAYS = { '5minute': 100, '15minute': 200, '60minute': 400, day: 9200, week: 9200 };

const $ = s => document.querySelector(s);
const state = {
  view: 'basket', interval: 'day', type: 'line', focus: 'BASKET', ha: false, // ha: draw candles as Heikin Ashi
  on: load('onFO', {}),
  weights: load('weightsFO', {}),
  data: null, quotes: {}, connected: false,
  ind: loadInd(),
  ema: load('ema', { on: true, len: 20 }),
  rsi: load('rsi', { on: true, len: 14 }),
  scope: ['commod', 'future'].includes(localStorage.getItem('nb.scope')) ? localStorage.getItem('nb.scope') : 'fo', // which basket: F&O stocks | MCX commodities
  vol: load('vol', { on: true, len: 20, mult: 1.5 }),
};
const EMA_COLOR = '#ffd166';

function loadInd() {
  const d = DCFib.clone(DCFib.DEFAULTS);
  try {
    const v = JSON.parse(localStorage.getItem('nb.ind'));
    if (!v || typeof v !== 'object') return d;
    const out = { ...d, ...v };
    out.show = { ...d.show, ...(v.show || {}) };
    out.fibs = d.fibs.map((f, i) => ({ ...f, ...((Array.isArray(v.fibs) && v.fibs[i]) || {}), color: f.color }));
    return out;
  } catch { return d; }
}
function load(k, d) { try { const v = JSON.parse(localStorage.getItem('nb.' + k)); return v && typeof v === 'object' ? { ...d, ...v } : d; } catch { return d; } }
function save(k, v) { try { localStorage.setItem('nb.' + k, JSON.stringify(v)); } catch { /* ignore */ } }
const pct = (x, d = 2) => (x >= 0 ? '+' : '') + (x * 100).toFixed(d) + '%';
const cls = x => (x > 0 ? 'up' : x < 0 ? 'down' : '');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- 12-hour time formatting (IST) ----------
// `sec` is a chart time: unix seconds already shifted to IST wall-clock.
function hhmm12(sec) {
  const d = new Date(sec * 1000);
  const h = d.getUTCHours(), m = d.getUTCMinutes();
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
// Axis tick labels: 12-hour clock for intraday ticks, library defaults for day/month/year ticks.
const tick12 = (time, type) => (type === 3 || type === 4) && typeof time === 'number' ? hhmm12(time) : null;

// ---------- chart ----------
const chart = LightweightCharts.createChart($('#chart'), {
  autoSize: true,
  layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
  grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
  rightPriceScale: { borderColor: '#232b3b', minimumWidth: 72 },
  timeScale: { borderColor: '#232b3b', timeVisible: true, secondsVisible: false, tickMarkFormatter: tick12 },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  localization: { timeFormatter: t => fmtTime(t) },
});
let seriesRefs = {}; // key -> series
let volumeSeries = null;
const ind = DCFib.create(chart);
let hostSeries = null; // series the Donchian/Fib overlay is drawn on

// `t` is a chart time (already shifted to IST wall-clock by ist()), so no further offset here.
function fmtTime(t) {
  const date = new Date(t * 1000).toISOString().slice(0, 10);
  return state.interval === 'day' || state.interval === 'week' ? date : `${date} ${hhmm12(t)} IST`;
}

// IST shift so the time axis shows exchange time.
const ist = t => t + 19800;

function clearSeries() {
  ind.clear(); hostSeries = null;
  for (const s of Object.values(seriesRefs)) chart.removeSeries(s);
  if (volumeSeries) chart.removeSeries(volumeSeries);
  seriesRefs = {}; volumeSeries = null;
  $('#emReadout').innerHTML = ''; // energy readout (energy.js) is refilled by render()
}

// ---------- computation ----------
function compute() {
  const d = state.data || { series: {}, errors: {} };
  const available = STOCKS.map(s => s.sym).filter(s => (d.series[s] || []).length);
  const selected = available.filter(s => state.on[s] && Number(state.weights[s]) > 0);
  // Partial alignment: a candle counts once at least half the selected stocks have it, so recently
  // listed or briefly suspended stocks don't cut the basket's history (missing stocks are re-weighted).
  const aligned = Calc.align(d.series, selected, { minFrac: 0.5 });
  const startT = aligned.common[0];
  const rebased = {};
  for (const s of available) rebased[s] = startT != null ? Calc.rebase(d.series[s], startT) : [];
  const w = state.view === 'basket'
    ? Calc.normalize(state.weights, selected)
    : Object.fromEntries(selected.map(s => [s, (Number(state.weights[s]) || 0) / 100]));
  const index = Calc.chainIndex(aligned, selected, w);
  const byT = new Map(index.map(p => [p.t, p]));
  // Basket relative volume uses market-cap weights normalised over the selected stocks (both views).
  const vol = selected.length ? Calc.basketVolume(d.series, aligned, selected, Calc.normalize(state.weights, selected), state.vol.len) : [];
  return { available, selected, aligned, rebased, w, index, byT, startT, vol };
}

function render() {
  const c = compute();
  clearSeries();
  renderLegend();
  renderTable(c);
  if (!state.data) { window.__last = null; if (typeof BT !== 'undefined') BT.afterRender(null); if (typeof POS !== 'undefined') POS.attach(null); drawRsi(null); if (typeof NB !== 'undefined') NB.addOverlay(null); if (typeof EM !== 'undefined') EM.draw(null); return; }
  if (!c.available.length) return showState('No candles returned for this range and interval.');
  if (!c.selected.length) showState('Select at least one stock with a weight above 0 to build the basket.');
  else if (!c.index.length) showState('No timestamp where all selected stocks have data in this range.');
  else showState('');

  const basketTitle = SCOPE_NAME[state.scope];
  if (state.type === 'candle') {
    if (state.focus === 'BASKET') {
      const s = chart.addCandlestickSeries(candleOpts());
      s.setData(candleData(c.index));
      seriesRefs.BASKET = s; hostSeries = s;
      addBasketVolume(c);
    } else {
      const raw = c.rebased[state.focus] || [];
      const s = chart.addCandlestickSeries(candleOpts());
      s.setData(candleData(raw));
      seriesRefs[state.focus] = s; hostSeries = s;
      addVolume(raw);
    }
  } else {
    // Line view: one combined basket line (selected stocks, weight-normalized, rebased to 100);
    // the stock checkboxes choose basket members rather than drawing separate lines.
    if (c.index.length) {
      const s = chart.addLineSeries({ color: BASKET_COLOR, lineWidth: 3, title: basketTitle, priceLineVisible: false });
      s.setData(c.index.map(p => ({ time: ist(p.t), value: p.value })));
      seriesRefs.BASKET = s; hostSeries = s;
      addBasketVolume(c);
    }
  }
  if (typeof NB !== 'undefined') NB.addOverlay(c);
  addEma(c);
  if (typeof EM !== 'undefined') EM.draw(c);
  drawRsi(c);
  if (hostSeries) ind.attach(hostSeries);
  drawIndicators(c);
  chart.timeScale().fitContent();
  renderTable(c);
  renderNotes(c);
  window.__last = c;
  renderLegend();
  if (typeof BT !== 'undefined') BT.afterRender(c);
  if (typeof POS !== 'undefined') POS.attach(c);
}

// Donchian + Fibonacci overlay. Uses real OHLC highs/lows of the series being drawn:
// the selected stock's candles, or the basket's weighted OHLC (line or candle view).
function indicatorSource(c) {
  if (state.type === 'candle' && state.focus !== 'BASKET') {
    return { label: state.focus, pts: (c.rebased[state.focus] || []).map(p => ({ time: ist(p.t), h: p.h, l: p.l })) };
  }
  return { label: 'Basket', pts: c.index.map(p => ({ time: ist(p.t), h: p.h, l: p.l })) };
}
function drawIndicators(c) {
  c = c || window.__last;
  if (!c || !hostSeries) { renderIndReadout(null); return; }
  const src = indicatorSource(c);
  const latest = ind.draw(src.pts, state.ind);
  renderIndReadout(latest, src, c);
}
function renderIndReadout(latest, src) {
  const el = $('#indReadout');
  if (!state.ind.dcOn) { el.textContent = ''; return; }
  if (!latest) {
    el.innerHTML = src ? `<span class="muted">Donchian ${state.ind.length}: needs ${state.ind.length} candles, ${src.pts.length} loaded — no values yet. Load a longer range.</span>` : '';
    return;
  }
  const f = v => v.toFixed(2);
  el.innerHTML = `<b>DC ${state.ind.length} · ${esc(src.label)}</b> ` +
    `<span style="color:${DCFib.COLORS.upper}">U ${f(latest.upper)}</span> · <span style="color:${DCFib.COLORS.basis}">B ${f(latest.basis)}</span> · <span style="color:${DCFib.COLORS.lower}">L ${f(latest.lower)}</span>` +
    latest.fibs.map(x => ` · <span style="color:${x.color}">${x.ratio} ${f(x.value)}</span>`).join('');
}

// EMA overlay on the series being drawn: the basket line / basket candles, or the selected stock's candles.
// Calculated over the full loaded period from closes (past data only); null until N candles exist.
function addEma(c) {
  if (!state.ema.on || !hostSeries) return;
  const pts = state.type === 'candle' && state.focus !== 'BASKET'
    ? (c.rebased[state.focus] || []).map(p => ({ t: p.t, v: p.value }))
    : c.index.map(p => ({ t: p.t, v: p.value }));
  if (!pts.length) return;
  const e = Calc.ema(pts.map(p => p.v), state.ema.len);
  const s = chart.addLineSeries({ color: EMA_COLOR, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, title: `EMA ${state.ema.len}`, crosshairMarkerVisible: false });
  s.setData(pts.map((p, i) => (e[i] == null ? { time: ist(p.t) } : { time: ist(p.t), value: e[i] })));
  seriesRefs.EMA = s;
}

// ---------- RSI pane (separate chart under the main chart, same bars, synced time axis) ----------
const RSI_COLOR = '#b388ff';
let rsiChart = null, rsiSeries = null, rsiSyncing = false, rsiLines = [], rsiCfg = null;
function ensureRsiChart() {
  if (rsiChart) return;
  rsiChart = LightweightCharts.createChart($('#rsiChart'), {
    autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
    grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
    rightPriceScale: { borderColor: '#232b3b', minimumWidth: 72, scaleMargins: { top: 0.08, bottom: 0.08 } },
    timeScale: { borderColor: '#232b3b', visible: false },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { timeFormatter: t => fmtTime(t) },
    handleScroll: false, handleScale: false,
  });
  rsiSeries = rsiChart.addLineSeries({ color: RSI_COLOR, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true,
    autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) });
  rsiSeries.createPriceLine({ price: 50, color: '#4a5468', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted, axisLabelVisible: false, title: '' });
  // Same bar indexes as the host series, so syncing the logical range keeps candles aligned.
  chart.timeScale().subscribeVisibleLogicalRangeChange(r => {
    if (!r || rsiSyncing || $('#rsiPane').hidden) return;
    rsiSyncing = true; try { rsiChart.timeScale().setVisibleLogicalRange(r); } finally { rsiSyncing = false; }
  });
  chart.subscribeCrosshairMove(param => {
    if ($('#rsiPane').hidden || !window.__rsi) return;
    const v = param.time != null && param.point ? window.__rsi.get(param.time) : null;
    try { v != null ? rsiChart.setCrosshairPosition(v, param.time, rsiSeries) : rsiChart.clearCrosshairPosition(); } catch { /* ignore */ }
    setRsiLabel(v != null ? v : window.__rsiLast);
  });
}
function setRsiLabel(v) {
  const k = rsiCfg || { len: state.rsi.len, upper: 70, lower: 30 };
  $('#rsiLabel').innerHTML = `RSI ${k.len}${rsiCfg && rsiCfg.signals ? ' · strategy' : ''} <b style="color:${RSI_COLOR}">${v == null ? '—' : v.toFixed(2)}</b>` +
    (v == null ? '' : v > k.upper ? ' <span class="down">overbought</span>' : v < k.lower ? ' <span class="up">oversold</span>' : '');
}
function drawRsi(c) {
  const pane = $('#rsiPane');
  window.__rsi = null;
  // While the RSI strategy runs on the series on the chart, the pane follows its period and levels.
  const sv = typeof BT !== 'undefined' && BT.rsiView ? BT.rsiView() : null;
  if (!c || (!state.rsi.on && !sv) || !hostSeries) { pane.hidden = true; return; }
  rsiCfg = sv || { len: state.rsi.len, upper: 70, lower: 30 };
  const pts = state.type === 'candle' && state.focus !== 'BASKET'
    ? (c.rebased[state.focus] || []).map(p => ({ t: p.t, v: p.value }))
    : c.index.map(p => ({ t: p.t, v: p.value }));
  if (!pts.length) { pane.hidden = true; return; }
  pane.hidden = false;
  ensureRsiChart();
  const r = Calc.rsi(pts.map(p => p.v), rsiCfg.len);
  rsiSeries.setData(pts.map((p, i) => (r[i] == null ? { time: ist(p.t) } : { time: ist(p.t), value: r[i] })));
  for (const l of rsiLines) rsiSeries.removePriceLine(l);
  rsiLines = [[rsiCfg.upper, '#f0505a'], [rsiCfg.lower, '#22c38e']].map(([price, color]) => rsiSeries.createPriceLine({
    price, color, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true, title: '' }));
  const first = pts[0].t;
  rsiSeries.setMarkers(sv ? sv.signals.filter(t => t.signalT >= first).map(t => ({
    time: ist(t.signalT), position: t.side === 'short' ? 'aboveBar' : 'belowBar', shape: t.side === 'short' ? 'arrowDown' : 'arrowUp',
    color: t.side === 'short' ? '#f0505a' : '#22c38e', text: '' })).sort((a, b) => a.time - b.time) : []);
  window.__rsi = new Map(pts.map((p, i) => [ist(p.t), r[i]]));
  window.__rsiLast = r[r.length - 1];
  setRsiLabel(window.__rsiLast);
  requestAnimationFrame(() => { const lr = chart.timeScale().getVisibleLogicalRange(); if (lr) rsiChart.timeScale().setVisibleLogicalRange(lr); });
}

// Candle data for the chart; Heikin Ashi is display only (indicators, strategies and positions use real OHLC).
function candleData(pts) {
  const k = pts.map(p => ({ t: p.t, o: p.o, h: p.h, l: p.l, c: p.value }));
  return (state.ha ? Calc.heikinAshi(k) : k).map(p => ({ time: ist(p.t), open: p.o, high: p.h, low: p.l, close: p.c }));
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

// Basket volume: bar height = basket turnover (Σ close × volume, ₹); colour = volume confirmation.
// Confirmed (basket RVOL ≥ mult) bars are bright green/red by basket direction; others are grey.
function addBasketVolume(c) {
  if (!state.vol.on || !c.vol.length) return;
  volumeSeries = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  volumeSeries.setData(c.vol.map((p, i) => {
    const up = i === 0 || c.index[i].value >= c.index[i - 1].value;
    const ok = p.rvol != null && p.rvol >= state.vol.mult;
    return { time: ist(p.t), value: p.turnover, color: ok ? (up ? 'rgba(34,195,142,.9)' : 'rgba(240,80,90,.9)') : 'rgba(110,122,145,.35)' };
  }));
}
function volReadout(c) {
  const last = c && c.vol[c.vol.length - 1];
  if (!state.vol.on || !last) return '';
  const ok = last.rvol != null && last.rvol >= state.vol.mult;
  return ` <span class="muted">RVOL</span> <b class="${ok ? 'up' : ''}">${last.rvol == null ? '—' : last.rvol.toFixed(2) + '×'}</b>`;
}

function renderLegend() {
  const nOn = state.on.NIFTY !== false;
  const members = window.__last ? window.__last.selected.length : STOCKS.filter(st => state.on[st.sym] && Number(state.weights[st.sym]) > 0).length;
  const items = [
    `<label class="on"><span class="sw" style="background:${BASKET_COLOR};height:4px"></span>${esc(SCOPE_NAME[state.scope])} (${members} of ${STOCKS.length})</label>`,
    `<label class="${nOn ? 'on' : ''}" title="Actual NIFTY 50 index, rebased to 100 like the basket"><input type="checkbox" data-sym="NIFTY" ${nOn ? 'checked' : ''}><span class="sw dashed"></span>NIFTY 50</label>`,
    `<label class="${state.ema.on ? 'on' : ''}" title="Exponential moving average of the basket (or of the selected stock in candle view)"><input type="checkbox" id="emaOn" ${state.ema.on ? 'checked' : ''}><span class="sw" style="background:${EMA_COLOR}"></span>EMA</label><input type="number" id="emaLen" class="ema-len" min="2" max="1000" step="1" value="${state.ema.len}" aria-label="EMA length">`,
    `<label class="${state.rsi.on ? 'on' : ''}" title="Wilder RSI pane under the chart (basket, or the selected stock in candle view)"><input type="checkbox" id="rsiOn" ${state.rsi.on ? 'checked' : ''}><span class="sw" style="background:${RSI_COLOR}"></span>RSI</label><input type="number" id="rsiLen" class="ema-len" min="2" max="200" step="1" value="${state.rsi.len}" aria-label="RSI length">`,
    `<label class="${state.vol.on ? 'on' : ''}" title="Basket volume bars (turnover). Bright = volume confirmed: weighted relative volume ≥ the multiplier vs its own previous-N average"><input type="checkbox" id="volOn" ${state.vol.on ? 'checked' : ''}><span class="sw" style="background:#22c38e"></span>Vol confirm</label><input type="number" id="volLen" class="ema-len" min="2" max="500" step="1" value="${state.vol.len}" aria-label="Relative volume length" title="RVOL lookback (candles)"><input type="number" id="volMult" class="ema-len" min="0.5" max="10" step="0.1" value="${state.vol.mult}" aria-label="Volume confirmation multiplier" title="Confirmed when RVOL ≥ this">${volReadout(window.__last)}`,
    typeof EM !== 'undefined' ? EM.legendHtml() : '',
    '<span class="legend-sep">Members: edit in the weights table →</span>',
  ];
  $('#legend').innerHTML = items.filter(Boolean).join('');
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
  $('#sumW').textContent = `${c.selected.length} stocks`;
  const br = last ? last.value / 100 - 1 : null;
  $('#basketRet').innerHTML = br == null ? '—' : `<span class="${cls(br)}">${pct(br)}</span>`;
  $('#sumContrib').innerHTML = `<span class="${cls(sumContrib)}" title="Buy‑and‑hold approximation: weight × period return">${pct(sumContrib)}</span>`;
}

function renderNotes(c) {
  $('#viewNote').innerHTML = state.scope === 'future'
    ? `<b>Futuristic stock basket</b> — ${STOCKS.length} NSE stocks across IT, power &amp; renewables, electronics and automation; ${c.selected.length} selected, equal weight by default (edit in the table), normalized to 100%, chain‑linked from 100. Recently listed stocks join the basket from their first candle (the rest are re‑weighted until then). Theme basket chosen by you, not an index.`
    : state.scope === 'commod'
    ? `<b>Commodity basket</b> — MCX futures: ${STOCKS.map(s => esc(s.sym)).join(', ')}. ${c.selected.length} selected, equal weight by default, normalized to 100%, chain‑linked from 100. ${state.interval === 'day' || state.interval === 'week' ? `Daily history uses Kite continuous futures (front contract, rolled at expiry). All of them are back‑adjusted at each roll (${Object.entries(state.data.adjusted || {}).map(([k, n]) => `${esc(k)} ${n}`).join(', ') || 'none in range'}), so the contract switch is not a price jump and the latest prices are the current contracts'; earlier prices are scaled.` : 'Intraday uses the current front contract only, so history starts when that contract was listed.'} Contracts: ${Object.entries(state.data.contracts || {}).map(([k, v]) => `${esc(v.tradingsymbol)} (exp ${esc(v.expiry)})`).join(', ')}.`
    : `<b>F&amp;O liquidity basket</b> — top 50% of F&amp;O stocks by 63‑session average traded value; ${c.selected.length} selected, equal weight by default (edit in the table), normalized to 100%, chain‑linked from 100. Stocks without a candle in a period are left out of that period and the rest are re‑weighted.`;
  const dropped = c.aligned.dropped.length;
  const errs = Object.keys(state.data.errors || {});
  $('#dataNote').textContent = [
    `${c.aligned.common.length} aligned candles`,
    dropped ? `${dropped} timestamp(s) skipped (fewer than half the stocks had a candle)` : '',
    errs.length ? `unavailable: ${errs.join(', ')}` : '',
    ...Object.entries(state.data.warnings || {}).map(([k, m]) => `${k}: ${m}`),
    `source: Kite Connect · ${new Date(state.data.fetchedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true, day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })} IST`,
  ].filter(Boolean).join(' · ');
}

// ---------- state / banners ----------
function showState(msg) { const el = $('#chartState'); el.textContent = msg; el.classList.toggle('show', !!msg); }
function banner(kind, html) { const b = $('#banner'); if (!kind) { b.hidden = true; return; } b.className = 'banner ' + kind; b.innerHTML = html; b.hidden = false; }

function handleError(err) {
  const code = err?.code;
  const msg = esc(err?.message || 'Unknown error');
  if (code === 'LOCKED') return showGate();
  if (code === 'DISCONNECTED') { setConn(false); banner('info', 'Zerodha account not connected. Click <b>Connect Zerodha</b> to log in through Kite’s official login page.'); showState('Connect your Zerodha account to load market data. No prices are shown until real data arrives.'); }
  else if (code === 'SESSION_EXPIRED') { setConn(false, true); banner('warn', 'Your Kite session has expired (sessions end daily around 6 AM IST). Click <b>Connect Zerodha</b> to log in again.'); showState('Session expired.'); }
  else if (code === 'RATE_LIMITED') banner('warn', 'Kite rate limit reached. Wait a few seconds and press <b>Load</b> again.');
  else if (code === 'PERMISSION') banner('error', `Permission denied by Kite: ${msg}`);
  else if (code === 'NOT_CONFIGURED') (setConn(false), $('#loginBtn').hidden = true, showState('Server not configured — no market data.'), banner('error', err?.message ? msg : 'Server is missing KITE_API_KEY / KITE_API_SECRET. See README → Configure credentials.'));
  else if (code === 'BAD_INPUT') banner('warn', msg);
  else { banner('error', `Data unavailable: ${msg}`); showState('Data unavailable.'); }
}

async function api(path) {
  let res;
  try { res = await fetch(path, { cache: 'no-store' }); } catch { throw { code: 'API_ERROR', message: 'Cannot reach the dashboard server.' }; }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw json.error || { code: 'API_ERROR', message: res.status === 504 ? 'The server timed out. Try a shorter range.' : `HTTP ${res.status}` };
  return json;
}

// Password gate (deployed site): full-page sign-in; the server sets an HttpOnly cookie.
function showGate(msg) {
  $('#gate').hidden = false;
  $('#gateMsg').textContent = msg || '';
  $('#gatePass').focus();
}
$('#gateForm').addEventListener('submit', async e => {
  e.preventDefault();
  const r = await fetch('/gate/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#gatePass').value }) }).catch(() => null);
  if (r && r.ok) return location.reload();
  const j = r ? await r.json().catch(() => ({})) : {};
  $('#gatePass').value = '';
  showGate((j.error && j.error.message) || 'Cannot reach the server.');
});
$('#lockBtn').addEventListener('click', async () => {
  await fetch('/gate/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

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
  showState(days > 2000 ? 'Loading long history from Kite… this can take ~20 s (historical API is limited to 3 requests/second).' : 'Loading candles from Kite… (historical API is limited to 3 requests/second)');
  try {
    const fetchInterval = state.interval === 'week' ? 'day' : state.interval;
    const scope = state.scope;
    const d = await api(`/api/history?interval=${fetchInterval}&from=${from}&to=${to}${scope !== 'fo' ? '&basket=' + scope : ''}`);
    if (scope !== state.scope) return; // basket switched while loading
    if (scope === 'commod' && fetchInterval === 'day') backAdjustCommodities(d);
    if (state.interval === 'week') {
      for (const s of Object.keys(d.series)) d.series[s] = Calc.resampleWeekly(d.series[s]);
      if (d.benchmark && d.benchmark.candles) d.benchmark.candles = Calc.resampleWeekly(d.benchmark.candles);
    }
    setUniverse(d.symbols);
    if (d.universeStale) refreshUniverse();
    state.data = d;
    const errs = Object.entries(d.errors || {});
    if (errs.length) banner('warn', `Some data unavailable — ${errs.map(([s, m]) => `${esc(s)}: ${esc(m)}`).join('; ')}. These stocks are excluded; nothing is filled in.`);
    else banner(null);
    render();
  } catch (e) {
    if (e.code === 'UNIVERSE_BUILDING') return waitForUniverse();
    state.data = null; clearSeries(); handleError(e);
  }
}
// MCX commodities: ratio back-adjust Kite's continuous daily series, so the jump when it switches to the next
// contract is removed and the latest prices are the current contract's (see Calc.backAdjust / Calc.mcxExpiry).
function backAdjustCommodities(d) {
  d.adjusted = {};
  for (const [sym, rule] of Object.entries(Calc.mcxExpiry)) {
    const k = d.series[sym];
    if (!k || k.length < 2 || !(d.contracts && d.contracts[sym] && d.contracts[sym].continuous)) continue;
    const r = Calc.backAdjust(k, rule);
    d.series[sym] = r.candles; d.adjusted[sym] = r.rolls.length;
  }
}
// First run of the day: the server ranks ~200 F&O stocks by liquidity (~1 request each at 3/s).
async function waitForUniverse() {
  for (;;) {
    let u;
    try { u = await api('/api/universe'); } catch (e) { return handleError(e); }
    if (u.status === 'ready' && u.list && u.list.length) return loadData();
    if (u.status === 'error') { banner('error', `Could not build the F&O universe: ${esc(u.error || 'unknown error')}`); return showState('F&O universe unavailable.'); }
    const p = u.progress || {};
    showState(`Building the F&O universe: ranking ${p.total || '…'} F&O stocks by traded value (${p.done || 0} / ${p.total || '?'})… about ${Math.ceil(((p.total || 200) - (p.done || 0)) / 3)} s left.`);
    await new Promise(r => setTimeout(r, 2000));
  }
}

// Yesterday's list was used: poll /api/universe (each poll advances the rebuild on the server) until the
// new list is ready. It applies on the next Load.
let universeRefreshing = false;
async function refreshUniverse() {
  if (universeRefreshing) return;
  universeRefreshing = true;
  try {
    for (let i = 0; i < 60; i++) {
      const u = await api('/api/universe');
      if (u.status !== 'ready' || !u.refreshing) break;
      await new Promise(r => setTimeout(r, 3000));
    }
  } catch { /* the next Load reports any error */ }
  universeRefreshing = false;
}

async function refreshQuotes() {
  if (!state.connected) return;
  try { state.quotes = (await api(`/api/quote${state.scope !== 'fo' ? '?basket=' + state.scope : ''}`)).quotes; if (window.__last) renderTable(window.__last); }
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
segs('scope', v => {
  if (v === state.scope) return;
  state.scope = v; localStorage.setItem('nb.scope', v);
  state.focus = 'BASKET'; state.data = null; state.quotes = {};
  syncScopeUI(); clearSeries(); render(); loadData(); refreshQuotes();
});
function syncScopeUI() {
  const c = state.scope === 'commod';
  document.querySelectorAll('[data-scope]').forEach(b => b.classList.toggle('active', b.dataset.scope === state.scope));
  const f = state.scope === 'future';
  $('#appTitle').innerHTML = f ? 'Futuristic Stock Basket · IT, power, electronics, automation' : c ? 'Commodity Basket · MCX gold, silver, copper, zinc, aluminium, crude oil' : 'F&amp;O Liquidity Basket · top 50% by traded value';
  $('#univBadge').innerHTML = f ? '25 theme stocks' : c ? 'MCX futures' : 'Top 50% of F&amp;O';
  if ($('#energyBtns')) syncEnergyButtons();
  document.title = 'DRACO · ' + (f ? 'Futuristic Stock Basket' : c ? 'Commodity Basket' : 'F&O Liquidity Basket');
}
syncScopeUI();
document.querySelectorAll('#energyBtns [data-focus]').forEach(b => b.addEventListener('click', () => showFocus(b.dataset.focus)));
segs('interval', v => {
  state.interval = v;
  const cap = MAX_DAYS[v];
  const cur = (new Date($('#toDate').value) - new Date($('#fromDate').value)) / 864e5;
  if (cur > cap) { setRange(Math.min(cap, 30)); document.querySelectorAll('[data-range]').forEach(x => x.classList.remove('active')); }
  if (state.connected) loadData();
});
segs('range', v => { setRange(Number(v)); if (state.connected) loadData(); });
segs('type', v => { state.ha = v === 'ha'; state.type = v === 'line' ? 'line' : 'candle'; $('#focusSel').hidden = state.type !== 'candle'; render(); syncEnergyButtons(); });
$('#focusSel').innerHTML = `<option value="BASKET">Basket (approx.)</option>`;
$('#focusSel').addEventListener('change', e => { state.focus = e.target.value; render(); syncEnergyButtons(); });
// ---------- indicator settings panel ----------
function syncIndPanel() {
  const c = state.ind;
  $('#indDc').checked = c.dcOn;
  for (const id of ['#indLen', '#indLenTop']) if (document.activeElement !== $(id)) $(id).value = c.length; $('#indFib').checked = c.fibOn;
  $('#indLabels').checked = c.labels; $('#indShade').checked = c.shade;
  $('#indFibs').innerHTML = c.fibs.map((f, i) => `<label class="fibrow"><input type="checkbox" data-fib-on="${i}" ${f.on ? 'checked' : ''}>
    <span class="sw" style="background:${f.color}"></span>
    <input type="number" step="0.001" min="0" max="1" data-fib-ratio="${i}" value="${f.ratio}" aria-label="Fibonacci ratio ${i + 1}"></label>`).join('');
  $('#indToggle').classList.toggle('active', c.dcOn);
  renderLevelChips();
}
// One-click toggle buttons for each indicator level, shown under the chart.
function renderLevelChips() {
  const c = state.ind, el = $('#levelChips');
  if (!c.dcOn) { el.innerHTML = ''; return; }
  const chip = (attr, label, color, on, disabled) =>
    `<button type="button" class="chip ${on ? 'on' : ''}" ${attr} aria-pressed="${on}" ${disabled ? 'disabled' : ''}><i style="background:${color}"></i>${label}</button>`;
  el.innerHTML = '<span class="muted">Show:</span>' +
    chip('data-level="upper"', 'Upper', DCFib.COLORS.upper, c.show.upper) +
    chip('data-level="basis"', 'Basis', DCFib.COLORS.basis, c.show.basis) +
    chip('data-level="lower"', 'Lower', DCFib.COLORS.lower, c.show.lower) +
    c.fibs.map((f, i) => chip(`data-fib-chip="${i}"`, String(f.ratio), f.color, c.fibOn && f.on, !c.fibOn)).join('') +
    chip('data-level="all"', 'All', '#7d879a', false) + chip('data-level="none"', 'None', '#7d879a', false);
}
function applyInd() { save('ind', state.ind); syncIndPanel(); drawIndicators(); }
$('#indToggle').addEventListener('click', e => { e.stopPropagation(); $('#indPanel').hidden = !$('#indPanel').hidden; });
document.addEventListener('click', e => { if (!$('#indPanel').hidden && !e.target.closest('#indPanel')) $('#indPanel').hidden = true; });
$('#indPanel').addEventListener('change', e => {
  const t = e.target, c = state.ind;
  if (t.id === 'indDc') c.dcOn = t.checked;
  else if (t.id === 'indFib') c.fibOn = t.checked;
  else if (t.id === 'indLabels') c.labels = t.checked;
  else if (t.id === 'indShade') c.shade = t.checked;
  else if (t.dataset.fibOn != null) c.fibs[t.dataset.fibOn].on = t.checked;
  else if (t.dataset.fibRatio != null) { const r = Number(t.value); if (Number.isFinite(r) && r >= 0 && r <= 1) c.fibs[t.dataset.fibRatio].ratio = r; }
  else return;
  e.stopPropagation();
  applyInd();
});
// Length: update live while typing (debounced), from either the toolbar or the panel input.
let lenTimer = null;
function setLength(raw, commit) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 2000) { if (commit) syncIndPanel(); return; }
  clearTimeout(lenTimer);
  lenTimer = setTimeout(() => { state.ind.length = n; if (!state.ind.dcOn) state.ind.dcOn = true; applyInd(); }, commit ? 0 : 250);
}
for (const id of ['#indLen', '#indLenTop']) {
  $(id).addEventListener('input', e => setLength(e.target.value, false));
  $(id).addEventListener('change', e => { e.stopPropagation(); setLength(e.target.value, true); });
}
$('#levelChips').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const c = state.ind, lv = b.dataset.level;
  if (lv === 'all' || lv === 'none') {
    const v = lv === 'all';
    c.show = { upper: v, basis: v, lower: v }; c.fibs.forEach(f => (f.on = v)); if (v) c.fibOn = true;
  } else if (lv) c.show[lv] = !c.show[lv];
  else if (b.dataset.fibChip != null) c.fibs[b.dataset.fibChip].on = !c.fibs[b.dataset.fibChip].on;
  applyInd();
});
$('#indReset').addEventListener('click', () => { state.ind = DCFib.clone(DCFib.DEFAULTS); applyInd(); });
syncIndPanel();
$('#applyRange').addEventListener('click', () => { document.querySelectorAll('[data-range]').forEach(x => x.classList.remove('active')); loadData(); });

document.addEventListener('change', e => {
  if (e.target.id === 'emaOn') { state.ema.on = e.target.checked; save('ema', state.ema); render(); return; }
  if (e.target.id === 'emaLen') {
    const n = Math.round(Number(e.target.value));
    if (Number.isFinite(n) && n >= 2 && n <= 1000) { state.ema.len = n; save('ema', state.ema); render(); } else e.target.value = state.ema.len;
    return;
  }
  if (e.target.id === 'rsiOn') { state.rsi.on = e.target.checked; save('rsi', state.rsi); render(); return; }
  if (e.target.id === 'rsiLen') {
    const n = Math.round(Number(e.target.value));
    if (Number.isFinite(n) && n >= 2 && n <= 200) { state.rsi.len = n; save('rsi', state.rsi); render(); } else e.target.value = state.rsi.len;
    return;
  }
  if (e.target.id === 'volOn') { state.vol.on = e.target.checked; save('vol', state.vol); render(); return; }
  if (e.target.id === 'volLen' || e.target.id === 'volMult') {
    const isLen = e.target.id === 'volLen', n = isLen ? Math.round(Number(e.target.value)) : Number(e.target.value);
    const ok = Number.isFinite(n) && (isLen ? n >= 2 && n <= 500 : n >= 0.5 && n <= 10);
    if (ok) { state.vol[isLen ? 'len' : 'mult'] = n; save('vol', state.vol); render(); } else e.target.value = state.vol[isLen ? 'len' : 'mult'];
    return;
  }
  const sym = e.target.dataset?.sym;
  if (sym) { state.on[sym] = e.target.checked; save('onFO', state.on); render(); }
  const ws = e.target.dataset?.w;
  if (ws) {
    const v = Number(e.target.value);
    state.weights[ws] = Number.isFinite(v) && v >= 0 ? v : 0;
    save('weightsFO', state.weights); render();
  }
});
$('#allOn').addEventListener('click', () => { STOCKS.forEach(s => (state.on[s.sym] = true)); save('onFO', state.on); render(); });
$('#allOff').addEventListener('click', () => { STOCKS.forEach(s => (state.on[s.sym] = false)); save('onFO', state.on); render(); });
$('#resetW').addEventListener('click', () => { state.weights = { ...SNAPSHOT }; save('weightsFO', state.weights); render(); });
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
  if (auth && auth !== 'connected' && auth !== 'locked') banner('error', `Zerodha login did not complete (${esc(auth)}). Try again.`);
  try {
    const s = await api('/api/status');
    $('#lockBtn').hidden = !s.gate;
    if (!s.configured) return handleError({ code: 'NOT_CONFIGURED' });
    setConn(s.connected);
    if (!s.connected) return handleError({ code: 'DISCONNECTED' });
    await loadData();
    refreshQuotes();
    setInterval(refreshQuotes, 30000);
  } catch (e) { handleError(e); }
})();
