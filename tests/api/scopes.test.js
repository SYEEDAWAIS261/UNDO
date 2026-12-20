// Scoped API keys: every route that accepts keys, keys made before scopes, other projects, approval,
// rotation, validation and the record of refused requests.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiCredential, AuditLog, Event, Incident, Integration, Project, RecoveryRequest, ResourceState } from '../../apps/api/src/models/index.js';
import { routes } from '../../apps/api/src/routes/index.js';
import { assertScopesDeclared } from '../../apps/api/src/utils/route.js';
import { createCredential } from '../../apps/api/src/services/project.service.js';
import { approveRequest } from '../../apps/api/src/services/recovery.service.js';
import { buildOpenApi } from '../../apps/api/src/openapi/document.js';
import { encryptSecret } from '../../apps/api/src/utils/crypto.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { createAccount, createClient, createProject, shared, startApi } from './harness.js';

const { SCOPES, SCOPE_PRESETS } = shared;
const ALL_BUT = (...left) => SCOPES.filter((s) => !left.includes(s));

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });

/** A key with exactly these scopes, made by the same code the dashboard uses. */
async function keyWith(f, scopes, name = 'Test key') {
  const project = await Project.findOne({ publicId: f.project.id });
  const credential = await createCredential(project, { name, scopes });
  return createClient(api, { ...f.project, credential });
}

/** A key stored as before scopes existed: no `scopes` field at all. */
async function legacyKey(f) {
  const project = await Project.findOne({ publicId: f.project.id });
  const publicId = `cred_legacy${crypto.randomBytes(6).toString('hex')}`;
  const secretKey = `undo_sk_${crypto.randomBytes(20).toString('hex')}`;
  const publicKey = `undo_pk_${crypto.randomBytes(12).toString('hex')}`;
  await ApiCredential.collection.insertOne({
    publicId, project: project._id, name: 'Old key', publicKey, secretEncrypted: encryptSecret(secretKey, publicId), secretLast4: secretKey.slice(-4),
    status: 'active', useCount: 0, createdAt: new Date(), updatedAt: new Date(),
  });
  return { client: createClient(api, { ...f.project, credential: { publicKey, secretKey } }), publicId };
}

let counter = 0;
const capture = (resourceId = `p${(counter += 1)}`) => ({ resource: 'product', resourceId, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });

/**
 * A project with something for every route: committed and pending events, a restore request made by a
 * key and one made by a person, a queued restore to claim, an incident and a registered resource.
 */
async function fixture({ owner } = {}) {
  owner ||= await createAccount(api);
  const project = await createProject(owner);
  const f = { owner, project };
  const full = await keyWith(f, [...SCOPES], 'Setup');
  await full.syncHandlers().catch(() => {});
  await full.http.request('PUT', '/integrations', { body: { resources: [{ resource: 'product', label: 'Products', capabilities: { restoreFields: true, recreate: false } }] } });
  const committed = await full.captureUpdate({ ...capture('p1') });
  const pending = [];
  for (let i = 0; i < 3; i += 1) pending.push(await full.captureUpdate({ ...capture(`pending${i}`), status: undefined }));
  const byKey = await full.restore({ eventId: committed.id });
  const other = await full.captureUpdate({ ...capture('p2') });
  const byPerson = (await owner.post('/recovery/requests', { eventId: other.id, expectedVersion: 1 }).expect(201)).body.data;
  const queuedEvent = await full.captureUpdate({ ...capture('p3') });
  const queued = (await owner.post('/recovery/requests', { eventId: queuedEvent.id, expectedVersion: 1 }).expect(201)).body.data;
  await owner.post(`/recovery/requests/${queued.id}/approve`).expect(200);
  const incident = await full.createIncident({ title: 'Setup incident' });
  return { ...f, committedId: committed.id, pendingIds: pending.map((e) => e.id), keyRequestId: byKey.id, personRequestId: byPerson.id, queuedId: queued.id, incidentId: incident.id };
}

/**
 * Every route that accepts API keys, with what it needs. GET /events appears twice because its rule
 * depends on the query: it is one route.
 */
