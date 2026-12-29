// Job claims and results when MongoDB cannot confirm writes. A failCommand failpoint applies a write
// on the primary and then answers with a write-concern error, the way it does when no majority
// answers within wtimeoutMS. A claim counts an attempt, so a worker that lost it would leave the job
// to die without ever running; a lost "succeeded" must not run a finished job again.
//
// The API here runs no worker of its own: each test sets its failpoint and queues its jobs first,
// then starts the worker, so every injected failure lands on a claim or result of those jobs and
// never on an idle poll. Needs test commands: skipped locally without them, failing in CI.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { lockFailpoint, unlockFailpoint } from './failpoint-lock.js';
import { createAccount, startApi, waitFor } from './harness.js';
import { Job, User } from '../../apps/api/src/models/index.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';
import { enqueue, startWorker } from '../../apps/api/src/jobs/queue.js';

const APP = `undo-claims-${crypto.randomBytes(4).toString('hex')}`;
const WTIMEOUT = { code: 64, codeName: 'WriteConcernFailed', errmsg: 'waiting for replication timed out', errInfo: { wtimeout: true } };
const mongoAdmin = () => mongoose.connection.db.admin();
let api; let failpoints = false;
/** How often each test job's handler ran, by job name. */
const runs = new Map();
const workers = [];

beforeAll(async () => {
  await lockFailpoint();
  api = await startApi({ appName: APP, worker: false });
  failpoints = await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' }).then(() => true, () => false);
  if (!failpoints && process.env.CI) throw new Error('MongoDB test commands are off: start MongoDB with enableTestCommands=1 (MONGO_TEST_COMMANDS=1)');
  handlers['test.count'] = async ({ name }) => { runs.set(name, (runs.get(name) || 0) + 1); };
  handlers['test.fail'] = async ({ name }) => { runs.set(name, (runs.get(name) || 0) + 1); throw new Error('handler failed on purpose'); };
}, 15 * 60_000);
afterEach(async () => {
  await Promise.all(workers.splice(0).map((stop) => stop()));
  if (failpoints) await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' });
});
afterAll(async () => {
  delete handlers['test.count'];
  delete handlers['test.fail'];
  await api?.stop();
  await unlockFailpoint();
});

const failpointIt = (name, fn) => it(name, async (ctx) => { if (!failpoints) ctx.skip(); await fn(); });
const jobsNs = () => `${mongoose.connection.db.databaseName}.jobs`;
let firedBefore = 0;
/** The next `times` commands of `command` on jobs fail as `failure` says (applied, then a write-concern error, by default). */
async function writesFail(command, times, failure = { writeConcernError: WTIMEOUT }) {
  firedBefore = (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count;
  await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: { times }, data: { failCommands: [command], namespace: jobsNs(), appName: APP, ...failure } });
}
const fired = async () => (await mongoAdmin().command({ configureFailPoint: 'failCommand', mode: 'off' })).count - firedBefore;
const work = (count = 1) => { for (let i = 0; i < count; i += 1) workers.push(startWorker(handlers)); };
const name = () => crypto.randomBytes(4).toString('hex');
const queue = async (type, n, maxAttempts) => {
  const names = Array.from({ length: n }, name);
  for (const each of names) await enqueue(type, { name: each }, { maxAttempts });
  return names;
};
const settled = (names) => waitFor(async () => {
  const jobs = await Job.find({ 'payload.name': { $in: names } }).lean();
  return jobs.length === names.length && jobs.every((j) => ['succeeded', 'dead'].includes(j.status)) && jobs;
}, { message: 'jobs settled', timeout: 30_000 });

