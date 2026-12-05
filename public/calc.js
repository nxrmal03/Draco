// Pure calculation functions. Shared by the browser (window.Calc) and node tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Calc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * Align candles across symbols on a master timeline.
   * series: { SYM: [{t,o,h,l,c,v}] } (sorted by t)
   * Returns { times, bySym: {SYM: Map(t -> candle)}, common: [t...], dropped: [{t, missing:[SYM]}] }
   * `common` = timestamps where EVERY given symbol has a candle. The basket is only computed
   * on these, so a missing candle is never treated as a zero return.
   */
  function align(series, symbols) {
    const bySym = {};
    const all = new Set();
    for (const s of symbols) {
      const m = new Map();
      for (const k of series[s] || []) { m.set(k.t, k); all.add(k.t); }
      bySym[s] = m;
    }
    const times = [...all].sort((a, b) => a - b);
    const common = [];
    const dropped = [];
    for (const t of times) {
      const missing = symbols.filter(s => !bySym[s].has(t));
      if (missing.length === 0) common.push(t); else dropped.push({ t, missing });
    }
    return { times, bySym, common, dropped };
  }

  /** standardized_price = close / close_on_start * 100, for each symbol on its own candles >= start. */
  function rebase(candles, startT) {
    const from = candles.filter(k => k.t >= startT);
    if (!from.length) return [];
    const base = from[0].c;
    return from.map(k => ({ t: k.t, value: (k.c / base) * 100, close: k.c, o: k.o / base * 100, h: k.h / base * 100, l: k.l / base * 100, v: k.v }));
  }

  /** basket_weight_i = w_i / sum(selected weights) */
  function normalize(weights, symbols) {
    const sum = symbols.reduce((a, s) => a + (Number(weights[s]) || 0), 0);
    const out = {};
    for (const s of symbols) out[s] = sum > 0 ? (Number(weights[s]) || 0) / sum : 0;
    return out;
  }

  /**
   * Chain-linked weighted index over the common timeline.
   * weights: fractions applied to each stock's period return (normalized for the basket view,
   * raw Nifty weights / 100 for the contribution view).
   * Returns points: { t, value, ret, o,h,l (approx), contrib: {SYM: w*r}, rets: {SYM: r} }
   */
  function chainIndex(aligned, symbols, weights) {
    const { common, bySym } = aligned;
    if (common.length === 0 || symbols.length === 0) return [];
    let level = 100;
    const pts = [{ t: common[0], value: 100, ret: 0, o: 100, h: 100, l: 100, contrib: zeros(symbols), rets: zeros(symbols) }];
    for (let i = 1; i < common.length; i++) {
      const t0 = common[i - 1], t1 = common[i];
      let r = 0, ro = 0, rh = 0, rl = 0;
      const contrib = {}, rets = {};
      for (const s of symbols) {
        const p0 = bySym[s].get(t0).c, k = bySym[s].get(t1);
        const ri = k.c / p0 - 1;
        rets[s] = ri;
        contrib[s] = weights[s] * ri;
        r += contrib[s];
        ro += weights[s] * (k.o / p0 - 1);
        rh += weights[s] * (k.h / p0 - 1); // weighted highs: approximation (highs aren't simultaneous)
        rl += weights[s] * (k.l / p0 - 1);
      }
      const prev = level;
      level = prev * (1 + r);
      pts.push({ t: t1, value: level, ret: r, o: prev * (1 + ro), h: Math.max(prev * (1 + rh), level, prev * (1 + ro)), l: Math.min(prev * (1 + rl), level, prev * (1 + ro)), contrib, rets });
    }
    return pts;
  }

  /**
   * Donchian channel over the last n candles (inclusive of the current one).
   * points: [{t, h, l}] — returns [{t, upper, lower, middle}] starting at the n-th point.
   */
  function donchian(points, n) {
    const out = [];
    if (!(n >= 1)) return out;
    for (let i = n - 1; i < points.length; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - n + 1; j <= i; j++) {
        if (points[j].h > hi) hi = points[j].h;
        if (points[j].l < lo) lo = points[j].l;
      }
      out.push({ t: points[i].t, upper: hi, lower: lo, middle: (hi + lo) / 2 });
    }
    return out;
  }

  function zeros(symbols) { const o = {}; for (const s of symbols) o[s] = 0; return o; }

  return { align, rebase, normalize, chainIndex, donchian };
});
