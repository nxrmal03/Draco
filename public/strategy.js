// Donchian Fib 0.786 – Bullish Crossover Strategy: pure backtest engine.
// No DOM, no chart, no broker calls. Works in the browser (window.Strategy) and in node tests.
// Simulation only: it never places real orders.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./calc.js'));
  else root.Strategy = factory(root.Calc);
})(typeof self !== 'undefined' ? self : this, function (Calc) {
  'use strict';

  const DEFAULTS = {
    enabled: false,
    instrument: 'HDFCBANK',
    length: 100,          // Donchian length (candles of the selected timeframe)
    fibRatio: 0.786,      // entry Fibonacci level (Basis = 0, Lower = 1)
    rr: 3,                // reward : risk
    slMethod: 'signalLow', // signalLow | donchianLower | fixedPct | atr
    slPct: 5,             // fixed % below entry
    atrLen: 14,
    atrMult: 2,
    capital: 1000000,
    riskPct: 1,           // % of current equity risked per trade
    brokeragePct: 0.03,   // % of traded value, charged on entry and exit
    slippagePct: 0.05,    // % adverse price move on entry and exit fills
    from: '',             // backtest window (YYYY-MM-DD, IST); empty = all loaded data
    to: '',
    trendFilter: 'none',  // none | basisRising | ema — entries only when the trend condition holds at the signal candle
    trendLookback: 20,    // basisRising: basis now > basis N candles ago
    emaLen: 200,          // ema: signal close > EMA(emaLen)
    volConfirm: false,    // entries only when relative volume at the signal candle >= volMult
    volLen: 20,           // RVOL baseline: average volume of the previous volLen candles
    volMult: 1.5,
    splitDate: '',        // in-sample < splitDate <= out-of-sample (YYYY-MM-DD); empty = no split
  };

  /** Wilder ATR, same as TradingView ta.atr (RMA seeded with SMA). null until n true ranges exist. */
  function atr(candles, n) {
    const out = new Array(candles.length).fill(null);
    let sum = 0, prev = null;
    for (let i = 0; i < candles.length; i++) {
      const k = candles[i];
      const tr = i === 0 ? k.h - k.l : Math.max(k.h - k.l, Math.abs(k.h - candles[i - 1].c), Math.abs(k.l - candles[i - 1].c));
      if (i < n) { sum += tr; if (i === n - 1) { prev = sum / n; out[i] = prev; } }
      else { prev = (prev * (n - 1) + tr) / n; out[i] = prev; }
    }
    return out;
  }

  /** EMA like TradingView ta.ema (alpha = 2/(n+1)), seeded with the SMA of the first n closes; null before. */
  /** EMA of closes (shared implementation in calc.js). */
  function ema(candles, n) { return Calc.ema(candles.map(k => k.c), n); }

  const istDay = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);

  /**
   * Run the backtest.
   * candles: [{t,o,h,l,c}] sorted, actual OHLC of ONE instrument.
   * opts.confirmed(i) -> boolean: whether candle i has closed (default: all closed).
   * opts.rvol: optional relative-volume array aligned with candles (e.g. basket RVOL); default = Calc.relVolume of candle volumes.
   * Returns { trades, equity:[{t,value}], skipped, signals, fib:[], metrics, open }.
   */
  function run(candles, cfg, opts = {}) {
    cfg = { ...DEFAULTS, ...cfg };
    const N = candles.length;
    const confirmed = opts.confirmed || (() => true);
    const dc = Calc.donchianSeries(candles, cfg.length);
    const fib = dc.map(p => Calc.fibLevels(p.basis, p.lower, [cfg.fibRatio])[0]);
    const atrs = cfg.slMethod === 'atr' ? atr(candles, cfg.atrLen) : null;
    const emas = cfg.trendFilter === 'ema' ? ema(candles, cfg.emaLen) : null;
    // Trend condition at candle i, using only candles <= i. Unknown (not enough history) = no entry.
    const trendOk = i => {
      if (cfg.trendFilter === 'basisRising') {
        const j = i - cfg.trendLookback;
        return j >= 0 && dc[i].basis != null && dc[j].basis != null && dc[i].basis > dc[j].basis;
      }
      if (cfg.trendFilter === 'ema') return emas[i] != null && candles[i].c > emas[i];
      return true;
    };
    let filtered = 0, volFiltered = 0;
    const rv = cfg.volConfirm ? (opts.rvol || Calc.relVolume(candles.map(k => k.v), cfg.volLen)) : null;
    const volOk = i => !rv || (rv[i] != null && rv[i] >= cfg.volMult); // unknown RVOL = no entry
    const slip = cfg.slippagePct / 100, brk = cfg.brokeragePct / 100;
    const inWindow = i => {
      const d = istDay(candles[i].t);
      return (!cfg.from || d >= cfg.from) && (!cfg.to || d <= cfg.to);
    };

    let cash = cfg.capital;
    let pos = null;
    const trades = [], equity = [], skipped = [];
    let signals = 0;

    const closePos = (i, rawPrice, reason) => {
      const fill = rawPrice * (1 - slip);
      const value = fill * pos.qty;
      const cost = value * brk;
      cash += value - cost;
      const net = value - cost - pos.costBasis;
      trades.push({
        id: trades.length + 1,
        entryT: pos.entryT, entryIdx: pos.entryIdx, entryPrice: pos.entryPrice, signalClose: pos.signalClose,
        fibAtEntry: pos.fibAtEntry, stop: pos.stop, target: pos.target, qty: pos.qty, risk: pos.risk,
        exitT: candles[i].t, exitIdx: i, exitPrice: fill, exitReason: reason,
        bars: i - pos.entryIdx,
        net, retPct: (net / pos.costBasis) * 100, rMultiple: net / (pos.risk * pos.qty),
        costs: pos.entryCost + cost,
      });
      pos = null;
    };

    let started = false, lastIdx = null;
    for (let i = 0; i < N; i++) {
      const k = candles[i];
      const win = inWindow(i);
      if (!win && !started) continue;
      if (win) started = true;

      // ---- exits: only from the candle after entry; stop wins ties; gaps fill at the open.
      // A touch inside a still-forming candle has already happened, so exits don't wait for the close.
      if (pos && i > pos.entryIdx) {
        if (k.o <= pos.stop) closePos(i, k.o, 'Stop-loss (gap)');
        else if (k.o >= pos.target) closePos(i, k.o, 'Target (gap)');
        else if (k.l <= pos.stop) closePos(i, pos.stop, 'Stop-loss');
        else if (k.h >= pos.target) closePos(i, pos.target, 'Target');
      }

      // ---- entries: confirmed bullish crossover of close over the dynamic fib level ----
      if (!pos && win && i > 0 && confirmed(i) && fib[i] != null && fib[i - 1] != null) {
        const prevC = candles[i - 1].c;
        const cross = prevC <= fib[i - 1] && k.c > fib[i];
        if (cross && !trendOk(i)) filtered++;
        else if (cross && !volOk(i)) volFiltered++;
        else if (prevC <= fib[i - 1] && k.c > fib[i]) {
          signals++;
          const entry = k.c * (1 + slip);
          let stop;
          if (cfg.slMethod === 'donchianLower') stop = dc[i].lower;
          else if (cfg.slMethod === 'fixedPct') stop = entry * (1 - cfg.slPct / 100);
          else if (cfg.slMethod === 'atr') stop = atrs[i] == null ? null : entry - cfg.atrMult * atrs[i];
          else stop = k.l;
          const risk = stop == null ? NaN : entry - stop;
          if (!(risk > 0)) { skipped.push({ t: k.t, reason: stop == null ? 'ATR not available yet' : 'Zero or negative risk' }); }
          else {
            const eq = cash;
            const byRisk = Math.floor((eq * cfg.riskPct / 100) / risk);
            const byCash = Math.floor(cash / (entry * (1 + brk)));
            const qty = Math.min(byRisk, byCash);
            if (qty < 1) skipped.push({ t: k.t, reason: 'Position size below 1 share' });
            else {
              const value = entry * qty, cost = value * brk;
              cash -= value + cost;
              pos = {
                entryT: k.t, entryIdx: i, entryPrice: entry, signalClose: k.c, fibAtEntry: fib[i],
                stop, target: entry + risk * cfg.rr, risk, qty, costBasis: value + cost, entryCost: cost,
              };
            }
          }
        }
      }

      if (win) { equity.push({ t: k.t, value: cash + (pos ? pos.qty * k.c : 0) }); lastIdx = i; }
      if (!win && started) break;
    }

    // Still open at the end of the window: report it, and mark to market (not closed).
    const open = pos && lastIdx != null
      ? { ...pos, markT: candles[lastIdx].t, markPrice: candles[lastIdx].c, unrealized: candles[lastIdx].c * pos.qty - pos.costBasis }
      : null;
    return { trades, equity, skipped, signals, filtered, volFiltered, fib, dc, open, metrics: metrics(trades, equity, cfg.capital) };
  }

  const prevDay = d => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);

  /**
   * In-sample / out-of-sample split. Two independent runs, each starting from the initial capital:
   * IS = [from, splitDate - 1 day], OOS = [splitDate, to]. The OOS run may use candles before
   * splitDate only to warm up indicators (past data, so no look-ahead); it can't open a trade there.
   */
  function runSplit(candles, cfg, opts) {
    cfg = { ...DEFAULTS, ...cfg };
    if (!cfg.splitDate) return null;
    if ((cfg.from && cfg.splitDate <= cfg.from) || (cfg.to && cfg.splitDate > cfg.to)) return { error: 'Split date must be inside the backtest window.' };
    const is = run(candles, { ...cfg, to: prevDay(cfg.splitDate) }, opts);
    const oos = run(candles, { ...cfg, from: cfg.splitDate }, opts);
    return { is, oos };
  }

  function metrics(trades, equity, capital) {
    const final = equity.length ? equity[equity.length - 1].value : capital;
    const wins = trades.filter(t => t.net > 0), losses = trades.filter(t => t.net <= 0);
    const grossWin = wins.reduce((a, t) => a + t.net, 0), grossLoss = -losses.reduce((a, t) => a + t.net, 0);
    let peak = -Infinity, maxDD = 0;
    const drawdown = equity.map(p => { peak = Math.max(peak, p.value); const dd = p.value / peak - 1; maxDD = Math.min(maxDD, dd); return { t: p.t, value: dd * 100 }; });
    let cw = 0, cl = 0, maxW = 0, maxL = 0;
    for (const t of trades) { if (t.net > 0) { cw++; cl = 0; } else { cl++; cw = 0; } maxW = Math.max(maxW, cw); maxL = Math.max(maxL, cl); }
    const years = equity.length > 1 ? (equity[equity.length - 1].t - equity[0].t) / (365.25 * 86400) : 0;
    const avgWin = wins.length ? grossWin / wins.length : 0;
    const avgLoss = losses.length ? -grossLoss / losses.length : 0;
    return {
      initial: capital, final, totalReturn: final / capital - 1,
      cagr: years > 0 && final > 0 ? Math.pow(final / capital, 1 / years) - 1 : null,
      years, total: trades.length, wins: wins.length, losses: losses.length,
      winRate: trades.length ? wins.length / trades.length : null,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : null),
      maxDrawdown: maxDD, avgWin, avgLoss,
      actualRR: avgLoss < 0 ? avgWin / -avgLoss : null,
      maxConsecWins: maxW, maxConsecLosses: maxL,
      drawdown, monthly: periodReturns(equity, capital, 7), annual: periodReturns(equity, capital, 4),
    };
  }

  /** Returns per calendar period (month: keyLen 7 "YYYY-MM", year: 4 "YYYY") from period-end equity. */
  function periodReturns(equity, capital, keyLen) {
    const out = [];
    let prevEnd = capital, curKey = null, curEnd = null;
    for (const p of equity) {
      const key = istDay(p.t).slice(0, keyLen);
      if (key !== curKey) {
        if (curKey) { out.push({ key: curKey, ret: curEnd / prevEnd - 1 }); prevEnd = curEnd; }
        curKey = key;
      }
      curEnd = p.value;
    }
    if (curKey) out.push({ key: curKey, ret: curEnd / prevEnd - 1 });
    return out;
  }

  const CSV_COLS = ['Trade ID', 'Entry date', 'Entry price', 'Fib value at entry', 'Stop-loss', 'Target', 'Exit date', 'Exit price', 'Holding period (candles)', 'Quantity', 'Net P&L', 'Return %', 'Exit reason'];
  function toCSV(trades, fmtDate) {
    const q = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = trades.map(t => [t.id, fmtDate(t.entryT), t.entryPrice.toFixed(2), t.fibAtEntry.toFixed(2), t.stop.toFixed(2), t.target.toFixed(2),
      fmtDate(t.exitT), t.exitPrice.toFixed(2), t.bars, t.qty, t.net.toFixed(2), t.retPct.toFixed(2), t.exitReason]);
    return [CSV_COLS, ...rows].map(r => r.map(q).join(',')).join('\n');
  }

  return { DEFAULTS, run, runSplit, atr, ema, metrics, periodReturns, toCSV };
});
