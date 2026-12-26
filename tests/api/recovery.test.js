// Restores run against a separate customer database through the real SDK and Mongoose adapter.
import express from 'express';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, sdk, shared, startApi, waitFor, tokenFrom, lastEmail } from './harness.js';
import { DetectionRule, Event, Incident, Project } from '../../apps/api/src/models/index.js';

let api; let customer; let Product; let account; let project; let undo; let products; let outbox;
const admin = { actor: { id: 'admin-1', name: 'Sara' } };
const laptop = () => ({ name: 'HP EliteBook 840 G8', price: 85000, stock: 10, description: 'Business laptop', specs: { ram: '16 GB', ssd: '512 GB' }, images: [{ url: '/a.jpg', alt: 'Front' }] });

beforeAll(async () => {
  api = await startApi();
  const uri = new URL(api.dbUri);
  uri.pathname += '_customer';
  customer = await mongoose.createConnection(uri.toString()).asPromise();
  Product = customer.model('Product', new mongoose.Schema({
    name: { type: String, required: true }, price: { type: Number, required: true, min: 0 }, stock: Number, description: String,
    sku: { type: String, unique: true, sparse: true }, specs: { ram: String, ssd: String, gpu: String },
    images: [{ url: String, alt: String }], costPrice: Number, releasedAt: Date,
  }, { timestamps: true }));
  await Product.init();
  account = await createAccount(api);
});
afterAll(async () => { await customer.dropDatabase(); await customer.close(); await api.stop(); });

function connect(p, options = {}) {
  const client = createClient(api, p, { ledger: sdk.createMongoLedger(customer), ...options });
  client.registerHandler('product', sdk.createMongooseHandler({ model: Product, label: 'Products' }));
  return client;
}
beforeEach(async () => {
  await Product.deleteMany({});
  await customer.collection('undo_outbox').deleteMany({});
  project = await createProject(account);
  undo = connect(project);
  await undo.syncHandlers();
  outbox = sdk.createMongoOutbox({ connection: customer, undo, logger: { warn() {}, error() {} } });
  products = sdk.createMongooseTracker({ undo, model: Product, resource: 'product', outbox, labelField: 'name' });
});

const key = (doc) => ({ resource: 'product', resourceId: String(doc._id) });
const latest = async (doc) => { await outbox.flush(); return (await undo.getHistory(key(doc))).events[0]; };
const preview = async (body, as = account) => (await as.post('/recovery/preview', body).expect(200)).body.data;
async function request(body, as = account) {
  const p = await preview(body, as);
  return as.post('/recovery/requests', { ...body, expectedVersion: p.currentVersion });
}
/** Request, approve, let the customer's worker apply it, and return the final state. */
async function restore(body) {
  const created = await request(body);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await account.post(`/recovery/requests/${created.body.data.id}/approve`).expect(200);
  await undo.runPendingRestores();
  return (await account.get(`/recovery/requests/${created.body.data.id}`).expect(200)).body.data;
}

