/* global LightweightCharts, Rotation, state, esc, $ */
// Rotation backtest panel: settings, comparison vs buy & hold, equity + ratio charts.
// Fed by NB (benchmark.js) with the aligned basket/NIFTY data. Simulation only.
'use strict';

const RotUI = (() => {
  const KEY = 'nb.rotation';
  let cfg = { ...Rotation.DEFAULTS };
  try { cfg = { ...cfg, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }; } catch { /* ignore */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch { /* ignore */ } };

  let data = null, res = null;
  let eqChart = null, eqS = {}, raChart = null, raS = {};
  const ist = t => t + 19800;
  const day = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
  const pc = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%');
  const sgn = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
  const COL = { rot: '#3d8bfd', bhBasket: '#00d47e', bhNifty: '#ff4d5a' };

  /** Called by benchmark.js with the comparison result (or null / error). */
  function update(cmp) {
    const box = $('#rotBox');
    if (!cmp || cmp.error || !cmp.common || cmp.common.length < 3) {
      data = null; box.hidden = !cmp;
      if (cmp) $('#rotBody').innerHTML = `<p class="muted">${esc(cmp.error || 'Not enough aligned data.')}</p>`;
      $('#rotCharts').hidden = true;
      return;
    }
    box.hidden = false;
    data = {
      t: cmp.common.map(p => p.t),
      basket: cmp.common.map(p => p.value),
      nifty: cmp.common.map(p => cmp.nVal.get(p.t).value),
    };
    recompute();
  }

  function recompute() {
    syncInputs();
    if (!data) return;
    res = Rotation.run(data, cfg, state.interval);
    if (!res.ok) {
      $('#rotBody').innerHTML = `<p class="muted">${esc(res.reason)} Load a longer range or lower the SMA length.</p>`;
      $('#rotCharts').hidden = true; $('#rotNow').textContent = '';
      return;
    }
    const other = cfg.otherwise === 'cash' ? 'Cash' : 'NIFTY 50';
    $('#rotNow').innerHTML = `Latest signal (${day(data.t[data.t.length - 1])}): <b class="${res.current === 1 ? 'up' : 'down'}">${res.current === 1 ? 'Top‑3 basket leading → basket' : `NIFTY leading → ${other}`}</b>` +
      ` <span class="muted">(acts at the next close)</span>`;
    const table = (blk, title) => {
      const rows = [
        ['Total return', s => `<span class="${sgn(s.total)}">${pc(s.total)}</span>`],
        ['CAGR', s => `<span class="${sgn(s.cagr)}">${pc(s.cagr)}</span>`],
        ['Max drawdown', s => `<span class="down">${pc(s.maxDD)}</span>`],
        ['Volatility (ann.)', s => pc(s.vol, 1).replace('+', '')],
        ['Sharpe (rf = 0)', s => (s.sharpe == null ? '—' : s.sharpe.toFixed(2))],
      ];
      return `<div class="rot-tbl"><h3>${title}</h3><table class="bt-trades"><thead><tr><th></th>
        <th class="num" style="color:${COL.rot}">Rotation</th><th class="num" style="color:${COL.bhBasket}">Buy &amp; hold basket</th><th class="num" style="color:${COL.bhNifty}">Buy &amp; hold NIFTY</th></tr></thead><tbody>` +
        rows.map(([l, f]) => `<tr><td>${l}</td><td class="num">${f(blk.rot)}</td><td class="num">${f(blk.bhBasket)}</td><td class="num">${f(blk.bhNifty)}</td></tr>`).join('') +
        `<tr><td>Switches</td><td class="num">${blk.rot.switches}</td><td class="num">—</td><td class="num">—</td></tr>` +
        `<tr><td>Time in basket</td><td class="num">${blk.rot.timeInBasket == null ? '—' : (blk.rot.timeInBasket * 100).toFixed(0) + '%'}</td><td class="num">100%</td><td class="num">0%</td></tr>` +
        '</tbody></table></div>';
    };
    const r = res.full;
    const span = `${day(res.curves.rot[0].t)} → ${day(res.curves.rot[res.curves.rot.length - 1].t)}`;
    let html = table(r, `Full period · ${span}`);
    if (res.split) {
      html += table(res.split.is, `In-sample (tune here) · ${res.split.is.from || '—'} → ${res.split.is.to || '—'}`);
      html += table(res.split.oos, `Out-of-sample (verify here) · ${res.split.oos.from || '—'} → ${res.split.oos.to || '—'}`);
    }
    const beats = r.rot.total > r.bhBasket.total && r.rot.total > r.bhNifty.total;
    html += `<p class="fine">${beats ? 'Rotation beat both buy &amp; hold benchmarks over the full period' : 'Rotation did <b>not</b> beat both buy &amp; hold benchmarks over the full period'}` +
      `${res.split ? ' — judge it on the out-of-sample table.' : '. Set a split date to check it on unseen data.'}</p>`;
    $('#rotBody').innerHTML = html;
    drawCharts();
  }

  function mk(el, log) {
    return LightweightCharts.createChart(el, {
      autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#7d879a', fontSize: 11 },
      grid: { vertLines: { color: '#1a2130' }, horzLines: { color: '#1a2130' } },
      rightPriceScale: { borderColor: '#232b3b', mode: log ? LightweightCharts.PriceScaleMode.Logarithmic : LightweightCharts.PriceScaleMode.Normal },
      timeScale: { borderColor: '#232b3b', minBarSpacing: 0.001, tickMarkFormatter: tick12 }, handleScroll: false, handleScale: false,
    });
  }
  function drawCharts() {
    $('#rotCharts').hidden = false;
    if (!eqChart) {
      eqChart = mk($('#rotEq'), true); raChart = mk($('#rotRatio'), false);
      for (const k of ['bhNifty', 'bhBasket', 'rot']) eqS[k] = eqChart.addLineSeries({ color: COL[k], lineWidth: k === 'rot' ? 2 : 1.5, priceLineVisible: false });
      raS.ratio = raChart.addLineSeries({ color: '#c9d1e0', lineWidth: 1.5, priceLineVisible: false, title: 'Basket ÷ NIFTY' });
      raS.sma = raChart.addLineSeries({ color: '#ff9f43', lineWidth: 1.5, priceLineVisible: false, title: 'SMA' });
    }
    for (const k of Object.keys(eqS)) eqS[k].setData(res.curves[k].map(p => ({ time: ist(p.t), value: p.value * 100 })));
    raS.ratio.setData(data.t.map((t, i) => ({ time: ist(t), value: res.ratio[i] })));
    raS.sma.setData(data.t.map((t, i) => (res.sma[i] == null ? { time: ist(t) } : { time: ist(t), value: res.sma[i] })));
    raS.ratio.setMarkers(res.switches.map(s => ({
      time: ist(s.t), position: s.to === 'basket' ? 'belowBar' : 'aboveBar', shape: s.to === 'basket' ? 'arrowUp' : 'arrowDown',
      color: s.to === 'basket' ? '#00d47e' : '#ff4d5a', text: '',
    })));
    requestAnimationFrame(() => requestAnimationFrame(() => { eqChart.timeScale().fitContent(); raChart.timeScale().fitContent(); }));
  }

  function syncInputs() {
    for (const el of document.querySelectorAll('#rotBox [data-r]')) {
      if (document.activeElement === el) continue;
      el.value = cfg[el.dataset.r];
    }
  }

  function init() {
    $('#rotBox').addEventListener('change', e => {
      const el = e.target, k = el.dataset.r;
      if (!k) return;
      let v = el.value;
      if (el.type === 'number') {
        v = Number(v);
        if (!Number.isFinite(v) || v < Number(el.min) || v > Number(el.max)) { syncInputs(); return; }
        if (el.step === '1') v = Math.round(v);
      }
      cfg[k] = v; save(); recompute();
    });
    $('#rotSplit70').addEventListener('click', () => { if (!data) return; cfg.splitDate = day(data.t[Math.floor(data.t.length * 0.7)]); save(); recompute(); });
    $('#rotSplitOff').addEventListener('click', () => { cfg.splitDate = ''; save(); recompute(); });
    $('#rotReset').addEventListener('click', () => { cfg = { ...Rotation.DEFAULTS }; save(); recompute(); });
    syncInputs();
  }

  return { init, update, get result() { return res; }, get cfg() { return cfg; } };
})();
RotUI.init();
if (typeof NB !== 'undefined' && NB.result) RotUI.update(NB.result);
