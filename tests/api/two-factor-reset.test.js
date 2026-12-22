// Two-factor authentication, step C2 batch 2: reset by a platform administrator (web) and from the
// command line. Both use the same removal as turning it off (removeTwoFactor): one transaction.
import { spawn } from 'node:child_process';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, AuthToken, EmailMessage, RateLimitCounter, Session, TwoFactor, User } from '../../apps/api/src/models/index.js';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { PASSWORD, createAccount, lastEmail, startApi } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const clockAt = (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms); };
const stepStart = (step) => step * 30_000 + 1000;
const login = (email, password = PASSWORD) => api.http.post('/api/v1/auth/login').send({ email, password });

async function enrolled(account) {
  const a = account || await createAccount(api);
  const { secret } = (await a.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
  const confirmed = await a.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
  return { ...a, secret, recoveryCodes: confirmed.body.data.recoveryCodes, step: stepAt() };
}
async function anAdmin() {
  const account = await createAccount(api);
  await User.updateOne({ _id: account.user._id }, { platformRole: 'admin' });
  return account;
}
const reset = (admin, target, body) => admin.post(`/admin/users/${target.user.publicId}/two-factor/reset`, body);
const isOn = async (account) => Boolean(await TwoFactor.exists({ user: account.user._id, enabledAt: { $ne: null } }));
const flag = async (account) => (await User.findById(account.user._id).lean()).twoFactorEnabledAt;
const activeSessions = (account) => Session.countDocuments({ user: account.user._id, revokedAt: null });

describe('who may reset', () => {
  it('only platform administrators, checked from the database on every request', async () => {
    const target = await enrolled();
    const person = await createAccount(api);
    expect((await reset(person, target, { password: PASSWORD })).status).toBe(403);
    expect((await api.http.post(`/api/v1/admin/users/${target.user.publicId}/two-factor/reset`).send({ password: PASSWORD })).status).toBe(401);
    const admin = await anAdmin();
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'user' }); // demoted, same session
    expect((await reset(admin, target, { password: PASSWORD })).status).toBe(403);
    expect(await isOn(target)).toBe(true);
  });

  it('not one\'s own two-factor, which needs the command line', async () => {
    const admin = await enrolled(await anAdmin());
    const res = await reset(admin, admin, { password: PASSWORD, code: codeAt(admin.secret, stepAt() + 1) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('OWN_ACCOUNT');
    expect(await isOn(admin)).toBe(true);
  });

  it('another administrator, a suspended user, and nobody unknown or without two-factor', async () => {
    const admin = await anAdmin();
    const otherAdmin = await enrolled(await anAdmin());
    await reset(admin, otherAdmin, { password: PASSWORD }).expect(200);
    expect(await isOn(otherAdmin)).toBe(false);

    const suspended = await enrolled();
    await User.updateOne({ _id: suspended.user._id }, { status: 'suspended' });
    await reset(admin, suspended, { password: PASSWORD }).expect(200);

    expect((await admin.post('/admin/users/user_doesnotexist0000000/two-factor/reset', { password: PASSWORD })).status).toBe(404);
    const without = await createAccount(api);
    // Refused before the password is even checked, so a wrong one gets the same answer.
    expect((await reset(admin, without, { password: 'Wrong-password-1' })).body.error.code).toBe('TWO_FACTOR_NOT_ENABLED');
  });
});

describe('what the administrator must prove', () => {
  it('their password', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    expect((await reset(admin, target, { password: 'Wrong-password-1' })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await reset(admin, target, {})).status).toBe(400);
    expect(await isOn(target)).toBe(true);
  });

  it('and their own current authenticator code when they use two-factor, never a recovery code', async () => {
    const admin = await enrolled(await anAdmin());
    const target = await enrolled();
    clockAt(stepStart(admin.step + 2));
    expect((await reset(admin, target, { password: PASSWORD })).body.error.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect((await reset(admin, target, { password: PASSWORD, code: codeAt(admin.secret, stepAt() + 5) })).body.error.code).toBe('INVALID_CODE');
    expect((await reset(admin, target, { password: PASSWORD, recoveryCode: admin.recoveryCodes[0] })).body.error.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect((await reset(admin, target, { password: PASSWORD, code: codeAt(target.secret, stepAt()) })).body.error.code).toBe('INVALID_CODE'); // the target's code is not the admin's
    expect(await isOn(target)).toBe(true);
    const code = codeAt(admin.secret, stepAt());
    await reset(admin, target, { password: PASSWORD, code }).expect(200);
    expect(await isOn(target)).toBe(false);
    // The admin's code was used up: it cannot reset a second person.
    const second = await enrolled();
    expect((await reset(admin, second, { password: PASSWORD, code })).body.error.code).toBe('INVALID_CODE');
    const left = (await TwoFactor.findOne({ user: admin.user._id }).select('+recoveryCodeHashes').lean()).recoveryCodeHashes.length;
    expect(left).toBe(10);
  });

  it('cannot reset while their own account is marked as using two-factor without its record', async () => {
    const admin = await enrolled(await anAdmin());
    await TwoFactor.deleteOne({ user: admin.user._id });
    const target = await enrolled();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    expect((await reset(admin, target, { password: PASSWORD })).body.error.code).toBe('TWO_FACTOR_UNAVAILABLE');
    expect(await isOn(target)).toBe(true);
  });
});

describe('what a reset does', () => {
  it('removes two-factor and the flag, ends every session and waiting sign-in, audits and tells the person', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    clockAt(stepStart(target.step + 2));
    const challenge = (await login(target.email)).body.data.challenge;
    const second = (await api.http.post('/api/v1/auth/login/two-factor').send({ challenge, code: codeAt(target.secret, stepAt()) }).expect(200)).body.data.accessToken;
    const waiting = (await login(target.email)).body.data.challenge;
    expect(await activeSessions(target)).toBe(2);

    const res = await reset(admin, target, { password: PASSWORD }).expect(200);
    expect(res.body.data).toEqual({ id: target.user.publicId, twoFactorEnabled: false, sessionsEnded: 2, repaired: false });
    expect(await isOn(target)).toBe(false);
    expect(await TwoFactor.exists({ user: target.user._id })).toBeNull();
    expect(await flag(target)).toBeUndefined();
    expect(await activeSessions(target)).toBe(0);
    await target.get('/me').expect(401);
    await api.http.get('/api/v1/me').set('Authorization', `Bearer ${second}`).expect(401);
    expect(await AuthToken.countDocuments({ user: target.user._id, purpose: 'login-2fa' })).toBe(0);
    expect((await api.http.post('/api/v1/auth/login/two-factor').send({ challenge: waiting, code: codeAt(target.secret, stepAt() + 1) })).body.error.code).toBe('CHALLENGE_ENDED');

    const entry = await AuditLog.findOne({ action: 'admin.2fa_reset', target: target.user.publicId }).lean();
    expect(entry).toMatchObject({ category: 'admin', actor: { user: admin.user._id, label: admin.email } });
    expect(entry.details).toEqual({ sessionsEnded: 2 });
    const wrapper = await AuditLog.findOne({ action: 'admin POST /admin/users/:id/two-factor/reset', target: target.user.publicId }).lean();
    expect(wrapper.details).toEqual({ fields: ['password'] });
    const notice = await lastEmail(target.email);
    expect(notice.subject).toBe('Two-factor authentication was reset for your UNDO account');
    // The admin is still signed in, and the person now signs in with the password alone.
    await admin.get('/me').expect(200);
    expect((await login(target.email).expect(200)).body.data.accessToken).toBeTruthy();
    expect((await admin.get('/admin/users?q=' + encodeURIComponent(target.email))).body.data[0].twoFactorEnabled).toBe(false);
  });

  it('repairs an account whose flag is on without a record', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    await TwoFactor.deleteOne({ user: target.user._id });
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    expect((await login(target.email)).body.error.code).toBe('TWO_FACTOR_UNAVAILABLE'); // refused before (M2)
    const res = await reset(admin, target, { password: PASSWORD }).expect(200);
    expect(res.body.data.repaired).toBe(true);
    expect(await flag(target)).toBeUndefined();
    expect((await login(target.email).expect(200)).body.data.accessToken).toBeTruthy();
    expect((await AuditLog.findOne({ action: 'admin.2fa_reset', target: target.user.publicId }).lean()).details.repaired).toBe(true);
  });

  it('changes nothing when the transaction fails', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    const sessions = await activeSessions(target);
    // Only the reset's own audit entry fails (the admin route's request entry is written before it).
    const create = AuditLog.create.bind(AuditLog);
    vi.spyOn(AuditLog, 'create').mockImplementation((docs, options) => (
      Array.isArray(docs) && docs[0]?.action === 'admin.2fa_reset' ? Promise.reject(new Error('audit store down')) : create(docs, options)));
    expect((await reset(admin, target, { password: PASSWORD })).status).toBe(500);
    expect(await isOn(target)).toBe(true);
    expect(await flag(target)).toBeTruthy();
    expect(await activeSessions(target)).toBe(sessions);
    expect(await EmailMessage.countDocuments({ to: target.email, subject: 'Two-factor authentication was reset for your UNDO account' })).toBe(0);
  });

  it('is still reported as done when the email cannot be queued', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    vi.spyOn(EmailMessage, 'create').mockRejectedValue(new Error('mail store down'));
    const res = await reset(admin, target, { password: PASSWORD });
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect(await isOn(target)).toBe(false);
  });

  it('is refused with 503 when sign-in attempts cannot be counted', async () => {
    const admin = await anAdmin();
    const target = await enrolled();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockRejectedValue(new Error('connection lost'));
    const res = await reset(admin, target, { password: PASSWORD });
    vi.restoreAllMocks();
    expect(res.status).toBe(503);
    expect(await isOn(target)).toBe(true);
  });

  it('keeps passwords and codes out of audit entries and log lines', async () => {
    const admin = await enrolled(await anAdmin());
    const target = await enrolled();
    // The exact lines the logger writes, at its most verbose level.
    const errors = [];
    vi.spyOn(logger[pino.symbols.streamSym], 'write').mockImplementation((line) => { errors.push(String(line)); return true; });
    const level = logger.level;
    logger.level = 'trace';
    clockAt(stepStart(admin.step + 2));
    const code = codeAt(admin.secret, stepAt());
    try {
      await reset(admin, target, { password: PASSWORD, code }).expect(200);
    } finally {
      logger.level = level;
    }
    expect(errors.join('')).toContain('two-factor/reset');
    const audits = JSON.stringify(await AuditLog.find({ $or: [{ target: target.user.publicId }, { 'actor.user': admin.user._id }] }).lean());
    for (const value of [PASSWORD, code, admin.secret, target.secret, ...target.recoveryCodes]) {
      expect(audits).not.toContain(value);
      expect(errors.join('')).not.toContain(value);
    }
  });
});

