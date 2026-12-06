'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../public/calc.js');

const k = (t, c) => ({ t, o: c, h: c, l: c, c, v: 1 });

test('rebase starts at 100', () => {
  const r = C.rebase([k(1, 50), k(2, 55), k(3, 45)], 1);
  assert.deepEqual(r.map(p => +p.value.toFixed(6)), [100, 110, 90]);
});

test('normalize sums to 1 over selected only', () => {
  const w = C.normalize({ A: 10.71, B: 9.72, C: 5 }, ['A', 'B']);
  assert.ok(Math.abs(w.A + w.B - 1) < 1e-12);
  assert.equal(w.C, undefined);
});

test('chain-linked basket matches hand calculation', () => {
  const series = { A: [k(1, 100), k(2, 110), k(3, 99)], B: [k(1, 100), k(2, 100), k(3, 120)] };
  const al = C.align(series, ['A', 'B']);
  const pts = C.chainIndex(al, ['A', 'B'], { A: 0.5, B: 0.5 });
  assert.equal(pts[0].value, 100);
  assert.ok(Math.abs(pts[1].value - 105) < 1e-9);           // 0.5*10% + 0
  assert.ok(Math.abs(pts[2].value - 105 * (1 + 0.5 * -0.1 + 0.5 * 0.2)) < 1e-9);
});

test('missing candle is excluded, never a zero return', () => {
  const series = { A: [k(1, 100), k(2, 110), k(3, 121)], B: [k(1, 100), k(3, 100)] };
  const al = C.align(series, ['A', 'B']);
  assert.deepEqual(al.common, [1, 3]);
  assert.deepEqual(al.dropped, [{ t: 2, missing: ['B'] }]);
  const pts = C.chainIndex(al, ['A', 'B'], { A: 1, B: 0 });
  // A's return spans t1 -> t3 (21%), not split into a fake 0% day.
  assert.ok(Math.abs(pts[1].value - 121) < 1e-9);
});

test('contribution view sums raw weights', () => {
  const series = { A: [k(1, 100), k(2, 110)] };
  const al = C.align(series, ['A']);
  const pts = C.chainIndex(al, ['A'], { A: 0.1071 });
  assert.ok(Math.abs(pts[1].ret - 0.01071) < 1e-12);
});

test('donchian channel uses rolling high/low', () => {
  const pts = [{ t: 1, h: 10, l: 5 }, { t: 2, h: 12, l: 7 }, { t: 3, h: 9, l: 4 }, { t: 4, h: 8, l: 6 }];
  const dc = C.donchian(pts, 3);
  assert.deepEqual(dc, [
    { t: 3, upper: 12, lower: 4, middle: 8 },
    { t: 4, upper: 12, lower: 4, middle: 8 },
  ]);
  assert.deepEqual(C.donchian(pts, 5), []);
});

// Reference implementation of TradingView's formulas (brute force) for validation.
function tvReference(pts, n) {
  return pts.map((_, i) => {
    if (i < n - 1) return { upper: null, lower: null, basis: null };
    let hi = -Infinity, lo = Infinity;
    for (let j = i - n + 1; j <= i; j++) { hi = Math.max(hi, pts[j].h); lo = Math.min(lo, pts[j].l); }
    return { upper: hi, lower: lo, basis: (hi + lo) / 2 };
  });
}

test('donchianSeries matches TradingView highest/lowest on 6,500 candles', () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let p = 100; const pts = [];
  for (let i = 0; i < 6500; i++) { p *= 1 + (rnd() - 0.5) * 0.04; const h = p * (1 + rnd() * 0.02), l = p * (1 - rnd() * 0.02); pts.push({ t: i, h, l }); }
  for (const n of [1, 20, 200]) {
    const got = C.donchianSeries(pts, n), ref = tvReference(pts, n);
    assert.equal(got.length, pts.length);
    for (let i = 0; i < pts.length; i++) {
      assert.equal(got[i].upper, ref[i].upper); assert.equal(got[i].lower, ref[i].lower); assert.equal(got[i].basis, ref[i].basis);
    }
  }
});

