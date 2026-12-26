// Uses the forms, buttons, dialogs, filters and states that the main story does not touch, and
// checks each result after a reload or through the API rather than trusting the message shown.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createRequire } from 'node:module';
import { API, call, createProject, createUser, linkFromOutbox, newEmail, PASSWORD, signIn, toast, watch, withDatabase } from './helpers.js';

const dialog = (page) => page.getByRole('dialog');
const row = (page, text) => page.getByRole('row').filter({ hasText: text });
/** The form on the reset page: never the sign-in form, which can still be on screen for a moment. */
const resetForm = (page) => page.locator('form').filter({ has: page.getByRole('button', { name: 'Send reset link' }) });
const panel = (page, title) => page.locator('section.panel').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

test('every internal link leads to a real page', async ({ page }) => {
  test.setTimeout(240_000);
  const user = await createUser('Link Checker', { admin: true });
  const project = await createProject(user);
  await project.undo.captureUpdate({ resource: 'product', resourceId: '1', before: { a: 1 }, after: { a: 2 }, status: 'COMMITTED' });
  const problems = watch(page);
  await signIn(page, user);
  const seen = new Set(['/app']);
  const queue = ['/', '/app', '/admin', '/docs/getting-started'];
  const broken = [];
  while (queue.length) {
    const path = queue.shift();
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    if (!path.startsWith('/api/')) {
      const missing = await page.getByRole('heading', { name: /This page does not exist|Guide not found/ }).count();
      if (missing || !(await page.locator('h1').count())) broken.push(path);
      const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')));
      for (const href of links.filter((h) => h.startsWith('/')).map((h) => h.split('#')[0])) if (!seen.has(href)) { seen.add(href); queue.push(href); }
    }
  }
  expect(broken).toEqual([]);
  expect(problems).toEqual([]);
  expect(seen.size).toBeGreaterThan(60);
});

test('contact, forgotten password and confirmation link', async ({ page }) => {
  const user = await createUser('Reset Person', { verified: false });
  const problems = watch(page, { allow: [/401 POST .*login/] });
  await page.goto('/contact');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Write a message')).toBeVisible();
  await page.getByLabel('Name').fill('Ali');
  await page.getByLabel('Email address').fill('ali@example.com');
  await page.getByLabel('Topic').selectOption('support');
  await page.getByLabel('Message').fill('Hello from the browser test');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('Your message was saved')).toBeVisible();

  await page.goto('/login');
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  // The address changes at once, but the sign-in page stays on screen until the next page is ready,
  // and it has an "Email address" field too (CI filled that one). So the field is looked up inside
  // the reset form, which cannot match the page being left, and is checked before sending.
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  const resetEmail = resetForm(page).getByLabel('Email address');
  await resetEmail.fill(user.email);
  await expect(resetEmail).toHaveValue(user.email);
  await resetForm(page).getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByText('If an account uses this address')).toBeVisible();
  await page.goto(await linkFromOutbox(user.email));
  await page.getByLabel('New password', { exact: true }).fill('Short1');
  await page.getByLabel('Confirm new password').fill('Other');
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page.getByText('Use at least 10 characters')).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill('Brand-new-pass-9');
  await page.getByLabel('Confirm new password').fill('Brand-new-pass-9');
  await page.getByRole('button', { name: 'Save new password' }).click();
  await expect(page.getByText('You were signed out on every device')).toBeVisible();
  await signIn(page, user, 'Brand-new-pass-9');
  expect(problems).toEqual([]);
});

test('on a slow device the reset form sends the address that was typed, not an empty one', async ({ page }) => {
  // CI found the sign-in page still on screen right after "Forgot your password?" while the next
  // page loads; a slower processor makes that moment long enough to type into. Chrome is slowed 4x.
  const user = await createUser('Slow Reset');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto('/login');
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  const resetEmail = resetForm(page).getByLabel('Email address');
  await resetEmail.fill(user.email);
  await expect(resetEmail).toHaveValue(user.email);
  await resetForm(page).getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByText('If an account uses this address')).toBeVisible();
  // The address reached the server: a reset link was written for exactly this person.
  const messages = await call(`/dev/outbox?to=${encodeURIComponent(user.email)}`, { method: 'GET' });
  expect(messages.some((m) => /reset-password\?token=/.test(m.text))).toBe(true);
});

test('an unconfirmed person is told what to do and can ask for a new link', async ({ page }) => {
  const user = await createUser('New Person', { verified: false });
  const problems = watch(page);
  await signIn(page, user);
  await expect(page.getByText('Confirm your email address to create projects')).toBeVisible();
  await page.goto('/app/projects/new');
  await expect(page.getByRole('button', { name: 'Create project' })).toBeDisabled();
  await page.goto('/app/profile');
  await page.getByRole('button', { name: 'Send the link again' }).click();
  await toast(page, 'No email was sent');
  await page.goto(await linkFromOutbox(user.email));
  await page.getByRole('link', { name: 'Create a project' }).click();
  await expect(page.getByRole('button', { name: 'Create project' })).toBeEnabled();
  expect(problems).toEqual([]);
});

