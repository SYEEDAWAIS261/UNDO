// Retrying after a change the database did not confirm (503 WRITE_NOT_CONFIRMED). MongoDB's
// failCommand failpoint applies a commit and then answers with a write-concern error, twice, so the
// API gives up with the outcome unknown although the change was saved. Each test then retries the
// way a client would, and checks that nothing was made twice and nothing that belongs to the change
// (audit entry, notice, key) was lost. Needs test commands: skipped locally without them, failing in CI.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lockFailpoint, unlockFailpoint } from './failpoint-lock.js';
import { createAccount, createClient, createProject, sdk, startApi, waitFor } from './harness.js';
import {
  ApiCredential, AuditLog, BatchReservation, DetectionRule, Job, Notification, OrganizationMember, Project, RecoveryRequest,
} from '../../apps/api/src/models/index.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';

const APP = `undo-retry-${crypto.randomBytes(4).toString('hex')}`;
const WTIMEOUT = { code: 64, codeName: 'WriteConcernFailed', errmsg: 'waiting for replication timed out', errInfo: { wtimeout: true } };
const admin = { actor: { id: 'admin-1', name: 'Sara' } };

let api; let customer; let Product; let account; let other; let failpoints = false;
let project; let undo; let products; let outbox;
const mongoAdmin = () => mongoose.connection.db.admin();

// One file at a time may use the failpoint (failpoint-lock.js); waiting for another can take minutes.
beforeAll(async () => {
  await lockFailpoint();
  api = await startApi({ appName: APP });
  const uri = new URL(api.dbUri);
  uri.pathname += '_customer';
  uri.searchParams.delete('appName');
  customer = await mongoose.createConnection(uri.toString()).asPromise();
  Product = customer.model('Product', new mongoose.Schema({ name: { type: String, required: true }, price: Number }, { timestamps: true }));
  await Product.init();
  account = await createAccount(api);
  other = await createAccount(api);
  failpoints = await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }).then(() => true, () => false);
  if (!failpoints && process.env.CI) throw new Error('MongoDB test commands are off: start MongoDB with enableTestCommands=1 (MONGO_TEST_COMMANDS=1)');
}, 15 * 60_000);
afterEach(async () => { if (failpoints) await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }); });
afterAll(async () => { await customer?.dropDatabase(); await customer?.close(); await api?.stop(); await unlockFailpoint(); });

beforeEach(async () => {
  await Product.deleteMany({});
  await customer.collection('undo_outbox').deleteMany({});
  project = await createProject(account);
  undo = createClient(api, project, { ledger: sdk.createMongoLedger(customer), maxRetries: 0 });
  undo.registerHandler('product', sdk.createMongooseHandler({ model: Product, label: 'Products' }));
  await undo.syncHandlers();
  outbox = sdk.createMongoOutbox({ connection: customer, undo, logger: { warn() {}, error() {} } });
  products = sdk.createMongooseTracker({ undo, model: Product, resource: 'product', outbox, labelField: 'name' });
});

let firedBefore = 0;
/** No job of this file's worker is due soon, so the failpoint is met by the request under test. */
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
  expect(res.headers['retry-after']).toBe('1');
};
const projectId = async (p = project) => (await Project.findOne({ publicId: p.id }))._id;
const audits = async (action, target) => AuditLog.countDocuments({ action, ...(target ? { target } : {}) });
/** Runs a queued follow-up job now, the way the worker would after its delay. */
const runFollowUpJobs = async (request, step) => {
  const jobs = await Job.find({ type: 'recovery.followUp', 'payload.recovery': String(request._id), 'payload.step': step });
  for (const job of jobs) await handlers['recovery.followUp'](job.payload);
  return jobs.length;
};

/** `count` deleted products (three by default) in one incident, as detection opens it. */
async function incidentWithDeletes(count = 3) {
  await account.post(`/projects/${project.id}/rules`, { name: 'Deletes', operation: 'DELETE', threshold: 2, windowSeconds: 60, severity: 'high' }).expect(201);
  for (let i = 0; i < count; i += 1) await products.create({ name: `P${i}`, price: 10 + i }, admin);
  await products.deleteMany({}, admin);
  await outbox.flush();
  const incident = await waitFor(async () => (await account.get(`/incidents?projectId=${project.id}`).expect(200)).body.data.find((i) => i.affectedCount === count), { message: 'incident' });
  const { events } = (await account.get(`/incidents/${incident.id}`).expect(200)).body.data;
  return { incident, eventIds: events.map((e) => e.id) };
}

