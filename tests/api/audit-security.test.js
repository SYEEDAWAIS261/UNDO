// Regression tests from the engineering audit: authorization, isolation and secrets.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createClient, createProject, lastEmail, PASSWORD, sdk, startApi, tokenFrom } from './harness.js';
import { AuditLog, EmailMessage, Incident, Notification, Project, RecoveryRequest, User } from '../../apps/api/src/models/index.js';
import { routes } from '../../apps/api/src/routes/index.js';
import { isPrivateAddress } from '../../apps/api/src/services/webhook.service.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(() => api.stop());

const base = { resource: 'product', resourceId: 'p1' };

/** A project with one of everything, so that every endpoint has a real target. */
async function fixture({ plan } = {}) {
  const owner = await createAccount(api, { plan });
  const project = await createProject(owner);
  const undo = createClient(api, project);
  undo.registerHandler('product', { applyFields: async () => ({ status: 'failed' }) });
  await undo.syncHandlers();
  const { id: eventId } = await undo.captureUpdate({ ...base, before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });
  const pending = await undo.captureUpdate({ ...base, resourceId: 'p2', before: { price: 1 }, after: { price: 2 } });
  const request = (await owner.post('/recovery/requests', { eventId, expectedVersion: 1 }).expect(201)).body.data;
  const rule = (await owner.get(`/projects/${project.id}/rules`)).body.data[0];
  const { _id } = await Project.findOne({ publicId: project.id });
  await undo.createIncident({ title: 'x' });
  const incident = await Incident.findOneAndUpdate({ project: _id }, { firstEventAt: new Date(0), lastEventAt: new Date(Date.now() + 1000) });
  await RecoveryRequest.updateOne({ publicId: request.id }, { batchId: `batch_${project.id}` });
  await owner.put(`/projects/${project.id}/webhook`, { url: 'http://127.0.0.1:9/x' }).expect(200);
  const invited = (await owner.post(`/projects/${project.id}/members`, { email: 'someone@example.com', role: 'viewer' }).expect(201)).body.data;
  return { owner, project, undo, eventId, pendingId: pending.id, requestId: request.id, ruleId: rule.id, incidentId: incident.publicId, batchId: `batch_${project.id}`, invitationId: invited.id };
}

async function join(f, role) {
  const person = await createAccount(api);
  await f.owner.post(`/projects/${f.project.id}/members`, { email: person.email, role }).expect(201);
  await person.post('/invitations/accept', { token: tokenFrom(await lastEmail(person.email)) }).expect(200);
  return person;
}

const RULE = { name: 'r', operation: 'DELETE', threshold: 1, windowSeconds: 60 };
/**
 * Every endpoint that touches a project, with a valid request and the lowest role that may use it.
 * The first test fails when a new endpoint is missing here.
 */
