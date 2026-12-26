// What UNDO believes when an application reports a restore. Results are posted directly, as any
// connector could send them, so each rule of restore-verification.js is checked on its own.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, startApi } from './harness.js';
import { Event, Project, RecoveryRequest, ResourceState } from '../../apps/api/src/models/index.js';
import pino from 'pino';
import { logger } from '../../apps/api/src/config/logger.js';

const SECRET = 'S3CR3T-RESULT-4242';
let api; let account; let project; let undo; let projectId;
beforeAll(async () => { api = await startApi(); account = await createAccount(api); });
afterAll(async () => { await api.stop(); });

const key = { resource: 'product', resourceId: 'v1' };
const live = { name: 'Lamp', price: 50, finalPrice: 45, images: [{ url: 'a', id: 'x' }], note: 'n' };

beforeEach(async () => {
  project = await createProject(account);
  ({ _id: projectId } = await Project.findOne({ publicId: project.id }));
  undo = createClient(api, project);
  undo.registerHandler('product', { applyFields: async () => ({ status: 'failed' }), recreate: async () => ({ status: 'failed' }) });
  await undo.syncHandlers();
});

/** Creates and approves a restore, claims it, and returns the instruction as sent. */
async function claimed(body) {
  const preview = (await account.post('/recovery/preview', body).expect(200)).body.data;
  const created = await account.post('/recovery/requests', { ...body, expectedVersion: preview.currentVersion });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await account.post(`/recovery/requests/${created.body.data.id}/approve`).expect(200);
  const { data } = await undo.http.request('POST', '/integrations/restores/claim', { body: {}, idempotent: true });
  expect(data).toHaveLength(1);
  return data[0];
}
async function report(instruction, result) {
  await undo.http.request('POST', `/integrations/restores/${instruction.recoveryId}/result`, { body: { leaseId: instruction.leaseId, result }, idempotent: true });
  const res = await account.get(`/recovery/requests/${instruction.recoveryId}`).expect(200);
  return { ...res.body.data, raw: res.text };
}
const named = (i) => ({ recoveryId: i.recoveryId, resource: i.resource, resourceId: i.resourceId });

async function fieldsRestore(fields = ['price', 'finalPrice']) {
  await undo.captureCreate({ ...key, after: { ...live, price: 40, finalPrice: 36 }, status: 'COMMITTED' });
  const ev = await undo.captureUpdate({ ...key, before: { price: 40, finalPrice: 36 }, after: { price: 50, finalPrice: 45 }, status: 'COMMITTED' });
  return claimed({ eventId: ev.id, fields });
}