describe('granular restore', () => {
  it('restores only the price and leaves every other field, including newer edits, alone', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 58000 }, admin);
    const priceEvent = await latest(doc);
    await products.update(doc._id, { description: 'Updated description', stock: 7 }, admin);
    await outbox.flush();

    const p = await preview({ eventId: priceEvent.id, fields: ['price'] });
    expect(p.items).toEqual([{ field: 'price', current: { exists: true, value: 58000 }, target: { exists: true, value: 85000 }, unchanged: false, newerChange: false, blocked: null }]);

    const result = await restore({ eventId: priceEvent.id, fields: ['price'] });
    expect(result.status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id)).toObject()).toMatchObject({ ...laptop(), price: 85000, description: 'Updated description', stock: 7 });

    const history = (await undo.getHistory(key(doc))).events;
    expect(history).toHaveLength(4);
    expect(history[0]).toMatchObject({ operation: 'RESTORE', version: 4, recoveryId: result.id, changes: [{ field: 'price', before: 58000, after: 85000 }], metadata: { restoredFromEvent: priceEvent.id } });
    expect(history.find((e) => e.id === priceEvent.id).changes).toEqual(priceEvent.changes);
  });

  it('restores several fields, nested fields, arrays and dates', async () => {
    const doc = await products.create({ ...laptop(), releasedAt: new Date('2024-05-01') }, admin);
    await products.update(doc._id, { price: 1, 'specs.ram': '8 GB', images: [], releasedAt: new Date('2030-01-01'), stock: 0 }, admin);
    const event = await latest(doc);
    const result = await restore({ eventId: event.id, fields: ['price', 'specs.ram', 'images', 'releasedAt'] });
    expect(result.status).toBe('SUCCEEDED');
    const live = await Product.findById(doc._id);
    expect(live).toMatchObject({ price: 85000, stock: 0 });
    expect(live.specs.toObject()).toEqual({ ram: '16 GB', ssd: '512 GB' });
    expect(live.images[0].alt).toBe('Front');
    expect(live.releasedAt).toEqual(new Date('2024-05-01'));
  });

  it('removes a field that did not exist before', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { 'specs.gpu': 'RTX' }, admin);
    expect((await restore({ eventId: (await latest(doc)).id })).status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id).lean()).specs).toEqual({ ram: '16 GB', ssd: '512 GB' });
  });

  it('can undo a restore, because a restore is an event too', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 58000 }, admin);
    await restore({ eventId: (await latest(doc)).id });
    await restore({ eventId: (await latest(doc)).id });
    expect((await Product.findById(doc._id)).price).toBe(58000);
  });
});

describe('full restore', () => {
  it('returns a whole record to an earlier version', async () => {
    const doc = await products.create(laptop(), admin);
    const created = await latest(doc);
    await products.update(doc._id, { price: 1, name: 'Wrong' }, admin);
    await products.update(doc._id, { stock: 0, 'specs.gpu': 'x' }, admin);
    await outbox.flush();
    const body = { eventId: created.id, mode: 'record', target: 'after' };
    expect((await preview(body)).newerChanges.sort()).toEqual(['name', 'price', 'specs.gpu', 'stock']);
    expect((await request(body)).body.error.code).toBe('NEWER_CHANGES');
    expect((await restore({ ...body, acknowledgeNewerChanges: true })).status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id)).toObject()).toMatchObject(laptop());
    expect((await Product.findById(doc._id)).specs.gpu).toBeUndefined();
  });

  it('recreates a deleted record with its original id', async () => {
    const doc = await products.create({ ...laptop(), sku: 'HP-840' }, admin);
    await products.update(doc._id, { price: 80000 }, admin);
    await products.delete(doc._id, admin);
    const event = await latest(doc);
    expect(event.operation).toBe('DELETE');
    expect(await preview({ eventId: event.id })).toMatchObject({ mode: 'recreate', currentlyDeleted: true });
    expect((await restore({ eventId: event.id })).status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id)).toObject()).toMatchObject({ ...laptop(), price: 80000, sku: 'HP-840' });
    expect((await latest(doc))).toMatchObject({ operation: 'RESTORE', version: 4 });
    // History continues normally afterwards.
    await products.update(doc._id, { price: 5 }, admin);
    expect((await undo.compareVersions({ ...key(doc), from: 2, to: 4 })).changes).toEqual([]);
  });

  it('refuses to recreate when a unique value is taken, or when the integration cannot', async () => {
    const doc = await products.create({ ...laptop(), sku: 'HP-1' }, admin);
    await products.delete(doc._id, admin);
    const event = await latest(doc);
    await Product.create({ ...laptop(), sku: 'HP-1' });
    expect((await restore({ eventId: event.id })).status).toBe('CONFLICT');
    await undo.http.request('PUT', '/integrations', { body: { resources: [{ resource: 'product', capabilities: { restoreFields: true, recreate: false } }] } });
    const res = await account.post('/recovery/preview', { eventId: event.id });
    expect(res.body.error.code).toBe('RECREATE_NOT_SUPPORTED');
  });
});

