// How the API talks to MongoDB: majority write concern, set by the API itself, and indexes that
// match the models, the batch lookup included.
import { spawn } from 'node:child_process';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, startApi } from './harness.js';
import { BatchReservation, RecoveryRequest } from '../../apps/api/src/models/index.js';

let api;
beforeAll(async () => { api = await startApi(); await createAccount(api); });
afterAll(async () => { await api.stop(); });

/** The write concern a fresh API process ends up with for a given MONGODB_URI. */
function writeConcernFor(uri) {
  const script = `
    const { connectDatabase, disconnectDatabase } = await import('./apps/api/src/config/database.js');
    const mongoose = (await import('mongoose')).default;
    await connectDatabase(process.env.MONGODB_URI);
    const wc = mongoose.connection.getClient().options.writeConcern;
    const res = await mongoose.connection.db.collection('wc_probe').insertOne({ at: new Date() });
    console.log(JSON.stringify({ w: wc?.w ?? null, db: mongoose.connection.db.writeConcern?.w ?? null, ok: res.acknowledged }));
    await mongoose.connection.db.dropDatabase();
    await disconnectDatabase();`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, MONGODB_URI: uri } });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').pop())) : reject(new Error(err.slice(0, 500)))));
  });
}

const withDb = (name, extra = '') => {
  const uri = new URL(process.env.TEST_MONGODB_URI);
  uri.pathname = `/${name}`;
  for (const [k, v] of new URLSearchParams(extra)) uri.searchParams.set(k, v);
  return uri.toString();
};

describe('write concern', () => {
  it('bounds the pool and the wait for a free connection by default', () => {
    const { maxPoolSize, waitQueueTimeoutMS } = mongoose.connection.getClient().options;
    // The defaults, unless the environment sets its own.
    expect({ maxPoolSize, waitQueueTimeoutMS }).toEqual({
      maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE || 100), waitQueueTimeoutMS: Number(process.env.MONGODB_WAIT_QUEUE_TIMEOUT_MS || 5000),
    });
  });

  it('is majority for the API connection', () => {
    expect(mongoose.connection.getClient().options.writeConcern).toMatchObject({ w: 'majority' });
  });

  it('stays majority when the connection string asks for less', async () => {
    expect(await writeConcernFor(withDb('undo_test_wc_uri', 'w=1'))).toEqual({ w: 'majority', db: 'majority', ok: true });
    expect(await writeConcernFor(withDb('undo_test_wc_plain'))).toEqual({ w: 'majority', db: 'majority', ok: true });
  });

});

describe('indexes', () => {
  it('match every model: nothing declared is missing', async () => {
    const missing = {};
    for (const model of Object.values(mongoose.models)) {
      const { toCreate } = await model.diffIndexes();
      if (toCreate.length) missing[model.modelName] = toCreate;
    }
    expect(missing).toEqual({});
  });

  it('serve the batch lookups (approve and cancel) from the batch index, not a scan', async () => {
    const indexes = await RecoveryRequest.collection.indexes();
    const batch = indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ batchId: 1, status: 1 }));
    expect(batch).toMatchObject({ partialFilterExpression: { batchId: { $exists: true } } });
    // The existing project index is kept for the list filter.
    expect(indexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ project: 1, batchId: 1 }))).toBe(true);

    const plan = (explain) => JSON.stringify(explain.queryPlanner.winningPlan);
    const find = await RecoveryRequest.find({ batchId: 'batch_x', status: 'PENDING_APPROVAL' }).limit(1000).explain('queryPlanner');
    expect(plan(find)).toContain('batchId_1_status_1');
    expect(plan(find)).not.toContain('COLLSCAN');
    const update = await mongoose.connection.db.command({
      explain: { update: RecoveryRequest.collection.collectionName, updates: [{ q: { batchId: 'batch_x', status: 'PENDING_APPROVAL' }, u: { $set: { status: 'CANCELLED' } }, multi: true }] },
      verbosity: 'queryPlanner',
    });
    expect(plan(update)).toContain('batchId_1_status_1');
    expect(plan(update)).not.toContain('COLLSCAN');
  });

  it('expire batch reservations after 90 days', async () => {
    const indexes = await BatchReservation.collection.indexes();
    const ttl = indexes.find((i) => i.key.createdAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(90 * 86400);
    // The unique key is still there: expiry does not weaken the reservation while it lasts.
    expect(indexes.find((i) => i.key.keyDigest === 1)).toMatchObject({ unique: true });
  });

  it('leave requests without a batch out of the batch index', async () => {
    // Raw documents: only the indexed fields matter here. Removed again at the end.
    const marker = `idx_${Date.now()}`;
    await RecoveryRequest.collection.insertMany([
      { publicId: `${marker}_a`, status: 'PENDING_APPROVAL', batchId: `${marker}_batch` },
      { publicId: `${marker}_b`, status: 'PENDING_APPROVAL' },
    ]);
    try {
      // validate counts the keys of each index: one per request that has a batch, none for the rest.
      const { keysPerIndex } = await mongoose.connection.db.command({ validate: RecoveryRequest.collection.collectionName });
      const total = await RecoveryRequest.collection.countDocuments();
      const batched = await RecoveryRequest.collection.countDocuments({ batchId: { $exists: true } });
      expect(total).toBeGreaterThan(batched);
      expect(keysPerIndex.batchId_1_status_1).toBe(batched);
    } finally { await RecoveryRequest.collection.deleteMany({ publicId: { $regex: `^${marker}_` } }); }
  });
});
