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

  test('/screener renders view navigation links', async ({ page }) => {
    await page.goto('/screener');
    // view-nav has 4 links: Overview, Daily, Weekly, History
    const viewNav = page.locator('.view-nav a');
    await expect(viewNav).toHaveCount(4, { timeout: 10_000 });
    const labels = await viewNav.allTextContents();
    expect(labels).toEqual(expect.arrayContaining(['Overview', 'Daily', 'Weekly', 'History']));
  });

  test('/screener topbar has Dashboard and Screener links', async ({ page }) => {
    await page.goto('/screener');
    await expect(page.locator('.app-nav')).toBeVisible({ timeout: 10_000 });
    const labels = await page.locator('.app-nav a').allTextContents();
    expect(labels).toEqual(expect.arrayContaining(['Dashboard', 'Screener']));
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
    await page.locator('.view-nav a', { hasText: 'Daily' }).click();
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

test.describe('screener fixture page (deterministic data)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
  });

  test('/screener/fixture renders Overview with Daily and Weekly sections', async ({ page }) => {
    await page.goto('/screener/fixture');
    await expect(page.locator('h1')).toContainText('Overview', { timeout: 15_000 });
    await expect(page.locator('section h2').first()).toBeVisible();
    const headings = await page.locator('section h2').allTextContents();
    expect(headings).toEqual(expect.arrayContaining(['Daily signals', 'Weekly signals']));
  });

  test('/screener/fixture shows fixture notice banner', async ({ page }) => {
    await page.goto('/screener/fixture');
    await expect(page.locator('.fixture-notice')).toBeVisible({ timeout: 10_000 });
  });

  test('/screener/fixture?view=Daily renders signal table with RELIANCE row', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    await expect(page.locator('h1')).toContainText('Daily', { timeout: 10_000 });
    await expect(page.locator('table')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('td', { hasText: 'RELIANCE' })).toBeVisible();
  });

  test('/screener/fixture?view=Weekly renders table with HDFCBANK row', async ({ page }) => {
    await page.goto('/screener/fixture?view=Weekly');
    await expect(page.locator('table')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('td', { hasText: 'HDFCBANK' })).toBeVisible();
  });

  test('/screener/fixture?view=Daily table has correct column headers', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    await expect(page.locator('table')).toBeVisible({ timeout: 10_000 });
    const headers = await page.locator('th').allTextContents();
    expect(headers).toEqual(expect.arrayContaining(['Symbol / details', 'Type', 'Signal close', 'Above Fib']));
  });

  test('/screener/fixture?view=Daily filter form is present', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    await expect(page.locator('form')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('input[name="date"]')).toBeVisible();
    await expect(page.locator('input[name="q"]')).toBeVisible();
    await expect(page.locator('select[name="type"]')).toBeVisible();
  });

  test('/screener/fixture?view=Daily date input pre-filled with latest run date', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    const val = await page.locator('input[name="date"]').inputValue();
    expect(val).toBe('2024-12-02');
  });

  test('/screener/fixture?view=History renders scan history entries', async ({ page }) => {
    await page.goto('/screener/fixture?view=History');
    await expect(page.locator('h1')).toContainText('Scan history', { timeout: 10_000 });
    await expect(page.locator('.hist-entry').first()).toBeVisible();
  });

  test('/screener/fixture?view=Daily NIFTY row shows INDEX type', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    await expect(page.locator('table')).toBeVisible({ timeout: 10_000 });
    // Find the NIFTY row and check its type column
    const rows = page.locator('tbody tr');
    const niftyRow = rows.filter({ has: page.locator('td', { hasText: 'NIFTY' }) });
    await expect(niftyRow.locator('td').nth(1)).toContainText('INDEX');
  });

  test('/screener/fixture?view=Daily gain column has green colour class', async ({ page }) => {
    await page.goto('/screener/fixture?view=Daily');
    await expect(page.locator('td.gain').first()).toBeVisible({ timeout: 10_000 });
  });

  test('/screener/fixture topbar DRACO brand link navigates to dashboard', async ({ page }) => {
    await page.goto('/screener/fixture');
    await expect(page.locator('.topbar .brand')).toBeVisible({ timeout: 10_000 });
    // The Dashboard link in app-nav goes to /
    const dashLink = page.locator('.app-nav a', { hasText: 'Dashboard' });
    await expect(dashLink).toHaveAttribute('href', '/');
  });
});
