/*
 * Randomized check of the history engine, plus index use. A record lives through random creates,
 * updates, deletes and recreations. Its changes are confirmed in random order and some of its
 * writes fail. Afterwards UNDO's known state must equal the real record.
 *
 * The seed is printed with a failure. Set FUZZ_SEED to repeat one run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, shared, startApi } from './harness.js';
import { Event, Job, Project, RecoveryRequest, ResourceState } from '../../apps/api/src/models/index.js';

let api; let account; let project; let undo; let projectId;
beforeAll(async () => {
  api = await startApi();
  account = await createAccount(api);
  project = await createProject(account);
  undo = createClient(api, project);
  projectId = (await Project.findOne({ publicId: project.id }))._id;
});
afterAll(() => api.stop());

function randomizer(seed) {
  let s = seed;
  const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

const FIELDS = ['price', 'stock', 'specs.ram', 'specs.cpu', 'tags', 'note'];
function mutate(record, r) {
  let after = record;
  for (let i = 0; i <= r.int(2); i += 1) {
    const field = r.pick(FIELDS);
    if (r.next() < 0.2) after = shared.unsetPath(after, field);
    else after = shared.setPath(after, field, field === 'tags' ? [r.int(5), r.int(5)] : r.pick([r.int(100), null, `v${r.int(100)}`, { deep: r.int(9) }]));
  }
  return after;
}

async function run(seed) {
  const r = randomizer(seed);
  const key = { resource: 'thing', resourceId: `s${seed}` };
  let live = null;
  const captured = [];
  const seen = new Map(); // version -> what UNDO knew right after confirming it
  const settle = async (c) => {
    if (c.failed) { await c.item.fail(); return; }
    const { version } = await c.item.commit();
    const { record } = (await account.get(`/resources/thing/${key.resourceId}/history?projectId=${project.id}&limit=1`)).body.meta;
    seen.set(version, record.deleted ? {} : record.state);
  };
  const start = Date.now() - 1_000_000;
  const steps = 6 + r.int(8);
  for (let i = 0; i < steps; i += 1) {
    const occurredAt = new Date(start + i * 1000);
    let operation = 'UPDATE';
    let after;
    if (!live) { operation = 'CREATE'; after = mutate({ price: 1, specs: {} }, r); } else if (r.next() < 0.12) operation = 'DELETE';
    else after = mutate(live, r);
    if (operation === 'UPDATE' && !shared.diff(live, after).length) continue;
    const item = await undo.capture({ ...key, operation, ...(live ? { before: live } : {}), ...(after ? { after } : {}), occurredAt });
    const failed = r.next() < 0.15;
    captured.push({ item, failed });
    if (!failed) live = operation === 'DELETE' ? null : after;
    // Some changes are confirmed at once, others much later.
    if (r.next() < 0.4) await settle(captured.splice(r.int(captured.length), 1)[0]);
  }
  while (captured.length) await settle(captured.splice(r.int(captured.length), 1)[0]);

  const state = await ResourceState.findOne({ project: projectId, ...key });
  if (!state) { expect(live).toBeNull(); return; }
  const { record } = (await account.get(`/resources/thing/${key.resourceId}/history?projectId=${project.id}`).expect(200)).body.meta;
  expect(record.deleted, 'deleted').toBe(live === null);
  if (live) expect(record.state).toEqual(live);
  // Versions are gapless, and each one is rebuilt exactly as it was.
  const versions = await Event.find({ project: projectId, ...key, version: { $exists: true } }).sort({ version: 1 }).distinct('version');
  expect(versions).toEqual(versions.map((_, i) => i + 1));
  for (const v of versions) {
    const { changes } = await undo.compareVersions({ ...key, from: v });
    expect(shared.applyChanges(seen.get(v), changes), `version ${v}`).toEqual(seen.get(versions.at(-1)));
  }
  expect(await Event.countDocuments({ project: projectId, ...key, status: 'COMMITTED', version: { $exists: false } })).toBe(0);
}

describe('history engine', () => {
  it('ends in the state of the real record, whatever order changes are confirmed in', async () => {
    const first = Number(process.env.FUZZ_SEED) || 1 + Math.floor(Math.random() * 1_000_000);
    const runs = process.env.FUZZ_SEED ? 1 : Number(process.env.FUZZ_RUNS) || 60;
    for (let i = 0; i < runs; i += 1) {
      const seed = first + i;
      try { await run(seed); } catch (error) { error.message = `FUZZ_SEED=${seed}: ${error.message}`; throw error; }
    }
  }, 600_000);
});

describe('database indexes', () => {
  const stages = (plan) => (plan ? [plan.stage, ...stages(plan.inputStage), ...(plan.inputStages || []).flatMap(stages)] : []);
  const p = () => projectId;
  it.each([
    ['activity list', () => Event.find({ project: p() }).sort({ occurredAt: -1, _id: -1 }).limit(25)],
    ['record history', () => Event.find({ project: p(), resource: 'thing', resourceId: 's1' }).sort({ occurredAt: -1, _id: -1 })],
    ['rebuilding a version', () => Event.find({ project: p(), resource: 'thing', resourceId: 's1', version: { $gt: 1 } }).sort({ version: -1 })],
    ['idempotency lookup', () => Event.find({ project: p(), idempotencyKey: 'x' })],
    ['event by id', () => Event.find({ publicId: 'x' })],
    ['detection window', () => Event.find({ project: p(), status: 'COMMITTED', committedAt: { $gte: new Date() } })],
    ['unconfirmed events', () => Event.find({ project: p(), status: 'PENDING' })],
    ['known state', () => ResourceState.find({ project: p(), resource: 'thing', resourceId: 's1' })],
    ['restores to approve', () => RecoveryRequest.find({ project: p(), status: 'PENDING_APPROVAL' })],
    ['restores to expire', () => RecoveryRequest.find({ status: 'QUEUED', expiresAt: { $lt: new Date() } })],
    ['next job', () => Job.find({ status: 'queued', runAt: { $lte: new Date() } }).sort({ runAt: 1 })],
  ])('%s uses an index and no in-memory sort', async (_name, query) => {
    const explained = await query().explain('queryPlanner');
    const used = stages(explained.queryPlanner.winningPlan.queryPlan || explained.queryPlanner.winningPlan);
    expect(used).not.toContain('COLLSCAN');
    expect(used).not.toContain('SORT');
  });
});