describe('conflicts', () => {
  it('flags a newer change of the same field and needs explicit confirmation', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 58000 }, admin);
    const event = await latest(doc);
    await products.update(doc._id, { price: 60000 }, admin);
    await outbox.flush();
    expect((await preview({ eventId: event.id })).newerChanges).toEqual(['price']);
    expect((await request({ eventId: event.id })).body.error.code).toBe('NEWER_CHANGES');
    expect((await restore({ eventId: event.id, acknowledgeNewerChanges: true })).status).toBe('SUCCEEDED');
  });

  it('rejects a request based on an outdated preview', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const event = await latest(doc);
    const { currentVersion } = await preview({ eventId: event.id });
    await products.update(doc._id, { stock: 1 }, admin);
    await outbox.flush();
    const res = await account.post('/recovery/requests', { eventId: event.id, expectedVersion: currentVersion }).expect(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('stops at approval when the field changed after the request', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const { id } = (await request({ eventId: (await latest(doc)).id })).body.data;
    await products.update(doc._id, { price: 2 }, admin);
    await outbox.flush();
    expect((await account.post(`/recovery/requests/${id}/approve`).expect(200)).body.data).toMatchObject({ status: 'CONFLICT', error: { code: 'RECORD_CHANGED' } });
    expect((await Product.findById(doc._id)).price).toBe(2);
  });

  it('never overwrites a live change UNDO was not told about, and learns from it', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 58000 }, admin);
    const event = await latest(doc);
    await Product.updateOne({ _id: doc._id }, { price: 61000 });
    const result = await restore({ eventId: event.id });
    expect(result).toMatchObject({ status: 'CONFLICT', error: { code: 'LIVE_VALUE_CHANGED' }, conflict: { fields: ['price'], current: { price: { exists: true, value: 61000 } } } });
    expect((await Product.findById(doc._id)).price).toBe(61000);
    // The observed value is now part of history, so the next preview is right.
    expect(await latest(doc)).toMatchObject({ source: 'observed', changes: [{ field: 'price', before: 58000, after: 61000 }] });
    expect((await preview({ eventId: event.id })).items[0].current.value).toBe(61000);
    expect((await restore({ eventId: event.id, acknowledgeNewerChanges: true })).status).toBe('SUCCEEDED');
    expect((await Product.findById(doc._id)).price).toBe(85000);
  });

  it('reports a record that was deleted outside UNDO', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const event = await latest(doc);
    await Product.deleteOne({ _id: doc._id });
    expect((await restore({ eventId: event.id })).error.code).toBe('RECORD_MISSING');
    expect(await latest(doc)).toMatchObject({ operation: 'DELETE', source: 'observed' });
  });

  it('does not write a partially excluded value', async () => {
    const { event } = await undo.captureUpdate({ resource: 'product', resourceId: 'x', before: { users: [{ n: 1, token: 'a' }] }, after: { users: [] }, status: 'COMMITTED' });
    const p = await preview({ eventId: event.id });
    expect(p).toMatchObject({ canRestore: false });
    expect(p.items[0].blocked).toMatch(/excluded/);
  });

  it('respects the customer\'s schema validation and protected fields', async () => {
    const doc = await products.create(laptop(), admin);
    await outbox.flush();
    const { event } = await undo.captureUpdate({ ...key(doc), before: { price: -5 }, after: { price: 85000 }, status: 'COMMITTED' });
    // A validation failure is reported by its code, never by the validator's message, which quotes values.
    const refused = await restore({ eventId: event.id });
    expect(refused).toMatchObject({ status: 'FAILED', error: { code: 'VALIDATION_FAILED' } });
    expect(JSON.stringify([refused.error, refused.timeline])).not.toContain('-5');
    expect((await Product.findById(doc._id)).price).toBe(85000);
    undo.registerHandler('product', sdk.createMongooseHandler({ model: Product, protectedFields: ['stock'] }));
    await products.update(doc._id, { stock: 1 }, admin);
    expect((await restore({ eventId: (await latest(doc)).id })).error.message).toMatch(/protected/);
    expect((await Product.findById(doc._id)).stock).toBe(1);
  });
});

