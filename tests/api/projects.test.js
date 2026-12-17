import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, lastEmail, shared, startApi, tokenFrom } from './harness.js';
import { ApiCredential, Event, Project, WebhookEndpoint } from '../../apps/api/src/models/index.js';
import { routes } from '../../apps/api/src/routes/index.js';
import { isPrivateAddress } from '../../apps/api/src/services/webhook.service.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(() => api.stop());

const change = (over = {}) => ({ resource: 'product', resourceId: 'p1', before: { price: 1 }, after: { price: 2 }, ...over });

function signed(project, { method = 'GET', path = '/api/v1/integrations/ping', body = '', secret = project.credential.secretKey, timestamp = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(16).toString('hex'), sentBody = body } = {}) {
  const r = api.http[method.toLowerCase()](path).set({
    'x-undo-key': project.credential.publicKey, 'x-undo-timestamp': String(timestamp), 'x-undo-nonce': nonce,
    'x-undo-signature': shared.signRequest({ secret, method, path, timestamp, nonce, body }),
  });
  return sentBody ? r.set('Content-Type', 'application/json').send(sentBody) : r;
}

describe('projects', () => {
  it('creates several, updates and deletes them', async () => {
    const account = await createAccount(api);
    const a = await createProject(account, { name: 'TechnoZ Website' });
    await createProject(account, { name: 'Client A', environment: 'production' });
    expect((await account.get('/projects')).body.data).toHaveLength(2);
    const updated = await account.patch(`/projects/${a.id}`, { name: 'Renamed', retentionDays: 30, excludedFields: ['costPrice'] }).expect(200);
    expect(updated.body.data).toMatchObject({ name: 'Renamed', settings: { retentionDays: 30, excludedFields: ['costPrice'] } });

    await account.delete(`/projects/${a.id}`, { confirmName: 'wrong' }).expect(400);
    await account.delete(`/projects/${a.id}`, { confirmName: 'Renamed' }).expect(200);
    await account.get(`/projects/${a.id}`).expect(404);
    await expect(createClient(api, a).ping()).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
  });

  it('enforces the plan: project count, retention and features', async () => {
    const account = await createAccount(api, { plan: 'free' });
    const project = await createProject(account);
    expect((await account.post('/projects', { name: 'Two', environment: 'staging' }).expect(402)).body.error.code).toBe('PLAN_LIMIT_REACHED');
    await account.patch(`/projects/${project.id}`, { retentionDays: 365 }).expect(400);
    await account.patch(`/projects/${project.id}`, { approval: 'two_person' }).expect(402);
    await account.get(`/events/export?projectId=${project.id}`).expect(402);
  });
});