describe('incident restore', () => {
  failpointIt('sent again with its idempotency key, returns the original batch and makes nothing twice', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const body = { eventIds, idempotencyKey: 'incident-restore-key-1' };
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post(`/incidents/${incident.id}/restore`, body));
    expect(await fired()).toBe(2);
    // The first request was saved before the answer: the batch exists, with one request in it.
    const saved = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(saved).toHaveLength(1);

    const retry = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(retry).toMatchObject({ batchId: saved[0].batchId, requested: 3, skipped: [] });
    const again = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(again).toEqual(retry);

    const all = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(all).toHaveLength(3);
    expect(new Set(all.map((r) => r.batchId))).toEqual(new Set([retry.batchId]));
    expect(new Set(all.map((r) => r.resourceId)).size).toBe(3);
    for (const r of all) expect(await audits('recovery.requested', r.publicId)).toBe(1);
    // The whole batch can be approved: nothing was left behind in another one.
    expect((await account.post(`/recovery/batches/${retry.batchId}/approve`).expect(200)).body.data).toMatchObject({ approved: 3, failed: [] });
  });

  it('refuses the same key for other records, and keeps a key to its own project', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const first = (await account.post(`/incidents/${incident.id}/restore`, { eventIds, idempotencyKey: 'incident-restore-key-2' }).expect(201)).body.data;
    const refused = await account.post(`/incidents/${incident.id}/restore`, { eventIds: eventIds.slice(0, 1), idempotencyKey: 'incident-restore-key-2' }).expect(409);
    expect(refused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await RecoveryRequest.countDocuments({ project: await projectId() })).toBe(3);
    // Another tenant cannot see or approve the batch, whatever its id.
    expect((await other.post(`/recovery/batches/${first.batchId}/approve`)).status).toBe(404);
    expect((await other.post(`/incidents/${incident.id}/restore`, { eventIds, idempotencyKey: 'incident-restore-key-2' })).status).toBe(404);
  });

  it('two identical requests at once make one batch and one request per record', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const body = { eventIds, idempotencyKey: 'incident-restore-same-at-once' };
    const [a, b] = await Promise.all([account.post(`/incidents/${incident.id}/restore`, body), account.post(`/incidents/${incident.id}/restore`, body)]);
    expect([a.status, b.status], JSON.stringify([a.body, b.body])).toEqual([201, 201]);
    expect(a.body.data.batchId).toBe(b.body.data.batchId);
    for (const answer of [a, b]) expect(answer.body.data).toMatchObject({ requested: 3, skipped: [] });
    const all = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(all).toHaveLength(3);
    expect(new Set(all.map((r) => r.batchId))).toEqual(new Set([a.body.data.batchId]));
    expect(await BatchReservation.countDocuments({ project: await projectId() })).toBe(1);
    for (const r of all) expect(await audits('recovery.requested', r.publicId)).toBe(1);
  });

  it.each([
    ['other records', (ids) => ({ eventIds: ids.slice(0, 2) })],
    ['another reason', () => ({ reason: 'Something else' })],
  ])('the same key at once with %s: one is made, the other is refused', async (_, change) => {
    const { incident, eventIds } = await incidentWithDeletes();
    const key = `incident-restore-race-${crypto.randomBytes(3).toString('hex')}`;
    const one = { eventIds, idempotencyKey: key };
    const two = { ...one, ...change(eventIds) };
    const results = await Promise.all([account.post(`/incidents/${incident.id}/restore`, one), account.post(`/incidents/${incident.id}/restore`, two)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = results.find((r) => r.status === 409);
    expect(refused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const made = results.find((r) => r.status === 201).body.data;
    const all = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(all).toHaveLength(made.requested);
    expect(all.every((r) => r.batchId === made.batchId)).toBe(true);
  });

  it('keeps the key reserved when every record was skipped, and refuses changed input later', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    await account.post(`/incidents/${incident.id}/restore`, { eventIds }).expect(201);
    const body = { eventIds, reason: 'Again', idempotencyKey: 'incident-restore-all-skipped' };
    const first = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(first.requested).toBe(0);
    expect(first.skipped).toHaveLength(3);
    expect(await BatchReservation.countDocuments({ project: await projectId(), batchId: first.batchId })).toBe(1);
    for (const changed of [{ reason: 'Changed' }, { eventIds: eventIds.slice(1) }, { reason: undefined }]) {
      const res = await account.post(`/incidents/${incident.id}/restore`, { ...body, ...changed }).expect(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    // The same input is still the same request.
    expect((await account.post(`/incidents/${incident.id}/restore`, { ...body, eventIds: [...eventIds].reverse() }).expect(201)).body.data.batchId).toBe(first.batchId);
  });

  failpointIt('recovers the batch when the reservation itself was saved but not confirmed', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const body = { eventIds, idempotencyKey: 'incident-restore-reservation-unsure' };
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['insert'], namespace: `${mongoose.connection.db.databaseName}.batchreservations`, appName: APP, writeConcernError: WTIMEOUT } });
    expectNotConfirmed(await account.post(`/incidents/${incident.id}/restore`, body));
    expect(await fired()).toBe(1);
    // Saved, before any request was made.
    expect(await BatchReservation.countDocuments({ project: await projectId() })).toBe(1);
    expect(await RecoveryRequest.countDocuments({ project: await projectId() })).toBe(0);
    const retry = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(retry).toMatchObject({ requested: 3, skipped: [] });
    expect(await RecoveryRequest.countDocuments({ project: await projectId(), batchId: retry.batchId })).toBe(3);
    expect((await account.post(`/incidents/${incident.id}/restore`, { ...body, reason: 'Changed' }).expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('a keyed retry does not count a request cancelled since as waiting', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const body = { eventIds, idempotencyKey: 'incident-restore-cancelled-since' };
    const first = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    const [one] = await RecoveryRequest.find({ batchId: first.batchId }).lean();
    await account.post(`/recovery/requests/${one.publicId}/cancel`).expect(200);
    const retry = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(retry.requested).toBe(2);
    expect(retry.skipped).toEqual([expect.objectContaining({ code: 'RECOVERY_CANCELLED', recoveryId: one.publicId, batchId: first.batchId })]);
    expect(await RecoveryRequest.countDocuments({ batchId: first.batchId })).toBe(3);
  });

  failpointIt('a privacy check failing partway cancels only what that attempt made, never an earlier attempt\'s requests', async () => {
    const { incident, eventIds } = await incidentWithDeletes(5);
    const body = { eventIds, idempotencyKey: 'incident-restore-privacy-midway' };
    const pid = await projectId();
    // Attempt A: two requests confirmed, the third saved but not confirmed (two commits fail: the
    // third request's commit and its one retry). A ends with 503 and three requests in the batch.
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { skip: 2 }, data: { failCommands: ['commitTransaction'], appName: APP, writeConcernError: WTIMEOUT } });
    const a = await account.post(`/incidents/${incident.id}/restore`, body);
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' });
    expectNotConfirmed(a);
    const byA = await RecoveryRequest.find({ project: pid }).lean();
    expect(byA).toHaveLength(3);
    expect(byA.every((r) => r.status === 'PENDING_APPROVAL')).toBe(true);

    // How many per-record privacy reads one new request makes, counted on a request of another
    // record: the same failpoint, set to only delay each read by 1 ms, counts them as it fires. That
    // route reads privacy once more to show the request in its answer; a batch does not.
    const spare = await products.create({ name: 'Spare', price: 1 }, admin);
    await products.update(spare._id, { price: 2 }, admin);
    await outbox.flush();
    const [spareEvent] = (await undo.getHistory({ resource: 'product', resourceId: String(spare._id) })).events;
    const preview = (await account.post('/recovery/preview', { eventId: spareEvent.id }).expect(200)).body.data;
    const eventsNs = `${mongoose.connection.db.databaseName}.events`;
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['distinct'], namespace: eventsNs, appName: APP, blockConnection: true, blockTimeMS: 1 } });
    await account.post('/recovery/requests', { eventId: spareEvent.id, expectedVersion: preview.currentVersion }).expect(201);
    const perRequest = (await fired()) - 1;
    expect(perRequest).toBeGreaterThan(0);

    // A person cancels one of A's requests: that one stays cancelled, with its key, whatever follows.
    const byPerson = byA[1];
    await account.post(`/recovery/requests/${byPerson.publicId}/cancel`).expect(200);

    // Attempt B, the same key: records 1-3 are found, record 4 is made by B, and the privacy check
    // of record 5 fails. B must cancel its own request for record 4 and nothing of A's.
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { skip: perRequest }, data: { failCommands: ['distinct'], namespace: eventsNs, appName: APP, errorCode: 2 } });
    const b = await account.post(`/incidents/${incident.id}/restore`, body);
    expect(await fired()).toBeGreaterThan(0);
    expect(b.status, JSON.stringify(b.body)).toBe(503);
    expect(b.body.error.code).toBe('PRIVACY_CHECK_UNAVAILABLE');
    const after = await RecoveryRequest.find({ project: pid, batchId: byA[0].batchId }).lean();
    expect(after).toHaveLength(4);
    const find = (r) => after.find((x) => String(x._id) === String(r._id));
    for (const r of [byA[0], byA[2]]) expect(find(r)).toMatchObject({ status: 'PENDING_APPROVAL', idempotencyKey: r.idempotencyKey });
    // The person's cancellation is untouched: same status, same key.
    expect(find(byPerson)).toMatchObject({ status: 'CANCELLED', idempotencyKey: byPerson.idempotencyKey });
    const byB = after.filter((r) => !byA.some((x) => String(x._id) === String(r._id)));
    expect(byB).toHaveLength(1);
    expect(byB[0].status).toBe('CANCELLED');
    expect(byB[0].activeKey).toBeUndefined();
    // Cancelled by UNDO for this attempt: its key is released, so a retry makes the record again.
    expect(byB[0].idempotencyKey).toBeUndefined();

    // With privacy back, the same key finishes the batch: A's two waiting requests, record 4 made
    // again, record 5 made now. Only the person's cancellation is reported as skipped.
    const c = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(c).toMatchObject({ batchId: byA[0].batchId, requested: 4 });
    expect(c.skipped).toEqual([expect.objectContaining({ code: 'RECOVERY_CANCELLED', recoveryId: byPerson.publicId })]);
    const final = await RecoveryRequest.find({ project: pid, batchId: byA[0].batchId }).lean();
    expect(final).toHaveLength(6);
    const waiting = final.filter((r) => r.status === 'PENDING_APPROVAL');
    expect(waiting).toHaveLength(4);
    expect(new Set(waiting.map((r) => r.resourceId)).size).toBe(4);
    expect(waiting.map((r) => String(r._id))).not.toContain(String(byB[0]._id));
    expect(waiting.some((r) => r.resourceId === byB[0].resourceId)).toBe(true);
    // Sent again once more: the same batch, nothing new.
    const d = (await account.post(`/incidents/${incident.id}/restore`, body).expect(201)).body.data;
    expect(d).toMatchObject({ batchId: byA[0].batchId, requested: 4 });
    expect(await RecoveryRequest.countDocuments({ project: pid, batchId: byA[0].batchId })).toBe(6);
  });

  failpointIt('without a key, a retry names the request and batch it found instead of hiding them', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post(`/incidents/${incident.id}/restore`, { eventIds }));
    const [saved] = await RecoveryRequest.find({ project: await projectId() }).lean();
    const retry = (await account.post(`/incidents/${incident.id}/restore`, { eventIds }).expect(201)).body.data;
    expect(retry.requested).toBe(2);
    expect(retry.skipped).toEqual([expect.objectContaining({ code: 'RECOVERY_IN_PROGRESS', recoveryId: saved.publicId, batchId: saved.batchId })]);
  });
});

