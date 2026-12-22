// Two-factor authentication, step C1: TOTP, setup, sign-in with a code, replay protection and limits.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, AuthToken, EmailMessage, RateLimitCounter, Session, TwoFactor, User } from '../../apps/api/src/models/index.js';
import { base32Decode, base32Encode, codeAt, matchStep, otpauthUrl, stepAt } from '../../apps/api/src/utils/totp.js';
import { createKeyRing, decryptSecret } from '../../apps/api/src/utils/crypto.js';
import { rotateSecrets } from '../../apps/api/src/services/secret-rotation.service.js';
import { useCode } from '../../apps/api/src/services/two-factor.service.js';
import { createAttemptCounter } from '../../apps/api/src/middleware/limits.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { PASSWORD, createAccount, createProject, lastEmail, shared, startApi, tokenFrom, waitFor } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** Moves the clock the application sees; timers stay real. */
const clockAt = (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms); };
/** The start of a time step that is safely inside it, so a code does not change during a test. */
const stepStart = (step) => step * 30_000 + 1000;

const login = (email, password = PASSWORD) => api.http.post('/api/v1/auth/login').send({ email, password });
const withCode = (challenge, code) => api.http.post('/api/v1/auth/login/two-factor').send({ challenge, code });

/** An account with two-factor on. Returns it with the secret its authenticator app holds. */
async function enrolled() {
  const account = await createAccount(api);
  const setup = await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200);
  const { secret } = setup.body.data;
  await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
  return { ...account, secret };
}

describe('TOTP', () => {
  it('matches the RFC 6238 test vectors (SHA-1, 8 digits)', () => {
    const key = Buffer.from('12345678901234567890');
    const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
    for (const [seconds, code] of vectors) expect(codeAt(key, Math.floor(seconds / 30), { digits: 8 })).toBe(code);
  });

  it('encodes base32 as RFC 4648 does, and reads keys as people type them', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Encode(Buffer.from('f'))).toBe('MY');
    expect(base32Decode('mzxw 6ytb-oi==').toString()).toBe('foobar');
    const random = crypto.randomBytes(20);
    expect(base32Decode(base32Encode(random))).toEqual(random);
    expect(() => base32Decode('MZ1W')).toThrow();
  });

  it('accepts the current step and one on each side, each only after the last used one', () => {
    const secret = base32Encode(crypto.randomBytes(20));
    const now = stepStart(60_000_000);
    const step = stepAt(now);
    expect(matchStep(secret, codeAt(secret, step), { now })).toBe(step);
    expect(matchStep(secret, codeAt(secret, step - 1), { now })).toBe(step - 1);
    expect(matchStep(secret, codeAt(secret, step + 1), { now })).toBe(step + 1);
    expect(matchStep(secret, codeAt(secret, step - 2), { now })).toBeNull();
    expect(matchStep(secret, codeAt(secret, step + 2), { now })).toBeNull();
    expect(matchStep(secret, codeAt(secret, step), { now, afterStep: step })).toBeNull();
    expect(matchStep(secret, codeAt(secret, step - 1), { now, afterStep: step - 1 })).toBeNull();
    const spaced = codeAt(secret, step).replace(/^(\d{3})/, '$1 ');
    expect(matchStep(secret, spaced, { now })).toBe(step);
    for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined, '12345a']) expect(matchStep(secret, bad, { now })).toBeNull();
  });

  it('builds the link authenticator apps read', () => {
    const url = new URL(otpauthUrl({ secret: 'MZXW6YTBOI', account: 'ana@example.com', issuer: 'UNDO' }));
    expect(url.protocol).toBe('otpauth:');
    expect(url.host).toBe('totp');
    expect(decodeURIComponent(url.pathname)).toBe('/UNDO:ana@example.com');
    expect(Object.fromEntries(url.searchParams)).toEqual({ secret: 'MZXW6YTBOI', issuer: 'UNDO', algorithm: 'SHA1', digits: '6', period: '30' });
  });
});