describe('duplicates', () => {
  it('allows one unfinished restore per record and one result per approval', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const event = await latest(doc);
    const { id } = (await request({ eventId: event.id })).body.data;
    expect((await request({ eventId: event.id })).body.error).toMatchObject({ code: 'RECOVERY_IN_PROGRESS', details: { recoveryId: id } });
    const approvals = await Promise.all([1, 2, 3].map(() => account.post(`/recovery/requests/${id}/approve`)));
    expect(approvals.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    await Promise.all([undo.runPendingRestores(), undo.runPendingRestores()]);
    expect((await undo.getHistory(key(doc))).events.filter((e) => e.operation === 'RESTORE')).toHaveLength(1);
  });

  it('answers a repeated delivery from the ledger without writing again', async () => {
    const doc = await products.create(laptop(), admin);
    const instruction = { recoveryId: 'rec_test_1', ...key(doc), mode: 'fields', changes: [{ field: 'price', action: 'set', value: 5, expected: { exists: true, value: 85000 } }] };
    expect(await undo.registry.execute(instruction)).toMatchObject({ status: 'applied' });
    await Product.updateOne({ _id: doc._id }, { price: 85000 });
    expect(await undo.registry.execute(instruction)).toMatchObject({ status: 'applied', replayed: true });
    expect((await Product.findById(doc._id)).price).toBe(85000);
  });

  it('can be cancelled before it starts', async () => {
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const { id } = (await request({ eventId: (await latest(doc)).id })).body.data;
    await account.post(`/recovery/requests/${id}/cancel`).expect(200);
    expect(await undo.runPendingRestores()).toEqual([]);
    await account.post(`/recovery/requests/${id}/approve`).expect(409);
  });
});

describe('approval rules', () => {
  async function joinAs(role) {
    const person = await createAccount(api);
    await account.post(`/projects/${project.id}/members`, { email: person.email, role }).expect(201);
    await person.post('/invitations/accept', { token: tokenFrom(await lastEmail(person.email)) }).expect(200);
    return person;
  }

  it('lets members request and owners approve, and supports a second person', async () => {
    const member = await joinAs('member');
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const event = await latest(doc);
    const { id } = (await request({ eventId: event.id }, member)).body.data;
    await member.post(`/recovery/requests/${id}/approve`).expect(403);
    await account.post(`/recovery/requests/${id}/cancel`).expect(200);

    await account.patch(`/projects/${project.id}`, { approval: 'two_person' }).expect(200);
    const own = (await request({ eventId: event.id })).body.data.id;
    expect((await account.post(`/recovery/requests/${own}/approve`).expect(403)).body.error.code).toBe('SECOND_PERSON_REQUIRED');
  });

  it('never lets an API key approve unless the owner turned it on', async () => {
    // Approving needs a key made for it: the project's default key cannot approve (see scopes.test.js).
    const credential = (await account.post(`/projects/${project.id}/credentials`, { name: 'Automation', scopes: [...shared.SCOPE_PRESETS.developer, 'restores:approve'] }).expect(201)).body.data;
    const approver = connect({ ...project, credential });
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    const event = await latest(doc);
    const waiting = await approver.restore({ eventId: event.id });
    expect(waiting.status).toBe('PENDING_APPROVAL');
    await expect(approver.http.request('POST', `/recovery/requests/${waiting.id}/approve`, { body: {} })).rejects.toMatchObject({ code: 'API_APPROVAL_DISABLED' });
    expect((await Product.findById(doc._id)).price).toBe(1);
    await account.post(`/recovery/requests/${waiting.id}/cancel`).expect(200);

    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);
    expect((await approver.restore({ eventId: event.id })).status).toBe('QUEUED');
    await undo.runPendingRestores();
    expect((await Product.findById(doc._id)).price).toBe(85000);
  });
});

describe('verification of the customer\'s answer', () => {
  it('does not believe "applied" when the values are wrong', async () => {
    undo.registerHandler('product', { applyFields: async () => ({ status: 'applied', after: { price: { exists: true, value: 3 } } }) });
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 1 }, admin);
    expect(await restore({ eventId: (await latest(doc)).id })).toMatchObject({ status: 'FAILED', error: { code: 'VERIFICATION_FAILED' } });
    expect((await latest(doc)).operation).toBe('UPDATE');
  });
});