const ROUTES = [
  { method: 'GET', path: '/integrations/ping', call: () => ({}), need: { allOf: [] } },
  { method: 'POST', path: '/events', call: () => ({ body: capture() }), need: { allOf: ['events:write'] } },
  { method: 'POST', path: '/events/batch', call: () => ({ body: { events: [capture()] } }), need: { allOf: ['events:write'] } },
  { method: 'POST', path: '/events/:id/commit', call: (f) => ({ path: `/events/${f.pendingIds[0]}/commit`, body: {} }), need: { allOf: ['events:write'] } },
  { method: 'POST', path: '/events/:id/fail', call: (f) => ({ path: `/events/${f.pendingIds[1]}/fail`, body: {} }), need: { allOf: ['events:write'] } },
  { method: 'POST', path: '/events/:id/cancel', call: (f) => ({ path: `/events/${f.pendingIds[2]}/cancel`, body: {} }), need: { allOf: ['events:write'] } },
  { method: 'GET', path: '/events', variant: 'status=PENDING', call: () => ({ query: { status: 'PENDING', include: 'changes' } }), need: { anyOf: ['events:write', 'history:read'] } },
  { method: 'GET', path: '/events', variant: 'any other query', call: () => ({ query: { status: 'COMMITTED' } }), need: { allOf: ['history:read'] } },
  { method: 'GET', path: '/events/:id', call: (f) => ({ path: `/events/${f.committedId}` }), need: { allOf: ['history:read'] } },
  { method: 'GET', path: '/events/:id/compare', call: (f) => ({ path: `/events/${f.committedId}/compare` }), need: { allOf: ['history:read'] } },
  { method: 'GET', path: '/resources/:resource/:resourceId/history', call: () => ({ path: '/resources/product/p1/history' }), need: { allOf: ['history:read'] } },
  { method: 'GET', path: '/resources/:resource/:resourceId/compare', call: () => ({ path: '/resources/product/p1/compare', query: { from: 1, to: 1 } }), need: { allOf: ['history:read'] } },
  { method: 'POST', path: '/recovery/preview', call: (f) => ({ body: { eventId: f.committedId } }), need: { allOf: ['history:read'] } },
  { method: 'POST', path: '/recovery/requests', call: (f) => ({ body: { eventId: f.committedId, expectedVersion: 1 } }), need: { allOf: ['restores:request', 'history:read'] } },
  { method: 'GET', path: '/recovery/requests', call: () => ({}), need: { allOf: ['history:read'] } },
  { method: 'GET', path: '/recovery/requests/:id', call: (f) => ({ path: `/recovery/requests/${f.keyRequestId}` }), need: { allOf: ['history:read'] } },
  { method: 'POST', path: '/recovery/requests/:id/approve', call: (f) => ({ path: `/recovery/requests/${f.keyRequestId}/approve`, body: {} }), need: { allOf: ['restores:approve'] } },
  { method: 'POST', path: '/recovery/requests/:id/cancel', call: (f) => ({ path: `/recovery/requests/${f.keyRequestId}/cancel`, body: {} }), need: { allOf: ['restores:request'] } },
  { method: 'GET', path: '/incidents', call: () => ({}), need: { allOf: ['history:read'] } },
  { method: 'POST', path: '/incidents', call: () => ({ body: { title: 'From monitoring' } }), need: { allOf: ['incidents:write'] } },
  { method: 'GET', path: '/incidents/:id', call: (f) => ({ path: `/incidents/${f.incidentId}` }), need: { allOf: ['history:read'] } },
  { method: 'PUT', path: '/integrations', call: () => ({ body: { resources: [{ resource: 'product', label: 'Products', capabilities: { restoreFields: true, recreate: false } }] } }), need: { allOf: ['restores:handle'] } },
  { method: 'POST', path: '/integrations/restores/claim', call: () => ({ body: {} }), need: { allOf: ['restores:handle'] } },
  { method: 'POST', path: '/integrations/restores/:id/result', call: (f) => ({ path: `/integrations/restores/${f.queuedId}/result`, body: { leaseId: 'none', result: { status: 'failed' } } }), need: { allOf: ['restores:handle'] } },
];
const name = (r) => `${r.method} ${r.path}${r.variant ? ` (${r.variant})` : ''}`;

