// Takes the landing page screenshot from the running app with the demo account.
// Needs "npm run seed" and "npm run dev". CHROME_PATH selects an installed browser.
import { chromium } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const base = process.env.APP_URL || 'http://localhost:5173';
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });
await page.goto(`${base}/login`);
await page.getByLabel('Email address').fill('demo@undo.test');
await page.getByLabel('Password', { exact: true }).fill('Undo-demo-2026');
await page.getByRole('button', { name: 'Sign in' }).click();
await page.getByRole('heading', { name: 'Recent activity' }).waitFor();
await page.waitForLoadState('networkidle');
await page.screenshot({ path: fileURLToPath(new URL('../apps/web/public/screens/dashboard.png', import.meta.url)) });
await browser.close();
console.log('Saved apps/web/public/screens/dashboard.png');
