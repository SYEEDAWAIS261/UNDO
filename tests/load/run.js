// Load and reliability test of a running UNDO TEST installation. See docs/LOAD-TESTING.md.
//
//   LOAD_PASSWORD=... LOAD_MONGODB_URI=mongodb://127.0.0.1:27019/?directConnection=true \
//     npm run load -- --target http://localhost:8080 --email admin@example.com --rate 200 --duration 300
//
// Refuses a target that does not report TEST_INSTALLATION=true. The account must be a platform
// administrator (npm run admin:create). LOAD_MONGODB_URI is used read-only, for the integrity check.
//
// Phases: 1 throughput at --rate for --duration, each record's changes in order
//         2 contention: --writers writers change the same --hot records at once
//         3 restores: --restores restores requested, approved, applied by an SDK worker, verified
// After phases 1 and 2 the stored history is checked exactly: nothing lost, nothing stored twice,
// versions without gaps and in order, last state right. The job backlog must drain afterwards.
//
// Faults: --lost-answers 0.01 drops that share of answers after UNDO processed the request (the SDK
//         retries with the same idempotency key); --restart-api 60 restarts the API container after
//         60 s (needs --compose). Writes load-report.json and load-report.md to --out.
// Exit codes: 0 passed, 1 failed or refused.
import crypto from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LoadError, assertTestInstallation, lossyFetch, openLoop, parseArgs, percentiles, restartService, sleep, startMonitor, userApi } from './lib.js';
import { verifyRun } from './integrity.js';

const { Undo } = createRequire(import.meta.url)('@undo/sdk');
const quiet = { debug() {}, info() {}, warn() {}, error() {}, log() {} };

const SPEC = {
  flags: ['keep'],
  values: ['target', 'email', 'rate', 'duration', 'records', 'batch', 'clients', 'writers', 'hot', 'updates', 'restores', 'lost-answers', 'restart-api', 'compose', 'out', 'mongo-db', 'drain-limit', 'min-rate-share'],
  defaults: { rate: '200', duration: '300', records: '2000', batch: '1', clients: '4', writers: '8', hot: '10', updates: '400', restores: '100', 'lost-answers': '0', 'mongo-db': 'undo', 'drain-limit': '60', 'min-rate-share': '0.98' },
};

async function signIn(api, email, password) {
  const data = await api('POST', '/auth/login', { email, password });
  if (data.twoFactorRequired) throw new LoadError('USAGE', 'The load account uses two-factor authentication. Use an account without it on the test installation');
  return data.accessToken;
}

