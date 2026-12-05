'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../public/strategy.js');
const C = require('../public/calc.js');

const DAY = 86400;
const K = (i, o, h, l, c) => ({ t: 1700000000 + i * DAY, o, h, l, c, v: 1 });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
// zero-cost config, length 3, so fib levels are easy to compute by hand
const base = { length: 3, fibRatio: 0.786, rr: 3, capital: 100000, riskPct: 1, brokeragePct: 0, slippagePct: 0 };

// Candles 0-2 build the channel: H=110, L=90 -> basis 100, range 10, fib0.786 = 92.14
function setup(rest) {
  return [K(0, 100, 110, 95, 100), K(1, 95, 100, 90, 91), K(2, 91, 95, 90, 91), ...rest];
}

test('fib level used by the engine equals the indicator formula', () => {
  const c = setup([]);
  const r = S.run(c, base);
  const dc = C.donchianSeries(c, 3)[2];
  near(r.fib[2], C.fibLevels(dc.basis, dc.lower, [0.786])[0]);
  near(r.fib[2], 100 - 10 * 0.786);
});

test('enters on confirmed crossover at close, stop = signal low, 1:3 target, exits at target', () => {
  // candle 3 crosses: prev close 91 <= fib, close 94 > fib (window H110 L90 still)
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 100, 93.5, 99), K(5, 99, 107, 98, 106)]);
  const r = S.run(c, base);
  assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  near(t.entryPrice, 94); near(t.stop, 92); near(t.target, 94 + 2 * 3);
  assert.equal(t.exitReason, 'Target'); near(t.exitPrice, 100);
  assert.equal(t.qty, Math.floor(1000 / 2)); // 1% of 100000 / risk 2
  near(t.net, 500 * 6);
  assert.equal(t.bars, 1);
});

test('no entry when price is merely above the level (no crossover)', () => {
  const c = [K(0, 100, 110, 95, 100), K(1, 99, 100, 90, 99), K(2, 99, 100, 95, 99), K(3, 99, 101, 98, 100)];
  assert.equal(S.run(c, base).trades.length, 0);
});

test('stop wins when stop and target are both touched in one candle', () => {
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 101, 91, 95)]);
  const t = S.run(c, base).trades[0];
  assert.equal(t.exitReason, 'Stop-loss'); near(t.exitPrice, 92);
});

test('gap down through the stop fills at the open', () => {
  const c = setup([K(3, 91, 95, 92, 94), K(4, 88, 89, 87, 88)]);
  const t = S.run(c, base).trades[0];
  assert.equal(t.exitReason, 'Stop-loss (gap)'); near(t.exitPrice, 88);
});

test('exits are not checked on the entry candle; only one position at a time', () => {
  // entry candle's low (92) equals the stop, must not exit on the same candle
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 95, 93, 94), K(5, 94, 95, 93, 94)]);
  const r = S.run(c, base);
  assert.equal(r.trades.length, 0);
  assert.ok(r.open);
  near(r.open.entryPrice, 94);
});

test('zero-risk trades are skipped', () => {
  // signal candle low == close -> risk 0
  const c = setup([K(3, 94, 94, 94, 94)]);
  const r = S.run(c, base);
  assert.equal(r.trades.length, 0); assert.equal(r.open, null);
  assert.equal(r.skipped[0].reason, 'Zero or negative risk');
});

test('brokerage and slippage reduce P&L', () => {
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 100, 93.5, 99), K(5, 99, 107, 98, 106)]);
  const t = S.run(c, { ...base, brokeragePct: 0.1, slippagePct: 0.1 }).trades[0];
  const entry = 94 * 1.001, stop = 92, risk = entry - stop, target = entry + 3 * risk;
  near(t.entryPrice, entry); near(t.target, target);
  const qty = Math.floor(1000 / risk);
  assert.equal(t.qty, qty);
  const exitFill = target * 0.999;
  near(t.net, exitFill * qty * 0.999 - entry * qty * 1.001, 1e-6);
});

test('unconfirmed (still forming) candle never creates a signal', () => {
  const c = setup([K(3, 91, 95, 92, 94)]);
  const r = S.run(c, base, { confirmed: i => i < 3 });
  assert.equal(r.signals, 0); assert.equal(r.open, null);
});

test('ATR matches Wilder RMA seeded with SMA', () => {
  const c = [K(0, 10, 12, 9, 11), K(1, 11, 13, 10, 12), K(2, 12, 12, 8, 9), K(3, 9, 11, 9, 10)];
  const a = S.atr(c, 2);
  assert.equal(a[0], null);
  near(a[1], (3 + 3) / 2);                     // TR0 = 3, TR1 = max(3,2,1) = 3
  near(a[2], (3 * 1 + 4) / 2);                 // TR2 = max(4, 0, 4) = 4
  near(a[3], (a[2] * 1 + 2) / 2);              // TR3 = max(2, 2, 0) = 2
});

test('metrics: win rate, profit factor, drawdown, streaks, period returns', () => {
  const trades = [{ net: 300 }, { net: -100 }, { net: -100 }, { net: 300 }];
  const eq = [{ t: 0, value: 1000 }, { t: DAY * 40, value: 1300 }, { t: DAY * 80, value: 1100 }, { t: DAY * 120, value: 1400 }];
  const m = S.metrics(trades, eq, 1000);
  assert.equal(m.winRate, 0.5); near(m.profitFactor, 3); near(m.actualRR, 3);
  near(m.maxDrawdown, 1100 / 1300 - 1); assert.equal(m.maxConsecLosses, 2); assert.equal(m.maxConsecWins, 1);
  near(m.totalReturn, 0.4);
  near(m.monthly.reduce((a, p) => a * (1 + p.ret), 1), 1.4);
});