describe('setup', () => {
  it('needs the password, shows the secret once, and stores it only encrypted', async () => {
    const account = await createAccount(api);
    expect((await account.post('/me/two-factor/setup', { password: 'Wrong-password-1' })).body.error.code).toBe('WRONG_PASSWORD');
    const res = await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200);
    const { secret, otpauthUrl: link, expiresAt } = res.body.data;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(link).toContain(`secret=${secret}`);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);

    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+secretEncrypted').lean();
    expect(stored.secretEncrypted).toMatch(/^v2\./);
    expect(stored.secretEncrypted).not.toContain(secret);
    expect(decryptSecret(stored.secretEncrypted, stored.publicId)).toBe(secret);
    expect(stored.enabledAt).toBeUndefined();

    const status = await account.get('/me/two-factor').expect(200);
    expect(status.body.data).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0, recoveryCodesGeneratedAt: null, stepUpFreshUntil: null });
    expect((await account.get('/me').expect(200)).body.data.twoFactorEnabled).toBe(false);
    const audits = await AuditLog.find({ 'actor.user': account.user._id }).lean();
    expect(audits.map((a) => a.action)).toContain('user.2fa_setup_started');
    expect(JSON.stringify([status.body, audits])).not.toContain(secret);
  });

  it('refuses a wrong code, then turns on with a right one and signs out other sessions', async () => {
    const account = await createAccount(api);
    const other = await login(account.email).expect(200);
    const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
    const wrong = await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt() + 5) }); // outside the window
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_CODE');

    const ok = await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
    expect(ok.body.data.enabled).toBe(true);
    expect((await account.get('/me').expect(200)).body.data.twoFactorEnabled).toBe(true);
    expect((await account.get('/me/two-factor').expect(200)).body.data.enabled).toBe(true);
    await api.http.get('/api/v1/me').set('Authorization', `Bearer ${other.body.data.accessToken}`).expect(401);
    expect(await Session.countDocuments({ user: account.user._id, revokedAt: null })).toBe(1);
    const notice = await lastEmail(account.email);
    expect(notice.subject).toMatch(/Two-factor authentication is on/);
    // A password reset alone does not remove someone else's authenticator: the email says so.
    expect(notice.text).toMatch(/stays on after a password reset/);
    expect(notice.text).toMatch(/ask the administrator/);
    expect(notice.text).not.toContain(secret);
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.2fa_enabled' })).toBeTruthy();
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.2fa_setup_failed' })).toBeTruthy();
    const stored = await TwoFactor.findOne({ user: account.user._id }).lean();
    expect(stored.pendingExpiresAt).toBeUndefined(); // no longer deleted by the TTL index
  });

  it('starts again with a new secret, and the old one stops working', async () => {
    const account = await createAccount(api);
    const first = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data.secret;
    const second = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data.secret;
    expect(second).not.toBe(first);
    expect(await TwoFactor.countDocuments({ user: account.user._id })).toBe(1);
    if (codeAt(first, stepAt()) !== codeAt(second, stepAt())) {
      expect((await account.post('/me/two-factor/confirm', { code: codeAt(first, stepAt()) })).body.error.code).toBe('INVALID_CODE');
    }
    await account.post('/me/two-factor/confirm', { code: codeAt(second, stepAt()) }).expect(200);
  });

  it('expires, cannot be confirmed without a start, and cannot start again once on', async () => {
    const account = await createAccount(api);
    expect((await account.post('/me/two-factor/confirm', { code: '123456' })).body.error.code).toBe('TWO_FACTOR_SETUP_EXPIRED');
    const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
    await TwoFactor.updateOne({ user: account.user._id }, { pendingExpiresAt: new Date(Date.now() - 1000) });
    expect((await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) })).body.error.code).toBe('TWO_FACTOR_SETUP_EXPIRED');
    const fresh = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data.secret;
    await account.post('/me/two-factor/confirm', { code: codeAt(fresh, stepAt()) }).expect(200);
    expect((await account.post('/me/two-factor/setup', { password: PASSWORD })).body.error.code).toBe('TWO_FACTOR_ALREADY_ENABLED');
    const indexes = await TwoFactor.collection.indexes();
    expect(indexes.find((i) => i.key.pendingExpiresAt === 1)).toMatchObject({ expireAfterSeconds: 0 });
    expect(indexes.find((i) => i.key.user === 1)).toMatchObject({ unique: true });
  });

  it('is only for people: an API key cannot reach it', async () => {
    const account = await createAccount(api);
    const project = await createProject(account);
    const path = '/api/v1/me/two-factor';
    const ts = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString('hex');
    const res = await api.http.get(path).set({
      'x-undo-key': project.credential.publicKey, 'x-undo-timestamp': String(ts), 'x-undo-nonce': nonce,
      'x-undo-signature': shared.signRequest({ secret: project.credential.secretKey, method: 'GET', path, timestamp: ts, nonce, body: '' }),
    });
    expect(res.status).toBe(403);
  });
});