export async function runLoad(options, { log = () => {}, hooks = {} } = {}) {
  const o = Object.fromEntries(Object.entries(options).map(([k, v]) => [k, /^[\d.]+$/.test(String(v)) ? Number(v) : v]));
  if (!o.target) throw new LoadError('USAGE', '--target is required');
  if (!o.email || !process.env.LOAD_PASSWORD) throw new LoadError('USAGE', '--email and LOAD_PASSWORD are required');
  if (!process.env.LOAD_MONGODB_URI) throw new LoadError('USAGE', 'LOAD_MONGODB_URI is required for the integrity check (read-only)');
  await assertTestInstallation(o.target);
  const compose = o.compose ? String(o.compose).split(',') : [];
  const runId = `load-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const report = { runId, target: o.target, startedAt: new Date().toISOString(), settings: { rate: o.rate, durationSeconds: o.duration, records: o.records, batch: o.batch, clients: o.clients, writers: o.writers, hot: o.hot, updates: o.updates, restores: o.restores, lostAnswers: o['lost-answers'], restartApiAfterSeconds: o['restart-api'] ?? null }, checks: {}, result: 'FAILED' };

  const anon = userApi(o.target);
  const token = await signIn(anon, o.email, process.env.LOAD_PASSWORD);
  const api = userApi(o.target, token);
  const me = await api('GET', '/me');
  if (me.platformRole !== 'admin') throw new LoadError('USAGE', 'The load account must be a platform administrator (npm run admin:create -- <email>)');
  const [organization] = await api('GET', '/organizations');

  // The run's events must not hit the plan's monthly limit: lifted for the run, put back after.
  const { plan } = await api('GET', `/usage?organizationId=${organization.id}`);
  const fullPlan = (await api('GET', '/admin/plans')).find((p) => p.key === plan.key);
  const planBody = (limits) => ({ name: fullPlan.name, description: fullPlan.description, price: { amount: fullPlan.price?.amount ?? null, currency: fullPlan.price?.currency || 'USD' }, limits, capabilities: fullPlan.capabilities, features: fullPlan.features, isPublic: fullPlan.isPublic });
  let project;
  let stopped = false;
  const counters = { lostAnswers: 0, failedSends: 0, retriedSends: 0 };
  const lossy = lossyFetch(o['lost-answers'], counters);
  // Runs once: at the end, or at once when the run is interrupted (Ctrl+C, SIGTERM, a CI timeout).
  let cleaned;
  const cleanup = () => {
    stopped = true;
    cleaned ||= (async () => {
      await api('PUT', `/admin/plans/${plan.key}`, planBody(fullPlan.limits)).catch((error) => { report.planRestoreError = error.message; });
      if (project && !o.keep) await api('DELETE', `/projects/${project.id}`, { confirmName: project.name }).catch((error) => { report.projectDeleteError = error.message; });
      return report;
    })();
    return cleaned;
  };
  hooks.cleanup = cleanup;
  await api('PUT', `/admin/plans/${plan.key}`, planBody({ ...fullPlan.limits, monthlyEvents: null }));

  const monitor = startMonitor({ api, compose });
  try {
    ({ project } = await api('POST', '/projects', { name: `Load ${runId}`, environment: 'staging', integrationType: 'sdk' }));
    const keys = [];
    for (let i = 0; i < o.clients; i += 1) keys.push(await api('POST', `/projects/${project.id}/credentials`, { name: `Load client ${i + 1}`, scopes: ['events:write', 'restores:handle'] }));
    const client = (key) => new Undo({
      projectId: project.id, publicKey: key.publicKey, secretKey: key.secretKey, baseUrl: `${o.target.replace(/\/$/, '')}/api/v1`,
      failMode: 'closed', logger: quiet, maxRetries: 8, retryBaseMs: 100, fetch: (url, init) => (stopped ? Promise.reject(new TypeError('load run stopped')) : lossy(url, init)),
    });
    const clients = keys.map(client);

    // ---------------------------------------------------------------- phase 1: throughput
    const resource = `load-${runId}`;
    const lanes = Array.from({ length: o.records }, (_, i) => ({ id: `r${i}`, seq: 0, busy: false }));
    const expected = new Map(lanes.map((l) => [l.id, { acked: [], last: null }]));
    const latencies = [];
    let cursor = 0;
    const take = () => {
      const unit = [];
      for (let tried = 0; tried < lanes.length && unit.length < o.batch; tried += 1) {
        const lane = lanes[cursor];
        cursor = (cursor + 1) % lanes.length;
        if (!lane.busy) { lane.busy = true; unit.push(lane); }
      }
      return unit.length ? unit : null;
    };
    let sent = 0;
    let acknowledged = 0;
    const send = async (unit, dueAt) => {
      const c = clients[sent++ % clients.length];
      const changes = unit.map((lane) => {
        const seq = lane.seq + 1;
        const value = crypto.randomBytes(6).toString('hex');
        return { lane, seq, value, change: { resource, resourceId: lane.id, operation: seq === 1 ? 'CREATE' : 'UPDATE', ...(seq === 1 ? {} : { before: { value: expected.get(lane.id).last.value, seq: seq - 1 } }), after: { value, seq }, status: 'COMMITTED', idempotencyKey: `${runId}:${lane.id}:${seq}`, metadata: { run: runId, seq }, actor: { id: 'load', name: 'Load test' } } };
      });
      // A send that keeps failing is repeated with the same key until UNDO acknowledges it.
      for (let attempt = 0; ; attempt += 1) {
        try {
          if (changes.length === 1) await c.capture(changes[0].change);
          else {
            const { results } = await c.captureBatch(changes.map((x) => x.change), { throwOnError: true });
            const bad = results.find((r) => !r.ok);
            if (bad) throw new LoadError('ITEM_FAILED', bad.error?.message || 'a batch item failed');
          }
          break;
        } catch (error) {
          counters.failedSends += 1;
          if (attempt >= 20) throw error;
          counters.retriedSends += 1;
          await sleep(500);
        }
      }
      latencies.push(performance.now() - dueAt);
      acknowledged += changes.length;
      for (const { lane, seq, value } of changes) {
        lane.seq = seq;
        const exp = expected.get(lane.id);
        exp.acked.push(seq);
        exp.last = { value };
        lane.busy = false;
      }
    };
    let restart;
    if (o['restart-api'] && compose.length) restart = sleep(o['restart-api'] * 1000).then(() => restartService(compose, 'api')).then((ok) => { report.apiRestarted = ok; });
    log(`Phase 1: ${o.rate} events/s for ${o.duration} s on ${o.records} records`);
    const paced = await openLoop({ rate: o.rate / o.batch, durationMs: o.duration * 1000, take, run: send });
    await restart;
    const events = acknowledged;
    report.throughput = {
      events, achievedPerSecond: Math.round((events / (paced.elapsedMs / 1000)) * 10) / 10, elapsedSeconds: Math.round(paced.elapsedMs / 100) / 10,
      latencyMs: percentiles(latencies), generatorWaitedSlots: paced.waitedSlots, unissuedSlots: paced.unissuedSlots, maxStartLagMs: paced.maxStartLagMs, ...counters,
    };

    // The background jobs the load caused must finish.
    const drainStart = performance.now();
    let drained = false;
    while (performance.now() - drainStart < o['drain-limit'] * 1000 * 3) {
      const h = await api('GET', '/admin/health');
      if (h.jobs.queued === 0 && h.jobs.running === 0) { drained = true; break; }
      await sleep(1000);
    }
    report.jobs = { drained, drainSeconds: Math.round((performance.now() - drainStart) / 100) / 10 };
    report.checks.phase1 = await verifyRun({ mongoUri: process.env.LOAD_MONGODB_URI, db: o['mongo-db'], projectPublicId: project.id, resource, expected });

    // ---------------------------------------------------------------- phase 2: contention
    log(`Phase 2: ${o.writers} writers on ${o.hot} records, ${o.updates} changes`);
    const hotResource = `${resource}-hot`;
    const hot = new Map(Array.from({ length: o.hot }, (_, i) => [`h${i}`, { acked: [], values: new Map(), next: 0 }]));
    let remaining = o.updates;
    const hotLatency = [];
    await Promise.all(Array.from({ length: o.writers }, async (_, w) => {
      const c = clients[w % clients.length];
      while (remaining > 0) {
        remaining -= 1;
        const id = `h${crypto.randomInt(o.hot)}`;
        const exp = hot.get(id);
        exp.next += 1;
        const seq = exp.next;
        const value = `${w}-${crypto.randomBytes(4).toString('hex')}`;
        exp.values.set(seq, value);
        const start = performance.now();
        await c.capture({ resource: hotResource, resourceId: id, operation: seq === 1 ? 'CREATE' : 'UPDATE', ...(seq === 1 ? {} : { before: { value: 'unknown' } }), after: { value }, status: 'COMMITTED', idempotencyKey: `${runId}:hot:${id}:${seq}`, metadata: { run: runId, seq, writer: w } });
        hotLatency.push(performance.now() - start);
        exp.acked.push(seq);
      }
    }));
    report.contention = { changes: o.updates, latencyMs: percentiles(hotLatency) };
    report.checks.phase2 = await verifyRun({ mongoUri: process.env.LOAD_MONGODB_URI, db: o['mongo-db'], projectPublicId: project.id, resource: hotResource, expected: hot, ordered: false });

    // ---------------------------------------------------------------- phase 3: restores
    log(`Phase 3: ${o.restores} restores`);
    const restoreResource = `${resource}-restore`;
    const live = new Map();
    const worker = clients[0];
    worker.registerHandler(restoreResource, {
      applyFields: async (restore) => {
        const current = live.get(restore.resourceId) || {};
        for (const c of restore.changes) {
          const now = Object.hasOwn(current, c.field) ? { exists: true, value: current[c.field] } : { exists: false };
          if (now.exists !== c.expected.exists || (now.exists && now.value !== c.expected.value)) return { status: 'conflict', conflicts: [c.field], current: { [c.field]: now } };
        }
        for (const c of restore.changes) { if (c.action === 'set') current[c.field] = c.value; else delete current[c.field]; }
        live.set(restore.resourceId, current);
        return { status: 'applied', after: Object.fromEntries(restore.changes.map((c) => [c.field, Object.hasOwn(current, c.field) ? { exists: true, value: current[c.field] } : { exists: false }])) };
      },
    });
    await worker.syncHandlers();
    const ids = [];
    for (let i = 0; i < o.restores; i += 1) {
      const id = `x${i}`;
      await worker.capture({ resource: restoreResource, resourceId: id, operation: 'CREATE', after: { price: 100 }, status: 'COMMITTED' });
      const { event } = await worker.capture({ resource: restoreResource, resourceId: id, operation: 'UPDATE', before: { price: 100 }, after: { price: 1 }, status: 'COMMITTED' });
      live.set(id, { price: 1 });
      const { currentVersion } = await api('POST', '/recovery/preview', { eventId: event.id });
      ids.push((await api('POST', '/recovery/requests', { eventId: event.id, expectedVersion: currentVersion })).id);
    }
    const stopWorker = worker.startRestoreWorker({ intervalMs: 200 });
    const approvedAt = new Map();
    for (const id of ids) { await api('POST', `/recovery/requests/${id}/approve`); approvedAt.set(id, Date.now()); }
    const finished = new Map();
    const deadline = Date.now() + 300_000;
    while (finished.size < ids.length && Date.now() < deadline) {
      for (const id of ids) {
        if (finished.has(id)) continue;
        const r = await api('GET', `/recovery/requests/${id}`);
        if (r.finishedAt) finished.set(id, r);
      }
      await sleep(500);
    }
    await stopWorker.stop?.();
    const durations = [...finished.values()].map((r) => {
      const at = (s) => new Date(r.timeline.find((t) => t.status === s)?.at || 0).getTime();
      return { approvedToExecuting: at('EXECUTING') - at('QUEUED'), approvedToDone: new Date(r.finishedAt).getTime() - at('QUEUED') };
    });
    const succeeded = [...finished.values()].filter((r) => r.status === 'SUCCEEDED').length;
    report.restores = { requested: ids.length, succeeded, notFinished: ids.length - finished.size, valuesBack: [...live.values()].filter((v) => v.price === 100).length, approvedToPickupMs: percentiles(durations.map((d) => d.approvedToExecuting)), approvedToVerifiedMs: percentiles(durations.map((d) => d.approvedToDone)) };

    // ---------------------------------------------------------------- verdict
    const share = report.throughput.achievedPerSecond / o.rate;
    report.verdict = {
      rateReached: share >= o['min-rate-share'],
      noLostOrDuplicate: report.checks.phase1.ok && report.checks.phase2.ok,
      backlogDrained: drained && report.jobs.drainSeconds <= o['drain-limit'],
      restoresSucceeded: succeeded === ids.length && report.restores.valuesBack === ids.length,
    };
    report.result = Object.values(report.verdict).every(Boolean) ? 'PASSED' : 'FAILED';
  } finally {
    await monitor.stop();
    report.monitor = summarizeMonitor(monitor);
    await cleanup();
    report.finishedAt = new Date().toISOString();
  }
  return report;
}

function summarizeMonitor({ samples, docker }) {
  const ok = samples.filter((s) => !s.error);
  const max = (k) => (ok.length ? Math.max(...ok.map((s) => s[k] ?? 0)) : null);
  return {
    samples: samples.length, failedSamples: samples.length - ok.length,
    maxQueuedJobs: max('queued'), maxOldestWaitingJobSeconds: max('oldestWaitingJobSeconds'), maxApiMemoryMb: max('memoryMb'), maxLoadAverage: max('loadAverage'), maxDbLatencyMs: max('dbLatencyMs'),
    minWorkersUp: ok.length ? Math.min(...ok.map((s) => s.workersUp)) : null,
    docker: docker.at(-1)?.stats || null,
  };
}

export function markdown(r) {
  const t = r.throughput || {};
  const lines = [
    `# Load test ${r.runId}: ${r.result}`, '',
    `Target ${r.target}, ${r.startedAt} to ${r.finishedAt}.`, '',
    '| Measure | Value |', '| --- | --- |',
    `| Events sent and acknowledged | ${t.events ?? '-'} at ${t.achievedPerSecond ?? '-'}/s (target ${r.settings.rate}/s) |`,
    `| Capture latency p50 / p95 / p99 | ${t.latencyMs ? `${t.latencyMs.p50} / ${t.latencyMs.p95} / ${t.latencyMs.p99} ms` : '-'} |`,
    `| Answers lost on purpose, retries | ${t.lostAnswers ?? 0}, ${t.retriedSends ?? 0} |`,
    `| Lost / duplicated / out of order (phase 1) | ${r.checks.phase1 ? `${r.checks.phase1.lost} / ${r.checks.phase1.duplicates} / ${r.checks.phase1.outOfOrder}` : '-'} |`,
    `| Contention: lost / duplicated / version gaps | ${r.checks.phase2 ? `${r.checks.phase2.lost} / ${r.checks.phase2.duplicates} / ${r.checks.phase2.versionGaps}` : '-'} |`,
    `| Job backlog drained | ${r.jobs ? `${r.jobs.drained ? 'yes' : 'NO'}, after ${r.jobs.drainSeconds} s` : '-'} |`,
    `| Restores verified | ${r.restores ? `${r.restores.succeeded} of ${r.restores.requested}` : '-'} |`,
    `| Restore: approval to pick-up p50 / p95 | ${r.restores ? `${r.restores.approvedToPickupMs.p50} / ${r.restores.approvedToPickupMs.p95} ms` : '-'} |`,
    `| Restore: approval to verified p50 / p95 | ${r.restores ? `${r.restores.approvedToVerifiedMs.p50} / ${r.restores.approvedToVerifiedMs.p95} ms` : '-'} |`,
    `| Most jobs waiting, oldest wait | ${r.monitor ? `${r.monitor.maxQueuedJobs}, ${r.monitor.maxOldestWaitingJobSeconds} s` : '-'} |`,
    `| API memory, load average (max) | ${r.monitor ? `${r.monitor.maxApiMemoryMb} MB, ${r.monitor.maxLoadAverage}` : '-'} |`,
  ];
  if (r.verdict) lines.push('', `Verdict: ${Object.entries(r.verdict).map(([k, v]) => `${k} ${v ? 'yes' : 'NO'}`).join(', ')}.`);
  if (r.error) lines.push('', `Stopped: ${r.error}`);
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), SPEC);
  const out = args.out || 'load-results';
  await mkdir(out, { recursive: true });
  let report;
  const hooks = {};
  const interrupt = async (signal) => {
    console.error(`${signal}: putting the plan limit back and removing the load project`);
    const report = await hooks.cleanup?.();
    if (report?.planRestoreError) console.error(`The plan limit could NOT be put back (${report.planRestoreError}). Restore it in Admin, Plans before other runs.`);
    process.exit(130);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    report = await runLoad(args, { log: (m) => console.log(m), hooks });
  } catch (error) {
    if (error instanceof LoadError && ['USAGE', 'NOT_A_TEST_INSTALLATION', 'TARGET_UNREACHABLE'].includes(error.code)) throw error;
    report = { result: 'FAILED', error: `${error.code || error.name}: ${error.message}`, settings: {}, checks: {} };
  }
  await writeFile(path.join(out, 'load-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(out, 'load-report.md'), markdown(report));
  console.log(`Load test ${report.result}. Report: ${path.join(out, 'load-report.md')}`);
  if (report.result !== 'PASSED') process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Load test refused: ${error.message}`); process.exitCode = 1; });
}
