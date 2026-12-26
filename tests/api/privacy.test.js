// Privacy of history: values of fields that are excluded now or were excluded before never leave
// the API, labels that show them are hidden for good, and nothing unchecked is returned when the
// privacy lookup fails. Every check reads the raw response text for a known secret.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, startApi, waitFor } from './harness.js';
import { EmailMessage, Event, Job, Notification, Project, ResourceState } from '../../apps/api/src/models/index.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';
import { evaluateProject } from '../../apps/api/src/services/detection.service.js';

const SECRET = 'S3CR3T-COST-9911';
const LABEL = 'S3CR3T-LABEL-7788';
const leaks = (res) => [SECRET, LABEL].filter((s) => JSON.stringify(res.body ?? res).includes(s) || String(res.text || '').includes(s));

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });

/** Makes every privacy lookup fail, as a timeout of the database would. Returns the undo. */
function breakPrivacy() {
  const original = Project.findById;
  Project.findById = function findById(...args) {
    const query = original.apply(this, args);
    const select = query.select.bind(query);
    query.select = (fields) => {
      const q = select(fields);
      if (String(fields).includes('historicalExcludedFields')) q.exec = () => Promise.reject(new Error('operation exceeded time limit'));
      return q;
    };
    return query;
  };
  return () => { Project.findById = original; };
}

const scrubbed = (project) => waitFor(async () => {
  const { _id } = await Project.findOne({ publicId: project.id });
  return !(await Job.exists({ type: 'privacy.scrub', 'payload.project': String(_id), status: { $in: ['queued', 'running'] } }));
}, { message: 'privacy cleanup', timeout: 15000 });

