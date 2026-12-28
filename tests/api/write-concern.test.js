// Writes the majority does not confirm in time (wtimeoutMS). MongoDB's failCommand failpoint makes
// the server apply a write and then answer with a write-concern error: exactly an uncertain outcome.
// It needs test commands (CI starts MongoDB with them); without them these tests are skipped
// locally and fail in CI, so they cannot pass by not running.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { lockFailpoint, unlockFailpoint } from './failpoint-lock.js';
import { createAccount, createClient, createProject, startApi, waitFor } from './harness.js';
import { AuditLog, Event, Incident, Job, Project, ResourceState, UsageRecord } from '../../apps/api/src/models/index.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';
import { organizationPlan } from '../../apps/api/src/services/usage.service.js';
import { WRITE_TIMEOUT_MS, WriteNotConfirmedError, inTransaction } from '../../apps/api/src/config/database.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { isUncertainWrite } from '../../apps/api/src/utils/safe-error.js';

const APP = `undo-wc-${crypto.randomBytes(4).toString('hex')}`;
const WTIMEOUT = { code: 64, codeName: 'WriteConcernFailed', errmsg: 'waiting for replication timed out', errInfo: { wtimeout: true } };

let api; let account; let failpoints = false;
const admin = () => mongoose.connection.db.admin();

// One file at a time may use the failpoint (failpoint-lock.js); waiting for another can take minutes.
beforeAll(async () => {
  await lockFailpoint();
  api = await startApi({ appName: APP });
  account = await createAccount(api);
  failpoints = await admin().command({ configureFailPoint: 'failCommand', mode: 'off' }).then(() => true, () => false);
  if (!failpoints && process.env.CI) throw new Error('MongoDB test commands are off: start MongoDB with enableTestCommands=1 (MONGO_TEST_COMMANDS=1)');
}, 15 * 60_000);
afterEach(async () => { if (failpoints) await admin().command({ configureFailPoint: 'failCommand', mode: 'off' }); });
afterAll(async () => { await api?.stop(); await unlockFailpoint(); });

