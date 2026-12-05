// Relative-strength rotation: Top-3 basket vs NIFTY 50 (or cash). Pure backtest engine,
// no DOM / chart / broker code. Works in the browser (window.Rotation) and in node tests.
// Simulation only — never places orders.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Rotation = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    smaLen: 100,      // SMA length of the basket/NIFTY ratio (candles)
    bandPct: 0,       // hysteresis: enter basket above SMA*(1+band), leave below SMA*(1-band)
    otherwise: 'nifty', // what to hold when the basket is not leading: 'nifty' | 'cash'
    costPct: 0.1,     // % of equity per side (brokerage + slippage); a switch = sell + buy
    splitDate: '',    // in-sample < splitDate <= out-of-sample; empty = none
  };

  // Periods per year for annualising volatility / Sharpe.
  const PERIODS = { day: 252, week: 52, '60minute': 252 * 6.25, '15minute': 252 * 25, '5minute': 252 * 75 };

  function sma(x, n) {
    const out = new Array(x.length).fill(null);
    let s = 0;
    for (let i = 0; i < x.length; i++) {
      s += x[i];
      if (i >= n) s -= x[i - n];
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  }

  /**
   * data: { t:[], basket:[], nifty:[] } — aligned closes on common timestamps (any scale; basket may be base-100).
   * Signal at close i uses ratio/SMA up to i only. The switch is executed at the NEXT close (i+1),
   * so the asset held over (i+1, i+2] is decided by the signal at i (one-candle delay, no look-ahead).
   */
  function run(data, cfg, interval = 'day') {
    cfg = { ...DEFAULTS, ...cfg };
    const { t, basket, nifty } = data;
    const N = Math.min(t.length, basket.length, nifty.length);
    const ratio = new Array(N);
    for (let i = 0; i < N; i++) ratio[i] = basket[i] / nifty[i];
    const avg = sma(ratio, cfg.smaLen);
    const band = cfg.bandPct / 100, cost = cfg.costPct / 100;

    // Signals (1 = basket, 0 = otherwise) with hysteresis.
    const sig = new Array(N).fill(null);
    let prev = null;
    for (let i = 0; i < N; i++) {
      if (avg[i] == null) continue;
      let s;
      if (ratio[i] > avg[i] * (1 + band)) s = 1;
      else if (ratio[i] < avg[i] * (1 - band)) s = 0;
      else s = prev == null ? (ratio[i] >= avg[i] ? 1 : 0) : prev;
      sig[i] = s; prev = s;
    }

    const k = sig.findIndex(s => s != null);
    const start = k < 0 ? -1 : k + 1; // first execution at the close after the first signal
    if (start < 0 || start >= N - 1) {
      return { ok: false, reason: `Need more than ${cfg.smaLen + 1} aligned candles (have ${N}).`, ratio, sma: avg };
    }

    const curves = { rot: [], bhBasket: [], bhNifty: [] };
    const held = [];       // asset held over (i-1, i]
    const switches = [];
    let eR = 1 - cost, eB = 1 - cost, eN = 1 - cost; // initial buy cost for all three
    let pos = sig[k];
    if (pos === 0 && cfg.otherwise === 'cash') eR = 1; // holding cash costs nothing
    curves.rot.push({ t: t[start], value: eR }); curves.bhBasket.push({ t: t[start], value: eB }); curves.bhNifty.push({ t: t[start], value: eN });
    let inBasket = 0;
    for (let i = start + 1; i < N; i++) {
      const rB = basket[i] / basket[i - 1] - 1, rN = nifty[i] / nifty[i - 1] - 1;
      const r = pos === 1 ? rB : (cfg.otherwise === 'cash' ? 0 : rN);
      eR *= 1 + r; eB *= 1 + rB; eN *= 1 + rN;
      held.push({ t: t[i], pos });
      if (pos === 1) inBasket++;
      // Execute the signal from the previous close at this close.
      const want = sig[i - 1];
      if (want != null && want !== pos) {
        const sides = cfg.otherwise === 'cash' ? 1 : 2; // basket<->cash is one trade, basket<->nifty is two
        eR *= Math.pow(1 - cost, sides);
        switches.push({ t: t[i], to: want === 1 ? 'basket' : cfg.otherwise });
        pos = want;
      }
      curves.rot.push({ t: t[i], value: eR }); curves.bhBasket.push({ t: t[i], value: eB }); curves.bhNifty.push({ t: t[i], value: eN });
    }

    const A = PERIODS[interval] || 252;
    const full = {
      rot: stats(curves.rot, A), bhBasket: stats(curves.bhBasket, A), bhNifty: stats(curves.bhNifty, A),
    };
    full.rot.switches = switches.length;
    full.rot.timeInBasket = held.length ? inBasket / held.length : null;

    let split = null;
    if (cfg.splitDate) split = splitStats(curves, held, switches, cfg.splitDate, A);
    return { ok: true, curves, held, switches, ratio, sma: avg, start, full, split, current: sig[N - 1] };
  }

  /** Total return, CAGR, max drawdown, annualised volatility and Sharpe (risk-free = 0) of an equity curve. */
  function stats(curve, A) {
    if (curve.length < 2) return { total: null, cagr: null, maxDD: null, vol: null, sharpe: null };
    const r = [];
    for (let i = 1; i < curve.length; i++) r.push(curve[i].value / curve[i - 1].value - 1);
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, r.length - 1));
    let peak = -Infinity, dd = 0;
    for (const p of curve) { peak = Math.max(peak, p.value); dd = Math.min(dd, p.value / peak - 1); }
    const total = curve[curve.length - 1].value / curve[0].value - 1;
    const years = (curve[curve.length - 1].t - curve[0].t) / (365.25 * 86400);
    return {
      total, cagr: years > 0 ? Math.pow(1 + total, 1 / years) - 1 : null, maxDD: dd,
      vol: sd * Math.sqrt(A), sharpe: sd > 0 ? (mean / sd) * Math.sqrt(A) : null,
    };
  }

  const istDay = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);

  /** Segment stats from the same continuous run, each segment re-based at its first candle. */
  function splitStats(curves, held, switches, splitDate, A) {
    const seg = (cur, inSeg) => {
      const pts = cur.filter(p => inSeg(istDay(p.t)));
      return pts;
    };
    const IS = d => d < splitDate, OOS = d => d >= splitDate;
    const out = {};
    for (const [name, f] of [['is', IS], ['oos', OOS]]) {
      // OOS starts from the last IS point so its first return is the first OOS period.
      const pick = cur => {
        if (name === 'is') return seg(cur, f);
        const i = cur.findIndex(p => f(istDay(p.t)));
        return i < 0 ? [] : cur.slice(Math.max(0, i - 1));
      };
      const rot = pick(curves.rot), bb = pick(curves.bhBasket), bn = pick(curves.bhNifty);
      const h = held.filter(x => f(istDay(x.t)));
      out[name] = {
        from: rot.length ? istDay(rot[0].t) : null, to: rot.length ? istDay(rot[rot.length - 1].t) : null,
        rot: { ...stats(rot, A), switches: switches.filter(s => f(istDay(s.t))).length, timeInBasket: h.length ? h.filter(x => x.pos === 1).length / h.length : null },
        bhBasket: stats(bb, A), bhNifty: stats(bn, A),
      };
    }
    return out;
  }

  return { DEFAULTS, run, sma, stats };
});
