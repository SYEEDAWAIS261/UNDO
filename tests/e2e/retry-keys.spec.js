// The create-project form's idempotency key in the browser: kept when the same project is asked for
// again after an error (so the server can return the first one), and dropped after
// IDEMPOTENCY_KEY_REUSED, so a deliberate next press makes a new project instead of failing again.
// The two error answers are given by the browser test itself; the last request reaches the API.
import { expect, test } from '@playwright/test';
import { createUser, signIn, watch } from './helpers.js';

test('keeps its key for a retry and starts a new one after IDEMPOTENCY_KEY_REUSED', async ({ page }) => {
  const user = await createUser('retry-keys');
  const problems = watch(page, { allow: [/^503 POST \/api\/v1\/projects$/, /^409 POST \/api\/v1\/projects$/] });
  await signIn(page, user);

  const keys = [];
  const answers = [
    { status: 503, body: { success: false, error: { code: 'WRITE_NOT_CONFIRMED', message: 'The database did not confirm this change in time. It may have been saved. Check the current state before you try again. A request that carried an idempotency key can be sent again with the same key' } } },
    { status: 409, body: { success: false, error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'This idempotency key belongs to a project that was deleted. Use a new key' } } },
  ];
  await page.route('**/api/v1/projects', async (route) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    keys.push(route.request().postDataJSON().idempotencyKey);
    const answer = answers.shift();
    if (answer) await route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
    else await route.continue();
  });

  await page.goto('/app/projects/new');
  await page.getByLabel('Project name').fill('Retried shop');
  const create = page.getByRole('button', { name: 'Create project' });

  // 1. The change may have been saved: the message says so.
  await create.click();
  await expect(page.getByText('It may have been saved')).toBeVisible();

  // 2. Pressed again with the same values: the same key, so the server could return the first project.
  await create.click();
  await expect(page.getByText('An earlier try of this form already made a project')).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^web_/);
  expect(keys[1]).toBe(keys[0]);

  // 3. A deliberate next press: a new key, and the project is made.
  await create.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('cannot be shown again')).toBeVisible();
  expect(keys).toHaveLength(3);
  expect(keys[2]).toMatch(/^web_/);
  expect(keys[2]).not.toBe(keys[0]);
  expect(problems).toEqual([]);
});
