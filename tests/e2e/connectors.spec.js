// Protocol v2 installations in the browser (M1 Batch B): health from heartbeats, and the connector
// policy, with a fresh authenticator code before multi-instance keys are allowed.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { PASSWORD, call, createProject, createUser, toast, watch, withDatabase } from './helpers.js';

const shared = createRequire(import.meta.url)('@undo/shared');
const V2 = 'http://localhost:4200';
const manifest = JSON.parse(readFileSync(new URL('../../docs/protocol/v2/examples/negotiation-granted.json', import.meta.url), 'utf8')).request.manifest;

/** A protocol v2 request, signed as a connector signs it. */
async function signed(key, { path, instance, body }) {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const signature = shared.signRequestV2({ secret: key.secretKey, method: 'POST', path, timestamp, nonce, protocol: '2.0', instance, body: raw });
  const res = await fetch(`${V2}${path}`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-undo-key': key.publicKey, 'x-undo-timestamp': timestamp, 'x-undo-nonce': nonce, 'x-undo-signature': signature, 'x-undo-protocol': '2.0', 'x-undo-instance': instance },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${json.error.code}`);
  return json.data;
}

async function freshCode(user) {
  await withDatabase(async (db) => {
    const person = await db.collection('users').findOne({ email: user.email });
    await db.collection('twofactors').updateOne({ user: person._id }, { $set: { lastUsedStep: -1 } });
  });
  return codeAt(user.secret, stepAt());
}

test('an installation shows its health, and an owner changes the connector policy', async ({ page }) => {
  const problems = watch(page, { allow: [/403 PATCH .*\/connector-policy$/] });
  const owner = await createUser('Nadia Owner');
  const { secret } = await call('/me/two-factor/setup', { token: owner.token, body: { password: PASSWORD } });
  await call('/me/two-factor/confirm', { token: owner.token, body: { code: codeAt(secret, stepAt()) } });
  owner.secret = secret;
  const project = await createProject(owner);
  const key = await call(`/projects/${project.id}/credentials`, { token: owner.token, body: { name: 'Connector', mode: 'single_instance' } });
  const instanceKey = crypto.randomBytes(18).toString('base64url');
  const reg = await signed(key, { path: '/api/v2/connectors/register', instance: `register:${instanceKey}`, body: { protocol: { supported: ['2.0'] }, instanceKey, manifest } });
  await signed(key, { path: `/api/v2/connectors/${reg.instanceId}/heartbeat`, instance: reg.instanceId, body: { manifestDigest: reg.manifestDigest, status: 'degraded', errors: { TIMEOUT: 3 }, queue: { pendingEvents: 7 } } });

  await page.goto('/login');
  await page.getByLabel('Email address').fill(owner.email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Authentication code').fill(await freshCode(owner));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/\/app(\/|$)/);
  await page.goto(`/app/projects/${project.id}/credentials`);

  const table = page.getByRole('table', { name: 'Connector installations' });
  await expect(table.getByText(reg.instanceId)).toBeVisible();
  await expect(table.getByText('Degraded', { exact: true })).toBeVisible();
  await expect(table.getByText(/7 changes waiting to be sent\. Errors: TIMEOUT ×3\./)).toBeVisible();
  await expect(page.getByText('1 installation needs attention', { exact: false })).toBeVisible();

  // A heartbeat that no longer counts (its key lost the installation) is not shown with its counts.
  await withDatabase((db) => db.collection('connectorinstances').updateOne({ publicId: reg.instanceId }, { $set: { 'heartbeat.credential': new (db.base.Types.ObjectId)() } }));
  await page.reload();
  await expect(table.getByText('No heartbeat yet', { exact: true })).toBeVisible();
  await expect(table.getByText(/TIMEOUT/)).toHaveCount(0);
  await expect(table.getByText(/changes waiting to be sent/)).toHaveCount(0);
  await expect(table.getByText(/\d+ heartbeats?,/)).toHaveCount(0);
  await expect(table.getByText('1 registration')).toBeVisible();

  // The policy: a plain change saves at once.
  await page.getByLabel('Heartbeat every (seconds)').fill('30');
  await page.getByRole('button', { name: 'Save policy' }).click();
  await toast(page, 'The connector policy was saved');
  expect(await withDatabase(async (db) => (await db.collection('projects').findOne({ publicId: project.id })).connectorPolicy.heartbeatSeconds)).toBe(30);

  // Allowing multi-instance keys asks for a fresh code first.
  await page.getByLabel('Allow multi-instance keys for hosted runtimes').check();
  await page.getByRole('button', { name: 'Save policy' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm with your authenticator app' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Authentication code').fill(await freshCode(owner));
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => withDatabase(async (db) => {
    const stored = await db.collection('projects').findOne({ publicId: project.id });
    return [stored.connectorPolicy.credentials?.allowMultiInstance, stored.policyRevision];
  })).toEqual([true, 3]);
  // The new key kind is now offered.
  await page.getByRole('button', { name: 'New key' }).click();
  await expect(page.getByText('For a hosted runtime (protocol v2)')).toBeVisible();
  expect(problems).toEqual([]);
});