/** Sends one route's request with a client and returns { status, code } instead of throwing. */
async function send(client, f, route) {
  const { path = route.path, body, query } = route.call(f);
  try {
    await client.http.request(route.method, path, { body, query });
    return { status: 200, code: null };
  } catch (error) {
    return { status: error.status, code: error.code, message: error.message, details: error.details };
  }
}

/** Everything a refused request could have changed, for comparison before and after. */
async function stateOf(f) {
  const project = await Project.findOne({ publicId: f.project.id }).lean();
  const strip = (rows) => JSON.stringify(rows.map(({ updatedAt: _u, ...rest }) => rest));
  const [events, requests, incidents, integrations, states] = await Promise.all([
    Event.find({ project: project._id }).sort({ _id: 1 }).lean(),
    RecoveryRequest.find({ project: project._id }).sort({ _id: 1 }).lean(),
    Incident.find({ project: project._id }).sort({ _id: 1 }).lean(),
    Integration.find({ project: project._id }).sort({ _id: 1 }).select('-lastSyncedAt').lean(),
    ResourceState.find({ project: project._id }).sort({ _id: 1 }).lean(),
  ]);
  return [strip(events), strip(requests), strip(incidents), strip(integrations), strip(states)].join('\n');
}

describe('route inventory', () => {
  it('lists exactly the 23 routes that accept API keys, and each declares its scopes', () => {
    const keyRoutes = routes.filter((r) => r.auth === 'credential' || r.auth === 'user-or-credential');
    const declared = keyRoutes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort();
    expect(declared).toHaveLength(23);
    expect([...new Set(ROUTES.map((r) => `${r.method} ${r.path}`))].sort()).toEqual(declared);
    for (const r of routes) expect(() => assertScopesDeclared(r), `${r.method} ${r.path}`).not.toThrow();
    for (const r of routes.filter((x) => !keyRoutes.includes(x))) expect(r.scopes, `${r.method} ${r.path}`).toBeUndefined();
  });

  it('refuses to mount a route that accepts keys without scopes, or a user route that declares them', () => {
    expect(() => assertScopesDeclared({ method: 'get', path: '/x', auth: 'credential' })).toThrow(/declares no scopes/);
    expect(() => assertScopesDeclared({ method: 'get', path: '/x', auth: 'user-or-credential', scopes: { when: () => [] } })).toThrow(/declares no scopes/);
    expect(() => assertScopesDeclared({ method: 'get', path: '/x', auth: 'user', scopes: ['history:read'] })).toThrow(/cannot declare scopes/);
  });

  it('documents the scopes of every key route in OpenAPI', () => {
    const doc = buildOpenApi(routes);
    const operations = Object.values(doc.paths).flatMap((p) => Object.values(p));
    expect(operations.filter((o) => o['x-undo-scopes'])).toHaveLength(23);
    expect(doc.paths['/recovery/requests'].post['x-undo-scopes']).toBe('restores:request and history:read');
    expect(doc.paths['/integrations/ping'].get.description).toContain('API key scopes: none. Any active API key can call it.');
    expect(doc.paths['/integrations/ping'].get.description).not.toContain('INSUFFICIENT_SCOPE');
    expect(doc.paths['/integrations/ping'].get['x-undo-scopes']).toBe('none: any active API key');
    expect(doc.paths['/events'].post.description).toContain('A key without them is refused with 403 INSUFFICIENT_SCOPE.');
  });
});

