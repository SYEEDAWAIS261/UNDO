// Two-factor authentication in the browser: turning it on with the QR code's key, then signing in.
import { expect, test } from '@playwright/test';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { PASSWORD, createUser, toast, watch, withDatabase } from './helpers.js';

test('two-factor authentication is turned on and then asked for at sign-in', async ({ page }) => {
  const user = await createUser('Tomas Totp');
  // A wrong password, a wrong code and a wrong setup code are expected answers here.
  const problems = watch(page, { allow: [/400 POST .*two-factor\/(setup|confirm)/, /401 POST .*auth\/login/] });
  await page.goto('/login');
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/app');

  await page.goto('/app/security');
  await expect(page.getByText('Off. Anyone with your password can sign in.')).toBeVisible();
  await page.getByRole('button', { name: 'Turn on two-factor authentication' }).click();
  await page.getByLabel('Your password').fill('Wrong-password-1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('The current password is not correct')).toBeVisible();
  await page.getByLabel('Your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('img', { name: 'QR code to add UNDO to your authenticator app' })).toBeVisible();
  const key = (await page.getByTestId('two-factor-key').textContent()).replace(/\s/g, '');
  expect(key).toMatch(/^[A-Z2-7]{32}$/);
  const step = stepAt();
  await page.getByLabel('Authentication code').fill(codeAt(key, step + 5)); // outside the accepted window
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText(/The code is not correct/)).toBeVisible();
  await page.getByLabel('Authentication code').fill(codeAt(key, step));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await toast(page, 'Two-factor authentication is on');
  // Since C2 the recovery codes are shown once, and must be confirmed as saved.
  const dialog = page.getByRole('dialog', { name: 'Save your recovery codes' });
  await expect(dialog.getByTestId('recovery-codes').locator('li')).toHaveCount(10);
  await dialog.getByLabel('I have saved these codes').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(/^On since/)).toBeVisible();
  await expect(page.getByTestId('two-factor-key')).toHaveCount(0); // the key is not shown again
  const stored = await withDatabase((db) => db.collection('twofactors').findOne({}, { sort: { _id: -1 } }));
  expect(stored.secretEncrypted).toMatch(/^v2\./);
  expect(JSON.stringify(stored)).not.toContain(key);

  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL('**/login');
  await page.getByLabel('Email address').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await page.getByLabel('Authentication code').fill(codeAt(key, step)); // already used to turn it on
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(/The code is not correct\. .*4 tries left\./)).toBeVisible();
  await expect(page.getByLabel('Authentication code')).toHaveValue(''); // the wrong code is cleared
  // The next step's code is inside the accepted window and has not been used.
  await page.getByLabel('Authentication code').fill(codeAt(key, step + 1));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/app(\/|$)/); // back to the page the person came from
  await page.goto('/app/security');
  await expect(page.getByText(/^On since/)).toBeVisible();
  expect(problems).toEqual([]);
});
