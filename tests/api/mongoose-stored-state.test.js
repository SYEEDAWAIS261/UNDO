// Stored data only: UNDO must see and restore what is in the database, never what a schema's
// virtuals, getters or transforms present. Runs against every Mongoose version since 6.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, sdk, startApi } from './harness.js';
import { Event, ResourceState } from '../../apps/api/src/models/index.js';
import { getState } from '../../apps/api/src/services/state.service.js';

const require = createRequire(import.meta.url);
let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });

describe.each(['mongoose-6', 'mongoose-7', 'mongoose-8', 'mongoose'])('stored state on %s', (name) => {
  const mongoose = require(name);
  const { Schema } = mongoose;
  let connection; let Product; let Priced; let Note; let project; let undo; let products; let warnings; let account;

  beforeAll(async () => {
    account = await createAccount(api); // one account per version: plans limit projects
    const uri = new URL(api.dbUri);
    uri.pathname = `/undo_test_stored_${crypto.randomBytes(5).toString('hex')}`;
    connection = await mongoose.createConnection(uri.toString()).asPromise();

    const image = new Schema({ url: String, alt: String });
    const profile = new Schema({ name: String });
    profile.virtual('internalId').get(function internalId() { return `p-${this.name}`; });
    const schema = new Schema({
      name: { type: String, required: true }, price: Number, discountPercentage: { type: Number, default: 0 },
      images: [image], profile, tags: [String],
    }, { timestamps: true, toObject: { virtuals: true }, toJSON: { virtuals: true } });
    schema.virtual('finalPrice').get(function finalPrice() { return this.price - (this.price * this.discountPercentage) / 100; });
    schema.virtual('checkedAt').get(() => Date.now()); // changes on every read
    Product = connection.model('Product', schema);

    // Prices stored in cents, shown in units by a getter.
    Priced = connection.model('Priced', new Schema({ name: String, price: { type: Number, get: (v) => (v == null ? v : v / 100) } }, { toObject: { getters: true } }));

    // A transform that hides a field from toObject().
    const noteSchema = new Schema({ title: String, internalNote: String }, { toObject: { transform: (_doc, ret) => { delete ret.internalNote; return ret; } } });
    Note = connection.model('Note', noteSchema);
  });
  afterAll(async () => { await connection.dropDatabase(); await connection.close(); });

  beforeEach(async () => {
    await Promise.all([Product.deleteMany({}), Priced.deleteMany({}), Note.deleteMany({})]);
    warnings = [];
    project = await createProject(account, { name });
    undo = createClient(api, project, { logger: { debug() {}, info() {}, warn: (m) => warnings.push(m), error() {} } });
    undo.registerHandler('product', sdk.createMongooseHandler({ model: Product }));
    undo.registerHandler('priced', sdk.createMongooseHandler({ model: Priced }));
    await undo.syncHandlers();
    products = sdk.createMongooseTracker({ undo, model: Product, resource: 'product', labelField: 'name' });
  });

  const key = (id, resource = 'product') => ({ resource, resourceId: String(id) });
  const history = async (id, resource) => (await undo.getHistory(key(id, resource))).events;
  const raw = (model, id) => model.collection.findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
  async function restore(body) {
    const pr = await account.post('/recovery/preview', body);
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    const p = pr.body.data;
    const created = await account.post('/recovery/requests', { ...body, expectedVersion: p.currentVersion });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await account.post(`/recovery/requests/${created.body.data.id}/approve`).expect(200);
    await undo.runPendingRestores();
    return (await account.get(`/recovery/requests/${created.body.data.id}`).expect(200)).body.data;
  }
  const hashes = async (resourceId) => (await Event.find({ resourceId }).select('+payloadHash payload').lean())
    .map((e) => ({ id: String(e._id), hash: e.payloadHash, bytes: Buffer.from(e.payload.data.buffer || e.payload.data).toString('base64') }));

  it('records stored keys only: no virtuals, no ids of subdocuments, no getter values, no transform', async () => {
    const doc = await products.create({ name: 'Headset', price: 300, images: [{ url: 'a.webp' }], profile: { name: 'x' } });
    await products.update(doc._id, { discountPercentage: 10 });
    const [update, create] = await history(doc._id);
    expect(Object.keys(create.changes.map((c) => c.field).reduce((o, f) => ({ ...o, [f]: 1 }), {})).sort())
      .toEqual(['createdAt', 'discountPercentage', 'images', 'name', 'price', 'profile', 'tags']);
    const images = create.changes.find((c) => c.field === 'images').after;
    expect(Object.keys(images[0]).sort()).toEqual(['_id', 'url']);
    expect(create.changes.find((c) => c.field === 'profile').after).not.toHaveProperty('internalId');
    // Only the stored field changed: the virtual that depends on it is not history.
    expect(update.changes.map((c) => c.field)).toEqual(['discountPercentage']);

    const priced = sdk.createMongooseTracker({ undo, model: Priced, resource: 'priced' });
    const p = await priced.create({ name: 'Cable', price: 29900 });
    expect((await history(p._id, 'priced'))[0].changes.find((c) => c.field === 'price').after).toBe(29900);

    const notes = sdk.createMongooseTracker({ undo, model: Note, resource: 'note' });
    const n = await notes.create({ title: 't', internalNote: 'stored' });
    expect((await history(n._id, 'note'))[0].changes.map((c) => c.field)).toContain('internalNote');
    sdk.createMongooseTracker({ undo, model: Note, resource: 'note' });
    expect(warnings.filter((w) => w.includes('toObject transform'))).toHaveLength(1);
  });

  it('records nothing when a save would change only a value the schema calculates', async () => {
    const doc = await products.create({ name: 'Mouse', price: 50 });
    await new Promise((r) => { setTimeout(r, 5); }); // checkedAt is different now
    await products.update(doc._id, { price: 50 });
    expect(await history(doc._id)).toHaveLength(1);
  });

  it('also ignores a global toObject setting', async () => {
    mongoose.set('toObject', { virtuals: true, getters: true });
    try {
      const doc = await products.create({ name: 'Pad', price: 9 });
      const fields = (await history(doc._id))[0].changes.map((c) => c.field);
      expect(fields).not.toContain('finalPrice');
      expect(fields).not.toContain('id');
    } finally { mongoose.set('toObject', undefined); }
  });

  it('restores a getter field with its stored value and recreates such a record', async () => {
    const priced = sdk.createMongooseTracker({ undo, model: Priced, resource: 'priced' });
    const p = await priced.create({ name: 'Cable', price: 29900 });
    await priced.update(p._id, { price: 10000 });
    const [update] = await history(p._id, 'priced');
    expect(await restore({ eventId: update.id, fields: ['price'] })).toMatchObject({ status: 'SUCCEEDED' });
    expect((await raw(Priced, p._id)).price).toBe(29900);
    await priced.delete(p._id);
    const [deleted] = await history(p._id, 'priced');
    expect(await restore({ eventId: deleted.id })).toMatchObject({ status: 'SUCCEEDED' });
    expect((await raw(Priced, p._id)).price).toBe(29900);
  });

  // ---- history written by an older SDK, with calculated values in it
  async function legacyDeleted() {
    const id = new mongoose.Types.ObjectId();
    const before = {
      name: 'Legacy', price: 299, discountPercentage: 0, tags: [], finalPrice: 299, id: String(id), checkedAt: 1,
      images: [{ _id: String(new mongoose.Types.ObjectId()), url: 'a.webp', id: 'x' }, { _id: String(new mongoose.Types.ObjectId()), url: 'b.webp', id: 'y' }],
    };
    await undo.captureCreate({ resource: 'product', resourceId: String(id), after: before, status: 'COMMITTED' });
    await undo.captureDelete({ resource: 'product', resourceId: String(id), before, status: 'COMMITTED' });
    return { id, before };
  }

  it('S13 recreates from legacy history: calculated keys skipped, nowhere stored, history untouched', async () => {
    const { id } = await legacyDeleted();
    const before = await hashes(String(id));
    const [deleted] = await history(id);
    const result = await restore({ eventId: deleted.id });
    expect(result.status).toBe('SUCCEEDED');
    expect(result.skippedFields.map((s) => s.field).sort()).toEqual(['checkedAt', 'finalPrice', 'id', 'images[].id']);
    expect(result.timeline.at(-1).note).toMatch(/Restored and verified, except 4 fields that were skipped/);
    const stored = await raw(Product, id);
    expect(stored).not.toHaveProperty('finalPrice');
    expect(stored).not.toHaveProperty('id');
    expect(stored).not.toHaveProperty('checkedAt');
    expect(stored.images.every((i) => !('id' in i))).toBe(true);
    expect(stored.images.map((i) => i.url)).toEqual(['a.webp', 'b.webp']);
    expect(stored.price).toBe(299);
    const [restoreEvent] = await history(id);
    expect(restoreEvent.operation).toBe('RESTORE');
    expect(JSON.stringify(restoreEvent.changes)).not.toMatch(/finalPrice|"id"|checkedAt/);
    const state = (await getState({ project: (await ResourceState.findOne({ resourceId: String(id) })).project, resource: 'product', resourceId: String(id) })).state;
    expect(state).not.toHaveProperty('finalPrice');
    expect(state).not.toHaveProperty('id');
    expect(state.images.every((i) => !('id' in i))).toBe(true);
    // The state UNDO knows is what the database holds, for every field it records.
    const dbState = { ...stored, _id: undefined, __v: undefined, updatedAt: undefined };
    for (const [field, value] of Object.entries(state)) expect(JSON.parse(JSON.stringify(dbState[field])), field).toEqual(value);
    expect((await hashes(String(id))).filter((h) => before.some((b) => b.id === h.id))).toEqual(before);
  });

  it('S1/A1 restores a list with calculated ids in history, writing the stored values only', async () => {
    const doc = await products.create({ name: 'Mixed', price: 10, images: [{ url: 'one' }] });
    const stored = await raw(Product, doc._id);
    const legacy = stored.images.map((i) => ({ _id: String(i._id), url: 'old', id: String(i._id) }));
    await undo.captureUpdate({ ...key(doc._id), before: { images: legacy, price: 5, finalPrice: 5 }, after: { images: stored.images.map((i) => ({ _id: String(i._id), url: 'one' })), price: 10, finalPrice: 10 }, status: 'COMMITTED' });
    const [legacyEvent] = await history(doc._id);
    const result = await restore({ eventId: legacyEvent.id, fields: ['images', 'price', 'finalPrice'] });
    expect(result).toMatchObject({ status: 'SUCCEEDED' });
    expect(result.skippedFields.map((s) => s.field).sort()).toEqual(['finalPrice', 'images[].id']);
    const after = await raw(Product, doc._id);
    expect(after.images.map((i) => i.url)).toEqual(['old']);
    expect(after.images[0]).not.toHaveProperty('id');
    expect(after.price).toBe(5);
    expect(after).not.toHaveProperty('finalPrice');
  });

  it('NOTHING_RESTORED when every requested field is calculated, and nothing is written', async () => {
    const doc = await products.create({ name: 'Only virtual', price: 10 });
    await undo.captureUpdate({ ...key(doc._id), before: { finalPrice: 1 }, after: { finalPrice: 10 }, status: 'COMMITTED' });
    const before = await raw(Product, doc._id);
    const [event] = await history(doc._id);
    expect(await restore({ eventId: event.id, fields: ['finalPrice'] })).toMatchObject({ status: 'FAILED', error: { code: 'NOTHING_RESTORED' } });
    expect(await raw(Product, doc._id)).toEqual(before);
  });

  it('fails on a field that is not in the schema, writing nothing (D1)', async () => {
    const doc = await products.create({ name: 'Unknown', price: 10 });
    await undo.captureUpdate({ ...key(doc._id), before: { colour: 'red' }, after: { colour: 'blue' }, status: 'COMMITTED' });
    await Product.collection.updateOne({ _id: doc._id }, { $set: { colour: 'blue' } }); // live value matches, so only the schema can refuse
    const before = await raw(Product, doc._id);
    const [event] = await history(doc._id);
    const out = await restore({ eventId: event.id, fields: ['colour'] });
    expect(out, JSON.stringify({ s: out.status, e: out.error, sk: out.skippedFields })).toMatchObject({ status: 'FAILED', error: { code: 'NOT_IN_SCHEMA' } });
    expect(await raw(Product, doc._id)).toEqual(before);
  });

  it('refuses before writing when the server does not accept skipped fields (an older server)', async () => {
    const handler = sdk.createMongooseHandler({ model: Product });
    const doc = await products.create({ name: 'Old server', price: 10 });
    const before = await raw(Product, doc._id);
    const out = await handler.applyFields({ resourceId: String(doc._id), changes: [{ field: 'price', action: 'set', value: 5, expected: { exists: true, value: 10 } }, { field: 'finalPrice', action: 'set', value: 5, expected: { exists: true, value: 10 } }] });
    expect(out).toMatchObject({ status: 'failed', code: 'SKIP_NOT_SUPPORTED' });
    expect(await raw(Product, doc._id)).toEqual(before);
  });

  it('A3 refuses before writing when a calculated part is stored inside the value to restore', async () => {
    const doc = await products.create({ name: 'Stray', price: 10, images: [{ url: 'u' }] });
    const stored = await raw(Product, doc._id);
    await Product.collection.updateOne({ _id: doc._id }, { $set: { 'images.0.id': 'stray' } }); // an earlier buggy restore
    const before = await raw(Product, doc._id);
    const handler = sdk.createMongooseHandler({ model: Product });
    const value = [{ _id: String(stored.images[0]._id), url: 'v', id: 'x' }];
    const current = [{ _id: String(stored.images[0]._id), url: 'u', id: 'stray' }];
    const out = await handler.applyFields({ resourceId: String(doc._id), accepts: { skippedFields: true }, changes: [{ field: 'images', action: 'set', value, expected: { exists: true, value: current } }] });
    expect(out).toMatchObject({ status: 'failed', code: 'CALCULATED_STORED', field: 'images[].id' });
    expect(await raw(Product, doc._id)).toEqual(before);
  });

  it('A4/S5 still finds a conflict in the stored part of a list while calculated ids are skipped', async () => {
    const doc = await products.create({ name: 'Conflict', price: 10, images: [{ url: 'u', alt: 'a' }] });
    const id = String((await raw(Product, doc._id)).images[0]._id);
    await Product.collection.updateOne({ _id: doc._id }, { $set: { 'images.0.alt': 'changed' } });
    const before = await raw(Product, doc._id);
    const handler = sdk.createMongooseHandler({ model: Product });
    const out = await handler.applyFields({
      resourceId: String(doc._id), accepts: { skippedFields: true },
      changes: [{ field: 'images', action: 'set', value: [{ _id: id, url: 'old', alt: 'a', id: 'x' }], expected: { exists: true, value: [{ _id: id, url: 'u', alt: 'a', id: 'x' }] } }],
    });
    expect(out).toMatchObject({ status: 'conflict', conflicts: ['images'] });
    expect(await raw(Product, doc._id)).toEqual(before);
  });

  it('U1/U3 reports raw stored values of a skipped field, read before and after, and never writes it', async () => {
    const doc = await products.create({ name: 'Unchanged', price: 10 });
    await Product.collection.updateOne({ _id: doc._id }, { $set: { finalPrice: 777 } }); // stored by an earlier bug
    const handler = sdk.createMongooseHandler({ model: Product });
    const calls = [];
    const original = Product.collection.updateOne.bind(Product.collection);
    Product.collection.updateOne = (filter, update, ...rest) => { calls.push(update); return original(filter, update, ...rest); };
    try {
      const out = await handler.applyFields({ resourceId: String(doc._id), accepts: { skippedFields: true }, changes: [
        { field: 'price', action: 'set', value: 5, expected: { exists: true, value: 10 } },
        { field: 'finalPrice', action: 'set', value: 1, expected: { exists: true, value: 777 } },
      ] });
      expect(out.status).toBe('applied');
      expect(out.before.finalPrice).toEqual({ exists: true, value: 777 });
      expect(out.after.finalPrice).toEqual({ exists: true, value: 777 });
      expect(JSON.stringify(calls)).not.toContain('finalPrice');
    } finally { Product.collection.updateOne = original; }
    expect((await raw(Product, doc._id)).finalPrice).toBe(777);
  });

  it('S3 skips a calculated field of a nested subdocument', async () => {
    const doc = await products.create({ name: 'Nested', price: 1, profile: { name: 'new' } });
    await undo.captureUpdate({ ...key(doc._id), before: { profile: { name: 'old', internalId: 'p-old' } }, after: { profile: { name: 'new', internalId: 'p-new' } }, status: 'COMMITTED' });
    const [event] = await history(doc._id);
    // Nested objects are history at leaf level.
    expect(event.changes.map((c) => c.field).sort()).toEqual(['profile.internalId', 'profile.name']);
    const result = await restore({ eventId: event.id, fields: ['profile.name', 'profile.internalId'] });
    expect(result).toMatchObject({ status: 'SUCCEEDED', skippedFields: [{ field: 'profile.internalId', reason: 'calculated' }] });
    const stored = await raw(Product, doc._id);
    expect(stored.profile).toMatchObject({ name: 'old' });
    expect(stored.profile).not.toHaveProperty('internalId');
  });

  it('S4 keeps different stored values of each list item and drops every calculated id', async () => {
    const doc = await products.create({ name: 'Items', price: 1, images: [{ url: 'x1' }, { url: 'x2' }] });
    const ids = (await raw(Product, doc._id)).images.map((i) => String(i._id));
    await undo.captureUpdate({ ...key(doc._id),
      before: { images: [{ _id: ids[0], url: 'a', alt: 'first', id: 'v1' }, { _id: ids[1], url: 'b', alt: 'second', id: 'v2' }] },
      after: { images: [{ _id: ids[0], url: 'x1' }, { _id: ids[1], url: 'x2' }] }, status: 'COMMITTED' });
    const [event] = await history(doc._id);
    expect((await restore({ eventId: event.id, fields: ['images'] })).status).toBe('SUCCEEDED');
    const images = (await raw(Product, doc._id)).images.map(({ url, alt, ...rest }) => ({ url, alt, keys: Object.keys(rest).sort() }));
    expect(images).toEqual([{ url: 'a', alt: 'first', keys: ['_id'] }, { url: 'b', alt: 'second', keys: ['_id'] }]);
  });

  it('B1 does not send a label that comes from an excluded field', async () => {
    const quietUndo = createClient(api, project, { excludeFields: ['name'] });
    const tracker = sdk.createMongooseTracker({ undo: quietUndo, model: Product, resource: 'product', labelField: 'name' });
    const doc = await tracker.create({ name: 'Secret Name', price: 1 });
    const stored = await Event.findOne({ resourceId: String(doc._id) }).lean();
    expect(stored.resourceLabel).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('Secret Name');
    const labelled = await products.create({ name: 'Public Name', price: 1 });
    expect(await Event.findOne({ resourceId: String(labelled._id) }).lean()).toMatchObject({ resourceLabel: 'Public Name', resourceLabelField: 'name' });
  });
});

