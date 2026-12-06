'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../public/calc.js');

const day = (date, o, c) => ({ t: Date.parse(date + 'T00:00:00Z') / 1000 - 19800, o, h: Math.max(o, c), l: Math.min(o, c), c });
const utc = s => Date.parse(s) / 1000;

test('MCX natural gas expiry: 4 business days before the 1st of next month', () => {
  assert.equal(C.ngExpiry(2026, 12), '2026-12-28'); // matches Kite NATURALGAS26DECFUT
  assert.equal(C.ngExpiry(2026, 11), '2026-11-25');
});

test('roll candles = the expiry-day candle and the first candle after expiry', () => {
  const a = [day('2026-12-24', 1, 1), day('2026-12-28', 1, 1), day('2026-12-29', 1, 1), day('2026-12-30', 1, 1)];
  assert.deepEqual([...C.rollIndexes(a, C.ngExpiry)], [1, 2]);
  const b = [day('2026-12-24', 1, 1), day('2026-12-29', 1, 1)];
  assert.deepEqual([...C.rollIndexes(b, C.ngExpiry)], [1]);
  assert.equal(C.rollIndexes([day('2026-12-01', 1, 1), day('2026-12-02', 1, 1)], C.ngExpiry).size, 0);
});

test('sessions group intraday candles by IST date', () => {
  const k = (iso, o, h, l, c) => ({ t: utc(iso), o, h, l, c });
  const s = C.sessions([k('2026-12-03T03:30:00Z', 10, 11, 9, 10.5), k('2026-12-03T17:00:00Z', 10.5, 13, 10, 12),
    k('2026-12-04T03:30:00Z', 12, 12.5, 11, 11.5)]); // 9:00 PM IST on the 3rd is still the 3rd; 9:00 AM on the 4th is a new session
  assert.equal(s.length, 2);
  assert.deepEqual([s[0].date, s[0].o, s[0].h, s[0].l, s[0].c, s[0].from, s[0].to], ['2026-12-03', 10, 13, 9, 12, 0, 1]);
  assert.equal(s[1].date, '2026-12-04');
});

test('session volatility: sample stdev of the last n returns, roll sessions use close/open', () => {
  const s = [{ o: 100, c: 100 }, { o: 100, c: 110 }, { o: 110, c: 99 }, { o: 120, c: 132 }]; // session 3 opens on a new contract
  const { r, sigma } = C.sessionVol(s, 2, new Set([3]));
  assert.ok(Math.abs(r[1] - 0.1) < 1e-12 && Math.abs(r[2] + 0.1) < 1e-12 && Math.abs(r[3] - 0.1) < 1e-12);
  assert.equal(sigma[1], null);
  assert.ok(Math.abs(sigma[2] - Math.sqrt(0.02)) < 1e-12); // returns +10%, −10%: sample stdev = √0.02
  assert.ok(Math.abs(sigma[3] - Math.sqrt(0.02)) < 1e-12); // −10%, +10% (gap 99→120 ignored)
  const plain = C.sessionVol(s, 2).r[3];
  assert.ok(Math.abs(plain - (132 / 99 - 1)) < 1e-12);
});

test('US Eastern time to unix seconds follows US daylight saving', () => {
  assert.equal(C.etToUnix('2026-07-02', 10, 30), utc('2026-07-02T14:30:00Z')); // EDT = UTC-4 → 8:00 PM IST
  assert.equal(C.etToUnix('2026-12-03', 10, 30), utc('2026-12-03T15:30:00Z')); // EST = UTC-5 → 9:00 PM IST
  assert.equal(C.etToUnix('2026-03-08', 10, 30), utc('2026-03-08T14:30:00Z')); // DST starts 2nd Sunday of March
  assert.equal(C.etToUnix('2026-11-01', 10, 30), utc('2026-11-01T15:30:00Z')); // DST ends 1st Sunday of November
  assert.equal(C.nthWeekday(2026, 11, 4, 4), 26); // Thanksgiving 2026
});