/** A project with one record whose history holds SECRET in a value and LABEL in its label. */
async function seed(account, { rule = false } = {}) {
  const project = await createProject(account);
  const undo = createClient(api, project);
  undo.registerHandler('product', { applyFields: async () => ({ status: 'failed', code: 'NOT_HERE' }) });
  await undo.syncHandlers();
  if (rule) await account.post(`/projects/${project.id}/rules`, { name: 'Prices', operation: 'UPDATE', field: 'price', threshold: 1, windowSeconds: 300, severity: 'high' }).expect(201);
  const key = { resource: 'product', resourceId: 'p1' };
  const record = { name: 'Laptop', price: 100, supplierNote: SECRET, codename: LABEL, specs: { ram: '8', vendorCode: SECRET } };
  await undo.captureCreate({ ...key, after: record, resourceLabel: LABEL, resourceLabelField: 'codename', status: 'COMMITTED' });
  const first = await undo.captureUpdate({ ...key, before: record, after: { ...record, price: 90, supplierNote: `${SECRET}-b` }, resourceLabel: LABEL, resourceLabelField: 'codename', status: 'COMMITTED' });
  const second = await undo.captureUpdate({ ...key, before: { price: 90 }, after: { price: 80 }, resourceLabel: LABEL, resourceLabelField: 'codename', status: 'COMMITTED' });
  // A label of unknown origin, as an older SDK sends it.
  await undo.captureUpdate({ resource: 'product', resourceId: 'p2', before: { price: 1, supplierNote: SECRET }, after: { price: 2, supplierNote: SECRET }, resourceLabel: SECRET, status: 'COMMITTED' });
  if (rule) {
    const { _id } = await Project.findOne({ publicId: project.id });
    await evaluateProject({ project: String(_id) });
  }
  const preview = (await account.post('/recovery/preview', { eventId: first.id, fields: ['price'] }).expect(200)).body.data;
  const created = await account.post('/recovery/requests', { eventId: first.id, fields: ['price'], expectedVersion: preview.currentVersion, acknowledgeNewerChanges: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const request = created.body.data;
  return { project, undo, key, first, second, request };
}

/** Every API surface that shows history, as raw responses. */
async function surfaces(account, { project, undo, key, first, second, request }) {
  const incident = (await account.get(`/incidents?projectId=${project.id}`)).body.data?.[0];
  const q = `projectId=${project.id}`;
  const out = {
    eventsList: await account.get(`/events?${q}&include=changes`),
    eventsSearchLabel: await account.get(`/events?${q}&q=${LABEL}`),
    eventsSearchSecret: await account.get(`/events?${q}&q=${SECRET}`),
    event: await account.get(`/events/${first.id}`),
    eventCompare: await account.get(`/events/${first.id}/compare`),
    event2: await account.get(`/events/${second.id}`),
    history: await account.get(`/resources/product/p1/history?${q}`),
    historyP2: await account.get(`/resources/product/p2/history?${q}`),
    versions: await account.get(`/resources/product/p1/compare?${q}&from=1`),
    preview: await account.post('/recovery/preview', { eventId: first.id }),
    previewFields: await account.post('/recovery/preview', { eventId: first.id, fields: ['supplierNote', 'price'] }),
    requests: await account.get(`/recovery/requests?${q}`),
    requestDetail: await account.get(`/recovery/requests/${request.id}`),
    dashboard: await account.get(`/dashboard?${q}`),
    analytics: await account.get('/usage/analytics'),
    exportCsv: await account.get(`/events/export?${q}`),
    notifications: await account.get('/notifications'),
    incidents: await account.get(`/incidents?${q}`),
    ...(incident ? { incident: await account.get(`/incidents/${incident.id}`) } : {}),
  };
  // The same routes with the project's API key, as the SDK calls them.
  for (const [name, call] of Object.entries({
    sdkHistory: () => undo.getHistory(key), sdkEvent: () => undo.getEvent(first.id),
    sdkVersions: () => undo.compareVersions({ ...key, from: 1 }), sdkPreview: () => undo.previewRestore({ eventId: first.id }),
  })) {
    try { out[name] = { body: await call(), status: 200 }; } catch (error) { out[name] = { body: { code: error.code, message: error.message }, status: error.status }; }
  }
  return out;
}

describe('history of fields excluded later (D8)', () => {
  let account; let seeded;
  beforeAll(async () => {
    account = await createAccount(api);
    seeded = await seed(account, { rule: true });
  });

  it('shows the values while nothing is excluded, so the checks below can find a leak', async () => {
    const all = await surfaces(account, seeded);
    expect(leaks(all.eventsList)).toEqual([SECRET, LABEL]);
    expect(leaks(all.event)).toEqual([SECRET, LABEL]);
    expect(all.incident.status).toBe(200);
  });

  it('hides old values, labels and label search on every surface once the fields are excluded', async () => {
    await account.patch(`/projects/${seeded.project.id}`, { excludedFields: ['supplierNote', 'codename', 'vendorCode'] }).expect(200);
    await scrubbed(seeded.project);
    const all = await surfaces(account, seeded);
    for (const [name, res] of Object.entries(all)) {
      expect(res.status, `${name}: ${JSON.stringify(res.body).slice(0, 300)}`).toBeLessThan(500);
      expect(leaks(res), name).toEqual([]);
    }
    const masked = all.event.body.data.changes.find((c) => c.field === 'supplierNote');
    expect(masked).toEqual({ field: 'supplierNote', hidden: true });
    expect(all.event.body.data).toMatchObject({ resourceLabel: null, labelHidden: true });
    expect(all.eventsSearchLabel.body.data).toEqual([]);
    expect(all.eventsSearchSecret.body.data).toEqual([]);
    // The record's other values are still there.
    expect(all.event.body.data.changes.find((c) => c.field === 'price')).toEqual({ field: 'price', before: 100, after: 90 });
    // A preview that includes a hidden field does not send its value either.
    expect(all.previewFields.status).toBeLessThan(500);
  });

  it('masks the label in the answer to a person who confirms a change', async () => {
    const pending = await seeded.undo.capture({ resource: 'product', resourceId: 'p1', operation: 'UPDATE', before: { price: 80 }, after: { price: 70 }, resourceLabel: LABEL });
    const res = await account.post(`/events/${pending.id}/commit`, {});
    expect(res.status).toBe(200);
    expect(leaks(res)).toEqual([]);
  });

  it('stores no label that comes from an excluded field, even from a direct API caller', async () => {
    const res = await seeded.undo.captureUpdate({ resource: 'product', resourceId: 'p9', before: { price: 1 }, after: { price: 2 }, resourceLabel: LABEL, resourceLabelField: 'codename', status: 'COMMITTED' }).catch((e) => e);
    expect(JSON.stringify(res)).not.toContain(LABEL);
    const { _id } = await Project.findOne({ publicId: seeded.project.id });
    expect(JSON.stringify(await Event.find({ project: _id, resourceId: 'p9' }).lean())).not.toContain(LABEL);
    expect(JSON.stringify(await ResourceState.find({ project: _id, resourceId: 'p9' }).lean())).not.toContain(LABEL);
  });

  it('keeps hiding them after the fields are taken off the list again (historicalExcludedFields)', async () => {
    await account.patch(`/projects/${seeded.project.id}`, { excludedFields: [] }).expect(200);
    await scrubbed(seeded.project);
    const stored = await Project.findOne({ publicId: seeded.project.id }).lean();
    expect(stored.settings.historicalExcludedFields.sort()).toEqual(['codename', 'supplierNote', 'vendorCode']);
    const all = await surfaces(account, seeded);
    for (const [name, res] of Object.entries(all)) expect(leaks(res), name).toEqual([]);
  });

  it('never puts a label in an email (D10)', async () => {
    const emails = await EmailMessage.find({}).lean();
    expect(emails.length).toBeGreaterThan(0);
    for (const e of emails) expect(JSON.stringify(e), e.subject).not.toMatch(/S3CR3T/);
    const notes = await Notification.find({}).lean();
    for (const n of notes) expect(JSON.stringify({ title: n.title, body: n.body })).not.toContain(LABEL);
  });
});

describe('fail-closed when privacy cannot be checked', () => {
  let account; let seeded;
  beforeAll(async () => {
    account = await createAccount(api);
    // Nothing is excluded: every value would normally be shown. Unchecked, none may be.
    seeded = await seed(account, { rule: true });
  });

  it('returns no historical value, label or snapshot from any surface, only safe metadata', async () => {
    const restore = breakPrivacy();
    let all;
    try { all = await surfaces(account, seeded); } finally { restore(); }
    for (const [name, res] of Object.entries(all)) {
      expect(leaks(res), name).toEqual([]);
      expect(res.status, name).not.toBe(500);
    }
    // Lists answer with metadata alone and say so.
    expect(all.eventsList.status).toBe(200);
    expect(all.eventsList.body.meta.privacyDegraded).toBe(true);
    for (const e of all.eventsList.body.data) {
      expect(e).toMatchObject({ resource: 'product', changes: [], drift: [], metadata: null });
      expect(e.resourceLabel).toBeNull();
      expect(e.resourceId).toBeDefined();
    }
    expect(all.eventsSearchLabel.body.data).toEqual([]);
    expect(all.dashboard.body.data.recentEvents).toEqual([]);
    expect(all.dashboard.body.data.privacyDegraded).toBe(true);
    expect(all.requests.status).toBe(200);
    expect(all.requests.body.meta.privacyDegraded).toBe(true);
    for (const r of all.requests.body.data) expect(r).toMatchObject({ resourceLabel: null, labelHidden: true });
    expect(all.incident.status).toBe(200);
    expect(all.incident.body.data.privacyDegraded).toBe(true);
    // Single records are refused rather than shown unchecked.
    for (const name of ['event', 'eventCompare', 'history', 'versions', 'preview', 'requestDetail']) {
      expect(all[name].status, name).toBe(503);
      expect(all[name].body.error.code, name).toBe('PRIVACY_CHECK_UNAVAILABLE');
    }
    for (const name of ['sdkHistory', 'sdkEvent', 'sdkVersions', 'sdkPreview']) expect(all[name].status, name).toBe(503);
  });

  it('creates no restore and sends no instruction while privacy cannot be checked', async () => {
    const restore = breakPrivacy();
    try {
      const created = await account.post('/recovery/requests', { eventId: seeded.second.id, fields: ['price'], expectedVersion: 3 });
      expect(created.status).toBe(503);
      await account.post(`/recovery/requests/${seeded.request.id}/approve`).expect((res) => { if (res.status === 500) throw new Error(res.text); });
      const claimed = await seeded.undo.runPendingRestores().catch((error) => error);
      expect(JSON.stringify(claimed ?? null)).not.toContain(SECRET);
    } finally { restore(); }
    // Nothing was sent: the request is still waiting, and runs once privacy can be checked.
    const r = (await account.get(`/recovery/requests/${seeded.request.id}`).expect(200)).body.data;
    expect(['PENDING_APPROVAL', 'QUEUED']).toContain(r.status);
  });
});

describe('labelHidden only ever goes from false to true', () => {
  let account; let project; let undo; let projectId;
  const key = { resource: 'product', resourceId: 'm1' };
  const state = () => ResourceState.findOne({ project: projectId, ...key }).lean();
  const shownLabel = async () => (await account.get(`/resources/product/m1/history?projectId=${project.id}`).expect(200)).body.data[0]?.resourceLabel ?? null;

  beforeEach(async () => {
    account = await createAccount(api);
    project = await createProject(account);
    ({ _id: projectId } = await Project.findOne({ publicId: project.id }));
    undo = createClient(api, project);
    undo.registerHandler('product', { recreate: async () => ({ status: 'failed' }), applyFields: async () => ({ status: 'failed' }) });
    await undo.syncHandlers();
    await undo.captureCreate({ ...key, after: { codename: LABEL, price: 1 }, resourceLabel: LABEL, resourceLabelField: 'codename', status: 'COMMITTED' });
    await account.patch(`/projects/${project.id}`, { excludedFields: ['codename'] }).expect(200);
    await scrubbed(project);
    expect((await state()).labelHidden).toBe(true);
    // Taken off the list again: the flag stays, whatever happens next.
    await account.patch(`/projects/${project.id}`, { excludedFields: [] }).expect(200);
    await scrubbed(project);
  });

  const stillHidden = async () => {
    expect((await state()).labelHidden).toBe(true);
    const all = (await account.get(`/events?projectId=${project.id}`).expect(200)).body.data;
    for (const e of all) expect(e.resourceLabel).not.toBe(LABEL);
    expect(await shownLabel()).not.toBe(LABEL);
  };

  it('survives ordinary updates and a new label', async () => {
    await undo.captureUpdate({ ...key, before: { price: 1 }, after: { price: 2 }, resourceLabel: 'Public name', resourceLabelField: 'name', status: 'COMMITTED' });
    await stillHidden();
  });

  it('survives a repeated CREATE with the same record id', async () => {
    await undo.captureDelete({ ...key, before: { price: 1 }, status: 'COMMITTED' });
    await undo.captureCreate({ ...key, after: { price: 5 }, resourceLabel: 'Fresh', resourceLabelField: 'name', status: 'COMMITTED' });
    await stillHidden();
  });

  it('survives a late confirmation that rewinds and replays the state', async () => {
    const older = await undo.capture({ ...key, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 }, occurredAt: new Date(Date.now() - 60_000) });
    const newer = await undo.capture({ ...key, operation: 'UPDATE', before: { price: 2 }, after: { price: 3 } });
    await newer.commit();
    await older.commit();
    await stillHidden();
  });

  it('survives retention removing every event, and a later state replacement', async () => {
    await Event.collection.updateMany({ project: projectId }, { $set: { occurredAt: new Date(Date.now() - 400 * 86400_000) } });
    await handlers['retention.sweep']();
    await account.patch(`/projects/${project.id}`, { retentionDays: 30 }).expect(200);
    await handlers['retention.sweep']();
    { const left = await Event.find({ project: projectId }).select('operation occurredAt resourceId status').lean(); expect(left, JSON.stringify(left)).toEqual([]); }
    await stillHidden();
    await undo.captureUpdate({ ...key, before: { price: 1 }, after: { price: 9 }, resourceLabel: LABEL, status: 'COMMITTED' });
    await stillHidden();
  });

  it('survives a restore that recreates the record', async () => {
    const del = await undo.captureDelete({ ...key, before: { price: 1 }, status: 'COMMITTED' });
    const preview = (await account.post('/recovery/preview', { eventId: del.id }).expect(200)).body.data;
    expect(preview.resourceLabel).toBeNull();
    const created = await account.post('/recovery/requests', { eventId: del.id, expectedVersion: preview.currentVersion });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const request = created.body.data;
    expect(request.resourceLabel).toBeNull();
    await account.post(`/recovery/requests/${request.id}/approve`).expect(200);
    undo.registerHandler('product', { recreate: async ({ record }) => ({ status: 'applied', record: Object.fromEntries(Object.keys(record).map((k) => [k, { exists: true, value: record[k] }])) }), applyFields: async () => ({ status: 'failed' }) });
    await undo.syncHandlers();
    await undo.runPendingRestores();
    await stillHidden();
  });

  it('is set when a scrub finds private data in a state whose events all expired', async () => {
    const other = { resource: 'product', resourceId: 'm2' };
    await undo.captureCreate({ ...other, after: { codename2: 'TOPSECRET-OLD', price: 1 }, resourceLabel: 'TOPSECRET-OLD', status: 'COMMITTED' });
    await Event.collection.updateMany({ project: projectId, resourceId: 'm2' }, { $set: { occurredAt: new Date(Date.now() - 400 * 86400_000) } });
    await account.patch(`/projects/${project.id}`, { retentionDays: 30 }).expect(200);
    await handlers['retention.sweep']();
    expect(await Event.countDocuments({ project: projectId, resourceId: 'm2' })).toBe(0);
    await account.patch(`/projects/${project.id}`, { excludedFields: ['codename2'] }).expect(200);
    await scrubbed(project);
    const s = await ResourceState.findOne({ project: projectId, ...other }).lean();
    expect(s.hasPrivatePaths).toBe(true);
    const res = await account.get(`/resources/product/m2/history?projectId=${project.id}`).expect(200);
    expect(JSON.stringify(res.body)).not.toContain('TOPSECRET-OLD');
  });
});

describe('label search never finds what display hides', () => {
  it('does not match any label of a record with private paths, or of an older record whose events say so', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const plain = createClient(api, project);
    const quiet = createClient(api, project, { excludeFields: ['name'] });
    await plain.captureCreate({ resource: 'customer', resourceId: 'c1', after: { name: 'Alice Smith', city: 'x' }, resourceLabel: 'Alice Smith', resourceLabelField: 'name', status: 'COMMITTED' });
    // Later the application excluded the name: this event redacted it.
    await quiet.captureUpdate({ resource: 'customer', resourceId: 'c1', before: { name: 'Alice Smith', city: 'x' }, after: { name: 'Alice Smith', city: 'y' }, status: 'COMMITTED' });
    const shown = (await account.get(`/events?projectId=${project.id}`).expect(200)).body.data;
    expect(JSON.stringify(shown)).not.toContain('Alice');
    expect((await account.get(`/events?projectId=${project.id}&q=Alice`).expect(200)).body.data).toEqual([]);
    // As if recorded before the flags existed.
    const { _id } = await Project.findOne({ publicId: project.id });
    await ResourceState.collection.updateMany({ project: _id }, { $unset: { hasPrivatePaths: '', privatePaths: '', labelHidden: '' } });
    expect((await account.get(`/events?projectId=${project.id}&q=Alice`).expect(200)).body.data).toEqual([]);
    // A record without private paths is still found.
    await plain.captureCreate({ resource: 'customer', resourceId: 'c2', after: { name: 'Bob' }, resourceLabel: 'Bob Jones', resourceLabelField: 'name', status: 'COMMITTED' });
    expect((await account.get(`/events?projectId=${project.id}&q=Bob`).expect(200)).body.data).toHaveLength(1);
  });
});