test('project settings, keys, handlers, webhook and rules are saved', async ({ page }) => {
  test.setTimeout(120_000);
  const user = await createUser('Sam Settings', { plan: 'business' });
  const project = await createProject(user);
  const base = `/app/projects/${project.id}`;
  const problems = watch(page);
  await signIn(page, user);

  await page.goto(`${base}/settings`);
  await page.getByLabel('Project name').fill('Renamed shop');
  await page.getByLabel('Description').fill('A description');
  await page.getByLabel('Restore delivery').selectOption('webhook');
  await panel(page, 'General').getByRole('button', { name: 'Save changes' }).click();
  await toast(page, 'General settings were saved');
  await page.getByLabel('Keep history for (days)').fill('9999');
  await panel(page, 'History and privacy').getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('At most 3,650 days')).toBeVisible();
  await page.getByLabel('Keep history for (days)').fill('45');
  await page.getByLabel('Never record these fields').fill('costPrice\ncustomer.phone');
  await panel(page, 'History and privacy').getByRole('button', { name: 'Save changes' }).click();
  await toast(page, 'History and privacy settings were saved');
  await page.getByLabel('Who can approve restores').selectOption('two_person');
  await page.getByLabel('Let API keys approve their own restores').check();
  await expect(page.getByText('written without human approval')).toBeVisible();
  await panel(page, 'Recovery').getByRole('button', { name: 'Save changes' }).click();
  await toast(page, 'Recovery settings were saved');
  await page.reload();
  await expect(page.getByLabel('Project name')).toHaveValue('Renamed shop');
  await expect(page.getByLabel('Keep history for (days)')).toHaveValue('45');
  await expect(page.getByLabel('Never record these fields')).toHaveValue('costPrice\ncustomer.phone');
  await expect(page.getByLabel('Who can approve restores')).toHaveValue('two_person');
  await expect(page.getByLabel('Let API keys approve their own restores')).toBeChecked();

  await page.goto(`${base}/credentials`);
  await page.getByRole('button', { name: 'New key', exact: true }).click();
  await dialog(page).getByLabel('Name').fill('Staging server');
  await dialog(page).getByLabel('Expires').selectOption('30');
  await dialog(page).getByRole('button', { name: 'Create key' }).click();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await expect(row(page, 'Staging server')).toContainText('Until');
  await row(page, 'Staging server').getByRole('button', { name: 'Revoke' }).click();
  await dialog(page).getByRole('button', { name: 'Keep as is' }).click();
  await expect(row(page, 'Staging server')).toContainText('Active');
  await row(page, 'Staging server').getByRole('button', { name: 'Revoke' }).click();
  await dialog(page).getByRole('button', { name: 'Revoke key' }).click();
  await expect(row(page, 'Staging server')).toContainText('Revoked');

  await page.goto(`${base}/integrations`);
  await page.getByLabel('Webhook URL').fill('not a url');
  await page.getByRole('button', { name: 'Save URL' }).click();
  await expect(page.getByText('Enter a full URL')).toBeVisible();
  await page.getByLabel('Webhook URL').fill('http://127.0.0.1:9/undo');
  await page.getByRole('button', { name: 'Save URL' }).click();
  await expect(dialog(page).getByText('undo_whsec_').first()).toBeVisible();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await page.getByRole('button', { name: 'Send test' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(panel(page, 'Delivery log').getByText('Failed')).toBeVisible();
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText('The webhook is off.')).toBeVisible();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByRole('button', { name: 'Replace' }).click();
  await dialog(page).getByRole('button', { name: 'Create new secret' }).click();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await page.getByRole('button', { name: 'Add by hand' }).click();
  await dialog(page).getByLabel('Resource name').fill('order');
  await dialog(page).getByLabel('It can recreate deleted records').check();
  await dialog(page).getByRole('button', { name: 'Add handler' }).click();
  await expect(row(page, 'order')).toContainText('Fields and deleted records');
  await page.getByRole('switch', { name: 'Allow restores for order' }).click();
  await toast(page, 'Restores for "order" are off');
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Allow restores for order' })).not.toBeChecked();
  await row(page, 'order').getByRole('button', { name: 'Remove' }).click();
  await dialog(page).getByRole('button', { name: 'Remove handler' }).click();
  await expect(page.getByText('No restore handlers')).toBeVisible();

  await page.goto(`${base}/rules`);
  await row(page, 'Mass deletion').getByRole('button', { name: 'Edit' }).click();
  await dialog(page).getByLabel('Measure').selectOption('percentage');
  await dialog(page).getByLabel('More than (%)').fill('120');
  await dialog(page).getByRole('button', { name: 'Save rule' }).click();
  await expect(dialog(page).getByText('Must be below 100%')).toBeVisible();
  await dialog(page).getByLabel('More than (%)').fill('25');
  await dialog(page).getByLabel('Within').fill('2');
  await dialog(page).getByLabel('Unit').selectOption('3600');
  await dialog(page).getByLabel('Count each person separately').check();
  await dialog(page).getByRole('button', { name: 'Save rule' }).click();
  await expect(page.getByText('More than 25% of records deleted within 2 hours by one person')).toBeVisible();
  await page.getByRole('switch', { name: 'Rule Mass deletion' }).click();
  await toast(page, '"Mass deletion" is off');
  await row(page, 'Bulk price changes').getByRole('button', { name: 'Delete' }).click();
  await dialog(page).getByRole('button', { name: 'Delete rule' }).click();
  await expect(row(page, 'Bulk price changes')).toHaveCount(0);

  await page.goto(`${base}/settings`);
  await page.getByRole('button', { name: 'Delete project' }).click();
  await expect(dialog(page).getByRole('button', { name: 'Delete project' })).toBeDisabled();
  await dialog(page).getByLabel(/to confirm/).fill('Renamed shop');
  await dialog(page).getByRole('button', { name: 'Delete project' }).click();
  await expect(page).toHaveURL(/\/app\/projects$/);
  await expect(page.getByText('No projects yet')).toBeVisible();
  expect(problems).toEqual([]);
});