describe('approval', () => {
  failpointIt('of a batch: the retry approves the rest, a further retry answers with zero counts, one audit entry each', async () => {
    const { incident, eventIds } = await incidentWithDeletes();
    const { batchId } = (await account.post(`/incidents/${incident.id}/restore`, { eventIds }).expect(201)).body.data;
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post(`/recovery/batches/${batchId}/approve`));
    // Not reported as "failed": the first approval was saved, and stops the loop.
    expect(await RecoveryRequest.countDocuments({ batchId, status: 'QUEUED' })).toBe(1);
    expect((await account.post(`/recovery/batches/${batchId}/approve`).expect(200)).body.data).toMatchObject({ approved: 2, conflicts: 0, failed: [] });
    expect((await account.post(`/recovery/batches/${batchId}/approve`).expect(200)).body.data).toEqual({ approved: 0, conflicts: 0, failed: [], alreadyHandled: 3 });
    const requests = await RecoveryRequest.find({ batchId }).lean();
    expect(requests.every((r) => r.status === 'QUEUED')).toBe(true);
    for (const r of requests) expect(await audits('recovery.approved', r.publicId)).toBe(1);
    expect((await other.post(`/recovery/batches/${batchId}/approve`)).status).toBe(404);
  });

  failpointIt('of one request: the audit entry is saved with it, and the retry neither approves nor audits again', async () => {
    const doc = await products.create({ name: 'Single', price: 5 }, admin);
    await products.update(doc._id, { price: 6 }, admin);
    await outbox.flush();
    const [event] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    const preview = (await account.post('/recovery/preview', { eventId: event.id }).expect(200)).body.data;
    const created = (await account.post('/recovery/requests', { eventId: event.id, expectedVersion: preview.currentVersion }).expect(201)).body.data;
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post(`/recovery/requests/${created.id}/approve`));
    expect((await RecoveryRequest.findOne({ publicId: created.id })).status).toBe('QUEUED');
    expect(await audits('recovery.approved', created.id)).toBe(1);
    expect((await account.post(`/recovery/requests/${created.id}/approve`).expect(409)).body.error.code).toBe('NOT_PENDING');
    expect(await audits('recovery.approved', created.id)).toBe(1);

    // Cancelling, the same way.
    const doc2 = await products.create({ name: 'Second', price: 7 }, admin);
    await products.update(doc2._id, { price: 8 }, admin);
    await outbox.flush();
    const [event2] = (await undo.getHistory({ resource: 'product', resourceId: String(doc2._id) })).events;
    const p2 = (await account.post('/recovery/preview', { eventId: event2.id }).expect(200)).body.data;
    const created2 = (await account.post('/recovery/requests', { eventId: event2.id, expectedVersion: p2.currentVersion }).expect(201)).body.data;
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post(`/recovery/requests/${created2.id}/cancel`));
    expect((await RecoveryRequest.findOne({ publicId: created2.id })).status).toBe('CANCELLED');
    expect((await account.post(`/recovery/requests/${created2.id}/cancel`).expect(409)).body.error.code).toBe('CANNOT_CANCEL');
    expect(await audits('recovery.cancelled', created2.id)).toBe(1);
  });
});

