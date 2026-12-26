// D9: no error message is stored, logged or shown, from jobs, webhooks, requests of older versions
// or the SDK's outbox. Messages can quote values, records or an application's own text.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, sdk, startApi, waitFor } from './harness.js';
import { Job, RecoveryRequest, User } from '../../apps/api/src/models/index.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { enqueue } from '../../apps/api/src/jobs/queue.js';
import { codedError, logSafe, shownJobError, startupFailure, storedJobError } from '../../apps/api/src/utils/safe-error.js';

const require = createRequire(import.meta.url);
const SECRET = 'S3CR3T-ERROR-3131';
let api; let admin;
beforeAll(async () => {
  api = await startApi();
  admin = await createAccount(api);
  await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
});
afterAll(async () => { await api.stop(); });

/** Every line the API's logger writes while `work` runs, at every level. */
async function logsOf(work) {
  const lines = [];
  const stream = logger[pino.symbols.streamSym];
  const { write } = stream;
  const level = logger.level;
  stream.write = (line) => { lines.push(String(line)); return true; };
  logger.level = 'trace';
  try { await work(); } finally { stream.write = write; logger.level = level; }
  return lines.join('\n');
}

/** A Mongoose cast error, whose message quotes the value: what a result can cause while stored. */
function castError() {
  const mongoose = require('mongoose');
  const schema = new mongoose.Schema({ price: Number });
  const doc = new (mongoose.model(`Cast${crypto.randomBytes(3).toString('hex')}`, schema))({ price: SECRET });
  const error = doc.validateSync();
  expect(error.message).toContain(SECRET); // the test is real: the message quotes the value
  return error;
}