// configureFailPoint answers with the failpoint's running total of times it fired, so each check
// takes the difference from the total when it was set.
let firedBefore = 0;
/** Makes the next `times` matching commands of this file's connection fail as given. */
const failNext = async (commands, data, times = 1) => {
  firedBefore = (await admin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
  await admin().command({ configureFailPoint: 'failCommand', mode: { times }, data: { failCommands: commands, appName: APP, ...data } });
};
/** Turns the failpoint off and says how often it fired since failNext. */
const fired = async () => (await admin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count - firedBefore;
/** A test that needs failpoints: skipped (with its name) where MongoDB has no test commands. */
const failpointIt = (name, fn) => it(name, async (ctx) => { if (!failpoints) ctx.skip(); await fn(); });
const ns = (model) => `${mongoose.connection.db.databaseName}.${model.collection.collectionName}`;

describe('majority acknowledgement', () => {
  it('confirms ordinary writes with w: majority and a bounded wait', async () => {
    expect(mongoose.connection.getClient().options.writeConcern).toMatchObject({ w: 'majority', wtimeoutMS: WRITE_TIMEOUT_MS });
    expect(WRITE_TIMEOUT_MS).toBe(10_000);
    const res = await mongoose.connection.db.collection('wc_ok').insertOne({ a: 1 });
    expect(res.acknowledged).toBe(true);
  });
});

describe('a write the majority did not confirm', () => {
  failpointIt('is recognised as uncertain, and was in fact saved', async () => {
    const coll = mongoose.connection.db.collection('wc_single');
    await failNext(['insert'], { namespace: `${mongoose.connection.db.databaseName}.wc_single`, writeConcernError: WTIMEOUT });
    const error = await coll.insertOne({ _id: 'one' }).then(() => null, (e) => e);
    expect(error?.name).toBe('MongoWriteConcernError');
    expect(isUncertainWrite(error)).toBe(true);
    expect(await coll.findOne({ _id: 'one' })).not.toBeNull();
    // Not every database error is uncertain.
    expect(isUncertainWrite(Object.assign(new Error('dup'), { name: 'MongoServerError', code: 11000 }))).toBe(false);
    expect(isUncertainWrite(new Error('plain'))).toBe(false);
  });

  failpointIt('answers 503 WRITE_NOT_CONFIRMED with Retry-After, and a retry with the same key stores the change once', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { maxRetries: 0 });
    const body = { resource: 'product', resourceId: 'wc1', operation: 'CREATE', after: { price: 1 }, status: 'COMMITTED', idempotencyKey: 'wc-key-1' };
    await failNext(['insert'], { namespace: ns(Event), writeConcernError: WTIMEOUT });
    const first = await undo.http.request('POST', '/events', { body }).then(() => null, (e) => e);
    expect(await fired()).toBe(1);
    expect(first).toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    expect(first.message).toMatch(/may have been saved/);
    // The event was saved but not committed: the retry finishes it instead of adding a second one.
    const { data } = await undo.http.request('POST', '/events', { body });
    const { _id } = await Project.findOne({ publicId: project.id });
    const events = await Event.find({ project: _id, resourceId: 'wc1' }).lean();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: 'COMMITTED', version: 1 });
    expect(data).toMatchObject({ event: { id: events[0].publicId, status: 'COMMITTED' }, duplicate: true });
    expect((await ResourceState.findOne({ project: _id, resourceId: 'wc1' }).lean()).version).toBe(1);
  });

  failpointIt('sets Retry-After on the HTTP answer', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project);
    await failNext(['insert'], { namespace: ns(Event), writeConcernError: WTIMEOUT });
    // A raw signed request, to read the header.
    const http = undo.http;
    const original = http.fetchImpl;
    let headers;
    http.fetchImpl = async (...args) => { const res = await original(...args); headers = res.headers; return res; };
    await http.request('POST', '/events', { body: { resource: 'product', resourceId: 'wc-h', operation: 'CREATE', after: { a: 1 }, status: 'COMMITTED', idempotencyKey: 'wc-header-1' } }).catch(() => {});
    http.fetchImpl = original;
    expect(headers.get('retry-after')).toBe('1');
  });

  failpointIt('is retried by the SDK with the same key, so the change is stored once without the caller doing anything', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { retryBaseMs: 1 });
    await failNext(['insert'], { namespace: ns(Event), writeConcernError: WTIMEOUT });
    const event = await undo.captureCreate({ resource: 'product', resourceId: 'wc2', after: { price: 2 }, status: 'COMMITTED' });
    expect(await fired()).toBe(1);
    const { _id } = await Project.findOne({ publicId: project.id });
    expect(await Event.countDocuments({ project: _id, resourceId: 'wc2' })).toBe(1);
    expect(event).toMatchObject({ captured: true, event: { status: 'COMMITTED' } });
  });

  failpointIt('fails a whole batch rather than reporting the item as rejected, and the retried batch stores each change once', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { maxRetries: 0 });
    const events = [1, 2, 3].map((n) => ({ resource: 'product', resourceId: `wcb${n}`, operation: 'CREATE', after: { n }, status: 'COMMITTED', idempotencyKey: `wc-batch-${n}` }));
    // No commit is confirmed while the failpoint is on (items commit in parallel, each sends its
    // commit twice). The failpoint lets each commit run, so the changes are saved meanwhile.
    await failNext(['commitTransaction'], { writeConcernError: WTIMEOUT }, 100);
    const first = await undo.http.request('POST', '/events/batch', { body: { events } }).then(() => null, (e) => e);
    expect(await fired()).toBeGreaterThanOrEqual(2);
    expect(first).toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    const { data } = await undo.http.request('POST', '/events/batch', { body: { events } });
    expect(data.results).toHaveLength(3);
    expect(data.results.every((r) => r.event?.status === 'COMMITTED')).toBe(true);
    const { _id } = await Project.findOne({ publicId: project.id });
    for (const n of [1, 2, 3]) {
      const stored = await Event.find({ project: _id, resourceId: `wcb${n}` }).lean();
      expect(stored, `wcb${n}`).toHaveLength(1);
      expect(stored[0]).toMatchObject({ status: 'COMMITTED', version: 1 });
    }
  });

  failpointIt('logs class and code, never the database message', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { maxRetries: 0 });
    const lines = [];
    const stream = logger[pino.symbols.streamSym];
    const { write } = stream;
    const level = logger.level;
    stream.write = (line) => { lines.push(String(line)); return true; };
    logger.level = 'trace';
    try {
      await failNext(['insert'], { namespace: ns(Event), writeConcernError: { ...WTIMEOUT, errmsg: 'S3CR3T-WC-TEXT' } });
      await undo.http.request('POST', '/events', { body: { resource: 'product', resourceId: 'wc-log', operation: 'CREATE', after: { a: 1 }, status: 'COMMITTED', idempotencyKey: 'wc-logging-1' } }).catch(() => {});
    } finally { stream.write = write; logger.level = level; }
    const text = lines.join('\n');
    expect(text).toContain('"code":"WRITE_NOT_CONFIRMED"');
    expect(text).not.toContain('S3CR3T-WC-TEXT');
  });
});

