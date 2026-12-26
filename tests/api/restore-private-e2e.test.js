// End to end with the real SDK, Mongoose and both delivery paths: a field the application
// excludes is restored, verified by private check, and its value never reaches UNDO.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, sdk, startApi, waitFor } from './harness.js';
import { Event, RecoveryRequest, ResourceState, WebhookDelivery } from '../../apps/api/src/models/index.js';

const require = createRequire(import.meta.url);
const SECRET = 9917; // a cost price: a number is a value like any other
let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });

describe.each(['mongoose-8', 'mongoose'])('private restore on %s', (name) => {
  const mongoose = require(name);
  let connection; let Product; let account;
  beforeAll(async () => {
    account = await createAccount(api);
    const uri = new URL(api.dbUri);
    uri.pathname = `/undo_test_priv_${crypto.randomBytes(5).toString('hex')}`;
    connection = await mongoose.createConnection(uri.toString()).asPromise();
    Product = connection.model('Product', new mongoose.Schema({ name: String, price: Number, costPrice: Number, supplier: { name: String, secretNote: String } }, { toObject: { virtuals: true } }));
  });
  afterAll(async () => { await connection.dropDatabase(); await connection.close(); });

  async function scenario(project, undo) {
    undo.registerHandler('product', sdk.createMongooseHandler({ model: Product }));
    await undo.syncHandlers();
    const products = sdk.createMongooseTracker({ undo, model: Product, resource: 'product', labelField: 'name' });
    const doc = await products.create({ name: 'Desk', price: 100, costPrice: SECRET, supplier: { name: 's', secretNote: 'S3CR3T-NOTE' } });
    await products.update(doc._id, { price: 90, costPrice: 1 });
    const [update] = (await undo.getHistory({ resource: 'product', resourceId: String(doc._id) })).events;
    return { doc, update };
  }
  const everythingStored = async (projectId) => JSON.stringify([
    await Event.find({ project: projectId }).lean(), await ResourceState.find({ project: projectId }).lean(),
    await RecoveryRequest.find({ project: projectId }).lean(), await WebhookDelivery.find({}).lean(),
  ]);

  it('worker: restores the private value and proves it without sending it', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { excludeFields: ['costPrice', 'secretNote'] });
    const { doc, update } = await scenario(project, undo);
    // History never held the value, so the restore is of price only: costPrice is not offered.
    expect(update.changes.map((c) => c.field)).toEqual(['price']);
    const preview = (await account.post('/recovery/preview', { eventId: update.id, mode: 'record' }).expect(200)).body.data;
    const created = await account.post('/recovery/requests', { eventId: update.id, mode: 'record', expectedVersion: preview.currentVersion });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await account.post(`/recovery/requests/${created.body.data.id}/approve`).expect(200);
    await undo.runPendingRestores();
    const done = (await account.get(`/recovery/requests/${created.body.data.id}`).expect(200)).body.data;
    expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
    const stored = await Product.collection.findOne({ _id: doc._id });
    expect(stored).toMatchObject({ price: 100, costPrice: 1, supplier: { secretNote: 'S3CR3T-NOTE' } });
    const { _id } = await (await import('../../apps/api/src/models/index.js')).Project.findOne({ publicId: project.id });
    const all = await everythingStored(_id);
    expect(all).not.toContain(String(SECRET));
    expect(all).not.toContain('S3CR3T-NOTE');
  });

  it('webhook: the same restore, delivered and answered by the signed handler', async () => {
    const project = await createProject(account, { integrationType: 'webhook' });
    const app = express();
    let handler;
    app.post('/undo', express.raw({ type: 'application/json' }), (req, res, next) => handler(req, res, next));
    const server = app.listen(0);
    await new Promise((r) => { server.once('listening', r); });
    try {
      const { secret } = (await account.put(`/projects/${project.id}/webhook`, { url: `http://127.0.0.1:${server.address().port}/undo` }).expect(200)).body.data;
      const undo = createClient(api, project, { webhookSecret: secret, excludeFields: ['costPrice', 'secretNote'] });
      handler = undo.webhookHandler();
      const { doc, update } = await scenario(project, undo);
      const preview = (await account.post('/recovery/preview', { eventId: update.id, fields: ['price'] }).expect(200)).body.data;
      const { id } = (await account.post('/recovery/requests', { eventId: update.id, fields: ['price'], expectedVersion: preview.currentVersion }).expect(201)).body.data;
      await account.post(`/recovery/requests/${id}/approve`).expect(200);
      const done = await waitFor(async () => {
        const r = (await account.get(`/recovery/requests/${id}`)).body.data;
        return r.finishedAt && r;
      }, { message: 'webhook restore', timeout: 15000 });
      expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
      expect((await Product.collection.findOne({ _id: doc._id })).price).toBe(100);
      const all = await everythingStored((await (await import('../../apps/api/src/models/index.js')).Project.findOne({ publicId: project.id }))._id);
      expect(all).not.toContain('S3CR3T-NOTE');
      expect(all).not.toContain(`"costPrice":${SECRET}`);
    } finally { server.close(); }
  });

  it('restores a sibling of a private part and leaves the private part alone', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { excludeFields: ['secretNote'] });
    const { doc } = await scenario(project, undo);
    const key = { resource: 'product', resourceId: String(doc._id) };
    const ev = await createClient(api, project).captureUpdate({ ...key, before: { supplier: { name: 'old' } }, after: { supplier: { name: 's' } }, status: 'COMMITTED' });
    const preview = (await account.post('/recovery/preview', { eventId: ev.id, fields: ['supplier.name'] }).expect(200)).body.data;
    const { id } = (await account.post('/recovery/requests', { eventId: ev.id, fields: ['supplier.name'], expectedVersion: preview.currentVersion }).expect(201)).body.data;
    await account.post(`/recovery/requests/${id}/approve`).expect(200);
    await undo.runPendingRestores();
    expect((await account.get(`/recovery/requests/${id}`).expect(200)).body.data.status).toBe('SUCCEEDED');
    expect((await Product.collection.findOne({ _id: doc._id })).supplier).toEqual({ name: 'old', secretNote: 'S3CR3T-NOTE' });
  });

  it('refuses before writing a value that would erase a private part UNDO never held', async () => {
    const handler = sdk.createMongooseHandler({ model: Product });
    const doc = await Product.create({ name: 'Chair', supplier: { name: 'a', secretNote: 'S3CR3T-NOTE' } });
    const before = await Product.collection.findOne({ _id: doc._id });
    const restore = { resourceId: String(doc._id), accepts: { skippedFields: true, privateChecks: true }, changes: [{ field: 'supplier', action: 'set', value: { name: 'b' }, expected: { exists: true, value: { name: 'a' } } }] };
    // Excluded by the application...
    expect(await handler.applyFields(restore, { excludeFields: ['secretNote'] })).toMatchObject({ status: 'failed', code: 'WOULD_ERASE_PRIVATE_DATA', field: 'supplier.secretNote' });
    // ...or marked private by UNDO.
    expect(await handler.applyFields({ ...restore, privatePaths: ['supplier.secretNote'] }, {})).toMatchObject({ status: 'failed', code: 'WOULD_ERASE_PRIVATE_DATA' });
    expect(await Product.collection.findOne({ _id: doc._id })).toEqual(before);
  });
});
