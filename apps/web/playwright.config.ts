import { defineConfig } from '@playwright/test';
import { introStorageState } from './e2e/intro.js';
import { webOrigin } from './e2e/origin.js';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  globalTeardown: './e2e/teardown.ts',
  use: {
    baseURL: webOrigin,
    storageState: introStorageState,
    channel: process.env.TEAMHUB_E2E_CHROME === '1' ? 'chrome' : undefined,
  },
  webServer: {
    command: 'tsx e2e/server.ts',
    url: webOrigin,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