describe('follow-ups of a change that was not confirmed', () => {
  async function approvedRestore() {
    const doc = await products.create({ name: 'Lamp', price: 30 }, admin);
    await products.update(doc._id, { price: 1 }, admin);
    await outbox.flush();
    const [event] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    const preview = (await account.post('/recovery/preview', { eventId: event.id, fields: ['price'] }).expect(200)).body.data;
    const created = (await account.post('/recovery/requests', { eventId: event.id, fields: ['price'], expectedVersion: preview.currentVersion }).expect(201)).body.data;
    await account.post(`/recovery/requests/${created.id}/approve`).expect(200);
    return { doc, id: created.id };
  }
  const outcomeNotices = async (id) => Notification.countDocuments({ user: account.user._id, type: 'recovery.succeeded', link: `/app/recovery/${id}` });

  failpointIt('a finished restore keeps its audit entry and gets its notice once, from the queued follow-up', async () => {
    const { doc, id } = await approvedRestore();
    await commitsNotConfirmed();
    await expect(undo.runPendingRestores()).rejects.toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    expect(await fired()).toBe(2);
    const request = await RecoveryRequest.findOne({ publicId: id });
    expect(request.status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id)).price).toBe(30);
    expect(await audits('recovery.succeeded', id)).toBe(1);
    // The answer was not confirmed, so the notice was not sent then. It was queued with the change.
    expect(await outcomeNotices(id)).toBe(0);
    const followUp = await Job.findOne({ type: 'recovery.followUp', 'payload.recovery': String(request._id), 'payload.step': 'finished' }).lean();
    expect(followUp).toMatchObject({ status: 'queued', payload: { step: 'finished' } });
    expect(followUp.runAt.getTime()).toBeGreaterThan(Date.now());

    // The worker runs the follow-up when it is due: once, and a second run sends nothing more.
    await Job.updateOne({ _id: followUp._id }, { $set: { runAt: new Date() } });
    await waitFor(async () => (await Job.findById(followUp._id)).status === 'succeeded', { message: 'follow-up' });
    expect(await outcomeNotices(id)).toBe(1);
    expect(await runFollowUpJobs(request, 'finished')).toBe(1);
    expect(await outcomeNotices(id)).toBe(1);
    expect(await audits('recovery.succeeded', id)).toBe(1);
  });

  it('a confirmed finish notifies at once and closes its follow-up job', async () => {
    const { id } = await approvedRestore();
    await undo.runPendingRestores();
    expect(await outcomeNotices(id)).toBe(1);
    const request = await RecoveryRequest.findOne({ publicId: id });
    expect((await Job.findOne({ type: 'recovery.followUp', 'payload.recovery': String(request._id), 'payload.step': 'finished' })).status).toBe('succeeded');
    expect(await audits('recovery.succeeded', id)).toBe(1);
  });

  failpointIt('a request made with an API key and its idempotency key: retried, one request, one audit entry, one notice', async () => {
    const doc = await products.create({ name: 'Desk', price: 100 }, admin);
    await products.update(doc._id, { price: 2 }, admin);
    await outbox.flush();
    const [event] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    const preview = (await undo.http.request('POST', '/recovery/preview', { body: { eventId: event.id } })).data;
    const body = { eventId: event.id, expectedVersion: preview.currentVersion, idempotencyKey: 'api-restore-key-1' };
    await commitsNotConfirmed();
    await expect(undo.http.request('POST', '/recovery/requests', { body })).rejects.toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    const { data } = await undo.http.request('POST', '/recovery/requests', { body });
    const requests = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(requests).toHaveLength(1);
    expect(data.id).toBe(requests[0].publicId);
    expect(await audits('recovery.requested', data.id)).toBe(1);
    const notices = () => Notification.countDocuments({ user: account.user._id, type: 'recovery.requested', link: `/app/recovery/${data.id}` });
    expect(await notices()).toBe(0);
    expect(await runFollowUpJobs(requests[0], 'requested')).toBe(1);
    expect(await runFollowUpJobs(requests[0], 'requested')).toBe(1);
    expect(await notices()).toBe(1);
  });
});

