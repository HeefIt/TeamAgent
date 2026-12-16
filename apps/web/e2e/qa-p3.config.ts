import { defineConfig } from '@playwright/test';

const {
  P3_BROWSER_ORIGIN,
  P3_BROWSER_MODEL_ORIGIN,
  P3_BROWSER_ARTIFACTS,
  P3_BROWSER_EXECUTABLE,
} = process.env;
if (
  !P3_BROWSER_ORIGIN ||
  !P3_BROWSER_MODEL_ORIGIN ||
  !P3_BROWSER_ARTIFACTS ||
  !P3_BROWSER_EXECUTABLE
) {
  throw new Error('Start this test with p3-acceptance/browser-run.mjs');
}

export default defineConfig({
  testDir: '.',
  testMatch: 'qa-p3.pw.ts',
  workers: 1,
  timeout: 60_000,
  outputDir: P3_BROWSER_ARTIFACTS,
  reporter: 'list',
  use: {
    baseURL: P3_BROWSER_ORIGIN,
    launchOptions: { executablePath: P3_BROWSER_EXECUTABLE },
    storageState: {
      cookies: [],
      origins: [
        {
          origin: P3_BROWSER_ORIGIN,
          localStorage: [{ name: 'teamhub.aboutDataIntroShown', value: '1' }],
        },
      ],
    },
    trace: 'on',
    screenshot: 'only-on-failure',
  },
});