describe('discriminators', () => {
  const mongoose = require('mongoose');
  it('recreates a record of a discriminator with its own schema', async () => {
    const account = await createAccount(api);
    const uri = new URL(api.dbUri);
    uri.pathname = `/undo_test_disc_${crypto.randomBytes(5).toString('hex')}`;
    const connection = await mongoose.createConnection(uri.toString()).asPromise();
    try {
      const base = new mongoose.Schema({ name: String }, { discriminatorKey: 'kind', toObject: { virtuals: true } });
      const Item = connection.model('Item', base);
      const bookSchema = new mongoose.Schema({ isbn: String });
      bookSchema.virtual('short').get(function short() { return this.isbn?.slice(0, 3); });
      const Book = Item.discriminator('Book', bookSchema);
      const project = await createProject(account, { name: 'disc' });
      const undo = createClient(api, project);
      undo.registerHandler('item', sdk.createMongooseHandler({ model: Item }));
      await undo.syncHandlers();
      const tracker = sdk.createMongooseTracker({ undo, model: Item, resource: 'item' });
      const doc = await tracker.create({ kind: 'Book', name: 'B', isbn: '9781234' });
      expect(doc).toBeInstanceOf(Book);
      await tracker.delete(doc._id);
      const id = String(doc._id);
      const legacy = { kind: 'Book', name: 'B', isbn: '9781234', short: '978' };
      await undo.captureCreate({ resource: 'item', resourceId: id, after: legacy, status: 'COMMITTED' });
      await undo.captureDelete({ resource: 'item', resourceId: id, before: legacy, status: 'COMMITTED' });
      const [deleted] = (await undo.getHistory({ resource: 'item', resourceId: id })).events;
      const p = (await account.post('/recovery/preview', { eventId: deleted.id }).expect(200)).body.data;
      const created = (await account.post('/recovery/requests', { eventId: deleted.id, expectedVersion: p.currentVersion }).expect(201)).body.data;
      await account.post(`/recovery/requests/${created.id}/approve`).expect(200);
      await undo.runPendingRestores();
      const done = (await account.get(`/recovery/requests/${created.id}`).expect(200)).body.data;
      expect(done).toMatchObject({ status: 'SUCCEEDED', skippedFields: [{ field: 'short', reason: 'calculated' }] });
      const stored = await Item.collection.findOne({ _id: doc._id });
      expect(stored).toMatchObject({ kind: 'Book', isbn: '9781234' });
      expect(stored).not.toHaveProperty('short');
    } finally { await connection.dropDatabase(); await connection.close(); }
  });
});
