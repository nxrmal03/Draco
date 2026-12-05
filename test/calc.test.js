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
