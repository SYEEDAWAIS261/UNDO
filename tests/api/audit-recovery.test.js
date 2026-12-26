// Regression tests from the engineering audit: recovery, history and delivery.
import express from 'express';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, sdk, shared, startApi, waitFor } from './harness.js';
import { DetectionRule, Event, Job, Project, RecoveryRequest, UsageRecord } from '../../apps/api/src/models/index.js';
import { evaluateProject } from '../../apps/api/src/services/detection.service.js';
import { leaseRequest } from '../../apps/api/src/services/recovery.service.js';

let api; let customer; let Product; let account; let project; let undo;
const base = { resource: 'product', resourceId: 'p1' };
const quiet = { warn() {}, error() {}, debug() {} };

beforeAll(async () => {
  api = await startApi();
  const uri = new URL(api.dbUri);
  uri.pathname += '_customer';
  customer = await mongoose.createConnection(uri.toString()).asPromise();
  Product = customer.model('Product', new mongoose.Schema({ name: String, price: Number, stock: Number, costPrice: Number }));
  account = await createAccount(api);
});
afterAll(async () => { await customer.dropDatabase(); await customer.close(); await api.stop(); });
beforeEach(async () => {
  await Promise.all(['products', 'undo_outbox', 'undo_restore_ledger'].map((c) => customer.collection(c).deleteMany({})));
  project = await createProject(account);
  undo = createClient(api, project);
  undo.registerHandler('product', sdk.createMongooseHandler({ model: Product }));
  await undo.syncHandlers();
});

const currentState = async (key = base) => (await account.get(`/resources/${key.resource}/${key.resourceId}/history?projectId=${project.id}`).expect(200)).body.meta.record;
const update = (before, after, extra = {}) => undo.captureUpdate({ ...base, before, after, ...extra });
async function requestRestore(body, as = account) {
  const { currentVersion } = (await as.post('/recovery/preview', body).expect(200)).body.data;
  return (await as.post('/recovery/requests', { ...body, expectedVersion: currentVersion }).expect(201)).body.data;
}
const getRequest = async (id) => (await account.get(`/recovery/requests/${id}`).expect(200)).body.data;

describe('a change confirmed late', () => {
  it('does not move the known state back over a newer change', async () => {
    const older = await update({ price: 1, stock: 5 }, { price: 2, stock: 5 });
    const newer = await update({ price: 2, stock: 5 }, { price: 3, stock: 5 });
    await newer.commit();
    await older.commit();
    expect((await currentState()).state).toEqual({ price: 3, stock: 5 });
    expect((await undo.getHistory(base)).events).toHaveLength(2);
  });

  it('still applies fields that the newer change did not touch', async () => {
    const older = await update({ price: 1, stock: 5 }, { price: 2, stock: 9 });
    const newer = await update({ price: 2, stock: 9 }, { price: 3, stock: 9 });
    await newer.commit();
    await older.commit();
    expect((await currentState()).state).toEqual({ price: 3, stock: 9 });
  });

  it('does not bring a deleted record back to life', async () => {
    const older = await update({ price: 1 }, { price: 2 });
    await undo.captureDelete({ ...base, before: { price: 2 }, status: 'COMMITTED' });
    await older.commit();
    expect(await currentState()).toMatchObject({ deleted: true, state: { price: 2 } });
  });

  it('keeps older versions correct when they are rebuilt', async () => {
    await update({ price: 0 }, { price: 1 }, { status: 'COMMITTED' });
    const older = await update({ price: 1 }, { price: 2 });
    const newer = await update({ price: 2 }, { price: 3 });
    await newer.commit();
    await older.commit();
    expect((await undo.compareVersions({ ...base, from: 1, to: 3 })).changes).toEqual([{ field: 'price', before: 1, after: 3 }]);
  });

  it('does not hide a change that was recorded while a restore was finishing', async () => {
    const doc = await Product.create({ name: 'a', price: 58000 });
    const key = { resource: 'product', resourceId: String(doc._id) };
    const { id } = await undo.captureUpdate({ ...key, before: { price: 85000 }, after: { price: 58000 }, status: 'COMMITTED' });
    const request = await requestRestore({ eventId: id });
    await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
    const { data: [claimed] } = await undo.http.request('POST', '/integrations/restores/claim', { body: {} });
    const result = await undo.registry.execute(claimed);
    // The shop edits the price again before the result of the restore reaches UNDO.
    await undo.captureUpdate({ ...key, before: { price: 85000 }, after: { price: 90000 }, status: 'COMMITTED' });
    await undo.http.request('POST', `/integrations/restores/${claimed.recoveryId}/result`, { body: { leaseId: claimed.leaseId, result } });
    expect((await getRequest(request.id)).status).toBe('SUCCEEDED');
    expect((await currentState(key)).state).toEqual({ price: 90000 });
  });
});