describe('a claim that was applied but not confirmed', () => {
  failpointIt('still runs its job, once, on its first and only attempt', async () => {
    const [job] = await queue('test.count', 1, 1);
    await writesFail('findAndModify', 1);
    work();
    const [done] = await settled([job]);
    expect(await fired()).toBe(1);
    // Without reading the claim back, this job would have died with JOB_NEVER_FINISHED unrun.
    expect(done).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(runs.get(job)).toBe(1);
  });

  failpointIt('does not use up attempts when every claim in a row is unconfirmed', async () => {
    const names = await queue('test.count', 4, 1);
    await writesFail('findAndModify', 4);
    work();
    const jobs = await settled(names);
    // Four jobs were waiting when the worker started, so each of the four failures hit a claim of one.
    expect(await fired()).toBe(4);
    for (const job of jobs) expect(job).toMatchObject({ status: 'succeeded', attempts: 1 });
    for (const each of names) expect(runs.get(each)).toBe(1);
  });

  failpointIt('with two workers claiming at once, each job runs exactly once', async () => {
    const names = await queue('test.count', 8, 1);
    await writesFail('findAndModify', 6);
    work(2);
    const jobs = await settled(names);
    expect(await fired()).toBe(6);
    for (const job of jobs) expect(job).toMatchObject({ status: 'succeeded', attempts: 1 });
    for (const each of names) expect(runs.get(each)).toBe(1);
  });

  failpointIt('a claim that was not applied leaves the job to the next claim, with no attempt counted', async () => {
    const [job] = await queue('test.count', 1, 1);
    // An error before the write: nothing applied, nothing to read back.
    await writesFail('findAndModify', 1, { errorCode: 2 });
    work();
    const [done] = await settled([job]);
    expect(await fired()).toBe(1);
    expect(done).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(runs.get(job)).toBe(1);
  });
});

describe('a result that was applied but not confirmed', () => {
  failpointIt('"succeeded" stays succeeded: the job is not queued again or run again', async () => {
    const [job] = await queue('test.count', 1, 3);
    // The first update on jobs after the start is this job's "succeeded" (a lease extension comes only after 20 s).
    await writesFail('update', 1);
    work();
    const [done] = await settled([job]);
    expect(await fired()).toBe(1);
    // Longer than the first backoff (2 s): a job wrongly queued again would have run by now.
    await new Promise((resolve) => { setTimeout(resolve, 3000); });
    expect(await Job.findById(done._id).lean()).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(runs.get(job)).toBe(1);
  });
});

describe('handler failures', () => {
  failpointIt('still use up their attempts, and only those, when a claim is unconfirmed too', async () => {
    const [job] = await queue('test.fail', 1, 2);
    await writesFail('findAndModify', 1);
    work();
    const [done] = await settled([job]);
    expect(await fired()).toBe(1);
    // Two attempts, two runs: each attempt counted is one the handler used.
    expect(done).toMatchObject({ status: 'dead', attempts: 2 });
    expect(done.lastError).toMatch(/^ERROR: /);
    expect(runs.get(job)).toBe(2);
  });

  it('use up their attempts as before when the database confirms everything, and say so when they die', async () => {
    const errors = vi.spyOn(logger, 'error');
    try {
      const [job] = await queue('test.fail', 1, 2);
      work();
      const [done] = await settled([job]);
      expect(done).toMatchObject({ status: 'dead', attempts: 2 });
      expect(runs.get(job)).toBe(2);
      // One line with a fixed text for alerts, with the type, id and code only.
      const dead = errors.mock.calls.filter(([, text]) => text === 'Job is dead');
      expect(dead).toHaveLength(1);
      expect(dead[0][0]).toEqual({ job: 'test.fail', jobId: String(done._id), code: 'ERROR' });
      // The admin health page counts it among the jobs that died in the last day.
      const adminAccount = await createAccount(api);
      await User.updateOne({ _id: adminAccount.user._id }, { platformRole: 'admin' });
      const health = (await adminAccount.get('/admin/health').expect(200)).body.data;
      expect(health.deadLastDay['test.fail']).toBeGreaterThanOrEqual(1);
      expect(health.email).toHaveProperty('held');
    } finally {
      errors.mockRestore();
    }
  });

  it('a successful job runs once', async () => {
    const names = await queue('test.count', 3, 5);
    work();
    const jobs = await settled(names);
    for (const job of jobs) expect(job).toMatchObject({ status: 'succeeded', attempts: 1 });
    for (const each of names) expect(runs.get(each)).toBe(1);
  });
});