describe('every route, key by key', () => {
  let f;
  beforeAll(async () => { f = await fixture(); });

  it('refuses a key without the required scope, with nothing written', async () => {
    const before = await stateOf(f);
    let checked = 0;
    for (const route of ROUTES) {
      const lacking = route.need.anyOf ? [route.need.anyOf] : route.need.allOf.map((s) => [s]);
      for (const missing of lacking) {
        const client = await keyWith(f, ALL_BUT(...missing));
        const answer = await send(client, f, route);
        expect(answer, `${name(route)} without ${missing.join(' and ')}`).toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE' });
        if (route.need.anyOf) expect(answer.details).toEqual({ anyOf: route.need.anyOf });
        else expect(answer.details).toEqual({ required: missing });
        checked += 1;
      }
    }
    expect(checked).toBe(24); // 21 single-scope entries, 2 checks for POST /recovery/requests, 1 for the GET /events pending rule
    expect(await stateOf(f)).toBe(before);
  });

  it('refuses a key that holds only an unrelated scope', async () => {
    for (const route of ROUTES.filter((r) => (r.need.allOf || r.need.anyOf).length)) {
      const needed = route.need.allOf || route.need.anyOf;
      const unrelated = SCOPES.find((s) => !needed.includes(s));
      const answer = await send(await keyWith(f, [unrelated]), f, route);
      expect(answer.code, name(route)).toBe('INSUFFICIENT_SCOPE');
    }
  });

  it('passes the scope check with exactly the required scopes', async () => {
    for (const route of ROUTES) {
      const sets = route.need.anyOf ? route.need.anyOf.map((s) => [s]) : [route.need.allOf.length ? route.need.allOf : ['incidents:write']];
      for (const scopes of sets) {
        const answer = await send(await keyWith(f, scopes), f, route);
        expect(answer.code, `${name(route)} with ${scopes.join(', ')}: ${answer.message}`).not.toBe('INSUFFICIENT_SCOPE');
        expect(answer.status, `${name(route)}: ${answer.message}`).toBeLessThan(500);
      }
    }
  });

  it('answers the ordinary requests of each scope with success', async () => {
    const recorder = await keyWith(f, SCOPE_PRESETS.connector);
    await expect(recorder.captureUpdate(capture())).resolves.toMatchObject({ captured: true, event: { status: 'COMMITTED' } });
    const reader = await keyWith(f, ['history:read']);
    await expect(reader.getEvent(f.committedId)).resolves.toMatchObject({ id: f.committedId });
    const reporter = await keyWith(f, ['incidents:write']);
    await expect(reporter.createIncident({ title: 'From a reporter' })).resolves.toMatchObject({ title: 'From a reporter' });
  });
});

describe('keys made before scopes', () => {
  it('keep full access on every route, and are shown as such', async () => {
    const f = await fixture();
    const { client, publicId } = await legacyKey(f);
    for (const route of ROUTES) {
      const answer = await send(client, f, route);
      expect(answer.code, `${name(route)}: ${answer.message}`).not.toBe('INSUFFICIENT_SCOPE');
      expect(answer.status, name(route)).toBeLessThan(500);
    }
    const stored = await ApiCredential.collection.findOne({ publicId });
    expect(stored).not.toHaveProperty('scopes'); // never rewritten
    const listed = (await f.owner.get(`/projects/${f.project.id}/credentials`).expect(200)).body.data.find((c) => c.id === publicId);
    expect(listed).toMatchObject({ legacy: true, scopes: [...SCOPES] });
    expect((await client.ping()).scopes).toEqual([...SCOPES]);
  });

  it('a key saved without scopes keeps the field absent, not empty', async () => {
    const f = await fixture();
    const project = await Project.findOne({ publicId: f.project.id });
    const doc = await new ApiCredential({ project: project._id, name: 'Raw', publicKey: `undo_pk_${crypto.randomBytes(12).toString('hex')}`, secretEncrypted: 'v1.x.y.z', secretLast4: 'abcd' }).save();
    const raw = await ApiCredential.collection.findOne({ _id: doc._id });
    expect(raw).not.toHaveProperty('scopes');
    await expect(createCredential(project, { name: 'No scopes' })).rejects.toThrow(/list of known scopes/);
    await expect(createCredential(project, { name: 'Empty', scopes: [] })).rejects.toThrow(/list of known scopes/);
  });
});

