/**
 * End-to-end tests against a running installation with real requests. Nothing is mocked.
 *
 * They need the web application and an API with NEUROPTRA_ENV=development or test and no mail
 * server, because they read confirmation links from the development outbox. Every run creates
 * its own accounts, so it can be repeated on the same database.
 *
 *   NODE_PATH=$(npm root -g) NEUROPTRA_E2E_URL=http://localhost:3000 playwright test -c e2e
 *
 * NODE_PATH lets the specs find the globally installed Playwright, which is why they are
 * CommonJS. From one client address the API accepts 30 failed sign-ins in 15 minutes; one run
 * uses fewer than ten.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const { defineConfig } = require('playwright/test');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: '*.spec.cjs',
  outputDir: '../test-results',
  // The first visit of a page on a development server includes compiling it.
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.NEUROPTRA_E2E_URL ?? 'http://localhost:3000',
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
