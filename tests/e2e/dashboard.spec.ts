/**
 * DRACO trading dashboard tests.
 *
 * Uses mocked /api/* responses so no live Kite credentials are required.
 * The authedPage fixture handles gate authentication before each test.
 */

import { test, expect, STATUS_DISCONNECTED, STATUS_CONNECTED, makeHistoryResponse } from './fixtures';

// F&O basket uses these symbols in render; a minimal subset is enough for mocks.
const FO_SAMPLE = ['RELIANCE', 'INFY', 'TCS', 'NIFTY'];

test.describe('toolbar elements', () => {
  test('basket selector buttons render', async ({ authedPage: page }) => {
    await expect(page.locator('[data-scope="fo"]')).toBeVisible();
    await expect(page.locator('[data-scope="commod"]')).toBeVisible();
    await expect(page.locator('[data-scope="future"]')).toBeVisible();
  });

  test('interval buttons render', async ({ authedPage: page }) => {
    await expect(page.locator('[data-interval="day"]')).toBeVisible();
    await expect(page.locator('[data-interval="week"]')).toBeVisible();
    await expect(page.locator('[data-interval="60minute"]')).toBeVisible();
  });

  test('range buttons render', async ({ authedPage: page }) => {
    await expect(page.locator('[data-range="365"]')).toBeVisible();
    await expect(page.locator('[data-range="1095"]')).toBeVisible();
  });

  test('chart type buttons render (Line, Candles, Heikin Ashi)', async ({ authedPage: page }) => {
    await expect(page.locator('[data-type="line"]')).toBeVisible();
    await expect(page.locator('[data-type="candle"]')).toBeVisible();
    await expect(page.locator('[data-type="ha"]')).toBeVisible();
  });

  test('indicators toggle button is present', async ({ authedPage: page }) => {
    await expect(page.locator('#indToggle')).toBeVisible();
  });
});

test.describe('disconnected state', () => {
  test('shows "Connect your Zerodha account" message when Kite not connected', async ({
    authedPage: page,
  }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_DISCONNECTED }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    const chartState = page.locator('#chartState');
    await expect(chartState).toContainText('Connect', { timeout: 8000 });
  });

  test('Connect Zerodha button is visible when disconnected', async ({
    authedPage: page,
  }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_DISCONNECTED }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#loginBtn')).toBeVisible({ timeout: 8000 });
  });
});

test.describe('connected state with mocked data', () => {
  test.beforeEach(async ({ authedPage: page }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_CONNECTED }),
    );
    await page.route('/api/history**', (route) =>
      route.fulfill({ json: makeHistoryResponse(FO_SAMPLE) }),
    );
    await page.route('/api/universe', (route) =>
      route.fulfill({ json: { status: 'ready', list: FO_SAMPLE } }),
    );
    await page.route('/api/quote**', (route) =>
      route.fulfill({ json: { quotes: {} } }),
    );
  });

  test('chart container receives a canvas element after data loads', async ({
    authedPage: page,
  }) => {
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    // LightweightCharts creates multiple canvas elements inside #chart
    await expect(page.locator('#chart canvas').first()).toBeVisible({ timeout: 10_000 });
  });

  test('chart state clears (no error message) when data loads', async ({
    authedPage: page,
  }) => {
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#chart canvas').first()).toBeVisible({ timeout: 10_000 });
    // Once data is loaded, #chartState must not contain an API/connection error message
    const stateText = await page.locator('#chartState').textContent() ?? '';
    expect(stateText).not.toMatch(/HTTP|Cannot reach|timed out|API_ERROR/i);
  });

  test('switching to Commodity basket triggers new history load', async ({
    authedPage: page,
  }) => {
    let historyCallCount = 0;
    await page.route('/api/history**', (route) => {
      historyCallCount++;
      return route.fulfill({ json: makeHistoryResponse(FO_SAMPLE) });
    });
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#chart canvas').first()).toBeVisible({ timeout: 10_000 });
    const before = historyCallCount;
    await page.locator('[data-scope="commod"]').click();
    await page.waitForTimeout(500);
    expect(historyCallCount).toBeGreaterThan(before);
  });

  test('switching timeframe triggers new history load', async ({
    authedPage: page,
  }) => {
    let historyCallCount = 0;
    await page.route('/api/history**', (route) => {
      historyCallCount++;
      return route.fulfill({ json: makeHistoryResponse(FO_SAMPLE) });
    });
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#chart canvas').first()).toBeVisible({ timeout: 10_000 });
    const before = historyCallCount;
    await page.locator('[data-interval="week"]').click();
    await page.waitForTimeout(500);
    expect(historyCallCount).toBeGreaterThan(before);
  });
});

test.describe('loading and error states', () => {
  test('API error shows error message in chartState', async ({ authedPage: page }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ status: 500, json: { error: { code: 'SERVER_ERROR', message: 'Internal error' } } }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    // handleError is called; either chartState shows something or loginBtn appears
    await page.waitForTimeout(2000);
    const stateShown = await page.locator('#chartState.show').count();
    const loginShown = await page.locator('#loginBtn:not([hidden])').count();
    expect(stateShown + loginShown).toBeGreaterThan(0);
  });

  test('history API error shows error in chartState', async ({ authedPage: page }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_CONNECTED }),
    );
    await page.route('/api/history**', (route) =>
      route.fulfill({ status: 503, json: { error: { code: 'SERVER_ERROR', message: 'Upstream down' } } }),
    );
    await page.route('/api/universe', (route) =>
      route.fulfill({ json: { status: 'ready', list: [] } }),
    );
    await page.route('/api/quote**', (route) =>
      route.fulfill({ json: { quotes: {} } }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    await expect(page.locator('#chartState.show')).toBeVisible({ timeout: 10_000 });
  });
});

test.describe('strategy controls', () => {
  test('indicators panel opens and closes', async ({ authedPage: page }) => {
    await page.route('/api/status', (route) =>
      route.fulfill({ json: STATUS_DISCONNECTED }),
    );
    await page.reload();
    await expect(page.locator('#gate')).toBeHidden({ timeout: 5000 });
    const toggle = page.locator('#indToggle');
    await toggle.click();
    await expect(page.locator('#indPanel')).toBeVisible();
    await toggle.click();
    await expect(page.locator('#indPanel')).toBeHidden();
  });
});
