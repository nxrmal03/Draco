/* global LightweightCharts, Calc, state, chart, seriesRefs, STOCKS, esc, $ */
// NIFTY 50 benchmark: base-100 overlay (same rebasing as the stocks), comparison analytics,
// divergence and rolling-correlation panels. Display/analysis only — no trading signals.
'use strict';

const NB = (() => {
  const COLOR = '#ff4d5a'; // red
  const KEY = 'nb.bench';
  let cfg = { window: 20, threshold: 5 };
  try { cfg = { ...cfg, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; } catch { /* ignore */ }
  const saveCfg = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* ignore */ } };

  let cmp = null;            // last comparison result
  let divChart = null, divSeries = null, corrChart = null, corrSeries = null, thLines = [];
  const ist = t => t + 19800;
  const shown = () => state.on.NIFTY !== false;
  const pc = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%');
  const pp = v => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + ' pp');
  const sgn = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const f2 = v => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2));
  const day = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);

  /**
   * Build the comparison from the already-computed chart data `c` (app.js compute()).
   * Uses the full loaded period, so values never change on zoom/pan.
   */
  function compute(c) {
    const bm = state.data && state.data.benchmark;
    if (!bm) return { error: 'No NIFTY 50 data in this response (restart the server after updating).' };
    if (bm.error) return { error: `NIFTY 50 unavailable: ${bm.error}` };
    if (!bm.candles.length) return { error: 'NIFTY 50 returned no candles for this range.' };
    if (c.startT == null || !c.selected.length) return { error: 'Select at least one stock to compare.' };

    const nMap = new Map(bm.candles.map(k => [k.t, k]));
    // Rebase NIFTY at the same start candle as the stocks; if NIFTY has no candle there, use its next one.
    const nFrom = bm.candles.filter(k => k.t >= c.startT);
    if (!nFrom.length) return { error: 'NIFTY 50 has no candles after the chart start.' };
    const nBase = nFrom[0].c;
    const baseMismatch = nFrom[0].t !== c.startT;
    const nifty = nFrom.map(k => ({ t: k.t, close: k.c, value: (k.c / nBase) * 100 }));
    const nVal = new Map(nifty.map(p => [p.t, p]));

    // F&O basket = weight-normalized basket (always the basket definition, independent of the view toggle).
    const basket = Calc.chainIndex(c.aligned, c.selected, Calc.normalize(state.weights, c.selected));
    // Common valid timestamps for basket vs NIFTY.
    const common = basket.filter(p => nVal.has(p.t));
    const missingNifty = basket.length - common.length;
    const bVals = common.map(p => p.value), nVals = common.map(p => nVal.get(p.t).value);
    const rB = Calc.returns(bVals), rN = Calc.returns(nVals);
    const divergence = common.map((p, i) => ({ t: p.t, value: bVals[i] - nVals[i] }));
    const rolling = Calc.rollingCorrelation(rB, rN, cfg.window).map((v, i) => ({ t: common[i + 1].t, value: v }));

    // Per-stock: correlation of period returns on timestamps where both the stock and NIFTY have candles.
    const stocks = c.selected.map(sym => {
      const reb = c.rebased[sym] || [];
      const pts = reb.filter(p => nVal.has(p.t));
      const sR = Calc.returns(pts.map(p => p.close)), nR = Calc.returns(pts.map(p => nMap.get(p.t).c));
      const last = pts[pts.length - 1];
      return { sym, map: new Map(reb.map(p => [p.t, p])), ret: last ? last.value / 100 - 1 : null, corr: Calc.pearson(sR, nR), n: sR.length };
    });

    const lastN = nifty[nifty.length - 1], lastB = common[common.length - 1];
    return {
      nifty, nVal, common, divergence, rolling, stocks, baseMismatch, missingNifty,
      bMap: new Map(common.map(p => [p.t, p])),
      niftyRet: lastN.value / 100 - 1,
      basketRet: lastB ? lastB.value / 100 - 1 : null,
      basketCorr: Calc.pearson(rB, rN),
      agreement: Calc.directionalAgreement(rB, rN),
      nReturns: rB.length,
      lastT: lastB ? lastB.t : lastN.t,
    };
  }

  // ---------- main chart overlay (called by app.js render) ----------
  function addOverlay(c) {
    cmp = c ? compute(c) : null;
    if (cmp && !cmp.error && shown()) {
      const s = chart.addLineSeries({
        color: COLOR, lineWidth: 3, lineStyle: LightweightCharts.LineStyle.Solid,
        title: 'NIFTY 50', priceLineVisible: false, lastValueVisible: true, crosshairMarkerRadius: 3,
      });
      s.setData(cmp.nifty.map(p => ({ time: ist(p.t), value: p.value })));
      seriesRefs.NIFTY = s; // removed with the other series on the next render
    }
    renderPanel();
    if (typeof RotUI !== 'undefined') RotUI.update(cmp);
  }

  // ---------- comparison panel ----------
  function renderPanel(atT) {
    const box = $('#cmpBox');
    if (!cmp) { box.hidden = true; return; }
    box.hidden = false;
    if (cmp.error) {
      $('#cmpBody').innerHTML = `<p class="muted">${esc(cmp.error)}</p>`;
      $('#cmpCards').innerHTML = ''; $('#cmpCharts').hidden = true;
      return;
    }
    $('#cmpCharts').hidden = false;
    const t = atT != null && cmp.nVal.has(atT) ? atT : cmp.lastT;
    const n = cmp.nVal.get(t), b = cmp.bMap.get(t);
    $('#cmpAt').textContent = `${atT != null && t === atT ? 'At cursor' : 'Latest'} · ${day(t)}`;
    const rows = [
      `<tr class="bench"><td><span class="sw" style="background:${COLOR}"></span> NIFTY 50</td><td class="num">${n ? n.close.toFixed(2) : '—'}</td><td class="num">${n ? f2(n.value) : '—'}</td>
        <td class="num ${sgn(cmp.niftyRet)}">${pc(cmp.niftyRet)}</td><td class="num">—</td><td class="num">1.00</td></tr>`,
      ...cmp.stocks.map(s => {
        const st = STOCKS.find(x => x.sym === s.sym), p = s.map.get(t);
        const rel = s.ret == null ? null : (s.ret - cmp.niftyRet) * 100;
        return `<tr><td><span class="sw" style="background:${st.color}"></span> ${esc(s.sym)}</td><td class="num">${p ? p.close.toFixed(2) : '<span class="muted">no candle</span>'}</td>
          <td class="num">${p ? f2(p.value) : '—'}</td><td class="num ${sgn(s.ret)}">${pc(s.ret)}</td><td class="num ${sgn(rel)}">${pp(rel)}</td><td class="num">${f2(s.corr)}</td></tr>`;
      }),
      (() => {
        const rel = cmp.basketRet == null ? null : (cmp.basketRet - cmp.niftyRet) * 100;
        return `<tr class="combo"><td><span class="sw" style="background:#00d47e"></span> F&O basket</td><td class="num">—</td><td class="num">${b ? f2(b.value) : '—'}</td>
          <td class="num ${sgn(cmp.basketRet)}">${pc(cmp.basketRet)}</td><td class="num ${sgn(rel)}">${pp(rel)}</td><td class="num">${f2(cmp.basketCorr)}</td></tr>`;
      })(),
    ];
    $('#cmpBody').innerHTML = `<table class="bt-trades cmp-table"><thead><tr><th></th><th class="num">Price</th><th class="num">Rebased (=100 at start)</th>
      <th class="num">Return (period)</th><th class="num">vs NIFTY</th><th class="num">Corr. w/ NIFTY</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;

    const lastDiv = cmp.divergence[cmp.divergence.length - 1];
    const divAt = cmp.divergence.find(d => d.t === t) || lastDiv;
    const rc = cmp.rolling.filter(r => r.value != null);
    const rcAt = cmp.rolling.find(r => r.t === t) || rc[rc.length - 1];
    const beyond = cmp.divergence.filter(d => Math.abs(d.value) >= cfg.threshold).length;
    const cards = [
      ['Divergence (F&O basket − NIFTY)', divAt ? `<span class="${sgn(divAt.value)}">${divAt.value >= 0 ? '+' : ''}${divAt.value.toFixed(2)}</span>` : '—'],
      [`Rolling corr. (${cfg.window})`, rcAt && rcAt.value != null ? rcAt.value.toFixed(2) : '—'],
      ['Directional agreement', cmp.agreement == null ? '—' : (cmp.agreement * 100).toFixed(1) + '%'],
      [`Beyond ±${cfg.threshold}`, `${beyond} / ${cmp.divergence.length} candles`],
    ];
    $('#cmpCards').innerHTML = cards.map(([a, v]) => `<div class="card"><div class="muted">${a}</div><div class="v">${v}</div></div>`).join('');
    $('#cmpNote').textContent = [
      `Correlations use period returns on common timestamps (${cmp.nReturns} returns for F&O basket vs NIFTY).`,
      cmp.missingNifty ? `${cmp.missingNifty} basket candle(s) without a NIFTY candle were excluded.` : '',
      cmp.baseMismatch ? 'NIFTY had no candle on the stocks’ start date, so it is rebased on its next candle.' : '',
    ].filter(Boolean).join(' ');
    if (atT == null) drawPanes();
  }

  // ---------- divergence + rolling-correlation panes ----------
  function paneChart(el) {
    return LightweightCharts.createChart(el, {
      autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
      grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
      rightPriceScale: { borderColor: '#232b3b' }, timeScale: { borderColor: '#232b3b', minBarSpacing: 0.001, visible: true, tickMarkFormatter: tick12 },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      handleScroll: false, handleScale: false,
    });
  }
  function drawPanes() {
    if (!divChart) {
      divChart = paneChart($('#cmpDiv')); corrChart = paneChart($('#cmpCorr'));
      divSeries = divChart.addBaselineSeries({
        baseValue: { type: 'price', price: 0 }, lineWidth: 1, priceLineVisible: false,
        topLineColor: '#22c38e', topFillColor1: 'rgba(34,195,142,.35)', topFillColor2: 'rgba(34,195,142,.05)',
        bottomLineColor: '#f0505a', bottomFillColor1: 'rgba(240,80,90,.05)', bottomFillColor2: 'rgba(240,80,90,.35)',
      });
      divSeries.createPriceLine({ price: 0, color: '#7d879a', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Solid, axisLabelVisible: false, title: '0' });
      corrSeries = corrChart.addLineSeries({ color: '#3d8bfd', lineWidth: 1.5, priceLineVisible: false, autoscaleInfoProvider: () => ({ priceRange: { minValue: -1, maxValue: 1 } }) });
      corrSeries.createPriceLine({ price: 0, color: '#7d879a', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted, axisLabelVisible: false });
      // Keep the panes on the same time window as the main chart.
      chart.timeScale().subscribeVisibleTimeRangeChange(r => {
        if (!r) return;
        for (const ch of [divChart, corrChart]) { try { ch.timeScale().setVisibleRange(r); } catch { /* range outside data */ } }
      });
    }
    divSeries.setData(cmp.divergence.map(p => ({ time: ist(p.t), value: p.value })));
    corrSeries.setData(cmp.rolling.map(p => (p.value == null ? { time: ist(p.t) } : { time: ist(p.t), value: p.value })));
    for (const l of thLines) divSeries.removePriceLine(l);
    thLines = [cfg.threshold, -cfg.threshold].map(v => divSeries.createPriceLine({
      price: v, color: v > 0 ? '#22c38e' : '#f0505a', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true, title: v > 0 ? '+th' : '−th',
    }));
    requestAnimationFrame(() => {
      const r = chart.timeScale().getVisibleRange();
      for (const ch of [divChart, corrChart]) { try { r ? ch.timeScale().setVisibleRange(r) : ch.timeScale().fitContent(); } catch { ch.timeScale().fitContent(); } }
    });
  }

  // Synchronized crosshair: main chart drives the panel values and the panes' crosshair.
  chart.subscribeCrosshairMove(param => {
    if (!cmp || cmp.error) return;
    const t = param.time != null && param.point ? param.time - 19800 : null;
    renderPanel(t);
    if (!divChart) return;
    const d = t != null && cmp.divergence.find(x => x.t === t);
    const r = t != null && cmp.rolling.find(x => x.t === t && x.value != null);
    try {
      d ? divChart.setCrosshairPosition(d.value, param.time, divSeries) : divChart.clearCrosshairPosition();
      r ? corrChart.setCrosshairPosition(r.value, param.time, corrSeries) : corrChart.clearCrosshairPosition();
    } catch { /* older API */ }
  });

  function init() {
    $('#cmpWindow').value = cfg.window; $('#cmpTh').value = cfg.threshold;
    $('#cmpWindow').addEventListener('change', e => {
      const n = Math.round(Number(e.target.value));
      if (Number.isFinite(n) && n >= 3 && n <= 500) { cfg.window = n; saveCfg(); if (window.__last) addOverlayRefresh(); } else e.target.value = cfg.window;
    });
    $('#cmpTh').addEventListener('change', e => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v > 0 && v <= 1000) { cfg.threshold = v; saveCfg(); if (cmp && !cmp.error) renderPanel(); } else e.target.value = cfg.threshold;
    });
  }
  // Recompute analytics without touching the main chart series.
  function addOverlayRefresh() { const s = seriesRefs.NIFTY; cmp = compute(window.__last); if (s && !cmp.error) s.setData(cmp.nifty.map(p => ({ time: ist(p.t), value: p.value }))); renderPanel(); }

  return { init, addOverlay, get result() { return cmp; }, COLOR };
})();
NB.init();
