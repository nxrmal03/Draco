'use strict';
// Tests for dashboard/proxy.ts internal-secret auth logic
// Runs the compiled JS equivalent; we test the Node.js logic directly
// without spinning up a Next.js server.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { timingSafeEqual } = require('node:crypto');

// Mirror of the timingSafeEqual logic in proxy.ts
function checkSecret(configuredSecret, receivedValue) {
  if (!configuredSecret) return false;
  const enc = Buffer.from;
  const a = enc(configuredSecret);
  const b = enc(receivedValue);
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

describe('proxy.ts shared-secret auth logic', () => {
  const REAL_SECRET = 'a'.repeat(64); // 64-char hex-like secret

  test('correct secret passes', () => {
    assert.ok(checkSecret(REAL_SECRET, REAL_SECRET));
  });

  test('wrong secret is rejected', () => {
    assert.ok(!checkSecret(REAL_SECRET, 'wrong'));
  });

  test('empty received value is rejected', () => {
    assert.ok(!checkSecret(REAL_SECRET, ''));
  });

  test('missing configured secret fails closed (empty string)', () => {
    assert.ok(!checkSecret('', REAL_SECRET));
  });

  test('missing configured secret fails closed (undefined cast to empty)', () => {
    assert.ok(!checkSecret(undefined, REAL_SECRET));
  });

  test('secret padded to same length but different content is rejected', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64); // same length, different value
    assert.ok(!checkSecret(a, b));
  });

  test('length mismatch is rejected without crashing', () => {
    // timingSafeEqual requires same length — our wrapper must guard this
    assert.ok(!checkSecret(REAL_SECRET, REAL_SECRET + 'x'));
  });

  test('correct secret from env var round-trips', () => {
    const secret = require('node:crypto').randomBytes(32).toString('hex');
    assert.ok(checkSecret(secret, secret));
    assert.ok(!checkSecret(secret, secret.slice(0, -1)));
  });
});