describe('webhook delivery', () => {
  let server; let behaviour; let received;
  async function setup() {
    project = await createProject(account, { integrationType: 'webhook' });
    received = [];
    behaviour = null;
    const app = express();
    let handler;
    app.post('/undo', express.raw({ type: 'application/json' }), (req, res, next) => {
      received.push({ body: req.body.toString(), headers: req.headers });
      if (behaviour) return behaviour(req, res, next, handler);
      return handler(req, res, next);
    });
    server = app.listen(0);
    await new Promise((r) => { server.once('listening', r); });
    const { secret } = (await account.put(`/projects/${project.id}/webhook`, { url: `http://127.0.0.1:${server.address().port}/undo` }).expect(200)).body.data;
    undo = connect(project, { webhookSecret: secret });
    handler = undo.webhookHandler();
    await undo.syncHandlers();
    outbox = sdk.createMongoOutbox({ connection: customer, undo });
    products = sdk.createMongooseTracker({ undo, model: Product, resource: 'product', outbox });
    const doc = await products.create(laptop(), admin);
    await products.update(doc._id, { price: 58000 }, admin);
    return { doc, event: await latest(doc), secret };
  }
  const approve = async (event) => {
    const { id } = (await request({ eventId: event.id })).body.data;
    await account.post(`/recovery/requests/${id}/approve`).expect(200);
    return id;
  };
  const finished = (id) => waitFor(async () => {
    const r = (await account.get(`/recovery/requests/${id}`)).body.data;
    return r.finishedAt && r;
  }, { message: 'restore to finish', timeout: 15000 });

  it('delivers a signed restore, verifies the signed answer and logs the delivery', async () => {
    const { doc, event, secret } = await setup();
    try {
      expect((await account.post(`/projects/${project.id}/webhook/test`).expect(200)).body.data).toMatchObject({ ok: true, resources: [{ resource: 'product' }] });
      const result = await finished(await approve(event));
      expect(result.status).toBe('SUCCEEDED');
      expect((await Product.findById(doc._id)).price).toBe(85000);
      const log = (await account.get(`/projects/${project.id}/webhook/deliveries`).expect(200)).body.data;
      expect(log.map((d) => [d.type, d.ok, d.httpStatus])).toEqual([['restore.requested', true, 200], ['ping', true, 200]]);

      const { body, headers } = received.at(-1);
      expect(() => sdk.verifyWebhook({ rawBody: body, headers, secret })).not.toThrow();
      expect(() => sdk.verifyWebhook({ rawBody: body.replace('85000', '1'), headers, secret })).toThrow(/signature/);
      expect(() => sdk.verifyWebhook({ rawBody: body, headers: { ...headers, 'x-undo-timestamp': '1000' }, secret })).toThrow(/timestamp/);
    } finally { server.close(); }
  });

  it('retries after a server error and applies the change once', async () => {
    const { doc, event } = await setup();
    try {
      let calls = 0;
      // The first call writes, then its answer is lost. The second must not write again.
      behaviour = async (req, res, next, handler) => {
        calls += 1;
        if (calls > 1) { handler(req, res, next); return; }
        await undo.registry.execute(JSON.parse(req.body).restore);
        res.status(503).end();
      };
      const result = await finished(await approve(event));
      expect(result).toMatchObject({ status: 'SUCCEEDED', attempts: 2 });
      expect((await Product.findById(doc._id)).price).toBe(85000);
      expect((await undo.getHistory(key(doc))).events.filter((e) => e.operation === 'RESTORE')).toHaveLength(1);
    } finally { server.close(); }
  });

  it('rejects an unsigned answer', async () => {
    const { event } = await setup();
    try {
      behaviour = (_req, res) => res.json({ status: 'applied', after: { price: { exists: true, value: 85000 } } });
      const result = await finished(await approve(event));
      expect(result).toMatchObject({ status: 'FAILED', error: { code: 'DELIVERY_FAILED' } });
      expect(result.error.message).toMatch(/not signed correctly/);
    } finally { server.close(); }
  });

  it('keeps no text of a signed answer that is not JSON (D9)', async () => {
    const { event, secret } = await setup();
    try {
      behaviour = (req, res) => {
        const body = 'S3CR3T-WEBHOOK-0101 is not JSON';
        const deliveryId = req.headers['x-undo-delivery'];
        const timestamp = String(Math.floor(Date.now() / 1000));
        res.set({ 'x-undo-timestamp': timestamp, 'x-undo-signature': shared.signWebhookResponse({ secret, deliveryId, timestamp, body }), 'content-type': 'application/json' }).send(body);
      };
      const id = await approve(event);
      const result = await finished(id);
      expect(result).toMatchObject({ status: 'FAILED', error: { code: 'DELIVERY_FAILED' } });
      const log = (await account.get(`/projects/${project.id}/webhook/deliveries`).expect(200)).text;
      expect(JSON.stringify(result) + log).not.toContain('S3CR3T');
    } finally { server.close(); }
  });
});

