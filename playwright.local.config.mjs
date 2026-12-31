/**
 * Playwright against the local server (`npm run local`): a real Worker on 127.0.0.1:8791 with LOCAL=true.
 *
 * These specs need the Durable Object: account creation from the phrase, the first sealed push, a second device
 * loading the copy, and visits crossing as sealed chunks. Start the server first (`npm run local`), then
 * `npm run test:e2e:local`; nothing is started or reset here.
 */

import { defineConfig } from '@playwright/test';

const BASE = process.env.E2E_LOCAL_URL ?? 'http://127.0.0.1:8791';
process.env.E2E_LOCAL_URL = BASE;

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: /local-.*\.spec\.mjs/,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: BASE,
    trace: 'off',
    screenshot: 'only-on-failure',
    video: 'off'
  }
});
