// M1 Batch A review corrections: a regression test for every confirmed finding, and deterministic
// concurrency tests. Races are driven through the controlled barriers of
// apps/api/src/utils/test-hooks.js, and every race test also asserts that the intended interleaving
// really happened, so none can pass vacuously.
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiCredential, AuditLog, ConnectorInstance, ConnectorResource, Nonce, Plan, Project, Session, Subscription, User,
} from '../../apps/api/src/models/index.js';
import { testHooks } from '../../apps/api/src/utils/test-hooks.js';
import * as connectors from '../../apps/api/src/services/connector.service.js';
import { computeGrants, effectivePolicy } from '../../apps/api/src/services/grant.service.js';
import { STARTING_PLANS, ensurePlans } from '../../apps/api/src/services/plan.service.js';
import { createAccount, createProject, startApi } from './harness.js';
import {
  createKey, manifestA, newInstanceKey, nonce, register, registration, self, steppedUp, v2, v2Key,
} from './protocol-v2.js';

let api;
let owner;
beforeAll(async () => {
  api = await startApi();
  owner = await steppedUp(await createAccount(api));
});
afterAll(() => api.stop());
const openBarriers = [];
// A failed assertion must not leave a transaction paused for the tests after it.
afterEach(() => {
  for (const name of Object.keys(testHooks)) testHooks[name] = null;
  while (openBarriers.length) openBarriers.pop().release();
});

const code = (res) => res.body?.error?.code;
const fresh = () => createProject(owner, { name: `Shop ${nonce().slice(0, 6)}` });
const instanceOf = (id) => ConnectorInstance.findOne({ publicId: id });
const keyDoc = (id) => ApiCredential.findOne({ publicId: id }).lean();
const withoutStepUp = () => Session.updateMany({ user: owner.user._id }, { $unset: { stepUpAt: '' } });
const withStepUp = () => Session.updateMany({ user: owner.user._id }, { $set: { stepUpAt: new Date() } });
const policyAt = (connectorPolicy) => effectivePolicy({ connectorPolicy });

/** A one-shot barrier: the first call waits until release(); later calls pass straight through. */
function barrier() {
  let release; let reached;
  const released = new Promise((r) => { release = r; });
  const arrived = new Promise((r) => { reached = r; });
  let used = false;
  const seen = [];
  openBarriers.push({ release });
  return {
    seen, arrived, release,
    fn: async (context) => { seen.push(context); if (used) return; used = true; reached(context); await released; },
  };
}
/** 'pending' when `promise` has not settled after `ms`. */
const stillPending = (promise, ms) => Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise((r) => { setTimeout(() => r('pending'), ms); })]);
/** Starts a supertest request now (supertest is lazy until awaited). */
const start = (request) => new Promise((resolve, reject) => { request.end((err, res) => (err && !res ? reject(err) : resolve(res))); });