describe('outbox', () => {
  it('keeps changes while UNDO is unreachable and delivers them in order later', async () => {
    const offline = createClient(api, project, { baseUrl: 'http://127.0.0.1:1/api/v1', maxRetries: 0 });
    const box = sdk.createMongoOutbox({ connection: customer, undo: offline, logger: { warn() {}, error() {} } });
    const tracker = sdk.createMongooseTracker({ undo: offline, model: Product, resource: 'product', outbox: box });
    const doc = await tracker.create(laptop(), admin);
    await tracker.update(doc._id, { price: 1 }, admin);
    await box.flush();
    expect((await Product.findById(doc._id)).price).toBe(1);
    expect((await box.stats()).waiting).toBe(2);
    await customer.collection('undo_outbox').updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await outbox.flush();
    expect((await undo.getHistory(key(doc))).events.map((e) => [e.version, e.operation])).toEqual([[2, 'UPDATE'], [1, 'CREATE']]);
  });

  it('saves neither the write nor the history when the transaction fails', async () => {
    const doc = await products.create(laptop(), admin);
    await outbox.flush();
    await expect(products.update(doc._id, { price: -1 }, admin)).rejects.toThrow(/price/);
    await outbox.flush();
    expect((await Product.findById(doc._id)).price).toBe(85000);
    expect((await undo.getHistory(key(doc))).events).toHaveLength(1);
  });
});

