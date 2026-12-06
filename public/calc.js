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
  /**
   * opts.minFrac (default 1): a timestamp is on the common timeline when at least this fraction of the
   * symbols have a candle there. 1 = every symbol (strict). Below 1, stocks listed later or briefly
   * suspended don't cut the basket's history; each period then uses only the stocks present.
   */
  function align(series, symbols, opts = {}) {
    const need = Math.max(1, Math.ceil(symbols.length * (opts.minFrac ?? 1)));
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
      if (symbols.length - missing.length >= need) common.push(t); else dropped.push({ t, missing });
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
      // Stocks with candles at both t0 and t1. If some are missing (partial alignment), their weight
      // is spread over the present ones in proportion (scale = total weight / present weight).
      const live = symbols.filter(s => bySym[s].has(t0) && bySym[s].has(t1));
      const wAll = symbols.reduce((a, s) => a + weights[s], 0), wLive = live.reduce((a, s) => a + weights[s], 0);
      const scale = wLive > 0 ? wAll / wLive : 0;
      for (const s of symbols) { contrib[s] = 0; rets[s] = null; }
      for (const s of live) {
        const p0 = bySym[s].get(t0).c, k = bySym[s].get(t1), w = weights[s] * scale;
        const ri = k.c / p0 - 1;
        rets[s] = ri;
        contrib[s] = w * ri;
        r += contrib[s];
        ro += w * (k.o / p0 - 1);
        rh += w * (k.h / p0 - 1); // weighted highs: approximation (highs aren't simultaneous)
        rl += w * (k.l / p0 - 1);
      }
      const prev = level;
      level = prev * (1 + r);
      pts.push({ t: t1, value: level, ret: r, o: prev * (1 + ro), h: Math.max(prev * (1 + rh), level, prev * (1 + ro)), l: Math.min(prev * (1 + rl), level, prev * (1 + ro)), contrib, rets });
    }
    return pts;
  }

  /**
   * Rolling Donchian Channel (TradingView: upper = ta.highest(high, n), lower = ta.lowest(low, n),
   * basis = math.avg(upper, lower)). The window includes the current candle and only past
   * candles (no look-ahead). Output has one entry per input point; entries before n candles
   * exist are null. O(N) via monotonic deques, so 6,000+ candles are cheap.
   * points: [{t, h, l}] sorted by t.  Returns [{t, upper, lower, basis} | {t, upper:null, ...}]
   */
  function donchianSeries(points, n) {
    const N = points.length;
    const out = new Array(N);
    n = Math.floor(n);
    const maxQ = new Int32Array(N), minQ = new Int32Array(N);
    let mh = 0, mt = 0, nh = 0, nt = 0;
    for (let i = 0; i < N; i++) {
      const h = points[i].h, l = points[i].l;
      while (mt > mh && points[maxQ[mt - 1]].h <= h) mt--;
      maxQ[mt++] = i;
      while (nt > nh && points[minQ[nt - 1]].l >= l) nt--;
      minQ[nt++] = i;
      const lo = i - n + 1;
      while (maxQ[mh] < lo) mh++;
      while (minQ[nh] < lo) nh++;
      if (n >= 1 && i >= n - 1) {
        const upper = points[maxQ[mh]].h, lower = points[minQ[nh]].l;
        out[i] = { t: points[i].t, upper, lower, basis: (upper + lower) / 2 };
      } else {
        out[i] = { t: points[i].t, upper: null, lower: null, basis: null };
      }
    }
    return out;
  }

  /**
   * Fibonacci retracement between Donchian Basis (fib 0) and Lower Band (fib 1):
   *   fib_range = basis - lower;  level = basis - fib_range * ratio
   * Returns null for every ratio when basis/lower is null.
   */
  function fibLevels(basis, lower, ratios) {
    if (basis == null || lower == null) return ratios.map(() => null);
    const range = basis - lower;
    return ratios.map(r => basis - range * r);
  }

  /** Back-compat helper: Donchian values only where defined. */
  function donchian(points, n) {
    return donchianSeries(points, n).filter(p => p.upper != null)
      .map(p => ({ t: p.t, upper: p.upper, lower: p.lower, middle: p.basis }));
  }

  /**
   * Aggregate daily candles into weekly candles (IST weeks starting Monday).
   * Time = first trading session of the week; O = first open, H = max, L = min, C = last close, V = sum.
   */
  function resampleWeekly(candles) {
    const out = [];
    let cur = null, key = null;
    for (const k of candles) {
      const d = new Date((k.t + 19800) * 1000);
      const dow = (d.getUTCDay() + 6) % 7; // Mon = 0
      const wk = Math.floor((k.t + 19800) / 86400) - dow;
      if (wk !== key) {
        if (cur) out.push(cur);
        key = wk;
        cur = { t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v };
      } else {
        cur.h = Math.max(cur.h, k.h); cur.l = Math.min(cur.l, k.l); cur.c = k.c;
        cur.v = cur.v == null || k.v == null ? null : cur.v + k.v;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /** Pearson correlation of two equal-length numeric arrays; null if < 3 points or zero variance. */
  function pearson(x, y) {
    const n = Math.min(x.length, y.length);
    if (n < 3) return null;
    let sx = 0, sy = 0;
    for (let i = 0; i < n; i++) { sx += x[i]; sy += y[i]; }
    const mx = sx / n, my = sy / n;
    let cov = 0, vx = 0, vy = 0;
    for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; cov += dx * dy; vx += dx * dx; vy += dy * dy; }
    return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
  }

  /**
   * Trailing rolling Pearson correlation over the last n points (inclusive of i; past data only).
   * Returns an array of the same length; null until n points exist. O(N) running sums.
   */
  function rollingCorrelation(x, y, n) {
    const N = Math.min(x.length, y.length), out = new Array(N).fill(null);
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < N; i++) {
      sx += x[i]; sy += y[i]; sxx += x[i] * x[i]; syy += y[i] * y[i]; sxy += x[i] * y[i];
      if (i >= n) { const a = x[i - n], b = y[i - n]; sx -= a; sy -= b; sxx -= a * a; syy -= b * b; sxy -= a * b; }
      if (i >= n - 1 && n >= 3) {
        const cov = sxy - (sx * sy) / n, vx = sxx - (sx * sx) / n, vy = syy - (sy * sy) / n;
        out[i] = vx > 1e-18 && vy > 1e-18 ? Math.max(-1, Math.min(1, cov / Math.sqrt(vx * vy))) : null;
      }
    }
    return out;
  }

  /** Share of periods where both series moved the same direction (both flat counts as agreement). */
  function directionalAgreement(x, y) {
    const n = Math.min(x.length, y.length);
    if (!n) return null;
    let agree = 0;
    for (let i = 0; i < n; i++) if (Math.sign(x[i]) === Math.sign(y[i])) agree++;
    return agree / n;
  }

  /** Period returns c[i]/c[i-1]-1 for an array of closes (length n-1). */
  function returns(closes) {
    const out = new Array(Math.max(0, closes.length - 1));
    for (let i = 1; i < closes.length; i++) out[i - 1] = closes[i] / closes[i - 1] - 1;
    return out;
  }

  /** EMA of a numeric array like TradingView ta.ema (alpha = 2/(n+1)), seeded with the SMA of the first n values; null before. */
  function ema(values, n) {
    const out = new Array(values.length).fill(null);
    const a = 2 / (n + 1);
    let sum = 0, prev = null;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (i < n) { sum += v; if (i === n - 1) { prev = sum / n; out[i] = prev; } }
      else { prev = a * v + (1 - a) * prev; out[i] = prev; }
    }
    return out;
  }

  /**
   * Wilder RSI (same as TradingView ta.rsi): average gain/loss seeded with the simple mean of the first
   * n changes, then RMA. null until n changes exist. 100 when there are no losses.
   */
  function rsi(closes, n) {
    const out = new Array(closes.length).fill(null);
    let g = 0, l = 0;
    for (let i = 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1], up = d > 0 ? d : 0, dn = d < 0 ? -d : 0;
      if (i <= n) { g += up; l += dn; if (i < n) continue; g /= n; l /= n; }
      else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; }
      out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
    return out;
  }

  /**
   * Relative volume: v[i] / average(v[i-n .. i-1]). The average uses the n PREVIOUS candles only
   * (the current candle is not in its own baseline). null until n prior candles exist, or when
   * volume is missing / the baseline is zero.
   */
  function relVolume(vols, n) {
    const out = new Array(vols.length).fill(null);
    let sum = 0, bad = 0;
    const ok = v => Number.isFinite(v) && v >= 0;
    for (let i = 0; i < vols.length; i++) {
      if (i >= n) {
        const avg = sum / n;
        out[i] = bad === 0 && avg > 0 && ok(vols[i]) ? vols[i] / avg : null;
        const old = vols[i - n]; if (ok(old)) sum -= old; else bad--;
      }
      if (ok(vols[i])) sum += vols[i]; else bad++;
    }
    return out;
  }

  /**
   * Basket relative volume on the aligned common timeline: weighted average of each stock's own RVOL
   * (each computed on that stock's full candle history). null if any selected stock's RVOL is null.
   * Also returns turnover = Σ close × volume (₹) per common timestamp.
   */
  function basketVolume(series, aligned, symbols, weights, n) {
    const rv = {};
    for (const s of symbols) {
      const ks = series[s] || [], r = relVolume(ks.map(k => k.v), n), m = new Map();
      ks.forEach((k, i) => m.set(k.t, r[i]));
      rv[s] = m;
    }
    return aligned.common.map(t => {
      // Weighted over the stocks present at t; null if any present stock has no RVOL yet.
      let x = 0, wsum = 0, turnover = 0, valid = true;
      for (const s of symbols) {
        const k = aligned.bySym[s].get(t);
        if (!k) continue;
        const r = rv[s].get(t);
        if (r == null) valid = false; else { x += weights[s] * r; wsum += weights[s]; }
        turnover += Number.isFinite(k.v) ? k.c * k.v : 0;
      }
      return { t, rvol: valid && wsum > 0 ? x / wsum : null, turnover };
    });
  }

  /**
   * Heikin Ashi candles (display smoothing): close = (O+H+L+C)/4; open = (previous HA open + previous HA close)/2,
   * first open = (O+C)/2; high = max(H, HA open, HA close); low = min(L, HA open, HA close). Other fields are kept.
   */
  function heikinAshi(candles) {
    const out = [];
    let po = null, pc = null;
    for (const k of candles) {
      const c = (k.o + k.h + k.l + k.c) / 4, o = po == null ? (k.o + k.c) / 2 : (po + pc) / 2;
      out.push({ ...k, o, h: Math.max(k.h, o, c), l: Math.min(k.l, o, c), c });
      po = o; pc = c;
    }
    return out;
  }

  // ---------- expected move (energy futures) ----------
  const DAY = 86400000;
  /** IST calendar date 'YYYY-MM-DD' of unix seconds. */
  function istDate(t) { return new Date((t + 19800) * 1000).toISOString().slice(0, 10); }
  const isWeekday = ms => { const d = new Date(ms).getUTCDay(); return d !== 0 && d !== 6; };

  /** MCX natural gas expiry (m = 1..12): 4 business days (Mon–Fri) before the 1st of the next month. Holidays ignored. */
  function ngExpiry(y, m) {
    let d = Date.UTC(y, m, 1), n = 0; // JS month m (0-based) = the next month
    while (n < 4) { d -= DAY; if (isWeekday(d)) n++; }
    return new Date(d).toISOString().slice(0, 10);
  }

  /**
   * Indexes of possible roll candles around each contract expiry (expiryFn(y, m) -> 'YYYY-MM-DD'): the candle on the
   * expiry date and the first candle after it. Kite's continuous series usually switches contract the day after
   * expiry but sometimes on the expiry day itself, so both are treated as roll candles.
   */
  function rollIndexes(candles, expiryFn) {
    const out = new Set();
    for (let i = 1; i < candles.length; i++) {
      const a = istDate(candles[i - 1].t), b = istDate(candles[i].t);
      let y = +a.slice(0, 4), m = +a.slice(5, 7);
      for (let k = 0; k < 3; k++) {
        const e = expiryFn(y, m);
        if (e && e >= a && e <= b) { out.add(i); break; }
        if (++m > 12) { m = 1; y++; }
      }
    }
    return out;
  }

  /**
   * MCX crude oil expiry (m = 1..12): one business day before the NYMEX WTI last trading day, which is 3 business
   * days before the 25th (4 if the 25th is not a business day; 25 Dec never is). Weekends and Christmas only;
   * other holidays are ignored. Matches Kite's CRUDEOIL26DECFUT (2026-12-18) and the April 2020 contract (2020-04-20).
   */
  function crudeExpiry(y, m) {
    const d25 = Date.UTC(y, m - 1, 25);
    let d = d25, n = 0;
    const need = isWeekday(d25) && m !== 12 ? 3 : 4;
    while (n < need) { d -= DAY; if (isWeekday(d)) n++; }
    do { d -= DAY; } while (!isWeekday(d));
    return new Date(d).toISOString().slice(0, 10);
  }

  const onOrBefore = ms => { while (!isWeekday(ms)) ms -= DAY; return ms; };
  const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
  const lastBizDay = (y, m) => isoDay(onOrBefore(Date.UTC(y, m, 0)));   // last weekday of month m (1..12)
  const fifthBizDay = (y, m) => isoDay(onOrBefore(Date.UTC(y, m - 1, 5))); // the 5th, or the weekday before it
  /**
   * MCX expiry rule per commodity: fn(y, m) -> 'YYYY-MM-DD', or null when month m has no contract. Weekends only
   * (holidays ignored). Each matches Kite's current contract expiry and the roll gaps in the 2010–2026 daily data.
   * Gold: Feb/Apr/Jun/Aug/Oct/Dec on the 5th. Silver: Mar/May/Jul/Sep/Dec on the 5th. Zinc, aluminium: monthly on
   * the last business day. Copper: the same, but only Feb/Apr/Jun/Aug/Nov until mid-2019.
   */
  const mcxExpiry = {
    NATURALGAS: ngExpiry,
    CRUDEOIL: crudeExpiry,
    GOLD: (y, m) => (m % 2 === 0 ? fifthBizDay(y, m) : null),
    SILVER: (y, m) => ([3, 5, 7, 9, 12].includes(m) ? fifthBizDay(y, m) : null),
    COPPER: (y, m) => (y * 100 + m >= 201907 || [2, 4, 6, 8, 11].includes(m) ? lastBizDay(y, m) : null),
    ZINC: lastBizDay,
    ALUMINIUM: lastBizDay,
  };

  /**
   * Ratio back-adjusted continuous futures. Kite's continuous daily series switches to the next contract on the
   * expiry day or the day after, which shows up as a price jump. For each expiry, the switch candle is whichever of
   * those two candles has the larger overnight gap |ln(open / previous close)|. Every earlier candle is multiplied by
   * open / previous close at the switch, so the latest prices stay the real current-contract prices and only the
   * contract-switch gaps are removed. Volume is unchanged. If the latest candle is an expiry day, its roll is decided
   * once the next candle exists. Returns { candles, rolls: [{ t, factor }] }.
   */
  function backAdjust(candles, expiryFn) {
    const flagged = [...rollIndexes(candles, expiryFn)].sort((a, b) => a - b);
    const gap = i => Math.abs(Math.log(candles[i].o / candles[i - 1].c));
    const last = candles.length - 1, lastDate = last >= 0 ? istDate(candles[last].t) : '';
    const lastIsExpiry = last >= 0 && expiryFn(+lastDate.slice(0, 4), +lastDate.slice(5, 7)) === lastDate;
    const switches = new Set();
    for (let g = 0; g < flagged.length; g++) {
      const first = flagged[g];
      let best = first;
      while (g + 1 < flagged.length && flagged[g + 1] === flagged[g] + 1) { g++; if (gap(flagged[g]) > gap(best)) best = flagged[g]; }
      // The latest candle is an expiry day and the next candle isn't in yet: Kite usually switches the day after,
      // so wait for it rather than treat today's real gap as a roll.
      if (first === last && lastIsExpiry) continue;
      switches.add(best);
    }
    const out = new Array(candles.length), rolls = [];
    let f = 1;
    for (let i = candles.length - 1; i >= 0; i--) {
      const k = candles[i];
      out[i] = f === 1 ? k : { ...k, o: k.o * f, h: k.h * f, l: k.l * f, c: k.c * f };
      if (switches.has(i) && i > 0) { const r = k.o / candles[i - 1].c; rolls.push({ t: k.t, factor: r }); f *= r; }
    }
    return { candles: out, rolls: rolls.reverse() };
  }

  /** Group candles into IST calendar-day sessions: [{date, t, o, h, l, c, from, to}] (from/to = candle indexes). */
  function sessions(candles) {
    const out = [];
    candles.forEach((k, i) => {
      const date = istDate(k.t), s = out[out.length - 1];
      if (!s || s.date !== date) out.push({ date, t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, from: i, to: i });
      else { s.h = Math.max(s.h, k.h); s.l = Math.min(s.l, k.l); s.c = k.c; s.to = i; }
    });
    return out;
  }

  /**
   * Session returns and rolling volatility for an expected-move band.
   * r[j] = c[j]/c[j-1] − 1, except roll sessions (in `rolls`) use c[j]/o[j] − 1 so the contract-switch gap
   * is not counted as a move. sigma[i] = sample stdev of r over the n sessions ending at i: known at
   * session i's close and used for session i+1 (no look-ahead). null until n returns exist.
   */
  function sessionVol(sess, n, rolls) {
    const r = sess.map((s, j) => (j === 0 ? null : rolls && rolls.has(j) ? s.c / s.o - 1 : s.c / sess[j - 1].c - 1));
    const sigma = new Array(sess.length).fill(null);
    for (let i = n; i < sess.length; i++) {
      let m = 0, v = 0;
      for (let j = i - n + 1; j <= i; j++) m += r[j];
      m /= n;
      for (let j = i - n + 1; j <= i; j++) v += (r[j] - m) ** 2;
      sigma[i] = Math.sqrt(v / (n - 1));
    }
    return { r, sigma };
  }

  /** Day of month of the n-th given weekday (0 = Sun) in month m (1..12). */
  function nthWeekday(y, m, wd, n) { const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return 1 + ((wd - first + 7) % 7) + 7 * (n - 1); }
  /** Unix seconds of a US Eastern wall-clock time on date 'YYYY-MM-DD' (DST: 2nd Sunday of March to 1st Sunday of November). */
  function etToUnix(date, hh, mm) {
    const y = +date.slice(0, 4), m = +date.slice(5, 7), d = +date.slice(8, 10), md = m * 100 + d;
    const dst = md >= 300 + nthWeekday(y, 3, 0, 2) && md < 1100 + nthWeekday(y, 11, 0, 1);
    return Date.UTC(y, m - 1, d, hh + (dst ? 4 : 5), mm) / 1000;
  }
  /**
   * Scheduled EIA weekly report times (unix seconds) between from and to:
   * 'gas' = natural gas storage report, Thursday 10:30 AM ET (Thanksgiving week: Wednesday 12:00 PM ET);
   * 'oil' = petroleum status report, Wednesday 10:30 AM ET. Other holiday shifts are not modelled.
   */
  function eiaTimes(kind, from, to) {
    const out = [];
    for (let d = Math.floor((from - 2 * 86400) / 86400) * DAY; d <= to * 1000 + DAY; d += DAY) {
      const dt = new Date(d), wd = dt.getUTCDay(), date = dt.toISOString().slice(0, 10);
      let t = null;
      if (kind === 'oil' && wd === 3) t = etToUnix(date, 10, 30);
      if (kind === 'gas') {
        const y = dt.getUTCFullYear(), thanks = dt.getUTCMonth() === 10 ? nthWeekday(y, 11, 4, 4) : 0;
        if (wd === 4 && dt.getUTCDate() !== thanks) t = etToUnix(date, 10, 30);
        if (wd === 3 && thanks && dt.getUTCDate() === thanks - 1) t = etToUnix(date, 12, 0);
      }
      if (t != null && t >= from && t <= to) out.push(t);
    }
    return out;
  }

  function zeros(symbols) { const o = {}; for (const s of symbols) o[s] = 0; return o; }

  return { align, rebase, normalize, chainIndex, donchian, donchianSeries, fibLevels, resampleWeekly, pearson, rollingCorrelation, directionalAgreement, returns, ema, relVolume, basketVolume, rsi,
    heikinAshi, istDate, ngExpiry, crudeExpiry, mcxExpiry, rollIndexes, backAdjust, sessions, sessionVol, nthWeekday, etToUnix, eiaTimes };
});