describe('defaults for new keys', () => {
  it('a new project key can do what a developer needs, except approve', async () => {
    const owner = await createAccount(api);
    const project = await createProject(owner);
    expect(project.credential.scopes).toEqual([...SCOPE_PRESETS.developer]);
    expect(project.credential.scopes).not.toContain('restores:approve');
    expect(project.credential.legacy).toBe(false);
  });

  it('a key created without a choice can only record changes and apply restores', async () => {
    const owner = await createAccount(api);
    const project = await createProject(owner);
    const created = (await owner.post(`/projects/${project.id}/credentials`, { name: 'Backend' }).expect(201)).body.data;
    expect(created.scopes).toEqual(['events:write', 'restores:handle']);
    const audit = await AuditLog.findOne({ action: 'credential.created', target: created.id }).lean();
    expect(audit.details).toEqual({ scopes: ['events:write', 'restores:handle'] });
  });

  it('the list of keys carries the scope names and presets for the dashboard', async () => {
    const owner = await createAccount(api);
    const project = await createProject(owner);
    const { meta } = (await owner.get(`/projects/${project.id}/credentials`).expect(200)).body;
    expect(meta.scopes.map((s) => s.name)).toEqual([...SCOPES]);
    expect(meta.scopes.every((s) => s.label && s.description)).toBe(true);
    expect(meta.presets).toEqual({ connector: [...SCOPE_PRESETS.connector], developer: [...SCOPE_PRESETS.developer] });
  });
});

describe('validation of scopes', () => {
  let owner; let project;
  beforeAll(async () => { owner = await createAccount(api); project = await createProject(owner); });
  const create = (scopes) => owner.post(`/projects/${project.id}/credentials`, { name: 'K', scopes });

  it.each([
    ['an unknown scope', ['history:write']],
    ['a scope written differently', ['History:Read']],
    ['an empty list', []],
    ['a value that is not a list', 'history:read'],
    ['a list that is not of names', [{ $ne: null }]],
  ])('refuses %s', async (_what, scopes) => {
    const res = await create(scopes);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('drops repeats and stores the canonical order', async () => {
    const res = await create(['history:read', 'events:write', 'history:read']).expect(201);
    expect(res.body.data.scopes).toEqual(['events:write', 'history:read']);
  });

  it('cannot change the scopes of a stored key', async () => {
    const created = (await create(['events:write']).expect(201)).body.data;
    await ApiCredential.updateOne({ publicId: created.id }, { $set: { scopes: [...SCOPES] } });
    const doc = await ApiCredential.findOne({ publicId: created.id });
    expect([...doc.scopes]).toEqual(['events:write']);
    doc.scopes = [...SCOPES];
    await doc.save();
    expect([...(await ApiCredential.findOne({ publicId: created.id })).scopes]).toEqual(['events:write']);
  });
});

describe('rotation', () => {
  let owner; let project;
  beforeAll(async () => { owner = await createAccount(api); project = await createProject(owner); });
  const make = async (scopes) => (await owner.post(`/projects/${project.id}/credentials`, { name: 'R', scopes }).expect(201)).body.data;
  const rotate = (credentialId, scopes) => owner.post(`/projects/${project.id}/credentials/rotate`, { credentialId, graceMinutes: 0, ...(scopes ? { scopes } : {}) });

  it('keeps the scopes when none are given', async () => {
    const old = await make(['events:write', 'history:read']);
    const res = await rotate(old.id).expect(201);
    expect(res.body.data.credential.scopes).toEqual(['events:write', 'history:read']);
    const audit = await AuditLog.findOne({ action: 'credential.rotated', target: old.id }).lean();
    expect(audit.details).toMatchObject({ scopes: ['events:write', 'history:read'], previousScopes: ['events:write', 'history:read'] });
  });

  it('can narrow them', async () => {
    const old = await make(['events:write', 'history:read']);
    expect((await rotate(old.id, ['events:write']).expect(201)).body.data.credential.scopes).toEqual(['events:write']);
  });

  it('never widens them, and leaves the old key as it was', async () => {
    const old = await make(SCOPE_PRESETS.connector);
    const res = await rotate(old.id, [...SCOPE_PRESETS.connector, 'history:read']);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'SCOPE_WIDENING', details: { added: ['history:read'] } });
    const stored = await ApiCredential.findOne({ publicId: old.id });
    expect(stored.status).toBe('active');
    expect(await ApiCredential.countDocuments({ rotatedFrom: old.id })).toBe(0);
  });

  it('refuses an empty list', async () => {
    const old = await make(['events:write']);
    expect((await rotate(old.id, [])).status).toBe(400);
  });

  it('turns a key made before scopes into an explicit list of all of them, or fewer', async () => {
    const f = { owner, project };
    const { publicId } = await legacyKey(f);
    expect((await rotate(publicId).expect(201)).body.data.credential).toMatchObject({ scopes: [...SCOPES], legacy: false });
    const second = await legacyKey(f);
    expect((await rotate(second.publicId, ['restores:handle']).expect(201)).body.data.credential.scopes).toEqual(['restores:handle']);
  });
});