describe('the command line', () => {
  const run = (args, { uri = api.dbUri.toString() } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['apps/api/src/scripts/reset-two-factor.js', ...args], {
      env: { PATH: process.env.PATH, NODE_ENV: 'test', MONGODB_URI: uri, JWT_SECRET: process.env.JWT_SECRET, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY },
    });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    child.on('close', (code) => resolve({ code, output }));
  });
  const masked = (email) => `${email[0]}***@${email.split('@')[1]}`;

  it('explains its use and refuses unknown accounts', async () => {
    expect((await run([])).code).toBe(1);
    expect((await run(['a@example.com', 'b@example.com'])).code).toBe(1);
    expect((await run(['a@example.com', '--force'])).code).toBe(1);
    const unknown = await run(['nobody-here@example.com', '--yes']);
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain('n***@example.com');
    expect(unknown.output).not.toContain('nobody-here');
  }, 30_000);

  it('changes nothing without --yes, and says what it would do', async () => {
    const target = await enrolled();
    const sessions = await activeSessions(target);
    const dry = await run([target.email.toUpperCase()]);
    expect(dry.code).toBe(2);
    expect(dry.output).toContain(masked(target.email));
    expect(dry.output).toContain(target.user.publicId);
    expect(dry.output).toContain('Two-factor authentication: on since');
    expect(dry.output).toContain(`Sessions that would end: ${sessions}`);
    expect(dry.output).toContain(`Database: ${new URL(api.dbUri.toString()).host}${new URL(api.dbUri.toString()).pathname}`);
    expect(dry.output).toContain('Nothing was changed');
    expect(await isOn(target)).toBe(true);
    expect(await activeSessions(target)).toBe(sessions);
    expect(await AuditLog.exists({ action: 'admin.2fa_reset', target: target.user.publicId })).toBeNull();
    for (const value of [target.email, target.secret, ...target.recoveryCodes]) expect(dry.output).not.toContain(value);
  }, 30_000);

  it('resets with --yes through the same removal as the admin page', async () => {
    const target = await enrolled();
    const challenge = (await login(target.email)).body.data.challenge;
    const done = await run([target.email, '--yes']);
    expect(done.code).toBe(0);
    expect(done.output).toContain('Two-factor authentication was reset');
    expect(done.output).toContain('Sessions ended: 1');
    expect(await isOn(target)).toBe(false);
    expect(await flag(target)).toBeUndefined();
    expect(await activeSessions(target)).toBe(0);
    expect(await AuthToken.exists({ user: target.user._id, purpose: 'login-2fa' })).toBeNull();
    expect(challenge).toBeTruthy();
    const entry = await AuditLog.findOne({ action: 'admin.2fa_reset', target: target.user.publicId }).lean();
    expect(entry).toMatchObject({ category: 'admin', actor: { label: 'command line' }, details: { sessionsEnded: 1 } });
    expect((await lastEmail(target.email)).subject).toBe('Two-factor authentication was reset for your UNDO account');
    for (const value of [target.email, target.secret, ...target.recoveryCodes]) expect(done.output).not.toContain(value);

    const again = await run([target.email, '--yes']);
    expect(again.code).toBe(0);
    expect(again.output).toContain('Nothing to do');
  }, 30_000);

  it('repairs an account whose flag is on without a record', async () => {
    const target = await enrolled();
    await TwoFactor.deleteOne({ user: target.user._id });
    const dry = await run([target.email]);
    expect(dry.code).toBe(2);
    expect(dry.output).toContain('its record is missing');
    const done = await run([target.email, '--yes']);
    expect(done.code).toBe(0);
    expect(done.output).toContain('repaired');
    expect(await flag(target)).toBeUndefined();
    expect((await AuditLog.findOne({ action: 'admin.2fa_reset', target: target.user.publicId }).lean()).details.repaired).toBe(true);
  }, 30_000);

  it('fails with code 1 when the database cannot be reached, and prints no connection credentials', async () => {
    const failed = await run(['someone@example.com', '--yes'], { uri: 'mongodb://ci-user:ci-pass-123@127.0.0.1:9/undo?serverSelectionTimeoutMS=500&directConnection=true' });
    expect(failed.code).not.toBe(0);
    expect(failed.code).not.toBe(2);
    expect(failed.output).not.toContain('ci-pass-123');
  }, 60_000);
});
