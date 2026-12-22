// Worker heartbeat (Phase 1, E1): workers report in, the admin health page shows them, the container
// health check fails once a worker stops reporting, and a worker that stops cleanly removes its entry.
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, startApi, waitFor } from './harness.js';
import { InstallationMark, User, WorkerHeartbeat } from '../../apps/api/src/models/index.js';
import { markInstallation } from '../../apps/api/src/services/installation.service.js';
import { startWorker, WORKER_STALE_MS } from '../../apps/api/src/jobs/queue.js';

const run = promisify(execFile);
const SCRIPT = path.join(fileURLToPath(new URL('../..', import.meta.url)), 'apps/api/src/scripts/worker-health.js');
const check = (uri) => run(process.execPath, [SCRIPT], { env: { ...process.env, NODE_ENV: 'development', MONGODB_URI: uri.toString() } })
  .then(({ stdout }) => ({ code: 0, out: stdout.trim() }), (e) => ({ code: e.code, out: String(e.stdout).trim() }));

let api;
let admin;
beforeAll(async () => {
  api = await startApi();
  admin = await createAccount(api);
  await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
});
afterAll(() => api.stop());

describe('worker heartbeat', () => {
  it('shows the running worker on the health page, and the health check passes for this host', async () => {
    const me = `${os.hostname()}:${process.pid}`;
    await waitFor(async () => WorkerHeartbeat.exists({ _id: me }), { message: 'heartbeat' });
    const health = (await admin.get('/admin/health').expect(200)).body.data;
    const worker = health.workers.find((w) => w.host === os.hostname());
    expect(worker).toMatchObject({ up: true, jobsRunning: expect.any(Number) });
    expect(health.workerLastSeenSeconds).toBeLessThan(5);
    expect(JSON.stringify(health.workers)).not.toContain(String(process.pid));
    const ok = await check(api.dbUri);
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/^Worker last reported \d+ s ago$/);
  });

  it('marks a worker that stopped reporting as down, and the health check then fails', async () => {
    const old = new Date(Date.now() - WORKER_STALE_MS - 5000);
    await WorkerHeartbeat.updateMany({}, { $set: { seenAt: old } });
    const health = (await admin.get('/admin/health').expect(200)).body.data;
    expect(health.workers.every((w) => w.up === false)).toBe(true);
    const stale = await check(api.dbUri);
    expect(stale.code).toBe(1);
    expect(stale.out).toContain('too long');
    await WorkerHeartbeat.deleteMany({});
    const none = await check(api.dbUri);
    expect(none).toEqual({ code: 1, out: 'No worker has reported on this host' });
  });

  it('fails the check without printing the address when the database cannot be reached', async () => {
    const result = await check('mongodb://user:hunter2@127.0.0.1:9/x?serverSelectionTimeoutMS=500');
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/^Health check failed: \w+$/);
    expect(result.out).not.toContain('hunter2');
  }, 20_000);

  it('records that this is not a test installation, for the recovery drill to read', async () => {
    await markInstallation({ warn() {} });
    expect(await InstallationMark.findById('installation').lean()).toMatchObject({ testInstallation: false, markedAt: expect.any(Date) });
  });

  it('removes its entry when a worker stops cleanly', async () => {
    const stop = startWorker({});
    const me = `${os.hostname()}:${process.pid}`;
    await waitFor(async () => WorkerHeartbeat.exists({ _id: me }), { message: 'heartbeat' });
    await stop();
    expect(await WorkerHeartbeat.exists({ _id: me })).toBeNull();
  });
});