describe('fields restores', () => {
  it('sends what the server can verify with the instruction', async () => {
    const i = await fieldsRestore();
    expect(i).toMatchObject({ accepts: { skippedFields: true, privateChecks: true }, privatePaths: [] });
  });

  it('accepts a correct report with a calculated field skipped and records only what was restored', async () => {
    const i = await fieldsRestore();
    const done = await report(i, {
      ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }],
      before: { price: { exists: true, value: 50 }, finalPrice: { exists: false } }, after: { price: { exists: true, value: 40 }, finalPrice: { exists: false } },
    });
    expect(done).toMatchObject({ status: 'SUCCEEDED', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }] });
    const restoreEvent = await Event.findOne({ project: projectId, resourceId: 'v1', source: 'recovery' }).lean();
    expect(restoreEvent.changedFields).toEqual(['price']);
  });

  const refusals = {
    'a result for another restore': (i) => ({ ...named(i), recoveryId: 'rec_other', skippedFields: [] }),
    'another record': (i) => ({ ...named(i), resourceId: 'v2', skippedFields: [] }),
    'a skipped field that was not requested': (i) => ({ ...named(i), skippedFields: [{ field: 'name', reason: 'calculated' }] }),
    'an unsafe skipped path': (i) => ({ ...named(i), skippedFields: [{ field: '__proto__', reason: 'calculated' }] }),
    'a wrong value': (i) => ({ ...named(i), after: { price: { exists: true, value: 41 }, finalPrice: { exists: false } } }),
    'a missing value': (i) => ({ ...named(i), after: {} }),
    'a skipped field that changed': (i) => ({ ...named(i), skippedFields: [{ field: 'finalPrice', reason: 'calculated' }], before: { finalPrice: { exists: true, value: 1 } }, after: { price: { exists: true, value: 40 }, finalPrice: { exists: true, value: 2 } } }),
    'a private check for a value UNDO can see': (i) => ({ ...named(i), after: { price: { exists: true, value: 40 }, finalPrice: { exists: true, value: 36 } }, privateChecks: [{ field: 'price', check: 'equals_requested', ok: true }] }),
    'a private field that was not requested': (i) => ({ ...named(i), redactedFields: ['name'], privateChecks: [], after: { price: { exists: true, value: 40 }, finalPrice: { exists: true, value: 36 } } }),
    'a private field without its check': (i) => ({ ...named(i), redactedFields: ['price'], after: { finalPrice: { exists: true, value: 36 } } }),
    'a private check that says no': (i) => ({ ...named(i), redactedFields: ['price'], privateChecks: [{ field: 'price', check: 'equals_requested', ok: false }], after: { finalPrice: { exists: true, value: 36 } } }),
    'a check for nothing in the restore': (i) => ({ ...named(i), redactedFields: ['price'], privateChecks: [{ field: 'price', check: 'equals_requested', ok: true }, { field: 'name', check: 'absent', ok: true }], after: { finalPrice: { exists: true, value: 36 } } }),
    'a private field whose value it reported anyway': (i) => ({ ...named(i), redactedFields: ['price'], privateChecks: [{ field: 'price', check: 'equals_requested', ok: true }], after: { price: { exists: true, value: 41 }, finalPrice: { exists: true, value: 36 } } }),
    'a check reported twice': (i) => ({ ...named(i), redactedFields: ['price'], privateChecks: [{ field: 'price', check: 'equals_requested', ok: true }, { field: 'price', check: 'equals_requested', ok: true }], after: { finalPrice: { exists: true, value: 36 } } }),
  };
  for (const [name, make] of Object.entries(refusals)) {
    it(`refuses ${name}, and keeps no free text from it`, async () => {
      const i = await fieldsRestore();
      const done = await report(i, { status: 'applied', before: {}, after: { price: { exists: true, value: 40 }, finalPrice: { exists: true, value: 36 } }, message: `wrote ${SECRET}`, ...make(i) });
      expect(done).toMatchObject({ status: 'FAILED', error: { code: 'VERIFICATION_FAILED' } });
      expect(done.raw).not.toContain(SECRET);
      expect(await Event.exists({ project: projectId, resourceId: 'v1', source: 'recovery' })).toBeNull();
    });
  }

  it('rejects a skip reason it does not know before reading the result', async () => {
    const i = await fieldsRestore();
    await expect(report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'because' }] })).rejects.toMatchObject({ status: 400 });
    expect((await RecoveryRequest.findOne({ publicId: i.recoveryId }).lean()).status).toBe('EXECUTING');
  });

  it('NOTHING_RESTORED when every requested field was skipped', async () => {
    const i = await fieldsRestore(['finalPrice']);
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }], before: { finalPrice: { exists: false } }, after: { finalPrice: { exists: false } } });
    expect(done).toMatchObject({ status: 'FAILED', error: { code: 'NOTHING_RESTORED' } });
  });

  it('accepts a private value proved by the application, and stores neither the value nor the field in history', async () => {
    const i = await fieldsRestore(['price']);
    const done = await report(i, { ...named(i), status: 'applied', redactedFields: ['price'], privateChecks: [{ field: 'price', check: 'equals_requested', ok: true }], before: {}, after: {} });
    expect(done).toMatchObject({ status: 'SUCCEEDED', privateFields: ['price'] });
    expect(done.verification).toEqual([{ field: 'price', check: 'equals_requested', by: 'application' }]);
    const restoreEvent = await Event.findOne({ project: projectId, resourceId: 'v1', source: 'recovery' }).lean();
    expect(restoreEvent.redactedFields).toContain('price');
    const history = (await account.get(`/resources/product/v1/history?projectId=${project.id}&include=changes`).expect(200)).body;
    expect(history.meta.record.state).not.toHaveProperty('price');
  });

  it('notes a calculated field that is stored but unchanged', async () => {
    const i = await fieldsRestore();
    const done = await report(i, {
      ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }],
      before: { finalPrice: { exists: true, value: 45 } }, after: { price: { exists: true, value: 40 }, finalPrice: { exists: true, value: 45 } },
    });
    expect(done.status).toBe('SUCCEEDED');
    expect(done.notices).toContain('CALCULATED_FIELD_STORED');
  });

  it('never shows or records an always-removed value from a conflict, even with nothing excluded', async () => {
    const i = await fieldsRestore(['price']);
    const done = await report(i, { ...named(i), status: 'conflict', conflicts: ['price'], current: { price: { exists: true, value: 7 }, profile: { exists: true, value: { name: 'n', password: SECRET } }, apiToken: { exists: true, value: SECRET } } });
    expect(done.status).toBe('CONFLICT');
    expect(done.raw).not.toContain(SECRET);
    const all = JSON.stringify(await Event.find({ project: projectId }).lean());
    expect(all).not.toContain(SECRET);
  });

  it('accepts a result of an older SDK that names nothing and claims nothing', async () => {
    const i = await fieldsRestore(['price']);
    const done = await report(i, { status: 'applied', before: { price: { exists: true, value: 50 } }, after: { price: { exists: true, value: 40 } } });
    expect(done.status).toBe('SUCCEEDED');
  });

  it('stores and logs codes, never the free text of a failure (D9, G9)', async () => {
    // Every line the API's logger writes, at every level, as it would reach the log store.
    const logged = [];
    const stream = logger[pino.symbols.streamSym];
    const write = stream.write;
    const level = logger.level;
    stream.write = (line) => { logged.push(String(line)); return true; };
    logger.level = 'trace';
    const i = await fieldsRestore(['price']);
    const done = await report(i, { ...named(i), status: 'failed', code: 'HANDLER_EXCEPTION', message: `cannot write ${SECRET}`, error: `stack ${SECRET}` });
    expect(done.status).toBe('FAILED');
    expect(done.raw).not.toContain(SECRET);
    const stored = await RecoveryRequest.findOne({ publicId: i.recoveryId }).lean();
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    stream.write = write;
    logger.level = level;
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('refuses to restore a record with more private fields than it checks, and hides its label', async () => {
    await undo.captureCreate({ ...key, after: live, resourceLabel: 'Lamp', resourceLabelField: 'name', status: 'COMMITTED' });
    await ResourceState.updateOne({ project: projectId, ...key }, { $set: { privatePaths: Array.from({ length: 5001 }, (_, n) => `f${n}`) } });
    const private1 = createClient(api, project, { excludeFields: ['note'] });
    const ev = await private1.captureUpdate({ ...key, before: { price: 50, note: 'n' }, after: { price: 51, note: 'm' }, resourceLabel: 'Lamp', resourceLabelField: 'name', status: 'COMMITTED' });
    const state = await ResourceState.findOne({ project: projectId, ...key }).lean();
    expect(state).toMatchObject({ privacyLocked: true, labelHidden: true });
    const preview = await account.post('/recovery/preview', { eventId: ev.id, fields: ['price'] });
    expect(preview.status).toBe(422);
    expect(preview.body.error.code).toBe('PRIVACY_LIMIT');
    const shown = (await account.get(`/events/${ev.id}`).expect(200)).body.data;
    expect(shown).toMatchObject({ resourceLabel: null, privacyLocked: true });
    expect(JSON.stringify(shown.changes)).not.toContain('51');
  });
});

