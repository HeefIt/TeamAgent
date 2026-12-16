import { defineConfig } from '@playwright/test';

const {
  P2_BROWSER_ORIGIN,
  P2_BROWSER_MODEL_ORIGIN,
  P2_BROWSER_ARTIFACTS,
  P2_BROWSER_EXECUTABLE,
} = process.env;
if (
  !P2_BROWSER_ORIGIN ||
  !P2_BROWSER_MODEL_ORIGIN ||
  !P2_BROWSER_ARTIFACTS ||
  !P2_BROWSER_EXECUTABLE
) {
  throw new Error('Start this test with p2-acceptance/browser-run.mjs');
}

export default defineConfig({
  testDir: '.',
  testMatch: 'daily-summary-p2.pw.ts',
  workers: 1,
  timeout: 60_000,
  outputDir: P2_BROWSER_ARTIFACTS,
  reporter: 'list',
  use: {
    baseURL: P2_BROWSER_ORIGIN,
    launchOptions: { executablePath: P2_BROWSER_EXECUTABLE },
    storageState: {
      cookies: [],
      origins: [
        {
          origin: P2_BROWSER_ORIGIN,
          localStorage: [{ name: 'teamhub.aboutDataIntroShown', value: '1' }],
        },
      ],
    },
    trace: 'on',
    screenshot: 'only-on-failure',
  },
});
