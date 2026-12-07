import { test as base, expect, type Page } from '@playwright/test';
import { TEST_PASSWORD } from '../../playwright.config';

export { expect };
export { TEST_PASSWORD };

/** Minimal mocked /api/status response — Kite not connected. */
export const STATUS_DISCONNECTED = {
  connected: false,
  configured: true,
  gate: true,
  kiteId: null,
};

/** Minimal mocked /api/status response — Kite connected. */
export const STATUS_CONNECTED = {
  connected: true,
  configured: true,
  gate: true,
  kiteId: 12345,
};

/** Minimal candle series for mocking /api/history. */
export function makeHistoryResponse(symbols: string[]): Record<string, unknown> {
  const candle = (t: number) => ({
    time: Math.floor(t / 1000),
    open: 100,
    high: 105,
    low: 95,
    close: 102,
    volume: 1000,
  });
  const base = Date.now() - 7 * 86400_000;
  const series: Record<string, unknown[]> = {};
  for (const sym of symbols) {
    series[sym] = [0, 1, 2, 3, 4].map((i) => candle(base + i * 86400_000));
  }
  return { series, adjusted: {} };
}

/** Login through the DRACO gate form. Expects the page to be at '/' already. */
export async function loginGate(page: Page): Promise<void> {
  // Gate shows after /api/status returns 401
  await expect(page.locator('#gate')).toBeVisible({ timeout: 8000 });
  await page.fill('#gatePass', TEST_PASSWORD);
  await page.locator('#gateForm button[type="submit"]').click();
  // Successful login triggers location.reload(); wait for gate to be hidden again
  await expect(page.locator('#gate')).toBeHidden({ timeout: 10_000 });
}

type AuthFixture = { authedPage: Page };

export const test = base.extend<AuthFixture>({
  authedPage: async ({ page }, use) => {
    await page.goto('/');
    await loginGate(page);
    await use(page);
  },
});
