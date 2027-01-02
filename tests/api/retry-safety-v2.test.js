// M1 Batch B: changes whose commit is saved but not confirmed (503 WRITE_NOT_CONFIRMED), retried the
// way a client would. MongoDB's failCommand failpoint applies the commit, then answers with a
// write-concern error twice, so the API gives up with the outcome unknown. Each test checks that the
// change happened once, that its audit entry exists exactly once, and that a lost secret can be
// recovered. Needs test commands: skipped locally without them, failing in CI.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { lockFailpoint, unlockFailpoint } from './failpoint-lock.js';
import { createAccount, createProject, startApi, waitFor } from './harness.js';
import { ApiCredential, AuditLog, Job, Plan, User } from '../../apps/api/src/models/index.js';
import { createKey, manifestA, newInstanceKey, register, self, steppedUp, v1, v2Key } from './protocol-v2.js';

const APP = `undo-retry-v2-${crypto.randomBytes(4).toString('hex')}`;
const WTIMEOUT = { code: 64, codeName: 'WriteConcernFailed', errmsg: 'waiting for replication timed out', errInfo: { wtimeout: true } };

let api; let owner; let failpoints = false;
const mongoAdmin = () => mongoose.connection.db.admin();

beforeAll(async () => {
  await lockFailpoint();
  api = await startApi({ appName: APP });
  owner = await steppedUp(await createAccount(api));
  failpoints = await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }).then(() => true, () => false);
  if (!failpoints && process.env.CI) throw new Error('MongoDB test commands are off: start MongoDB with enableTestCommands=1 (MONGO_TEST_COMMANDS=1)');
}, 15 * 60_000);
afterEach(async () => { if (failpoints) await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }); });
afterAll(async () => { await api?.stop(); await unlockFailpoint(); });

let firedBefore = 0;
const idle = () => waitFor(async () => !(await Job.exists({ status: { $in: ['queued', 'running'] }, runAt: { $lte: new Date(Date.now() + 3000) } })), { message: 'idle worker' });
/** The next two commits are saved but not confirmed: the first try and its one retry. */
const commitsNotConfirmed = async () => {
  await idle();
  firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
  await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 2 }, data: { failCommands: ['commitTransaction'], appName: APP, writeConcernError: WTIMEOUT } });
};
const fired = async () => (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count - firedBefore;
const failpointIt = (name, fn) => it(name, async (ctx) => { if (!failpoints) ctx.skip(); await fn(); });
const expectNotConfirmed = (res) => {
  expect(res.status, JSON.stringify(res.body)).toBe(503);
  expect(res.body.error.code).toBe('WRITE_NOT_CONFIRMED');
};
const code = (res) => res.body?.error?.code;
const keyDoc = (id) => ApiCredential.findOne({ publicId: id }).lean();

failpointIt('a v2 rotation without grace, not confirmed: one replacement, one entry, and its secret can be recovered', async () => {
  const p = await createProject(owner);
  const key = await v2Key(owner, p.id);
  const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
  await commitsNotConfirmed();
  const lost = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 });
  expectNotConfirmed(lost);
  expect(await fired()).toBe(2);
  // Saved: the old key stopped, one replacement holds the instance, the entry exists once.
  expect((await keyDoc(key.id)).status).toBe('revoked');
  const replacements = await ApiCredential.find({ rotatedFrom: key.id }).lean();
  expect(replacements).toHaveLength(1);
  expect(replacements[0]).toMatchObject({ status: 'active', state: 'bound', mode: 'single_instance' });
  expect(await AuditLog.countDocuments({ action: 'credential.rotated', target: key.id })).toBe(1);
  // A retry cannot make a second one, and says why.
  const retry = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 });
  expect([retry.status, code(retry)]).toEqual([409, 'CREDENTIAL_REVOKED']);
  expect(await ApiCredential.countDocuments({ rotatedFrom: key.id })).toBe(1);
  // Recovery: the replacement's secret was never shown, so rotate the replacement. Its new key
  // acts for the instance at once.
  const recovered = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: replacements[0].publicId, graceMinutes: 0 }).expect(201)).body.data.credential;
  expect(recovered.secretKey).toMatch(/^undo_sk_/);
  await self(api, recovered, reg.instanceId).expect(200);
  expect(await AuditLog.countDocuments({ action: 'credential.rotated', target: replacements[0].publicId })).toBe(1);
});

failpointIt('a legacy rotation without grace, not confirmed: the same, on v1', async () => {
  const p = await createProject(owner);
  const key = await createKey(owner, p.id, {});
  await commitsNotConfirmed();
  expectNotConfirmed(await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 }));
  expect(await fired()).toBe(2);
  const replacements = await ApiCredential.find({ rotatedFrom: key.id }).lean();
  expect(replacements).toHaveLength(1);
  expect(await AuditLog.countDocuments({ action: 'credential.rotated', target: key.id })).toBe(1);
  expect(code(await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 }))).toBe('CREDENTIAL_REVOKED');
  const recovered = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: replacements[0].publicId, graceMinutes: 0 }).expect(201)).body.data.credential;
  await v1(api, recovered, {}).expect(200);
});

failpointIt('a key creation not confirmed: the key and its entry exist once each', async () => {
  const p = await createProject(owner);
  await commitsNotConfirmed();
  expectNotConfirmed(await owner.post(`/projects/${p.id}/credentials`, { name: 'unconfirmed' }));
  const made = await ApiCredential.find({ name: 'unconfirmed' }).lean();
  expect(made).toHaveLength(1);
  expect(await AuditLog.countDocuments({ action: 'credential.created', target: made[0].publicId })).toBe(1);
});

failpointIt('a plan switch not confirmed: one entry; retrying it adds none', async () => {
  const account = await createAccount(api);
  const org = account.organization.publicId;
  await commitsNotConfirmed();
  expectNotConfirmed(await account.post('/billing/plan', { organizationId: org, planKey: 'pro' }));
  expect(await fired()).toBe(2);
  await account.post('/billing/plan', { organizationId: org, planKey: 'pro' }).expect(200);
  expect(await AuditLog.countDocuments({ action: 'billing.plan_changed', organization: account.organization._id })).toBe(1);
  expect((await account.get(`/billing?organizationId=${org}`).expect(200)).body.data.planKey).toBe('pro');
});

failpointIt('an admin plan edit not confirmed: one entry; retrying it adds none', async () => {
  const admin = await createAccount(api);
  await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
  const original = await Plan.findOne({ key: 'pro' }).lean();
  const body = {
    name: original.name, description: 'Changed once', price: { amount: original.price.amount ?? null, currency: original.price.currency || 'USD' },
    limits: original.limits, capabilities: { ...original.capabilities }, features: original.features, isPublic: original.isPublic,
  };
  try {
    const before = await AuditLog.countDocuments({ action: 'admin.plan_changed', target: 'pro' });
    await commitsNotConfirmed();
    expectNotConfirmed(await admin.put('/admin/plans/pro', body));
    await admin.put('/admin/plans/pro', body).expect(200);
    expect(await AuditLog.countDocuments({ action: 'admin.plan_changed', target: 'pro' })).toBe(before + 1);
  } finally {
    await Plan.collection.replaceOne({ _id: original._id }, original);
  }
});