const matrix = (f) => {
  const p = `/projects/${f.project.id}`;
  const q = `projectId=${f.project.id}`;
  return {
    'get /projects/:id': [p, undefined, 'viewer'],
    'patch /projects/:id': [p, { name: 'Shop' }, 'owner'],
    'delete /projects/:id': [p, { confirmName: 'wrong on purpose' }, 'owner'],
    'get /projects/:id/audit': [`${p}/audit`, undefined, 'owner'],
    'get /projects/:id/credentials': [`${p}/credentials`, undefined, 'owner'],
    'post /projects/:id/credentials': [`${p}/credentials`, { name: 'k' }, 'owner'],
    'post /projects/:id/credentials/rotate': [`${p}/credentials/rotate`, { credentialId: 'missing' }, 'owner'],
    'delete /projects/:id/credentials/:credentialId': [`${p}/credentials/missing`, {}, 'owner'],
    'get /projects/:id/integrations': [`${p}/integrations`, undefined, 'viewer'],
    'get /projects/:id/connectors': [`${p}/connectors`, undefined, 'viewer'],
    'patch /projects/:id/connector-policy': [`${p}/connector-policy`, { restore: { autoRetry: false } }, 'owner'],
    'post /projects/:id/connectors/:instanceId/revoke': [`${p}/connectors/cin_aaaaaaaaaaaaaaaaaaaaaaaa/revoke`, {}, 'owner'],
    'post /projects/:id/connectors/:instanceId/restore': [`${p}/connectors/cin_aaaaaaaaaaaaaaaaaaaaaaaa/restore`, {}, 'owner'],
    'put /projects/:id/integrations/:resource': [`${p}/integrations/other`, { label: 'x' }, 'owner'],
    'delete /projects/:id/integrations/:resource': [`${p}/integrations/missing`, {}, 'owner'],
    'put /projects/:id/webhook': [`${p}/webhook`, { enabled: true }, 'owner'],
    'post /projects/:id/webhook/test': [`${p}/webhook/test`, {}, 'owner'],
    'get /projects/:id/webhook/deliveries': [`${p}/webhook/deliveries`, undefined, 'viewer'],
    'get /projects/:id/rules': [`${p}/rules`, undefined, 'viewer'],
    'post /projects/:id/rules': [`${p}/rules`, RULE, 'owner'],
    'put /projects/:id/rules/:ruleId': [`${p}/rules/${f.ruleId}`, RULE, 'owner'],
    'delete /projects/:id/rules/:ruleId': [`${p}/rules/missing`, {}, 'owner'],
    'get /projects/:id/members': [`${p}/members`, undefined, 'viewer'],
    'post /projects/:id/members': [`${p}/members`, { email: 'new@example.com', role: 'viewer' }, 'owner'],
    'patch /projects/:id/members/:userId': [`${p}/members/missing`, { role: 'viewer' }, 'owner'],
    'delete /projects/:id/members/:userId': [`${p}/members/missing`, {}, 'owner'],
    'delete /projects/:id/invitations/:invitationId': [`${p}/invitations/missing`, {}, 'owner'],
    'post /events/:id/commit': [`/events/${f.pendingId}/commit`, {}, 'member'],
    'post /events/:id/fail': [`/events/${f.pendingId}/fail`, {}, 'member'],
    'post /events/:id/cancel': [`/events/${f.pendingId}/cancel`, {}, 'member'],
    'get /events': [`/events?${q}`, undefined, 'viewer'],
    'get /events/export': [`/events/export?${q}`, undefined, 'viewer'],
    'get /events/:id': [`/events/${f.eventId}`, undefined, 'viewer'],
    'get /events/:id/compare': [`/events/${f.eventId}/compare`, undefined, 'viewer'],
    'get /resources/:resource/:resourceId/history': [`/resources/product/p1/history?${q}`, undefined, 'viewer'],
    'get /resources/:resource/:resourceId/compare': [`/resources/product/p1/compare?${q}&from=1`, undefined, 'viewer'],
    'post /recovery/preview': ['/recovery/preview', { eventId: f.eventId }, 'viewer'],
    'post /recovery/requests': ['/recovery/requests', { eventId: f.eventId, expectedVersion: 1 }, 'member'],
    'get /recovery/requests': [`/recovery/requests?${q}`, undefined, 'viewer'],
    'get /recovery/requests/:id': [`/recovery/requests/${f.requestId}`, undefined, 'viewer'],
    'post /recovery/requests/:id/approve': [`/recovery/requests/${f.requestId}/approve`, {}, 'owner'],
    'post /recovery/requests/:id/cancel': [`/recovery/requests/${f.requestId}/cancel`, {}, 'member'],
    'post /recovery/batches/:id/approve': [`/recovery/batches/${f.batchId}/approve`, {}, 'owner'],
    'get /incidents': [`/incidents?${q}`, undefined, 'viewer'],
    'get /incidents/:id': [`/incidents/${f.incidentId}`, undefined, 'viewer'],
    'post /incidents/:id/restore': [`/incidents/${f.incidentId}/restore`, { eventIds: [f.eventId] }, 'member'],
    'post /incidents/:id/acknowledge': [`/incidents/${f.incidentId}/acknowledge`, {}, 'member'],
    'post /incidents/:id/investigate': [`/incidents/${f.incidentId}/investigate`, {}, 'member'],
    'post /incidents/:id/resolve': [`/incidents/${f.incidentId}/resolve`, {}, 'member'],
    'post /incidents/:id/dismiss': [`/incidents/${f.incidentId}/dismiss`, {}, 'member'],
    'get /dashboard': [`/dashboard?${q}`, undefined, 'viewer'],
    'get /usage/analytics': [`/usage/analytics?${q}`, undefined, 'viewer'],
    'get /usage': [`/usage?organizationId=${f.owner.organization.publicId}`, undefined, 'org'],
    'get /billing': [`/billing?organizationId=${f.owner.organization.publicId}`, undefined, 'org'],
    'post /billing/plan': ['/billing/plan', { organizationId: f.owner.organization.publicId, planKey: 'pro' }, 'org'],
    'patch /organizations/:id': [`/organizations/${f.owner.organization.publicId}`, { name: 'x' }, 'org'],
    'get /organizations/:id/members': [`/organizations/${f.owner.organization.publicId}/members`, undefined, 'org'],
    'post /organizations/:id/members': [`/organizations/${f.owner.organization.publicId}/members`, { email: 'z@example.com' }, 'org'],
    'delete /organizations/:id/members/:userId': [`/organizations/${f.owner.organization.publicId}/members/missing`, {}, 'org'],
    'delete /organizations/:id/invitations/:invitationId': [`/organizations/${f.owner.organization.publicId}/invitations/missing`, {}, 'org'],
  };
};
/** User endpoints without a project or organization: they act only on the caller's own account. */
const PERSONAL = /^(get|post|patch|delete) \/(me|auth|notifications|projects$|organizations$|invitations\/accept)/;

