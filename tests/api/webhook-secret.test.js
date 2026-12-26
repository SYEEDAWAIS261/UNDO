// A webhook signing secret that UNDO cannot decrypt (an encryption key removed too early): nothing is
// sent, every attempt is recorded, the restore is retried and then fails with a clear reason.
// Every check reads what is stored in the database.
import crypto from 'node:crypto';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, Event, Job, Notification, RecoveryRequest, WebhookDelivery, WebhookEndpoint } from '../../apps/api/src/models/index.js';
import { createKeyRing, encryptSecret } from '../../apps/api/src/utils/crypto.js';
import { createAccount, createClient, createProject, startApi, waitFor } from './harness.js';

const MISSING_KEY = crypto.randomBytes(32).toString('hex'); // never configured in the test API
let api; let account; let server;
let received = 0;
const handlers = new Map(); // path → SDK webhook handler

beforeAll(async () => {
  api = await startApi();
  account = await createAccount(api);
  const app = express();
  app.post('/undo/:project', express.raw({ type: 'application/json' }), (req, res, next) => {
    received += 1;
    handlers.get(req.params.project)(req, res, next);
  });
  server = app.listen(0);
  await new Promise((r) => { server.once('listening', r); });
});
afterAll(async () => {
  server.close();
  await api.stop();
});

/** A webhook project whose application restores product prices, with one recorded change. */
async function setup(name) {
  const project = await createProject(account, { name, integrationType: 'webhook' });
  const url = `http://127.0.0.1:${server.address().port}/undo/${project.id}`;
  const { secret } = (await account.put(`/projects/${project.id}/webhook`, { url }).expect(200)).body.data;
  const record = { price: 2 };
  const undo = createClient(api, project, { webhookSecret: secret });
  undo.registerHandler('product', {
    async applyFields({ changes }) {
      if (changes.some((c) => record[c.field] !== c.expected.value)) return { status: 'conflict' };
      for (const c of changes) record[c.field] = c.value;
      return { status: 'applied', after: Object.fromEntries(changes.map((c) => [c.field, { exists: true, value: record[c.field] }])) };
    },
  });
  handlers.set(project.id, undo.webhookHandler());
  await undo.syncHandlers();
  const event = await undo.captureUpdate({ resource: 'product', resourceId: `p-${name}`, before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });
  const endpoint = await WebhookEndpoint.findOne({ url }).lean();
  return { project, secret, record, event, endpoint };
}
const makeUnreadable = ({ endpoint, secret }) => WebhookEndpoint.updateOne({ _id: endpoint._id }, { $set: { secretEncrypted: createKeyRing({ current: MISSING_KEY }).encrypt(secret, endpoint.publicId) } });
const makeReadable = ({ endpoint, secret }) => WebhookEndpoint.updateOne({ _id: endpoint._id }, { $set: { secretEncrypted: encryptSecret(secret, endpoint.publicId) } });

async function requestAndApprove(event) {
  const preview = (await account.post('/recovery/preview', { eventId: event.id, fields: ['price'] }).expect(200)).body.data;
  const created = (await account.post('/recovery/requests', { eventId: event.id, fields: ['price'], expectedVersion: preview.currentVersion }).expect(201)).body.data;
  await account.post(`/recovery/requests/${created.id}/approve`).expect(200);
  return RecoveryRequest.findOne({ publicId: created.id }).lean();
}
const jobFor = (request) => Job.findOne({ type: 'webhook.restore', 'payload.recovery': String(request._id) }).lean();
/** Waits for an attempt to end, then holds the retry back, so the state can be read undisturbed. */
async function afterAttempt(request, attempts) {
  const job = await waitFor(async () => {
    const j = await jobFor(request);
    return j?.attempts === attempts && j.status !== 'running' && j;
  }, { timeout: 10_000, message: `attempt ${attempts} to end` });
  await Job.updateOne({ _id: job._id, status: 'queued' }, { $set: { runAt: new Date(Date.now() + 3600_000) } });
  return job;
}
const runNext = (job, { asLast = false } = {}) => Job.updateOne({ _id: job._id }, { $set: { runAt: new Date(), ...(asLast ? { attempts: job.maxAttempts - 1 } : {}) } });

