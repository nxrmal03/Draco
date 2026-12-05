// RSI Momentum Breakout strategy: pure backtest engine (long on RSI crossing above the upper level,
// short on RSI crossing below the lower level). No DOM, no chart, no broker calls.
// Works in the browser (window.RsiStrategy) and in node tests. Simulation only — never places orders.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./calc.js'), require('./strategy.js'));
  else root.RsiStrategy = factory(root.Calc, root.Strategy);
})(typeof self !== 'undefined' ? self : this, function (Calc, Strategy) {
  'use strict';

  const DEFAULTS = {
    rsiLen: 14,
    upper: 70,            // long when RSI crosses above
    lower: 30,            // short when RSI crosses below
    rsiRr: 2,             // reward : risk (separate from the Donchian strategy's rr)
    direction: 'both',    // long | short | both
    rsiSl: 'signal',      // signal (signal-candle low/high) | atr | fixed
    rsiSlPct: 2,          // fixed distance, % of entry
    atrLen: 14,
    atrMult: 2,
    execution: 'close',   // close = signal close | nextOpen = next candle's open
  };

  const istDay = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);

  /**
   * candles: [{t,o,h,l,c}] of ONE series in consistent price units (actual prices, or the basket index —
   * a constant rebasing factor doesn't change RSI, % moves or the stop/target geometry).
   * cfg: Strategy.DEFAULTS (capital, risk, costs, window) + DEFAULTS above.
   * opts.confirmed(i): whether candle i has closed. Signals only come from closed candles.
   */
  function run(candles, cfg, opts = {}) {
    cfg = { ...Strategy.DEFAULTS, ...DEFAULTS, ...cfg };
    const N = candles.length;
    const confirmed = opts.confirmed || (() => true);
    const rsi = Calc.rsi(candles.map(k => k.c), cfg.rsiLen);
    const atrs = cfg.rsiSl === 'atr' ? Strategy.atr(candles, cfg.atrLen) : null;
    const slip = cfg.slippagePct / 100, brk = cfg.brokeragePct / 100;
    const allowLong = cfg.direction !== 'short', allowShort = cfg.direction !== 'long';
    const inWindow = i => { const d = istDay(candles[i].t); return (!cfg.from || d >= cfg.from) && (!cfg.to || d <= cfg.to); };

    let cash = cfg.capital, pos = null, pending = null;
    const trades = [], equity = [], skipped = [];
    let signals = 0, ignored = 0;

    // Equity = cash + open position value. Long: qty × price. Short: the sale proceeds sit in cash, so
    // subtract the cost to buy back (qty × price). Both directions are fully cash-covered (no leverage).
    const mark = price => (pos ? (pos.dir * pos.qty * price) : 0);

    const closePos = (i, raw, reason) => {
      const fill = raw * (1 - pos.dir * slip);                 // sell lower (long) / buy higher (short)
      const value = fill * pos.qty, cost = value * brk;
      cash += pos.dir * value - cost;
      const gross = pos.dir * (fill - pos.entryPrice) * pos.qty;
      const net = gross - pos.entryCost - cost;
      trades.push({
        id: trades.length + 1, side: pos.dir === 1 ? 'long' : 'short',
        entryT: pos.entryT, entryIdx: pos.entryIdx, entryPrice: pos.entryPrice, signalT: pos.signalT, signalClose: pos.signalClose,
        rsiAtEntry: pos.rsiAtEntry, stop: pos.stop, target: pos.target, qty: pos.qty, risk: pos.risk,
        exitT: candles[i].t, exitIdx: i, exitPrice: fill, exitReason: reason, bars: i - pos.entryIdx,
        net, retPct: (net / (pos.entryPrice * pos.qty)) * 100, rMultiple: net / (pos.risk * pos.qty), costs: pos.entryCost + cost,
      });
      pos = null;
    };

    // Opens a position with fill price `raw` (before slippage) on candle i, from the signal on candle s.
    const open = (i, s, dir, raw) => {
      const k = candles[s];
      const entry = raw * (1 + dir * slip);                    // buy higher (long) / sell lower (short)
      let stop;
      if (cfg.rsiSl === 'atr') stop = atrs[s] == null ? null : entry - dir * cfg.atrMult * atrs[s];
      else if (cfg.rsiSl === 'fixed') stop = entry * (1 - dir * cfg.rsiSlPct / 100);
      else stop = dir === 1 ? k.l : k.h;
      const risk = stop == null ? NaN : dir * (entry - stop);
      if (!(risk > 0)) {
        skipped.push({ t: candles[i].t, reason: stop == null ? 'ATR not available yet' : i !== s ? 'Gapped past the stop' : 'Zero or negative risk' });
        return;
      }
      const byRisk = Math.floor((cash * cfg.riskPct / 100) / risk);
      const byCash = Math.floor(cash / (entry * (1 + brk)));
      const qty = Math.min(byRisk, byCash);
      if (qty < 1) { skipped.push({ t: candles[i].t, reason: 'Position size below 1 share' }); return; }
      const value = entry * qty, cost = value * brk;
      cash -= dir * value + cost;
      pos = {
        dir, entryT: candles[i].t, entryIdx: i, entryPrice: entry, signalT: k.t, signalClose: k.c, rsiAtEntry: rsi[s],
        stop, target: entry + dir * risk * cfg.rsiRr, risk, qty, entryCost: cost,
      };
    };

    let started = false, lastIdx = null;
    for (let i = 0; i < N; i++) {
      const k = candles[i], win = inWindow(i);
      if (!win && !started) continue;
      if (win) started = true;

      // ---- next-open execution of yesterday's signal ----
      if (pending && !pos) {
        if (win) open(i, pending.s, pending.dir, k.o);
        pending = null;
      }

      // ---- exits. Signal-close entries: from the candle after entry. Next-open entries happen at the
      // open, so the rest of that candle can already hit the stop/target. Stop wins ties; gaps fill at the open.
      if (pos && (i > pos.entryIdx || (cfg.execution === 'nextOpen' && i === pos.entryIdx))) {
        const L = pos.dir === 1, gapOpen = i > pos.entryIdx;
        if (gapOpen && (L ? k.o <= pos.stop : k.o >= pos.stop)) closePos(i, k.o, 'Stop-loss (gap)');
        else if (gapOpen && (L ? k.o >= pos.target : k.o <= pos.target)) closePos(i, k.o, 'Target (gap)');
        else if (L ? k.l <= pos.stop : k.h >= pos.stop) closePos(i, pos.stop, 'Stop-loss');
        else if (L ? k.h >= pos.target : k.l <= pos.target) closePos(i, pos.target, 'Target');
      }

      // ---- signals: fresh RSI crossover on a closed candle ----
      if (win && i > 0 && confirmed(i) && rsi[i] != null && rsi[i - 1] != null) {
        const longSig = allowLong && rsi[i - 1] <= cfg.upper && rsi[i] > cfg.upper;
        const shortSig = allowShort && rsi[i - 1] >= cfg.lower && rsi[i] < cfg.lower;
        if (longSig || shortSig) {
          if (pos || pending) ignored++;
          else {
            signals++;
            const dir = longSig ? 1 : -1;
            if (cfg.execution === 'nextOpen') { if (i + 1 < N) pending = { s: i, dir }; else skipped.push({ t: k.t, reason: 'Next candle not loaded yet' }); }
            else open(i, i, dir, k.c);
          }
        }
      }

      if (win) { equity.push({ t: k.t, value: cash + mark(k.c) }); lastIdx = i; }
      if (!win && started) break;
    }

    const openPos = pos && lastIdx != null ? {
      ...pos, side: pos.dir === 1 ? 'long' : 'short', markT: candles[lastIdx].t, markPrice: candles[lastIdx].c,
      unrealized: pos.dir * (candles[lastIdx].c - pos.entryPrice) * pos.qty - pos.entryCost,
    } : null;
    const m = Strategy.metrics(trades, equity, cfg.capital);
    const L = trades.filter(t => t.side === 'long'), S = trades.filter(t => t.side === 'short');
    const wr = a => (a.length ? a.filter(t => t.net > 0).length / a.length : null);
    Object.assign(m, {
      longs: L.length, shorts: S.length, longWinRate: wr(L), shortWinRate: wr(S),
      netPnl: m.final - cfg.capital, avgBars: trades.length ? trades.reduce((a, t) => a + t.bars, 0) / trades.length : null,
    });
    return { trades, equity, skipped, signals, ignored, filtered: 0, volFiltered: 0, rsi, open: openPos, metrics: m };
  }

  const prevDay = d => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  function runSplit(candles, cfg, opts) {
    cfg = { ...Strategy.DEFAULTS, ...DEFAULTS, ...cfg };
    if (!cfg.splitDate) return null;
    if ((cfg.from && cfg.splitDate <= cfg.from) || (cfg.to && cfg.splitDate > cfg.to)) return { error: 'Split date must be inside the backtest window.' };
    return { is: run(candles, { ...cfg, to: prevDay(cfg.splitDate) }, opts), oos: run(candles, { ...cfg, from: cfg.splitDate }, opts) };
  }

  const CSV_COLS = ['Trade ID', 'Side', 'Signal date', 'Entry date', 'Entry price', 'RSI at signal', 'Stop-loss', 'Target', 'Exit date', 'Exit price', 'Holding period (candles)', 'Quantity', 'Net P&L', 'Return %', 'R multiple', 'Exit reason'];
  function toCSV(trades, fmtDate) {
    const q = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = trades.map(t => [t.id, t.side, fmtDate(t.signalT), fmtDate(t.entryT), t.entryPrice.toFixed(2), t.rsiAtEntry.toFixed(2), t.stop.toFixed(2), t.target.toFixed(2),
      fmtDate(t.exitT), t.exitPrice.toFixed(2), t.bars, t.qty, t.net.toFixed(2), t.retPct.toFixed(2), t.rMultiple.toFixed(2), t.exitReason]);
    return [CSV_COLS, ...rows].map(r => r.map(q).join(',')).join('\n');
  }

  return { DEFAULTS, run, runSplit, toCSV };
});