describe('authorization on every project endpoint', () => {
  let f; let table; let stranger; let viewer; let member;
  beforeAll(async () => {
    f = await fixture();
    table = matrix(f);
    [stranger, viewer, member] = [await createAccount(api), await join(f, 'viewer'), await join(f, 'member')];
  });

  it('covers every endpoint that a signed-in user can call', () => {
    const expected = routes.filter((r) => ['user', 'user-or-credential'].includes(r.auth)).map((r) => `${r.method} ${r.path}`).filter((k) => !PERSONAL.test(k));
    expect(Object.keys(table).sort()).toEqual(expected.sort());
  });

  it('answers 404 to other customers', async () => {
    for (const [key, [path, body]] of Object.entries(table)) {
      const res = await stranger[key.split(' ')[0]](path, body);
      expect(res.status, key).toBe(404);
    }
  });

  it('gives viewers and members only what their role allows', async () => {
    const rank = { viewer: 1, member: 2, owner: 3, org: 4 };
    for (const [person, role] of [[viewer, 'viewer'], [member, 'member']]) {
      for (const [key, [path, body, needs]] of Object.entries(table).filter(([, row]) => rank[row[2]] > rank[role])) {
        const res = await person[key.split(' ')[0]](path, body);
        expect(res.status, `${role}: ${key}`).toBe(needs === 'org' ? 404 : 403);
      }
      for (const [key, [path, body]] of Object.entries(table).filter(([, row]) => rank[row[2]] <= rank[role] && row[1] === undefined)) {
        expect((await person[key.split(' ')[0]](path, body)).status, `${role}: ${key}`).toBe(200);
      }
    }
    // Nothing above changed anything.
    expect((await f.owner.get(`/recovery/requests/${f.requestId}`)).body.data.status).toBe('PENDING_APPROVAL');
    expect((await f.undo.getEvent(f.pendingId)).status).toBe('PENDING');
  });

  it('keeps administrators of the platform out of customer projects', async () => {
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    for (const [key, [path, body]] of Object.entries(table)) expect((await admin[key.split(' ')[0]](path, body)).status, key).toBe(404);
    const answers = await Promise.all(routes.filter((r) => r.auth === 'admin' && r.method === 'get').map((r) => admin.get(r.path)));
    expect(answers.every((a) => a.status === 200)).toBe(true);
    expect(JSON.stringify(answers.map((a) => a.body))).not.toContain('"changes"');
  });
});

describe('restore approval', () => {
  it('does not let an API key approve a restore that a person requested', async () => {
    const f = await fixture();
    await f.owner.patch(`/projects/${f.project.id}`, { allowApiApproval: true }).expect(200);
    // A key that may approve, so the refusal below comes from this rule and not from a missing scope.
    const credential = (await f.owner.post(`/projects/${f.project.id}/credentials`, { name: 'Approver', scopes: ['restores:approve'] }).expect(201)).body.data;
    const approver = createClient(api, { ...f.project, credential });
    await expect(approver.http.request('POST', `/recovery/requests/${f.requestId}/approve`, { body: {} })).rejects.toMatchObject({ status: 403, code: 'REQUESTED_BY_PERSON' });
    expect((await f.owner.get(`/recovery/requests/${f.requestId}`)).body.data.status).toBe('PENDING_APPROVAL');
  });

  it('stops approvals in a suspended project', async () => {
    const f = await fixture();
    await Project.updateOne({ publicId: f.project.id }, { status: 'suspended' });
    expect((await f.owner.post(`/recovery/requests/${f.requestId}/approve`).expect(403)).body.error.code).toBe('PROJECT_SUSPENDED');
  });

  it('runs approve and cancel at the same moment to exactly one outcome', async () => {
    const f = await fixture();
    const url = `/recovery/requests/${f.requestId}`;
    const results = await Promise.all([f.owner.post(`${url}/approve`), f.owner.post(`${url}/cancel`), f.owner.post(`${url}/approve`)]);
    const { status, timeline } = (await f.owner.get(url)).body.data;
    expect(['QUEUED', 'CANCELLED']).toContain(status);
    expect(timeline.filter((t) => t.status === 'QUEUED').length).toBeLessThanOrEqual(1);
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
  });

  it('gives a queued restore to only one of many workers', async () => {
    const f = await fixture();
    await f.owner.post(`/recovery/requests/${f.requestId}/approve`).expect(200);
    const claims = await Promise.all(Array.from({ length: 8 }, () => f.undo.http.request('POST', '/integrations/restores/claim', { body: {} })));
    expect(claims.flatMap((c) => c.data)).toHaveLength(1);
    const [{ recoveryId }] = claims.flatMap((c) => c.data);
    await expect(f.undo.http.request('POST', `/integrations/restores/${recoveryId}/result`, { body: { leaseId: 'guessed', result: { status: 'applied', after: {} } } })).rejects.toMatchObject({ code: 'LEASE_LOST' });
  });
});