describe('transactions', () => {
  const probe = () => mongoose.connection.db.collection('wc_txn');
  const run = async (key) => {
    let runs = 0;
    const outcome = await inTransaction(async (session) => {
      runs += 1;
      await probe().insertOne({ key, run: runs }, { session });
      return 'done';
    }).then((value) => ({ value }), (error) => ({ error }));
    return { ...outcome, runs, saved: await probe().countDocuments({ key }) };
  };

  failpointIt('sends a commit with an unknown result once more, and succeeds without running the work again', async () => {
    await failNext(['commitTransaction'], { writeConcernError: WTIMEOUT }, 1);
    const result = await run('commit-once');
    expect(await fired()).toBe(1);
    expect(result).toMatchObject({ value: 'done', runs: 1, saved: 1 });
  });

  failpointIt('gives up after one more commit, says the outcome is unknown, and never runs the work again', async () => {
    await failNext(['commitTransaction'], { writeConcernError: WTIMEOUT }, 5);
    const result = await run('commit-unknown');
    // Bounded: two commits, not the driver's two minutes of them.
    expect(await fired()).toBe(2);
    expect(result.error).toBeInstanceOf(WriteNotConfirmedError);
    expect(result.error).toMatchObject({ status: 503, code: 'WRITE_NOT_CONFIRMED' });
    expect(result.runs).toBe(1);
    // The failpoint lets the commit run: the data is there, which is why it must not be written again.
    expect(result.saved).toBe(1);
  });

  failpointIt('runs the work again after a transient conflict, and commits it once', async () => {
    await failNext(['insert'], { namespace: `${mongoose.connection.db.databaseName}.wc_txn`, errorCode: 112, errorLabels: ['TransientTransactionError'] }, 1);
    const result = await run('transient-work');
    expect(result).toMatchObject({ value: 'done', runs: 2, saved: 1 });
  });

  failpointIt('runs the work again when the commit itself fails as transient (nothing was written)', async () => {
    await failNext(['commitTransaction'], { errorCode: 251, errorLabels: ['TransientTransactionError'] }, 1);
    const result = await run('transient-commit');
    expect(result).toMatchObject({ value: 'done', runs: 2, saved: 1 });
  });

  failpointIt('aborts on any other error, writes nothing and does not run the work again', async () => {
    let runs = 0;
    const error = await inTransaction(async (session) => {
      runs += 1;
      await probe().insertOne({ key: 'boom' }, { session });
      throw Object.assign(new Error('not transient'), { code: 'SOMETHING' });
    }).catch((e) => e);
    expect(error.code).toBe('SOMETHING');
    expect(runs).toBe(1);
    expect(await probe().countDocuments({ key: 'boom' })).toBe(0);
  });
});

