// Reliability cleanup: the write concern of each kind of write, a bounded wait for a pool connection,
// what a database outage tells the caller, and an idempotent project retry that meets the plan limit.
// The API runs with a pool of three connections and command monitoring, so the tests can see what
// each write asks of MongoDB and fill the pool on purpose. Failpoint tests need test commands:
// skipped locally without them, failing in CI.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { lockFailpoint, unlockFailpoint } from './failpoint-lock.js';
import { createAccount, createClient, createProject, startApi } from './harness.js';
import { OrganizationMember, Project } from '../../apps/api/src/models/index.js';
import { MongoRateLimitStore } from '../../apps/api/src/services/rate-limit-store.js';

const APP = `undo-reliability-${crypto.randomBytes(4).toString('hex')}`;
const POOL = { maxPoolSize: 3, waitQueueTimeoutMS: 1000, monitorCommands: true };
const mongoAdmin = () => mongoose.connection.db.admin();
let api; let account; let other; let failpoints = false;
const writes = [];
const WRITES = new Set(['insert', 'update', 'findAndModify', 'delete']);

beforeAll(async () => {
  await lockFailpoint();
  // No worker: its claims and heartbeats would share the three connections and the failpoints.
  api = await startApi({ appName: APP, pool: POOL, worker: false });
  mongoose.connection.getClient().on('commandStarted', (e) => {
    if (WRITES.has(e.commandName)) writes.push({ command: e.commandName, collection: e.command[e.commandName], writeConcern: e.command.writeConcern });
  });
  account = await createAccount(api);
  other = await createAccount(api);
  failpoints = await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }).then(() => true, () => false);
  if (!failpoints && process.env.CI) throw new Error('MongoDB test commands are off: start MongoDB with enableTestCommands=1 (MONGO_TEST_COMMANDS=1)');
}, 15 * 60_000);
afterEach(async () => { if (failpoints) await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }); });
afterAll(async () => { await api?.stop(); await unlockFailpoint(); });

const failpointIt = (name, fn) => it(name, async (ctx) => { if (!failpoints) ctx.skip(); await fn(); });
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const MAJORITY = { w: 'majority', wtimeout: 10000 };
/** The write concern sent with each write to `collection` since `from`. */
const concernsOf = (from, collection, command) => writes.slice(from).filter((w) => w.collection === collection && (!command || w.command === command)).map((w) => w.writeConcern);

describe('write concern per kind of write', () => {
  it('bookkeeping is w:1, the nonce majority with a short wait, the rest majority', async () => {
    const project = await createProject(account);
    const client = createClient(api, project);
    await client.ping(); // the first request also marks the project as first seen, a majority write
    await pause(300);
    const from = writes.length;
    await client.ping();
    await pause(500); // usage is recorded after the answer
    expect(concernsOf(from, 'nonces', 'insert')).toEqual([{ w: 'majority', wtimeout: 2000 }]);
    expect(concernsOf(from, 'apicredentials')).toEqual([{ w: 1 }]);
    expect(concernsOf(from, 'usagerecords')).toEqual([{ w: 1 }]);
    expect(concernsOf(from, 'projects')).toEqual([{ w: 1 }]);

    const store = new MongoRateLimitStore({ name: `reliability-${crypto.randomBytes(3).toString('hex')}` });
    store.init({ windowMs: 60_000 });
    const before = writes.length;
    await store.increment('caller');
    await store.decrement('caller');
    await store.resetKey('caller');
    expect(concernsOf(before, 'ratelimitcounters')).toEqual([{ w: 1 }, { w: 1 }, { w: 1 }]);

    // Everything else keeps the connection's majority, for example creating a project.
    const start = writes.length;
    await createProject(account, { name: 'Majority check' });
    const made = writes.slice(start).filter((w) => ['projects', 'auditlogs', 'apicredentials', 'detectionrules'].includes(w.collection));
    expect(made.length).toBeGreaterThan(3);
    // Inside the creation transaction the commit carries the write concern; the delivery mark after it is a majority write.
    expect(concernsOf(start, 'projects', 'findAndModify')).toEqual([MAJORITY]);
  });
});