describe('F11 and C1: policy revision safety without a shared lock document (deterministic)', () => {
  // A re-registration of an existing instance writes nothing a policy change writes, so it can commit
  // grants of a replaced revision: these two tests drive that race. (A new instance writes the
  // project, so it conflicts instead: see the two tests after them.)
  it('order 1: the policy change commits while a re-registration holds an older revision; the registration repairs its grants', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    await register(api, key, ik, manifestA()).expect(200);
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const pending = start(register(api, key, ik, manifestA()));
    const at = await b.arrived;
    expect(at.policyRevision).toBe(1); // the registration has read revision 1
    // The policy change commits, then waits before its sweep, so the sweep cannot be what repairs this.
    const sweep = barrier();
    testHooks.policyBeforeSweep = sweep.fn;
    const policy = start(owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }));
    expect((await sweep.arrived).revision).toBe(2);
    b.release();
    const res = await pending;
    sweep.release();
    expect((await policy).status).toBe(200);
    expect(res.status).toBe(200);
    // One pass through the transaction: the repair came from the post-commit check, not from a retry
    // that happened to re-read the new revision.
    expect(b.seen).toHaveLength(1);
    const expected = computeGrants(manifestA(), policyAt({ restore: { maxLevel: 'checked_write' } }));
    expect(res.body.data.policyRevision).toBe(2);
    expect(res.body.data.grantDigests).toEqual(expected.grantDigests);
    const instance = await instanceOf(res.body.data.instanceId);
    expect(instance.policyRevision).toBe(2);
    const rows = await ConnectorResource.find({ instance: instance._id, status: 'active' }).lean();
    expect(rows.map((r) => [r.resource, r.policyRevision, r.grantDigest]).sort()).toEqual(Object.entries(expected.grantDigests).map(([k, d]) => [k, 2, d]).sort());
    await connectors.requireGrant(instance, 'product', 'restore.fields');
  });

  it('order 2: a re-registration commits inside a policy change it cannot see; the policy change sweeps it', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    await register(api, key, ik, manifestA()).expect(200);
    const b = barrier();
    testHooks.policyBeforeCommit = b.fn;
    const pendingPolicy = start(owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }));
    expect((await b.arrived).revision).toBe(2); // the policy transaction is open, revision 2 uncommitted
    const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    expect(reg.policyRevision).toBe(1); // registered and committed under revision 1, inside the window
    b.release();
    expect((await pendingPolicy).status).toBe(200);
    const instance = await instanceOf(reg.instanceId);
    const expected = computeGrants(manifestA(), policyAt({ restore: { maxLevel: 'checked_write' } }));
    expect(instance.policyRevision).toBe(2);
    expect((await self(api, key, reg.instanceId).expect(200)).body.data.grantDigests).toEqual(expected.grantDigests);
  });

  it('a new instance registered while a policy change is open waits for it, then registers under the new revision', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const b = barrier();
    testHooks.policyBeforeCommit = b.fn;
    const pendingPolicy = start(owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }));
    await b.arrived;
    const reg = start(register(api, key, newInstanceKey(), manifestA()));
    expect(await stillPending(reg, 1500)).toBe('pending');
    b.release();
    expect((await pendingPolicy).status).toBe(200);
    const res = await reg;
    expect(res.status).toBe(200);
    expect(res.body.data.policyRevision).toBe(2);
    expect(res.body.data.grantDigests).toEqual(computeGrants(manifestA(), policyAt({ restore: { maxLevel: 'checked_write' } })).grantDigests);
  });

  it('a new instance whose transaction read an older revision retries and registers under the new one', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const pending = start(register(api, key, newInstanceKey(), manifestA()));
    expect((await b.arrived).policyRevision).toBe(1);
    await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }).expect(200);
    b.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(b.seen).toHaveLength(2); // its project write conflicted: the retry read revision 2
    expect(b.seen[1].policyRevision).toBe(2);
    expect(res.body.data.policyRevision).toBe(2);
  });

  it('re-registrations never wait on one another: one holds its transaction open while another completes', async () => {
    const p = await fresh();
    const [a, b2] = await Promise.all([v2Key(owner, p.id), v2Key(owner, p.id)]);
    const [ia, ib] = [newInstanceKey(), newInstanceKey()];
    await register(api, a, ia, manifestA()).expect(200);
    await register(api, b2, ib, manifestA()).expect(200);
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const held = start(register(api, a, ia, manifestA()));
    await b.arrived;
    // A re-registration writes only its own key, instance and resources: with a shared document
    // written by every registration, this one could not commit while the other transaction is open.
    const other = await register(api, b2, ib, manifestA());
    expect(other.status).toBe(200);
    b.release();
    expect((await held).status).toBe(200);
  });

  it('a grant stored under an older revision is never enforced', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    const instance = await instanceOf(reg.instanceId);
    await connectors.requireGrant(instance, 'product', 'restore.fields');
    // As if a policy change committed and no repair ran: requireGrant repairs once, then decides.
    await ConnectorResource.collection.updateMany({ instance: instance._id }, { $set: { policyRevision: 0 } });
    const repaired = await connectors.requireGrant(instance, 'product', 'restore.fields');
    expect(repaired.policyRevision).toBe(1);
    // A repair that cannot succeed (here a manifest that no longer parses): the stale grant is refused.
    await ConnectorResource.collection.updateMany({ instance: instance._id }, { $set: { policyRevision: 0 } });
    await ConnectorInstance.collection.updateOne({ _id: instance._id }, { $set: { manifestJson: '{' } });
    await expect(connectors.requireGrant(instance, 'product', 'restore.fields')).rejects.toMatchObject({ status: 403, code: 'CAPABILITY_NOT_GRANTED' });
    expect((await ConnectorResource.findOne({ instance: instance._id, resource: 'product' }).lean()).policyRevision).toBe(0);
  });
});