describe('a deleted record', () => {
  it('comes back with everything the delete event showed, also fields UNDO had not seen before', async () => {
    const id = new mongoose.Types.ObjectId().toString();
    const key = { resource: 'product', resourceId: id };
    await undo.captureCreate({ ...key, after: { name: 'A', price: 1 }, status: 'COMMITTED' });
    const { id: eventId } = await undo.captureDelete({ ...key, before: { name: 'A', price: 1, stock: 7 }, status: 'COMMITTED' });
    const request = await requestRestore({ eventId });
    await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
    await undo.runPendingRestores();
    expect(await Product.findById(id).lean()).toMatchObject({ name: 'A', price: 1, stock: 7 });
  });
});

describe('restore results', () => {
  it('reports success when only the follow-up work failed, because the value was written', async () => {
    const doc = await Product.create({ name: 'a', price: 5 });
    undo.registerHandler('product', sdk.createMongooseHandler({ model: Product, afterRestore: async () => { throw new Error('cache offline'); } }));
    const key = { resource: 'product', resourceId: String(doc._id) };
    const { id } = await undo.captureUpdate({ ...key, before: { price: 1 }, after: { price: 5 }, status: 'COMMITTED' });
    const request = await requestRestore({ eventId: id });
    await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
    await undo.runPendingRestores();
    expect((await Product.findById(doc._id)).price).toBe(1);
    const done = await getRequest(request.id);
    expect(done.status).toBe('SUCCEEDED');
    // The warning is a fixed sentence: the hook's own error text never leaves the application.
    expect(JSON.stringify(done.timeline)).toContain('afterRestore step failed');
    expect(JSON.stringify(done)).not.toContain('cache offline');
  });

  it('reports success when the ledger cannot be saved after the write', async () => {
    const client = createClient(api, project, { ledger: { get: async () => null, save: async () => { throw new Error('disk full'); } } });
    client.registerHandler('product', { applyFields: async () => ({ status: 'applied', after: {} }) });
    expect(await client.registry.execute({ recoveryId: 'r', resource: 'product', resourceId: '1', mode: 'fields', changes: [] })).toMatchObject({ status: 'applied' });
  });

  it('keeps applying the other restores when one result cannot be delivered', async () => {
    const docs = await Product.create([{ price: 5 }, { price: 5 }, { price: 5 }]);
    for (const doc of docs) {
      const { id } = await undo.captureUpdate({ resource: 'product', resourceId: String(doc._id), before: { price: 1 }, after: { price: 5 }, status: 'COMMITTED' });
      const request = await requestRestore({ eventId: id });
      await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
    }
    const original = undo.http.request.bind(undo.http);
    let failed = false;
    undo.http.request = (method, path, options) => {
      if (path.endsWith('/result') && !failed) { failed = true; return Promise.reject(new sdk.UndoNetworkError('gone')); }
      return original(method, path, options);
    };
    await undo.runPendingRestores().catch(() => {});
    expect(await Product.countDocuments({ price: 1 })).toBe(3);
    expect(await RecoveryRequest.countDocuments({ status: 'SUCCEEDED', resourceId: { $in: docs.map((d) => String(d._id)) } })).toBe(2);
  });
});

