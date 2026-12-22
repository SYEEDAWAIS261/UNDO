// Step-up in the browser (C3): a fresh authenticator code before a person approves a restore, where
// the project asks for it, and for changing that setting.
import { expect, test } from '@playwright/test';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { PASSWORD, call, createProject, createUser, toast, watch, withDatabase } from './helpers.js';

/**
 * Codes work once (the API tests prove it). A browser test cannot wait half a minute for each new code,
 * so before each code it clears the record of the last used one in the test database.
 */
async function freshCode(user) {
  await withDatabase(async (db) => {
    const person = await db.collection('users').findOne({ email: user.email });
    await db.collection('twofactors').updateOne({ user: person._id }, { $set: { lastUsedStep: -1 } });
  });
  return codeAt(user.secret, stepAt());
}

async function withTwoFactor(user) {
  const { secret } = await call('/me/two-factor/setup', { token: user.token, body: { password: PASSWORD } });
  await call('/me/two-factor/confirm', { token: user.token, body: { code: codeAt(secret, stepAt()) } });
  return { ...user, secret };
}

async function signIn(page, user) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  if (user.secret) {
    await page.getByLabel('Authentication code').fill(await freshCode(user));
    await page.getByRole('button', { name: 'Sign in' }).click();
  }
  // After a sign-out the app may return to the page that was open, so any page of the app will do.
  await page.waitForURL(/\/app(\/|$)/);
}

/** A project that can restore products, with the setting on (set in the database, as an owner would). */
async function shop(user, { required = true } = {}) {
  const project = await createProject(user);
  project.undo.registerHandler('product', { applyFields: async () => ({ status: 'applied' }) });
  await project.undo.syncHandlers();
  if (required) {
    await withDatabase((db) => db.collection('projects').updateOne({ publicId: project.id }, { $set: { 'settings.recovery.requireStepUpForApproval': true } }));
  }
  return project;
}
async function changed(project, name) {
  const captured = await project.undo.capture({ resource: 'product', resourceId: name, resourceLabel: name, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 } });
  await captured.commit();
  return captured.event.id;
}
async function requested(user, eventId) {
  const { currentVersion } = await call('/recovery/preview', { token: user.token, body: { eventId } });
  return (await call('/recovery/requests', { token: user.token, body: { eventId, expectedVersion: currentVersion } })).id;
}
const statusOf = (id) => withDatabase(async (db) => (await db.collection('recoveryrequests').findOne({ publicId: id })).status);
const stepUpDialog = (page) => page.getByRole('dialog', { name: 'Confirm with your authenticator app' });

