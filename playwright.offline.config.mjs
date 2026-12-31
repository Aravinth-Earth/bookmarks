/**
 * Playwright against the offline static server: no Worker, no API, no network.
 *
 * `npm run test:e2e:offline` starts `scripts/offline-server.mjs` and runs `tests/e2e/offline-*.spec.mjs`. The origin is
 * fixed at loopback so the extension built by the specs is pointed at the same place.
 */

import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_OFFLINE_PORT ?? 8792);
const BASE = `http://127.0.0.1:${PORT}`;
process.env.E2E_BASE_URL = process.env.E2E_BASE_URL ?? BASE;
process.env.E2E_OFFLINE_URL = process.env.E2E_OFFLINE_URL ?? BASE;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: /offline-.*\.spec\.mjs/,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: Number(process.env.E2E_WORKERS ?? 2),
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: BASE,
    trace: 'off',
    screenshot: 'only-on-failure',
    video: 'off'
  },
  webServer: {
    command: `node scripts/offline-server.mjs ${PORT} public`,
    url: `${BASE}/`,
    reuseExistingServer: true,
    timeout: 30_000,
    stdout: 'ignore',
    stderr: 'pipe'
  }
});
