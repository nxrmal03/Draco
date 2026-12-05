/* global LightweightCharts, Strategy, RsiStrategy, state, chart, hostSeries, render, esc, STOCKS, $ */
// UI for the Donchian Fib 0.786 strategy: settings panel, chart overlays, backtest dashboard.
// The engine lives in strategy.js; indicator math in calc.js. Simulation only — no orders.
'use strict';

const BT = (() => {
  const KEY = 'nb.strategy';
  let cfg = loadCfg();
  let result = null, ctx = null, boxes = null, boxHost = null, autoShown = false;
  let eqChart = null, ddChart = null;

  function loadCfg() {
    const base = { ...Strategy.DEFAULTS, ...RsiStrategy.DEFAULTS, strategy: 'dcfib' };
    try { return { ...base, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; }
    catch { return base; }
  }
  function saveCfg() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* ignore */ } }

  const money = v => (v < 0 ? '-' : '') + '₹' + Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 0 });
  const pc = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%');
  const sgn = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const day = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
  const fmtT = t => (state.interval === 'day' || state.interval === 'week') ? day(t)
    : `${day(t)} ${hhmm12(t + 19800)}`;

  // ---------- candle confirmation (no signal from a still-forming candle) ----------
  const INTERVAL_SEC = { '5minute': 300, '15minute': 900, '60minute': 3600 };
  function candleEnd(t) {
    const close = state.scope === 'commod' ? 23.92 * 3600 : 15.5 * 3600;  // MCX ~23:55 / NSE 15:30 IST
    if (state.interval === 'day') return t + close;                    // Kite day candles are stamped 00:00 IST
    if (state.interval === 'week') {
      const dow = (new Date((t + 19800) * 1000).getUTCDay() + 6) % 7; // Mon = 0
      return t - dow * 86400 + 4 * 86400 + close;                    // Friday close
    }
    return t + (INTERVAL_SEC[state.interval] || 0);
  }

  // ---------- strategy engines ----------
  const isRsi = () => cfg.strategy === 'rsi';
  const ENGINES = {
    dcfib: { name: 'Donchian Fib 0.786 – Bullish Crossover', mod: () => Strategy },
    rsi: { name: 'RSI Momentum Breakout', mod: () => RsiStrategy },
  };
  const engine = (k = cfg.strategy) => ENGINES[k].mod();
  const onChart = () => cfg.instrument !== 'NIFTY' && state.type === 'candle' && state.focus === cfg.instrument;

  // ---------- instrument data (actual OHLC, not rebased) ----------
  function instrumentData(c) {
    if (cfg.instrument === 'BASKET') {
      const rvol = cfg.volConfirm ? Calc.basketVolume(state.data.series, c.aligned, c.selected, Calc.normalize(state.weights, c.selected), cfg.volLen).map(p => p.rvol) : undefined;
      return { candles: c.index.map(p => ({ t: p.t, o: p.o, h: p.h, l: p.l, c: p.value })), k: 1, synthetic: true, rvol };
    }
    if (cfg.instrument === 'NIFTY') {
      // Index candles: real prices, but an index is not directly tradable (synthetic signal performance).
      return { candles: (state.data.benchmark && state.data.benchmark.candles) || [], k: 1, synthetic: true };
    }
    const raw = (state.data.series[cfg.instrument] || []);
    const startBar = raw.find(x => x.t >= c.startT);
    return { candles: raw, k: startBar ? 100 / startBar.c : 1, synthetic: false };
  }

  // ---------- called by app.js after every chart render ----------
  function afterRender(c) {
    ctx = c;
    if (boxes && boxHost) { try { boxHost.detachPrimitive(boxes); } catch { /* removed */ } }
    boxes = null; boxHost = null; result = null;
    syncPanel();
    if (!cfg.enabled || !c || !state.data || !hostSeries) { $('#btDash').hidden = true; hideTip(); return; }
    // First data load with the strategy already enabled: show its instrument's candles once.
    if (!autoShown) { autoShown = true; if (cfg.instrument !== 'NIFTY' && !onChart()) { showOnChart(); return; } }
    const d = instrumentData(c);
    if (!d.candles.length) { $('#btDash').hidden = true; return; }
    const now = Date.now() / 1000;
    const N = d.candles.length;
    const opts = { rvol: d.rvol, confirmed: i => i < N - 1 || now >= candleEnd(d.candles[i].t) };
    result = engine().run(d.candles, cfg, opts);
    result.k = d.k; result.synthetic = d.synthetic; result.candles = d.candles;
    result.split = engine().runSplit(d.candles, cfg, opts);
    // The other strategy on the same data, window, capital and costs — for the comparison table.
    const other = isRsi() ? 'dcfib' : 'rsi';
    result.other = { key: other, res: engine(other).run(d.candles, cfg, opts) };
    // Overlays only when the chart is showing this instrument's candles; results/dashboard always.
    if (onChart()) drawOverlays(c);
    if (typeof drawRsi === 'function' && window.__last === c) drawRsi(c);
    renderDash();
  }

  function showOnChart() {
    if (cfg.instrument === 'NIFTY') { render(); return; }
    state.type = 'candle'; state.focus = cfg.instrument;
    document.querySelectorAll('[data-type]').forEach(b => b.classList.toggle('active', b.dataset.type === 'candle'));
    $('#focusSel').hidden = false; $('#focusSel').value = cfg.instrument;
    render();
  }

  // ---------- chart overlays ----------
  class TradeBoxes {
    constructor(items) { this.items = items; }
    attached({ chart: ch, series }) { this.ch = ch; this.s = series; }
    updateAllViews() {}
    paneViews() {
      const self = this;
      return [{
        zOrder: () => 'bottom',
        renderer: () => ({
          draw(target) {
            if (!self.s) return;
            const ts = self.ch.timeScale();
            target.useBitmapCoordinateSpace(({ context: g, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
              for (const it of self.items) {
                let x1 = ts.timeToCoordinate(it.t1), x2 = ts.timeToCoordinate(it.t2);
                if (x1 == null && x2 == null) continue;
                if (x1 == null) x1 = 0; if (x2 == null) x2 = target.bitmapSize.width / hr;
                const yE = self.s.priceToCoordinate(it.entry), yS = self.s.priceToCoordinate(it.stop), yT = self.s.priceToCoordinate(it.target);
                if (yE == null || yS == null || yT == null) continue;
                const X = x1 * hr, W = Math.max(1, (x2 - x1) * hr);
                g.fillStyle = 'rgba(240,80,90,0.16)'; g.fillRect(X, yE * vr, W, (yS - yE) * vr);
                g.fillStyle = 'rgba(34,195,142,0.14)'; g.fillRect(X, yT * vr, W, (yE - yT) * vr);
                const hl = (y, color) => { g.fillStyle = color; g.fillRect(X, Math.round(y * vr) - Math.floor(hr / 2), W, Math.max(1, Math.round(hr))); };
                hl(yE, '#3d8bfd'); hl(yS, '#f0505a'); hl(yT, '#22c38e');
              }
            });
          },
        }),
      }];
    }
  }

  function drawOverlays(c) {
    const k = result.k, first = c.startT;
    const visible = t => t >= first;
    const items = [], markers = [];
    const lastT = result.equity.length ? result.equity[result.equity.length - 1].t : null;
    for (const tr of result.trades) {
      if (!visible(tr.entryT)) continue;
      items.push({ t1: ist(tr.entryT), t2: ist(tr.exitT), entry: tr.entryPrice * k, stop: tr.stop * k, target: tr.target * k });
      const sh = tr.side === 'short';
      markers.push({ time: ist(tr.entryT), position: sh ? 'aboveBar' : 'belowBar', shape: sh ? 'arrowDown' : 'arrowUp', color: sh ? '#f0505a' : '#22c38e', id: 'e' + tr.id, text: '' });
      const tp = tr.exitReason.startsWith('Target');
      markers.push({ time: ist(tr.exitT), position: (tp !== sh) ? 'aboveBar' : 'belowBar', shape: tp ? 'circle' : 'square', color: tp ? '#22c38e' : '#f0505a', id: 'x' + tr.id, text: tp ? 'TP' : 'SL' });
    }
    if (result.open && visible(result.open.entryT)) {
      const o = result.open;
      items.push({ t1: ist(o.entryT), t2: ist(lastT), entry: o.entryPrice * k, stop: o.stop * k, target: o.target * k });
      const sh = o.side === 'short';
      markers.push({ time: ist(o.entryT), position: sh ? 'aboveBar' : 'belowBar', shape: sh ? 'arrowDown' : 'arrowUp', color: sh ? '#f0505a' : '#22c38e', id: 'open', text: 'Open' });
    }
    markers.sort((a, b) => a.time - b.time);
    hostSeries.setMarkers(markers);
    boxes = new TradeBoxes(items); boxHost = hostSeries; hostSeries.attachPrimitive(boxes);
  }
  const ist = t => t + 19800;

  // ---------- hover details on trade markers ----------
  function tradeById(id) {
    if (!result || !id) return null;
    if (id === 'open') return { open: true, ...result.open };
    const n = Number(String(id).slice(1));
    return result.trades.find(t => t.id === n) || null;
  }
  function hideTip() { const el = $('#tradeTip'); if (el) el.hidden = true; }
  chart.subscribeCrosshairMove(param => {
    const el = $('#tradeTip');
    if (!result || !param.point) return hideTip();
    let tr = tradeById(param.hoveredObjectId);
    if (!tr && param.time) {
      const t = param.time - 19800;
      tr = result.trades.find(x => x.entryT === t || x.exitT === t) || (result.open && result.open.entryT === t ? { open: true, ...result.open } : null);
    }
    if (!tr) return hideTip();
    const sig = tr.rsiAtEntry != null ? ['RSI at signal', tr.rsiAtEntry.toFixed(2)] : ['Fib at entry', tr.fibAtEntry.toFixed(2)];
    const side = tr.side ? ` · ${tr.side === 'short' ? 'Short' : 'Long'}` : '';
    const rows = tr.open
      ? [['Status', `Open (not closed)${side}`], ['Entry', `${fmtT(tr.entryT)} @ ${tr.entryPrice.toFixed(2)}`], sig,
        ['Stop / Target', `${tr.stop.toFixed(2)} / ${tr.target.toFixed(2)}`], ['Qty', tr.qty], ['Unrealized', money(tr.unrealized)]]
      : [['Trade', `#${tr.id}${side} · ${tr.exitReason}`], ['Entry', `${fmtT(tr.entryT)} @ ${tr.entryPrice.toFixed(2)}`], sig,
        ['Stop / Target', `${tr.stop.toFixed(2)} / ${tr.target.toFixed(2)}`], ['Exit', `${fmtT(tr.exitT)} @ ${tr.exitPrice.toFixed(2)}`],
        ['Qty · Held', `${tr.qty} · ${tr.bars} candles`], ['Net P&L', `<span class="${sgn(tr.net)}">${money(tr.net)} (${tr.retPct.toFixed(2)}%)</span>`]];
    el.innerHTML = `<table>${rows.map(([a, b]) => `<tr><td class="muted">${a}</td><td>${b}</td></tr>`).join('')}</table>`;
    el.hidden = false;
    const box = $('#chart').getBoundingClientRect();
    let x = param.point.x + 16; if (x + el.offsetWidth > box.width) x = param.point.x - el.offsetWidth - 16;
    el.style.left = Math.max(4, x) + 'px';
    el.style.top = (40 + Math.max(0, Math.min(param.point.y - 20, box.height - el.offsetHeight))) + 'px';
  });

  // ---------- dashboard ----------
  function renderDash() {
    const m = result.metrics, dash = $('#btDash');
    dash.hidden = false;
    const name = { BASKET: 'Basket — synthetic signal performance (not directly tradable)', NIFTY: 'NIFTY 50 index — synthetic signal performance (not directly tradable)' }[cfg.instrument] || cfg.instrument;
    $('#btTitle').textContent = `Backtest · ${ENGINES[cfg.strategy].name}`;
    $('#btSigCol').textContent = isRsi() ? 'RSI @ signal' : 'Fib @ entry';
    $('#btFoot').textContent = 'Simulated on historical candles; past results don’t predict future returns. Entries use only closed candles. ' +
      (isRsi() && cfg.execution === 'nextOpen' ? 'Next-open entries can exit on the entry candle; ' : 'Exits start the candle after entry; ') +
      'if stop and target are both touched in one candle, the stop is assumed first; gaps fill at the open. Not investment advice.';
    const span = result.equity.length ? `${day(result.equity[0].t)} → ${day(result.equity[result.equity.length - 1].t)}` : '—';
    const trend = { none: '', basisRising: ` · trend: basis rising vs ${cfg.trendLookback} candles ago`, ema: ` · trend: close > EMA ${cfg.emaLen}` }[cfg.trendFilter] || '';
    const params = isRsi()
      ? `RSI ${cfg.rsiLen} · long > ${cfg.upper} / short < ${cfg.lower} · ${({ both: 'long & short', long: 'long only', short: 'short only' })[cfg.direction]} · 1:${cfg.rsiRr} · SL ${esc(slLabel())} · entry at ${cfg.execution === 'nextOpen' ? 'next open' : 'signal close'}` +
        (result.ignored ? ` · ${result.ignored} signal(s) ignored while a position was open` : '')
      : `Donchian ${cfg.length} · Fib ${cfg.fibRatio} · 1:${cfg.rr} · SL ${esc(slLabel())}${trend}`;
    $('#btMeta').innerHTML = `${esc(name)} · ${esc(tfLabel())} · ${span} · ${params}` +
      (result.filtered ? ` · ${result.filtered} crossover(s) blocked by trend filter` : '') +
      (cfg.volConfirm ? ` · volume: RVOL ${cfg.volLen} ≥ ${cfg.volMult}×${result.volFiltered ? ` (${result.volFiltered} crossover(s) blocked)` : ''}` : '') +
      ` · costs ${cfg.brokeragePct}% brokerage + ${cfg.slippagePct}% slippage per side` +
      (result.skipped.length ? ` · ${result.skipped.length} signal(s) skipped (${[...new Set(result.skipped.map(s => s.reason))].join(', ')})` : '') +
      (result.open ? ` · <b>1 open position</b> (marked to market, not counted as a trade)` : '');
    const cards = [
      ['Initial capital', money(m.initial)], ['Final value', money(m.final)], ['Total return', pc(m.totalReturn), sgn(m.totalReturn)],
      ['CAGR', pc(m.cagr), sgn(m.cagr)], ['Total trades', m.total], ['Wins / Losses', `${m.wins} / ${m.losses}`],
      ['Win rate', m.winRate == null ? '—' : (m.winRate * 100).toFixed(1) + '%'],
      ['Profit factor', m.profitFactor == null ? '—' : m.profitFactor === Infinity ? '∞' : m.profitFactor.toFixed(2)],
      ['Max drawdown', pc(m.maxDrawdown), 'down'], ['Avg profit / trade', m.wins ? money(m.avgWin) : '—', 'up'],
      ['Avg loss / trade', m.losses ? money(m.avgLoss) : '—', 'down'], ['Actual R:R', m.actualRR == null ? '—' : '1:' + m.actualRR.toFixed(2)],
      ['Max consec. wins', m.maxConsecWins], ['Max consec. losses', m.maxConsecLosses],
    ];
    if (isRsi()) {
      const wr = v => (v == null ? '—' : (v * 100).toFixed(1) + '%');
      cards.splice(5, 0, ['Long / Short trades', `${m.longs} / ${m.shorts}`], ['Long win rate', wr(m.longWinRate)], ['Short win rate', wr(m.shortWinRate)]);
      cards.splice(3, 0, ['Net P&L', money(m.netPnl), sgn(m.netPnl)]);
      cards.push(['Avg holding', m.avgBars == null ? '—' : m.avgBars.toFixed(1) + ' candles']);
    }
    $('#btCards').innerHTML = cards.map(([a, b, c]) => `<div class="card"><div class="muted">${a}</div><div class="v ${c || ''}">${b}</div></div>`).join('');
    drawCurves(m);
    renderMonthly(m.monthly);
    renderBars('#btAnnual', m.annual.map(p => ({ label: p.key, v: p.ret * 100 })), '%');
    renderDistribution();
    renderTrades();
    renderSplit();
    renderCompare();
  }

  // ---------- RSI vs Donchian Fib comparison ----------
  function renderCompare() {
    const o = result.other; if (!o) { $('#btCmpBox').hidden = true; return; }
    $('#btCmpBox').hidden = false;
    const cols = [[cfg.strategy, result], [o.key, o.res]];
    const f = (v, fn) => (v == null ? '—' : fn(v));
    const rows = [
      ['Trades', r => r.metrics.total], ['Total return', r => `<span class="${sgn(r.metrics.totalReturn)}">${pc(r.metrics.totalReturn)}</span>`],
      ['CAGR', r => `<span class="${sgn(r.metrics.cagr)}">${pc(r.metrics.cagr)}</span>`],
      ['Win rate', r => f(r.metrics.winRate, v => (v * 100).toFixed(1) + '%')],
      ['Profit factor', r => f(r.metrics.profitFactor, v => (v === Infinity ? '∞' : v.toFixed(2)))],
      ['Max drawdown', r => `<span class="down">${pc(r.metrics.maxDrawdown)}</span>`],
      ['Open position', r => (r.open ? 'yes' : 'no')],
    ];
    $('#btCmp').innerHTML = `<table class="bt-trades"><thead><tr><th></th>${cols.map(([k]) => `<th class="num">${esc(ENGINES[k].name)}${k === cfg.strategy ? ' (selected)' : ''}</th>`).join('')}</tr></thead><tbody>` +
      rows.map(([l, fn]) => `<tr><td>${l}</td>${cols.map(([, r]) => `<td class="num">${fn(r)}</td>`).join('')}</tr>`).join('') +
      '</tbody></table><p class="fine">Each strategy uses its own settings from this panel. Switch the strategy selector to edit the other one.</p>';
  }

  // ---------- in-sample / out-of-sample comparison ----------
  function renderSplit() {
    const box = $('#btSplitBox');
    const sp = result.split;
    if (!sp) { box.hidden = true; return; }
    box.hidden = false;
    if (sp.error) { $('#btSplit').innerHTML = `<p class="muted">${esc(sp.error)}</p>`; return; }
    const span = r => r.equity.length ? `${day(r.equity[0].t)} → ${day(r.equity[r.equity.length - 1].t)}` : 'no candles';
    const rows = [
      ['Period', r => span(r)],
      ['Trades', r => r.metrics.total],
      ['Total return', r => `<span class="${sgn(r.metrics.totalReturn)}">${pc(r.metrics.totalReturn)}</span>`],
      ['CAGR', r => `<span class="${sgn(r.metrics.cagr)}">${pc(r.metrics.cagr)}</span>`],
      ['Win rate', r => r.metrics.winRate == null ? '—' : (r.metrics.winRate * 100).toFixed(1) + '%'],
      ['Profit factor', r => r.metrics.profitFactor == null ? '—' : r.metrics.profitFactor === Infinity ? '∞' : r.metrics.profitFactor.toFixed(2)],
      ['Max drawdown', r => `<span class="down">${pc(r.metrics.maxDrawdown)}</span>`],
      ['Actual R:R', r => r.metrics.actualRR == null ? '—' : '1:' + r.metrics.actualRR.toFixed(2)],
      ['Signals blocked by trend filter', r => r.filtered],
      ['Signals blocked by volume filter', r => r.volFiltered],
    ];
    const warn = sp.oos.metrics.total < 20 || sp.is.metrics.total < 20
      ? '<p class="fine">Fewer than 20 trades in a segment — too few to draw conclusions.</p>' : '';
    $('#btSplit').innerHTML = `<table class="bt-trades"><thead><tr><th></th><th class="num">In-sample (tune here)</th><th class="num">Out-of-sample (verify here)</th></tr></thead><tbody>` +
      rows.map(([label, f]) => `<tr><td>${label}</td><td class="num">${f(sp.is)}</td><td class="num">${f(sp.oos)}</td></tr>`).join('') +
      `</tbody></table>${warn}<p class="fine">Each segment is a separate run starting from the same initial capital; the out-of-sample run uses earlier candles only to warm up the indicators.</p>`;
  }

  function curveChart(el) {
    return LightweightCharts.createChart(el, {
      autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
      grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
      rightPriceScale: { borderColor: '#232b3b' }, timeScale: { borderColor: '#232b3b', minBarSpacing: 0.001, tickMarkFormatter: tick12 }, handleScroll: false, handleScale: false,
    });
  }
  let eqSeries = null, ddSeries = null;
  function drawCurves(m) {
    if (!eqChart) {
      eqChart = curveChart($('#btEquity')); ddChart = curveChart($('#btDrawdown'));
      eqSeries = eqChart.addAreaSeries({ lineColor: '#3d8bfd', topColor: 'rgba(61,139,253,.25)', bottomColor: 'rgba(61,139,253,0)', lineWidth: 2, priceLineVisible: false });
      ddSeries = ddChart.addAreaSeries({ lineColor: '#f0505a', topColor: 'rgba(240,80,90,0)', bottomColor: 'rgba(240,80,90,.3)', lineWidth: 1, priceLineVisible: false, invertFilledArea: true });
    }
    eqSeries.setData(result.equity.map(p => ({ time: ist(p.t), value: p.value })));
    ddSeries.setData(m.drawdown.map(p => ({ time: ist(p.t), value: p.value })));
    // Fit after layout: the dashboard may have just been un-hidden (zero size until the next frame).
    requestAnimationFrame(() => requestAnimationFrame(() => { eqChart.timeScale().fitContent(); ddChart.timeScale().fitContent(); }));
  }

  function renderMonthly(monthly) {
    const years = [...new Set(monthly.map(p => p.key.slice(0, 4)))];
    const map = new Map(monthly.map(p => [p.key, p.ret]));
    const cell = v => {
      if (v == null) return '<td></td>';
      const a = Math.min(1, Math.abs(v) / 0.1);
      const bg = v >= 0 ? `rgba(34,195,142,${0.12 + a * 0.5})` : `rgba(240,80,90,${0.12 + a * 0.5})`;
      return `<td style="background:${bg}">${(v * 100).toFixed(1)}</td>`;
    };
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    $('#btMonthly').innerHTML = `<table class="heat"><thead><tr><th></th>${mon.map(x => `<th>${x}</th>`).join('')}</tr></thead><tbody>` +
      years.slice().reverse().map(y => `<tr><th>${y}</th>${mon.map((_, i) => cell(map.get(`${y}-${String(i + 1).padStart(2, '0')}`))).join('')}</tr>`).join('') +
      '</tbody></table>';
  }

  function renderBars(sel, data, unit) {
    const max = Math.max(1e-9, ...data.map(d => Math.abs(d.v)));
    $(sel).innerHTML = data.length ? data.map(d => `<div class="bar-row"><span class="bl">${esc(d.label)}</span>
      <span class="bt"><span class="b ${d.v >= 0 ? 'pos' : 'neg'}" style="width:${(Math.abs(d.v) / max) * 100}%"></span></span>
      <span class="bv ${sgn(d.v)}">${unit === '%' ? d.v.toFixed(1) + '%' : d.v}</span></div>`).join('') : '<p class="muted">No data</p>';
  }

  function renderDistribution() {
    // Histogram of trade results in R-multiples (net P&L / initial risk).
    const bins = [[-Infinity, -1.5, '< -1.5R'], [-1.5, -0.5, '-1.5…-0.5R'], [-0.5, 0.5, '-0.5…0.5R'], [0.5, 1.5, '0.5…1.5R'], [1.5, 2.5, '1.5…2.5R'], [2.5, Infinity, '> 2.5R']];
    const counts = bins.map(([a, b, label]) => ({ label, v: result.trades.filter(t => t.rMultiple >= a && t.rMultiple < b).length, neg: b <= 0.5 && a < -0.5 }));
    const max = Math.max(1, ...counts.map(c => c.v));
    $('#btDist').innerHTML = counts.map(c => `<div class="bar-row"><span class="bl">${c.label}</span>
      <span class="bt"><span class="b ${c.label.startsWith('<') || c.label.startsWith('-1.5') ? 'neg' : c.label.startsWith('-0.5') ? 'flat' : 'pos'}" style="width:${(c.v / max) * 100}%"></span></span>
      <span class="bv">${c.v}</span></div>`).join('');
  }

  function renderTrades() {
    const rows = result.trades.slice().reverse().map(t => `<tr>
      <td>${t.id}</td><td class="${t.side === 'short' ? 'down' : 'up'}">${t.side === 'short' ? 'Short' : 'Long'}</td><td>${fmtT(t.entryT)}</td><td class="num">${t.entryPrice.toFixed(2)}</td><td class="num">${(t.rsiAtEntry ?? t.fibAtEntry).toFixed(2)}</td>
      <td class="num">${t.stop.toFixed(2)}</td><td class="num">${t.target.toFixed(2)}</td><td>${fmtT(t.exitT)}</td><td class="num">${t.exitPrice.toFixed(2)}</td>
      <td class="num">${t.bars}</td><td class="num">${t.qty}</td><td class="num ${sgn(t.net)}">${money(t.net)}</td><td class="num ${sgn(t.net)}">${t.retPct.toFixed(2)}%</td><td>${esc(t.exitReason)}</td></tr>`);
    $('#btTrades tbody').innerHTML = rows.join('') || '<tr><td colspan="14" class="muted">No completed trades in this window.</td></tr>';
  }

  function exportCSV() {
    if (!result) return;
    const blob = new Blob([engine().toCSV(result.trades, fmtT)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = isRsi() ? `rsi-breakout-${cfg.rsiLen}-${cfg.instrument}-${state.interval}.csv` : `donchian-fib-${cfg.fibRatio}-${cfg.instrument}-${state.interval}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- settings panel ----------
  const tfLabel = () => ({ '5minute': '5m', '15minute': '15m', '60minute': '1H', day: '1D', week: '1W' }[state.interval] || state.interval);
  const slLabel = () => (isRsi()
    ? ({ signal: 'signal candle low/high', atr: `${cfg.atrMult}×ATR(${cfg.atrLen})`, fixed: `${cfg.rsiSlPct}%` }[cfg.rsiSl])
    : { signalLow: 'signal low', donchianLower: 'Donchian lower', fixedPct: `${cfg.slPct}%`, atr: `${cfg.atrMult}×ATR(${cfg.atrLen})` }[cfg.slMethod]);

  function syncPanel() {
    const p = $('#stPanel');
    for (const el of p.querySelectorAll('[data-k]')) {
      if (document.activeElement === el) continue;
      const v = cfg[el.dataset.k];
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    }
    $('#stTf').value = state.interval;
    $('#stSlPctRow').hidden = cfg.slMethod !== 'fixedPct';
    $('#stAtrRow').hidden = cfg.slMethod !== 'atr';
    $('#stTrendLbRow').hidden = cfg.trendFilter !== 'basisRising';
    $('#stEmaRow').hidden = cfg.trendFilter !== 'ema';
    $('#stVolRow').hidden = !cfg.volConfirm;
    p.querySelector('.st-rsi').hidden = !isRsi(); p.querySelector('.st-dc').hidden = isRsi();
    $('#stRsiSlPctRow').hidden = cfg.rsiSl !== 'fixed';
    $('#stRsiAtrRow').hidden = cfg.rsiSl !== 'atr';
    $('#stTitle').textContent = ENGINES[cfg.strategy].name;
    $('#stToggle').classList.toggle('active', cfg.enabled);
  }

  function refreshInstruments() {
    $('#stInstrument').innerHTML = `<option value="BASKET">Basket combined (synthetic)</option>` + STOCKS.map(s => `<option value="${esc(s.sym)}">${esc(s.sym)}</option>`).join('') +
      '<option value="NIFTY">NIFTY 50 index (synthetic)</option>';
    if (STOCKS.length && cfg.instrument !== 'BASKET' && cfg.instrument !== 'NIFTY' && !STOCKS.some(s => s.sym === cfg.instrument)) { cfg.instrument = 'BASKET'; saveCfg(); }
    $('#stInstrument').value = cfg.instrument;
  }

  function rerun() { saveCfg(); afterRender(ctx); }

  function init() {
    refreshInstruments();
    $('#stToggle').addEventListener('click', e => { e.stopPropagation(); $('#stPanel').hidden = !$('#stPanel').hidden; $('#indPanel').hidden = true; });
    document.addEventListener('click', e => { if (!$('#stPanel').hidden && !e.target.closest('#stPanel')) $('#stPanel').hidden = true; });
    $('#stPanel').addEventListener('change', e => {
      const el = e.target;
      e.stopPropagation();
      if (el.id === 'stTf') { const b = document.querySelector(`[data-interval="${el.value}"]`); if (b) b.click(); return; }
      const key = el.dataset.k; if (!key) return;
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (el.type === 'number') {
        v = Number(v);
        const min = el.min === '' ? -Infinity : Number(el.min), max = el.max === '' ? Infinity : Number(el.max);
        if (!Number.isFinite(v) || v < min || v > max) { syncPanel(); return; }
        if (el.step === '1') v = Math.round(v);
      }
      cfg[key] = v;
      if (key === 'enabled' || key === 'instrument' || key === 'strategy') { saveCfg(); if (cfg.enabled) showOnChart(); else afterRender(ctx); return; }
      rerun();
    });
    $('#stReset').addEventListener('click', () => { const en = cfg.enabled, ins = cfg.instrument; cfg = { ...Strategy.DEFAULTS, ...RsiStrategy.DEFAULTS, strategy: cfg.strategy, enabled: en, instrument: ins }; rerun(); });
    $('#btCsv').addEventListener('click', exportCSV);
    // 70/30 split of the current backtest window (by candle count), using loaded data.
    $('#stSplit70').addEventListener('click', e => {
      e.stopPropagation();
      if (!ctx || !state.data) return;
      const cs = instrumentData(ctx).candles.filter(k => (!cfg.from || day(k.t) >= cfg.from) && (!cfg.to || day(k.t) <= cfg.to));
      if (cs.length < 10) return;
      cfg.splitDate = day(cs[Math.floor(cs.length * 0.7)].t);
      rerun();
    });
    $('#stSplitOff').addEventListener('click', e => { e.stopPropagation(); cfg.splitDate = ''; rerun(); });
    syncPanel();
  }

  /** RSI pane settings while the RSI strategy is running on the series shown on the chart. */
  function rsiView() {
    return cfg.enabled && isRsi() && onChart() ? { len: cfg.rsiLen, upper: cfg.upper, lower: cfg.lower, signals: result ? result.trades.concat(result.open ? [result.open] : []) : [] } : null;
  }

  return { init, afterRender, rsiView, refreshInstruments, get result() { return result; }, get cfg() { return cfg; } };
})();
BT.init();
if (window.__last !== undefined) BT.afterRender(window.__last);