describe('plan entitlement versus multi-instance registration (deterministic)', () => {
  const settledWithin = (promise, ms) => Promise.race([promise.then(() => 'settled'), new Promise((r) => { setTimeout(() => r('pending'), ms); })]);
  /** An owner on Business, with step-up, a project that allows multi-instance keys, and one such key. */
  async function multiSetup() {
    const account = await steppedUp(await createAccount(api));
    const project = await createProject(account);
    await account.patch(`/projects/${project.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const key = await createKey(account, project.id, { name: 'host', mode: 'multi_instance', instanceLimit: 10, connectorIds: ['org.example.shopcart'] });
    await register(api, key, newInstanceKey(), manifestA()).expect(200);
    const switchPlan = (planKey) => account.post('/billing/plan', { organizationId: account.organization.publicId, planKey });
    return { account, project, key, switchPlan };
  }
  const held = async (key) => (await keyDoc(key.id)).instances.length;

  it('order 1: a downgrade commits while a registration holds the old entitlement; the registration is refused', async () => {
    const { key, switchPlan } = await multiSetup();
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const ik = newInstanceKey();
    const pending = start(register(api, key, ik, manifestA()));
    await b.arrived; // its snapshot is taken: it would read the Business plan
    await switchPlan('pro').expect(200);
    b.release();
    const res = await pending;
    expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    // The refusal came from the write conflict: the first pass read the old plan and was retried.
    expect(b.seen).toHaveLength(2);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    expect(await held(key)).toBe(1);
  });

  it('order 2: a registration started during an open downgrade waits for it, then is refused', async () => {
    const { key, switchPlan } = await multiSetup();
    const b = barrier();
    testHooks.entitlementBeforeCommit = b.fn;
    const pendingSwitch = start(switchPlan('pro'));
    await b.arrived; // the switch has written the subscription and the keys, uncommitted
    const ik = newInstanceKey();
    const reg = start(register(api, key, ik, manifestA()));
    expect(await settledWithin(reg, 1500)).toBe('pending');
    b.release();
    expect((await pendingSwitch).status).toBe(200);
    const res = await reg;
    expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
  });

  it('a multi-instance key created during an open downgrade waits for it, then is refused', async () => {
    const { account, project, switchPlan } = await multiSetup();
    const b = barrier();
    testHooks.entitlementBeforeCommit = b.fn;
    const pendingSwitch = start(switchPlan('pro'));
    await b.arrived;
    const creation = start(account.post(`/projects/${project.id}/credentials`, { name: 'late', mode: 'multi_instance', instanceLimit: 2, connectorIds: ['org.example.shopcart'] }));
    expect(await settledWithin(creation, 1500)).toBe('pending');
    b.release();
    expect((await pendingSwitch).status).toBe(200);
    const res = await creation;
    expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    expect(await ApiCredential.countDocuments({ name: 'late' })).toBe(0);
  });

  it('the admin plan editor turning the flag off closes the same window', async () => {
    const { key } = await multiSetup();
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    const original = await Plan.findOne({ key: 'business' }).lean();
    const body = {
      name: original.name, description: original.description, price: { amount: original.price.amount, currency: original.price.currency || 'USD' },
      limits: original.limits, capabilities: { ...original.capabilities, multiInstanceCredentials: false }, features: original.features, isPublic: original.isPublic, sortOrder: original.sortOrder,
    };
    try {
      const b = barrier();
      testHooks.registrationAfterPolicyRead = b.fn;
      const ik = newInstanceKey();
      const pending = start(register(api, key, ik, manifestA()));
      await b.arrived;
      await admin.put('/admin/plans/business', body).expect(200);
      b.release();
      const res = await pending;
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
      expect(b.seen).toHaveLength(2);
      expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });

  async function adminBody(planKey, flag) {
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    const original = await Plan.findOne({ key: planKey }).lean();
    const body = {
      name: original.name, description: original.description, price: { amount: original.price.amount ?? 0, currency: original.price.currency || 'USD' },
      limits: original.limits, capabilities: { ...original.capabilities, multiInstanceCredentials: flag }, features: original.features, isPublic: original.isPublic, sortOrder: original.sortOrder,
    };
    return { admin, original, body };
  }

  it('a switch onto a plan that is being edited waits for the edit, so the edit cannot miss it', async () => {
    const { key, switchPlan } = await multiSetup();
    await switchPlan('pro').expect(200);
    const { admin, original, body } = await adminBody('business', false);
    try {
      const be = barrier();
      testHooks.entitlementBeforeCommit = be.fn;
      const editor = start(admin.put('/admin/plans/business', body));
      await be.arrived; // the edit is open; its list of organizations on Business does not include this one
      const toBusiness = start(switchPlan('business'));
      expect(await settledWithin(toBusiness, 1500)).toBe('pending');
      be.release();
      expect((await editor).status).toBe(200);
      expect((await toBusiness).status).toBe(200);
      const ik = newInstanceKey();
      const res = await register(api, key, ik, manifestA());
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
      expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });

  it('an organization with no subscription reads as free, and turning free off still reaches its keys', async () => {
    const { account, key } = await multiSetup();
    const { admin, original, body } = await adminBody('free', false);
    await Plan.collection.updateOne({ key: 'free' }, { $set: { 'capabilities.multiInstanceCredentials': true } });
    await Subscription.deleteOne({ organization: account.organization._id });
    try {
      const b = barrier();
      testHooks.registrationAfterPolicyRead = b.fn;
      const ik = newInstanceKey();
      const pending = start(register(api, key, ik, manifestA()));
      await b.arrived; // its snapshot reads free with the flag on
      expect((await admin.put('/admin/plans/free', body)).status).toBe(200);
      b.release();
      const res = await pending;
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
      expect(b.seen).toHaveLength(2);
      expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
      await Subscription.updateOne({ organization: account.organization._id }, { $set: { planKey: 'business' } }, { upsert: true });
    }
  });

  async function freeEditorOpen(admin, body) {
    const b = barrier();
    testHooks.entitlementBeforeCommit = b.fn;
    const editor = start(admin.put('/admin/plans/free', body));
    await b.arrived; // the edit has listed free's organizations and their keys
    return { b, editor };
  }
  const multiKey = (account, projectId) => account.post(`/projects/${projectId}/credentials`, {
    name: 'late host', mode: 'multi_instance', instanceLimit: 10, connectorIds: ['org.example.shopcart'],
  });

  it('a key made during an open edit of free by an organization with no subscription waits for the edit, then is refused', async () => {
    const { account, project } = await multiSetup();
    const { admin, original, body } = await adminBody('free', false);
    await Plan.collection.updateOne({ key: 'free' }, { $set: { 'capabilities.multiInstanceCredentials': true } });
    await Subscription.deleteOne({ organization: account.organization._id });
    try {
      const { b, editor } = await freeEditorOpen(admin, body);
      const creation = start(multiKey(account, project.id));
      expect(await settledWithin(creation, 1500)).toBe('pending');
      b.release();
      expect((await editor).status).toBe(200);
      const res = await creation;
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
      expect(await ApiCredential.countDocuments({ project: (await Project.findOne({ publicId: project.id }))._id, name: 'late host' })).toBe(0);
    } finally {
      while (openBarriers.length) openBarriers.pop().release();
      await Plan.collection.replaceOne({ _id: original._id }, original);
      await Subscription.updateOne({ organization: account.organization._id }, { $set: { planKey: 'business' } }, { upsert: true });
    }
  });

  it('an organization that signs up during an open edit of free cannot make a multi-instance key under the old flag', async () => {
    const { admin, original, body } = await adminBody('free', false);
    await Plan.collection.updateOne({ key: 'free' }, { $set: { 'capabilities.multiInstanceCredentials': true } });
    const { b, editor } = await freeEditorOpen(admin, body);
    try {
      // A new organization starts on free; its subscription is not in the edit's snapshot.
      const account = await steppedUp(await createAccount(api, { plan: 'free' }));
      const project = await createProject(account);
      await account.patch(`/projects/${project.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
      const creation = start(multiKey(account, project.id));
      expect(await settledWithin(creation, 1500)).toBe('pending');
      b.release();
      expect((await editor).status).toBe(200);
      const res = await creation;
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    } finally {
      b.release();
      await editor;
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });

  it('a multi-instance key rotated during an open downgrade waits for it, then is refused', async () => {
    const { account, project, key, switchPlan } = await multiSetup();
    const b = barrier();
    testHooks.entitlementBeforeCommit = b.fn;
    const pendingSwitch = start(switchPlan('pro'));
    await b.arrived;
    const rotation = start(account.post(`/projects/${project.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 5 }));
    expect(await settledWithin(rotation, 1500)).toBe('pending');
    b.release();
    expect((await pendingSwitch).status).toBe(200);
    const res = await rotation;
    expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    expect((await keyDoc(key.id)).replacedAt).toBeUndefined();
  });

  it('a plan save that does not turn the flag off writes no key; turning it off writes every one on the plan', async () => {
    const { key } = await multiSetup();
    const { admin, original, body } = await adminBody('business', true);
    const checks = async () => (await keyDoc(key.id)).entitlementChecks ?? 0;
    try {
      const before = await checks();
      await admin.put('/admin/plans/business', { ...body, description: 'Edited' }).expect(200);
      expect(await checks()).toBe(before);
      await admin.put('/admin/plans/business', { ...body, capabilities: { ...body.capabilities, multiInstanceCredentials: false } }).expect(200);
      expect(await checks()).toBe(before + 1);
      await admin.put('/admin/plans/business', { ...body, capabilities: { ...body.capabilities, multiInstanceCredentials: false }, description: 'Again' }).expect(200);
      expect(await checks()).toBe(before + 1); // already off: nothing to remove
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });

  it('adds no shared bottleneck: with one registration held, another organization\'s registration completes', async () => {
    const [a, b2] = await Promise.all([multiSetup(), multiSetup()]);
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const first = start(register(api, a.key, newInstanceKey(), manifestA()));
    await b.arrived;
    expect((await register(api, b2.key, newInstanceKey(), manifestA())).status).toBe(200);
    b.release();
    expect((await first).status).toBe(200);
  });
});

describe('final review corrections', () => {
  it('M1: the policy transaction writes no grant, so re-registrations of existing instances never wait on it', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    const b = barrier();
    testHooks.policyBeforeCommit = b.fn;
    const pendingPolicy = start(owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }));
    await b.arrived;
    // A transaction that rewrote this instance's grants would make this registration conflict and
    // wait until the policy committed, which the barrier holds back.
    const again = await register(api, key, ik, manifestA());
    expect([again.status, again.body.data.policyRevision]).toEqual([200, 1]);
    b.release();
    expect((await pendingPolicy).status).toBe(200);
    const expected = computeGrants(manifestA(), policyAt({ restore: { maxLevel: 'checked_write' } }));
    const now = (await self(api, key, reg.instanceId).expect(200)).body.data;
    expect([now.policyRevision, now.grantDigests]).toEqual([2, expected.grantDigests]);
  });

  it('L1: a new multi-instance registration racing the policy turning it off is refused', async () => {
    const p = await fresh();
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const key = await createKey(owner, p.id, { name: 'host', mode: 'multi_instance', instanceLimit: 5, connectorIds: ['org.example.shopcart'] });
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const ik = newInstanceKey();
    const pending = start(register(api, key, ik, manifestA()));
    expect((await b.arrived).policyRevision).toBe(2); // it read the policy that allows it
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: false } }).expect(200);
    b.release();
    const res = await pending;
    expect([res.status, code(res)]).toEqual([403, 'POLICY_VIOLATION']);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    expect((await keyDoc(key.id)).instances).toEqual([]);
  });

  it('L2: stale grants are recomputed before /self shows them', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }).expect(200);
    const instance = await instanceOf(reg.instanceId);
    // As if the repair after a policy change had not run.
    await ConnectorInstance.collection.updateOne({ _id: instance._id }, { $set: { policyRevision: 1 } });
    await ConnectorResource.collection.updateMany({ instance: instance._id }, { $set: { policyRevision: 1 } });
    const now = (await self(api, key, reg.instanceId).expect(200)).body.data;
    expect(now.policyRevision).toBe(2);
    expect(await ConnectorResource.countDocuments({ instance: instance._id, status: 'active', policyRevision: 2 })).toBe(2);
    await connectors.requireGrant(await instanceOf(reg.instanceId), 'product', 'restore.fields');
  });

  it('L5: a v2 key revocation and its audit entry commit together', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    testHooks.credentialAfterAudit = async ({ action }) => { if (action === 'credential.revoked') throw new Error('injected'); };
    expect((await owner.delete(`/projects/${p.id}/credentials/${key.id}`)).status).toBe(500);
    expect((await keyDoc(key.id)).status).toBe('active');
    expect(await AuditLog.exists({ action: 'credential.revoked', target: key.id })).toBeNull();
    testHooks.credentialAfterAudit = null;
    expect((await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200)).body.data.status).toBe('revoked');
    expect(await AuditLog.exists({ action: 'credential.revoked', target: key.id })).toBeTruthy();
  });

  it('L6: the installations list shows key health, not key ids', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    await register(api, key, newInstanceKey(), manifestA()).expect(200);
    const [instance] = (await owner.get(`/projects/${p.id}/connectors`).expect(200)).body.data.instances;
    expect(instance.credential).toBe('ok');
    expect(instance).not.toHaveProperty('credentials');
    expect(JSON.stringify(instance)).not.toContain(key.id);
  });
});

describe('F1: policy changes reach revoked instances', () => {
  it('revoke, lower the policy, restore: the restored instance holds only the current policy', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    expect(reg.granted.product.restore.fields).toBe('atomic_cas');
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'unsupported', allowRecreate: false } }).expect(200);
    const whileRevoked = await ConnectorResource.findOne({ instance: (await instanceOf(reg.instanceId))._id, resource: 'product' }).lean();
    expect([whileRevoked.policyRevision, whileRevoked.granted.restore.fields, whileRevoked.granted.restore.recreate]).toEqual([2, 'unsupported', 'unsupported']);
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/restore`).expect(200);
    const bound = await v2Key(owner, p.id, { bindTo: reg.instanceId });
    const now = (await self(api, bound, reg.instanceId).expect(200)).body.data;
    expect([now.policyRevision, now.granted.product.restore.fields, now.granted.product.restore.recreate]).toEqual([2, 'unsupported', 'unsupported']);
    const instance = await instanceOf(reg.instanceId);
    await expect(connectors.requireGrant(instance, 'product', 'restore.fields')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' });
    await expect(connectors.requireGrant(instance, 'product', 'restore.recreate')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' });
  });
});

describe('F2: rotation needs what creation needs', () => {
  it('a multi_instance key: step-up, then policy, then plan', async () => {
    const p = await fresh();
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const key = await createKey(owner, p.id, { name: 'host', mode: 'multi_instance', instanceLimit: 3, connectorIds: ['org.example.shopcart'] });
    const rotate = () => owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 60 });
    await withoutStepUp();
    expect([(await rotate()).status, code(await rotate())]).toEqual([403, 'STEP_UP_REQUIRED']);
    await withStepUp();
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: false } }).expect(200);
    expect(code(await rotate())).toBe('POLICY_VIOLATION');
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    await Subscription.updateOne({ organization: owner.organization._id }, { planKey: 'pro' });
    try {
      const res = await rotate();
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
    } finally {
      await Subscription.updateOne({ organization: owner.organization._id }, { planKey: 'business' });
    }
    expect((await keyDoc(key.id)).replacedAt).toBeUndefined(); // every refusal left the key as it was
    const ok = await rotate();
    expect(ok.status).toBe(201);
    expect(ok.body.data.credential).toMatchObject({ mode: 'multi_instance', instanceLimit: 3 });
  });

  it('a key with an unused rekey needs a step-up; the rekey moves to the replacement', async () => {
    const p = await fresh();
    const first = await v2Key(owner, p.id);
    const reg = (await register(api, first, newInstanceKey(), manifestA()).expect(200)).body.data;
    const rekey = await v2Key(owner, p.id, { bindTo: reg.instanceId, rekey: true });
    await withoutStepUp();
    const refused = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: rekey.id });
    expect([refused.status, code(refused)]).toEqual([403, 'STEP_UP_REQUIRED']);
    // A plain single_instance key rotates without one, as before.
    await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: first.id, graceMinutes: 5 }).expect(201);
    await withStepUp();
    const replacement = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: rekey.id }).expect(201)).body.data.credential;
    expect(replacement).toMatchObject({ rekey: true, state: 'pending', bindTo: reg.instanceId });
    expect(await AuditLog.exists({ action: 'credential.rotated', target: rekey.id, 'details.rekey': true })).toBeTruthy();
  });
});

