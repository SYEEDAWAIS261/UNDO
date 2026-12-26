import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, startApi, waitFor } from './harness.js';
import { Event, Job, ResourceState, UsageRecord } from '../../apps/api/src/models/index.js';

let api; let account; let project; let undo;
beforeAll(async () => { api = await startApi(); account = await createAccount(api); });
afterAll(() => api.stop());
beforeEach(async () => { project = await createProject(account); undo = createClient(api, project); });

const laptop = { name: 'HP EliteBook 840 G8', price: 85000, stock: 10, specs: { ram: '16 GB', ssd: '512 GB' }, tags: ['laptop'] };
const base = { resource: 'product', resourceId: 'p1' };
const update = (before, patch, extra = {}) => undo.captureUpdate({ ...base, before, patch, status: 'COMMITTED', ...extra });

describe('capture', () => {
  it('records create, update and delete with field-level changes and versions', async () => {
    await undo.captureCreate({ ...base, resourceLabel: laptop.name, after: laptop, status: 'COMMITTED', actor: { id: 'admin-1', name: 'Sara' } });
    await update(laptop, { price: 58000, specs: { ram: '32 GB', ssd: '512 GB' } }, { metadata: { screen: 'product edit' }, requestId: 'r-1' });
    await undo.captureDelete({ ...base, before: { ...laptop, price: 58000, specs: { ram: '32 GB', ssd: '512 GB' } }, status: 'COMMITTED' });
    const { events } = await undo.getHistory(base);
    expect(events.map((e) => [e.operation, e.version])).toEqual([['DELETE', 3], ['UPDATE', 2], ['CREATE', 1]]);
    expect(events[1].changes).toEqual([{ field: 'price', before: 85000, after: 58000 }, { field: 'specs.ram', before: '16 GB', after: '32 GB' }]);
    expect(events[1]).toMatchObject({ metadata: { screen: 'product edit' }, requestId: 'r-1', resourceLabel: laptop.name });
    expect(events[2].actor).toEqual({ id: 'admin-1', type: 'user', name: 'Sara' });
  });

  it('distinguishes a removed field from null', async () => {
    const { id } = await undo.captureUpdate({ ...base, before: { a: 1, b: 2, c: null }, after: { a: null, c: null }, status: 'COMMITTED' });
    expect((await undo.getEvent(id)).changes).toEqual([{ field: 'a', before: 1, after: null }, { field: 'b', before: 2 }]);
  });

  it('skips updates without differences', async () => {
    expect(await update(laptop, {})).toMatchObject({ captured: false, skipped: true });
    expect(await Event.countDocuments({ resource: 'product', 'actor.id': 'none' })).toBe(0);
  });

  it('keeps unusual field names inert', async () => {
    const after = { config: { $set: 1, 'a.b': 2 } };
    const { id } = await undo.captureUpdate({ ...base, before: { config: {} }, after, status: 'COMMITTED' });
    expect((await undo.getEvent(id)).changes).toEqual([{ field: 'config', before: {}, after: after.config }]);
    await expect(undo.captureUpdate({ ...base, before: {}, after: { $where: 'x' } })).rejects.toMatchObject({ code: 'INVALID_FIELD_NAME' });
  });

  it('removes prohibited and excluded fields before storing, also without the SDK', async () => {
    await account.patch(`/projects/${project.id}`, { excludedFields: ['costPrice', 'supplier.phone'] }).expect(200);
    const raw = { name: 'x', password: 'hunter2', costPrice: 5, supplier: { name: 's', phone: '0300' }, users: [{ id: 1, accessToken: 'tok-123' }] };
    const { data } = await undo.http.request('POST', '/events', { body: { ...base, operation: 'CREATE', after: raw, status: 'COMMITTED' } });
    const stored = JSON.stringify((await undo.getEvent(data.event.id)));
    for (const secret of ['hunter2', 'tok-123', '0300']) expect(stored).not.toContain(secret);
    expect((await undo.getEvent(data.event.id)).redactedFields.sort()).toEqual(['costPrice', 'password', 'supplier.phone', 'users[0].accessToken']);
  });

  it('rejects events that are too large', async () => {
    await expect(undo.captureCreate({ ...base, after: { text: 'x'.repeat(300 * 1024) } })).rejects.toMatchObject({ status: 413, code: 'EVENT_TOO_LARGE' });
  });

  it('compresses large payloads and reads them back unchanged', async () => {
    const after = { text: 'recover '.repeat(5000) };
    const { id } = await undo.captureCreate({ ...base, after, status: 'COMMITTED' });
    const raw = await Event.findOne({ publicId: id });
    expect(raw.payload.encoding).toBe('gzip');
    expect(raw.sizeBytes).toBeLessThan(2000);
    expect((await undo.getEvent(id)).changes[0].after).toBe(after.text);
  });
});

