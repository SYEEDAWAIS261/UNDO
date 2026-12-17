import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccount, createProject, lastEmail, PASSWORD, startApi, tokenFrom, uniqueEmail } from './harness.js';
import { Session, User } from '../../apps/api/src/models/index.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(() => api.stop());

const form = (over = {}) => ({ name: 'Ada', email: uniqueEmail(), password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true, ...over });
const register = (body) => api.http.post('/api/v1/auth/register').send(body);
const refresh = (cookie) => api.http.post('/api/v1/auth/refresh').set('Cookie', cookie).set('X-Requested-With', 'undo-web');

describe('registration', () => {
  it('stores a hashed password and does not claim that an email was sent', async () => {
    const body = form();
    const res = await register(body).expect(201);
    expect(res.body.data.verificationEmail).toBe('not_sent');
    const user = await User.findOne({ email: body.email }).select('+passwordHash');
    expect(user.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(JSON.stringify(res.body)).not.toContain(user.passwordHash);
    expect((await lastEmail(body.email)).status).toBe('NOT_SENT');
  });

  it('rejects a duplicate email, whatever its letter case', async () => {
    const body = form();
    await register(body).expect(201);
    const res = await register({ ...body, email: body.email.toUpperCase() }).expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    ['weak password', { password: 'short', confirmPassword: 'short' }, 'password'],
    ['mismatch', { confirmPassword: 'Different-pass-1' }, 'confirmPassword'],
    ['terms not accepted', { acceptTerms: false }, 'acceptTerms'],
    ['bad email', { email: 'nope' }, 'email'],
  ])('rejects %s', async (_name, over, field) => {
    const res = await register(form(over)).expect(400);
    expect(res.body.error.details.map((d) => d.field)).toContain(field);
  });

  it('ignores attempts to set protected fields', async () => {
    const body = form({ platformRole: 'admin', emailVerifiedAt: new Date() });
    await register(body).expect(201);
    const user = await User.findOne({ email: body.email });
    expect(user.platformRole).toBe('user');
    expect(user.emailVerifiedAt).toBeUndefined();
  });
});

describe('email verification', () => {
  it('is required before creating a project and works once', async () => {
    const body = form();
    await register(body).expect(201);
    const { accessToken } = (await api.http.post('/api/v1/auth/login').send(body).expect(200)).body.data;
    const create = () => api.http.post('/api/v1/projects').set('Authorization', `Bearer ${accessToken}`).send({ name: 'P', environment: 'development' });
    expect((await create().expect(403)).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const token = tokenFrom(await lastEmail(body.email));
    await api.http.post('/api/v1/auth/verify-email').send({ token }).expect(200);
    await create().expect(201);
    expect((await api.http.post('/api/v1/auth/verify-email').send({ token }).expect(400)).body.error.code).toBe('INVALID_TOKEN');
  });
});

describe('sign in', () => {
  it('gives the same answer for a wrong password and an unknown account', async () => {
    const { email } = await createAccount(api);
    const wrong = await api.http.post('/api/v1/auth/login').send({ email, password: 'Wrong-pass-123' }).expect(401);
    const unknown = await api.http.post('/api/v1/auth/login').send({ email: uniqueEmail(), password: 'Wrong-pass-123' }).expect(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('rejects query operators in place of strings', async () => {
    await api.http.post('/api/v1/auth/login').send({ email: { $ne: null }, password: { $ne: null } }).expect(400);
  });

  it('sets an HttpOnly refresh cookie, rotates it, and ends the session when an old one is reused', async () => {
    const account = await createAccount(api);
    const [first] = account.cookie;
    expect(first).toMatch(/HttpOnly/);
    expect(first).toMatch(/SameSite=Lax/);
    const next = (await refresh(first).expect(200)).headers['set-cookie'][0];
    expect(next.split(';')[0]).not.toBe(first.split(';')[0]);
    await Session.updateMany({ user: account.user._id }, { rotatedAt: new Date(Date.now() - 60_000) });
    await refresh(first).expect(401);
    await refresh(next).expect(401);
  });

  it('refuses a refresh that does not come from the web app', async () => {
    const { cookie } = await createAccount(api);
    await api.http.post('/api/v1/auth/refresh').set('Cookie', cookie).expect(403);
    await refresh(cookie).set('Origin', 'https://evil.example').expect(403);
  });

  it('signs out this session, or every session, immediately', async () => {
    const account = await createAccount(api);
    const second = (await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD })).body.data.accessToken;
    expect((await account.get('/me/sessions').expect(200)).body.data).toHaveLength(2);
    await api.http.post('/api/v1/auth/logout').set('Cookie', account.cookie).set('X-Requested-With', 'undo-web').expect(200);
    await account.get('/me').expect(401);
    const asSecond = () => api.http.get('/api/v1/me').set('Authorization', `Bearer ${second}`);
    await asSecond().expect(200);
    await api.http.post('/api/v1/auth/logout-all').set('Authorization', `Bearer ${second}`).expect(200);
    await asSecond().expect(401);
  });
});

describe('password reset', () => {
  it('replaces the password, ends all sessions, and the link works once', async () => {
    const account = await createAccount(api);
    await api.http.post('/api/v1/auth/forgot-password').send({ email: account.email }).expect(200);
    const token = tokenFrom(await lastEmail(account.email));
    await api.http.post('/api/v1/auth/reset-password').send({ token, password: 'Brand-new-pass-9' }).expect(200);
    await account.get('/me').expect(401);
    await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD }).expect(401);
    await api.http.post('/api/v1/auth/login').send({ email: account.email, password: 'Brand-new-pass-9' }).expect(200);
    await api.http.post('/api/v1/auth/reset-password').send({ token, password: 'Another-pass-10' }).expect(400);
  });

  it('does not reveal whether an account exists', async () => {
    await api.http.post('/api/v1/auth/forgot-password').send({ email: uniqueEmail() }).expect(200);
  });
});

describe('account', () => {
  it('changes the password only with the current one, and signs out other sessions', async () => {
    const account = await createAccount(api);
    const other = (await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD })).body.data.accessToken;
    await account.post('/me/password', { currentPassword: 'nope', newPassword: 'Brand-new-pass-9' }).expect(400);
    await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Brand-new-pass-9' }).expect(200);
    await account.get('/me').expect(200);
    await api.http.get('/api/v1/me').set('Authorization', `Bearer ${other}`).expect(401);
  });

  it('is deleted only after confirmation, together with its projects', async () => {
    const account = await createAccount(api);
    await createProject(account);
    await account.post('/me/delete', { password: PASSWORD, confirm: 'wrong' }).expect(400);
    await account.post('/me/delete', { password: PASSWORD, confirm: account.email }).expect(200);
    await account.get('/me').expect(401);
    expect(await User.exists({ email: account.email })).toBeNull();
  });
});

describe('platform administration', () => {
  it('is closed to normal users, and never returns customer payloads', async () => {
    const account = await createAccount(api);
    await account.get('/admin/users').expect(403);
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    const project = await createProject(account);
    for (const path of ['/admin/overview', '/admin/health', '/admin/users', '/admin/projects', '/admin/jobs', '/admin/plans', '/admin/settings', '/admin/audit', '/admin/messages']) {
      await admin.get(path).expect(200);
    }
    await admin.get(`/projects/${project.id}`).expect(404);
    await admin.get(`/events?projectId=${project.id}`).expect(404);
    const log = (await admin.get('/admin/audit?category=admin').expect(200)).body.data;
    expect(log.some((l) => l.action.includes('/admin/projects'))).toBe(true);
  });

  it('can suspend a user, which ends their sessions', async () => {
    const account = await createAccount(api);
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    await admin.patch(`/admin/users/${account.user.publicId}`, { status: 'suspended' }).expect(200);
    await account.get('/me').expect(401);
    await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD }).expect(403);
  });
});