describe('approval cannot be gained through other scopes', () => {
  it('a key that may request but not approve leaves its restore for a person, even when API approval is on', async () => {
    const f = await fixture();
    await f.owner.patch(`/projects/${f.project.id}`, { allowApiApproval: true }).expect(200);
    const requester = await keyWith(f, ['restores:request', 'history:read']);
    const event = await (await keyWith(f, ['events:write'])).captureUpdate(capture());
    expect((await requester.restore({ eventId: event.id })).status).toBe('PENDING_APPROVAL');
  });

  it('a key that may approve still needs the project setting', async () => {
    const f = await fixture();
    const approver = await keyWith(f, ['restores:request', 'history:read', 'restores:approve']);
    const event = await (await keyWith(f, ['events:write'])).captureUpdate(capture());
    const waiting = await approver.restore({ eventId: event.id });
    expect(waiting.status).toBe('PENDING_APPROVAL');
    await expect(approver.http.request('POST', `/recovery/requests/${waiting.id}/approve`, { body: {} })).rejects.toMatchObject({ code: 'API_APPROVAL_DISABLED' });
  });

  it('with both, a key approves only what a key requested', async () => {
    const f = await fixture();
    await f.owner.patch(`/projects/${f.project.id}`, { allowApiApproval: true }).expect(200);
    const approver = await keyWith(f, ['restores:request', 'history:read', 'restores:approve']);
    const event = await (await keyWith(f, ['events:write'])).captureUpdate(capture());
    expect((await approver.restore({ eventId: event.id })).status).toBe('QUEUED');
    await expect(approver.http.request('POST', `/recovery/requests/${f.personRequestId}/approve`, { body: {} })).rejects.toMatchObject({ code: 'REQUESTED_BY_PERSON' });
    expect((await RecoveryRequest.findOne({ publicId: f.personRequestId })).status).toBe('PENDING_APPROVAL');
  });

  it('the approval service itself refuses a key without the scope, whoever calls it', async () => {
    const f = await fixture();
    await f.owner.patch(`/projects/${f.project.id}`, { allowApiApproval: true }).expect(200);
    const project = await Project.findOne({ publicId: f.project.id });
    const created = await createCredential(project, { name: 'No approve', scopes: ['restores:request', 'history:read'] });
    const credential = await ApiCredential.findOne({ publicId: created.id });
    const request = await RecoveryRequest.findOne({ publicId: f.keyRequestId });
    await expect(approveRequest({ auth: { type: 'credential', credential, project }, project, request, role: null })).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_SCOPE' });
    expect((await RecoveryRequest.findOne({ publicId: f.keyRequestId })).status).toBe('PENDING_APPROVAL');
  });
});