describe('webhooks received by the SDK', () => {
  it('cannot be replayed to write a second time', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const f = await fixture();
    const secret = 'undo_whsec_test';
    const undo = createClient(api, f.project, { webhookSecret: secret });
    let writes = 0;
    undo.registerHandler('product', { applyFields: async () => { writes += 1; return { status: 'applied', after: {} }; } });
    const app = express();
    app.post('/hook', express.raw({ type: 'application/json' }), undo.webhookHandler());
    const { signWebhook } = (await import('./harness.js')).shared;
    const make = (payload, over = {}) => {
      const body = JSON.stringify({ deliveryId: 'dlv_1', projectId: f.project.id, ...payload });
      const timestamp = String(over.timestamp ?? Math.floor(Date.now() / 1000));
      return request(app).post('/hook').set({ 'content-type': 'application/json', 'x-undo-delivery': 'dlv_1', 'x-undo-timestamp': timestamp, 'x-undo-signature': signWebhook({ secret: over.secret ?? secret, deliveryId: 'dlv_1', timestamp, body }) }).send(body);
    };
    const restore = { type: 'restore.requested', restore: { recoveryId: 'rec_1', ...base, mode: 'fields', changes: [] } };
    await make(restore).expect(200);
    await make(restore).expect(200);
    expect(writes).toBe(1);
    await make(restore, { secret: 'other' }).expect(401);
    await make(restore, { timestamp: Math.floor(Date.now() / 1000) - 900 }).expect(401);
    await make({ ...restore, projectId: 'project_other' }).expect(401);
    expect(() => sdk.verifyWebhook({ rawBody: '{}', headers: {}, secret })).toThrow(/Missing/);
  });

  it('are never sent to addresses that tunnel into private networks', () => {
    for (const ip of ['2002:7f00:1::', '2002:a00:1::', '64:ff9b::7f00:1', '::127.0.0.1', 'fec0::1']) expect(isPrivateAddress(ip), ip).toBe(true);
  });
});

describe('accounts', () => {
  it('cancels open reset links when the password is changed', async () => {
    const account = await createAccount(api);
    await api.http.post('/api/v1/auth/forgot-password').send({ email: account.email }).expect(200);
    const token = tokenFrom(await lastEmail(account.email));
    await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Brand-new-pass-9' }).expect(200);
    await api.http.post('/api/v1/auth/reset-password').send({ token, password: 'Attacker-pass-1' }).expect(400);
  });

  it('removes personal data everywhere when an account is deleted', async () => {
    const account = await createAccount(api, { name: 'Zeynep Unique' });
    await createProject(account);
    await account.post('/me/delete', { password: PASSWORD, confirm: account.email }).expect(200);
    const id = account.user._id;
    expect(await AuditLog.countDocuments({ $or: [{ 'actor.user': id, 'actor.label': account.email }, { 'actor.label': account.email }] })).toBe(0);
    expect(await EmailMessage.countDocuments({ to: account.email })).toBe(0);
    expect(await Notification.countDocuments({ user: id })).toBe(0);
    expect((await User.findById(id)).name).toBe('Deleted user');
  });

  it('cannot exceed the project limit with simultaneous requests', async () => {
    const account = await createAccount(api, { plan: 'free' });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => account.post('/projects', { name: `P${i}`, environment: 'development' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await account.get('/projects')).body.data).toHaveLength(1);
  });
});

describe('input', () => {
  it('refuses operators, prototype keys and deep nesting without a server error', async () => {
    const f = await fixture();
    const send = (body) => f.undo.http.request('POST', '/events', { body }).then(() => 201, (e) => e.status);
    const deep = JSON.parse(`${'{"a":'.repeat(60)}1${'}'.repeat(60)}`);
    for (const after of [deep, { $set: { x: 1 } }, JSON.parse('{"__proto__":{"admin":true}}'), JSON.parse('{"a":{"constructor":{"prototype":1}}}')]) {
      const status = await send({ ...base, resourceId: 'bad', operation: 'UPDATE', before: { x: 1 }, after, status: 'COMMITTED' });
      expect([201, 400], JSON.stringify(after).slice(0, 40)).toContain(status);
    }
    expect({}.admin).toBeUndefined();
    for (const query of ['operation[$ne]=x', 'status[$gt]=', 'limit=99999', 'from=yesterday']) expect((await f.owner.get(`/events?${query}`)).status, query).toBeLessThan(500);
    expect((await f.owner.post('/recovery/preview', { eventId: { $gt: '' } })).status).toBe(400);
  });
});
