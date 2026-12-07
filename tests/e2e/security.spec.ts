/**
 * Security tests: proxy header stripping, direct upstream access, and
 * unauthenticated screener rejection.
 *
 * These use Playwright's APIRequestContext (not a browser page) to send raw
 * HTTP requests and verify server-side enforcement.
 */

import { test, expect } from './fixtures';
import { DRACO_TEST_BASE, NEXT_TEST_URL } from '../../playwright.config';

test.describe('screener gate enforcement', () => {
  test('unauthenticated /screener redirects to gate page', async ({ request, baseURL }) => {
    // Without a valid draco_gate cookie, the screener proxy redirects to /?auth=locked
    const res = await request.get(`${baseURL}/screener`, {
      maxRedirects: 0,
    });
    expect(res.status()).toBe(302);
    const location = res.headers()['location'] ?? '';
    expect(location).toContain('auth=locked');
  });

  test('unauthenticated /screener/static returns 302 redirect', async ({ request, baseURL }) => {
    const res = await request.get(`${baseURL}/screener/_next/static/fake.js`, {
      maxRedirects: 0,
    });
    // Should redirect — not serve upstream content to unauthenticated callers
    expect([302, 303, 307, 308]).toContain(res.status());
  });
});

test.describe('direct Next.js upstream access', () => {
  test('GET /screener on port 3000 without x-draco-internal → 403', async ({ request }) => {
    const res = await request.get(`${NEXT_TEST_URL}/screener`);
    expect(res.status()).toBe(403);
  });

  test('GET /screener on port 3000 with wrong x-draco-internal → 403', async ({ request }) => {
    const res = await request.get(`${NEXT_TEST_URL}/screener`, {
      headers: { 'x-draco-internal': 'not-the-real-secret' },
    });
    expect(res.status()).toBe(403);
  });
});

test.describe('x-draco-internal header stripping', () => {
  test('client x-draco-internal is stripped before upstream and gate still enforced', async ({
    request,
  }) => {
    // Send x-draco-internal from "client" to DRACO — without a valid gate cookie.
    // DRACO strips the client header and enforces gate first; since there is no
    // valid cookie the screener proxy returns 302 (gate redirect), not 403.
    const res = await request.get(`${DRACO_TEST_BASE}/screener`, {
      headers: { 'x-draco-internal': 'spoofed-secret' },
      maxRedirects: 0,
    });
    // Gate redirect — the spoofed header gave no access
    expect(res.status()).toBe(302);
    const location = res.headers()['location'] ?? '';
    expect(location).toContain('auth=locked');
  });

  test('x-draco-internal is not present in DRACO response headers', async ({ request }) => {
    const res = await request.get(`${DRACO_TEST_BASE}/`);
    expect(res.headers()['x-draco-internal']).toBeUndefined();
  });
});

test.describe('path traversal prevention', () => {
  test('path traversal in /screener path is rejected', async ({ request }) => {
    const res = await request.get(`${DRACO_TEST_BASE}/screener/../etc/passwd`, {
      maxRedirects: 0,
    });
    // 400 Bad Request or a redirect away — never a 200 with file contents
    expect(res.status()).not.toBe(200);
  });
});