test('CSV export has all required columns and escapes', () => {
  const t = { id: 1, entryT: 0, entryPrice: 1, fibAtEntry: 1, stop: 1, target: 1, exitT: 0, exitPrice: 1, bars: 1, qty: 1, net: 1, retPct: 1, exitReason: 'Stop-loss, gap' };
  const csv = S.toCSV([t], () => '2026-01-01').split('\n');
  assert.equal(csv[0].split(',').length, 13);
  assert.ok(csv[1].endsWith('"Stop-loss, gap"'));
});

test('6,000 candles backtest is fast', () => {
  let p = 100, seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const c = [];
  for (let i = 0; i < 6000; i++) { const o = p; p *= 1 + (rnd() - 0.5) * 0.04; c.push(K(i, o, Math.max(o, p) * 1.01, Math.min(o, p) * 0.99, p)); }
  const t0 = Date.now(); const r = S.run(c, { ...S.DEFAULTS }); const ms = Date.now() - t0;
  assert.ok(ms < 500, `took ${ms}ms`);
  // no overlapping positions
  for (let i = 1; i < r.trades.length; i++) assert.ok(r.trades[i].entryIdx >= r.trades[i - 1].exitIdx);
});

test('EMA matches TradingView-style ema seeded with SMA', () => {
  const c = [10, 11, 12, 13].map((v, i) => K(i, v, v, v, v));
  const e = S.ema(c, 2);
  assert.equal(e[0], null); near(e[1], 10.5);
  near(e[2], (2 / 3) * 12 + (1 / 3) * 10.5); near(e[3], (2 / 3) * 13 + (1 / 3) * e[2]);
});

test('trend filter: basisRising blocks the crossover when the channel basis is falling', () => {
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 100, 93.5, 99), K(5, 99, 107, 98, 106)]);
  // basis at candle 3 = 95, at candle 2 = 100 -> falling
  const r = S.run(c, { ...base, trendFilter: 'basisRising', trendLookback: 1 });
  assert.equal(r.trades.length, 0); assert.equal(r.filtered, 1); assert.equal(r.signals, 0);
  assert.equal(S.run(c, { ...base, trendFilter: 'none' }).trades.length, 1);
});

test('trend filter: ema requires close above EMA, and no entry before EMA exists', () => {
  const c = setup([K(3, 91, 95, 92, 94), K(4, 94, 100, 93.5, 99), K(5, 99, 107, 98, 106)]);
  assert.equal(S.run(c, { ...base, trendFilter: 'ema', emaLen: 10 }).trades.length, 0); // EMA not available yet
  const r = S.run(c, { ...base, trendFilter: 'ema', emaLen: 3 });
  // EMA(3) at candle 3: seed SMA(100,91,91)=94 at i=2, then 0.5*94 + 0.5*94 = 94 -> close 94 is NOT > 94
  assert.equal(r.trades.length, 0); assert.equal(r.filtered, 1);
});

test('split: IS and OOS are independent runs from the same capital, divided at splitDate', () => {
  let p = 100, seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const c = [];
  for (let i = 0; i < 3000; i++) { const o = p; p *= 1 + (rnd() - 0.5) * 0.05; c.push(K(i, o, Math.max(o, p) * 1.01, Math.min(o, p) * 0.99, p)); }
  const split = new Date((c[2000].t + 19800) * 1000).toISOString().slice(0, 10);
  const r = S.runSplit(c, { ...S.DEFAULTS, length: 50, splitDate: split });
  const day = t => new Date((t + 19800) * 1000).toISOString().slice(0, 10);
  assert.ok(r.is.equity.every(e => day(e.t) < split));
  assert.ok(r.oos.equity.every(e => day(e.t) >= split));
  assert.ok(r.oos.trades.every(t => day(t.entryT) >= split));
  assert.equal(r.is.metrics.initial, S.DEFAULTS.capital); assert.equal(r.oos.metrics.initial, S.DEFAULTS.capital);
  assert.ok(r.is.trades.length > 0 && r.oos.trades.length > 0);
  assert.equal(S.runSplit(c, { ...S.DEFAULTS, splitDate: '' }), null);
  assert.ok(S.runSplit(c, { ...S.DEFAULTS, from: '2030-01-01', splitDate: split }).error);
});

test('volume confirmation blocks crossovers below the RVOL multiplier', () => {

  const mk = (closes) => closes.map((c, i) => ({ t: 1e9 + i * 86400, o: c, h: c + 1, l: c, c, v: 100 }));
  const closes = [10, 10, 10, 10, 10, 9, 8, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  const base = { length: 5, fibRatio: 0.786, rr: 3, slMethod: 'fixedPct', slPct: 5 };
  const plain = S.run(mk(closes), base);
  assert.ok(plain.signals >= 1);
  const blocked = S.run(mk(closes), { ...base, volConfirm: true, volLen: 3, volMult: 1.5 });
  assert.equal(blocked.signals, 0);
  assert.equal(blocked.volFiltered, plain.signals);
  const rvol = closes.map(() => 2);  // externally supplied (basket) RVOL passes
  assert.equal(S.run(mk(closes), { ...base, volConfirm: true, volMult: 1.5 }, { rvol }).signals, plain.signals);
});