describe('tenant isolation', () => {
  it('hides every project resource from other customers', async () => {
    const [owner, stranger] = [await createAccount(api), await createAccount(api)];
    const project = await createProject(owner);
    const { event } = await createClient(api, project).captureUpdate({ ...change(), status: 'COMMITTED' });
    const p = `/projects/${project.id}`;
    const attempts = [
      ['get', p], ['patch', p, { name: 'x' }], ['delete', p, { confirmName: 'Shop' }], ['get', `${p}/audit`],
      ['get', `${p}/credentials`], ['post', `${p}/credentials`, { name: 'x' }], ['post', `${p}/credentials/rotate`, { credentialId: project.credential.id }],
      ['delete', `${p}/credentials/${project.credential.id}`], ['get', `${p}/integrations`], ['put', `${p}/webhook`, { url: 'https://example.com' }],
      ['post', `${p}/webhook/test`], ['get', `${p}/webhook/deliveries`], ['get', `${p}/rules`], ['get', `${p}/members`], ['post', `${p}/members`, { email: 'a@b.co', role: 'owner' }],
      ['get', `/events?projectId=${project.id}`], ['get', `/events/${event.id}`], ['get', `/events/${event.id}/compare`], ['post', `/events/${event.id}/cancel`, {}],
      ['get', `/resources/product/p1/history?projectId=${project.id}`], ['get', `/resources/product/p1/compare?projectId=${project.id}&from=1`],
      ['post', '/recovery/preview', { eventId: event.id }], ['post', '/recovery/requests', { eventId: event.id, expectedVersion: 1 }],
      ['get', `/usage/analytics?projectId=${project.id}`], ['get', `/dashboard?projectId=${project.id}`], ['get', `/usage?organizationId=${owner.organization.publicId}`],
      ['patch', `/organizations/${owner.organization.publicId}`, { name: 'x' }],
    ];
    for (const [method, path, body] of attempts) {
      const res = await stranger[method](path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect((await stranger.get('/events')).body.data).toEqual([]);
    expect((await stranger.get('/dashboard')).body.data.totals.events).toBe(0);
  });

  it('does not let a key read or settle another project\'s events', async () => {
    const account = await createAccount(api);
    const [a, b] = [await createProject(account, { name: 'A' }), await createProject(account, { name: 'B' })];
    const { event } = await createClient(api, a).captureUpdate(change());
    const other = createClient(api, b);
    await expect(other.getEvent(event.id)).rejects.toMatchObject({ status: 404 });
    await expect(other.commit(event.id)).rejects.toMatchObject({ status: 404 });
    await expect(other.previewRestore({ eventId: event.id })).rejects.toMatchObject({ status: 404 });
  });
});

describe('team roles', () => {
  it('invites by email and applies viewer, member and owner permissions', async () => {
    const [owner, guest, third] = [await createAccount(api), await createAccount(api), await createAccount(api)];
    const project = await createProject(owner);
    const { event } = await createClient(api, project).captureUpdate({ ...change(), status: 'COMMITTED' });
    await owner.post(`/projects/${project.id}/members`, { email: guest.email, role: 'viewer' }).expect(201);
    const token = tokenFrom(await lastEmail(guest.email));
    expect((await third.post('/invitations/accept', { token }).expect(403)).body.error.code).toBe('WRONG_ACCOUNT');
    await guest.post('/invitations/accept', { token }).expect(200);

    await guest.get(`/projects/${project.id}`).expect(200);
    await guest.get(`/projects/${project.id}/credentials`).expect(403);
    await guest.post('/recovery/requests', { eventId: event.id, expectedVersion: 1 }).expect(403);
    await guest.patch(`/projects/${project.id}`, { name: 'x' }).expect(403);
    await guest.patch(`/projects/${project.id}/members/${guest.user.publicId}`, { role: 'owner' }).expect(403);

    await owner.patch(`/projects/${project.id}/members/${guest.user.publicId}`, { role: 'member' }).expect(200);
    // Allowed now; refused only because no restore handler is registered.
    expect((await guest.post('/recovery/requests', { eventId: event.id, expectedVersion: 1 }).expect(422)).body.error.code).toBe('NO_RESTORE_DESTINATION');
    await guest.delete(`/projects/${project.id}/members/${guest.user.publicId}`).expect(200);
    await guest.get(`/projects/${project.id}`).expect(404);
  });

  it('gives organization administrators access to every project of the organization', async () => {
    const [owner, admin] = [await createAccount(api), await createAccount(api)];
    const project = await createProject(owner);
    await owner.post(`/organizations/${owner.organization.publicId}/members`, { email: admin.email }).expect(201);
    await admin.post('/invitations/accept', { token: tokenFrom(await lastEmail(admin.email)) }).expect(200);
    expect((await admin.get(`/projects/${project.id}`).expect(200)).body.data.role).toBe('owner');
    await admin.post(`/organizations/${owner.organization.publicId}/members`, { email: 'x@example.com' }).expect(403);
  });
});

describe('API credentials', () => {
  it('shows the secret once and stores it encrypted', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const { secretKey, publicKey } = project.credential;
    expect(publicKey).toMatch(/^undo_pk_\w{24}$/);
    expect(secretKey).toMatch(/^undo_sk_\w{40}$/);
    expect(JSON.stringify((await account.get(`/projects/${project.id}/credentials`)).body)).not.toContain(secretKey);
    const raw = await ApiCredential.collection.findOne({ publicKey });
    expect(JSON.stringify(raw)).not.toContain(secretKey.slice(8));
  });

  it('accepts a valid signature and tracks use', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    await signed(project).expect(200);
    await new Promise((r) => { setTimeout(r, 150); });
    const [key] = (await account.get(`/projects/${project.id}/credentials`)).body.data;
    expect(key.useCount).toBe(1);
    expect(key.lastUsedAt).toBeTruthy();
    expect((await account.get(`/projects/${project.id}`)).body.data.connectionStatus).toBe('connected');
  });

  it('rejects a wrong secret, an old timestamp, a replay and a modified body', async () => {
    const project = await createProject(await createAccount(api));
    const code = async (r) => (await r.expect(401)).body.error.code;
    expect(await code(signed(project, { secret: 'undo_sk_wrong' }))).toBe('INVALID_SIGNATURE');
    expect(await code(signed(project, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).toBe('TIMESTAMP_OUT_OF_RANGE');
    const nonce = crypto.randomBytes(16).toString('hex');
    await signed(project, { nonce }).expect(200);
    expect(await code(signed(project, { nonce }))).toBe('REPLAY_DETECTED');
    const body = JSON.stringify({ ...change(), operation: 'UPDATE' });
    expect(await code(signed(project, { method: 'POST', path: '/api/v1/events', body, sentBody: body.replace('"price":2', '"price":3') }))).toBe('INVALID_SIGNATURE');
    expect(await code(api.http.get('/api/v1/integrations/ping'))).toBe('SIGNATURE_REQUIRED');
  });

  it('rotates with a grace period, and revokes immediately without one', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const old = createClient(api, project);
    const path = `/projects/${project.id}/credentials/rotate`;
    const first = (await account.post(path, { credentialId: project.credential.id, graceMinutes: 60 }).expect(201)).body.data;
    await old.ping();
    const next = createClient(api, { ...project, credential: first.credential });
    await next.ping();
    await account.post(path, { credentialId: first.credential.id, graceMinutes: 0 }).expect(201);
    await expect(next.ping()).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
    await account.delete(`/projects/${project.id}/credentials/${project.credential.id}`).expect(200);
    await expect(old.ping()).rejects.toMatchObject({ code: 'CREDENTIAL_REVOKED' });
  });

  it('rejects an expired key', async () => {
    const project = await createProject(await createAccount(api));
    await ApiCredential.updateOne({ publicId: project.credential.id }, { expiresAt: new Date(Date.now() - 1000) });
    await expect(createClient(api, project).ping()).rejects.toMatchObject({ code: 'CREDENTIAL_EXPIRED' });
  });

  it('cannot be used on endpoints meant for people', async () => {
    const project = await createProject(await createAccount(api));
    await signed(project, { path: '/api/v1/projects' }).expect(403);
  });
});

describe('webhook addresses', () => {
  it('recognizes private addresses in every spelling', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.1', '172.20.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('returns the signing secret once and stores it encrypted', async () => {
    const account = await createAccount(api);
    const project = await createProject(account, { integrationType: 'webhook' });
    const { secret } = (await account.put(`/projects/${project.id}/webhook`, { url: 'https://shop.example.com/undo' }).expect(200)).body.data;
    expect(secret).toMatch(/^undo_whsec_/);
    expect((await account.put(`/projects/${project.id}/webhook`, { enabled: false }).expect(200)).body.data.secret).toBeNull();
    const raw = await WebhookEndpoint.collection.findOne({});
    expect(JSON.stringify(raw)).not.toContain(secret.slice(11));
    await account.put(`/projects/${project.id}/webhook`, { url: 'ftp://x.example' }).expect(400);
  });
});

describe('API contract', () => {
  it('documents every mounted endpoint', async () => {
    const doc = (await api.http.get('/api/openapi.json').expect(200)).body;
    for (const r of routes) expect(doc.paths[r.path.replace(/:(\w+)/g, '{$1}')]?.[r.method], `${r.method} ${r.path}`).toBeTruthy();
    await api.http.get('/api/docs/').expect(200);
  });

  it('requires authentication on every endpoint that is not public', async () => {
    for (const r of routes.filter((x) => x.auth !== 'public')) {
      const res = await api.http[r.method](`/api/v1${r.path.replace(/:\w+/g, 'x')}`).send(r.method === 'get' ? undefined : {});
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
    }
  });

  it('answers errors in one format without internals', async () => {
    const missing = await api.http.get('/api/v1/nothing').expect(404);
    expect(missing.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND', requestId: expect.stringMatching(/^req_/) } });
    const bad = await api.http.post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{bad').expect(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.js/);
    expect(missing.headers['x-powered-by']).toBeUndefined();
    expect(missing.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('does not reflect unknown origins', async () => {
    const res = await api.http.get('/api/v1/plans').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example');
  });
});

describe('retention', () => {
  it('removes events past the project\'s retention period', async () => {
    const { handlers } = await import('../../apps/api/src/jobs/handlers.js');
    const account = await createAccount(api);
    const project = await createProject(account);
    const undo = createClient(api, project);
    await undo.captureUpdate({ ...change(), status: 'COMMITTED', occurredAt: new Date(Date.now() - 100 * 86400_000) });
    const recent = await undo.captureUpdate({ ...change({ before: { price: 2 }, after: { price: 3 } }), status: 'COMMITTED' });
    await account.patch(`/projects/${project.id}`, { retentionDays: 30 }).expect(200);
    await handlers['retention.sweep']();
    const { _id } = await Project.findOne({ publicId: project.id });
    expect((await Event.find({ project: _id })).map((e) => e.publicId)).toEqual([recent.id]);
    const res = await account.get(`/resources/product/p1/compare?projectId=${project.id}&from=1`);
    expect(res.status).toBe(200); // version 1 is still reachable by undoing version 2
    await expect(undo.previewRestore({ eventId: recent.id, mode: 'record' })).resolves.toMatchObject({ canRestore: true });
  });
});
