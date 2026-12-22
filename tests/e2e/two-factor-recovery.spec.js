// Two-factor authentication in the browser, step C2: recovery codes, signing in with one, new codes,
// turning two-factor off, the code for password changes and account deletion, and the admin reset.
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { PASSWORD, call, createUser, toast, watch, withDatabase } from './helpers.js';

/** Turns two-factor on through the API, as the person's own app would have. */
async function withTwoFactor(user) {
  const { secret } = await call('/me/two-factor/setup', { token: user.token, body: { password: PASSWORD } });
  const step = stepAt();
  const { recoveryCodes } = await call('/me/two-factor/confirm', { token: user.token, body: { code: codeAt(secret, step) } });
  return { ...user, secret, recoveryCodes, step };
}

async function signInWith(page, user, factor) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  if (factor.recoveryCode) {
    await page.getByRole('button', { name: 'Use a recovery code instead' }).click();
    await page.getByLabel('Recovery code').fill(factor.recoveryCode);
  } else {
    await page.getByLabel('Authentication code').fill(factor.code);
  }
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/(app|admin)(\/|$)/);
}

/** Recovery codes must never reach browser storage. */
async function expectNotStored(page, codes) {
  const stored = await page.evaluate(() => [localStorage, sessionStorage]
    .flatMap((store) => Array.from({ length: store.length }, (_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`))
    .join('\n'));
  for (const c of codes) expect(stored).not.toContain(c);
}

const codesLeft = (page) => page.getByTestId('recovery-codes-left');

/** Turns two-factor on in the browser, as a person would. Returns the key and the step used. */
async function turnOnInBrowser(page) {
  await page.goto('/app/security');
  await page.getByRole('button', { name: 'Turn on two-factor authentication' }).click();
  await page.getByLabel('Your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.getByTestId('two-factor-key').textContent()).replace(/\s/g, '');
  const step = stepAt();
  await page.getByLabel('Authentication code').fill(codeAt(secret, step));
  await page.getByRole('button', { name: 'Turn on' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save your recovery codes' });
  await expect(dialog.getByTestId('recovery-codes').locator('li')).toHaveCount(10);
  const recoveryCodes = (await dialog.getByTestId('recovery-codes').locator('li').allTextContents()).map((c) => c.trim());
  await dialog.getByLabel('I have saved these codes').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  return { secret, step, recoveryCodes };
}

test('recovery codes: shown once, used to sign in, to change the password, renewed, and to turn two-factor off', async ({ page }) => {
  const problems = watch(page, { allow: [/400 POST .*\/me\/(password|two-factor\/(recovery-codes|disable))/] });
  const user = await createUser('Rhea Recovery');
  await page.goto('/login');
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');

  // Turning it on shows the codes once, and the dialog only closes once they are saved.
  await page.goto('/app/security');
  await page.getByRole('button', { name: 'Turn on two-factor authentication' }).click();
  await page.getByLabel('Your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const key = (await page.getByTestId('two-factor-key').textContent()).replace(/\s/g, '');
  const step = stepAt();
  await page.getByLabel('Authentication code').fill(codeAt(key, step));
  await page.getByRole('button', { name: 'Turn on' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save your recovery codes' });
  await expect(dialog.getByTestId('recovery-codes').locator('li')).toHaveCount(10);
  const codes = (await dialog.getByTestId('recovery-codes').locator('li').allTextContents()).map((c) => c.trim());
  expect(codes).toHaveLength(10);
  for (const c of codes) expect(c).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  await expectNotStored(page, codes); // not while they are shown either
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download as a file' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('undo-recovery-codes.txt');
  const text = await readFile(await file.path(), 'utf8');
  for (const c of codes) expect(text).toContain(c);
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible(); // cannot be closed by accident
  await dialog.getByLabel('I have saved these codes').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(codesLeft(page)).toHaveText('10');
  // The codes are gone from the page, and were never put into browser storage.
  await expect(page.getByText(codes[0])).toHaveCount(0);
  await expectNotStored(page, codes);

  // Signing in with a recovery code.
  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/login');
  await signInWith(page, user, { recoveryCode: codes[0].toLowerCase() });
  await toast(page, /You signed in with a recovery code\. 9 left/);
  await page.goto('/app/security');
  await expect(codesLeft(page)).toHaveText('9');

  // A password change asks for a second factor; a recovery code works too.
  await page.getByLabel('Current password').fill(PASSWORD);
  await page.getByLabel('New password', { exact: true }).fill('Changed-horse-77');
  await page.getByLabel('Confirm new password').fill('Changed-horse-77');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('Enter the 6-digit code from your app')).toBeVisible();
  await page.locator('form').filter({ hasText: 'Current password' }).getByRole('button', { name: 'Use a recovery code instead' }).click();
  await page.getByLabel('Recovery code').fill(codes[1]);
  await page.getByRole('button', { name: 'Change password' }).click();
  await toast(page, 'Your password was changed');
  await expect(codesLeft(page)).toHaveText('8');

  // New codes need the authenticator app: no recovery-code option there.
  await page.getByRole('button', { name: 'Create new recovery codes' }).click();
  const renew = page.locator('form').filter({ hasText: 'New codes replace all your current ones' });
  await expect(renew.getByRole('button', { name: 'Use a recovery code instead' })).toHaveCount(0);
  await renew.getByLabel('Your password').fill('Changed-horse-77');
  await renew.getByLabel('Authentication code').fill(codeAt(key, step + 5)); // outside the window
  await renew.getByRole('button', { name: 'Create new codes' }).click();
  await expect(renew.getByText(/The code is not correct/)).toBeVisible();
  await renew.getByLabel('Authentication code').fill(codeAt(key, step + 1));
  await renew.getByRole('button', { name: 'Create new codes' }).click();
  await expect(dialog.getByTestId('recovery-codes').locator('li')).toHaveCount(10);
  const fresh = (await dialog.getByTestId('recovery-codes').locator('li').allTextContents()).map((c) => c.trim());
  expect(fresh).toHaveLength(10);
  expect(fresh.some((c) => codes.includes(c))).toBe(false);
  await dialog.getByLabel('I have saved these codes').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(codesLeft(page)).toHaveText('10');

  // Turning it off with a recovery code.
  await page.getByRole('button', { name: 'Turn off' }).click();
  const off = page.locator('form').filter({ hasText: 'Without two-factor authentication' });
  await off.getByLabel('Your password').fill('Changed-horse-77');
  await off.getByRole('button', { name: 'Use a recovery code instead' }).click();
  await off.getByLabel('Recovery code').fill(codes[2]); // an old code no longer works
  await off.getByRole('button', { name: 'Turn off two-factor authentication' }).click();
  await expect(off.getByText(/The code is not correct/)).toBeVisible();
  await off.getByLabel('Recovery code').fill(fresh[0]);
  await off.getByRole('button', { name: 'Turn off two-factor authentication' }).click();
  await toast(page, 'Two-factor authentication is off');
  await expect(page.getByText('Off. Anyone with your password can sign in.')).toBeVisible();
  await expect(page.getByLabel('Authentication code')).toHaveCount(0); // the password form no longer asks for one
  expect(problems).toEqual([]);
});

test('deleting an account with two-factor on needs a code', async ({ page }) => {
  const problems = watch(page);
  const user = await withTwoFactor(await createUser('Dora Delete'));
  await signInWith(page, user, { code: codeAt(user.secret, user.step + 1) });
  await page.goto('/app/security');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete account' });
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByLabel(/Type .* to confirm/).fill(user.email);
  await expect(dialog.getByRole('button', { name: 'Delete account' })).toBeDisabled(); // no code yet
  await dialog.getByRole('button', { name: 'Use a recovery code instead' }).click();
  await dialog.getByLabel('Recovery code').fill(user.recoveryCodes[0]);
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await page.waitForURL('**/login');
  const stored = await withDatabase((db) => db.collection('users').findOne({ email: user.email }));
  expect(stored).toBeNull(); // the address was released
  expect(problems).toEqual([]);
});

test('admin: warning until two-factor is on, status column, and resetting another person', async ({ page }) => {
  const problems = watch(page, { allow: [/400 POST .*two-factor\/reset/, /40[39] POST .*two-factor\/reset/, /429 POST .*two-factor\/reset/, /503 POST .*two-factor\/reset/] });
  const admin = await createUser('Ada Admin', { admin: true });
  const first = await withTwoFactor(await createUser('Theo Target'));
  const second = await withTwoFactor(await createUser('Tess Target'));
  const plain = await createUser('Paul Plain');
  await page.goto('/login');
  await page.getByLabel('Email address').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');

  // The warning, with its way to fix it.
  await page.goto('/admin');
  const warning = page.getByText('Your administrator account does not use two-factor authentication.');
  await expect(warning).toBeVisible();
  await expect(page.getByRole('link', { name: 'Turn on two-factor authentication' })).toHaveAttribute('href', '/app/security');

  // Status column; no actions on one's own row; a reset only where two-factor is on.
  await page.goto('/admin/users');
  const row = (user) => page.getByRole('row').filter({ hasText: user.email });
  await expect(row(first).getByText('On', { exact: true })).toBeVisible();
  await expect(row(plain).getByText('Off', { exact: true })).toBeVisible();
  await expect(row(plain).getByRole('button', { name: 'Reset two-factor' })).toHaveCount(0);
  await expect(row(admin).getByRole('button')).toHaveCount(0);

  // An administrator without two-factor confirms with the password only.
  await row(first).getByRole('button', { name: 'Reset two-factor' }).click();
  let dialog = page.getByRole('dialog', { name: 'Reset two-factor authentication' });
  await expect(dialog.getByText(first.name)).toBeVisible();
  await expect(dialog.getByText(first.email)).toBeVisible();
  await expect(dialog.getByText(/removes their authenticator app and all their recovery codes, and signs them out everywhere/)).toBeVisible();
  await expect(dialog.getByLabel('Your authentication code')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText('Enter your password')).toBeVisible();
  await dialog.getByLabel('Your password').fill('Wrong-password-1');
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText('The current password is not correct')).toBeVisible();
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await toast(page, `Two-factor authentication was reset for ${first.name}. 1 session ended`);
  await expect(dialog).toHaveCount(0);
  await expect(row(first).getByText('Off', { exact: true })).toBeVisible();
  await expect(row(first).getByRole('button', { name: 'Reset two-factor' })).toHaveCount(0);

  // With two-factor on, the warning goes and the reset also asks for the administrator's own code.
  const own = await turnOnInBrowser(page);
  await page.goto('/admin/users');
  await expect(row(second)).toBeVisible();
  await expect(page.getByText('Your administrator account does not use two-factor authentication.')).toHaveCount(0);
  await row(second).getByRole('button', { name: 'Reset two-factor' }).click();
  dialog = page.getByRole('dialog', { name: 'Reset two-factor authentication' });
  await expect(dialog.getByText('Recovery codes cannot be used here.')).toBeVisible();
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText('Enter the 6-digit code from your authenticator app')).toBeVisible();
  await dialog.getByLabel('Your authentication code').fill(codeAt(own.secret, own.step + 5));
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText(/The code is not correct/)).toBeVisible();
  await expect(dialog.getByLabel('Your authentication code')).toHaveValue('');

  // Errors the server can give, shown in words. Each request is answered here, not by the server.
  const answers = [
    [429, 'RATE_LIMITED', 'Too many attempts. Wait a few minutes and try again', 'Too many attempts. Wait a few minutes and try again'],
    [503, 'RATE_LIMIT_UNAVAILABLE', 'Sign-in and account actions are temporarily unavailable. Try again shortly', 'Sign-in and account actions are temporarily unavailable. Try again shortly'],
    [403, 'FORBIDDEN', 'You do not have permission to do this', 'You no longer have administrator access. Reload the page.'],
  ];
  for (const [status, code, message, shown] of answers) {
    await page.route('**/api/v1/admin/users/*/two-factor/reset', (route) => route.fulfill({ status, json: { success: false, error: { code, message, requestId: 'test' } } }));
    await dialog.getByLabel('Your authentication code').fill(codeAt(own.secret, own.step + 1));
    await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
    await expect(dialog.getByText(shown)).toBeVisible();
    await page.unroute('**/api/v1/admin/users/*/two-factor/reset');
  }

  // One click is one request, even when the answer is slow.
  let requests = 0;
  await page.route('**/api/v1/admin/users/*/two-factor/reset', async (route) => {
    requests += 1;
    await new Promise((r) => { setTimeout(r, 800); });
    await route.continue();
  });
  await dialog.getByLabel('Your authentication code').fill(codeAt(own.secret, own.step + 1));
  const submit = dialog.getByRole('button', { name: /Reset two-factor authentication|Resetting/ });
  await submit.click();
  await expect(dialog.getByRole('button', { name: 'Resetting…' })).toBeDisabled();
  await submit.click({ force: true }).catch(() => {});
  await toast(page, `Two-factor authentication was reset for ${second.name}. 1 session ended`);
  expect(requests).toBe(1);
  await page.unroute('**/api/v1/admin/users/*/two-factor/reset');
  await expect(row(second).getByText('Off', { exact: true })).toBeVisible();

  // Turned off elsewhere in the meantime: said plainly, and the list catches up.
  const third = await withTwoFactor(await createUser('Tom Target'));
  await page.reload();
  await row(third).getByRole('button', { name: 'Reset two-factor' }).click();
  await withDatabase(async (db) => {
    const person = await db.collection('users').findOne({ email: third.email });
    await db.collection('twofactors').deleteOne({ user: person._id });
    await db.collection('users').updateOne({ _id: person._id }, { $unset: { twoFactorEnabledAt: '' } });
  });
  dialog = page.getByRole('dialog', { name: 'Reset two-factor authentication' });
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByLabel('Your authentication code').fill(codeAt(own.secret, stepAt() + 1));
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await toast(page, 'Two-factor authentication is already off for this user.');
  await expect(row(third).getByText('Off', { exact: true })).toBeVisible();
  expect(problems).toEqual([]);
});

test('admin reset: a session that ended meanwhile goes back to sign-in, with nothing reset', async ({ page }) => {
  const problems = watch(page, { allow: [/401 POST .*two-factor\/reset/, /401 .*\/auth\//] });
  const admin = await createUser('Ada Ended', { admin: true });
  const target = await withTwoFactor(await createUser('Tina Kept'));
  await page.goto('/login');
  await page.getByLabel('Email address').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');
  await page.goto('/admin/users');
  await page.getByRole('row').filter({ hasText: target.email }).getByRole('button', { name: 'Reset two-factor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset two-factor authentication' });
  await page.route('**/api/v1/admin/users/*/two-factor/reset', (route) => route.fulfill({ status: 401, json: { success: false, error: { code: 'SESSION_ENDED', message: 'Your session has ended', requestId: 'test' } } }));
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await page.waitForURL('**/login');
  const stored = await withDatabase((db) => db.collection('users').findOne({ email: target.email }));
  expect(stored.twoFactorEnabledAt).toBeTruthy();
  expect(problems).toEqual([]);
});

test('admin reset: two-factor turned on in another tab after the page loaded asks for a reload, and resets nothing', async ({ page, context }) => {
  const problems = watch(page, { allow: [/400 POST .*two-factor\/reset/] });
  const admin = await createUser('Ada Stale', { admin: true });
  const target = await withTwoFactor(await createUser('Tara Kept'));
  await page.goto('/login');
  await page.getByLabel('Email address').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');
  await page.goto('/admin/users');
  const row = page.getByRole('row').filter({ hasText: target.email });
  await expect(row.getByRole('button', { name: 'Reset two-factor' })).toBeVisible();

  // Meanwhile, in another tab of the same browser (same session), the administrator turns two-factor on.
  const other = await context.newPage();
  const otherProblems = watch(other);
  const own = await turnOnInBrowser(other);
  await expect(other.getByText(/^On since/)).toBeVisible();
  await other.close();
  expect(otherProblems).toEqual([]);
  await page.bringToFront();

  // This page still has the old profile, so the dialog shows no code field. The server still asks for one.
  await row.getByRole('button', { name: 'Reset two-factor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reset two-factor authentication' });
  await expect(dialog.getByLabel('Your authentication code')).toHaveCount(0);
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText('Your account now uses two-factor authentication, so this also needs your authentication code. Reload the page and try again.')).toBeVisible();
  await expect(dialog).toBeVisible();
  const stored = await withDatabase((db) => db.collection('users').findOne({ email: target.email }));
  expect(stored.twoFactorEnabledAt).toBeTruthy();

  // After a reload the code field is there, and a recovery code is still not accepted for this action.
  await page.reload();
  await row.getByRole('button', { name: 'Reset two-factor' }).click();
  await expect(dialog.getByLabel('Your authentication code')).toBeVisible();
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByLabel('Your authentication code').fill(own.recoveryCodes[0]);
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await expect(dialog.getByText('Enter the 6-digit code from your authenticator app')).toBeVisible();
  await dialog.getByLabel('Your authentication code').fill(codeAt(own.secret, own.step + 1));
  await dialog.getByRole('button', { name: 'Reset two-factor authentication' }).click();
  await toast(page, `Two-factor authentication was reset for ${target.name}. 1 session ended`);
  await expect(row.getByText('Off', { exact: true })).toBeVisible();
  expect(problems).toEqual([]);
});
