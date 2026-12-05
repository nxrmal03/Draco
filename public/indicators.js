/* global LightweightCharts, Calc */
// Donchian Channel + Fibonacci (basis -> lower) overlay for a lightweight-charts series.
// Display-only technical indicator: no signals, orders or strategy logic.
'use strict';

const DCFib = (() => {
  const DEFAULTS = {
    dcOn: true,
    length: 100,
    fibOn: true,
    labels: true,
    shade: true,
    show: { upper: true, basis: true, lower: true },
    fibs: [
      { ratio: 0.236, on: true, color: '#9aa3b2' },
      { ratio: 0.382, on: true, color: '#26a69a' },
      { ratio: 0.5, on: true, color: '#3d8bfd' },
      { ratio: 0.618, on: true, color: '#f2c94c' },
      { ratio: 0.786, on: true, color: '#a36bff' },
    ],
  };
  const COLORS = { upper: '#22c38e', basis: '#ff9f43', lower: '#f0505a' };
  const clone = o => JSON.parse(JSON.stringify(o));

  // ---- shaded band (basis -> lower) drawn as a series primitive, beneath the series ----
  class BandPrimitive {
    constructor() { this.points = []; this.visible = true; this._series = null; this._chart = null; }
    attached({ chart, series, requestUpdate }) { this._chart = chart; this._series = series; this._req = requestUpdate; }
    detached() { this._series = null; }
    setData(points, visible) { this.points = points; this.visible = visible; if (this._req) this._req(); }
    updateAllViews() {}
    paneViews() {
      const self = this;
      return [{
        zOrder: () => 'bottom',
        renderer: () => ({
          draw(target) {
            if (!self.visible || !self._series || !self.points.length) return;
            const ts = self._chart.timeScale();
            const top = [], bot = [];
            for (const p of self.points) {
              const x = ts.timeToCoordinate(p.time);
              if (x == null) continue;
              const y1 = self._series.priceToCoordinate(p.basis), y2 = self._series.priceToCoordinate(p.lower);
              if (y1 == null || y2 == null) continue;
              top.push([x, y1]); bot.push([x, y2]);
            }
            if (top.length < 2) return;
            target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
              ctx.beginPath();
              top.forEach(([x, y], i) => (i ? ctx.lineTo(x * hr, y * vr) : ctx.moveTo(x * hr, y * vr)));
              for (let i = bot.length - 1; i >= 0; i--) ctx.lineTo(bot[i][0] * hr, bot[i][1] * vr);
              ctx.closePath();
              ctx.fillStyle = 'rgba(240, 80, 90, 0.07)';
              ctx.fill();
            });
          },
        }),
      }];
    }
  }

  /**
   * Overlay controller. host = the price series the indicator is drawn over (same price scale).
   * update(points) where points = [{time, h, l}] in chart time, sorted.
   */
  function create(chart) {
    let host = null, band = null, lines = {}, last = null;

    function clear() {
      for (const s of Object.values(lines)) chart.removeSeries(s);
      lines = {};
      if (host && band) { try { host.detachPrimitive(band); } catch { /* host removed */ } }
      band = null; host = null; last = null;
    }

    function line(key, color, opts = {}) {
      const s = chart.addLineSeries({
        color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false,
        crosshairMarkerVisible: false, ...opts,
      });
      lines[key] = s;
      return s;
    }

    // Recompute + redraw from the current settings. Null values become whitespace points,
    // so the lines start exactly where the lookback is satisfied and align with candle times.
    function draw(points, cfg) {
      for (const s of Object.values(lines)) chart.removeSeries(s);
      lines = {};
      last = null;
      if (!cfg.dcOn || !points.length) { if (band) band.setData([], false); return null; }

      const dc = Calc.donchianSeries(points, cfg.length);
      const ws = t => ({ time: t });
      const toLine = key => dc.map((p, i) => (p[key] == null ? ws(points[i].time) : { time: points[i].time, value: p[key] }));

      const show = cfg.show || DEFAULTS.show;
      for (const key of ['upper', 'basis', 'lower']) if (show[key]) line(key, COLORS[key]).setData(toLine(key));

      const activeFibs = cfg.fibOn ? cfg.fibs.filter(f => f.on && Number.isFinite(f.ratio)) : [];
      const ratios = activeFibs.map(f => f.ratio);
      const fibData = activeFibs.map(() => []);
      for (let i = 0; i < dc.length; i++) {
        const lv = Calc.fibLevels(dc[i].basis, dc[i].lower, ratios);
        for (let j = 0; j < lv.length; j++) fibData[j].push(lv[j] == null ? ws(points[i].time) : { time: points[i].time, value: lv[j] });
      }
      activeFibs.forEach((f, j) => {
        line('fib' + j, f.color, {
          lineStyle: LightweightCharts.LineStyle.Dashed,
          lastValueVisible: cfg.labels,
          title: cfg.labels ? String(f.ratio) : '',
        }).setData(fibData[j]);
      });

      if (band) band.setData(cfg.shade ? dc.flatMap((p, i) => (p.basis == null ? [] : [{ time: points[i].time, basis: p.basis, lower: p.lower }])) : [], cfg.shade);

      const end = dc[dc.length - 1];
      last = end && end.basis != null ? { ...end, fibs: activeFibs.map((f, j) => ({ ratio: f.ratio, color: f.color, value: Calc.fibLevels(end.basis, end.lower, [f.ratio])[0] })) } : null;
      return last;
    }

    return {
      DEFAULTS, COLORS,
      // Call after the host series is (re)created.
      attach(series) {
        clear();
        host = series;
        band = new BandPrimitive();
        host.attachPrimitive(band);
      },
      clear,
      draw,
      latest: () => last,
    };
  }

  return { create, DEFAULTS, COLORS, clone };
})();