describe('other projects', () => {
  it('a key with every scope cannot see or change anything of another project', async () => {
    const owner = await createAccount(api);
    const a = await fixture({ owner });
    const b = await fixture({ owner });
    const intruder = await keyWith(b, [...SCOPES]);
    const before = await stateOf(a);
    const byId = ROUTES.filter((r) => r.path.includes(':id'));
    expect(byId).toHaveLength(10);
    for (const route of byId) {
      const answer = await send(intruder, a, route);
      expect(answer, name(route)).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    }
    const preview = await send(intruder, a, ROUTES.find((r) => r.path === '/recovery/preview'));
    expect(preview).toMatchObject({ status: 404 });
    const request = await send(intruder, a, ROUTES.find((r) => r.path === '/recovery/requests' && r.method === 'POST'));
    expect(request).toMatchObject({ status: 404 });
    // Lists ignore a project named in the query: a key always reads its own. Record routes refuse it.
    const { data: listed } = await intruder.http.request('GET', '/events', { query: { projectId: a.project.id, limit: 100 } });
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((e) => e.projectId === b.project.id)).toBe(true);
    await expect(intruder.http.request('GET', '/resources/product/p1/history', { query: { projectId: a.project.id } })).rejects.toMatchObject({ status: 404 });
    const { data: claimed } = await intruder.http.request('POST', '/integrations/restores/claim', { body: {} });
    expect(claimed.every((c) => c.projectId === b.project.id)).toBe(true);
    expect(await stateOf(a)).toBe(before);
  });

  it('a restore taken by one project\'s key cannot be finished by another\'s', async () => {
    const owner = await createAccount(api);
    const a = await fixture({ owner });
    const b = await fixture({ owner });
    const { data: claimed } = await (await keyWith(a, ['restores:handle'])).http.request('POST', '/integrations/restores/claim', { body: {} });
    const mine = claimed.find((c) => c.recoveryId === a.queuedId);
    await expect((await keyWith(b, ['restores:handle'])).http.request('POST', `/integrations/restores/${a.queuedId}/result`, { body: { leaseId: mine.leaseId, result: { status: 'failed' } } }))
      .rejects.toMatchObject({ status: 404 });
    expect((await RecoveryRequest.findOne({ publicId: a.queuedId })).status).toBe('EXECUTING');
  });
});

describe('a key cannot manage keys', () => {
  it('refuses signed requests to every key and project management route', async () => {
    const f = await fixture();
    const key = await keyWith(f, [...SCOPES]);
    const credentialId = (await ApiCredential.findOne({ name: 'Setup' }).sort({ _id: -1 })).publicId;
    const attempts = [
      ['GET', `/projects/${f.project.id}/credentials`], ['POST', `/projects/${f.project.id}/credentials`, { name: 'x', scopes: [...SCOPES] }],
      ['POST', `/projects/${f.project.id}/credentials/rotate`, { credentialId, scopes: [...SCOPES] }], ['DELETE', `/projects/${f.project.id}/credentials/${credentialId}`],
      ['PATCH', `/projects/${f.project.id}`, { allowApiApproval: true }],
    ];
    for (const [method, path, body] of attempts) {
      await expect(key.http.request(method, path, { body }), `${method} ${path}`).rejects.toMatchObject({ status: 403 });
    }
    expect((await Project.findOne({ publicId: f.project.id })).settings.recovery.allowApiApproval).toBe(false);
  });
});

describe('reconciliation with a recording key', () => {
  it('settles pending changes, but cannot search history otherwise', async () => {
    const f = await fixture();
    const recorder = await keyWith(f, SCOPE_PRESETS.connector);
    await Event.updateMany({ publicId: { $in: f.pendingIds } }, { $set: { occurredAt: new Date(Date.now() - 3600_000) } });
    const summary = await recorder.reconcile(() => 'cancel', { olderThanMs: 0 });
    expect(summary).toMatchObject({ checked: 3, cancel: 3 });
    expect(await Event.countDocuments({ publicId: { $in: f.pendingIds }, status: 'CANCELLED' })).toBe(3);
    await expect(recorder.http.request('GET', '/events', { query: {} })).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    await expect(recorder.getHistory({ resource: 'product', resourceId: 'p1' })).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
  });
});