describe('F4: revoking an instance revokes keys waiting to bind it', () => {
  it('a pending rekey key cannot bind the instance after a restore', async () => {
    const p = await fresh();
    const first = await v2Key(owner, p.id);
    const reg = (await register(api, first, newInstanceKey(), manifestA()).expect(200)).body.data;
    const rekey = await v2Key(owner, p.id, { bindTo: reg.instanceId, rekey: true });
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    expect(await keyDoc(rekey.id)).toMatchObject({ status: 'revoked', state: 'pending' });
    expect((await keyDoc(rekey.id)).rekey).toBeUndefined();
    expect(await AuditLog.exists({ action: 'connector.instance_revoked', target: reg.instanceId, 'details.revokedPendingKeys': 1 })).toBeTruthy();
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/restore`).expect(200);
    const res = await register(api, rekey, newInstanceKey(), manifestA());
    expect([res.status, code(res)]).toEqual([401, 'CREDENTIAL_REVOKED']);
    expect(await ApiCredential.countDocuments({ instances: (await instanceOf(reg.instanceId))._id, status: 'active' })).toBe(0);
  });
});

describe('F5: compressed v2 requests are refused before they are read', () => {
  it('gzip and deflate are refused before authentication; identity is accepted', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const json = JSON.stringify(registration(ik, manifestA()));
    // Correctly signed over the compressed bytes actually sent: still refused, and nothing is read.
    const n = nonce();
    const res = await v2(api, key, { instance: `register:${ik}`, body: zlib.gzipSync(json), useNonce: n, headers: { 'Content-Encoding': 'gzip' } });
    expect([res.status, code(res)]).toEqual([400, 'INVALID_JSON']);
    expect(await Nonce.exists({ nonce: n })).toBeNull(); // refused before authentication
    const deflated = await v2(api, key, { instance: `register:${ik}`, body: zlib.deflateSync(json), headers: { 'Content-Encoding': 'deflate' } });
    expect(code(deflated)).toBe('INVALID_JSON');
    expect((await v2(api, key, { instance: `register:${ik}`, body: json, headers: { 'Content-Encoding': 'identity' } })).status).toBe(200);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(1);
  });
});

describe('scope before body', () => {
  it('a key without connector:register is refused on its scope, and its body is never parsed', async () => {
    const p = await fresh();
    const narrow = await v2Key(owner, p.id, { scopes: ['events:write'] });
    const ik = newInstanceKey();
    const n = nonce();
    const duplicate = JSON.stringify(registration(ik, manifestA())).replace('{"protocol":', '{"instanceKey":"x","protocol":');
    const res = await v2(api, narrow, { instance: `register:${ik}`, body: duplicate, useNonce: n });
    expect([res.status, code(res)]).toEqual([403, 'INSUFFICIENT_SCOPE']);
    expect(await Nonce.exists({ nonce: n })).toBeTruthy(); // authenticated, then refused
  });
});

describe('F12: multi_instance conditions are checked again inside the transactions', () => {
  it('a plan that loses the feature stops new instances', async () => {
    const p = await fresh();
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const key = await createKey(owner, p.id, { name: 'host', mode: 'multi_instance', instanceLimit: 3, connectorIds: ['org.example.shopcart'] });
    const ik = newInstanceKey();
    await register(api, key, ik, manifestA()).expect(200);
    await Subscription.updateOne({ organization: owner.organization._id }, { planKey: 'pro' });
    try {
      const res = await register(api, key, newInstanceKey(), manifestA());
      expect([res.status, code(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
      // An instance it already holds may still re-register.
      await register(api, key, ik, manifestA()).expect(200);
    } finally {
      await Subscription.updateOne({ organization: owner.organization._id }, { planKey: 'business' });
    }
    expect((await keyDoc(key.id)).instances).toHaveLength(1);
  });
});

describe('F13 and audit transactions: an audit entry exists exactly when its change does', () => {
  it('a failure after the audit entry of a rekey key leaves neither the key nor the entry', async () => {
    const p = await fresh();
    const first = await v2Key(owner, p.id);
    const reg = (await register(api, first, newInstanceKey(), manifestA()).expect(200)).body.data;
    testHooks.credentialAfterAudit = async ({ action }) => { if (action === 'credential.created') throw new Error('injected failure after the audit write'); };
    const before = await ApiCredential.countDocuments({});
    const res = await owner.post(`/projects/${p.id}/credentials`, { name: 'Rekey', mode: 'single_instance', bindTo: reg.instanceId, rekey: true });
    expect(res.status).toBe(500);
    expect(await ApiCredential.countDocuments({})).toBe(before);
    expect(await AuditLog.exists({ action: 'credential.created', 'details.rekey': true, project: (await instanceOf(reg.instanceId)).project })).toBeNull();
    testHooks.credentialAfterAudit = null;
    const made = (await owner.post(`/projects/${p.id}/credentials`, { name: 'Rekey', mode: 'single_instance', bindTo: reg.instanceId, rekey: true }).expect(201)).body.data;
    expect(await AuditLog.exists({ action: 'credential.created', target: made.id, 'details.rekey': true })).toBeTruthy();
  });

  it('a failure after the audit entry of a rotation leaves the old key as it was', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    testHooks.credentialAfterAudit = async ({ action }) => { if (action === 'credential.rotated') throw new Error('injected'); };
    expect((await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 5 })).status).toBe(500);
    expect((await keyDoc(key.id)).replacedAt).toBeUndefined();
    expect(await ApiCredential.countDocuments({ rotatedFrom: key.id })).toBe(0);
    expect(await AuditLog.exists({ action: 'credential.rotated', target: key.id })).toBeNull();
  });

  it('a failure after the audit entry of an instance revocation keeps the instance and its keys', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    testHooks.instanceRevokeAfterAudit = async () => { throw new Error('injected'); };
    expect((await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`)).status).toBe(500);
    expect((await instanceOf(reg.instanceId)).status).toBe('active');
    expect((await keyDoc(key.id)).instances).toHaveLength(1);
    expect(await AuditLog.exists({ action: 'connector.instance_revoked', target: reg.instanceId })).toBeNull();
  });
});