describe('historicalExcludedFields is updated atomically', () => {
  it('X1 keeps every entry when many settings changes run at once', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const lists = Array.from({ length: 12 }, (_, i) => [`field${i}`, `shared${i % 3}`]);
    const results = await Promise.all(lists.map((excludedFields) => account.patch(`/projects/${project.id}`, { excludedFields })));
    for (const r of results) expect(r.status).toBe(200);
    await account.patch(`/projects/${project.id}`, { excludedFields: [] }).expect(200);
    const stored = (await Project.findOne({ publicId: project.id }).lean()).settings;
    expect(stored.historicalExcludedFields.sort()).toEqual([...new Set(lists.flat())].sort());
    expect(stored.excludedFields).toEqual([]);
  });
});

describe('private parts of records are never overwritten or required', () => {
  it('refuses a restore when a field of it was made private after it was requested', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const undo = createClient(api, project);
    const seen = [];
    undo.registerHandler('product', { applyFields: async (r) => { seen.push(r); return { status: 'applied' }; } });
    await undo.syncHandlers();
    const key = { resource: 'product', resourceId: 'r1' };
    await undo.captureCreate({ ...key, after: { price: 1, note: 'a' }, status: 'COMMITTED' });
    const ev = await undo.captureUpdate({ ...key, before: { price: 1, note: 'a' }, after: { price: 2, note: SECRET }, status: 'COMMITTED' });
    const preview = (await account.post('/recovery/preview', { eventId: ev.id, fields: ['note'] }).expect(200)).body.data;
    const created = await account.post('/recovery/requests', { eventId: ev.id, fields: ['note'], expectedVersion: preview.currentVersion });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const request = created.body.data;
    await account.patch(`/projects/${project.id}`, { excludedFields: ['note'] }).expect(200);
    const approved = await account.post(`/recovery/requests/${request.id}/approve`);
    await undo.runPendingRestores();
    const done = (await account.get(`/recovery/requests/${request.id}`).expect(200)).body.data;
    expect(seen).toEqual([]); // nothing was sent to the application
    if (approved.status === 200) expect(done).toMatchObject({ status: 'FAILED', error: { code: 'PRIVATE_PATH_ADDED' } });
    else expect(approved.body.error.code).toBe('PRIVATE_PATH_ADDED');
    expect(JSON.stringify(done)).not.toContain(SECRET);
  });
});