describe('a restore request sent again by another API key', () => {
  const keyClient = async (scopes) => {
    const { data } = (await account.post(`/projects/${project.id}/credentials`, { name: `Key ${scopes.length}`, scopes }).expect(201)).body;
    return createClient(api, { id: project.id, credential: data }, { maxRetries: 0 });
  };
  async function changedEvent(name) {
    const doc = await products.create({ name, price: 50 }, admin);
    await products.update(doc._id, { price: 4 }, admin);
    await outbox.flush();
    return (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events[0];
  }

  it('approves nothing on another key\'s retry, though that key may approve directly', async () => {
    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);
    const requester = await keyClient(['history:read', 'restores:request']);
    const approver = await keyClient(['history:read', 'restores:request', 'restores:approve']);
    const event = await changedEvent('Shelf');
    const preview = (await requester.http.request('POST', '/recovery/preview', { body: { eventId: event.id } })).data;
    const body = { eventId: event.id, expectedVersion: preview.currentVersion, idempotencyKey: 'two-keys-restore-1' };
    const made = (await requester.http.request('POST', '/recovery/requests', { body })).data;
    expect(made.status).toBe('PENDING_APPROVAL');
    // The approving key sends the same request: it gets the request back, unapproved.
    const again = (await approver.http.request('POST', '/recovery/requests', { body })).data;
    expect(again).toMatchObject({ id: made.id, status: 'PENDING_APPROVAL' });
    expect(await audits('recovery.approved', made.id)).toBe(0);
    // Approving is its own step, with its own checks: the requesting key may not, the approving key may.
    await expect(requester.http.request('POST', `/recovery/requests/${made.id}/approve`)).rejects.toMatchObject({ status: 403 });
    expect((await approver.http.request('POST', `/recovery/requests/${made.id}/approve`)).data.status).toBe('QUEUED');
    expect(await audits('recovery.approved', made.id)).toBe(1);
  });

  failpointIt('the key that made it finishes its own approval on retry, once', async () => {
    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);
    const approver = await keyClient(['history:read', 'restores:request', 'restores:approve']);
    const event = await changedEvent('Bench');
    const preview = (await approver.http.request('POST', '/recovery/preview', { body: { eventId: event.id } })).data;
    const body = { eventId: event.id, expectedVersion: preview.currentVersion, idempotencyKey: 'own-key-restore-1' };
    await commitsNotConfirmed();
    await expect(approver.http.request('POST', '/recovery/requests', { body })).rejects.toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    const [saved] = await RecoveryRequest.find({ project: await projectId() }).lean();
    expect(saved.status).toBe('PENDING_APPROVAL');
    const retry = (await approver.http.request('POST', '/recovery/requests', { body })).data;
    expect(retry).toMatchObject({ id: saved.publicId, status: 'QUEUED' });
    expect((await approver.http.request('POST', '/recovery/requests', { body })).data.status).toBe('QUEUED');
    expect(await RecoveryRequest.countDocuments({ project: await projectId() })).toBe(1);
    expect(await audits('recovery.approved', saved.publicId)).toBe(1);
  });
});