describe('notices after a write that was not confirmed', () => {
  failpointIt('still sends the "incident opened" notice when the API caller retries', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project, { maxRetries: 0 });
    const { _id } = await Project.findOne({ publicId: project.id });
    const body = { title: 'Disk alarm', severity: 'high', idempotencyKey: 'wc-incident' };
    await failNext(['insert'], { namespace: ns(Incident), writeConcernError: WTIMEOUT });
    await expect(undo.http.request('POST', '/incidents', { body })).rejects.toMatchObject({ code: 'WRITE_NOT_CONFIRMED' });
    expect(await Incident.findOne({ project: _id }).lean()).toMatchObject({ notifyPending: true });
    await undo.http.request('POST', '/incidents', { body });
    const incident = await Incident.findOne({ project: _id }).lean();
    expect(incident.notifyPending).toBeUndefined();
    expect(await Incident.countDocuments({ project: _id })).toBe(1);
    const notices = (await account.get('/notifications').expect(200)).body.data.filter((n) => n.title.startsWith('Disk alarm'));
    expect(notices).toHaveLength(1);
  });

  failpointIt('still sends the notice of an incident a detection rule opened, when the detection job runs again', async () => {
    const project = await createProject(account);
    const undo = createClient(api, project);
    const { _id } = await Project.findOne({ publicId: project.id });
    await account.post(`/projects/${project.id}/rules`, { name: 'WC price burst', operation: 'UPDATE', field: 'price', threshold: 1, windowSeconds: 300, severity: 'high' }).expect(201);
    // The detection job that these changes start opens the incident; its write is not confirmed.
    await failNext(['insert'], { namespace: ns(Incident), writeConcernError: WTIMEOUT });
    await undo.captureBatch([1, 2].map((n) => ({ resource: 'product', resourceId: `wcr${n}`, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' })));
    const failed = await waitFor(() => Job.findOne({ type: 'detection.evaluate', 'payload.project': String(_id), lastError: /^WRITE_NOT_CONFIRMED: / }).lean(), { message: 'the detection job to meet the unconfirmed write', timeout: 15000 });
    expect(failed.lastError).toBe('WRITE_NOT_CONFIRMED: The database did not confirm a write in time. It may have been saved. A job with attempts left is tried again');
    expect(await fired()).toBe(1);
    // Its retry finds the saved incident and sends the notice it owes.
    await waitFor(async () => {
      const incident = await Incident.findOne({ project: _id }).lean();
      return incident && !incident.notifyPending;
    }, { message: 'the notice to be sent', timeout: 20000 });
    expect(await Incident.countDocuments({ project: _id })).toBe(1);
    const notices = (await account.get('/notifications').expect(200)).body.data.filter((n) => n.title.startsWith('WC price burst'));
    // At least once, never lost. Two detection runs at the same moment may both send it.
    expect(notices.length).toBeGreaterThanOrEqual(1);
  });

  failpointIt('still sends the usage warning when its "already warned" mark was not confirmed', async () => {
    const own = await createAccount(api);
    const project = await createProject(own);
    const { organization } = await Project.findOne({ publicId: project.id }).lean();
    const { limits } = await organizationPlan(organization);
    await UsageRecord.create({ project: (await Project.findOne({ publicId: project.id }))._id, organization, day: new Date().toISOString().slice(0, 10), events: limits.monthlyEvents });
    await failNext(['insert'], { namespace: ns(AuditLog), writeConcernError: WTIMEOUT });
    await expect(handlers['usage.check']({ organization: String(organization) })).rejects.toSatisfy(isUncertainWrite);
    expect(await fired()).toBe(1);
    // The job runs again: the mark is there now, and the warning was already sent before it.
    await handlers['usage.check']({ organization: String(organization) });
    const warnings = (await own.get('/notifications').expect(200)).body.data.filter((n) => n.title === 'Monthly event limit reached');
    expect(warnings).toHaveLength(1);
  });
});