test('a teammate is invited, joins, gets a new role and is removed', async ({ page, browser }) => {
  const owner = await createUser('Olivia Owner', { plan: 'business' });
  const mate = await createUser('Mina Mate');
  const project = await createProject(owner);
  await project.undo.captureUpdate({ resource: 'product', resourceId: '1', resourceLabel: 'Lamp', before: { a: 1 }, after: { a: 2 }, status: 'COMMITTED' });
  const problems = watch(page);
  await signIn(page, owner);
  await page.goto(`/app/projects/${project.id}/team`);
  const invite = async (email, role) => {
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Role', { exact: true }).selectOption(role);
    await page.getByRole('button', { name: 'Send invitation' }).click();
  };
  await invite('wrong@example.com', 'owner');
  await row(page, 'wrong@example.com').getByRole('button', { name: 'Remove' }).click();
  await dialog(page).getByRole('button', { name: 'Remove' }).click();
  await expect(row(page, 'wrong@example.com')).toHaveCount(0);
  await invite(mate.email, 'viewer');
  await expect(row(page, mate.email)).toContainText('Invited');

  const context = await browser.newContext({ baseURL: 'http://localhost:5273' });
  const matePage = await context.newPage();
  const mateProblems = watch(matePage);
  // The link is opened while signed out: sign-in must lead back to it.
  await matePage.goto(await linkFromOutbox(mate.email));
  await matePage.getByLabel('Email address').fill(mate.email);
  await matePage.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await matePage.getByRole('button', { name: 'Sign in' }).click();
  await matePage.getByRole('button', { name: 'Join' }).click();
  await expect(matePage.getByRole('heading', { name: 'Shop' })).toBeVisible();
  await expect(matePage.getByRole('link', { name: 'API keys' })).toHaveCount(0);
  await expect(matePage.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await matePage.goto('/app/activity');
  await matePage.getByRole('link', { name: 'Lamp' }).click();
  await expect(matePage.getByRole('heading', { name: 'Version comparison' })).toBeVisible();
  await expect(matePage.getByRole('link', { name: 'Restore previous values' })).toHaveCount(0);

  await page.reload();
  await page.getByLabel('Role of Mina Mate').selectOption('member');
  await toast(page, 'The role was changed');
  await matePage.reload();
  await expect(matePage.getByRole('link', { name: 'Restore previous values' })).toBeVisible();
  await row(page, mate.email).getByRole('button', { name: 'Remove' }).click();
  await dialog(page).getByRole('button', { name: 'Remove' }).click();
  await expect(row(page, mate.email)).toHaveCount(0);
  await matePage.goto('/app/projects');
  await expect(matePage.getByText('No projects yet')).toBeVisible();
  await context.close();

  await page.goto('/app/team');
  await page.getByLabel('Name').fill('Olivia Ltd');
  await page.getByRole('button', { name: 'Save name' }).click();
  await toast(page, 'The organization was renamed');
  await page.getByLabel('Invite an administrator').fill(newEmail('boss'));
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await row(page, 'Invited').getByRole('button', { name: 'Remove' }).click();
  await dialog(page).getByRole('button', { name: 'Remove' }).click();
  await expect(row(page, 'Invited')).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel('Name')).toHaveValue('Olivia Ltd');
  expect(problems).toEqual([]);
  expect(mateProblems).toEqual([]);
});