describe('signing in with a code', () => {
  it('asks for a code after the right password only, and starts the session after it', async () => {
    const account = await enrolled();
    clockAt(stepStart(stepAt() + 2)); // a step after the one used to turn it on
    const wrongPassword = await login(account.email, 'Wrong-password-1').expect(401);
    expect(wrongPassword.body.error.code).toBe('INVALID_LOGIN');
    expect(JSON.stringify(wrongPassword.body)).not.toMatch(/two|challenge/i);

    const sessionsBefore = await Session.countDocuments({ user: account.user._id });
    const first = await login(account.email).expect(200);
    expect(first.body.data).toMatchObject({ twoFactorRequired: true, expiresInSeconds: 300 });
    expect(first.body.data.accessToken).toBeUndefined();
    expect(first.headers['set-cookie']).toBeUndefined();
    expect(await Session.countDocuments({ user: account.user._id })).toBe(sessionsBefore);
    const stored = await AuthToken.findOne({ user: account.user._id, purpose: 'login-2fa' }).lean();
    expect(stored.tokenHash).not.toBe(first.body.data.challenge);

    const done = await withCode(first.body.data.challenge, codeAt(account.secret, stepAt())).expect(200);
    expect(done.body.data.accessToken).toBeTruthy();
    expect(done.body.data.user.twoFactorEnabled).toBe(true);
    expect(done.headers['set-cookie'][0]).toMatch(/^undo_refresh=/);
    await api.http.get('/api/v1/me').set('Authorization', `Bearer ${done.body.data.accessToken}`).expect(200);
    const session = await Session.findOne({ user: account.user._id }).sort({ createdAt: -1 }).lean();
    expect(session.signedInWith).toBe('password+totp');
    expect(await AuthToken.countDocuments({ user: account.user._id, purpose: 'login-2fa' })).toBe(0);
    const entry = await AuditLog.findOne({ 'actor.user': account.user._id, action: 'user.login' }).sort({ createdAt: -1 }).lean();
    expect(entry.details).toEqual({ signedInWith: 'password+totp' });
  });

  it('accepts each code once, and never an older one', async () => {
    const account = await enrolled();
    const step = stepAt() + 4;
    clockAt(stepStart(step));
    const code = codeAt(account.secret, step);
    await withCode((await login(account.email)).body.data.challenge, code).expect(200);
    const replay = await withCode((await login(account.email)).body.data.challenge, code);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_CODE');
    const older = await withCode((await login(account.email)).body.data.challenge, codeAt(account.secret, step - 1));
    expect(older.body.error.code).toBe('INVALID_CODE');
    clockAt(stepStart(step + 1));
    await withCode((await login(account.email)).body.data.challenge, codeAt(account.secret, step + 1)).expect(200);
    expect(await AuditLog.countDocuments({ 'actor.user': account.user._id, action: 'user.login_2fa_failed' })).toBe(2);
  });

  it('lets only one of two simultaneous requests with the same code through', async () => {
    const account = await enrolled();
    const step = stepAt() + 6;
    clockAt(stepStart(step));
    const [a, b] = [(await login(account.email)).body.data.challenge, (await login(account.email)).body.data.challenge];
    const results = await Promise.all([withCode(a, codeAt(account.secret, step)), withCode(b, codeAt(account.secret, step))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    const same = (await login(account.email)).body.data.challenge;
    clockAt(stepStart(step + 1));
    const both = await Promise.all([withCode(same, codeAt(account.secret, step + 1)), withCode(same, codeAt(account.secret, step + 1))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('never moves the used step back, even when another request used a newer code in between', async () => {
    // Deterministic form of a race: this request read the record before another one accepted a newer code.
    const account = await enrolled();
    const step = stepAt() + 1;
    const stale = await TwoFactor.findOne({ user: account.user._id }).select('+secretEncrypted').lean();
    await TwoFactor.updateOne({ _id: stale._id }, { lastUsedStep: step + 1 }); // the other request
    vi.spyOn(TwoFactor, 'findOne').mockReturnValueOnce({ select: () => ({ session: () => ({ lean: async () => stale }) }) });
    clockAt(stepStart(step));
    expect(await useCode(account.user._id, codeAt(account.secret, step))).toBe(false);
    expect((await TwoFactor.findById(stale._id).lean()).lastUsedStep).toBe(step + 1);
  });

  it('counts at most five tries of one challenge, also when they arrive at once', async () => {
    const account = await enrolled(); // 2 of the person's 10 tries
    const challenge = (await login(account.email)).body.data.challenge;
    const wrong = codeAt(account.secret, stepAt() + 5);
    const answers = await Promise.all(Array.from({ length: 8 }, () => withCode(challenge, wrong)));
    expect(answers.every((r) => r.status === 401)).toBe(true);
    // Only tries that the challenge admitted reached the code check.
    expect(await AuditLog.countDocuments({ 'actor.user': account.user._id, action: 'user.login_2fa_failed' })).toBe(5);
    expect(answers.filter((r) => r.body.error.code === 'INVALID_CODE')).toHaveLength(4);
  });

  it('uses a challenge once, for five tries, for five minutes', async () => {
    const account = await enrolled();
    clockAt(stepStart(stepAt() + 2));
    const used = (await login(account.email)).body.data.challenge;
    await withCode(used, codeAt(account.secret, stepAt())).expect(200);
    expect((await withCode(used, codeAt(account.secret, stepAt() + 1))).body.error.code).toBe('CHALLENGE_ENDED');

    const tried = (await login(account.email)).body.data.challenge;
    const wrong = codeAt(account.secret, stepAt() + 5); // a real code, but outside the accepted window
    const answers = [];
    for (let i = 0; i < 5; i += 1) answers.push((await withCode(tried, wrong)).body.error);
    expect(answers.slice(0, 4).map((e) => e.details.attemptsLeft)).toEqual([4, 3, 2, 1]);
    expect(answers[4].code).toBe('CHALLENGE_ENDED');
    clockAt(stepStart(stepAt() + 1));
    expect((await withCode(tried, codeAt(account.secret, stepAt()))).body.error.code).toBe('CHALLENGE_ENDED');

    const late = (await login(account.email)).body.data.challenge;
    await AuthToken.updateOne({ user: account.user._id, purpose: 'login-2fa' }, { expiresAt: new Date(Date.now() - 1000) });
    expect((await withCode(late, codeAt(account.secret, stepAt()))).body.error.code).toBe('CHALLENGE_ENDED');
    expect((await withCode(crypto.randomBytes(32).toString('base64url'), '123456')).body.error.code).toBe('CHALLENGE_ENDED');
  });

  it('limits codes per person across challenges', async () => {
    // Real time here: moving the clock could cross into the next 15-minute window.
    const account = await enrolled(); // setup and confirmation counted 2 of the 10
    const wrong = codeAt(account.secret, stepAt() + 5);
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const challenge = (await login(account.email)).body.data.challenge;
      for (let j = 0; j < 3; j += 1) statuses.push((await withCode(challenge, wrong)).status);
    }
    expect(statuses.slice(0, 8)).toEqual(Array(8).fill(401));
    expect(statuses.slice(8)).toEqual(Array(4).fill(429));
    const challenge = (await login(account.email)).body.data.challenge;
    const blocked = await withCode(challenge, codeAt(account.secret, stepAt()));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('refuses a suspended account, and keeps two-factor on after a password reset', async () => {
    const account = await enrolled();
    clockAt(stepStart(stepAt() + 2));
    const challenge = (await login(account.email)).body.data.challenge;
    await User.updateOne({ _id: account.user._id }, { status: 'suspended' });
    expect((await withCode(challenge, codeAt(account.secret, stepAt()))).body.error.code).toBe('ACCOUNT_SUSPENDED');
    await User.updateOne({ _id: account.user._id }, { status: 'active' });

    const waiting = (await login(account.email)).body.data.challenge;
    await api.http.post('/api/v1/auth/forgot-password').send({ email: account.email }).expect(200);
    const token = tokenFrom(await lastEmail(account.email));
    await api.http.post('/api/v1/auth/reset-password').send({ token, password: 'Another-horse-43' }).expect(200);
    // The sign-in started with the old password cannot be finished.
    expect((await withCode(waiting, codeAt(account.secret, stepAt() + 1))).body.error.code).toBe('CHALLENGE_ENDED');
    const after = await login(account.email, 'Another-horse-43').expect(200);
    expect(after.body.data.twoFactorRequired).toBe(true);
  });

  it('keeps accounts without two-factor exactly as before', async () => {
    const account = await createAccount(api);
    const res = await login(account.email).expect(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.twoFactorRequired).toBeUndefined();
    expect(res.body.data.user.twoFactorEnabled).toBe(false);
    expect((await Session.findOne({ user: account.user._id }).sort({ createdAt: -1 }).lean()).signedInWith).toBe('password');
  });

  it('removes the secret when the account is deleted', async () => {
    const account = await enrolled();
    clockAt(stepStart(stepAt() + 2));
    const challenge = (await login(account.email)).body.data.challenge;
    const session = (await withCode(challenge, codeAt(account.secret, stepAt())).expect(200)).body.data.accessToken;
    // Since C2, deleting an account with two-factor on also needs a code (a newer one than the sign-in's).
    await api.http.post('/api/v1/me/delete').set('Authorization', `Bearer ${session}`).send({ password: PASSWORD, confirm: account.email, code: codeAt(account.secret, stepAt() + 1) }).expect(200);
    expect(await TwoFactor.countDocuments({ user: account.user._id })).toBe(0);
    expect((await User.findById(account.user._id).lean()).twoFactorEnabledAt).toBeUndefined();
  });
});

describe('when attempts cannot be counted', () => {
  it('refuses the code step and the setup confirmation with 503, and never lets them through', async () => {
    const account = await enrolled();
    clockAt(stepStart(stepAt() + 2));
    const challenge = (await login(account.email)).body.data.challenge;
    const other = await createAccount(api);
    const { secret } = (await other.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockRejectedValue(new Error('connection lost'));
    const code = await withCode(challenge, codeAt(account.secret, stepAt()));
    expect(code.status).toBe(503);
    expect(code.body.error.code).toBe('RATE_LIMIT_UNAVAILABLE');
    const confirm = await other.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) });
    expect(confirm.status).toBe(503);
    vi.restoreAllMocks();
    expect(await TwoFactor.exists({ user: other.user._id, enabledAt: { $ne: null } })).toBeNull();
    const sessions = await Session.countDocuments({ user: account.user._id, signedInWith: 'password+totp' });
    expect(sessions).toBe(0);
  });
});

describe('the attempt counter', () => {
  for (const store of ['mongo', 'memory']) {
    it(`counts per person and refuses over the limit (${store})`, async () => {
      const count = createAttemptCounter({ name: `t${crypto.randomBytes(3).toString('hex')}`, windowMs: 60_000, limit: 2, store });
      await count('a');
      await count('a');
      await expect(count('a')).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED' });
      await count('b');
    });
  }

  it('refuses with 503 when it cannot count, and says so once', async () => {
    const log = { warn: vi.fn(), info: vi.fn() };
    const count = createAttemptCounter({ name: `t${crypto.randomBytes(3).toString('hex')}`, windowMs: 60_000, limit: 5, store: 'mongo', log });
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockRejectedValue(new Error('connection lost'));
    await expect(count('a')).rejects.toMatchObject({ status: 503, code: 'RATE_LIMIT_UNAVAILABLE' });
    await expect(count('a')).rejects.toMatchObject({ status: 503 });
    vi.restoreAllMocks();
    await count('a');
    expect(log.warn.mock.calls.length + log.info.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe('cleanup of unfinished setups', () => {
  it('covers only records that are not turned on', async () => {
    const index = (await TwoFactor.collection.indexes()).find((i) => i.key.pendingExpiresAt === 1);
    expect(index).toMatchObject({ expireAfterSeconds: 0, partialFilterExpression: { enabledAt: null } });
  });

  it('deletes an expired setup, but never a record that is on, even with a deadline left on it', async () => {
    const pending = await createAccount(api);
    await pending.post('/me/two-factor/setup', { password: PASSWORD }).expect(200);
    const enabledAccount = await enrolled();
    const past = new Date(Date.now() - 60_000);
    await TwoFactor.updateOne({ user: pending.user._id }, { pendingExpiresAt: past });
    await TwoFactor.updateOne({ user: enabledAccount.user._id }, { pendingExpiresAt: past }); // the mistake M1 guards against
    // MongoDB removes expired records about once a minute. For a few seconds it is asked to look every
    // second; this only makes it remove expired records sooner, which it may do at any time anyway.
    const admin = mongoose.connection.db.admin();
    const interval = (await admin.command({ getParameter: 1, ttlMonitorSleepSecs: 1 })).ttlMonitorSleepSecs;
    await admin.command({ setParameter: 1, ttlMonitorSleepSecs: 1 });
    try {
      await waitFor(async () => !(await TwoFactor.exists({ user: pending.user._id })), { timeout: 20_000, message: 'the expired setup to be removed' });
      await new Promise((r) => { setTimeout(r, 2500); }); // at least two more passes
    } finally {
      await admin.command({ setParameter: 1, ttlMonitorSleepSecs: interval });
    }
    expect(await TwoFactor.exists({ user: enabledAccount.user._id, enabledAt: { $ne: null } })).toBeTruthy();
    clockAt(stepStart(stepAt() + 2));
    expect((await login(enabledAccount.email).expect(200)).body.data.twoFactorRequired).toBe(true);
  }, 40_000);
});

describe('when the account and its two-factor record disagree', () => {
  it('refuses to sign in with the password alone when the record is missing', async () => {
    const account = await enrolled();
    await TwoFactor.deleteOne({ user: account.user._id });
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const sessionsBefore = await Session.countDocuments({ user: account.user._id });
    const res = await login(account.email).expect(503);
    expect(res.body.error.code).toBe('TWO_FACTOR_UNAVAILABLE');
    expect(res.body.data).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await Session.countDocuments({ user: account.user._id })).toBe(sessionsBefore);
    expect(await AuthToken.countDocuments({ user: account.user._id, purpose: 'login-2fa' })).toBe(0);
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.login_2fa_inconsistent' })).toBeTruthy();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain(account.user.publicId);
    expect(logged).not.toContain(account.email);
    // A wrong password still gets the ordinary answer, so the state is not revealed before the password.
    expect((await login(account.email, 'Wrong-password-1').expect(401)).body.error.code).toBe('INVALID_LOGIN');
  });

  it('still asks for a code when the record is on but the account flag is missing', async () => {
    const account = await enrolled();
    await User.updateOne({ _id: account.user._id }, { $unset: { twoFactorEnabledAt: '' } });
    expect((await login(account.email).expect(200)).body.data.twoFactorRequired).toBe(true);
  });
});

describe('a secret that cannot be read', () => {
  it('answers 503 and never signs in without the code', async () => {
    const account = await enrolled();
    const record = await TwoFactor.findOne({ user: account.user._id }).select('+secretEncrypted').lean();
    const unknown = createKeyRing({ current: crypto.randomBytes(32).toString('hex') });
    await TwoFactor.updateOne({ _id: record._id }, { secretEncrypted: unknown.encrypt(account.secret, record.publicId) });
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => {});
    clockAt(stepStart(stepAt() + 2));
    const challenge = (await login(account.email).expect(200)).body.data.challenge;
    const res = await withCode(challenge, codeAt(account.secret, stepAt()));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SECRET_UNAVAILABLE');
    expect(await Session.countDocuments({ user: account.user._id, signedInWith: 'password+totp' })).toBe(0);
    expect(JSON.stringify(errors.mock.calls)).toContain(record.publicId);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(account.secret);
    // Readable again, so that later tests (key rotation) see only readable secrets.
    await TwoFactor.updateOne({ _id: record._id }, { secretEncrypted: record.secretEncrypted });
  });
});

describe('key rotation', () => {
  it('re-encrypts two-factor secrets, and codes keep working', async () => {
    const account = await enrolled();
    const K2 = crypto.randomBytes(32).toString('hex');
    const ring = createKeyRing({ current: K2, previous: ['11'.repeat(32)] });
    const result = await rotateSecrets({ ring, apply: true });
    expect(result).toMatchObject({ complete: true, failed: 0 });
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+secretEncrypted').lean();
    expect(stored.secretEncrypted.startsWith(`v2.${ring.currentKeyId}.`)).toBe(true);
    expect(ring.decrypt(stored.secretEncrypted, stored.publicId)).toBe(account.secret);
    // Back to the test API's key, so the running API (which knows only that key) reads it again.
    const back = await rotateSecrets({ ring: createKeyRing({ current: '11'.repeat(32), previous: [K2] }), apply: true });
    expect(back).toMatchObject({ complete: true, failed: 0 });
    clockAt(stepStart(stepAt() + 2));
    const challenge = (await login(account.email)).body.data.challenge;
    await withCode(challenge, codeAt(account.secret, stepAt())).expect(200);
  });
});

describe('what is never shown', () => {
  it('keeps the secret and the challenge out of the account, the status, audit entries, emails and every log line', async () => {
    // The exact lines the logger writes, after its serializers and redaction, at its most verbose level.
    const lines = [];
    const stream = logger[pino.symbols.streamSym];
    vi.spyOn(stream, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
    const level = logger.level;
    logger.level = 'trace';
    let account;
    let challenge;
    try {
      account = await enrolled();
      clockAt(stepStart(stepAt() + 2));
      challenge = (await login(account.email)).body.data.challenge;
      await withCode(challenge, codeAt(account.secret, stepAt())).expect(200);
    } finally {
      logger.level = level;
    }
    expect(lines.length).toBeGreaterThan(5); // request lines were really written
    expect(lines.join('')).toContain('/me/two-factor/setup');
    const visible = JSON.stringify([
      (await account.get('/me')).body, (await account.get('/me/two-factor')).body, lines,
      await AuditLog.find({ 'actor.user': account.user._id }).lean(), await EmailMessage.find({ to: account.email }).lean(),
    ]);
    expect(visible).not.toContain(account.secret);
    expect(visible).not.toContain(challenge);
  });
});