describe('refused requests', () => {
  it('are shown on the key and audited at most once per scope per hour, without secrets', async () => {
    const f = await fixture();
    const project = await Project.findOne({ publicId: f.project.id });
    const created = await createCredential(project, { name: 'Connector', scopes: SCOPE_PRESETS.connector });
    const key = createClient(api, { ...f.project, credential: created });
    for (let i = 0; i < 3; i += 1) await expect(key.getEvent(f.committedId)).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    await expect(key.createIncident({ title: 'x' })).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    const entries = await AuditLog.find({ action: 'credential.scope_denied', target: created.id }).sort({ _id: 1 }).lean();
    expect(entries.map((e) => e.details)).toEqual([
      { scope: 'history:read', route: 'GET /events/:id' },
      { scope: 'incidents:write', route: 'POST /incidents' },
    ]);
    expect(entries[0]).toMatchObject({ category: 'security', actor: { label: 'Connector' } });
    const listed = (await f.owner.get(`/projects/${f.project.id}/credentials`).expect(200)).body.data.find((c) => c.id === created.id);
    expect(listed.lastDenied).toMatchObject({ scope: 'incidents:write', route: 'POST /incidents' });

    // An hour later the same refusal is audited again.
    await ApiCredential.updateOne({ publicId: created.id }, { $set: { 'deniedAt.history:read': new Date(Date.now() - 3600_001) } });
    await expect(key.getEvent(f.committedId)).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    expect(await AuditLog.countDocuments({ action: 'credential.scope_denied', target: created.id })).toBe(3);

    const text = JSON.stringify([entries, listed]);
    expect(text).not.toContain(created.secretKey);
    expect(text).not.toContain('price');
  });

  it('write a server warning at most once per key and scope per hour, repeats only at debug level', async () => {
    const f = await fixture();
    const project = await Project.findOne({ publicId: f.project.id });
    const created = await createCredential(project, { name: 'Noisy connector', scopes: SCOPE_PRESETS.connector });
    const key = createClient(api, { ...f.project, credential: created });
    const message = /lacks a scope/;
    const warn = vi.spyOn(logger, 'warn');
    const debug = vi.spyOn(logger, 'debug');
    const refusals = (spy) => spy.mock.calls.filter(([fields, text]) => message.test(text) && fields?.credential === created.id);
    try {
      for (let i = 0; i < 20; i += 1) await expect(key.getEvent(f.committedId)).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
      expect(refusals(warn)).toHaveLength(1);
      expect(refusals(debug)).toHaveLength(19);
      expect(refusals(warn)[0][0]).toEqual({ credential: created.id, project: f.project.id, scope: 'history:read', route: 'GET /events/:id' });

      // Another scope of the same key has its own hour.
      for (let i = 0; i < 5; i += 1) await expect(key.createIncident({ title: 'x' })).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
      expect(refusals(warn)).toHaveLength(2);
      expect(refusals(warn)[1][0]).toMatchObject({ scope: 'incidents:write' });

      // Another key has its own hour too.
      const other = await createCredential(project, { name: 'Second connector', scopes: SCOPE_PRESETS.connector });
      await expect(createClient(api, { ...f.project, credential: other }).getEvent(f.committedId)).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
      expect(warn.mock.calls.filter(([fields, text]) => message.test(text) && fields?.credential === other.id)).toHaveLength(1);

      // After an hour the same refusal is warned about, and audited, again.
      await ApiCredential.updateOne({ publicId: created.id }, { $set: { 'deniedAt.history:read': new Date(Date.now() - 3600_001) } });
      await expect(key.getEvent(f.committedId)).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
      expect(refusals(warn)).toHaveLength(3);
      expect(await AuditLog.countDocuments({ action: 'credential.scope_denied', target: created.id })).toBe(3);

      const logged = JSON.stringify([warn.mock.calls, debug.mock.calls]);
      expect(logged).not.toContain(created.secretKey);
      expect(logged).not.toContain(other.secretKey);
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });

  it('name the missing permission in plain words', async () => {
    const f = await fixture();
    const key = await keyWith(f, SCOPE_PRESETS.connector);
    await expect(key.getEvent(f.committedId)).rejects.toMatchObject({
      status: 403, code: 'INSUFFICIENT_SCOPE', message: expect.stringContaining('Read history (history:read)'),
    });
  });
});