test('donchianSeries returns null until lookback and has no look-ahead', () => {
  const pts = [{ t: 1, h: 5, l: 4 }, { t: 2, h: 6, l: 3 }, { t: 3, h: 99, l: 1 }];
  const dc = C.donchianSeries(pts, 2);
  assert.equal(dc[0].upper, null);
  assert.deepEqual(dc[1], { t: 2, upper: 6, lower: 3, basis: 4.5 }); // not influenced by t=3
});

test('fibLevels span basis (0) to lower (1) only', () => {
  const lv = C.fibLevels(80, 60, [0, 0.236, 0.5, 0.618, 1]);
  assert.deepEqual(lv.map(x => +x.toFixed(6)), [80, 75.28, 70, 67.64, 60]);
  assert.deepEqual(C.fibLevels(null, 60, [0.5]), [null]);
});

test('resampleWeekly aggregates OHLCV per IST week', () => {
  const day = (y, m, d) => Date.UTC(y, m - 1, d) / 1000 - 19800; // 00:00 IST
  const w = C.resampleWeekly([
    { t: day(2026, 11, 30), o: 10, h: 12, l: 9, c: 11, v: 1 },  // Mon
    { t: day(2026, 12, 4), o: 11, h: 15, l: 10, c: 14, v: 2 },  // Fri
    { t: day(2026, 12, 7), o: 14, h: 14, l: 8, c: 9, v: 3 },    // next Mon
  ]);
  assert.deepEqual(w, [
    { t: day(2026, 11, 30), o: 10, h: 15, l: 9, c: 14, v: 3 },
    { t: day(2026, 12, 7), o: 14, h: 14, l: 8, c: 9, v: 3 },
  ]);
});

test('pearson: perfect, inverse, and degenerate cases', () => {
  assert.ok(Math.abs(C.pearson([1, 2, 3, 4], [2, 4, 6, 8]) - 1) < 1e-12);
  assert.ok(Math.abs(C.pearson([1, 2, 3, 4], [8, 6, 4, 2]) + 1) < 1e-12);
  assert.equal(C.pearson([1, 1, 1], [1, 2, 3]), null);
  assert.equal(C.pearson([1, 2], [1, 2]), null);
});

test('rollingCorrelation equals pearson on each trailing window (no look-ahead)', () => {
  let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const x = [], y = [];
  for (let i = 0; i < 500; i++) { const a = rnd() - 0.5; x.push(a); y.push(0.6 * a + (rnd() - 0.5) * 0.4); }
  const r = C.rollingCorrelation(x, y, 20);
  for (let i = 0; i < 19; i++) assert.equal(r[i], null);
  for (let i = 19; i < 500; i++) assert.ok(Math.abs(r[i] - C.pearson(x.slice(i - 19, i + 1), y.slice(i - 19, i + 1))) < 1e-9);
  // changing a future value doesn't change past rolling values
  const y2 = y.slice(); y2[400] = 9;
  const r2 = C.rollingCorrelation(x, y2, 20);
  for (let i = 0; i < 400; i++) assert.equal(r2[i], r[i]);
});

test('directionalAgreement and returns', () => {
  assert.equal(C.directionalAgreement([0.1, -0.2, 0.3, 0], [0.2, 0.1, 0.1, 0]), 0.75);
  assert.deepEqual(C.returns([100, 110, 99]).map(v => +v.toFixed(6)), [0.1, -0.1]);
});

test('Calc.ema seeds with SMA and follows TradingView recursion', () => {
  const e = C.ema([10, 11, 12, 13], 2);
  assert.equal(e[0], null); assert.equal(e[1], 10.5);
  assert.ok(Math.abs(e[2] - ((2 / 3) * 12 + (1 / 3) * 10.5)) < 1e-12);
});

test('relVolume uses only previous candles as the baseline', () => {
  const r = C.relVolume([100, 100, 100, 300, 100], 3);
  assert.deepEqual(r.slice(0, 3), [null, null, null]);
  assert.equal(r[3], 3);                       // 300 / avg(100,100,100)
  assert.ok(Math.abs(r[4] - 100 / ((100 + 100 + 300) / 3)) < 1e-12);
  assert.equal(C.relVolume([0, 0, 5], 2)[2], null);      // zero baseline
  assert.equal(C.relVolume([1, NaN, 1, 1, 1], 2)[2], null); // missing volume in the window
  assert.equal(C.relVolume([1, NaN, 1, 1, 1], 2)[4], 1);    // recovers once it leaves the window
});