describe('a late follow-up', () => {
  it('sends no notice for a project deleted meanwhile', async () => {
    const doc = await products.create({ name: 'Stool', price: 40 }, admin);
    await products.update(doc._id, { price: 3 }, admin);
    await outbox.flush();
    const [event] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    const preview = (await undo.http.request('POST', '/recovery/preview', { body: { eventId: event.id } })).data;
    const { data } = await undo.http.request('POST', '/recovery/requests', { body: { eventId: event.id, expectedVersion: preview.currentVersion } });
    await Notification.deleteMany({ link: `/app/recovery/${data.id}` });
    await Project.updateOne({ publicId: project.id }, { $set: { deletedAt: new Date() } });
    expect(await runFollowUpJobs(await RecoveryRequest.findOne({ publicId: data.id }), 'requested')).toBe(1);
    expect(await Notification.countDocuments({ link: `/app/recovery/${data.id}` })).toBe(0);
  });

  it('sends no approver notice for a request that was cancelled meanwhile', async () => {
    const doc = await products.create({ name: 'Chair', price: 40 }, admin);
    await products.update(doc._id, { price: 3 }, admin);
    await outbox.flush();
    const [event] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    const preview = (await undo.http.request('POST', '/recovery/preview', { body: { eventId: event.id } })).data;
    const { data } = await undo.http.request('POST', '/recovery/requests', { body: { eventId: event.id, expectedVersion: preview.currentVersion } });
    const notices = () => Notification.countDocuments({ user: account.user._id, type: 'recovery.requested', link: `/app/recovery/${data.id}` });
    expect(await notices()).toBe(1);
    await account.post(`/recovery/requests/${data.id}/cancel`).expect(200);
    await Notification.deleteMany({ link: `/app/recovery/${data.id}` });
    expect(await runFollowUpJobs(await RecoveryRequest.findOne({ publicId: data.id }), 'requested')).toBe(1);
    expect(await notices()).toBe(0);
  });
});