test('EIA report times: gas on Thursday (Wednesday noon in Thanksgiving week), oil on Wednesday', () => {
  const from = utc('2026-11-16T00:00:00Z'), to = utc('2026-12-06T00:00:00Z');
  assert.deepEqual(C.eiaTimes('gas', from, to), [utc('2026-11-19T15:30:00Z'), utc('2026-11-25T17:00:00Z'), utc('2026-12-03T15:30:00Z')]);
  assert.deepEqual(C.eiaTimes('oil', from, to), [utc('2026-11-18T15:30:00Z'), utc('2026-11-25T15:30:00Z'), utc('2026-12-02T15:30:00Z')]);
});

test('MCX crude oil expiry: one business day before NYMEX WTI last trading day', () => {
  assert.equal(C.crudeExpiry(2026, 12), '2026-12-18'); // Kite CRUDEOIL26DECFUT
  assert.equal(C.crudeExpiry(2020, 4), '2020-04-20');  // the April 2020 contract
});

test('back-adjust removes the contract-switch gap and keeps the latest prices', () => {
  // Kite switches the day after expiry (28 Dec): 101 -> 110 gap on the 29th is the roll.
  const a = [day('2026-12-24', 100, 100), day('2026-12-28', 100.5, 101), day('2026-12-29', 110, 111), day('2026-12-30', 111, 112)];
  const r = C.backAdjust(a, C.ngExpiry), f = 110 / 101;
  assert.equal(r.rolls.length, 1); assert.equal(r.rolls[0].t, a[2].t);
  assert.ok(Math.abs(r.candles[1].c - 101 * f) < 1e-9 && Math.abs(r.candles[0].c - 100 * f) < 1e-9);
  assert.deepEqual([r.candles[2].c, r.candles[3].c], [111, 112]);
  assert.ok(Math.abs(r.candles[2].c / r.candles[1].c - 111 / 110) < 1e-12); // switch-day return = close / open
  // Kite switches on the expiry day itself: the gap is on the 28th.
  const b = [day('2026-12-24', 100, 100), day('2026-12-28', 110, 111), day('2026-12-29', 111.2, 112)];
  const rb = C.backAdjust(b, C.ngExpiry);
  assert.equal(rb.rolls.length, 1); assert.equal(rb.rolls[0].t, b[1].t);
  assert.ok(Math.abs(rb.candles[0].c - 110) < 1e-9);
  // series ends on the expiry day: wait for the next candle before deciding
  const e = [day('2026-12-24', 100, 100), day('2026-12-28', 97, 97)];
  assert.equal(C.backAdjust(e, C.ngExpiry).rolls.length, 0);
  // no expiry in range: unchanged
  const c = [day('2026-12-01', 1, 1), day('2026-12-02', 1, 2)];
  assert.equal(C.backAdjust(c, C.ngExpiry).candles[0], c[0]);
});

test('MCX metal expiry rules match Kite and skip months without a contract', () => {
  const E = C.mcxExpiry;
  assert.equal(E.GOLD(2027, 2), '2027-02-05');   // Kite GOLD27FEBFUT
  assert.equal(E.GOLD(2027, 1), null);
  assert.equal(E.GOLD(2026, 12), '2026-12-04');  // 5 Dec 2026 is a Saturday
  assert.equal(E.SILVER(2027, 3), '2027-03-05'); // Kite SILVER27MARFUT
  assert.equal(E.SILVER(2027, 4), null);
  assert.equal(E.COPPER(2026, 12), '2026-12-31');
  assert.equal(E.COPPER(2018, 10), null);        // bi-monthly before mid-2019
  assert.equal(E.COPPER(2018, 11), '2018-11-30');
  assert.equal(E.ZINC(2026, 2), '2026-02-27');   // 28 Feb 2026 is a Saturday
  assert.equal(E.ALUMINIUM(2026, 12), '2026-12-31');
  // rollIndexes works with months that have no contract (gold: no January expiry)
  const k = [day('2027-01-04', 1, 1), day('2027-01-05', 1, 1), day('2027-02-05', 1, 1), day('2027-02-08', 1, 1)];
  assert.deepEqual([...C.rollIndexes(k, E.GOLD)], [2, 3]);
});