describe('a full connection pool', () => {
  failpointIt('a request waits at most waitQueueTimeoutMS for a connection, and a change is told it may have been saved', async () => {
    await createProject(account, { name: 'Pool check' });
    // Three reads that hold the pool's three connections for 3 seconds.
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 3 }, data: { failCommands: ['find'], namespace: `${mongoose.connection.db.databaseName}.projects`, appName: APP, blockConnection: true, blockTimeMS: 3000 } });
    // .then() sends each request now: supertest sends nothing until it is awaited.
    const holding = [1, 2, 3].map(() => account.get('/projects').then((r) => r));
    await pause(500);
    const started = Date.now();
    const [read, change] = await Promise.all([
      account.get('/projects'),
      account.post('/projects', { name: 'While full', environment: 'development', integrationType: 'sdk' }),
    ]);
    const waited = Date.now() - started;
    expect(read.status, JSON.stringify(read.body)).toBe(503);
    expect(change.status, JSON.stringify(change.body)).toBe(503);
    // Bounded: about the pool's 1 s wait (the rate-limit check and the request's own query can each
    // wait for a connection), not the 3 s the connections are held for.
    expect(waited).toBeLessThan(2500);
    expect(read.body.error).toMatchObject({ code: 'DATABASE_UNAVAILABLE', message: 'The service is temporarily unavailable. Try again shortly' });
    expect(change.body.error.code).toBe('DATABASE_UNAVAILABLE');
    expect(change.body.error.message).toMatch(/may or may not have been saved/);
    for (const res of await Promise.all(holding)) expect(res.status).toBe(200);
    // Free again: requests are answered as usual.
    expect((await account.get('/projects')).status).toBe(200);
  });
});

describe('an idempotent project retry', () => {
  failpointIt('that meets the plan limit counting its own first project returns that project', async () => {
    const free = await createAccount(api, { plan: 'free' });
    const body = { name: 'Only one', environment: 'development', integrationType: 'sdk', idempotencyKey: 'plan-limit-retry-key' };
    // The first request's commit waits 1.5 s: its project is not visible yet when the retry looks.
    await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['commitTransaction'], appName: APP, blockConnection: true, blockTimeMS: 1500 } });
    const first = free.post('/projects', body).then((r) => r);
    await pause(400);
    const retry = await free.post('/projects', body);
    const original = await first;
    expect(original.status, JSON.stringify(original.body)).toBe(201);
    // Before the fix: 402 PLAN_LIMIT_REACHED, since the retry counted the first one's project.
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
    expect(retry.body.data).toMatchObject({ duplicate: true, project: { id: original.body.data.project.id } });
    expect(await Project.countDocuments({ createdBy: free.user._id })).toBe(1);
    const secrets = [original, retry].map((r) => r.body.data.credential?.secretKey).filter(Boolean);
    expect(secrets.length).toBeLessThanOrEqual(1);
    // A different creation is still refused by the plan.
    expect((await free.post('/projects', { ...body, idempotencyKey: 'plan-limit-other-key' })).body.error.code).toBe('PLAN_LIMIT_REACHED');
  });

  it('without organizationId compares with the organization chosen the first time', async () => {
    await OrganizationMember.create({ organization: other.organization._id, user: account.user._id });
    const body = { name: 'In the other organization', environment: 'development', integrationType: 'sdk', idempotencyKey: 'org-default-retry-key' };
    const first = (await account.post('/projects', { ...body, organizationId: other.organization.publicId }).expect(201)).body.data;
    // Sent again without organizationId (the default now differs): the same request, the same project.
    const again = (await account.post('/projects', body).expect(201)).body.data;
    expect(again).toMatchObject({ duplicate: true, project: { id: first.project.id } });
    // Naming another organization is still another request.
    expect((await account.post('/projects', { ...body, organizationId: account.organization.publicId }).expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    await OrganizationMember.deleteOne({ organization: other.organization._id, user: account.user._id });
  });
});