describe('a webhook signing secret that cannot be decrypted', () => {
  it('sends nothing, records each attempt, retries, then fails with WEBHOOK_SECRET_UNAVAILABLE', async () => {
    const s = await setup('unreadable');
    await makeUnreadable(s);
    const before = received;
    const request = await requestAndApprove(s.event);

    // ---- after the first attempt
    const job = await afterAttempt(request, 1);
    expect(job).toMatchObject({ status: 'queued', attempts: 1, maxAttempts: 8 });
    expect(job.runAt.getTime()).toBeGreaterThan(job.updatedAt.getTime()); // a retry was scheduled
    // A code and a fixed text (D9). The key's own code is kept in the timeline note below.
    expect(job.lastError).toBe("WEBHOOK_SECRET_UNAVAILABLE: UNDO could not read this webhook's signing secret. Nothing was sent");
    let stored = await RecoveryRequest.findById(request._id).lean();
    expect(stored.status).toBe('QUEUED');
    expect(stored.lease).toBeUndefined();
    expect(stored.timeline.at(-1)).toMatchObject({ status: 'QUEUED', note: "UNDO could not read this webhook's signing secret (KEY_NOT_CONFIGURED). Nothing was sent. Trying again" });
    let deliveries = await WebhookDelivery.find({ recovery: request._id }).lean();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ ok: false, attempt: 1, type: 'restore.requested', error: "UNDO could not read this webhook's signing secret (KEY_NOT_CONFIGURED). Nothing was sent" });
    expect(deliveries[0].httpStatus).toBeUndefined();
    expect((await WebhookEndpoint.findById(s.endpoint._id).lean()).lastDeliveryOk).toBe(false);
    expect(received).toBe(before);

    // ---- the last attempt
    await runNext(job, { asLast: true });
    stored = await waitFor(async () => {
      const r = await RecoveryRequest.findById(request._id).lean();
      return r.status === 'FAILED' && r;
    }, { timeout: 10_000, message: 'the restore to fail' });
    expect(stored.error).toEqual({
      code: 'WEBHOOK_SECRET_UNAVAILABLE',
      message: 'UNDO could not read the signing secret of this webhook, so nothing was sent and nothing was written. An administrator has to restore the missing encryption key. Then request the restore again',
    });
    expect(stored.finishedAt).toBeInstanceOf(Date);
    expect(stored.lease).toBeUndefined();
    expect(stored.activeKey).toBeUndefined();
    deliveries = await WebhookDelivery.find({ recovery: request._id }).sort({ attempt: 1 }).lean();
    expect(deliveries.map((d) => [d.attempt, d.ok])).toEqual([[1, false], [8, false]]);
    // The queue marks the job succeeded only after its handler has returned, which is after the
    // handler marked the restore FAILED, so the job's status is polled (bounded), not read once.
    const finishedJob = await waitFor(async () => {
      const j = await jobFor(request);
      return j?.status === 'succeeded' && j;
    }, { timeout: 10_000, message: 'the job to be marked succeeded' });
    expect(finishedJob.status).toBe('succeeded'); // the job did its work; the restore failed
    expect(await AuditLog.countDocuments({ action: 'recovery.failed', target: stored.publicId })).toBe(1);
    expect(await Notification.countDocuments({ link: { $regex: stored.publicId } })).toBeGreaterThan(0);
    expect(received).toBe(before);
    expect(s.record.price).toBe(2); // nothing was written

    // The record is free for a new restore request.
    const preview = (await account.post('/recovery/preview', { eventId: s.event.id, fields: ['price'] }).expect(200)).body.data;
    await account.post('/recovery/requests', { eventId: s.event.id, fields: ['price'], expectedVersion: preview.currentVersion }).expect(201);

    // Nothing stored or logged contains the secret or a key.
    const everything = JSON.stringify([stored, deliveries, await jobFor(request)]);
    for (const hidden of [s.secret, MISSING_KEY, '11'.repeat(32)]) expect(everything).not.toContain(hidden);
  }, 40_000);

  it('delivers on the next attempt once the secret can be read again', async () => {
    const s = await setup('recovers');
    await makeUnreadable(s);
    const request = await requestAndApprove(s.event);
    const job = await afterAttempt(request, 1);
    await makeReadable(s); // as when the administrator adds the missing key back
    const before = received;
    await runNext(job);
    const stored = await waitFor(async () => {
      const r = await RecoveryRequest.findById(request._id).lean();
      return r.status === 'SUCCEEDED' && r;
    }, { timeout: 10_000, message: 'the restore to succeed' });
    expect(received).toBe(before + 1);
    expect(s.record.price).toBe(1);
    expect(await Event.countDocuments({ publicId: stored.resultEventId, operation: 'RESTORE' })).toBe(1);
    expect((await WebhookDelivery.find({ recovery: request._id }).sort({ attempt: 1 }).lean()).map((d) => d.ok)).toEqual([false, true]);
  }, 40_000);

  it('answers a test webhook with ok: false and a clear reason instead of an error 500', async () => {
    const s = await setup('test-webhook');
    await makeUnreadable(s);
    const before = received;
    const res = await account.post(`/projects/${s.project.id}/webhook/test`).expect(200);
    expect(res.body.data).toEqual({ ok: false, error: "UNDO could not read this webhook's signing secret (KEY_NOT_CONFIGURED). Nothing was sent", resources: [] });
    const deliveries = await WebhookDelivery.find({ endpoint: s.endpoint._id, type: 'ping' }).lean();
    expect(deliveries).toEqual([expect.objectContaining({ ok: false, attempt: 1 })]);
    expect(received).toBe(before);
    for (const hidden of [s.secret, MISSING_KEY]) expect(JSON.stringify([res.body, deliveries])).not.toContain(hidden);
  });
});