describe('failed jobs', () => {
  it('store a code and a fixed text, log class, code and frames, and show the same', async () => {
    handlers['test.leaky'] = async () => { throw castError(); };
    let job;
    const logs = await logsOf(async () => {
      await enqueue('test.leaky', {}, { maxAttempts: 1 });
      job = await waitFor(async () => { const j = await Job.findOne({ type: 'test.leaky' }).lean(); return j?.status === 'dead' && j; }, { message: 'the job to fail', timeout: 10000 });
    });
    delete handlers['test.leaky'];
    expect(job.lastError).toBe('ERROR: The job failed. The server log has the error class and code');
    expect(logs).toContain('Job failed');
    expect(logs).toContain('ValidationError');
    expect(logs).toContain('frames');
    expect(logs).not.toContain(SECRET);
    const shown = (await admin.get('/admin/jobs').expect(200)).text;
    expect(shown).not.toContain(SECRET);
    expect(shown).toContain('ERROR: The job failed');
  });

  it('name a job type without a handler by code, not by its text', async () => {
    await enqueue('test.unknown', {}, { maxAttempts: 1 });
    const job = await waitFor(async () => { const j = await Job.findOne({ type: 'test.unknown' }).lean(); return j?.status === 'dead' && j; }, { message: 'the job to fail', timeout: 10000 });
    expect(job.lastError).toBe('JOB_NO_HANDLER: No handler is registered for this job type');
  });

  it('never show text stored by an older version, or anything else in the field', async () => {
    await Job.collection.insertMany([
      { type: 'usage.check', payload: {}, status: 'dead', attempts: 1, maxAttempts: 1, lastError: `Cast to Number failed for value "${SECRET}"`, runAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
      { type: 'usage.check', payload: {}, status: 'dead', attempts: 1, maxAttempts: 1, lastError: `DB_11000: dup key { sku: "${SECRET}" }`, runAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
    ]);
    const shown = (await admin.get('/admin/jobs?status=dead').expect(200));
    expect(shown.text).not.toContain(SECRET);
    expect(shown.body.data.map((j) => j.lastError)).toEqual(expect.arrayContaining(['ERROR: Recorded by an older version of UNDO. Its text is not shown', 'DB_11000: A database operation failed']));
  });
});

describe('logged errors', () => {
  it('never contain a message, from any logger call', async () => {
    const logs = await logsOf(async () => {
      logger.error({ err: castError() }, 'Request failed');
      logger.warn({ err: Object.assign(new Error(SECRET), { cause: new Error(SECRET) }) }, 'x');
      logger.child({ req: 1 }).error({ err: new TypeError(SECRET) }, 'child');
    });
    expect(logs).toContain('ValidationError');
    expect(logs).toContain('TypeError');
    expect(logs).not.toContain(SECRET);
  });

  it('keep only plain codes, class names and frames', () => {
    const weird = Object.assign(new Error(SECRET), { code: `${SECRET} code`, name: `${SECRET} name`, responseCode: 550 });
    expect(JSON.stringify(logSafe(weird))).not.toContain(SECRET);
    expect(logSafe(weird)).toMatchObject({ type: 'Error', code: 'SMTP_550' });
    expect(storedJobError(weird)).toBe('SMTP_550: The mail server did not accept the message');
    expect(shownJobError(`SMTP_550: ${SECRET}`)).toBe('SMTP_550: The mail server did not accept the message');
    expect(logSafe(`${SECRET}`)).toEqual({ type: 'Error', code: 'ERROR' });
  });

  it('do not log a value quoted by an error a request ends with', async () => {
    const logs = await logsOf(async () => {
      // A body the JSON parser rejects quotes itself in the parser's message.
      const res = await fetch(`${api.origin}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: `{"email": ${SECRET}` });
      expect(res.status).toBe(400);
    });
    expect(logs).not.toContain(SECRET);
  });
});

describe('startup failures', () => {
  it('have fixed descriptions for known codes only, and none from an error\'s own text', () => {
    expect(startupFailure(codedError('DATABASE_NOT_REPLICA_SET'))).toEqual({ code: 'DATABASE_NOT_REPLICA_SET', text: expect.stringMatching(/^MongoDB is not a replica set/) });
    expect(startupFailure(Object.assign(new Error(`getaddrinfo ${SECRET}`), { name: 'MongooseServerSelectionError' }))).toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    expect(startupFailure(Object.assign(new Error(`listen ${SECRET}`), { code: 'EADDRINUSE' }))).toMatchObject({ code: 'EADDRINUSE' });
    // An unknown error has no description: it is logged as "Startup failed" with class, code and frames.
    expect(startupFailure(new Error(SECRET))).toBeNull();
    expect(startupFailure(Object.assign(new Error(SECRET), { code: 'SOMETHING_ELSE' }))).toBeNull();
    for (const error of [codedError('DATABASE_NOT_REPLICA_SET'), new Error(SECRET), Object.assign(new Error(SECRET), { code: 'EADDRINUSE' })]) {
      expect(JSON.stringify(startupFailure(error)) + JSON.stringify(logSafe(error))).not.toContain(SECRET);
    }
  });

  it('are logged with the description, never the message, at fatal level', async () => {
    const known = startupFailure(codedError('DATABASE_NOT_REPLICA_SET'));
    const logs = await logsOf(async () => {
      logger.fatal({ err: Object.assign(new Error(SECRET), { code: 'DATABASE_NOT_REPLICA_SET' }), code: known.code }, `Startup failed: ${known.text}`);
      logger.fatal({ err: new Error(SECRET) }, 'Startup failed');
    });
    expect(logs).toContain('Startup failed: MongoDB is not a replica set');
    expect(logs).not.toContain(SECRET);
  });
});

describe('restore requests from older versions', () => {
  it('show their errors by code and their later notes as fixed sentences', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const undo = createClient(api, project);
    undo.registerHandler('product', { applyFields: async () => ({ status: 'failed', code: 'VALIDATION_FAILED' }) });
    await undo.syncHandlers();
    const key = { resource: 'product', resourceId: 'old1' };
    await undo.captureCreate({ ...key, after: { price: 1 }, status: 'COMMITTED' });
    const ev = await undo.captureUpdate({ ...key, before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });
    const preview = (await account.post('/recovery/preview', { eventId: ev.id, fields: ['price'] }).expect(200)).body.data;
    const { id } = (await account.post('/recovery/requests', { eventId: ev.id, fields: ['price'], expectedVersion: preview.currentVersion }).expect(201)).body.data;
    expect((await RecoveryRequest.findOne({ publicId: id }).lean()).textVersion).toBe(2);
    // As an older version wrote it: the application's own text in the error and the timeline.
    await RecoveryRequest.collection.updateOne({ publicId: id }, {
      $unset: { textVersion: '' },
      $set: { status: 'FAILED', error: { code: 'OLD_CUSTOM_CODE', message: `Cannot save ${SECRET}` } },
      $push: { timeline: { $each: [{ at: new Date(), status: 'QUEUED', note: `Unexpected token in "${SECRET}". Trying again` }, { at: new Date(), status: 'FAILED', note: `Cannot save ${SECRET}` }] } },
    });
    const res = await account.get(`/recovery/requests/${id}`).expect(200);
    expect(res.text).not.toContain(SECRET);
    expect(res.body.data.error).toEqual({ code: 'OLD_CUSTOM_CODE', message: 'The restore did not complete (OLD_CUSTOM_CODE)' });
    expect(res.body.data.timeline.map((t) => t.note)).toEqual(['Requested', 'Waiting to be tried again', 'The restore did not complete']);
    expect((await account.get(`/recovery/requests?projectId=${project.id}`).expect(200)).text).not.toContain(SECRET);
  });
});

describe("the SDK's outbox", () => {
  it('keeps a code, never the text of a rejection or a network error, and logs the same', async () => {
    const mongoose = require('mongoose');
    const uri = new URL(api.dbUri);
    uri.pathname = `/undo_test_outbox_${crypto.randomBytes(5).toString('hex')}`;
    const connection = await mongoose.createConnection(uri.toString()).asPromise();
    try {
      const account = await createAccount(api);
      const project = await createProject(account);
      const lines = [];
      const log = { debug() {}, info() {}, warn: (m) => lines.push(m), error: (m) => lines.push(m) };
      // Rejected by UNDO: a field name the server refuses, quoted in its message.
      const outbox = sdk.createMongoOutbox({ connection, undo: createClient(api, project), collection: 'undo_outbox', logger: log });
      await outbox.add({ resource: 'product', resourceId: 'o1', operation: 'UPDATE', before: { [`$${SECRET}`]: 1 }, after: { [`$${SECRET}`]: 2 } });
      await outbox.flush();
      // Unreachable: a network error.
      const away = sdk.createMongoOutbox({ connection, undo: createClient(api, project, { baseUrl: 'http://127.0.0.1:1/api/v1', maxRetries: 0 }), collection: 'undo_outbox_away', logger: log });
      await away.add({ resource: 'product', resourceId: 'o2', operation: 'UPDATE', before: { price: 1 }, after: { price: 2 } });
      await away.flush();
      const stored = [...await connection.collection('undo_outbox').find().toArray(), ...await connection.collection('undo_outbox_away').find().toArray()];
      const errors = stored.map((d) => d.lastError);
      expect(errors.every((e) => typeof e === 'string' && /^[A-Za-z][A-Za-z0-9_]*( \(HTTP \d+\))?$/.test(e)), JSON.stringify(errors)).toBe(true);
      expect(stored.find((d) => d.status === 'rejected')).toBeDefined();
      expect(lines.join('\n')).not.toContain(SECRET);
      expect(lines.length).toBeGreaterThan(0);
    } finally { await connection.dropDatabase(); await connection.close(); }
  });
});