describe('idempotency', () => {
  it('returns the original event for a repeated request, and refuses a different change', async () => {
    const key = { idempotencyKey: 'order-edit-0001' };
    const first = await update(laptop, { price: 1 }, key);
    const again = await update(laptop, { price: 1 }, key);
    expect(again).toMatchObject({ id: first.id, duplicate: true });
    await expect(update(laptop, { price: 2 }, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect((await undo.getHistory(base)).events).toHaveLength(1);
  });

  it('stores one event when the same request arrives many times at once', async () => {
    await Promise.all(Array.from({ length: 10 }, () => update(laptop, { price: 1 }, { idempotencyKey: 'race-000001' })));
    expect((await undo.getHistory(base)).events).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('starts as PENDING, has no version until committed, and is settled once', async () => {
    const captured = await undo.captureUpdate({ ...base, before: laptop, patch: { price: 2 } });
    expect(captured.event).toMatchObject({ status: 'PENDING', version: null });
    await expect(undo.previewRestore({ eventId: captured.id })).rejects.toMatchObject({ code: 'EVENT_NOT_COMMITTED' });
    expect(await captured.commit()).toMatchObject({ status: 'COMMITTED', version: 1 });
    expect(await captured.commit()).toMatchObject({ version: 1 });
    await expect(captured.cancel()).rejects.toMatchObject({ code: 'EVENT_ALREADY_SETTLED' });
  });

  it('marks the event failed when the customer\'s write throws, and passes the error on', async () => {
    await expect(undo.track({ ...base, operation: 'UPDATE', before: laptop, after: { ...laptop, price: 3 } }, async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
    const [failed] = (await undo.getHistory(base)).events;
    // The write's own error text never leaves the application (it can quote values): its class does.
    expect(failed).toMatchObject({ status: 'FAILED', statusReason: 'Error', version: null });
    expect(JSON.stringify(failed)).not.toContain('disk full');
  });

  it('reconciles events left pending by a crash', async () => {
    const a = await undo.captureUpdate({ ...base, before: laptop, patch: { price: 2 } });
    const b = await undo.captureUpdate({ ...base, resourceId: 'p2', before: laptop, patch: { price: 3 } });
    const result = await undo.reconcile((e) => (e.resourceId === 'p1' ? 'commit' : 'cancel'), { olderThanMs: 0 });
    expect(result).toMatchObject({ checked: 2, commit: 1, cancel: 1 });
    expect((await undo.getEvent(a.id)).status).toBe('COMMITTED');
    expect((await undo.getEvent(b.id)).status).toBe('CANCELLED');
  });

  it('keeps stored history immutable', async () => {
    const { id } = await update(laptop, { price: 2 });
    const event = await Event.findOne({ publicId: id });
    event.resourceId = 'other';
    event.occurredAt = new Date(0);
    await event.save();
    await Event.updateOne({ publicId: id }, { operation: 'DELETE' });
    expect(await undo.getEvent(id)).toMatchObject({ resourceId: 'p1', operation: 'UPDATE' });
  });

  it('gives every concurrent commit its own version', async () => {
    const captured = await Promise.all(Array.from({ length: 12 }, (_, i) => undo.captureUpdate({ ...base, before: { [`f${i}`]: 0 }, after: { [`f${i}`]: 1 } })));
    await Promise.all(captured.map((c) => c.commit()));
    const versions = (await undo.getHistory(base)).events.map((e) => e.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    const { changes } = await undo.compareVersions({ ...base, from: 1 });
    expect(changes).toHaveLength(11);
  });
});

describe('batch', () => {
  it('records many changes, reporting each item separately', async () => {
    const good = Array.from({ length: 120 }, (_, i) => ({ resource: 'product', resourceId: `b${i}`, operation: 'BULK_UPDATE', before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED', bulkId: 'import-7' }));
    const bad = { resource: 'product', resourceId: 'bad', operation: 'UPDATE', before: {}, after: { $x: 1 } };
    const { results } = await undo.captureBatch([...good, bad]);
    expect(results.filter((r) => r.ok)).toHaveLength(120);
    expect(results[120]).toMatchObject({ ok: false, error: { code: 'INVALID_FIELD_NAME' } });
    const list = await account.get(`/events?projectId=${project.id}&bulkId=import-7`).expect(200);
    expect(list.body.meta.total).toBe(120);
  });

  it('keeps the order of changes to one record', async () => {
    await undo.captureBatch([1, 2, 3, 4].map((n) => ({ ...base, operation: 'UPDATE', before: { n }, after: { n: n + 1 }, status: 'COMMITTED' })));
    expect((await undo.getHistory(base)).events.map((e) => [e.version, e.changes[0].after]).sort()).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]]);
  });
});

describe('history', () => {
  it('filters, searches, sorts and pages', async () => {
    for (let i = 0; i < 25; i += 1) {
      await undo.captureUpdate({ resource: i % 2 ? 'product' : 'article', resourceId: `r${i}`, resourceLabel: i === 3 ? 'Blue (special) lamp' : undefined, before: { v: i }, after: { v: i + 1 }, status: 'COMMITTED', actor: { id: i < 5 ? 'sara' : 'ali' } });
    }
    const list = async (q) => (await account.get(`/events?projectId=${project.id}&${q}`).expect(200)).body;
    expect((await list('resource=article')).meta.total).toBe(13);
    expect((await list('actor=sara')).meta.total).toBe(5);
    expect((await list('q=blue%20(spec')).data[0].resourceId).toBe('r3');
    expect((await list('field=v&operation=DELETE')).meta.total).toBe(0);
    const seen = new Set();
    let cursor = '';
    for (let i = 0; i < 3; i += 1) {
      const page = await list(`limit=10&sort=asc${cursor && `&cursor=${cursor}`}`);
      page.data.forEach((e) => seen.add(e.id));
      cursor = page.meta.nextCursor;
    }
    expect(seen.size).toBe(25);
    expect(cursor).toBeNull();
    await account.get(`/events?projectId=${project.id}&cursor=garbage`).expect(400);
  });

  it('compares any two versions, including across a delete', async () => {
    await undo.captureCreate({ ...base, after: laptop, status: 'COMMITTED' });
    await update(laptop, { price: 2 });
    await update({ ...laptop, price: 2 }, { price: 3, stock: 1 });
    await undo.captureDelete({ ...base, before: { ...laptop, price: 3, stock: 1 }, status: 'COMMITTED' });
    expect((await undo.compareVersions({ ...base, from: 1, to: 3 })).changes).toEqual([{ field: 'price', before: 85000, after: 3 }, { field: 'stock', before: 10, after: 1 }]);
    expect(await undo.compareVersions({ ...base, from: 3 })).toMatchObject({ fromExists: true, toExists: false });
    await expect(undo.compareVersions({ ...base, from: 9 })).rejects.toMatchObject({ status: 404 });
  });

  it('notices changes made without UNDO and still rebuilds older versions correctly', async () => {
    await update(laptop, { price: 100 });
    // Stock went from 10 to 4 outside UNDO before this next change.
    const { id } = await update({ ...laptop, price: 100, stock: 4 }, { price: 200 });
    expect((await undo.getEvent(id)).drift).toEqual([{ field: 'stock', before: 10, after: 4 }]);
    expect((await undo.compareVersions({ ...base, from: 1, to: 2 })).changes).toEqual([{ field: 'price', before: 100, after: 200 }, { field: 'stock', before: 10, after: 4 }]);
  });

  it('exports CSV that is safe to open in a spreadsheet', async () => {
    await update(laptop, { price: 1 }, { resourceLabel: '=HYPERLINK("http://evil")' });
    const res = await account.get(`/events/export?projectId=${project.id}`).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('"\'=HYPERLINK(""http://evil"")"');
    expect(res.text).not.toContain('85000');
  });
});

describe('usage', () => {
  it('counts events and stops at the plan limit', async () => {
    const free = await createAccount(api, { plan: 'free' });
    const p = await createProject(free);
    const client = createClient(api, p);
    await client.captureUpdate({ ...base, before: { a: 1 }, after: { a: 2 } });
    const usage = async () => (await free.get(`/usage?organizationId=${free.organization.publicId}`).expect(200)).body.data;
    expect((await usage()).monthlyEvents).toBe(1);
    await UsageRecord.updateOne({ organization: free.organization._id }, { events: 10_000 });
    await expect(client.captureUpdate({ ...base, before: { a: 2 }, after: { a: 3 } })).rejects.toMatchObject({ status: 402, code: 'USAGE_LIMIT_EXCEEDED' });
  });

  it('warns once when usage passes 80 percent', async () => {
    const free = await createAccount(api, { plan: 'free' });
    const client = createClient(api, await createProject(free));
    await client.captureUpdate({ ...base, before: { a: 1 }, after: { a: 2 } });
    await UsageRecord.updateOne({ organization: free.organization._id }, { events: 8500 });
    await client.captureUpdate({ ...base, before: { a: 2 }, after: { a: 3 } });
    const warnings = async () => (await free.get('/notifications').expect(200)).body.data.filter((n) => n.type === 'usage.warning');
    await waitFor(async () => (await warnings()).length === 1, { message: 'usage warning' });
    await client.captureUpdate({ ...base, before: { a: 3 }, after: { a: 4 } });
    await waitFor(async () => !(await Job.exists({ type: 'usage.check', status: { $in: ['queued', 'running'] } })));
    expect(await warnings()).toHaveLength(1);
  });

  it('computes dashboard and analytics from stored events', async () => {
    await update(laptop, { price: 1 });
    await update({ ...laptop, price: 1 }, { price: 2 });
    const { totals, recentEvents } = (await account.get(`/dashboard?projectId=${project.id}`).expect(200)).body.data;
    expect(totals).toMatchObject({ projects: 1, events: 2, recoverableChanges: 2, recordsTracked: 1 });
    expect(recentEvents).toHaveLength(2);
    const stats = (await account.get(`/usage/analytics?projectId=${project.id}`).expect(200)).body.data;
    expect(stats.totals.events).toBe(2);
    expect(stats.daily).toHaveLength(30);
    expect(stats.daily.at(-1).events).toBe(2);
    expect(await ResourceState.countDocuments({ resourceId: 'p1' })).toBeGreaterThan(0);
  });
});