test('profile, password, sessions, notifications and account deletion', async ({ page }) => {
  const user = await createUser('Paula Profile');
  const project = await createProject(user);
  await project.undo.createIncident({ title: 'Check me', severity: 'low' });
  const problems = watch(page, { allow: [/400 POST .*password/] });
  await signIn(page, user);
  await page.goto('/app/profile');
  await page.getByLabel('Full name').fill('Paula Changed');
  await page.getByLabel('Time zone').selectOption('Asia/Karachi');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await toast(page, 'Your profile was saved');

  await page.goto('/app/notifications');
  await page.getByRole('checkbox', { name: 'API keys: email' }).click();
  await expect.poll(async () => (await call('/me', { method: 'GET', token: user.token })).preferences.notifications['credential.changed']).toEqual({ inApp: true, email: false });
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'API keys: email' })).not.toBeChecked();
  const notice = page.getByRole('listitem').filter({ hasText: 'Check me' });
  await notice.getByRole('button', { name: 'Mark as read' }).click();
  await expect(notice.getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Mark all as read' }).click();
  await expect(page.getByRole('link', { name: 'Notifications', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show unread only' }).click();
  await expect(page.getByText('You are up to date')).toBeVisible();

  await page.goto('/app/security');
  await expect(page.getByText('This device')).toBeVisible();
  await page.getByRole('button', { name: 'End session' }).first().click();
  await toast(page, 'The session was ended');
  await page.getByLabel('Current password').fill('nope');
  await page.getByLabel('New password', { exact: true }).fill('Brand-new-pass-9');
  await page.getByLabel('Confirm new password').fill('Brand-new-pass-9');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('The current password is not correct')).toBeVisible();
  await page.getByLabel('Current password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Change password' }).click();
  await toast(page, 'Your password was changed');
  await page.getByRole('button', { name: 'Delete account' }).click();
  await dialog(page).getByLabel('Your password').fill('Brand-new-pass-9');
  await dialog(page).getByLabel(/to confirm/).fill(user.email);
  await dialog(page).getByRole('button', { name: 'Delete account' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill('Brand-new-pass-9');
  problems.length = 0;
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('not correct')).toBeVisible();
});

const { Undo } = createRequire(import.meta.url)('@undo/sdk');
const keysFrom = async (page) => Object.fromEntries((await dialog(page).locator('.code code').innerText()).trim().split('\n').map((line) => line.split('=')));

test('API key permissions: presets, a custom choice, older keys, narrowing rotation and refusals', async ({ page }) => {
  const user = await createUser('Kim Keys', { plan: 'pro' });
  const project = await createProject(user);
  const problems = watch(page);
  await signIn(page, user);
  await page.goto(`/app/projects/${project.id}/credentials`);
  await expect(row(page, 'Default key')).toContainText('Record changes, Apply restores, Read history, Request restores, Report incidents');
  await expect(row(page, 'Default key')).not.toContainText('Approve restores');

  // The recommended preset is chosen unless the owner picks another.
  await page.getByRole('button', { name: 'New key', exact: true }).click();
  await dialog(page).getByLabel('Name').fill('Backend');
  await expect(dialog(page).getByLabel('Application connector (recommended)')).toBeChecked();
  await dialog(page).getByRole('button', { name: 'Create key' }).click();
  await expect(dialog(page).getByText('Permissions: Record changes, Apply restores.')).toBeVisible();
  const backend = await keysFrom(page);
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await expect(row(page, 'Backend')).toContainText('Record changes, Apply restores');
  await expect(row(page, 'Backend')).toContainText(`undo_sk_…${backend.UNDO_SECRET_KEY.slice(-4)}`);
  await expect(row(page, 'Backend')).not.toContainText('Read history');

  // Custom: nothing chosen cannot be saved; Approve restores warns while the project does not allow it.
  await page.getByRole('button', { name: 'New key', exact: true }).click();
  await dialog(page).getByLabel('Name').fill('Automation');
  await dialog(page).getByLabel('Custom').check();
  await expect(dialog(page).getByText('Choose at least one permission.')).toBeVisible();
  await expect(dialog(page).getByRole('button', { name: 'Create key' })).toBeDisabled();
  await dialog(page).getByLabel('Approve restores').check();
  await expect(dialog(page).getByText('does not allow API approval yet')).toBeVisible();
  await dialog(page).getByLabel('Read history').check();
  await dialog(page).getByRole('button', { name: 'Create key' }).click();
  await expect(dialog(page).getByText('Permissions: Read history, Approve restores.')).toBeVisible();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  await expect(row(page, 'Automation')).toContainText('Read history, Approve restores');

  // A key from before permissions existed is shown as full access.
  await withDatabase(async (db) => {
    const { _id } = await db.collection('projects').findOne({ publicId: project.id });
    const { modifiedCount } = await db.collection('apicredentials').updateOne({ project: _id, name: 'Default key' }, { $unset: { scopes: '' } });
    expect(modifiedCount).toBe(1);
  });
  await page.reload();
  await expect(row(page, 'Default key')).toContainText('Full access');

  // Rotation offers only the old key's permissions, and narrowing works.
  await row(page, 'Backend').getByRole('button', { name: 'Rotate' }).click();
  await expect(dialog(page).getByLabel('Record changes')).toBeChecked();
  await expect(dialog(page).getByLabel('Read history')).toHaveCount(0);
  await dialog(page).getByLabel('Apply restores').uncheck();
  await dialog(page).getByLabel('The old key').selectOption('0');
  await dialog(page).getByRole('button', { name: 'Create new key' }).click();
  await expect(dialog(page).getByText('Permissions: Record changes.')).toBeVisible();
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  const current = page.getByRole('row').filter({ hasText: 'Backend' }).filter({ hasText: 'Active' });
  await expect(current).toContainText('Record changes');
  await expect(current).not.toContainText('Apply restores');

  // A key that lacks a permission is refused, and its row says so.
  await expect(page.getByRole('row').filter({ hasText: 'Backend' }).filter({ hasText: 'Revoked' })).toHaveCount(1);
  const narrow = new Undo({ projectId: project.id, publicKey: backend.UNDO_PUBLIC_KEY, secretKey: backend.UNDO_SECRET_KEY, baseUrl: API, maxRetries: 0 });
  await expect(narrow.ping()).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
  // exact: role names match parts of words, and "Create new key" may still be closing on the page.
  await page.getByRole('button', { name: 'New key', exact: true }).click();
  await dialog(page).getByLabel('Name').fill('Recorder');
  await dialog(page).getByRole('button', { name: 'Create key' }).click();
  const recorder = await keysFrom(page);
  await page.getByRole('button', { name: 'I have saved the secret' }).click();
  const client = new Undo({ projectId: project.id, publicKey: recorder.UNDO_PUBLIC_KEY, secretKey: recorder.UNDO_SECRET_KEY, baseUrl: API, maxRetries: 0 });
  await expect(client.getHistory({ resource: 'product', resourceId: 'p1' })).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE' });
  await page.reload();
  await expect(row(page, 'Recorder')).toContainText('Refused a request that needs Read history');
  expect(await page.content()).not.toContain(recorder.UNDO_SECRET_KEY);
  expect(problems).toEqual([]);
});

// Regression: on a slower machine (seen on Windows), a filter chosen before the page had rendered
// the result of Clear was merged into the filters from before Clear, so the export kept the old
// date range and held only its header row. Here both happen in one task, so the timing is certain.
test('a filter chosen right after Clear does not bring the cleared filters back into the export', async ({ page }) => {
  const user = await createUser('Clara Clear', { plan: 'pro' });
  const project = await createProject(user);
  await project.undo.captureBatch(Array.from({ length: 33 }, (_, i) => ({ resource: 'product', resourceId: `c${i}`, operation: 'UPDATE', before: { v: i }, after: { v: i + 1 }, status: 'COMMITTED' })));
  const failed = await project.undo.captureUpdate({ resource: 'product', resourceId: 'f', resourceLabel: 'Failed thing', before: { v: 1 }, after: { v: 2 } });
  await failed.fail({ reason: 'disk full' });
  const problems = watch(page);
  await signIn(page, user);
  await page.goto('/app/activity?from=2001-01-01&to=2001-02-01');
  await expect(page.getByText('No changes match these filters')).toBeVisible();

  await page.evaluate((projectId) => {
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Clear').click();
    const select = document.querySelector('select[aria-label="Project"]');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, projectId);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, project.id);
  await expect(page).toHaveURL(new RegExp(`/app/activity\\?projectId=${project.id}$`));
  await expect(page.getByText('34 changes')).toBeVisible();

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const csv = readFileSync(await (await download).path(), 'utf8');
  expect(csv.trim().split('\r\n')).toHaveLength(35);
  expect(csv).toContain('"FAILED"');
  expect(csv).toContain(failed.id);
  expect(problems).toEqual([]);
});

test('activity filters, search, paging, export and record history', async ({ page }) => {
  const user = await createUser('Adam Activity', { plan: 'pro' });
  const project = await createProject(user);
  await project.undo.captureBatch(Array.from({ length: 30 }, (_, i) => ({ resource: i % 2 ? 'product' : 'article', resourceId: `r${i}`, resourceLabel: `Item ${i}`, operation: 'UPDATE', before: { v: i }, after: { v: i + 1 }, status: 'COMMITTED', actor: { id: i < 3 ? 'zoe' : 'ali', name: i < 3 ? 'Zoe' : 'Ali' } })));
  const pending = await project.undo.captureUpdate({ resource: 'product', resourceId: 'p', resourceLabel: 'Pending thing', before: { v: 1 }, after: { v: 2 } });
  const failed = await project.undo.captureUpdate({ resource: 'product', resourceId: 'f', resourceLabel: 'Failed thing', before: { v: 1 }, after: { v: 2 } });
  await failed.fail({ reason: 'disk full' });
  for (const v of [2, 3]) await project.undo.captureUpdate({ resource: 'product', resourceId: 'r1', before: { v }, after: { v: v + 1 }, status: 'COMMITTED' });
  const problems = watch(page);
  await signIn(page, user);

  // The overview never presents an unconfirmed or failed change as a plain success.
  const recent = panel(page, 'Recent activity').getByRole('listitem');
  await expect(recent.filter({ hasText: 'Failed thing' })).toContainText('Write failed');
  await expect(recent.filter({ hasText: 'Pending thing' })).toContainText('Not confirmed');
  await expect(page.getByRole('link', { name: /Changes captured/ })).toContainText('32');

  await page.goto('/app/activity');
  await expect(page.getByText('34 changes')).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByRole('row')).toHaveCount(10);
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(page.getByRole('row')).toHaveCount(26);
  await page.getByLabel('Status').selectOption('FAILED');
  await expect(page.getByText('1 change', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Failed thing' }).click();
  await expect(page.getByText('This change never took effect: disk full')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Restore previous values' })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByLabel('Status')).toHaveValue('FAILED');
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByText('34 changes')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search activity' }).fill('Zoe');
  await page.keyboard.press('Enter');
  await expect(page.getByText('3 changes')).toBeVisible();
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByLabel('From').fill('2001-01-01');
  await page.getByLabel('To', { exact: true }).fill('2001-02-01');
  await expect(page.getByText('No changes match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear' }).click();

  await page.getByLabel('Project', { exact: true }).selectOption(project.id);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const csv = readFileSync(await (await download).path(), 'utf8');
  expect(csv.trim().split('\r\n')).toHaveLength(35);
  expect(csv).toContain('"FAILED"');

  await page.goto(`/app/events/${pending.id}`);
  await page.getByRole('button', { name: 'Mark as committed' }).click();
  await dialog(page).getByRole('button', { name: 'Mark as committed' }).click();
  await expect(page.getByText('1 of 1')).toBeVisible();

  await page.goto(`/app/records/${project.id}/product/r1`);
  await expect(page.getByText('3 versions')).toBeVisible();
  await panel(page, 'Compare versions').getByLabel('From').selectOption('1');
  await expect(panel(page, 'Compare versions').getByRole('cell', { name: '4', exact: true })).toBeVisible();
  expect(problems).toEqual([]);
});

test('a restore is requested, cancelled, requested again and approved by a second person', async ({ page, browser }) => {
  const owner = await createUser('Omar One', { plan: 'business' });
  const second = await createUser('Tara Two');
  const project = await createProject(owner);
  await call(`/projects/${project.id}`, { method: 'PATCH', token: owner.token, body: { approval: 'two_person' } });
  await call(`/projects/${project.id}/members`, { token: owner.token, body: { email: second.email, role: 'owner' } });
  await call('/invitations/accept', { token: second.token, body: { token: (await linkFromOutbox(second.email)).split('token=')[1] } });
  const stored = { price: 2, note: 'b' };
  project.undo.registerHandler('product', { applyFields: async ({ changes }) => { for (const c of changes) stored[c.field] = c.value; return { status: 'applied', after: Object.fromEntries(changes.map((c) => [c.field, { exists: true, value: stored[c.field] }])) }; } });
  await project.undo.syncHandlers();
  const { id } = await project.undo.captureUpdate({ resource: 'product', resourceId: '1', resourceLabel: 'Desk', before: { price: 1, note: 'a' }, after: stored, status: 'COMMITTED' });

  const problems = watch(page);
  await signIn(page, owner);
  await page.goto(`/app/recovery/new?eventId=${id}`);
  await expect(page.getByText('restore worker has not checked in')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select all fields' }).uncheck();
  await expect(page.getByRole('button', { name: 'Select a field' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'note' }).check();
  await page.getByRole('button', { name: 'Continue with 1 field' }).click();
  await expect(dialog(page).getByText('an owner who did not make the request')).toBeVisible();
  await dialog(page).getByRole('button', { name: 'Request restore' }).click();
  await expect(page.getByRole('button', { name: 'Approve and restore' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel restore' }).click();
  await dialog(page).getByRole('button', { name: 'Cancel restore' }).click();
  await expect(page.getByText('This restore was cancelled. Nothing was written.')).toBeVisible();
  await page.getByRole('link', { name: 'Open a new preview' }).click();
  await page.getByRole('checkbox', { name: 'note' }).uncheck();
  await page.getByRole('button', { name: 'Continue with 1 field' }).click();
  await dialog(page).getByRole('button', { name: 'Request restore' }).click();
  await expect(page.getByText('Waiting for approval', { exact: true }).first()).toBeVisible();

  const context = await browser.newContext({ baseURL: 'http://localhost:5273' });
  const other = await context.newPage();
  await signIn(other, second);
  await other.getByRole('link', { name: /Restores to approve/ }).click();
  await expect(other.getByRole('heading', { name: 'Recovery', level: 1 })).toBeVisible();
  await other.getByRole('link', { name: 'Desk' }).click();
  await other.getByRole('button', { name: 'Approve and restore' }).click();
  await dialog(other).getByRole('button', { name: 'Approve and restore' }).click();
  await expect(other.getByText('Waiting for your application to pick it up')).toBeVisible();
  expect(stored).toEqual({ price: 2, note: 'b' });
  await project.undo.runPendingRestores();
  expect(stored).toEqual({ price: 1, note: 'b' });
  // The first person's page follows along without a reload.
  await expect(page.getByText('UNDO verified the result')).toBeVisible();
  await context.close();
  expect(problems).toEqual([]);
});

test('an incident is worked through with notes', async ({ page }) => {
  const user = await createUser('Ines Incident');
  const project = await createProject(user);
  await project.undo.createIncident({ title: 'Checkout errors', description: 'From monitoring', severity: 'critical' });
  const problems = watch(page);
  await signIn(page, user);
  await page.getByRole('link', { name: /Active incidents/ }).click();
  await page.getByRole('link', { name: 'Checkout errors' }).click();
  await expect(page.getByText('No captured changes are linked to this incident.', { exact: true })).toBeVisible();
  for (const [item, status] of [['Acknowledge', 'Acknowledged'], ['Mark as investigating', 'Investigating'], ['Resolve', 'Resolved'], ['Dismiss as expected', 'Dismissed']]) {
    await page.getByRole('button', { name: 'Change status' }).click();
    await page.getByRole('button', { name: item, exact: true }).click();
    await dialog(page).getByLabel('Note (optional)').fill(`Note for ${status}`);
    await dialog(page).getByRole('button', { name: item, exact: true }).click();
    await expect(page.getByText(`Note for ${status}`)).toBeVisible();
    await expect(page.locator('.page-head').getByText(status)).toBeVisible();
  }
  await page.goto('/app/incidents');
  await expect(page.getByText('No incidents here')).toBeVisible();
  await page.getByLabel('Status').selectOption('dismissed');
  await expect(page.getByRole('link', { name: 'Checkout errors' })).toBeVisible();
  expect(problems).toEqual([]);
});

test('platform administration changes real data', async ({ page }) => {
  const admin = await createUser('Root Admin', { admin: true });
  const customer = await createUser('Carl Customer');
  const project = await createProject(customer, { name: `Carls project ${Date.now()}` });
  await call('/contact', { body: { name: 'Vera', email: 'vera@example.com', topic: 'sales', message: `Question ${project.id}` } });
  await withDatabase((db) => db.collection('jobs').insertOne({ type: 'usage.check', payload: { organization: '0'.repeat(24) }, status: 'dead', attempts: 5, maxAttempts: 5, lastError: 'Broken on purpose', runAt: new Date(), createdAt: new Date(), updatedAt: new Date() }));
  const problems = watch(page);
  await signIn(page, admin);
  await page.goto('/admin/users');
  const find = async (text) => { await page.getByRole('searchbox').last().fill(text); await page.getByRole('button', { name: 'Search' }).click(); };
  await find(customer.email);
  await row(page, customer.email).getByRole('button', { name: 'Suspend' }).click();
  await dialog(page).getByRole('button', { name: 'Suspend user' }).click();
  await expect(row(page, customer.email)).toContainText('Suspended');
  await expect(call('/me', { method: 'GET', token: customer.token })).rejects.toThrow();
  await row(page, customer.email).getByRole('button', { name: 'Reactivate' }).click();
  await dialog(page).getByRole('button', { name: 'Reactivate user' }).click();
  await expect(row(page, customer.email)).toContainText('Active');
  await row(page, customer.email).getByRole('button', { name: 'Make admin' }).click();
  await dialog(page).getByRole('button', { name: 'Make administrator' }).click();
  await expect(row(page, customer.email)).toContainText('Platform administrator');

  await page.goto('/admin/projects');
  await find(project.name);
  await row(page, project.name).getByRole('button', { name: 'Suspend' }).click();
  await dialog(page).getByRole('button', { name: 'Suspend project' }).click();
  await expect(row(page, project.name)).toContainText('Suspended');
  await expect(project.undo.ping()).rejects.toMatchObject({ code: 'PROJECT_SUSPENDED' });
  await row(page, project.name).getByRole('button', { name: 'Reactivate' }).click();
  await dialog(page).getByRole('button', { name: 'Reactivate project' }).click();
  await expect(row(page, project.name)).toContainText('Active');
  await project.undo.ping();

  await page.goto('/admin/jobs');
  await row(page, 'Recorded by an older version of UNDO').getByRole('button', { name: 'Run again' }).click();
  await toast(page, 'The job will run again');
  await expect(row(page, 'Recorded by an older version of UNDO')).toHaveCount(0);

  await page.goto('/admin/plans');
  await page.getByRole('button', { name: 'Edit Pro' }).click();
  await dialog(page).getByLabel('Price per month').fill('abc');
  await dialog(page).getByRole('button', { name: 'Save plan' }).click();
  await expect(dialog(page).getByText('Enter a price')).toBeVisible();
  await dialog(page).getByLabel('Price per month').fill('35');
  await dialog(page).getByRole('button', { name: 'Save plan' }).click();
  await toast(page, 'The plan was saved');
  await page.goto('/pricing');
  await expect(page.getByText('$35')).toBeVisible();

  await page.goto('/admin/messages');
  await page.getByRole('listitem').filter({ hasText: project.id }).getByRole('button', { name: 'Mark as handled' }).click();
  await toast(page, 'Marked as handled');

  await page.goto('/admin/settings');
  await page.getByLabel('Announcement').fill('Maintenance on Sunday');
  await page.getByLabel('Allow new registrations').uncheck();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await toast(page, 'The settings were saved');
  await page.goto('/');
  await expect(page.getByText('Maintenance on Sunday')).toBeVisible();
  await expect(createUser('Too Late')).rejects.toThrow(/registrations are closed/);
  await call('/admin/settings', { method: 'PUT', token: admin.token, body: { registrationOpen: true, announcement: '', supportEmail: '' } });

  await page.goto('/admin/audit?category=admin');
  await expect(row(page, 'PATCH /admin/projects/:id').first()).toBeVisible();
  expect(problems).toEqual([]);
});

test('loading, error, empty and expired-session states', async ({ page }) => {
  const user = await createUser('Stan States');
  await signIn(page, user);
  await page.route('**/api/v1/projects', async (r) => { await new Promise((done) => { setTimeout(done, 1500); }); await r.continue(); });
  await page.goto('/app/projects');
  await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible();
  await expect(page.getByText('No projects yet')).toBeVisible();
  await page.unroute('**/api/v1/projects');

  for (const [path, pattern] of [['/app/activity', /v1\/events\?/], ['/app/incidents', /v1\/incidents\?/], ['/app/recovery', /v1\/recovery\/requests/], ['/app/analytics', /v1\/usage\/analytics\?/]]) {
    await page.route(pattern, (r) => r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ success: false, error: { code: 'TEST', message: 'This failed on purpose' } }) }));
    await page.goto(path);
    await expect(page.getByText('This failed on purpose')).toBeVisible();
    await page.unroute(pattern);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('This failed on purpose')).toHaveCount(0);
  }
  for (const path of ['/app/events/evt_none', '/app/recovery/rec_none', '/app/incidents/inc_none', '/app/projects/project_none', '/app/records/project_none/a/b', '/app/recovery/new?eventId=evt_none', '/app/recovery/new']) {
    await page.goto(path);
    await expect(page.getByRole('alert'), path).toBeVisible();
  }
  await page.goto('/app/nowhere');
  await expect(page.getByText('This page does not exist')).toBeVisible();

  await page.goto('/app/profile');
  await page.getByLabel('Full name').fill('Someone');
  await withDatabase((db) => db.collection('sessions').updateMany({}, { $set: { revokedAt: new Date() } }));
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(page).toHaveURL(/\/login/);
});

test('works with the keyboard alone', async ({ page }) => {
  const user = await createUser('Kay Keyboard');
  await page.goto('/login');
  await page.getByLabel('Email address').focus();
  await page.keyboard.type(user.email);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await page.keyboard.press('Enter');
  await page.waitForURL('**/app');
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByText('Skip to content')).toBeFocused();
  await page.getByRole('button', { name: 'Your account' }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('link', { name: 'Profile', exact: true }).last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Your account' })).toBeFocused();
});
