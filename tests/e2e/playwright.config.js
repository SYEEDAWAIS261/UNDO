import { defineConfig, devices } from '@playwright/test';

/*
 * Starts its own API, web app and demo store on separate ports with separate databases, so a
 * running development setup and its data are not touched.
 *
 * CHROME_PATH uses an installed Chrome instead of Playwright's browser.
 */
const launchOptions = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {};

export default defineConfig({
  testDir: '.',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: 0,
  reporter: [['list']],
  globalSetup: './global-setup.js',
  globalTeardown: './global-teardown.js',
  use: { baseURL: 'http://localhost:5273', trace: 'retain-on-failure', launchOptions },
  projects: [{ name: 'chrome', use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 900 } } }],
  outputDir: '../../test-results',
});