async function expectNothingStored(page, values) {
  const stored = await page.evaluate(() => [localStorage, sessionStorage]
    .flatMap((store) => Array.from({ length: store.length }, (_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`))
    .join('\n'));
  for (const v of values) {
    expect(stored).not.toContain(v);
    expect(page.url()).not.toContain(v);
  }
}

test('approving one restore asks for a fresh code once, then not again for a few minutes', async ({ page }) => {
  const problems = watch(page, { allow: [/403 POST .*\/approve$/, /400 POST .*two-factor\/verify/] });
  const owner = await withTwoFactor(await createUser('Olga Owner'));
  const project = await shop(owner);
  const first = await requested(owner, await changed(project, 'Desk lamp'));
  const second = await requested(owner, await changed(project, 'Office chair'));
  await signIn(page, owner);

  await page.goto(`/app/recovery/${first}`);
  await page.getByRole('button', { name: 'Approve and restore' }).click();
  await page.getByRole('dialog', { name: 'Approve this restore' }).getByRole('button', { name: 'Approve and restore' }).click();
  const dialog = stepUpDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Recovery codes cannot be used here.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Use a recovery code instead' })).toHaveCount(0);
  await dialog.getByLabel('Authentication code').fill('000000');
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(dialog.getByText(/The code is not correct/)).toBeVisible();
  expect(await statusOf(first)).toBe('PENDING_APPROVAL');
  const code = await freshCode(owner);
  await dialog.getByLabel('Authentication code').fill(code);
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await toast(page, 'The restore was approved');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Approved. Waiting for your application to pick it up.')).toBeVisible();
  expect(await statusOf(first)).toBe('QUEUED');
  await expectNothingStored(page, [code]);

  // Still fresh: the next approval goes straight through.
  await page.goto(`/app/recovery/${second}`);
  await page.getByRole('button', { name: 'Approve and restore' }).click();
  await page.getByRole('dialog', { name: 'Approve this restore' }).getByRole('button', { name: 'Approve and restore' }).click();
  await toast(page, 'The restore was approved');
  await expect(stepUpDialog(page)).toHaveCount(0);
  expect(await statusOf(second)).toBe('QUEUED');
  expect(problems).toEqual([]);
});

test('approving a group asks for the code when the server does, and approves all of it', async ({ page }) => {
  const problems = watch(page, { allow: [/403 POST .*\/batches\/.*\/approve$/] });
  const owner = await withTwoFactor(await createUser('Gina Group'));
  const project = await shop(owner);
  const ids = [await requested(owner, await changed(project, 'Mug')), await requested(owner, await changed(project, 'Plate'))];
  const batchId = 'batch_e2e_step_up';
  await withDatabase((db) => db.collection('recoveryrequests').updateMany({ publicId: { $in: ids } }, { $set: { batchId } }));
  await signIn(page, owner);

  await page.goto(`/app/recovery?batchId=${batchId}`);
  await page.getByRole('button', { name: 'Approve all 2' }).click();
  await page.getByRole('dialog', { name: 'Approve 2 restores' }).getByRole('button', { name: 'Approve all' }).click();
  const dialog = stepUpDialog(page);
  // Closing the code dialog approves nothing and shows no error.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  // An error toast would appear within moments: wait for one, and expect none.
  await expect(page.locator('.toast-zone .toast-item.bad')).toBeVisible({ timeout: 1500 }).then(() => { throw new Error('An error was shown for a cancelled code'); }, () => {});
  expect(await Promise.all(ids.map(statusOf))).toEqual(['PENDING_APPROVAL', 'PENDING_APPROVAL']);

  await page.getByRole('dialog', { name: 'Approve 2 restores' }).getByRole('button', { name: 'Approve all' }).click();
  await stepUpDialog(page).getByLabel('Authentication code').fill(await freshCode(owner));
  await stepUpDialog(page).getByRole('button', { name: 'Confirm' }).click();
  await toast(page, '2 restores approved');
  expect(await Promise.all(ids.map(statusOf))).toEqual(['QUEUED', 'QUEUED']);
  expect(problems).toEqual([]);
});

test('request and approve asks for the code before anything is created', async ({ page }) => {
  const problems = watch(page);
  const owner = await withTwoFactor(await createUser('Rita Request'));
  const project = await shop(owner);
  const eventId = await changed(project, 'Bookshelf');
  await signIn(page, owner);
  const count = () => withDatabase((db) => db.collection('recoveryrequests').countDocuments({}));
  const before = await count();

  await page.goto(`/app/recovery/new?eventId=${eventId}`);
  await page.getByRole('button', { name: /Continue with 1 field/ }).click();
  await page.getByRole('dialog', { name: 'Confirm this restore' }).getByRole('button', { name: 'Approve and restore' }).click();
  await stepUpDialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog', { name: 'Confirm this restore' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Confirm this restore' }).getByText(/No code was entered/)).toHaveCount(0);
  expect(await count()).toBe(before);

  await page.getByRole('dialog', { name: 'Confirm this restore' }).getByRole('button', { name: 'Approve and restore' }).click();
  await stepUpDialog(page).getByLabel('Authentication code').fill(await freshCode(owner));
  await stepUpDialog(page).getByRole('button', { name: 'Confirm' }).click();
  await page.waitForURL(/\/app\/recovery\/rec_/);
  await expect(page.getByText('Approved. Waiting for your application to pick it up.')).toBeVisible();
  expect(await count()).toBe(before + 1);
  expect(problems).toEqual([]);
});

test('an approver without two-factor authentication is sent to set it up, and can still request', async ({ page }) => {
  const problems = watch(page);
  const owner = await createUser('Nora Nocode');
  const project = await shop(owner);
  const eventId = await changed(project, 'Sofa');
  const id = await requested(owner, await changed(project, 'Rug'));
  await signIn(page, owner);

  await page.goto(`/app/recovery/${id}`);
  await expect(page.getByText('This project asks approvers for a code from their authenticator app.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Turn on two-factor authentication' })).toHaveAttribute('href', '/app/security');
  await expect(page.getByRole('button', { name: 'Approve and restore' })).toHaveCount(0);

  await page.goto(`/app/recovery/new?eventId=${eventId}`);
  await page.getByRole('button', { name: /Continue with 1 field/ }).click();
  const confirm = page.getByRole('dialog', { name: 'Request this restore' });
  await expect(confirm.getByRole('button', { name: 'Approve and restore' })).toHaveCount(0);
  await confirm.getByRole('button', { name: 'Request restore' }).click();
  await page.waitForURL(/\/app\/recovery\/rec_/);
  expect(problems).toEqual([]);
});

test('the setting: on and off need a fresh code, and it is shown only to people who can use it', async ({ page }) => {
  const problems = watch(page, { allow: [/403 PATCH .*\/projects\//, /403 POST .*\/projects\/.*\/credentials$/] });
  const owner = await withTwoFactor(await createUser('Sam Settings'));
  const project = await shop(owner, { required: false });
  const setting = () => withDatabase(async (db) => (await db.collection('projects').findOne({ publicId: project.id })).settings.recovery.requireStepUpForApproval);
  await signIn(page, owner);

  await page.goto(`/app/projects/${project.id}/settings`);
  const recovery = page.locator('form').filter({ hasText: 'Who can approve restores' });
  await recovery.getByLabel('Ask for a new authenticator code before a person approves a restore').check();
  await recovery.getByRole('button', { name: 'Save changes' }).click();
  await stepUpDialog(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(recovery.locator('.alert, .note').filter({ hasText: 'No code was entered' })).toHaveCount(0);
  expect(await setting()).toBe(false);

  await recovery.getByRole('button', { name: 'Save changes' }).click();
  await stepUpDialog(page).getByLabel('Authentication code').fill(await freshCode(owner));
  await stepUpDialog(page).getByRole('button', { name: 'Confirm' }).click();
  await toast(page, 'Recovery settings were saved');
  expect(await setting()).toBe(true);

  // While it is on, a key that can approve restores also asks for a code, here once the last one is over.
  await withDatabase(async (db) => {
    const person = await db.collection('users').findOne({ email: owner.email });
    await db.collection('sessions').updateMany({ user: person._id }, { $unset: { stepUpAt: '' } });
  });
  await page.goto(`/app/projects/${project.id}/credentials`);
  await page.getByRole('button', { name: 'New key' }).click();
  const newKey = page.getByRole('dialog', { name: 'New API key' });
  await newKey.getByLabel('Name').fill('Approver');
  await newKey.getByLabel('Custom').check();
  await newKey.getByLabel('Read history').check();
  await newKey.getByLabel('Approve restores').check();
  await newKey.getByRole('button', { name: 'Create key' }).click();
  await stepUpDialog(page).getByLabel('Authentication code').fill(await freshCode(owner));
  await stepUpDialog(page).getByRole('button', { name: 'Confirm' }).click();
  const secrets = page.getByRole('dialog', { name: 'New key: Approver' });
  await expect(secrets).toBeVisible();
  await secrets.getByRole('button', { name: 'I have saved the secret' }).click();
  expect(await withDatabase((db) => db.collection('apicredentials').countDocuments({ name: 'Approver' }))).toBe(1);

  // Someone without two-factor authentication sees the state and how to change it, no checkbox.
  const other = await createUser('Pete Plain');
  await withDatabase(async (db) => {
    const person = await db.collection('users').findOne({ email: other.email });
    const doc = await db.collection('projects').findOne({ publicId: project.id });
    await db.collection('projectmembers').insertOne({ project: doc._id, user: person._id, role: 'owner', createdAt: new Date(), updatedAt: new Date() });
  });
  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/login');
  await signIn(page, other);
  await page.goto(`/app/projects/${project.id}/settings`);
  const theirs = page.locator('form').filter({ hasText: 'Who can approve restores' });
  await expect(theirs.getByText('New authenticator code before approving:')).toBeVisible();
  await expect(theirs.getByLabel('Ask for a new authenticator code before a person approves a restore')).toHaveCount(0);
  expect(problems).toEqual([]);
});