describe('project creation', () => {
  failpointIt('sent again with its key: one project, its rules and audit entry once, and its first key issued once', async () => {
    const body = { name: 'Retried shop', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-key-1' };
    const count = () => Project.countDocuments({ createdBy: account.user._id, name: 'Retried shop' });
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post('/projects', body));
    expect(await count()).toBe(1);
    const saved = await Project.findOne({ createdBy: account.user._id, name: 'Retried shop' });
    // Made in the same transaction, never shown: the answer did not arrive.
    expect(saved.firstKey.credentialId).toBeTruthy();
    expect(saved.firstKey.deliveredAt).toBeUndefined();
    const before = await ApiCredential.findOne({ project: saved._id });
    expect(await DetectionRule.countDocuments({ project: saved._id })).toBeGreaterThan(0);
    expect(await audits('project.created', saved.publicId)).toBe(1);

    // The first answer never arrived, so its secret was never shown: the retry gives the same key a
    // new secret, shown once.
    const retry = (await account.post('/projects', body).expect(201)).body.data;
    expect(retry).toMatchObject({ duplicate: true, project: { id: saved.publicId }, credential: { id: before.publicId, publicKey: before.publicKey, secretKey: expect.stringMatching(/^undo_sk_/) } });
    await createClient(api, { id: retry.project.id, credential: retry.credential }).ping();
    expect(await ApiCredential.countDocuments({ project: saved._id })).toBe(1);
    expect(await audits('credential.reissued', before.publicId)).toBe(1);
    const again = (await account.post('/projects', body).expect(201)).body.data;
    expect(again).toMatchObject({ duplicate: true, project: { id: saved.publicId }, credential: null, firstKey: 'SHOWN_BEFORE' });
    expect(await count()).toBe(1);
    expect(await audits('project.created', saved.publicId)).toBe(1);
    const rules = await DetectionRule.countDocuments({ project: saved._id });
    expect(rules).toBe((await DetectionRule.countDocuments({ project: await projectId() })));
  });

  failpointIt('a new secret that was not confirmed is replaced again, never shown twice', async () => {
    const body = { name: 'Twice retried', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-key-3' };
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post('/projects', body));
    // The retry's new secret is saved but not confirmed either.
    await commitsNotConfirmed();
    expectNotConfirmed(await account.post('/projects', body));
    expect(await fired()).toBe(2);
    const saved = await Project.findOne({ createdBy: account.user._id, name: 'Twice retried' });
    expect(saved.firstKey.deliveredAt).toBeUndefined();
    const retry = (await account.post('/projects', body).expect(201)).body.data;
    await createClient(api, { id: retry.project.id, credential: retry.credential }).ping();
    expect(await ApiCredential.countDocuments({ project: saved._id })).toBe(1);
    expect(await audits('credential.reissued', retry.credential.id)).toBe(2);
    expect((await account.post('/projects', body).expect(201)).body.data.credential).toBeNull();
  });

  failpointIt('when the "shown" mark is not confirmed, the secret is not shown, then or later', async () => {
    const body = { name: 'Mark unsure', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-key-4' };
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['findAndModify'], namespace: `${mongoose.connection.db.databaseName}.projects`, appName: APP, writeConcernError: WTIMEOUT } });
    const first = await account.post('/projects', body);
    expect(await fired()).toBe(1);
    expectNotConfirmed(first);
    expect(JSON.stringify(first.body)).not.toMatch(/undo_sk_/);
    const saved = await Project.findOne({ createdBy: account.user._id, name: 'Mark unsure' });
    expect(saved.firstKey.deliveredAt).toBeTruthy();
    // It may have gone out as far as the server knows: no secret, and the reason.
    expect((await account.post('/projects', body).expect(201)).body.data).toMatchObject({ credential: null, firstKey: 'SHOWN_BEFORE' });
  });

  failpointIt('a key that was used, or revoked, is not given a new secret', async () => {
    for (const [name, change, reason] of [['Used key', { lastUsedAt: new Date() }, 'SHOWN_BEFORE'], ['Revoked key', { status: 'revoked' }, 'UNAVAILABLE']]) {
      const body = { name, environment: 'development', integrationType: 'sdk', idempotencyKey: `project-create-${name.replace(' ', '-')}` };
      await commitsNotConfirmed();
      expectNotConfirmed(await account.post('/projects', body));
      const saved = await Project.findOne({ createdBy: account.user._id, name });
      const key = await ApiCredential.findOneAndUpdate({ project: saved._id }, { $set: change }, { returnDocument: 'after' }).select('+secretEncrypted');
      expect((await account.post('/projects', body).expect(201)).body.data).toMatchObject({ credential: null, firstKey: reason });
      const after = await ApiCredential.findById(key._id).select('+secretEncrypted');
      expect(after.secretEncrypted).toBe(key.secretEncrypted);
    }
  });

  it('two identical creations at once: one project, and one answer with a working secret', async () => {
    const body = { name: 'Same moment', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-key-5' };
    const answers = await Promise.all([account.post('/projects', body), account.post('/projects', body)]);
    expect(answers.map((a) => a.status)).toEqual([201, 201]);
    expect(await Project.countDocuments({ createdBy: account.user._id, name: 'Same moment' })).toBe(1);
    const withSecret = answers.filter((a) => a.body.data.credential?.secretKey);
    expect(withSecret).toHaveLength(1);
    expect(answers.find((a) => !a.body.data.credential).body.data.firstKey).toBe('SHOWN_BEFORE');
    const { data } = withSecret[0].body;
    await createClient(api, { id: data.project.id, credential: data.credential }).ping();
  });

  failpointIt('a retry that arrives while the first answer is being delivered: one usable secret, none shown twice', async () => {
    const body = { name: 'Raced delivery', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-race-delivery' };
    // The first creation's "shown" mark is held back for a moment, after its transaction committed.
    await idle();
    firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['findAndModify'], namespace: `${mongoose.connection.db.databaseName}.projects`, appName: APP, blockConnection: true, blockTimeMS: 1500 } });
    const original = account.post('/projects', body).then((r) => r);
    const saved = await waitFor(() => Project.findOne({ createdBy: account.user._id, name: 'Raced delivery', 'firstKey.credentialId': { $exists: true } }).lean(), { message: 'committed project' });
    expect(saved.firstKey.deliveredAt).toBeUndefined();
    // The retry runs while the first answer waits for its mark.
    const retry = await account.post('/projects', body).expect(201);
    const first = await original;
    expect(await fired()).toBe(1);
    expect(first.status).toBe(201);

    const answers = [first.body.data, retry.body.data];
    const secrets = answers.map((d) => d.credential?.secretKey).filter(Boolean);
    expect(secrets).toHaveLength(1);
    // The retry replaced the secret before the first answer's mark was written, so that mark found
    // its secret gone and the first answer carries none: the one secret shown is the current one.
    expect(retry.body.data.credential.secretKey).toBe(secrets[0]);
    expect(first.body.data).toMatchObject({ credential: null, firstKey: 'SHOWN_BEFORE' });
    expect(JSON.stringify(first.body)).not.toMatch(/undo_sk_/);
    await createClient(api, { id: saved.publicId, credential: retry.body.data.credential }).ping();
    expect(await ApiCredential.countDocuments({ project: saved._id })).toBe(1);
    // Delivered now: no answer shows a secret again.
    expect((await account.post('/projects', body).expect(201)).body.data).toMatchObject({ credential: null, firstKey: 'SHOWN_BEFORE' });
    await createClient(api, { id: saved.publicId, credential: retry.body.data.credential }).ping();
  });

  it.each([
    ['description', { description: 'Another description' }],
    ['environment', { environment: 'production' }],
    ['integration type', { integrationType: 'webhook' }],
    ['name', { name: 'Another name' }],
  ])('refuses the same key with another %s', async (_, change) => {
    const body = { name: 'Compared', description: 'First', environment: 'development', integrationType: 'sdk', idempotencyKey: `project-compare-${crypto.randomBytes(3).toString('hex')}` };
    await account.post('/projects', body).expect(201);
    expect((await account.post('/projects', { ...body, ...change }).expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    // The trimmed form of the same values is the same creation.
    expect((await account.post('/projects', { ...body, description: '  First  ' }).expect(201)).body.data.duplicate).toBe(true);
  });

  it('refuses the same key for another organization', async () => {
    await OrganizationMember.create({ organization: other.organization._id, user: account.user._id });
    const body = { name: 'Org bound', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-compare-org' };
    await account.post('/projects', body).expect(201);
    const res = await account.post('/projects', { ...body, organizationId: other.organization.publicId }).expect(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    await OrganizationMember.deleteOne({ organization: other.organization._id, user: account.user._id });
  });

  it('keeps creation without a key as it was, and a key to the person who used it', async () => {
    const plain = (await account.post('/projects', { name: 'Plain', environment: 'development', integrationType: 'sdk' }).expect(201)).body.data;
    expect(plain.duplicate).toBeUndefined();
    expect(plain.credential.secretKey).toMatch(/^undo_sk_/);
    const body = { name: 'Keyed', environment: 'development', integrationType: 'sdk', idempotencyKey: 'project-create-key-2' };
    const mine = (await account.post('/projects', body).expect(201)).body.data;
    // Another person's same key makes their own project: it never returns someone else's.
    const theirs = (await other.post('/projects', body).expect(201)).body.data;
    expect(theirs.project.id).not.toBe(mine.project.id);
    expect(theirs.duplicate).toBeUndefined();
    const refused = await account.post('/projects', { ...body, name: 'Other name' }).expect(409);
    expect(refused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});
