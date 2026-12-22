// Opens every page at desktop, tablet and phone width. A page passes when it has one main heading,
// no script errors, no failed requests and no sideways scrolling.
import { expect, test } from '@playwright/test';
import mongoose from 'mongoose';
import { databaseUri } from './global-setup.js';

const API = 'http://localhost:4200/api/v1';
const PASSWORD = 'Correct-horse-42';
const PUBLIC = ['/', '/features', '/how-it-works', '/developers', '/docs/getting-started', '/docs/restore-handlers', '/pricing', '/contact', '/privacy', '/terms', '/login', '/register', '/forgot-password', '/dev/outbox'];
const SIZES = [['desktop', 1360], ['tablet', 820], ['phone', 390]];

async function call(path, { token, method = 'POST', body } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${json.error.message}`);
  return json.data;
}

let email;
let projectId;
test.beforeAll(async () => {
  email = `admin-${Date.now()}@example.com`;
  await call('/auth/register', { body: { name: 'Ada Admin', email, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true } });
  const [mail] = await call(`/dev/outbox?to=${email}`, { method: 'GET' });
  await call('/auth/verify-email', { body: { token: /token=([\w-]+)/.exec(mail.text)[1] } });
  const { accessToken } = await call('/auth/login', { body: { email, password: PASSWORD } });
  projectId = (await call('/projects', { token: accessToken, body: { name: 'A project with quite a long name for small screens', environment: 'staging', integrationType: 'webhook' } })).project.id;
  const db = await mongoose.createConnection(databaseUri('undo_e2e')).asPromise();
  await db.collection('users').updateOne({ email }, { $set: { platformRole: 'admin' } });
  await db.close();
});

async function check(page, path, problems) {
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('h1'), path).toHaveCount(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${path} scrolls sideways`).toBeLessThanOrEqual(0);
  const unnamed = await page.evaluate(() => [...document.querySelectorAll('button, a[href], input, select, textarea')]
    .filter((el) => el.offsetParent && !(el.textContent.trim() || el.getAttribute('aria-label') || el.title || el.labels?.length)).map((el) => el.outerHTML.slice(0, 120)));
  expect(unnamed, `${path} has controls without a name`).toEqual([]);
  expect(problems, path).toEqual([]);
}

for (const [name, width] of SIZES) {
  test(`every page works at ${name} width`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    const problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
    page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`); });
    for (const path of PUBLIC) await check(page, path, problems);

    await page.goto('/login');
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL('**/app');
    const p = `/app/projects/${projectId}`;
    for (const path of ['/app', '/app/activity', '/app/recovery', '/app/incidents', '/app/analytics', '/app/usage', '/app/team', '/app/billing', '/app/profile', '/app/security', '/app/notifications', '/app/projects', '/app/projects/new', p, `${p}/credentials`, `${p}/integrations`, `${p}/rules`, `${p}/team`, `${p}/settings`,
      '/admin', '/admin/users', '/admin/projects', '/admin/jobs', '/admin/plans', '/admin/audit', '/admin/messages', '/admin/settings']) await check(page, path, problems);

    if (name === 'phone') {
      await page.goto('/app');
      await page.getByRole('button', { name: 'Open menu' }).click();
      await page.getByRole('dialog').getByRole('link', { name: 'Projects' }).click();
      await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
  });
}

test('the admin overview shows the job workers that report in', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');
  await page.goto('/admin');
  const health = page.locator('dl').filter({ hasText: 'Job workers' });
  await expect(health.locator('dt', { hasText: 'Job workers' })).toBeVisible();
  await expect(health.locator('dt:has-text("Job workers") + dd')).toHaveText(/^\d+ of \d+ reporting, last report \d+ seconds? ago$/);
});

test('the landing page example restores one field and keeps the rest', async ({ page }) => {
  await page.goto('/');
  const demo = page.locator('.demo');
  const field = (name) => demo.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  await demo.getByRole('button', { name: 'Restore price' }).click();
  await expect(field('price').locator('td').nth(1)).toHaveText('85,000');
  await expect(field('stock').locator('td').nth(1)).toHaveText('4');
  await expect(demo.getByText('Restored price')).toBeVisible();
});
