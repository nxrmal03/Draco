'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../public/calc.js');
const R = require('../public/rsistrategy.js');

const D = 86400;
const mk = closes => closes.map((c, i) => ({ t: 1.6e9 + i * D, o: c, h: c + 0.5, l: c - 0.5, c }));
const noCost = { brokeragePct: 0, slippagePct: 0, capital: 1e6, riskPct: 1, rsiLen: 5 };
// Choppy then a strong rally, then a crash.
const path = [100, 101, 100, 101, 100, 101, 100, 101, 102, 104, 107, 111, 116, 118, 117, 119, 121, 118, 112, 105, 98, 92, 90, 91, 89, 90];

function crosses(closes, n, up, dn) {
  const r = C.rsi(closes, n), out = [];
  for (let i = 1; i < closes.length; i++) {
    if (r[i] == null || r[i - 1] == null) continue;
    if (r[i - 1] <= up && r[i] > up) out.push({ i, dir: 1 });
    if (r[i - 1] >= dn && r[i] < dn) out.push({ i, dir: -1 });
  }
  return out;
}

test('long entry at signal close, stop at signal low, target 2R', () => {
  const cs = mk(path), x = crosses(path, 5, 70, 30).find(s => s.dir === 1);
  const r = R.run(cs, { ...noCost, direction: 'long' });
  const t = r.trades[0] || r.open;
  assert.equal(t.entryIdx, x.i);
  assert.equal(t.entryPrice, cs[x.i].c);
  assert.equal(t.stop, cs[x.i].l);
  assert.equal(t.target, cs[x.i].c + 2 * (cs[x.i].c - cs[x.i].l));
});

test('short entry at signal close, stop at signal high, target 2R below', () => {
  const cs = mk(path), x = crosses(path, 5, 70, 30).find(s => s.dir === -1);
  const r = R.run(cs, { ...noCost, direction: 'short' });
  const t = r.trades[0] || r.open;
  assert.equal(t.side || (t.dir === -1 ? 'short' : 'long'), 'short');
  assert.equal(t.entryIdx, x.i);
  assert.equal(t.stop, cs[x.i].h);
  assert.equal(t.target, cs[x.i].c - 2 * (cs[x.i].h - cs[x.i].c));
});

test('needs a fresh crossover: staying above 70 does not re-enter', () => {
  const up = Array.from({ length: 40 }, (_, i) => 100 + i * 2);   // RSI pinned at 100
  const r = R.run(mk(up), { ...noCost, direction: 'long', rsiRr: 100 });
  assert.equal(r.signals + r.ignored, crosses(up, 5, 70, 30).filter(s => s.dir === 1).length);
  assert.ok(r.signals <= 1);
});

test('stop wins when stop and target touch in the same candle; P&L reconciles with equity', () => {
  const cs = mk(path), x = crosses(path, 5, 70, 30).find(s => s.dir === 1);
  const j = x.i + 1, e = cs[x.i].c;
  cs[j] = { ...cs[j], o: e, h: e + 100, l: e - 100, c: e };
  const r = R.run(cs, { ...noCost, direction: 'long' });
  assert.equal(r.trades[0].exitReason, 'Stop-loss');
  assert.equal(r.trades[0].exitIdx, j);
  const costs = { ...noCost, brokeragePct: 0.03, slippagePct: 0.05 };
  const r2 = R.run(mk(path), costs);
  const last = r2.equity[r2.equity.length - 1].value;
  const openPnl = r2.open ? r2.open.unrealized : 0;
  assert.ok(Math.abs(last - (1e6 + r2.trades.reduce((a, t) => a + t.net, 0) + openPnl)) < 1e-6);
});

test('short P&L is positive when price falls to target', () => {
  const cs = mk(path);
  const r = R.run(cs, { ...noCost, direction: 'short', rsiRr: 1 });
  const t = r.trades[0];
  if (t.exitReason.startsWith('Target')) assert.ok(t.net > 0 && t.exitPrice < t.entryPrice);
  else assert.ok(t.net < 0 && t.exitPrice > t.entryPrice);
});

test('next-open execution fills at the next candle open', () => {
  const cs = mk(path).map((k, i) => ({ ...k, o: k.c - 0.2 }));
  const x = crosses(path, 5, 70, 30).find(s => s.dir === 1);
  const r = R.run(cs, { ...noCost, direction: 'long', execution: 'nextOpen' });
  const t = r.trades[0] || r.open;
  assert.equal(t.entryIdx, x.i + 1);
  assert.equal(t.entryPrice, cs[x.i + 1].o);
  assert.equal(t.stop, cs[x.i].l);
});

test('unconfirmed last candle gives no signal', () => {
  const cs = mk(path), x = crosses(path, 5, 70, 30).find(s => s.dir === 1);
  const r = R.run(cs.slice(0, x.i + 1), { ...noCost, direction: 'long' }, { confirmed: i => i < x.i });
  assert.equal(r.signals, 0);
});
