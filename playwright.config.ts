import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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

// Tests run on dedicated ports (5181/3001) so the normal dev servers
// (5180/3000) are never touched, never killed, and never confused with
// the test harness.
const DRACO_TEST_PORT = Number(process.env.DRACO_TEST_PORT ?? '5181');
const NEXT_TEST_PORT  = Number(process.env.NEXT_TEST_PORT  ?? '3001');

const DRACO_INTERNAL_SECRET =
  process.env.DRACO_INTERNAL_SECRET ?? dotenv.DRACO_INTERNAL_SECRET ?? '';

// Fixed test password — never the production password
export const TEST_PASSWORD = 'draco-e2e-test-pw';

// Exported so test specs can reference ports without hardcoding.
// DRACO_TEST_BASE is the full origin of the DRACO test server.
// NEXT_TEST_URL  is the full origin of the upstream Next.js test server.
export const DRACO_TEST_BASE = `http://127.0.0.1:${DRACO_TEST_PORT}`;
export const NEXT_TEST_URL   = `http://127.0.0.1:${NEXT_TEST_PORT}`;

// Isolated token directory for each Playwright run — never touches ~/.draco
const DRACO_TOKEN_DIR = path.join(os.tmpdir(), `draco-test-tokens-${process.pid}`);

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/global-setup.ts',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${DRACO_TEST_PORT}`,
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
      // The start script frees the test port before binding so stale test
      // processes from a previous failed run never block a new run.
      command: path.resolve(__dirname, 'tests/e2e/start-draco-test.sh'),
      url: `http://127.0.0.1:${DRACO_TEST_PORT}`,
      // Always start fresh: test port is dedicated so no dev server conflicts.
      reuseExistingServer: false,
      timeout: 15_000,
      env: {
        PATH: process.env.PATH ?? '',
        PORT: String(DRACO_TEST_PORT),
        APP_PASSWORD: TEST_PASSWORD,
        SCREENER_UPSTREAM: `http://127.0.0.1:${NEXT_TEST_PORT}`,
        DRACO_INTERNAL_SECRET,
        // Redirect token writes to an isolated temp directory — never ~/.draco
        DRACO_TOKEN_DIR,
      },
    },
    {
      command: path.resolve(__dirname, 'tests/e2e/start-next-test.sh'),
      cwd: path.resolve(__dirname, 'dashboard'),
      url: `http://127.0.0.1:${NEXT_TEST_PORT}/screener`,
      // Always start fresh so DRACO_TEST_FIXTURE=1 is guaranteed active.
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        NEXT_PORT: String(NEXT_TEST_PORT),
        DRACO_TEST_FIXTURE: '1',
        // Isolate the Next.js build cache from the normal dev build.
        NEXT_DIST_DIR: '.next-test',
      },
    },
  ],
});
