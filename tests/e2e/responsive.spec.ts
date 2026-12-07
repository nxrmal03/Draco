/**
 * Responsive layout and browser console health tests.
 *
 * Verifies that the DRACO dashboard and screener render without horizontal
 * overflow, JS errors, or failed network requests at multiple viewport sizes.
 *
 * "Failed requests" that are expected (Kite not connected) are excluded from
 * the assertions; we focus on DRACO's own static assets.
 */

import { test, expect, loginGate, STATUS_DISCONNECTED } from './fixtures';
import { DRACO_TEST_BASE } from '../../playwright.config';

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 812 },
] as const;

for (const vp of VIEWPORTS) {
  test.describe(`responsive: ${vp.name} (${vp.width}×${vp.height})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('DRACO dashboard has no horizontal scrollbar', async ({ page }) => {
      await page.goto('/');
      await loginGate(page);
      await page.route('/api/status', (route) =>
        route.fulfill({ json: STATUS_DISCONNECTED }),
      );
      await page.reload();
      await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, 'horizontal overflow detected').toBe(false);
    });

    test('toolbar is visible and not clipped', async ({ page }) => {
      await page.goto('/');
      await loginGate(page);
      const toolbar = page.locator('.toolbar');
      await expect(toolbar).toBeVisible({ timeout: 5000 });
      const box = await toolbar.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(0);
    });

    test('screener renders without horizontal overflow', async ({ page }) => {
      await page.goto('/');
      await loginGate(page);
      await page.goto('/screener');
      await expect(page.locator('h1')).toBeVisible({ timeout: 10_000 });

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow, 'horizontal overflow in screener').toBe(false);
    });
  });
}

test.describe('browser console health', () => {
  test('no uncaught JS errors on DRACO dashboard load', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto('/');
    await loginGate(page);
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_DISCONNECTED }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    // Allow a brief settle time for async errors
    await page.waitForTimeout(1000);
    expect(errors, `uncaught errors: ${errors.join('; ')}`).toHaveLength(0);
  });

  test('no uncaught JS errors on screener page load', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto('/');
    await loginGate(page);
    await page.goto('/screener');
    await expect(page.locator('h1')).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);
    expect(errors, `uncaught errors: ${errors.join('; ')}`).toHaveLength(0);
  });

  test('static assets (CSS, JS) load with 200 status', async ({ page }) => {
    const failedAssets: string[] = [];
    page.on('response', (resp) => {
      const url = resp.url();
      const isAsset = url.includes('/styles.css') ||
        (url.includes('/app.js') && url.includes(DRACO_TEST_BASE)) ||
        (url.endsWith('.js') && url.includes(DRACO_TEST_BASE) && !url.includes('/api/'));
      if (isAsset && resp.status() >= 400) {
        failedAssets.push(`${resp.status()} ${url}`);
      }
    });
    await page.goto('/');
    await loginGate(page);
    await page.waitForTimeout(500);
    expect(failedAssets, `failed assets: ${failedAssets.join('; ')}`).toHaveLength(0);
  });
});