describe('F9: plans that existed before the flag', () => {
  it('get the starting value once, and an administrator\'s value is never overwritten', async () => {
    const original = await Plan.find({ key: { $in: ['business', 'enterprise', 'pro'] } }).lean();
    try {
      await Plan.collection.updateMany({ key: { $in: ['business', 'pro'] } }, { $unset: { 'capabilities.multiInstanceCredentials': '' } });
      await Plan.collection.updateOne({ key: 'enterprise' }, { $set: { 'capabilities.multiInstanceCredentials': false } });
      await ensurePlans();
      const now = Object.fromEntries((await Plan.find({ key: { $in: ['business', 'enterprise', 'pro'] } }).lean()).map((plan) => [plan.key, plan.capabilities.multiInstanceCredentials]));
      const starting = Object.fromEntries(STARTING_PLANS.map((plan) => [plan.key, plan.capabilities.multiInstanceCredentials]));
      expect(now).toEqual({ business: starting.business, pro: starting.pro, enterprise: false });
      expect(starting.business).toBe(true);
    } finally {
      for (const plan of original) await Plan.collection.replaceOne({ _id: plan._id }, plan);
    }
  });
});

describe('admin plan editor', () => {
  it('saving capabilities without the new flag keeps it; sending it changes it', async () => {
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    const original = await Plan.findOne({ key: 'business' }).lean();
    const body = (capabilities) => ({
      name: original.name, description: original.description, price: { amount: original.price.amount, currency: original.price.currency || 'USD' },
      limits: original.limits, capabilities, features: original.features, isPublic: original.isPublic, sortOrder: original.sortOrder,
    });
    try {
      expect(original.capabilities.multiInstanceCredentials).toBe(true);
      const older = { bulkRecovery: true, activityExport: true, twoPersonApproval: false }; // a client that predates the flag
      await admin.put('/admin/plans/business', body(older)).expect(200);
      expect((await Plan.findOne({ key: 'business' }).lean()).capabilities).toMatchObject({ ...older, multiInstanceCredentials: true });
      await admin.put('/admin/plans/business', body({ ...older, multiInstanceCredentials: false })).expect(200);
      expect((await Plan.findOne({ key: 'business' }).lean()).capabilities.multiInstanceCredentials).toBe(false);
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });
});
