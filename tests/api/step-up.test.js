// Two-factor authentication, step C3: a fresh authenticator code (step-up) before a person approves a
// restore, where a project asks for it. Bound to the session, never a recovery code, five minutes.
import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, RecoveryRequest, Session, TwoFactor, User } from '../../apps/api/src/models/index.js';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { approveRequest, createBatch } from '../../apps/api/src/services/recovery.service.js';
import { Event, Project } from '../../apps/api/src/models/index.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { PASSWORD, createAccount, createClient, createProject, startApi, waitFor } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const FIVE_MINUTES = 5 * 60_000;
const clockAt = (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms); };
const stepStart = (step) => step * 30_000 + 1000;
const asToken = (token) => ({
  get: (path) => api.http.get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`),
  post: (path, body) => api.http.post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
  patch: (path, body) => api.http.patch(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
});

/**
 * An account with two-factor on. `next()` moves the clock to the following 30-second step and returns
 * that step's code, so every code is new (codes work once) and time moves forward in small steps.
 */
async function enrolled(options) {
  const account = await createAccount(api, options);
  const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
  const confirmed = await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
  let step = stepAt();
  const next = () => { step += 1; clockAt(stepStart(step)); return codeAt(secret, step); };
  return { ...account, secret, recoveryCodes: confirmed.body.data.recoveryCodes, next, now: () => stepStart(step) };
}

const stepUp = (as, code) => as.post('/me/two-factor/verify', { code });

/** A project whose application can restore products, and a committed change to restore. */
async function shop(account) {
  const project = await createProject(account);
  const client = createClient(api, project);
  client.registerHandler('product', { applyFields: async () => ({ status: 'applied' }), recreate: async () => ({ status: 'applied' }) });
  await client.syncHandlers();
  return { project, client };
}
async function changed(client, resourceId = `p-${crypto.randomBytes(4).toString('hex')}`) {
  const captured = await client.capture({ resource: 'product', resourceId, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 }, actor: { id: 'a' } });
  await captured.commit();
  return captured.event.id;
}
async function requested(as, eventId) {
  const { currentVersion } = (await as.post('/recovery/preview', { eventId }).expect(200)).body.data;
  const res = await as.post('/recovery/requests', { eventId, expectedVersion: currentVersion });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id;
}
const approve = (as, id) => as.post(`/recovery/requests/${id}/approve`);
const statusOf = async (id) => (await RecoveryRequest.findOne({ publicId: id }).lean()).status;

/** Turns the project setting on, stepping up first as it requires. */
async function requireStepUp(account, project) {
  await stepUp(account, account.next()).expect(200);
  await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: true }).expect(200);
}

describe('step-up itself', () => {
  it('needs two-factor authentication', async () => {
    const account = await createAccount(api);
    const res = await stepUp(account, '123456');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TWO_FACTOR_NOT_ENABLED');
  });

  it('accepts the current authenticator code once, for this session only, for five minutes, and audits it', async () => {
    const account = await enrolled();
    const code = account.next();
    const res = await stepUp(account, code).expect(200);
    expect(new Date(res.body.data.freshUntil).getTime()).toBe(account.now() + FIVE_MINUTES);
    const status = (await account.get('/me/two-factor').expect(200)).body.data;
    expect(status.stepUpFreshUntil).toBe(res.body.data.freshUntil);
    const sessions = await Session.find({ user: account.user._id, revokedAt: null }).lean();
    expect(sessions.filter((s) => s.stepUpAt)).toHaveLength(1);
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.2fa_step_up' })).toBeTruthy();

    // The same code again (a replay) is refused, also from the same session.
    expect((await stepUp(account, code)).body.error.code).toBe('INVALID_CODE');
  });

  it('never accepts a recovery code, a wrong code or nothing', async () => {
    const account = await enrolled();
    account.next();
    // Both shapes a recovery code can have: starting with a letter, and starting with a digit like a TOTP code.
    const shapes = [account.recoveryCodes.find((c) => /^[A-Z]/.test(c)), account.recoveryCodes.find((c) => /^\d/.test(c))].filter(Boolean);
    expect(shapes.length).toBeGreaterThan(0);
    for (const recoveryCode of shapes) {
      expect((await stepUp(account, recoveryCode)).body.error.code).toBe('INVALID_CODE');
      expect((await stepUp(account, recoveryCode.replace(/-/g, ''))).body.error.code).toBe('INVALID_CODE');
    }
    expect((await account.post('/me/two-factor/verify', { recoveryCode: account.recoveryCodes[0] })).status).toBe(400);
    expect((await stepUp(account, '000000')).status).toBe(400);
    expect((await account.post('/me/two-factor/verify', {})).status).toBe(400);
    expect(await Session.exists({ user: account.user._id, stepUpAt: { $exists: true } })).toBeNull();
    // The recovery code was not used up by the attempt.
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toHaveLength(10);
  });

  it('counts every try towards the person\'s limit', async () => {
    // Tries are counted in fixed 15-minute windows of the clock. Every try here must fall in one
    // window, or the count starts again: start 5 minutes into the next window (ahead of the real
    // time, so sessions stay valid), which leaves room for the small steps next() takes.
    const WINDOW = 15 * 60_000;
    const start = Math.ceil(Date.now() / WINDOW) * WINDOW + 5 * 60_000;
    clockAt(start);
    const account = await enrolled();
    account.next();
    const answers = [];
    for (let i = 0; i < 10; i += 1) answers.push((await stepUp(account, '000000')).status);
    // Setup and confirmation already counted two of the ten tries in 15 minutes.
    expect(answers).toEqual([400, 400, 400, 400, 400, 400, 400, 400, 429, 429]);
    // A right code is refused too while the limit holds.
    expect((await stepUp(account, account.next())).status).toBe(429);
    expect(Math.floor(account.now() / WINDOW)).toBe(Math.floor(start / WINDOW));
  });

  it('answers 503, never a pass, when the account says two-factor is on but its record is missing', async () => {
    const account = await enrolled();
    await TwoFactor.deleteOne({ user: account.user._id });
    expect((await stepUp(account, account.next())).status).toBe(503);
  });

  it('belongs to one session: another session of the same person has not stepped up', async () => {
    const account = await enrolled();
    const challenge = (await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD }).expect(200)).body.data.challenge;
    const other = asToken((await api.http.post('/api/v1/auth/login/two-factor').send({ challenge, code: account.next() }).expect(200)).body.data.accessToken);
    await stepUp(account, account.next()).expect(200);
    expect((await account.get('/me/two-factor')).body.data.stepUpFreshUntil).toBeTruthy();
    expect((await other.get('/me/two-factor')).body.data.stepUpFreshUntil).toBeNull();
  });

  it('is cleared by a password change and by turning two-factor off', async () => {
    const account = await enrolled();
    await stepUp(account, account.next()).expect(200);
    await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', code: account.next() }).expect(200);
    expect((await account.get('/me/two-factor')).body.data.stepUpFreshUntil).toBeNull();

    await stepUp(account, account.next()).expect(200);
    await account.post('/me/two-factor/disable', { password: 'Changed-horse-77', code: account.next() }).expect(200);
    expect(await Session.exists({ user: account.user._id, stepUpAt: { $exists: true } })).toBeNull();
  });

  it('keeps codes out of the log lines and the audit entry', async () => {
    const account = await enrolled();
    const lines = [];
    const stream = logger[pino.symbols.streamSym];
    vi.spyOn(stream, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
    const wrong = '135792';
    account.next();
    await stepUp(account, wrong);
    const code = account.next();
    await stepUp(account, code).expect(200);
    const entries = await AuditLog.find({ 'actor.user': account.user._id }).lean();
    for (const text of [...lines, JSON.stringify(entries)]) {
      expect(text).not.toContain(code);
      expect(text).not.toContain(wrong);
      expect(text).not.toContain(account.recoveryCodes[0]);
    }
  });
});

describe('approving with the setting on', () => {
  it('changes nothing while the setting is off (the default)', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    expect(project.settings.requireStepUpForApproval).toBe(false);
    const id = await requested(account, await changed(client));
    await approve(account, id).expect(200);
    expect(await statusOf(id)).toBe('QUEUED');
  });

  it('asks for a fresh code, writes nothing without one, and approves within five minutes', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    // The step-up made to change the setting would still count: let it run out first.
    clockAt(account.now() + FIVE_MINUTES + 1000);
    const id = await requested(account, await changed(client));
    const detail = (await account.get(`/recovery/requests/${id}`).expect(200)).body.data;
    expect(detail.stepUp).toEqual({ required: true, twoFactorEnabled: true, freshUntil: null });

    const refused = await approve(account, id);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('STEP_UP_REQUIRED');
    const stored = await RecoveryRequest.findOne({ publicId: id }).lean();
    expect(stored.status).toBe('PENDING_APPROVAL');
    expect(stored.timeline.map((t) => t.status)).not.toContain('QUEUED');

    await stepUp(account, account.next()).expect(200);
    clockAt(account.now() + FIVE_MINUTES - 1000);
    expect((await approve(account, id).expect(200)).body.data.status).toBe('QUEUED');
  });

  it('stops counting after five minutes', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    const id = await requested(account, await changed(client));
    clockAt(account.now() + FIVE_MINUTES + 1);
    expect((await approve(account, id)).body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await statusOf(id)).toBe('PENDING_APPROVAL');
  });

  it('does not count a step-up made in another session', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    const challenge = (await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD }).expect(200)).body.data.challenge;
    const other = asToken((await api.http.post('/api/v1/auth/login/two-factor').send({ challenge, code: account.next() }).expect(200)).body.data.accessToken);
    const id = await requested(account, await changed(client));
    expect((await approve(other, id)).body.error.code).toBe('STEP_UP_REQUIRED');
    await approve(account, id).expect(200);
  });

  it('refuses an approver without two-factor authentication', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    const id = await requested(account, await changed(client));
    await account.post('/me/two-factor/disable', { password: PASSWORD, code: account.next() }).expect(200);
    const res = await approve(account, id);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('TWO_FACTOR_REQUIRED_FOR_APPROVAL');
    expect((await account.get(`/recovery/requests/${id}`)).body.data.stepUp).toMatchObject({ required: true, twoFactorEnabled: false });
  });

  it('checks the existing rules first: role, two-person approval, and the request\'s own state', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    await account.patch(`/projects/${project.id}`, { approval: 'two_person' }).expect(200);
    clockAt(account.now() + FIVE_MINUTES + 1000);
    const own = await requested(account, await changed(client));
    expect((await approve(account, own)).body.error.code).toBe('SECOND_PERSON_REQUIRED');

    await account.patch(`/projects/${project.id}`, { approval: 'owner' }).expect(200);
    await account.post(`/recovery/requests/${own}/cancel`).expect(200);
    expect((await approve(account, own)).body.error.code).toBe('NOT_PENDING');
  });

  it('writes no conflict result for a person who did not step up', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    clockAt(account.now() + FIVE_MINUTES + 1000);
    const resourceId = 'p-conflict';
    const id = await requested(account, await changed(client, resourceId));
    const later = await client.capture({ resource: 'product', resourceId, operation: 'UPDATE', before: { price: 2 }, after: { price: 3 } });
    await later.commit();
    expect((await approve(account, id)).body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await statusOf(id)).toBe('PENDING_APPROVAL');
    await stepUp(account, account.next()).expect(200);
    expect((await approve(account, id).expect(200)).body.data.status).toBe('CONFLICT');
  });

  it('protects batches: nothing is approved without a fresh code, all of it with one', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    clockAt(account.now() + FIVE_MINUTES + 1000);
    const doc = await Project.findOne({ publicId: project.id });
    const events = await Event.find({ publicId: { $in: [await changed(client), await changed(client), await changed(client)] } });
    const user = await User.findById(account.user._id);
    const { batchId, requests } = await createBatch({ auth: { type: 'user', user }, project: doc, events, input: {} });
    expect(requests).toHaveLength(3);

    const refused = await account.post(`/recovery/batches/${batchId}/approve`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await RecoveryRequest.countDocuments({ batchId, status: 'PENDING_APPROVAL' })).toBe(3);

    await stepUp(account, account.next()).expect(200);
    expect((await account.post(`/recovery/batches/${batchId}/approve`).expect(200)).body.data).toMatchObject({ approved: 3, conflicts: 0, failed: [] });
  });

  it('checks a whole batch against one moment, so it cannot run out halfway', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await requireStepUp(account, project);
    const doc = await Project.findOne({ publicId: project.id });
    const user = await User.findById(account.user._id);
    const session = await Session.findOne({ user: user._id, stepUpAt: { $exists: true } }).lean();
    const auth = { type: 'user', user, session };
    const asOf = new Date(account.now() + FIVE_MINUTES - 1000);
    const event = await Event.findOne({ publicId: await changed(client) });
    const id = await requested(account, event.publicId);
    clockAt(account.now() + FIVE_MINUTES + 60_000);
    const request = await RecoveryRequest.findOne({ publicId: id });
    // Without asOf, now: too late. With the batch's moment: still fresh.
    await expect(approveRequest({ auth, project: doc, request, role: 'owner' })).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await approveRequest({ auth, project: doc, request, role: 'owner', asOf })).status).toBe('QUEUED');
  });

  it('protects restores requested from an incident', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await account.post(`/projects/${project.id}/rules`, { name: 'Many deletions', operation: 'DELETE', threshold: 2, windowSeconds: 600, severity: 'critical' }).expect(201);
    await requireStepUp(account, project);
    vi.useRealTimers();
    for (let i = 0; i < 3; i += 1) {
      const id = `d-${i}`;
      await (await client.capture({ resource: 'product', resourceId: id, operation: 'CREATE', after: { price: i } })).commit();
      await (await client.capture({ resource: 'product', resourceId: id, operation: 'DELETE', before: { price: i } })).commit();
    }
    const incident = await waitFor(async () => (await account.get(`/incidents?projectId=${project.id}`)).body.data.find((i) => i.affectedCount === 3), { message: 'incident' });
    const { events } = (await account.get(`/incidents/${incident.id}`).expect(200)).body.data;
    const { batchId } = (await account.post(`/incidents/${incident.id}/restore`, { eventIds: events.map((e) => e.id) }).expect(201)).body.data;
    // The step-up that turned the setting on is real time now, still fresh: end it to test the refusal.
    await Session.updateMany({ user: account.user._id }, { $unset: { stepUpAt: '' } });
    expect((await account.post(`/recovery/batches/${batchId}/approve`)).body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await RecoveryRequest.countDocuments({ batchId, status: 'PENDING_APPROVAL' })).toBe(3);
    await stepUp(account, account.next()).expect(200);
    expect((await account.post(`/recovery/batches/${batchId}/approve`).expect(200)).body.data.approved).toBe(3);
  });

  it('leaves API-key approval as it was', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);
    const key = (await account.post(`/projects/${project.id}/credentials`, { name: 'Automation', scopes: ['history:read', 'restores:request', 'restores:approve'] }).expect(201)).body.data;
    await requireStepUp(account, project);
    clockAt(account.now() + FIVE_MINUTES + 1000);
    const automation = createClient(api, { ...project, credential: key });
    const eventId = await changed(client);
    const preview = await automation.previewRestore({ eventId });
    expect(preview.stepUp).toEqual({ required: false, twoFactorEnabled: false, freshUntil: null });
    const restore = await automation.restore({ eventId });
    expect(restore.status).toBe('QUEUED');
  });
});

describe('the project setting', () => {
  it('needs two-factor authentication and a fresh code to turn on, and a fresh code to turn off', async () => {
    const plain = await createAccount(api);
    const { project: other } = await shop(plain);
    const noTwoFactor = await plain.patch(`/projects/${other.id}`, { requireStepUpForApproval: true });
    expect(noTwoFactor.status).toBe(409);
    expect(noTwoFactor.body.error.code).toBe('TWO_FACTOR_NOT_ENABLED');

    const account = await enrolled();
    const { project } = await shop(account);
    account.next();
    expect((await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: true })).body.error.code).toBe('STEP_UP_REQUIRED');
    await stepUp(account, account.next()).expect(200);
    expect((await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: true }).expect(200)).body.data.settings.requireStepUpForApproval).toBe(true);
    expect(await AuditLog.exists({ action: 'project.updated', 'details.changed': 'requireStepUpForApproval' })).toBeTruthy();

    clockAt(account.now() + FIVE_MINUTES + 1000);
    // The same value again, or other settings, need nothing.
    await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: true, name: 'Shop 2', approval: 'member' }).expect(200);
    expect((await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: false })).body.error.code).toBe('STEP_UP_REQUIRED');
    expect((await Project.findOne({ publicId: project.id }).lean()).settings.recovery.requireStepUpForApproval).toBe(true);
    await stepUp(account, account.next()).expect(200);
    expect((await account.patch(`/projects/${project.id}`, { requireStepUpForApproval: false }).expect(200)).body.data.settings.requireStepUpForApproval).toBe(false);
  });

  it('while on, needs a fresh code to open API approval or to make a key that can approve', async () => {
    const account = await enrolled();
    const { project } = await shop(account);
    await requireStepUp(account, project);
    clockAt(account.now() + FIVE_MINUTES + 1000);

    expect((await account.patch(`/projects/${project.id}`, { allowApiApproval: true })).body.error.code).toBe('STEP_UP_REQUIRED');
    const approver = { name: 'Approver', scopes: ['history:read', 'restores:request', 'restores:approve'] };
    expect((await account.post(`/projects/${project.id}/credentials`, approver)).body.error.code).toBe('STEP_UP_REQUIRED');
    // A key that cannot approve needs nothing.
    await account.post(`/projects/${project.id}/credentials`, { name: 'Connector' }).expect(201);

    await stepUp(account, account.next()).expect(200);
    const key = (await account.post(`/projects/${project.id}/credentials`, approver).expect(201)).body.data;
    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);

    clockAt(account.now() + FIVE_MINUTES + 1000);
    expect((await account.post(`/projects/${project.id}/credentials/rotate`, { credentialId: key.id })).body.error.code).toBe('STEP_UP_REQUIRED');
    // Dropping the approval scope in the replacement needs nothing.
    await account.post(`/projects/${project.id}/credentials/rotate`, { credentialId: key.id, scopes: ['history:read', 'restores:request'] }).expect(201);
  });

  it('while off, opening API approval and approving keys work as before', async () => {
    const account = await createAccount(api);
    const { project } = await shop(account);
    await account.patch(`/projects/${project.id}`, { allowApiApproval: true }).expect(200);
    await account.post(`/projects/${project.id}/credentials`, { name: 'Approver', scopes: ['history:read', 'restores:approve'] }).expect(201);
  });

  it('is shown in the restore preview', async () => {
    const account = await enrolled();
    const { project, client } = await shop(account);
    const eventId = await changed(client);
    expect((await account.post('/recovery/preview', { eventId }).expect(200)).body.data.stepUp).toEqual({ required: false, twoFactorEnabled: true, freshUntil: null });
    await requireStepUp(account, project);
    const { stepUp: info } = (await account.post('/recovery/preview', { eventId }).expect(200)).body.data;
    expect(info.required).toBe(true);
    expect(new Date(info.freshUntil).getTime()).toBe(account.now() + FIVE_MINUTES);
  });
});
