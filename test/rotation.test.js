'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../public/rotation.js');

const DAY = 86400;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const mk = (b, n) => ({ t: b.map((_, i) => 1700000000 + i * DAY), basket: b, nifty: n });

test('signal at close i is executed at close i+1 (one-candle delay)', () => {
  // SMA(2) of ratio. ratio: 1, 1, 1.1 (sig basket at i=2), ...
  const d = mk([100, 100, 110, 121, 121], [100, 100, 100, 100, 110]);
  const r = R.run(d, { smaLen: 2, costPct: 0 });
  // first signal at i=1 (ratio == sma -> basket), executed at i=2; held from i=2
  assert.equal(r.start, 2);
  // over (2,3]: holds sig[1]=basket -> +10%; over (3,4]: sig[2] = basket (1.1 > 1.05) -> 0%
  near(r.curves.rot[1].value, 1.1);
  near(r.curves.rot[2].value, 1.1);
  near(r.curves.bhNifty.at(-1).value, 1.1);
});

test('rotates to NIFTY when the ratio drops below its SMA, and pays costs per switch', () => {
  const d = mk([100, 110, 121, 100, 100, 100], [100, 100, 100, 100, 110, 121]);
  const r = R.run(d, { smaLen: 2, costPct: 1 });
  assert.ok(r.switches.length >= 1);
  assert.equal(r.switches[0].to, 'nifty');
  // costs: initial buy 1% + each switch 2 sides
  const noCost = R.run(d, { smaLen: 2, costPct: 0 });
  near(r.curves.rot.at(-1).value, noCost.curves.rot.at(-1).value * 0.99 * Math.pow(0.99, 2 * r.switches.length), 1e-12);
});

test('cash option earns 0 while out of the basket', () => {
  const d = mk([100, 110, 121, 100, 90, 80], [100, 100, 100, 100, 100, 100]);
  const r = R.run(d, { smaLen: 2, costPct: 0, otherwise: 'cash' });
  const outIdx = r.held.findIndex(h => h.pos === 0);
  assert.ok(outIdx >= 0);
  const i = outIdx + 1; // curve index aligned with held (curve[0] is the start point)
  near(r.curves.rot[i].value, r.curves.rot[i - 1].value);
});

test('no look-ahead: changing future prices never changes past positions or equity', () => {
  let seed = 9; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const b = [100], n = [100];
  for (let i = 1; i < 800; i++) { b.push(b[i - 1] * (1 + (rnd() - 0.5) * 0.03)); n.push(n[i - 1] * (1 + (rnd() - 0.5) * 0.02)); }
  const r1 = R.run(mk(b, n), { smaLen: 50 });
  const b2 = b.slice(); for (let i = 600; i < 800; i++) b2[i] *= 2;
  const r2 = R.run(mk(b2, n), { smaLen: 50 });
  for (let i = 0; i < r1.held.length; i++) {
    if (r1.held[i].t >= 1700000000 + 600 * DAY) break;
    assert.equal(r2.held[i].pos, r1.held[i].pos);
    assert.equal(r2.curves.rot[i].value, r1.curves.rot[i].value);
  }
});

test('hysteresis band reduces switches', () => {
  let seed = 4; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const b = [100], n = [100];
  for (let i = 1; i < 1500; i++) { b.push(b[i - 1] * (1 + (rnd() - 0.5) * 0.03)); n.push(n[i - 1] * (1 + (rnd() - 0.5) * 0.03)); }
  const a = R.run(mk(b, n), { smaLen: 50, bandPct: 0 }), c = R.run(mk(b, n), { smaLen: 50, bandPct: 3 });
  assert.ok(c.switches.length < a.switches.length);
});

test('stats: total, max drawdown, Sharpe sign; split segments cover both sides', () => {
  const s = R.stats([{ t: 0, value: 1 }, { t: DAY, value: 1.2 }, { t: 2 * DAY, value: 0.9 }, { t: 3 * DAY, value: 1.1 }], 252);
  near(s.total, 0.1); near(s.maxDD, 0.9 / 1.2 - 1);
  let seed = 2; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const b = [100], n = [100];
  for (let i = 1; i < 600; i++) { b.push(b[i - 1] * (1 + (rnd() - 0.48) * 0.02)); n.push(n[i - 1] * (1 + (rnd() - 0.5) * 0.02)); }
  const d = mk(b, n);
  const split = new Date((d.t[400] + 19800) * 1000).toISOString().slice(0, 10);
  const r = R.run(d, { smaLen: 20, splitDate: split });
  assert.ok(r.split.is.to < split && r.split.oos.from <= split);
  // OOS total return equals the ratio of the curve between the last IS point and the end
  const iLast = r.curves.bhNifty.findIndex(p => new Date((p.t + 19800) * 1000).toISOString().slice(0, 10) >= split) - 1;
  near(r.split.oos.bhNifty.total, r.curves.bhNifty.at(-1).value / r.curves.bhNifty[iLast].value - 1);
});

test('too little data returns a clear reason', () => {
  const r = R.run(mk([1, 2, 3], [1, 2, 3]), { smaLen: 100 });
  assert.equal(r.ok, false); assert.match(r.reason, /Need more than/);
});