test('basketVolume weights each stock RVOL and sums turnover on common timestamps', () => {
  const k = (t, c, v) => ({ t, o: c, h: c, l: c, c, v });
  const series = { A: [k(1, 10, 100), k(2, 10, 100), k(3, 10, 200)], B: [k(1, 20, 50), k(2, 20, 50), k(3, 20, 50)] };
  const al = C.align(series, ['A', 'B']);
  const bv = C.basketVolume(series, al, ['A', 'B'], { A: 0.75, B: 0.25 }, 2);
  assert.equal(bv[1].rvol, null);
  assert.ok(Math.abs(bv[2].rvol - (0.75 * 2 + 0.25 * 1)) < 1e-12);
  assert.equal(bv[2].turnover, 10 * 200 + 20 * 50);
});

test('rsi matches Wilder smoothing', () => {
  const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00];
  const r = C.rsi(c, 14);
  assert.equal(r[13], null);
  // independent: first avg = mean of first 14 changes
  let g = 0, l = 0;
  for (let i = 1; i <= 14; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= 14; l /= 14;
  assert.ok(Math.abs(r[14] - (100 - 100 / (1 + g / l))) < 1e-9);
  const d = c[15] - c[14]; const g2 = (g * 13 + Math.max(d, 0)) / 14, l2 = (l * 13 + Math.max(-d, 0)) / 14;
  assert.ok(Math.abs(r[15] - (100 - 100 / (1 + g2 / l2))) < 1e-9);
  assert.ok(Math.abs(r[14] - 70.46) < 0.05); // classic Wilder example ≈ 70.46
  assert.equal(C.rsi([1, 2, 3, 4], 2)[3], 100);
});

test('partial alignment: a later-listed stock joins without cutting history; weights renormalize', () => {
  const k = (t, c) => ({ t, o: c, h: c, l: c, c, v: 1 });
  const series = { A: [k(1, 100), k(2, 110), k(3, 121)], B: [k(2, 50), k(3, 55)] };
  const strict = C.align(series, ['A', 'B']);
  assert.deepEqual(strict.common, [2, 3]);
  const al = C.align(series, ['A', 'B'], { minFrac: 0.5 });
  assert.deepEqual(al.common, [1, 2, 3]);
  const idx = C.chainIndex(al, ['A', 'B'], { A: 0.5, B: 0.5 });
  assert.ok(Math.abs(idx[1].value - 110) < 1e-9);          // only A present for 1→2: full weight on A
  assert.ok(Math.abs(idx[2].value - 110 * 1.1) < 1e-9);    // both +10%
  // strict alignment gives the same result as before
  const s2 = C.chainIndex(strict, ['A', 'B'], { A: 0.5, B: 0.5 });
  assert.ok(Math.abs(s2[1].value - 110) < 1e-9);
});

test('Heikin Ashi: close = OHLC/4, open = mid of previous HA body, high/low include the HA body', () => {
  const ha = C.heikinAshi([{ t: 1, o: 10, h: 12, l: 9, c: 11 }, { t: 2, o: 11, h: 15, l: 10.8, c: 14 }, { t: 3, o: 14, h: 14.2, l: 12, c: 12.5 }]);
  assert.deepEqual([ha[0].o, ha[0].c, ha[0].h, ha[0].l], [10.5, 10.5, 12, 9]);
  assert.equal(ha[1].o, 10.5); assert.ok(Math.abs(ha[1].c - 12.7) < 1e-12);
  assert.equal(ha[1].h, 15); assert.equal(ha[1].l, 10.5); // HA open (10.5) below the real low (10.8)
  assert.ok(Math.abs(ha[2].o - (10.5 + 12.7) / 2) < 1e-12); assert.ok(Math.abs(ha[2].c - 13.175) < 1e-12);
  assert.equal(ha[2].t, 3);
  assert.deepEqual(C.heikinAshi([]), []);
});
