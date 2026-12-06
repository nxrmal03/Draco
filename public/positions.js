/* global state, chart, hostSeries, $ */
// Long / short position drawing tool. Pure chart drawing: entry, stop and target zones with
// risk/reward and the outcome on loaded candles. Simulation only — never places orders.
'use strict';

const POS = (() => {
  const KEY = 'nb.positions';
  let store = {};
  try { store = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { store = {}; }
  const persist = () => { try { localStorage.setItem(KEY, JSON.stringify(store)); } catch { /* ignore */ } };

  let pts = [];        // bars of the series being drawn: {t, h, l, c}
  let items = [];      // live positions for the current instrument, absolute prices
  let prim = null, host = null, arm = null, sel = null, drag = null;
  const ist = t => t + 19800;
  const instrument = () => (state.type === 'candle' && state.focus !== 'BASKET' ? state.focus : ({ commod: 'COMMOD_BASKET', future: 'FUTURE_BASKET' }[state.scope] || 'BASKET'));
  const list = () => (store[instrument()] = store[instrument()] || []);

  // Prices are stored relative to the close of the anchor bar, so positions survive rebasing to 100
  // when the date range changes. The anchor is matched by time (last bar at or before t1).
  const barAt = t => { let lo = 0, hi = pts.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m].t <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r; };
  function load() {
    items = [];
    for (const s of list()) {
      const i = barAt(s.t1);
      if (i < 0 || (i === pts.length - 1 && s.t1 > pts[i].t + 86400 * 7)) continue;
      const ref = pts[i].c;
      items.push({ id: s.id, side: s.side, i1: i, bars: s.bars, entry: s.fE * ref, stop: s.fS * ref, target: s.fT * ref });
    }
  }
  function save(it) {
    const ref = pts[it.i1].c, arr = list(), j = arr.findIndex(s => s.id === it.id);
    const rec = { id: it.id, side: it.side, t1: pts[it.i1].t, bars: it.bars, fE: it.entry / ref, fS: it.stop / ref, fT: it.target / ref };
    if (j < 0) arr.push(rec); else arr[j] = rec;
    persist();
  }
  function remove(id) {
    store[instrument()] = list().filter(s => s.id !== id);
    items = items.filter(x => x.id !== id); if (sel === id) sel = null;
    persist(); redraw();
  }

  /** Outcome on loaded candles after entry: first stop/target touch; same-candle touch counts as stop. */
  function outcome(it) {
    const long = it.side === 'long', end = Math.min(pts.length - 1, it.i1 + it.bars);
    for (let i = it.i1 + 1; i <= end; i++) {
      const b = pts[i];
      const hitS = long ? b.l <= it.stop : b.h >= it.stop, hitT = long ? b.h >= it.target : b.l <= it.target;
      if (hitS) return { kind: 'stop', i, pnl: (long ? it.stop - it.entry : it.entry - it.stop) / it.entry };
      if (hitT) return { kind: 'target', i, pnl: (long ? it.target - it.entry : it.entry - it.target) / it.entry };
    }
    if (end <= it.i1) return { kind: 'pending', i: it.i1, pnl: 0 };
    const c = pts[end].c;
    return { kind: 'open', i: end, pnl: (long ? c - it.entry : it.entry - c) / it.entry };
  }

  // ---------- drawing primitive ----------
  class Boxes {
    attached({ chart: ch, series }) { this.ch = ch; this.s = series; }
    detached() { this.s = null; }
    updateAllViews() {}
    paneViews() {
      const self = this;
      return [{ zOrder: () => 'top', renderer: () => ({ draw(target) { if (self.s) paint(target, self.ch, self.s); } }) }];
    }
  }
  const geo = (it, ts, s) => {
    const x1 = ts.logicalToCoordinate(it.i1), x2 = ts.logicalToCoordinate(it.i1 + it.bars);
    const yE = s.priceToCoordinate(it.entry), yS = s.priceToCoordinate(it.stop), yT = s.priceToCoordinate(it.target);
    return x1 == null || x2 == null || yE == null || yS == null || yT == null ? null : { x1, x2, yE, yS, yT };
  };
  const pc = v => (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
  function paint(target, ch, s) {
    const ts = ch.timeScale();
    target.useMediaCoordinateSpace(({ context: g }) => {
      g.font = '11px -apple-system, Segoe UI, sans-serif'; g.textBaseline = 'middle';
      for (const it of items) {
        const p = geo(it, ts, s); if (!p) continue;
        const { x1, x2, yE, yS, yT } = p, w = x2 - x1, on = it.id === sel;
        g.fillStyle = 'rgba(34,195,142,0.18)'; g.fillRect(x1, Math.min(yE, yT), w, Math.abs(yE - yT));
        g.fillStyle = 'rgba(240,80,90,0.18)'; g.fillRect(x1, Math.min(yE, yS), w, Math.abs(yE - yS));
        const o = outcome(it);
        if (o.kind !== 'pending') {           // path from entry to outcome
          const xo = ts.logicalToCoordinate(o.i), yo = s.priceToCoordinate(it.entry * (1 + (it.side === 'long' ? o.pnl : -o.pnl)));
          if (xo != null && yo != null) {
            g.fillStyle = o.pnl >= 0 ? 'rgba(34,195,142,0.22)' : 'rgba(240,80,90,0.22)';
            g.fillRect(x1, Math.min(yE, yo), xo - x1, Math.abs(yo - yE));
          }
        }
        const line = (y, c) => { g.fillStyle = c; g.fillRect(x1, Math.round(y) - 0.5, w, on ? 2 : 1); };
        line(yT, '#22c38e'); line(yS, '#f0505a'); line(yE, '#c9d1e0');
        const risk = Math.abs(it.entry - it.stop), rr = risk > 0 ? Math.abs(it.target - it.entry) / risk : 0;
        const tag = (y, text, bg) => {
          const tw = g.measureText(text).width + 10, tx = x1 + w / 2 - tw / 2;
          g.fillStyle = bg; g.fillRect(tx, y - 9, tw, 18);
          g.fillStyle = '#fff'; g.fillText(text, tx + 5, y);
        };
        const up = it.side === 'long' ? -1 : 1;  // direction of the target on screen
        tag(yT + up * 12, `Target ${it.target.toFixed(2)} (${pc((it.target - it.entry) / it.entry)})`, 'rgba(18,140,100,.95)');
        tag(yS - up * 12, `Stop ${it.stop.toFixed(2)} (${pc((it.stop - it.entry) / it.entry)})`, 'rgba(190,55,65,.95)');
        const st = { stop: 'Stopped', target: 'Target hit', open: 'Open', pending: 'No candles yet' }[o.kind];
        tag(yE, `${it.side === 'long' ? 'Long' : 'Short'} ${it.entry.toFixed(2)} · R:R ${rr.toFixed(2)} · ${st}${o.kind === 'pending' ? '' : ' ' + pc(o.pnl)}`, 'rgba(40,48,66,.95)');
        if (on) for (const [x, y] of [[x1, yT], [x1, yS], [x1, yE], [x2, yE]]) {
          g.fillStyle = '#0f1420'; g.strokeStyle = '#3d8bfd'; g.lineWidth = 1.5;
          g.beginPath(); g.arc(x, y, 4.5, 0, Math.PI * 2); g.fill(); g.stroke();
        }
      }
    });
  }
  const redraw = () => { if (host) { try { host.applyOptions({}); } catch { /* removed */ } } };

  // ---------- interaction ----------
  const local = e => { const r = $('#chart').getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function hit(x, y) {
    if (!host) return null;
    const ts = chart.timeScale();
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k], p = geo(it, ts, host); if (!p) continue;
      const inX = x >= p.x1 - 6 && x <= p.x2 + 6, near = v => Math.abs(y - v) <= 6;
      if (!inX) continue;
      if (Math.abs(x - p.x2) <= 6 && near(p.yE)) return { it, part: 'width' };
      if (near(p.yT)) return { it, part: 'target' };
      if (near(p.yS)) return { it, part: 'stop' };
      if (near(p.yE)) return { it, part: 'entry' };
      const top = Math.min(p.yT, p.yS), bot = Math.max(p.yT, p.yS);
      if (x >= p.x1 && x <= p.x2 && y >= top && y <= bot) return { it, part: 'move' };
    }
    return null;
  }
  const lockChart = on => chart.applyOptions({ handleScroll: !on, handleScale: !on });

  function onDown(e) {
    if (e.button !== 0 || !host || !pts.length) return;
    const { x, y } = local(e), ts = chart.timeScale();
    if (arm) {
      const lg = ts.coordinateToLogical(x), price = host.coordinateToPrice(y);
      if (lg == null || price == null) return;
      const i1 = Math.max(0, Math.min(pts.length - 1, Math.round(lg)));
      const long = arm === 'long', d = price * 0.03;
      const it = { id: Date.now().toString(36), side: arm, i1, bars: 20, entry: price, stop: long ? price - d : price + d, target: long ? price + 2 * d : price - 2 * d };
      items.push(it); sel = it.id; save(it); setArm(null); redraw();
      e.preventDefault(); e.stopPropagation(); return;
    }
    const h = hit(x, y);
    if (!h) { if (sel) { sel = null; redraw(); } return; }
    sel = h.it.id;
    drag = { ...h, x0: x, p0: host.coordinateToPrice(y), l0: ts.coordinateToLogical(x), orig: { ...h.it } };
    lockChart(true); redraw();
    e.preventDefault(); e.stopPropagation();
  }
  function onMove(e) {
    const { x, y } = local(e);
    if (!drag) {
      if (arm) { $('#chart').style.cursor = 'crosshair'; return; }
      const h = hit(x, y);
      $('#chart').style.cursor = !h ? '' : h.part === 'move' ? 'move' : h.part === 'width' ? 'ew-resize' : 'ns-resize';
      return;
    }
    const ts = chart.timeScale(), price = host.coordinateToPrice(y), lg = ts.coordinateToLogical(x);
    if (price == null || lg == null) return;
    const it = drag.it, o = drag.orig, long = it.side === 'long';
    if (drag.part === 'target') it.target = long ? Math.max(price, it.entry) : Math.min(price, it.entry);
    else if (drag.part === 'stop') it.stop = long ? Math.min(price, it.entry) : Math.max(price, it.entry);
    else if (drag.part === 'entry') {
      it.entry = long ? Math.min(Math.max(price, o.stop), o.target) : Math.max(Math.min(price, o.stop), o.target);
    } else if (drag.part === 'width') it.bars = Math.max(1, Math.round(lg) - it.i1);
    else if (drag.part === 'move') {
      const dp = price - drag.p0, di = Math.round(lg - drag.l0);
      it.entry = o.entry + dp; it.stop = o.stop + dp; it.target = o.target + dp;
      it.i1 = Math.max(0, Math.min(pts.length - 1, o.i1 + di));
    }
    redraw();
  }
  function onUp() {
    if (!drag) return;
    save(drag.it); drag = null; lockChart(false); redraw();
  }

  function setArm(side) {
    arm = side;
    document.querySelectorAll('[data-pos]').forEach(b => b.classList.toggle('active', b.dataset.pos === side));
    $('#chart').style.cursor = side ? 'crosshair' : '';
  }

  function init() {
    const el = $('#chart');
    el.addEventListener('mousedown', onDown, true);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.addEventListener('keydown', e => {
      if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) return;
      if (e.key === 'Escape') { setArm(null); if (sel) { sel = null; redraw(); } }
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); remove(sel); }
    });
    document.querySelectorAll('[data-pos]').forEach(b => b.addEventListener('click', () => setArm(arm === b.dataset.pos ? null : b.dataset.pos)));
    $('#posClear').addEventListener('click', () => { store[instrument()] = []; items = []; sel = null; persist(); redraw(); });
  }

  /** Called by app.js after each render with the computed data. */
  function attach(c) {
    if (prim && host) { try { host.detachPrimitive(prim); } catch { /* series removed */ } }
    prim = null; host = null; drag = null;
    if (!c || !hostSeries) { pts = []; items = []; return; }
    pts = state.type === 'candle' && state.focus !== 'BASKET'
      ? (c.rebased[state.focus] || []).map(p => ({ t: p.t, h: p.h, l: p.l, c: p.value }))
      : c.index.map(p => ({ t: p.t, h: p.h, l: p.l, c: p.value }));
    if (!pts.length) { items = []; return; }
    load();
    prim = new Boxes(); host = hostSeries; host.attachPrimitive(prim);
  }

  init();
  return { attach, outcome, get items() { return items; } };
})();
if (window.__last) POS.attach(window.__last);