describe('excluded fields', () => {
  it('are not restored from history recorded before they were excluded', async () => {
    const { id } = await undo.captureUpdate({ ...base, before: { price: 1, costPrice: 7 }, after: { price: 2, costPrice: 8 }, status: 'COMMITTED' });
    const deleted = await undo.captureDelete({ ...base, resourceId: 'p2', before: { price: 1, costPrice: 7 }, status: 'COMMITTED' });
    await account.patch(`/projects/${project.id}`, { excludedFields: ['costPrice'] }).expect(200);
    const fields = (await account.post('/recovery/preview', { eventId: id }).expect(200)).body.data;
    expect(fields.items.find((i) => i.field === 'costPrice').blocked).toBeTruthy();
    const recreate = (await account.post('/recovery/preview', { eventId: deleted.id }).expect(200)).body.data;
    expect(recreate.items.map((i) => i.field)).toEqual(['price']);
    expect(recreate.missingFields).toContain('costPrice');
  });
});

describe('outbox', () => {
  const box = (client = undo) => sdk.createMongoOutbox({ connection: customer, undo: client, logger: quiet });
  const change = (id, n, extra = {}) => ({ resource: 'product', resourceId: id, operation: 'UPDATE', before: { n }, after: { n: n + 1 }, ...extra });

  it('sets a change aside when UNDO can never accept it, and delivers the rest', async () => {
    const outbox = box();
    await outbox.add(change('a', 1));
    await outbox.add(change('x'.repeat(300), 1)); // longer than the API allows
    await outbox.add(change('b', 1));
    await outbox.flush();
    expect(await outbox.stats()).toMatchObject({ sent: 2, rejected: 1, waiting: 0 });
  });

  it('keeps changes waiting when the plan is used up, and sends them when there is room', async () => {
    const free = await createAccount(api, { plan: 'free' });
    const outbox = box(createClient(api, await createProject(free)));
    await outbox.add(change('q', 1));
    await outbox.flush();
    const usage = (events) => UsageRecord.updateOne({ organization: free.organization._id }, { events });
    await usage(10_000);
    await outbox.add(change('q', 2));
    await outbox.flush();
    expect(await outbox.stats()).toMatchObject({ sent: 1, waiting: 1, rejected: 0 });
    await usage(1);
    await customer.collection('undo_outbox').updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await outbox.flush();
    expect(await outbox.stats()).toMatchObject({ sent: 2, waiting: 0 });
  });

  it('delivers changes in the order they were made, also after an outage', async () => {
    const offline = box(createClient(api, project, { baseUrl: 'http://127.0.0.1:1/api/v1', maxRetries: 0 }));
    await offline.add(change('a', 1));
    await offline.flush(); // fails and schedules a retry
    const outbox = box();
    await outbox.add(change('a', 2));
    await outbox.flush();
    expect((await outbox.stats()).sent).toBe(0); // the newer change waits for the older one
    await customer.collection('undo_outbox').updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await outbox.flush();
    expect((await undo.getHistory({ resource: 'product', resourceId: 'a' })).events.map((e) => e.changes[0].after)).toEqual([3, 2]);
  });
});

