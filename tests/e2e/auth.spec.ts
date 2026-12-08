/**
 * Authentication tests: DRACO password gate UI.
 *
 * The gate is shown when APP_PASSWORD is set and the browser has no valid
 * draco_gate cookie.  The server returns HTTP 401 for /api/status, which
 * triggers showGate() in app.js.
 */

import { test, expect, TEST_PASSWORD, loginGate } from './fixtures';
import { DRACO_TEST_BASE } from '../../playwright.config';

test.describe('password gate', () => {
  test('gate overlay is shown on first visit', async ({ page }) => {
    await page.goto('/');
    // After /api/status returns 401 the gate becomes visible
    await expect(page.locator('#gate')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('#gatePass')).toBeVisible();
    await expect(page.locator('#gateForm button[type="submit"]')).toBeVisible();
  });

  test('wrong password shows error message', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#gate')).toBeVisible({ timeout: 8000 });
    await page.fill('#gatePass', 'wrong-password-xyz');
    await page.locator('#gateForm button[type="submit"]').click();
    // Server returns 401; gateMsg is populated
    await expect(page.locator('#gateMsg')).not.toBeEmpty({ timeout: 5000 });
    // Gate remains visible after a wrong password
    await expect(page.locator('#gate')).toBeVisible();
  });

  test('correct password hides gate and loads dashboard', async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
    // Gate must be gone
    await expect(page.locator('#gate')).toBeHidden();
    // Toolbar is visible — the main app rendered
    await expect(page.locator('.toolbar')).toBeVisible();
  });

  test('session persists across page reload', async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
    await page.reload();
    // After reload the draco_gate cookie is still valid → gate stays hidden
    await expect(page.locator('#gate')).toBeHidden({ timeout: 8000 });
    await expect(page.locator('.toolbar')).toBeVisible();
  });

  test('lock button signs out and shows gate again', async ({ page }) => {
    await page.goto('/');
    await loginGate(page);
    // Lock button is shown when APP_PASSWORD is set
    const lockBtn = page.locator('#lockBtn');
    await expect(lockBtn).toBeVisible();
    await lockBtn.click();
    // After logout + reload, gate appears again
    await expect(page.locator('#gate')).toBeVisible({ timeout: 8000 });
  });
});

test.describe('unauthenticated API access', () => {
  test('/api/status returns 401 without cookie', async ({ request }) => {
    const res = await request.get(`${DRACO_TEST_BASE}/api/status`);
    expect(res.status()).toBe(401);
  });

  test('/api/history returns 401 without cookie', async ({ request }) => {
    const res = await request.get(
      `${DRACO_TEST_BASE}/api/history?interval=day&from=2024-01-01&to=2024-01-10`,
    );
    expect(res.status()).toBe(401);
  });
});

test.describe('no secrets exposed to browser', () => {
  test('APP_PASSWORD not in page source', async ({ page }) => {
    await page.goto('/');
    const content = await page.content();
    // The test password itself should not appear in the served HTML
    expect(content).not.toContain(TEST_PASSWORD);
  });

  test('no DRACO_INTERNAL_SECRET in page source', async ({ page }) => {
    await page.goto('/');
    const content = await page.content();
    expect(content.toLowerCase()).not.toContain('draco_internal_secret');
  });

  test('lock screen does not expose credentials', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#gate')).toBeVisible({ timeout: 8000 });
    // Input type must be password (browser masks it)
    const passInput = page.locator('#gatePass');
    await expect(passInput).toHaveAttribute('type', 'password');
  });
});