describe('detection', () => {
  const rule = { name: 'Many deletions', operation: 'DELETE', threshold: 5, windowSeconds: 60, severity: 'critical' };
  const incidents = async () => (await account.get(`/incidents?projectId=${project.id}`).expect(200)).body.data;

  it('opens one incident for a mass deletion, changes no data, and restores all records after approval', async () => {
    await account.post(`/projects/${project.id}/rules`, rule).expect(201);
    const docs = [];
    for (let i = 0; i < 8; i += 1) docs.push(await products.create({ ...laptop(), name: `P${i}` }, admin));
    await products.deleteMany({}, admin);
    await outbox.flush();
    const [incident] = await waitFor(async () => { const l = await incidents(); return l[0]?.affectedCount === 8 && l; }, { message: 'incident' });
    expect(await incidents()).toHaveLength(1);
    expect(incident).toMatchObject({ title: 'Many deletions', severity: 'critical', status: 'open', rule: { threshold: 5 } });
    expect(await Product.countDocuments()).toBe(0);
    await waitFor(async () => (await account.get('/notifications').expect(200)).body.data.find((n) => n.link?.includes(incident.id)));

    const detail = (await account.get(`/incidents/${incident.id}`).expect(200)).body.data;
    expect(detail.events).toHaveLength(8);
    expect(detail.suggestions.some((s) => s.action === 'restore')).toBe(true);
    const batch = (await account.post(`/incidents/${incident.id}/restore`, { eventIds: detail.events.map((e) => e.id) }).expect(201)).body.data;
    expect(batch).toMatchObject({ requested: 8, skipped: [] });
    expect(await Product.countDocuments()).toBe(0);
    expect((await account.post(`/recovery/batches/${batch.batchId}/approve`).expect(200)).body.data.approved).toBe(8);
    await undo.runPendingRestores();
    expect((await Product.find().distinct('name')).sort()).toEqual(docs.map((d) => d.name).sort());

    for (const [action, status] of [['acknowledge', 'acknowledged'], ['investigate', 'investigating'], ['resolve', 'resolved'], ['dismiss', 'dismissed']]) {
      expect((await account.post(`/incidents/${incident.id}/${action}`, { note: 'ok' }).expect(200)).body.data.status).toBe(status);
    }
  });

  it('lists a record once when it changed several times, and undoes its latest change', async () => {
    await account.post(`/projects/${project.id}/rules`, { ...rule, name: 'Prices', operation: 'UPDATE', field: 'price', threshold: 2 }).expect(201);
    const docs = [];
    for (let i = 0; i < 3; i += 1) docs.push(await products.create({ ...laptop(), name: `P${i}` }, admin));
    await products.update(docs[0]._id, { price: 80000 }, admin);
    await products.updateMany({}, { price: 1 }, admin);
    await outbox.flush();
    const [incident] = await waitFor(async () => { const l = await incidents(); return l[0]?.affectedCount === 3 && l; });
    const { events } = (await account.get(`/incidents/${incident.id}`)).body.data;
    expect(events).toHaveLength(3);
    expect(events.find((e) => e.resourceLabel === 'P0')).toMatchObject({ changesInIncident: 2, changes: [{ before: 80000, after: 1 }] });
    expect((await account.post(`/incidents/${incident.id}/restore`, { eventIds: events.map((e) => e.id) }).expect(201)).body.data).toMatchObject({ requested: 3, skipped: [] });
  });

  it('restores only the watched field for a bulk price change', async () => {
    await account.post(`/projects/${project.id}/rules`, { ...rule, name: 'Prices', operation: 'UPDATE', field: 'price', threshold: 3 }).expect(201);
    for (let i = 0; i < 5; i += 1) await products.create({ ...laptop(), name: `P${i}` }, admin);
    await products.updateMany({}, { price: 1, stock: 3 }, admin);
    await outbox.flush();
    const [incident] = await waitFor(async () => { const l = await incidents(); return l[0]?.affectedCount === 5 && l; });
    const { events } = (await account.get(`/incidents/${incident.id}`)).body.data;
    const { batchId } = (await account.post(`/incidents/${incident.id}/restore`, { eventIds: events.map((e) => e.id) }).expect(201)).body.data;
    await account.post(`/recovery/batches/${batchId}/approve`).expect(200);
    await undo.runPendingRestores();
    expect(await Product.countDocuments({ price: 85000, stock: 3 })).toBe(5);
  });

  it('supports per-person and percentage rules, and stays quiet below the threshold', async () => {
    await account.post(`/projects/${project.id}/rules`, { ...rule, name: 'One person', operation: 'UPDATE', perActor: true, threshold: 3 }).expect(201);
    await account.post(`/projects/${project.id}/rules`, { ...rule, name: 'Share', operation: 'UPDATE', metric: 'percentage', threshold: 90 }).expect(201);
    const docs = [];
    for (let i = 0; i < 12; i += 1) docs.push(await products.create({ ...laptop(), name: `P${i}` }, admin));
    for (const [i, d] of docs.slice(0, 6).entries()) await products.update(d._id, { stock: 1 }, { actor: { id: i % 2 ? 'ali' : 'sara', name: i % 2 ? 'Ali' : 'Sara' } });
    await outbox.flush();
    await new Promise((r) => { setTimeout(r, 900); });
    expect(await incidents()).toEqual([]);
    for (const d of docs.slice(6, 8)) await products.update(d._id, { stock: 1 }, { actor: { id: 'ali', name: 'Ali' } });
    await outbox.flush();
    const [incident] = await waitFor(async () => { const l = await incidents(); return l.length && l; });
    expect(incident).toMatchObject({ title: 'One person', actor: { id: 'ali', name: 'Ali' }, affectedCount: 5 });
    expect(incident.description).toContain('by Ali');
  });

  it('accepts incidents from the SDK once per idempotency key', async () => {
    const body = { title: 'Checkout errors', severity: 'high', idempotencyKey: 'monitor-0001' };
    const a = await undo.createIncident(body);
    const b = await undo.createIncident(body);
    expect(b.id).toBe(a.id);
    const { _id } = await Project.findOne({ publicId: project.id });
    expect(await Incident.countDocuments({ project: _id })).toBe(1);
    expect(await DetectionRule.countDocuments({ project: _id })).toBe(2);
    expect(await Event.countDocuments({ project: _id })).toBe(0);
  });
});

it('shared package exposes the constants the API relies on', () => {
  expect(shared.OPERATIONS).toContain('RESTORE');
});