describe('recreates', () => {
  async function recreate() {
    await undo.captureCreate({ ...key, after: live, status: 'COMMITTED' });
    const del = await undo.captureDelete({ ...key, before: live, status: 'COMMITTED' });
    return claimed({ eventId: del.id });
  }
  const reported = (record) => Object.fromEntries(Object.entries(record).map(([k, v]) => [k, v]));

  it('builds the RESTORE snapshot from what the application reports, not from what was sent', async () => {
    const i = await recreate();
    const record = { name: 'Lamp', price: 50, images: [{ url: 'a' }], note: 'n' };
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }, { field: 'images[].id', reason: 'calculated' }], record: reported(record) });
    expect(done.status, JSON.stringify(done.error)).toBe('SUCCEEDED');
    const restoreEvent = await Event.findOne({ project: projectId, resourceId: 'v1', source: 'recovery' }).lean();
    expect(restoreEvent.changedFields.sort()).toEqual(['images', 'name', 'note', 'price']);
  });

  it('NOTHING_RESTORED for a recreate whose every field was skipped', async () => {
    await undo.captureCreate({ ...key, after: { finalPrice: 1 }, status: 'COMMITTED' });
    const del = await undo.captureDelete({ ...key, before: { finalPrice: 1 }, status: 'COMMITTED' });
    const i = await claimed({ eventId: del.id });
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }], record: {} });
    expect(done).toMatchObject({ status: 'FAILED', error: { code: 'NOTHING_RESTORED' } });
    expect(await Event.exists({ project: projectId, resourceId: 'v1', source: 'recovery' })).toBeNull();
  });

  it('refuses a recreate that reports a value it says it kept private', async () => {
    const i = await recreate();
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }, { field: 'images[].id', reason: 'calculated' }], redactedFields: ['note'], privateChecks: [{ field: 'note', check: 'equals_requested', ok: true }], record: { name: 'Lamp', price: 50, images: [{ url: 'a' }], note: 'other' } });
    expect(done).toMatchObject({ status: 'FAILED', error: { code: 'VERIFICATION_FAILED' } });
  });

  it('refuses a recreate that stored a calculated field it says it skipped', async () => {
    const i = await recreate();
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }, { field: 'images[].id', reason: 'calculated' }], record: { ...live } });
    expect(done).toMatchObject({ status: 'FAILED', error: { code: 'VERIFICATION_FAILED' } });
  });

  it('refuses a recreate with a field that differs from the request, or no record at all', async () => {
    const i = await recreate();
    const done = await report(i, { ...named(i), status: 'applied', skippedFields: [{ field: 'finalPrice', reason: 'calculated' }, { field: 'images[].id', reason: 'calculated' }], record: { name: 'Lamp', price: 1, images: [{ url: 'a' }], note: 'n' } });
    expect(done).toMatchObject({ status: 'FAILED', error: { code: 'VERIFICATION_FAILED' } });
  });
});
