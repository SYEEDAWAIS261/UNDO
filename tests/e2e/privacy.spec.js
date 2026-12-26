// What a person sees of skipped and private fields: a restore with skipped fields is never shown
// as complete, and a value marked private is shown as hidden, nowhere in the page.
import { expect, test } from '@playwright/test';
import { call, createProject, createUser, signIn, watch } from './helpers.js';

const SECRET = 'S3CR3T-BROWSER-6060';

test('shows a restore with skipped fields as not complete, and hides private values', async ({ page }) => {
  const problems = watch(page);
  const user = await createUser('Hina Malik');
  const project = await createProject(user);
  const { undo } = project;
  undo.registerHandler('product', {
    // As the Mongoose handler reports a calculated field it did not write.
    applyFields: async () => ({
      status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }],
      before: { price: { exists: true, value: 90 }, finalPrice: { exists: false } }, after: { price: { exists: true, value: 100 }, finalPrice: { exists: false } },
    }),
  });
  await undo.syncHandlers();
  const key = { resource: 'product', resourceId: 'desk-1' };
  await undo.captureCreate({ ...key, after: { name: 'Desk', price: 100, finalPrice: 100, supplierNote: SECRET }, resourceLabel: 'Desk', resourceLabelField: 'name', status: 'COMMITTED' });
  const ev = await undo.captureUpdate({ ...key, before: { price: 100, finalPrice: 100, supplierNote: SECRET }, after: { price: 90, finalPrice: 90, supplierNote: `${SECRET}-new` }, resourceLabel: 'Desk', resourceLabelField: 'name', status: 'COMMITTED' });

  const preview = await call('/recovery/preview', { token: user.token, body: { eventId: ev.id, fields: ['price', 'finalPrice'] } });
  const request = await call('/recovery/requests', { token: user.token, body: { eventId: ev.id, fields: ['price', 'finalPrice'], expectedVersion: preview.currentVersion } });
  await call(`/recovery/requests/${request.id}/approve`, { token: user.token });
  await undo.runPendingRestores();

  await signIn(page, user);
  await page.goto(`/app/recovery/${request.id}`);
  await expect(page.getByText('Restored with skipped fields.')).toBeVisible();
  await expect(page.getByText('This was not a complete restore')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Skipped fields' })).toBeVisible();
  await expect(page.locator('code', { hasText: 'finalPrice' }).first()).toBeVisible();

  await page.goto('/app/recovery');
  await expect(page.getByText('1 skipped: not a complete restore').first()).toBeVisible();

  // Before the field is excluded, its value is in history; afterwards it is hidden everywhere.
  await page.goto(`/app/events/${ev.id}`);
  await expect(page.getByText(SECRET).first()).toBeVisible();
  await call(`/projects/${project.id}`, { token: user.token, method: 'PATCH', body: { excludedFields: ['supplierNote'] } });
  await page.reload();
  await expect(page.getByText('Hidden: marked private').first()).toBeVisible();
  expect(await page.content()).not.toContain(SECRET);
  await page.goto(`/app/activity`);
  await page.waitForLoadState('networkidle');
  expect(await page.content()).not.toContain(SECRET);
  expect(problems).toEqual([]);
});
