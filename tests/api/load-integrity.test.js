// Load-test framework (Phase 1, E2): the target guard, pacing, fault injection, the exact integrity
// check, and one short end-to-end run against a real API process marked as a test installation.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertTestInstallation, lossyFetch, openLoop, percentiles } from '../load/lib.js';
import { verifyRun } from '../load/integrity.js';
import { runLoad } from '../load/run.js';
import { encodePayload } from '../../apps/api/src/utils/payload.js';
import { PASSWORD, startApi, tokenFrom } from './harness.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const base = new URL(process.env.TEST_MONGODB_URI);
const uriFor = (db) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); };

let api;
let connection;
const dbs = [];
beforeAll(async () => {
  api = await startApi();
  connection = await mongoose.createConnection(base.toString()).asPromise();
});
afterAll(async () => {
  for (const db of dbs) await connection.useDb(db, { useCache: false }).dropDatabase().catch(() => {});
  await connection.close();
  await api.stop();
});

describe('the target guard', () => {
  it('refuses an installation that does not say it is a test one, and this API does not say so by default', async () => {
    const live = (await api.http.get('/health/live').expect(200)).body;
    expect(live).toEqual({ status: 'ok' });
    await expect(assertTestInstallation(api.origin)).rejects.toMatchObject({ code: 'NOT_A_TEST_INSTALLATION' });
    await expect(assertTestInstallation('http://127.0.0.1:9')).rejects.toMatchObject({ code: 'TARGET_UNREACHABLE' });
    const fake = async () => ({ json: async () => ({ status: 'ok', testInstallation: 'true' }) });
    await expect(assertTestInstallation('http://x', fake)).rejects.toMatchObject({ code: 'NOT_A_TEST_INSTALLATION' });
    const yes = async () => ({ json: async () => ({ status: 'ok', testInstallation: true }) });
    await expect(assertTestInstallation('http://x', yes)).resolves.toBeUndefined();
  });
});