describe('unconfirmed and failed changes', () => {
  it('are never counted as captured, recoverable or active', async () => {
    await update({ a: 1 }, { a: 2 }, { status: 'COMMITTED' });
    await (await update({ a: 2 }, { a: 3 })).fail({ reason: 'x' });
    await (await update({ a: 2 }, { a: 4 })).cancel();
    await update({ a: 2 }, { a: 5 });
    const dash = (await account.get(`/dashboard?projectId=${project.id}`)).body.data;
    expect(dash.totals).toMatchObject({ events: 1, recoverableChanges: 1 });
    const stats = (await account.get(`/usage/analytics?projectId=${project.id}`)).body.data;
    expect(stats.totals.events).toBe(1);
    expect(stats.daily.at(-1).events).toBe(1);
    expect(stats.operations).toEqual([{ operation: 'UPDATE', count: 1 }]);
    expect((await account.get(`/projects/${project.id}`)).body.data.stats.events).toBe(1);
  });

  it('cannot be restored or given a version', async () => {
    for (const settle of [null, 'fail', 'cancel']) {
      const captured = await update({ a: 1 }, { a: 2 }, { resourceId: `x-${settle}` });
      if (settle) await captured[settle]();
      expect((await undo.getEvent(captured.id)).version).toBeNull();
      expect((await account.post('/recovery/preview', { eventId: captured.id }).expect(422)).body.error.code).toBe('EVENT_NOT_COMMITTED');
    }
  });

  it('counts events that were stored even when the batch was interrupted', async () => {
    const events = [1, 2, 3].map((n) => ({ ...base, resourceId: `u${n}`, operation: 'UPDATE', before: { n }, after: { n: 0 }, status: 'COMMITTED', idempotencyKey: `usage-key-${n}` }));
    await undo.captureBatch(events);
    await undo.captureBatch(events); // a retry must not count twice
    const { _id } = await Project.findOne({ publicId: project.id });
    expect((await UsageRecord.findOne({ project: _id })).events).toBe(3);
  });
});

describe('webhook delivery', () => {
  async function setup(answer) {
    project = await createProject(account, { integrationType: 'webhook' });
    const app = express();
    let secret;
    app.post('/undo', express.raw({ type: 'application/json' }), (req, res) => answer(req, res, secret));
    const server = app.listen(0);
    await new Promise((r) => { server.once('listening', r); });
    secret = (await account.put(`/projects/${project.id}/webhook`, { url: `http://127.0.0.1:${server.address().port}/undo` }).expect(200)).body.data.secret;
    undo = createClient(api, project, { webhookSecret: secret });
    undo.registerHandler('product', { applyFields: async () => ({ status: 'applied' }) });
    await undo.syncHandlers();
    const { id } = await undo.captureUpdate({ ...base, before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });
    return { server, secret, request: await requestRestore({ eventId: id }) };
  }
  const signed = (req, secret, value) => {
    const body = JSON.stringify(value);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const deliveryId = req.headers['x-undo-delivery'];
    return [{ 'content-type': 'application/json', 'x-undo-delivery': deliveryId, 'x-undo-timestamp': timestamp, 'x-undo-signature': shared.signWebhookResponse({ secret, deliveryId, timestamp, body }) }, body];
  };
  const finished = (id) => waitFor(async () => { const r = await getRequest(id); return r.finishedAt && r; }, { timeout: 6000, message: 'the restore to finish' });

  it.each([null, 'ok', [], {}, { status: 5 }])('fails cleanly when a correctly signed answer is not a result: %j', async (value) => {
    const { server, request } = await setup((req, res, secret) => { const [headers, body] = signed(req, secret, value); res.set(headers).send(body); });
    try {
      await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
      expect(await finished(request.id)).toMatchObject({ status: 'FAILED' });
    } finally { server.close(); }
  });

  it('continues after a worker died in the middle of a delivery', async () => {
    const { server, request } = await setup((req, res, secret) => { const [headers, body] = signed(req, secret, { status: 'applied', after: { price: { exists: true, value: 1 } } }); res.set(headers).send(body); });
    try {
      // The state a crashed worker leaves: leased, with a job whose own lock has run out.
      const doc = await RecoveryRequest.findOneAndUpdate({ publicId: request.id }, { status: 'QUEUED', approvedAt: new Date() });
      await leaseRequest({ _id: doc._id });
      await Job.create({ type: 'webhook.restore', payload: { recovery: String(doc._id) }, status: 'running', attempts: 1, maxAttempts: 5, lockedUntil: new Date(Date.now() - 1000), lockToken: 'dead' });
      expect(await finished(request.id)).toMatchObject({ status: 'SUCCEEDED' });
    } finally { server.close(); }
  });

  it('approves and queues together, or not at all', async () => {
    const { server, request } = await setup((_req, res) => res.status(500).end());
    try {
      await Job.db.db.command({ collMod: Job.collection.name, validator: { type: { $ne: 'webhook.restore' } } });
      await account.post(`/recovery/requests/${request.id}/approve`).expect(500);
      expect((await getRequest(request.id)).status).toBe('PENDING_APPROVAL');
    } finally {
      await Job.db.db.command({ collMod: Job.collection.name, validator: {} });
      server.close();
    }
  });
});

