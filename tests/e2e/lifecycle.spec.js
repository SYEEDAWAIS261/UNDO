/*
 * The acceptance test: a real shop with its own database, the real SDK, the real API and a real
 * browser. 85,000 becomes 58,000 in the shop, and a person restores it in the UNDO dashboard.
 */
import { expect, test } from '@playwright/test';
import { createStore } from '../../examples/demo-store/src/app.js';
import { databaseUri } from './global-setup.js';

const API = 'http://localhost:4200/api/v1';
const PASSWORD = 'Correct-horse-42';
const email = `sara-${Date.now()}@example.com`;
const quiet = { debug() {}, warn() {}, error() {}, log() {} };
const STORE = 'http://localhost:4300';

test.describe.configure({ mode: 'serial' });

let page;
let store;
let server;
let keys;
const problems = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(m.text()); });
});
test.afterAll(async () => {
  server?.close();
  await store?.close();
  await page?.close();
});

const shop = async (method, path, body) => {
  const res = await fetch(`${STORE}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return res.status === 204 ? null : res.json();
};
const laptop = async () => (await shop('GET', '/products')).find((p) => p.name === 'HP EliteBook 840 G8');

test('registers, confirms the email address and signs in', async () => {
  await page.goto('/register');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Enter a valid email address')).toBeVisible();

  await page.getByLabel('Full name').fill('Sara Ahmed');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Confirm password').fill(PASSWORD);
  await page.getByLabel(/I accept the/).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Your account is ready' })).toBeVisible();
  await expect(page.getByText('No email was sent')).toBeVisible();

  const [message] = (await (await fetch(`${API}/dev/outbox?to=${email}`)).json()).data;
  await page.goto(/http\S+verify-email\S+/.exec(message.text)[0]);
  await expect(page.getByRole('heading', { name: 'Email address confirmed' })).toBeVisible();
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill('wrong');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('The email address or password is not correct')).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Connect your first application')).toBeVisible();
});

test('creates a project and shows the secret key once', async () => {
  await page.getByRole('link', { name: 'Create a project' }).click();
  await page.getByLabel('Project name').fill('Test shop');
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('cannot be shown again')).toBeVisible();
  const env = await dialog.locator('.code code').innerText();
  keys = Object.fromEntries(env.trim().split('\n').map((line) => line.split('=')));
  expect(keys.UNDO_SECRET_KEY).toMatch(/^undo_sk_/);
  await dialog.getByRole('button', { name: 'I have saved the secret' }).click();
  await expect(page.getByText('0 of 4 steps done')).toBeVisible();
  await page.getByRole('link', { name: 'API keys' }).click();
  await expect(page.getByText(keys.UNDO_PUBLIC_KEY)).toBeVisible();
  expect(await page.content()).not.toContain(keys.UNDO_SECRET_KEY);
});

test('connects the shop and records a price change from 85,000 to 58,000', async () => {
  store = await createStore({
    mongoUri: databaseUri('undo_e2e_store'), logger: quiet,
    undoConfig: { projectId: keys.UNDO_PROJECT_ID, publicKey: keys.UNDO_PUBLIC_KEY, secretKey: keys.UNDO_SECRET_KEY, baseUrl: API },
  });
  server = store.app.listen(4300);
  const before = await laptop();
  expect(before.price).toBe(85000);
  await shop('PATCH', `/products/${before._id}`, { price: 58000 });
  await shop('PATCH', `/products/${before._id}`, { description: 'Updated description', stock: 7 });
  expect((await laptop()).price).toBe(58000);

  await page.getByRole('link', { name: 'Overview' }).last().click();
  await page.goto('/app/activity');
  await expect(page.getByText('85,000')).toBeVisible();
  await expect(page.getByText('58,000')).toBeVisible();
});

test('restores only the price from the dashboard', async () => {
  await page.getByRole('row').filter({ hasText: '85,000' }).getByRole('link', { name: 'HP EliteBook 840 G8' }).click();
  await expect(page.getByRole('heading', { name: 'Version comparison' })).toBeVisible();
  await page.getByRole('link', { name: 'Restore previous values' }).click();
  await expect(page.getByRole('checkbox', { name: 'price' })).toBeChecked();
  await page.getByRole('button', { name: 'Continue with 1 field' }).click();
  expect((await laptop()).price).toBe(58000); // nothing is written before approval
  await page.getByLabel('Reason (optional)').fill('Typed wrong');
  await page.getByRole('button', { name: 'Approve and restore' }).click();
  await expect(page.getByText('UNDO verified the result')).toBeVisible();

  const after = await laptop();
  expect(after).toMatchObject({ price: 85000, description: 'Updated description', stock: 7, name: 'HP EliteBook 840 G8' });

  await page.getByRole('link', { name: 'See the new history entry' }).click();
  await expect(page.getByRole('heading', { name: 'Restored: HP EliteBook 840 G8' })).toBeVisible();
  await expect(page.getByText('3 of 3')).toBeVisible();
});

test('stops when the live record changed outside UNDO', async () => {
  const { _id } = await laptop();
  await shop('PATCH', `/products/${_id}`, { price: 70000 });
  await page.goto('/app/activity');
  await page.getByRole('row').filter({ hasText: '70,000' }).getByRole('link', { name: 'HP EliteBook 840 G8' }).click();
  await page.getByRole('link', { name: 'Restore previous values' }).click();
  await store.Product.updateOne({ _id }, { price: 71000 });
  await page.getByRole('button', { name: 'Continue with 1 field' }).click();
  await page.getByRole('button', { name: 'Approve and restore' }).click();
  await expect(page.getByText('Nothing was written.')).toBeVisible();
  await expect(page.getByRole('cell', { name: '71,000' })).toBeVisible();
  expect((await laptop()).price).toBe(71000);
});

test('recreates a deleted product', async () => {
  const keyboard = (await shop('GET', '/products')).find((p) => p.name === 'Logitech MX Keys');
  await shop('DELETE', `/products/${keyboard._id}`);
  await page.goto('/app/activity?operation=DELETE,BULK_DELETE');
  await page.getByRole('link', { name: 'Logitech MX Keys' }).click();
  await page.getByRole('link', { name: 'Restore this record' }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Approve and restore' }).click();
  await expect(page.getByText('UNDO verified the result')).toBeVisible();
  const again = await shop('GET', `/products/${keyboard._id}`);
  expect(again).toMatchObject({ _id: keyboard._id, name: keyboard.name, price: keyboard.price, specs: keyboard.specs, createdAt: keyboard.createdAt });
});

test('adds a rule, detects a bulk mistake and restores every price together', async () => {
  // Bulk recovery is part of the Pro plan. Development mode allows the switch without payment.
  await page.goto('/app/billing');
  await expect(page.getByText('Payments are not active.')).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Pro' }).click();
  await page.getByRole('button', { name: 'Switch plan' }).click();
  // The Free card shows "Current plan" from the start, so wait for the switch itself: the
  // confirmation comes only after the server changed the plan, and Pro is no longer offered.
  await expect(page.getByText('The plan was changed. No payment was taken')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to Pro' })).toHaveCount(0);
  const proCard = page.locator('.plan').filter({ has: page.getByRole('heading', { name: 'Pro', exact: true }) });
  await expect(proCard.getByRole('button', { name: 'Current plan' })).toBeVisible();

  await page.goto(`/app/projects/${keys.UNDO_PROJECT_ID}/rules`);
  await page.getByRole('button', { name: 'New rule' }).click();
  await page.getByLabel('Name').fill('Price import check');
  await page.getByLabel('Change', { exact: true }).selectOption('UPDATE');
  await page.getByLabel('Changed field (optional)').fill('price');
  await page.getByLabel('More than').fill('5');
  await page.getByRole('button', { name: 'Save rule' }).click();
  await expect(page.getByText('More than 5 records with a changed "price" within 1 minute')).toBeVisible();
  // The third rule exists beside the two that every project starts with (header row plus three).
  await expect(page.getByRole('table', { name: 'Detection rules' }).getByRole('row')).toHaveCount(4);

  const before = Object.fromEntries((await shop('GET', '/products')).map((p) => [p._id, p.price]));
  await shop('POST', '/mistakes/price-import');
  await page.goto('/app/incidents');
  await page.getByRole('link', { name: 'Price import check' }).click({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Affected records (12)' })).toBeVisible();
  await page.getByRole('button', { name: /Restore 12 selected/ }).click();
  await page.getByRole('button', { name: 'Request restores' }).click();
  await page.getByRole('button', { name: 'Approve all 12' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Approve all' }).click();
  await expect.poll(async () => Object.fromEntries((await shop('GET', '/products')).map((p) => [p._id, p.price])), { timeout: 20_000 }).toEqual(before);
});

test('rotates a key so that the old one stops working', async () => {
  await page.goto(`/app/projects/${keys.UNDO_PROJECT_ID}/credentials`);
  await page.getByRole('button', { name: 'Rotate' }).click();
  await page.getByLabel('The old key').selectOption('0');
  await page.getByRole('button', { name: 'Create new key' }).click();
  await expect(page.getByRole('heading', { name: 'New key: Default key' })).toBeVisible();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await expect(page.getByText('Revoked')).toBeVisible();
  await expect(store.link.undo.ping()).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
});

test('signs out and protects the dashboard', async () => {
  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/app/activity');
  await expect(page).toHaveURL(/\/login/);
  expect(problems).toEqual([]);
});
