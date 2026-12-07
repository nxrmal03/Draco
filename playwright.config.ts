import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

function parseEnvFile(file: string): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 0) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return out;
  } catch {
    return {};
  }
}

const dotenv = parseEnvFile(path.resolve(__dirname, '.env'));

const DRACO_INTERNAL_SECRET =
  process.env.DRACO_INTERNAL_SECRET ?? dotenv.DRACO_INTERNAL_SECRET ?? '';
const SCREENER_UPSTREAM =
  process.env.SCREENER_UPSTREAM ?? dotenv.SCREENER_UPSTREAM ?? 'http://127.0.0.1:3000';

// Fixed test password — never the production password
export const TEST_PASSWORD = 'draco-e2e-test-pw';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5180',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'node server.js',
      url: 'http://127.0.0.1:5180',
      // Same policy as Next.js: always start fresh in CI for a cold-start run.
      reuseExistingServer: !process.env.CI,
      timeout: 15_000,
      env: {
        PORT: '5180',
        APP_PASSWORD: TEST_PASSWORD,
        SCREENER_UPSTREAM,
        DRACO_INTERNAL_SECRET,
      },
    },
    {
      command: 'npm run dev',
      cwd: path.resolve(__dirname, 'dashboard'),
      url: 'http://127.0.0.1:3000/screener',
      // Always start fresh so DRACO_TEST_FIXTURE=1 is guaranteed active.
      // A stale reused Next.js instance without that env var would render the
      // error state instead of fixture data, breaking all table assertions.
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        DRACO_TEST_FIXTURE: '1',
      },
    },
  ],
});