describe('pacing and measuring', () => {
  it('keeps the schedule whatever the answers\' speed, and measures from the moment work was due', async () => {
    const seen = [];
    const paced = await openLoop({ rate: 200, durationMs: 1000, take: () => ({}), run: async (_u, dueAt) => { await new Promise((r) => { setTimeout(r, 30); }); seen.push(performance.now() - dueAt); } });
    expect(paced.issued).toBe(200);
    expect(paced.elapsedMs).toBeLessThan(1600);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(29);
    // Nothing to do: the slots are counted as the generator waiting, not silently skipped.
    const idle = await openLoop({ rate: 100, durationMs: 200, take: () => null, run: async () => {} });
    expect(idle.issued).toBe(0);
    expect(idle.waitedSlots).toBeGreaterThan(0);
  });

  it('computes percentiles', () => {
    expect(percentiles(Array.from({ length: 100 }, (_, i) => i + 1))).toEqual({ p50: 50, p95: 95, p99: 99 });
    expect(percentiles([])).toEqual({ p50: null, p95: null, p99: null });
  });

  it('loses only answers to event requests, after they were sent', async () => {
    const counter = { lostAnswers: 0 };
    const lossy = lossyFetch(1, counter, () => 0);
    await expect(lossy(`${api.origin}/api/v1/events`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).rejects.toThrow(/lost on purpose/);
    expect(counter.lostAnswers).toBe(1);
    expect((await lossy(`${api.origin}/health/live`, { method: 'GET' })).ok).toBe(true);
  });
});

describe('the integrity check', () => {
  /** Writes a history as UNDO stores it, then lets a test damage it. */
  async function history(records) {
    const db = `undo_load_${crypto.randomBytes(4).toString('hex')}`;
    dbs.push(db);
    const d = connection.useDb(db, { useCache: false }).db;
    const project = { _id: new mongoose.Types.ObjectId(), publicId: 'project_x' };
    await d.collection('projects').insertOne(project);
    const expected = new Map();
    const events = [];
    const states = [];
    for (let r = 0; r < records; r += 1) {
      const id = `r${r}`;
      const acked = [1, 2, 3];
      expected.set(id, { acked, last: { value: `v3-${r}` } });
      acked.forEach((seq) => events.push({ project: project._id, resource: 'load', resourceId: id, version: seq, status: 'COMMITTED', metadata: JSON.stringify({ seq }) }));
      states.push({ project: project._id, resource: 'load', resourceId: id, version: 3, state: encodePayload({ value: `v3-${r}`, seq: 3 }) });
    }
    await d.collection('events').insertMany(events);
    await d.collection('resourcestates').insertMany(states);
    const check = () => verifyRun({ mongoUri: base.toString(), db, projectPublicId: 'project_x', resource: 'load', expected });
    return { d, check, expected };
  }

  it('passes a complete history', async () => {
    const { check } = await history(5);
    expect(await check()).toMatchObject({ ok: true, acknowledged: 15, stored: 15, lost: 0, duplicates: 0 });
  });

  it('finds a lost change', async () => {
    const { d, check } = await history(3);
    await d.collection('events').deleteOne({ resourceId: 'r1', version: 2 });
    const result = await check();
    expect(result).toMatchObject({ ok: false, lost: 1 });
    expect(result.examples.join(' ')).toContain('lost: r1 #2');
  });

  it('finds a change stored twice, a version gap, an order swap, an uncommitted change and a wrong state', async () => {
    const { d, check } = await history(6);
    const projectId = (await d.collection('projects').findOne())._id;
    await d.collection('events').insertOne({ project: projectId, resource: 'load', resourceId: 'r0', version: 4, status: 'COMMITTED', metadata: JSON.stringify({ seq: 3 }) });
    await d.collection('events').updateOne({ resourceId: 'r1', version: 3 }, { $set: { version: 5 } });
    await d.collection('events').updateOne({ resourceId: 'r2', version: 1 }, { $set: { version: 9 } });
    await d.collection('events').updateOne({ resourceId: 'r2', version: 3 }, { $set: { version: 1 } });
    await d.collection('events').updateOne({ resourceId: 'r2', version: 9 }, { $set: { version: 3 } });
    await d.collection('events').updateOne({ resourceId: 'r3', version: 2 }, { $set: { status: 'PENDING' } });
    await d.collection('resourcestates').updateOne({ resourceId: 'r4' }, { $set: { state: encodePayload({ value: 'stale' }) } });
    const result = await check();
    expect(result).toMatchObject({ ok: false, duplicates: 1, notCommitted: 1 });
    expect(result.versionGaps).toBeGreaterThanOrEqual(1);
    expect(result.outOfOrder).toBe(1);
    expect(result.wrongState).toBeGreaterThanOrEqual(2);
  });
});

describe('the integrity check with several writers on one record', () => {
  it('expects the state of the change that happened last, which a late commit leaves below the highest version', async () => {
    const db = `undo_load_${crypto.randomBytes(4).toString('hex')}`;
    dbs.push(db);
    const d = connection.useDb(db, { useCache: false }).db;
    const project = { _id: new mongoose.Types.ObjectId(), publicId: 'project_hot' };
    await d.collection('projects').insertOne(project);
    const at = (s) => new Date(Date.UTC(2026, 11, 22, 12, 0, s));
    // seq 2 happened before seq 3 but was committed after it, so it got version 3.
    await d.collection('events').insertMany([
      { project: project._id, resource: 'hot', resourceId: 'h0', version: 1, status: 'COMMITTED', occurredAt: at(1), metadata: JSON.stringify({ seq: 1 }) },
      { project: project._id, resource: 'hot', resourceId: 'h0', version: 2, status: 'COMMITTED', occurredAt: at(3), metadata: JSON.stringify({ seq: 3 }) },
      { project: project._id, resource: 'hot', resourceId: 'h0', version: 3, status: 'COMMITTED', occurredAt: at(2), metadata: JSON.stringify({ seq: 2 }) },
    ]);
    await d.collection('resourcestates').insertOne({ project: project._id, resource: 'hot', resourceId: 'h0', version: 3, state: encodePayload({ value: 'third' }) });
    const expected = new Map([['h0', { acked: [1, 2, 3], values: new Map([[1, 'first'], [2, 'second'], [3, 'third']]) }]]);
    const check = () => verifyRun({ mongoUri: base.toString(), db, projectPublicId: 'project_hot', resource: 'hot', expected, ordered: false });
    expect(await check()).toMatchObject({ ok: true, wrongState: 0, outOfOrder: 0 });
    // The value of the highest version is the wrong state here.
    await d.collection('resourcestates').updateOne({ resourceId: 'h0' }, { $set: { state: encodePayload({ value: 'second' }) } });
    expect(await check()).toMatchObject({ ok: false, wrongState: 1 });
  });
});

describe('a short run against a real API process', () => {
  const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

  it('passes with lost answers injected: nothing lost, nothing doubled, restores verified', async () => {
    const db = `undo_load_${crypto.randomBytes(4).toString('hex')}`;
    dbs.push(db);
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'apps/api/src/server.js')], {
      env: { ...process.env, NODE_ENV: 'development', MONGODB_URI: uriFor(db), PORT: String(port), TEST_INSTALLATION: 'true', WORKER_INLINE: 'true', APP_URL: 'http://localhost:5173', LOG_LEVEL: 'error', RATE_LIMIT_KEY_PER_MIN: '100000', RATE_LIMIT_USER_PER_MIN: '100000', RATE_LIMIT_AUTH_PER_15_MIN: '100000' },
      stdio: 'ignore',
    });
    try {
      const origin = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 60; i += 1) {
        try { if ((await fetch(`${origin}/health/ready`)).ok) break; } catch { /* starting */ }
        await new Promise((r) => { setTimeout(r, 250); });
      }
      const email = `load-${crypto.randomBytes(3).toString('hex')}@example.com`;
      const call = async (p, body, method = 'POST') => (await fetch(`${origin}/api/v1${p}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
      await call('/auth/register', { name: 'Load', email, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true });
      const [mail] = (await call(`/dev/outbox?to=${encodeURIComponent(email)}`, undefined, 'GET')).data;
      await call('/auth/verify-email', { token: tokenFrom(mail) });
      await connection.useDb(db, { useCache: false }).collection('users').updateOne({ email }, { $set: { platformRole: 'admin' } });
      process.env.LOAD_PASSWORD = PASSWORD;
      process.env.LOAD_MONGODB_URI = base.toString();
      const report = await runLoad({ target: origin, email, rate: 40, duration: 5, records: 30, batch: 1, clients: 2, writers: 4, hot: 3, updates: 40, restores: 4, 'lost-answers': 0.25, 'mongo-db': db, 'drain-limit': 60, 'min-rate-share': 0.8 });
      expect(report.checks.phase1, JSON.stringify(report.checks.phase1)).toMatchObject({ ok: true, lost: 0, duplicates: 0 });
      expect(report.checks.phase2, JSON.stringify(report.checks.phase2)).toMatchObject({ ok: true, lost: 0, duplicates: 0, versionGaps: 0 });
      // At least one change per record. How many more depends on the machine (pacing is tested above).
      expect(report.throughput.events).toBeGreaterThanOrEqual(30);
      expect(report.throughput.lostAnswers).toBeGreaterThan(0);
      expect(report.restores).toMatchObject({ requested: 4, succeeded: 4, valuesBack: 4 });
      // Throughput depends on what else this machine runs (the pacing has its own test above); the rest may not fail.
      expect(report.verdict, JSON.stringify(report.verdict)).toMatchObject({ noLostOrDuplicate: true, backlogDrained: true, restoresSucceeded: true });
      expect(typeof report.verdict.rateReached).toBe('boolean');
      // The API started as a test installation recorded that in its database (the drill checks it).
      expect(await connection.useDb(db, { useCache: false }).collection('installationmarks').findOne({ _id: 'installation' })).toMatchObject({ testInstallation: true });
      // The plan limit lifted for the run is back.
      const plan = await connection.useDb(db, { useCache: false }).collection('plans').findOne({ key: 'free' });
      expect(plan.limits.monthlyEvents).toBe(10_000);
    } finally {
      delete process.env.LOAD_PASSWORD;
      delete process.env.LOAD_MONGODB_URI;
      child.kill('SIGTERM');
    }
  }, 180_000);
});