describe('jobs', () => {
  it('gives up on a job that keeps killing its worker', async () => {
    const job = await Job.create({ type: 'detection.evaluate', payload: { project: '0'.repeat(24) }, status: 'running', attempts: 5, maxAttempts: 5, lockedUntil: new Date(Date.now() - 1000) });
    const after = await waitFor(async () => { const j = await Job.findById(job._id); return j.status !== 'running' && j; });
    expect(after).toMatchObject({ status: 'dead' });
  });
});

describe('detection after an outage of the worker', () => {
  it('still finds a burst that was followed by normal activity', async () => {
    await account.post(`/projects/${project.id}/rules`, { name: 'Burst', operation: 'DELETE', threshold: 3, windowSeconds: 60, severity: 'high' }).expect(201);
    const { _id } = await Project.findOne({ publicId: project.id });
    const remove = async (id, minutesAgo) => {
      const { id: eventId } = await undo.captureDelete({ resource: 'product', resourceId: id, before: { a: 1 } });
      await Event.collection.updateOne({ publicId: eventId }, { $set: { status: 'COMMITTED', committedAt: new Date(Date.now() - minutesAgo * 60_000) } });
    };
    for (let i = 0; i < 6; i += 1) await remove(`burst-${i}`, 10);
    await remove('normal', 0);
    // The worker last ran 20 minutes ago.
    await DetectionRule.updateMany({ project: _id }, { evaluatedThrough: new Date(Date.now() - 20 * 60_000) });
    await evaluateProject({ project: String(_id) });
    const incidents = (await account.get(`/incidents?projectId=${project.id}`)).body.data;
    expect(incidents.map((i) => [i.title, i.affectedCount])).toEqual([['Burst', 6]]);
    await evaluateProject({ project: String(_id) });
    expect((await account.get(`/incidents?projectId=${project.id}`)).body.data).toHaveLength(1);
  });
});

describe('a second mistake soon after an incident was closed', () => {
  it.each(['resolve', 'dismiss'])('opens a new incident after "%s" and leaves the closed one alone', async (action) => {
    await account.post(`/projects/${project.id}/rules`, { name: 'Prices', operation: 'UPDATE', field: 'price', threshold: 3, windowSeconds: 300, severity: 'high' }).expect(201);
    const { _id } = await Project.findOne({ publicId: project.id });
    const damage = (count, price) => undo.captureBatch(Array.from({ length: count }, (_, i) => (
      { resource: 'product', resourceId: `p${i}`, operation: 'UPDATE', before: { price }, after: { price: price + 1 }, status: 'COMMITTED' })));
    const list = async () => { await evaluateProject({ project: String(_id) }); return (await account.get(`/incidents?projectId=${project.id}`)).body.data; };

    await damage(5, 10);
    const [first] = await list();
    await account.post(`/incidents/${first.id}/${action}`, { note: 'done' }).expect(200);
    const closed = (await list())[0];
    expect(await list()).toHaveLength(1); // the same changes are not reported again

    await damage(2, 11); // below the limit on their own
    expect(await list()).toEqual([closed]);

    await damage(5, 12);
    const [second, old] = await list();
    expect(second).toMatchObject({ status: 'open', affectedCount: 5 });
    expect(old).toEqual(closed);
    await waitFor(async () => (await account.get('/notifications').expect(200)).body.data.find((n) => n.link?.includes(second.id)), { message: 'a notification' });
    const { events } = (await account.get(`/incidents/${second.id}`).expect(200)).body.data;
    expect(events).toHaveLength(5);
  });
});
