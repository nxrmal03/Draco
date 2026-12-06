/* global LightweightCharts, Calc, state, hostSeries, seriesRefs, chart, render, load, save, hhmm12, $ */
// Crude oil / natural gas charts (commodity basket): expected-move band from past session volatility,
// plus US-hours shading and EIA weekly report markers on intraday candles. Chart drawing only — no signals or orders.
'use strict';

const EM = (() => {
  const SYMS = {
    NATURALGAS: { eia: 'gas', eiaName: 'EIA gas storage report', roll: Calc.ngExpiry },
    CRUDEOIL: { eia: 'oil', eiaName: 'EIA petroleum status report', roll: Calc.crudeExpiry },
  };
  const STEP = { '5minute': 300, '15minute': 900, '60minute': 3600 };
  const COLOR = '#4dabf7', EIA_COLOR = '#ffb84d';
  const cfg = load('em', { on: true, len: 20, k: 1, sess: true });
  const ist = t => t + 19800;
  const active = () => state.scope === 'commod' && state.type === 'candle' && !!SYMS[state.focus];
  const rs = v => '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: v < 1000 ? 1 : 0, maximumFractionDigits: v < 1000 ? 1 : 0 });
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const istLabel = t => { const d = new Date(ist(t) * 1000); return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}, ${hhmm12(ist(t))} IST`; };

  // US morning 7:30–11:30 AM Eastern: US data (8:30), NYMEX open (9:00), EIA (10:30). Measured on MCX natural gas
  // 60-minute candles (Aug–Dec 2026), hourly moves in this window were about 2× the Indian morning hours.
  const usWindow = date => [Calc.etToUnix(date, 7, 30), Calc.etToUnix(date, 11, 30)];

  // ---------- drawing primitive: shaded US hours + dashed EIA lines, behind the candles ----------
  class Marks {
    constructor(windows, events) { this.w = windows; this.e = events; }
    attached({ chart: ch, series }) { this.ch = ch; this.s = series; }
    detached() { this.s = null; }
    updateAllViews() {}
    paneViews() {
      const self = this;
      return [{ zOrder: () => 'bottom', renderer: () => ({ draw(target) { if (self.s) self.paint(target); } }) }];
    }
    paint(target) {
      const ts = this.ch.timeScale(), half = ts.options().barSpacing / 2;
      target.useMediaCoordinateSpace(({ context: g, mediaSize }) => {
        g.fillStyle = 'rgba(77,171,247,0.08)';
        for (const [a, b] of this.w) {
          const x1 = ts.timeToCoordinate(a), x2 = ts.timeToCoordinate(b);
          if (x1 != null && x2 != null) g.fillRect(x1 - half, 0, x2 - x1 + 2 * half, mediaSize.height);
        }
        g.strokeStyle = 'rgba(255,184,77,0.75)'; g.fillStyle = EIA_COLOR; g.setLineDash([4, 3]);
        g.font = '10px -apple-system, Segoe UI, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'top';
        for (const t of this.e) {
          const x = ts.timeToCoordinate(t); if (x == null) continue;
          const xx = Math.round(x) + 0.5;
          g.beginPath(); g.moveTo(xx, 14); g.lineTo(xx, mediaSize.height); g.stroke();
          g.fillText('EIA', xx, 2);
        }
        g.setLineDash([]);
      });
    }
  }

  function draw(c) {
    const el = $('#emReadout');
    if (!c || !active() || !hostSeries || !state.data) { el.innerHTML = ''; return; }
    const sym = state.focus, meta = SYMS[sym], step = STEP[state.interval];
    const pts = c.rebased[sym] || [], raw = state.data.series[sym] || [];
    if (pts.length < 2 || !raw.length) { el.innerHTML = ''; return; }
    const g = pts[0].value / pts[0].close; // ₹ → chart (rebased) units
    const parts = [];

    if (cfg.on && !step && state.interval !== 'day') parts.push('<span class="muted">Expected move: use 1D or an intraday interval.</span>');
    else if (cfg.on) parts.push(band(sym, meta, pts, raw, g, !!step));

    if (step && cfg.sess) {
      const days = Calc.sessions(pts.map(p => ({ t: p.t, o: p.o, h: p.h, l: p.l, c: p.value })));
      const windows = [];
      for (const d of days) {
        const [ws, we] = usWindow(d.date);
        let a = null, b = null;
        for (let i = d.from; i <= d.to; i++) if (pts[i].t >= ws && pts[i].t < we) { if (a == null) a = pts[i].t; b = pts[i].t; }
        if (a != null) windows.push([ist(a), ist(b)]);
      }
      const events = [];
      for (const e of Calc.eiaTimes(meta.eia, pts[0].t, pts[pts.length - 1].t + step)) {
        const k = pts.find(p => p.t <= e && e < p.t + step);
        if (k) events.push(ist(k.t));
      }
      hostSeries.attachPrimitive(new Marks(windows, events));
      const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10), [ws, we] = usWindow(today);
      parts.push(`<span class="muted">Shaded: US hours ${hhmm12(ist(ws))}–${hhmm12(ist(we))} IST (7:30–11:30 AM ET)</span>`);
    }
    if (cfg.on || (step && cfg.sess)) {
      const now = Math.floor(Date.now() / 1000), next = Calc.eiaTimes(meta.eia, now, now + 9 * 86400)[0];
      if (next) parts.push(`<span style="color:${EIA_COLOR}">Next ${meta.eiaName}: ${istLabel(next)}</span>`);
    }
    el.innerHTML = parts.join(' · ');
  }

  // Band for each candle = reference × (1 ± k·σ), σ from sessions before it; reference = previous session close
  // (on an unadjusted roll day, that day's open, because the previous close belongs to the old contract).
  function band(sym, meta, pts, raw, g, intraday) {
    const sess = Calc.sessions(raw);
    // Daily data are normally back-adjusted at load (app.js); if not, treat roll candles as close / open.
    const adjusted = !!(state.data.adjusted && state.data.adjusted[sym] != null);
    const rolls = !intraday && !adjusted && meta.roll ? Calc.rollIndexes(raw, meta.roll) : null;
    const { r, sigma } = Calc.sessionVol(sess, cfg.len, rolls);
    const ref = j => (rolls && rolls.has(j) ? sess[j].o : sess[j - 1].c);
    const k = cfg.k, byDate = new Map(sess.map((s, j) => [s.date, j]));
    const up = [], dn = [];
    for (const p of pts) {
      const j = byDate.get(Calc.istDate(p.t)), sg = j > 0 ? sigma[j - 1] : null;
      if (sg == null) { up.push({ time: ist(p.t) }); dn.push({ time: ist(p.t) }); continue; }
      up.push({ time: ist(p.t), value: ref(j) * (1 + k * sg) * g });
      dn.push({ time: ist(p.t), value: ref(j) * (1 - k * sg) * g });
    }
    const opt = { color: 'rgba(77,171,247,0.8)', lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, lineType: LightweightCharts.LineType.WithSteps,
      priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    const su = chart.addLineSeries(opt), sd = chart.addLineSeries(opt);
    su.setData(up); sd.setData(dn);
    seriesRefs.EM_UP = su; seriesRefs.EM_DN = sd; // removed with the other series on the next render

    // Today's band while the session is open, otherwise the next session's band from the last close.
    const n = sess.length - 1, last = sess[n];
    const nowIst = new Date(Date.now() + 19800000), mins = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes(), wd = nowIst.getUTCDay();
    const live = last.date === nowIst.toISOString().slice(0, 10) && wd >= 1 && wd <= 5 && mins >= 540 && mins < 1435;
    const sg = live ? (n > 0 ? sigma[n - 1] : null) : sigma[n], base = live ? (n > 0 ? ref(n) : null) : last.c;
    const label = `<b style="color:${COLOR}">Expected move · ${sym}</b> <span class="muted">${cfg.len}-session σ${adjusted ? ', back-adjusted' : rolls ? ', roll-adjusted' : !intraday ? ', incl. roll gaps' : ''}</span>`;
    if (sg == null || base == null) return `${label} <span class="muted">needs ${cfg.len + 1} sessions, ${sess.length} loaded — load a longer range.</span>`;
    const lv = m => [base * (1 - m * sg), base * (1 + m * sg)];
    const [lo, hi] = lv(k);
    for (const [price, tag] of [[hi, `+${k}σ`], [lo, `−${k}σ`]]) {
      su.createPriceLine({ price: price * g, color: COLOR, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted, axisLabelVisible: true,
        axisLabelColor: '#1c4a6e', axisLabelTextColor: '#d6ecff', title: `${live ? 'Today' : 'Next'} ${tag} ${rs(price)}` });
    }
    // Calibration: share of past complete sessions whose move stayed inside ±1σ / ±2σ of their forecast.
    let tot = 0, in1 = 0, in2 = 0;
    for (let j = n - (live ? 1 : 0); j > 0 && tot < 250; j--) {
      if (sigma[j - 1] == null) break;
      const z = Math.abs(r[j]) / sigma[j - 1]; tot++; if (z <= 1) in1++; if (z <= 2) in2++;
    }
    const [l1, h1] = lv(1), [l2, h2] = lv(2);
    return `${label} <b>±${(sg * 100).toFixed(2)}%</b> (±${rs(base * sg)}) · ${live ? 'today, from previous close' : 'next session, from last close'} ${rs(base)}: ` +
      `±1σ <b>${rs(l1)} – ${rs(h1)}</b> · ±2σ ${rs(l2)} – ${rs(h2)}` +
      (tot >= 20 ? ` · <span class="muted">last ${tot} sessions: ${Math.round(in1 / tot * 100)}% inside ±1σ, ${Math.round(in2 / tot * 100)}% inside ±2σ</span>` : '');
  }

  function legendHtml() {
    if (!active()) return '';
    return `<label class="${cfg.on ? 'on' : ''}" title="Expected move band: previous session close ± k × standard deviation of the last N session returns (past sessions only)"><input type="checkbox" id="emOn" ${cfg.on ? 'checked' : ''}><span class="sw" style="background:${COLOR}"></span>Exp. move</label>` +
      `<input type="number" id="emLen" class="ema-len" min="5" max="250" step="1" value="${cfg.len}" aria-label="Expected move lookback in sessions" title="Lookback (sessions)">` +
      `<input type="number" id="emK" class="ema-len" min="0.5" max="3" step="0.5" value="${cfg.k}" aria-label="Band width in standard deviations" title="Band = ± this many σ">` +
      (STEP[state.interval] ? `<label class="${cfg.sess ? 'on' : ''}" title="Shade 7:30–11:30 AM US Eastern and mark the weekly EIA report"><input type="checkbox" id="emSess" ${cfg.sess ? 'checked' : ''}><span class="sw" style="background:${EIA_COLOR}"></span>US hrs · EIA</label>` : '');
  }

  document.addEventListener('change', e => {
    const t = e.target;
    if (t.id === 'emOn') cfg.on = t.checked;
    else if (t.id === 'emSess') cfg.sess = t.checked;
    else if (t.id === 'emLen' || t.id === 'emK') {
      const isLen = t.id === 'emLen', v = isLen ? Math.round(Number(t.value)) : Number(t.value);
      if (!(Number.isFinite(v) && (isLen ? v >= 5 && v <= 250 : v >= 0.5 && v <= 3))) { t.value = cfg[isLen ? 'len' : 'k']; return; }
      cfg[isLen ? 'len' : 'k'] = v;
    } else return;
    save('em', cfg); render();
  });

  return { draw, legendHtml, active };
})();
if (window.__last) render();
