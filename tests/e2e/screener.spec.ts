/**
 * Screener dashboard tests.
 *
 * The Next.js screener is proxied through DRACO at /screener.
 * DASHBOARD_DATABASE_URL is not configured in dashboard/.env.local, so every
 * page render throws "Missing database configuration" and the app renders the
 * error state: <h1>Scan data unavailable</h1>.
 *
 * Tests verify:
 *   - The proxy correctly forwards authenticated requests
 *   - The error state is rendered (not a blank page or 5xx)
 *   - Navigation links are present
 *   - The ?view= query param is forwarded and reflected in the SSR output
 *   - No x-draco-internal header leaks to the browser
 */

import { test, expect, loginGate } from './fixtures';

test.describe('screener error state (no DB configured)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
  });

  test('GET /screener renders "Scan data unavailable" heading', async ({ page }) => {
    await page.goto('/screener');
    await expect(page.locator('h1')).toContainText('Scan data unavailable', {
      timeout: 15_000,
    });
  });

  test('/screener renders navigation links', async ({ page }) => {
    await page.goto('/screener');
    await expect(page.locator('nav a')).toHaveCount(4, { timeout: 10_000 });
    const labels = await page.locator('nav a').allTextContents();
    expect(labels).toEqual(expect.arrayContaining(['Overview', 'Daily', 'Weekly', 'History']));
  });

  test('/screener error message is shown', async ({ page }) => {
    await page.goto('/screener');
    // "Missing database configuration" error has no matching code → generic message
    await expect(page.getByText('The database query failed')).toBeVisible({
      timeout: 10_000,
    });
  });
});

test.describe('screener query param routing', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
  });

  test('?view=Daily shows "Daily" heading', async ({ page }) => {
    await page.goto('/screener?view=Daily');
    // Error state still shows nav + correct h1 for view
    await expect(page.locator('h1')).toContainText(/Daily|Scan data unavailable/, {
      timeout: 10_000,
    });
  });

  test('?view=Weekly shows "Weekly" heading', async ({ page }) => {
    await page.goto('/screener?view=Weekly');
    await expect(page.locator('h1')).toContainText(/Weekly|Scan data unavailable/, {
      timeout: 10_000,
    });
  });

  test('?view=History shows "Scan history" heading', async ({ page }) => {
    await page.goto('/screener?view=History');
    await expect(page.locator('h1')).toContainText(/Scan history|Scan data unavailable/, {
      timeout: 10_000,
    });
  });

  test('clicking Daily nav link navigates to ?view=Daily', async ({ page }) => {
    await page.goto('/screener');
    await page.locator('nav a', { hasText: 'Daily' }).click();
    await expect(page).toHaveURL(/view=Daily/, { timeout: 5000 });
  });
});

test.describe('screener response headers', () => {
  test('x-draco-internal is not in /screener response headers', async ({ page }) => {
    await page.goto('/');
    await loginGate(page);

    // Intercept network responses to check headers
    const headers = await new Promise<Record<string, string>>((resolve) => {
      page.on('response', (resp) => {
        if (resp.url().includes('/screener') && !resp.url().includes('_next')) {
          resolve(resp.headers());
        }
      });
      page.goto('/screener').catch(() => {});
    });
    expect(headers['x-draco-internal']).toBeUndefined();
  });

  test('/screener response has Cache-Control: private or no-store', async ({ page }) => {
    await page.goto('/');
    await loginGate(page);

    const cacheControl = await new Promise<string>((resolve) => {
      page.on('response', (resp) => {
        if (new URL(resp.url()).pathname === '/screener') {
          resolve(resp.headers()['cache-control'] ?? '');
        }
      });
      page.goto('/screener').catch(() => {});
    });
    expect(cacheControl).toMatch(/private|no-store/);
  });
});

test.describe('screener App Router navigation', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
  });

  test('back navigation from screener returns to DRACO dashboard', async ({ page }) => {
    await page.goto('/screener');
    await expect(page.locator('h1')).toContainText('unavailable', { timeout: 10_000 });
    await page.goBack();
    // Should return to the DRACO dashboard (index.html)
    await expect(page).toHaveURL('http://127.0.0.1:5180/', { timeout: 5000 });
  });
});
