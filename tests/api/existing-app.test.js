// Connects an application that was written without UNDO by using examples/adapter-template as it is,
// and works through the checks of its checklist. Runs against every Mongoose version since 6.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectUndo } from '../../examples/adapter-template/undo-adapter.js';
import { createAccount, createClient, createProject, sdk, startApi, waitFor } from './harness.js';

const require = createRequire(import.meta.url);
let api; let account;
beforeAll(async () => { api = await startApi(); account = await createAccount(api); });
afterAll(async () => { await api.stop(); });

describe.each(['mongoose-6', 'mongoose-7', 'mongoose-8', 'mongoose'])('an existing shop on %s', (name) => {
  const mongoose = require(name);
  const { Schema } = mongoose;
  let connection; let Product; let project; let adapter; let shop;

  beforeAll(async () => {
    const uri = new URL(api.dbUri);
    uri.pathname = `/undo_test_app_${crypto.randomBytes(5).toString('hex')}`;
    connection = await mongoose.createConnection(uri.toString()).asPromise();

    // ---- the shop's own code, with the things real schemas contain
    const schema = new Schema({
      title: { type: String, required: true },
      slug: String,
      price: { type: Number, min: 0 },
      discountPrice: Number,
      cost: Schema.Types.Decimal128,
      category: { type: Schema.Types.ObjectId, ref: 'Category' },
      specs: { type: Map, of: String },
      shipping: { weight: Number, size: { w: Number, h: Number } },
      variants: [{ sku: String, stock: Number }],
      releasedAt: Date,
      tags: [String],
    }, { timestamps: true });
    schema.pre('save', async function slugify() { // a hook that changes data while saving
      if (this.isModified('title')) this.slug = this.title.toLowerCase().replace(/\W+/g, '-');
      if (this.isModified('price')) this.discountPrice = Math.round(this.price * 0.9);
    });
    Product = connection.model('Product', schema);

    project = await createProject(account, { name });
    Object.assign(process.env, {
      UNDO_PROJECT_ID: project.id, UNDO_PUBLIC_KEY: project.credential.publicKey,
      UNDO_SECRET_KEY: project.credential.secretKey, UNDO_API_URL: api.baseUrl,
    });
    adapter = connectUndo({ connection, models: { Product } });
    await adapter.start();

    const app = express().use(express.json());
    app.use((req, res, next) => { req.user = { id: 'staff-7', name: 'Ada' }; next(); });
    const actor = (req) => ({ actor: req.user });
    app.post('/products', async (req, res) => { res.status(201).json(await adapter.products.create(req.body, actor(req))); });
    app.put('/products/:id', async (req, res) => { res.json(await adapter.products.update(req.params.id, req.body, actor(req))); });
    app.delete('/products/:id', async (req, res) => { res.json(await adapter.products.delete(req.params.id, actor(req))); });
    shop = request(app);
  });
  afterAll(async () => { await adapter.stop(); await connection.dropDatabase(); await connection.close(); });

  const category = '64b000000000000000000001';
  const full = {
    title: 'Ultra Monitor', price: 85000, cost: '61000.50', category, specs: { panel: 'IPS', ports: 'HDMI' },
    shipping: { weight: 5.2, size: { w: 60, h: 40 } }, variants: [{ sku: 'M-1', stock: 4 }, { sku: 'M-2', stock: 9 }],
    releasedAt: '2026-01-02T00:00:00.000Z', tags: ['new'],
  };
  const create = async () => (await shop.post('/products').send(full).expect(201)).body._id;
  const raw = (id) => Product.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
  const history = async (id, count) => waitFor(async () => {
    const { events } = await adapter.undo.getHistory({ resource: 'product', resourceId: id }).catch((e) => { if (e.status === 404) return { events: [] }; throw e; });
    // An event is visible for a moment before it is committed.
    return events.length >= count && events.every((e) => e.status === 'COMMITTED') && events;
  }, { message: `${count} events` });
  async function restore(event, fields, body = {}) {
    const choice = { eventId: event.id, ...(fields ? { fields } : {}), ...body };
    const preview = (await account.post('/recovery/preview', choice).expect(200)).body.data;
    const req = (await account.post('/recovery/requests', { ...choice, expectedVersion: preview.currentVersion }).expect(201)).body.data;
    if (req.status === 'PENDING_APPROVAL') await account.post(`/recovery/requests/${req.id}/approve`).expect(200);
    return waitFor(async () => {
      const { data } = (await account.get(`/recovery/requests/${req.id}`).expect(200)).body;
      return ['SUCCEEDED', 'FAILED', 'CONFLICT'].includes(data.status) && data;
    }, { timeout: 15_000, message: 'the restore' });
  }

  it('records what was stored, including what save hooks changed, and who did it', async () => {
    const id = await create();
    await shop.put(`/products/${id}`).send({ title: 'Better Monitor', price: 58000 }).expect(200);
    const [event] = await history(id, 2);
    expect(event.actor).toMatchObject({ id: 'staff-7', name: 'Ada' });
    expect(Object.fromEntries(event.changes.map((c) => [c.field, [c.before, c.after]]))).toEqual({
      title: ['Ultra Monitor', 'Better Monitor'], slug: ['ultra-monitor', 'better-monitor'],
      price: [85000, 58000], discountPrice: [76500, 52200],
    });
  });

  it('restores a price and leaves every other field exactly as it was', async () => {
    const id = await create();
    await shop.put(`/products/${id}`).send({ price: 58000, tags: ['sale'] }).expect(200);
    const before = await raw(id);
    const [event] = await history(id, 2);
    expect((await restore(event, ['price'])).status).toBe('SUCCEEDED');
    const after = await raw(id);
    expect(after.price).toBe(85000);
    expect({ ...after, price: 0, updatedAt: 0 }).toEqual({ ...before, price: 0, updatedAt: 0 });
  });

  it('restores nested values, lists, references, decimals and dates with their types', async () => {
    const id = await create();
    const before = await raw(id);
    await shop.put(`/products/${id}`).send({
      cost: '1.00', category: '64b000000000000000000002', specs: { panel: 'TN' }, shipping: { weight: 1, size: { w: 1, h: 1 } },
      variants: [{ sku: 'X', stock: 0 }], releasedAt: '2020-01-01T00:00:00.000Z', tags: [],
    }).expect(200);
    const [event] = await history(id, 2);
    const result = await restore(event);
    expect(result).toMatchObject({ status: 'SUCCEEDED' });
    const after = await raw(id);
    expect({ ...after, __v: 0, updatedAt: 0 }).toEqual({ ...before, __v: 0, updatedAt: 0 });
    expect(after.__v).toBeGreaterThan(before.__v); // a save in progress with the old list must fail
  });

  it('does not let a save that started before the restore write into the restored list', async () => {
    const id = await create();
    await shop.put(`/products/${id}`).send({ variants: [{ sku: 'X', stock: 0 }, { sku: 'Y', stock: 0 }] }).expect(200);
    const [event] = await history(id, 2);
    const stale = await Product.findById(id);
    stale.variants[0].stock = 99;
    stale.markModified('variants');
    stale.increment();
    expect((await restore(event, ['variants'])).status).toBe('SUCCEEDED');
    await expect(stale.save()).rejects.toThrow(/version|No matching document/i);
    expect((await raw(id)).variants.map((v) => v.stock)).toEqual([4, 9]);
  });

  it('works without a replica set: confirmed after the write, marked failed when the write fails', async () => {
    const tracker = sdk.createMongooseTracker({ undo: adapter.undo, model: Product, resource: 'product' }); // no outbox
    const { _id } = await tracker.create(full);
    await tracker.update(_id, { price: 1000 });
    const events = await history(String(_id), 4);
    expect(events.every((e) => e.status === 'COMMITTED')).toBe(true);
    const { record } = (await account.get(`/resources/product/${_id}/history?projectId=${project.id}`).expect(200)).body.meta;
    expect(record.state).toMatchObject({ price: 1000, discountPrice: 900, slug: 'ultra-monitor' });

    await expect(tracker.update(_id, { price: -5 })).rejects.toThrow(/price/);
    const [failed] = (await account.get(`/events?projectId=${project.id}&resourceId=${_id}&status=FAILED`).expect(200)).body.data;
    expect(failed).toMatchObject({ status: 'FAILED', resourceId: String(_id) });
    expect((await raw(String(_id))).price).toBe(1000);
  });

  it('refuses update operators instead of dropping them', async () => {
    const id = await create();
    await expect(adapter.products.update(id, { $inc: { price: 1 } })).rejects.toThrow(/\$inc/);
    expect((await raw(id)).price).toBe(85000);
  });

  it('can join a transaction of the application, and records nothing when that is rolled back', async () => {
    const order = async (fail) => {
      const id = await create();
      const session = await connection.startSession();
      await session.withTransaction(async () => {
        await Product.updateOne({ _id: id }, { $set: { price: 1 } }, { session });
        await adapter.outbox.add({ resource: 'product', resourceId: id, operation: 'UPDATE', before: { price: 85000 }, after: { price: 1 } }, { session });
        if (fail) throw new Error('payment refused');
      }).catch((e) => { if (!fail) throw e; });
      await session.endSession();
      return id;
    };
    expect(await history(await order(false), 2)).toHaveLength(2);
    const rolledBack = await order(true);
    await history(rolledBack, 1);
    await adapter.outbox.flush();
    expect(await history(rolledBack, 1)).toHaveLength(1);
  });

  it('delivers a change made while UNDO was down', async () => {
    const away = sdk.createMongoOutbox({ connection, undo: createClient(api, project, { baseUrl: 'http://127.0.0.1:1/api/v1', maxRetries: 0 }), collection: 'undo_outbox', logger: { warn() {} } });
    const { _id } = await sdk.createMongooseTracker({ undo: adapter.undo, model: Product, resource: 'product', outbox: { ...away, flush: async () => away.flush() } }).create(full);
    expect(await history(String(_id), 1)).toHaveLength(1); // the running relay finds it
  });

  it('stops when the value was changed directly in the database', async () => {
    const id = await create();
    await shop.put(`/products/${id}`).send({ price: 58000 }).expect(200);
    const [event] = await history(id, 2);
    await Product.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { price: 70000 } });
    expect((await restore(event, ['price'])).status).toBe('CONFLICT');
    expect((await raw(id)).price).toBe(70000);
  });

  it('brings a deleted product back with the same identifier and content', async () => {
    const id = await create();
    const before = await raw(id);
    await shop.delete(`/products/${id}`).expect(200);
    expect(await raw(id)).toBeNull();
    const [event] = await history(id, 2);
    const result = await restore(event);
    expect(result).toMatchObject({ status: 'SUCCEEDED' });
    const after = await raw(id);
    expect({ ...after, updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 }); // including __v
  });
});
