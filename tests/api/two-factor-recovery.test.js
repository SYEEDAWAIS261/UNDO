// Two-factor authentication, step C2 (backend core): recovery codes, sign-in with a recovery code,
// new codes, turning two-factor off, and the second factor for password changes and account deletion.
import crypto from 'node:crypto';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, AuthToken, EmailMessage, ProjectMember, Session, TwoFactor, User } from '../../apps/api/src/models/index.js';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import {
  ALPHABET, RECOVERY_CODE_LENGTH, formatRecoveryCode, generateRecoveryCode, generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode,
} from '../../apps/api/src/utils/recovery-codes.js';
import { regenerateRecoveryCodes, removeTwoFactor, useRecoveryCode, verifySecondFactor } from '../../apps/api/src/services/two-factor.service.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { PASSWORD, createAccount, lastEmail, startApi } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const clockAt = (ms) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms); };
const stepStart = (step) => step * 30_000 + 1000;
const login = (email, password = PASSWORD) => api.http.post('/api/v1/auth/login').send({ email, password });
const finish = (challenge, factor) => api.http.post('/api/v1/auth/login/two-factor').send({ challenge, ...factor });
const asUser = (token) => ({
  get: (path) => api.http.get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`),
  post: (path, body) => api.http.post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`).send(body),
});

/** An account with two-factor on, its authenticator secret and its recovery codes. */
async function enrolled() {
  const account = await createAccount(api);
  const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
  const confirmed = await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
  return { ...account, secret, recoveryCodes: confirmed.body.data.recoveryCodes, step: stepAt() };
}

/** Signs in with password and one second factor; returns the response. */
async function signIn(account, factor) {
  const challenge = (await login(account.email).expect(200)).body.data.challenge;
  return finish(challenge, factor);
}

/** The same, and expects success. */
async function signInOk(account, factor) {
  const res = await signIn(account, factor);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

const recoveryLeft = async (userId) => (await TwoFactor.findOne({ user: userId }).select('+recoveryCodeHashes').lean())?.recoveryCodeHashes?.length;

describe('recovery codes themselves', () => {
  it('use 32 symbols without look-alikes, 16 per code: 80 bits', () => {
    expect(ALPHABET).toHaveLength(32);
    expect(new Set(ALPHABET).size).toBe(32);
    expect(ALPHABET).not.toMatch(/[ILOU]/);
    expect(RECOVERY_CODE_LENGTH * Math.log2(ALPHABET.length)).toBe(80);
    const code = generateRecoveryCode();
    expect(code).toHaveLength(16);
    expect([...code].every((c) => ALPHABET.includes(c))).toBe(true);
    expect(formatRecoveryCode(code)).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  });

  it('draw every character from the cryptographic random source', () => {
    const spy = vi.spyOn(crypto, 'randomInt');
    generateRecoveryCode();
    expect(spy).toHaveBeenCalledTimes(16);
    expect(spy.mock.calls.every(([max]) => max === 32)).toBe(true);
  });

  it('are distinct and evenly spread over many draws', () => {
    const codes = Array.from({ length: 10_000 }, generateRecoveryCode);
    expect(new Set(codes).size).toBe(10_000);
    const counts = new Map();
    for (const char of codes.join('')) counts.set(char, (counts.get(char) || 0) + 1);
    expect(counts.size).toBe(32);
    const expected = (10_000 * 16) / 32; // 5000 each
    for (const n of counts.values()) expect(Math.abs(n - expected)).toBeLessThan(expected * 0.1);
    expect(new Set(generateRecoveryCodes()).size).toBe(10);
  });

  it('read typed codes in one way only, and refuse anything that is not a code', () => {
    const code = generateRecoveryCode();
    expect(normalizeRecoveryCode(formatRecoveryCode(code))).toBe(code);
    expect(normalizeRecoveryCode(formatRecoveryCode(code).toLowerCase())).toBe(code);
    expect(normalizeRecoveryCode(` ${code.slice(0, 8)} ${code.slice(8)} `)).toBe(code);
    // Every symbol reads as itself, so two different codes can never read the same.
    for (const char of ALPHABET) expect(normalizeRecoveryCode(char.repeat(16))).toBe(char.repeat(16));
    // The three look-alikes read as the digit they resemble; nothing else is guessed.
    expect(normalizeRecoveryCode('OOOO-IIII-LLLL-oil0')).toBe('0000111111110110');
    for (const bad of ['UUUU-UUUU-UUUU-UUUU', 'ABCD-EFGH-JKMN-PQR', 'ABCD-EFGH-JKMN-PQRST', 'ABCD_EFGH_JKMN_PQRS', 'ABCD.EFGH.JKMN.PQRS',
      'ABCD-EFGH-JKMN-PQRı', 'ABCD-EFGH-JKMN-PQﬀ', `${'A'.repeat(16)}${' '.repeat(30)}`, '', null, undefined, 12345678]) {
      expect(normalizeRecoveryCode(bad), String(bad)).toBeNull();
    }
  });

  it('are hashed bound to the user', () => {
    const code = generateRecoveryCode();
    const a = hashRecoveryCode('user_aaaaaaaaaaaaaaaaaaaa', code);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRecoveryCode('user_bbbbbbbbbbbbbbbbbbbb', code)).not.toBe(a);
    expect(hashRecoveryCode('user_aaaaaaaaaaaaaaaaaaaa', code)).toBe(a);
  });
});

describe('getting recovery codes', () => {
  it('gives 10 codes once when two-factor is turned on, and stores only user-bound hashes', async () => {
    const account = await enrolled();
    expect(account.recoveryCodes).toHaveLength(10);
    expect(new Set(account.recoveryCodes).size).toBe(10);
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toEqual(account.recoveryCodes.map((c) => hashRecoveryCode(account.user.publicId, normalizeRecoveryCode(c))));
    const raw = JSON.stringify(stored);
    for (const c of account.recoveryCodes) {
      expect(raw).not.toContain(c);
      expect(raw).not.toContain(normalizeRecoveryCode(c));
    }
    const status = (await account.get('/me/two-factor').expect(200)).body.data;
    expect(status).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect(status.recoveryCodesGeneratedAt).toBeTruthy();
    expect((await TwoFactor.findOne({ user: account.user._id }).lean()).recoveryCodeHashes).toBeUndefined(); // not read by default
  });
});

describe('signing in with a recovery code', () => {
  it('works once per code, however it is typed, and says how many are left', async () => {
    const account = await enrolled();
    const typed = normalizeRecoveryCode(account.recoveryCodes[0]).toLowerCase(); // no dashes, lower case
    const res = await signInOk(account, { recoveryCode: typed });
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.recoveryCodesLeft).toBe(9);
    const session = await Session.findOne({ user: account.user._id }).sort({ createdAt: -1 }).lean();
    expect(session.signedInWith).toBe('password+recovery-code');
    const notice = await lastEmail(account.email);
    expect(notice.subject).toBe('A recovery code was used for your UNDO account');
    expect(notice.text).toContain('9 recovery codes are left');
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.2fa_recovery_code_used', 'details.purpose': 'sign-in', 'details.recoveryCodesLeft': 9 })).toBeTruthy();

    const again = await signIn(account, { recoveryCode: account.recoveryCodes[0] });
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('INVALID_CODE');
    expect(await recoveryLeft(account.user._id)).toBe(9);
  });

  it('answers a wrong recovery code exactly as a wrong authenticator code', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const wrongRecovery = (await signIn(account, { recoveryCode: formatRecoveryCode(generateRecoveryCode()) })).body.error;
    const wrongTotp = (await signIn(account, { code: codeAt(account.secret, stepAt() + 5) })).body.error;
    expect(wrongRecovery.code).toBe(wrongTotp.code);
    expect(wrongRecovery.message).toBe(wrongTotp.message);
    expect(wrongRecovery.details).toEqual(wrongTotp.details);
  });

  it('lets exactly one of two simultaneous sign-ins with the same code through', async () => {
    const account = await enrolled();
    const [a, b] = [(await login(account.email)).body.data.challenge, (await login(account.email)).body.data.challenge];
    const results = await Promise.all([finish(a, { recoveryCode: account.recoveryCodes[3] }), finish(b, { recoveryCode: account.recoveryCodes[3] })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await recoveryLeft(account.user._id)).toBe(9);
  });

  it('is used up by exactly one of two simultaneous uses inside the service', async () => {
    const account = await enrolled();
    const results = await Promise.all(Array.from({ length: 4 }, () => useRecoveryCode(account.user, account.recoveryCodes[4])));
    expect(results.filter((left) => left !== null)).toEqual([9]);
    expect(await recoveryLeft(account.user._id)).toBe(9);
  });

  it('does not accept another person\'s code, nor a code and a recovery code together', async () => {
    const owner = await enrolled();
    const other = await enrolled();
    expect((await signIn(owner, { recoveryCode: other.recoveryCodes[0] })).body.error.code).toBe('INVALID_CODE');
    expect(await recoveryLeft(other.user._id)).toBe(10);
    const challenge = (await login(owner.email)).body.data.challenge;
    expect((await finish(challenge, { code: '123456', recoveryCode: owner.recoveryCodes[0] })).status).toBe(400);
    expect((await finish(challenge, {})).status).toBe(400);
    expect(await recoveryLeft(owner.user._id)).toBe(10);
  });

  it('counts recovery-code tries against the challenge', async () => {
    const account = await enrolled();
    const challenge = (await login(account.email)).body.data.challenge;
    const answers = [];
    for (let i = 0; i < 5; i += 1) answers.push((await finish(challenge, { recoveryCode: formatRecoveryCode(generateRecoveryCode()) })).body.error.code);
    expect(answers).toEqual(['INVALID_CODE', 'INVALID_CODE', 'INVALID_CODE', 'INVALID_CODE', 'CHALLENGE_ENDED']);
    expect((await finish(challenge, { recoveryCode: account.recoveryCodes[0] })).body.error.code).toBe('CHALLENGE_ENDED');
    expect(await recoveryLeft(account.user._id)).toBe(10);
  });
});

describe('new recovery codes', () => {
  it('need the password and an authenticator code, never a recovery code, and replace every old code at once', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const code = codeAt(account.secret, stepAt());
    expect((await account.post('/me/two-factor/recovery-codes', { password: 'Wrong-password-1', code })).body.error.code).toBe('WRONG_PASSWORD');
    // Refused by the route's input rules (and, below, by the service itself).
    expect((await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, recoveryCode: account.recoveryCodes[0] })).body.error.code).toBe('VALIDATION_ERROR');
    await expect(verifySecondFactor(account.user, { recoveryCode: account.recoveryCodes[0] }, { allowRecoveryCode: false })).rejects.toMatchObject({ code: 'AUTHENTICATOR_CODE_REQUIRED' });
    expect(await recoveryLeft(account.user._id)).toBe(10);

    const res = await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code }).expect(200);
    const fresh = res.body.data.recoveryCodes;
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => account.recoveryCodes.includes(c))).toBe(false);
    expect((await lastEmail(account.email)).subject).toBe('New recovery codes for your UNDO account');
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.2fa_recovery_codes_regenerated' })).toBeTruthy();

    vi.useRealTimers();
    expect((await signIn(account, { recoveryCode: account.recoveryCodes[1] })).body.error.code).toBe('INVALID_CODE');
    await signInOk(account, { recoveryCode: fresh[1] });
  });

  it('leave exactly one set when two are made at once', async () => {
    const account = await enrolled();
    const step = account.step + 2;
    clockAt(stepStart(step));
    const results = await Promise.all([
      account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, step) }),
      account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, step + 1) }),
    ]);
    // Depending on the order, the other request is refused for its older code (400) or for the
    // codes having changed (409). Either way exactly one set exists, and it is the winner's.
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    expect([400, 409]).toContain(results.find((r) => r.status !== 200).status);
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toEqual(winners[0].body.data.recoveryCodes.map((c) => hashRecoveryCode(account.user.publicId, normalizeRecoveryCode(c))));
  });

  it('refuse to replace codes that changed after they were read (409)', async () => {
    // Deterministic form of the race: this request read the record before another one replaced the codes.
    const account = await enrolled();
    const step = account.step + 2;
    clockAt(stepStart(step));
    const stale = await TwoFactor.findOne({ user: account.user._id }).lean();
    const first = (await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, step) }).expect(200)).body.data.recoveryCodes;
    vi.spyOn(TwoFactor, 'findOne').mockReturnValueOnce({ lean: async () => stale });
    const late = await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, step + 1) });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('RECOVERY_CODES_CHANGED');
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toEqual(first.map((c) => hashRecoveryCode(account.user.publicId, normalizeRecoveryCode(c))));
  });
});

describe('turning two-factor off', () => {
  it('needs the password and a second factor, then removes it, signs out other devices and says so', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const other = (await signInOk(account, { code: codeAt(account.secret, stepAt()) })).body.data.accessToken;
    const waiting = (await login(account.email)).body.data.challenge;
    expect((await account.post('/me/two-factor/disable', { password: 'Wrong-password-1', code: '123456' })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await account.post('/me/two-factor/disable', { password: PASSWORD })).body.error.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect((await account.post('/me/two-factor/disable', { password: PASSWORD, code: codeAt(account.secret, stepAt() + 5) })).body.error.code).toBe('INVALID_CODE');
    expect(await TwoFactor.exists({ user: account.user._id })).toBeTruthy();

    const res = await account.post('/me/two-factor/disable', { password: PASSWORD, code: codeAt(account.secret, stepAt() + 1) }).expect(200);
    expect(res.body.data).toMatchObject({ enabled: false, sessionsEnded: 1 });
    expect(await TwoFactor.exists({ user: account.user._id })).toBeNull();
    expect((await User.findById(account.user._id).lean()).twoFactorEnabledAt).toBeUndefined();
    await account.get('/me').expect(200); // this session stays
    await asUser(other).get('/me').expect(401); // the other one ended
    expect(await AuthToken.countDocuments({ user: account.user._id, purpose: 'login-2fa' })).toBe(0);
    expect((await finish(waiting, { code: codeAt(account.secret, stepAt() + 1) })).body.error.code).toBe('CHALLENGE_ENDED');
    expect((await lastEmail(account.email)).subject).toBe('Two-factor authentication is off for your UNDO account');
    const entry = await AuditLog.findOne({ action: 'user.2fa_disabled', target: account.user.publicId }).lean();
    expect(entry.details).toMatchObject({ confirmedWith: 'totp', sessionsEnded: 1 });

    const after = await login(account.email).expect(200);
    expect(after.body.data.accessToken).toBeTruthy(); // the password alone, and no 503 (the flag went too)
    expect((await account.post('/me/two-factor/disable', { password: PASSWORD, code: '123456' })).body.error.code).toBe('TWO_FACTOR_NOT_ENABLED');
    await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200); // and can be set up again
  });

  it('accepts a recovery code instead of the authenticator code', async () => {
    const account = await enrolled();
    await account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: account.recoveryCodes[5] }).expect(200);
    expect(await TwoFactor.exists({ user: account.user._id })).toBeNull();
    expect((await AuditLog.findOne({ action: 'user.2fa_disabled', target: account.user.publicId }).lean()).details.confirmedWith).toBe('recovery-code');
  });

  it('changes nothing when the audit entry cannot be written: one transaction', async () => {
    const account = await enrolled();
    vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
    await expect(removeTwoFactor({ user: account.user, actor: { label: 'test' }, action: 'user.2fa_disabled' })).rejects.toThrow('audit store down');
    expect(await TwoFactor.exists({ user: account.user._id, enabledAt: { $ne: null } })).toBeTruthy();
    expect((await User.findById(account.user._id).lean()).twoFactorEnabledAt).toBeTruthy();
    expect(await Session.countDocuments({ user: account.user._id, revokedAt: null })).toBeGreaterThan(0);
  });

  it('repairs an account whose flag is on without a record only when asked to', async () => {
    const account = await enrolled();
    await TwoFactor.deleteOne({ user: account.user._id });
    await expect(removeTwoFactor({ user: account.user, actor: { label: 'test' }, action: 'user.2fa_disabled' })).rejects.toMatchObject({ code: 'TWO_FACTOR_NOT_ENABLED' });
    const result = await removeTwoFactor({ user: account.user, actor: { label: 'test' }, action: 'admin.2fa_reset', category: 'admin', repair: true });
    expect(result.repaired).toBe(true);
    expect((await User.findById(account.user._id).lean()).twoFactorEnabledAt).toBeUndefined();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    expect((await login(account.email).expect(200)).body.data.accessToken).toBeTruthy(); // no longer refused (M2)
  });
});

describe('password changes', () => {
  it('need a second factor when two-factor is on, and a refused attempt changes nothing', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const change = (extra) => account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', ...extra });
    expect((await change({})).body.error.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect((await change({ code: codeAt(account.secret, stepAt() + 5) })).body.error.code).toBe('INVALID_CODE');
    expect((await change({ code: '123456', recoveryCode: account.recoveryCodes[0] })).status).toBe(400);
    expect((await login(account.email, 'Changed-horse-77')).status).toBe(401); // unchanged so far
    await change({ code: codeAt(account.secret, stepAt()) }).expect(200);
    const notice = await lastEmail(account.email);
    expect(notice.subject).toBe('Your UNDO password was changed');
    expect(notice.text).not.toContain('Changed-horse-77');
    expect((await AuditLog.findOne({ 'actor.user': account.user._id, action: 'user.password_changed' }).lean()).details).toEqual({ confirmedWith: 'totp' });
    expect((await login(account.email, 'Changed-horse-77').expect(200)).body.data.twoFactorRequired).toBe(true);
  });

  it('accept a recovery code, which is then used up and reported', async () => {
    const account = await enrolled();
    await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', recoveryCode: account.recoveryCodes[2] }).expect(200);
    expect(await recoveryLeft(account.user._id)).toBe(9);
    const subjects = (await EmailMessage.find({ to: account.email }).lean()).map((m) => m.subject);
    expect(subjects).toEqual(expect.arrayContaining(['A recovery code was used for your UNDO account', 'Your UNDO password was changed']));
  });

  it('work as before without two-factor, now with a notification', async () => {
    const account = await createAccount(api);
    await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77' }).expect(200);
    expect((await lastEmail(account.email)).subject).toBe('Your UNDO password was changed');
    expect((await AuditLog.findOne({ 'actor.user': account.user._id, action: 'user.password_changed' }).lean()).details).toEqual({ confirmedWith: 'password' });
  });
});

describe('account deletion', () => {
  it('needs a second factor when two-factor is on, and keeps the account when refused', async () => {
    const account = await enrolled();
    const remove = (extra) => account.post('/me/delete', { password: PASSWORD, confirm: account.email, ...extra });
    expect((await remove({})).body.error.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect((await remove({ recoveryCode: formatRecoveryCode(generateRecoveryCode()) })).body.error.code).toBe('INVALID_CODE');
    expect((await User.findById(account.user._id).lean()).status).toBe('active');
    await remove({ recoveryCode: account.recoveryCodes[7] }).expect(200);
    expect((await User.findById(account.user._id).lean()).status).toBe('deleted');
    expect(await TwoFactor.exists({ user: account.user._id })).toBeNull();
  });

  it('does not use up a code when the deletion is refused for another reason', async () => {
    const account = await enrolled();
    await User.updateMany({ platformRole: 'admin' }, { platformRole: 'user' });
    await User.updateOne({ _id: account.user._id }, { platformRole: 'admin' }); // the only administrator
    const res = await account.post('/me/delete', { password: PASSWORD, confirm: account.email, recoveryCode: account.recoveryCodes[0] });
    expect(res.body.error.code).toBe('LAST_ADMIN');
    expect(await recoveryLeft(account.user._id)).toBe(10);
    await User.updateOne({ _id: account.user._id }, { platformRole: 'user' });
  });
});

describe('limits', () => {
  it('count every second-factor check towards the person\'s limit', async () => {
    const account = await enrolled(); // setup and confirmation: 2 of 10
    const statuses = [];
    for (let i = 0; i < 9; i += 1) {
      statuses.push((await account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: formatRecoveryCode(generateRecoveryCode()) })).status);
    }
    expect(statuses.slice(0, 8)).toEqual(Array(8).fill(400));
    expect(statuses[8]).toBe(429);
    expect(await TwoFactor.exists({ user: account.user._id })).toBeTruthy();
  });
});

describe('what is never shown', () => {
  it('keeps recovery codes out of audit entries, emails, the status and every log line', async () => {
    const lines = [];
    const stream = logger[pino.symbols.streamSym];
    vi.spyOn(stream, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
    const level = logger.level;
    logger.level = 'trace';
    let account;
    let fresh;
    try {
      account = await enrolled();
      await signInOk(account, { recoveryCode: account.recoveryCodes[0] });
      clockAt(stepStart(account.step + 2));
      fresh = (await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, stepAt()) }).expect(200)).body.data.recoveryCodes;
    } finally {
      logger.level = level;
    }
    expect(lines.length).toBeGreaterThan(5);
    const visible = JSON.stringify([
      lines, (await account.get('/me/two-factor')).body, (await account.get('/me')).body,
      await AuditLog.find({ $or: [{ 'actor.user': account.user._id }, { target: account.user.publicId }] }).lean(),
      await EmailMessage.find({ to: account.email }).lean(),
    ]);
    for (const code of [...account.recoveryCodes, ...fresh]) {
      expect(visible).not.toContain(code);
      expect(visible).not.toContain(normalizeRecoveryCode(code));
    }
    expect(visible).not.toContain(account.secret);
  });
});

/* ---------------------------------------------------------------------------------------------- *
 * Fixes from the review of the C2 backend core: codes are used up only together with what they
 * confirm (M1), the M2 rule for signed-in actions (L1), notifications after a saved change (L2),
 * and further coverage (L3).
 * ---------------------------------------------------------------------------------------------- */

const lastUsedStep = async (userId) => (await TwoFactor.findOne({ user: userId }).lean()).lastUsedStep;
const emailsWithSubject = (to, subject) => EmailMessage.countDocuments({ to, subject });
const otherSession = async (account) => {
  const res = await api.http.post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD });
  return res.body.data.challenge;
};

describe('M1: sign-in uses a code up only together with ending the challenge', () => {
  it('uses nothing up when another request ended the challenge first (recovery code)', async () => {
    const account = await enrolled();
    const challenge = await otherSession(account);
    vi.spyOn(AuthToken, 'findOneAndDelete').mockResolvedValueOnce(null); // the other request won
    const res = await finish(challenge, { recoveryCode: account.recoveryCodes[0] });
    expect(res.body.error.code).toBe('CHALLENGE_ENDED');
    expect(await recoveryLeft(account.user._id)).toBe(10);
    expect(await emailsWithSubject(account.email, 'A recovery code was used for your UNDO account')).toBe(0);
  });

  it('uses nothing up when another request ended the challenge first (authenticator code)', async () => {
    const account = await enrolled();
    const before = await lastUsedStep(account.user._id);
    clockAt(stepStart(account.step + 2));
    const challenge = await otherSession(account);
    vi.spyOn(AuthToken, 'findOneAndDelete').mockResolvedValueOnce(null);
    expect((await finish(challenge, { code: codeAt(account.secret, stepAt()) })).body.error.code).toBe('CHALLENGE_ENDED');
    expect(await lastUsedStep(account.user._id)).toBe(before);
  });

  it('with two kinds of code on one challenge at once, uses up only the winner\'s', async () => {
    const account = await enrolled();
    const challenge = await otherSession(account);
    const [totp, recovery] = await Promise.all([
      finish(challenge, { code: codeAt(account.secret, stepAt() + 1) }),
      finish(challenge, { recoveryCode: account.recoveryCodes[1] }),
    ]);
    expect([totp.status, recovery.status].filter((st) => st === 200)).toHaveLength(1);
    expect(await recoveryLeft(account.user._id)).toBe(recovery.status === 200 ? 9 : 10);
  });

  it('sends the notice only after the session has started', async () => {
    const account = await enrolled();
    const challenge = await otherSession(account);
    vi.spyOn(Session, 'create').mockRejectedValueOnce(new Error('session store down'));
    const res = await finish(challenge, { recoveryCode: account.recoveryCodes[2] });
    expect(res.status).toBe(500);
    expect(await emailsWithSubject(account.email, 'A recovery code was used for your UNDO account')).toBe(0);
  });
});

describe('M1: turning off uses the code up in the same transaction', () => {
  it('uses nothing up and changes nothing when the removal fails (recovery code)', async () => {
    const account = await enrolled();
    vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
    const res = await account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: account.recoveryCodes[2] });
    expect(res.status).toBe(500);
    expect(await recoveryLeft(account.user._id)).toBe(10);
    expect(await TwoFactor.exists({ user: account.user._id, enabledAt: { $ne: null } })).toBeTruthy();
    // The same code still works afterwards.
    await account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: account.recoveryCodes[2] }).expect(200);
  });

  it('uses nothing up when the removal fails (authenticator code)', async () => {
    const account = await enrolled();
    const before = await lastUsedStep(account.user._id);
    clockAt(stepStart(account.step + 2));
    vi.spyOn(AuditLog, 'create').mockRejectedValueOnce(new Error('audit store down'));
    expect((await account.post('/me/two-factor/disable', { password: PASSWORD, code: codeAt(account.secret, stepAt()) })).status).toBe(500);
    expect(await lastUsedStep(account.user._id)).toBe(before);
    await account.post('/me/two-factor/disable', { password: PASSWORD, code: codeAt(account.secret, stepAt()) }).expect(200);
  });

  it('turns off once when two requests use the same recovery code at once', async () => {
    const account = await enrolled();
    const results = await Promise.all([0, 1].map(() => account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: account.recoveryCodes[6] })));
    // The other request is refused for the used code (400) or, if it starts after the first one
    // finished, because two-factor is already off (409). Either way it happens once.
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect([400, 409]).toContain(results.find((r) => r.status !== 200).status);
    expect(await AuditLog.countDocuments({ action: 'user.2fa_disabled', target: account.user.publicId })).toBe(1);
  });
});

describe('M1: a password change is one transaction with its code', () => {
  it('changes nothing and uses nothing up when a step fails', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const other = (await signInOk(account, { code: codeAt(account.secret, stepAt()) })).body.data.accessToken;
    vi.spyOn(Session, 'updateMany').mockRejectedValueOnce(new Error('session store down'));
    const res = await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', recoveryCode: account.recoveryCodes[0] });
    expect(res.status).toBe(500);
    expect(await recoveryLeft(account.user._id)).toBe(10);
    await asUser(other).get('/me').expect(200);
    expect((await login(account.email)).body.data.twoFactorRequired).toBe(true); // the old password still works
    expect((await login(account.email, 'Changed-horse-77')).status).toBe(401);
    expect(await emailsWithSubject(account.email, 'Your UNDO password was changed')).toBe(0);
  });

  it('changes the password once when two requests use the same recovery code at once', async () => {
    const account = await enrolled();
    const results = await Promise.all(['Changed-horse-77', 'Changed-horse-88'].map((pw) => account.post('/me/password', { currentPassword: PASSWORD, newPassword: pw, recoveryCode: account.recoveryCodes[4] })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await recoveryLeft(account.user._id)).toBe(9);
  });
});

describe('M1: account deletion', () => {
  it('leaves a recovery code usable when the deletion fails before its final step', async () => {
    const account = await enrolled();
    vi.spyOn(ProjectMember, 'deleteMany').mockRejectedValueOnce(new Error('store down'));
    const res = await account.post('/me/delete', { password: PASSWORD, confirm: account.email, recoveryCode: account.recoveryCodes[0] });
    expect(res.status).toBe(500);
    expect((await User.findById(account.user._id).lean()).status).toBe('active');
    expect(await recoveryLeft(account.user._id)).toBe(10);
  });

  it('removes the account state and the whole two-factor record in one transaction', async () => {
    const account = await enrolled();
    vi.spyOn(TwoFactor, 'deleteMany').mockRejectedValueOnce(new Error('store down'));
    expect((await account.post('/me/delete', { password: PASSWORD, confirm: account.email, recoveryCode: account.recoveryCodes[0] })).status).toBe(500);
    const user = await User.findById(account.user._id).lean();
    expect(user.status).toBe('active'); // the final step was rolled back together
    expect(user.twoFactorEnabledAt).toBeTruthy();
    expect(await recoveryLeft(account.user._id)).toBe(10);
  });

  it('keeps authenticator replay protection: a code given for a deletion cannot be used again', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const code = codeAt(account.secret, stepAt());
    vi.spyOn(ProjectMember, 'deleteMany').mockRejectedValueOnce(new Error('store down'));
    expect((await account.post('/me/delete', { password: PASSWORD, confirm: account.email, code })).status).toBe(500);
    expect((await signIn(account, { code })).body.error.code).toBe('INVALID_CODE');
  });
});

describe('L1: an account marked as using two-factor without its record', () => {
  async function inconsistent() {
    const account = await enrolled();
    await TwoFactor.deleteOne({ user: account.user._id });
    return account;
  }

  it('cannot change its password from a signed-in session', async () => {
    const account = await inconsistent();
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', code: '123456' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('TWO_FACTOR_UNAVAILABLE');
    const user = await User.findById(account.user._id).select('+passwordHash').lean();
    expect(await (await import('bcrypt')).default.compare(PASSWORD, user.passwordHash)).toBe(true);
    expect(await emailsWithSubject(account.email, 'Your UNDO password was changed')).toBe(0);
    expect(await AuditLog.exists({ 'actor.user': account.user._id, action: 'user.password_changed' })).toBeNull();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain(account.user.publicId);
    expect(logged).not.toContain(account.email);
  });

  it('cannot delete itself from a signed-in session', async () => {
    const account = await inconsistent();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    const res = await account.post('/me/delete', { password: PASSWORD, confirm: account.email });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('TWO_FACTOR_UNAVAILABLE');
    const user = await User.findById(account.user._id).lean();
    expect(user.status).toBe('active');
    expect(user.email).toBe(account.email);
    await account.get('/me').expect(200); // and the session was not ended
  });
});

describe('L2: a saved change stays a success when its notification fails', () => {
  const failEmails = () => vi.spyOn(EmailMessage, 'create').mockRejectedValue(new Error('mail store down'));

  it('setup confirmation returns the codes and leaves two-factor on', async () => {
    const account = await createAccount(api);
    const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => {});
    failEmails();
    const res = await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) });
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect(res.body.data.recoveryCodes).toHaveLength(10);
    expect(await TwoFactor.exists({ user: account.user._id, enabledAt: { $ne: null } })).toBeTruthy();
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('two-factor on');
    for (const value of [...res.body.data.recoveryCodes, secret, PASSWORD]) expect(logged).not.toContain(value);
  });

  it('new recovery codes are returned and in force', async () => {
    const account = await enrolled();
    clockAt(stepStart(account.step + 2));
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => {});
    failEmails();
    const res = await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, stepAt()) });
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toEqual(res.body.data.recoveryCodes.map((c) => hashRecoveryCode(account.user.publicId, normalizeRecoveryCode(c))));
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('new recovery codes');
    for (const value of [...res.body.data.recoveryCodes, ...account.recoveryCodes, PASSWORD]) expect(logged).not.toContain(value);
  });

  it('turning off is reported as done', async () => {
    const account = await enrolled();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    failEmails();
    const res = await account.post('/me/two-factor/disable', { password: PASSWORD, recoveryCode: account.recoveryCodes[0] });
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect(await TwoFactor.exists({ user: account.user._id })).toBeNull();
  });

  it('a password change, and the recovery-code notice, too', async () => {
    const account = await enrolled();
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    failEmails();
    const res = await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', recoveryCode: account.recoveryCodes[0] });
    vi.restoreAllMocks();
    expect(res.status).toBe(200);
    expect((await login(account.email, 'Changed-horse-77')).body.data.twoFactorRequired).toBe(true);
  });
});

describe('L3: further coverage', () => {
  it('a wrong password with a valid recovery code uses nothing up anywhere', async () => {
    const account = await enrolled();
    const code = account.recoveryCodes[0];
    expect((await account.post('/me/two-factor/disable', { password: 'Wrong-password-1', recoveryCode: code })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await account.post('/me/password', { currentPassword: 'Wrong-password-1', newPassword: 'Changed-horse-77', recoveryCode: code })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await account.post('/me/delete', { password: 'Wrong-password-1', confirm: account.email, recoveryCode: code })).body.error.code).toBe('WRONG_PASSWORD');
    expect((await account.post('/me/delete', { password: PASSWORD, confirm: 'someone@example.com', recoveryCode: code })).body.error.code).toBe('CONFIRMATION_MISMATCH');
    expect(await recoveryLeft(account.user._id)).toBe(10);
    expect(await TwoFactor.exists({ user: account.user._id, enabledAt: { $ne: null } })).toBeTruthy();
  });

  it('replaces the codes of a record from before recovery codes existed', async () => {
    const account = await enrolled();
    await TwoFactor.updateOne({ user: account.user._id }, { $unset: { recoveryCodeHashes: '', recoveryCodesGeneratedAt: '' } });
    expect((await account.get('/me/two-factor')).body.data).toMatchObject({ recoveryCodesLeft: 0, recoveryCodesGeneratedAt: null });
    clockAt(stepStart(account.step + 2));
    const res = await account.post('/me/two-factor/recovery-codes', { password: PASSWORD, code: codeAt(account.secret, stepAt()) }).expect(200);
    expect(res.body.data.recoveryCodes).toHaveLength(10);
    expect((await account.get('/me/two-factor')).body.data.recoveryCodesLeft).toBe(10);
  });

  it('the regeneration service itself refuses a recovery code', async () => {
    const account = await enrolled();
    const user = await User.findById(account.user._id);
    const session = await Session.findOne({ user: user._id, revokedAt: null });
    await expect(regenerateRecoveryCodes({ user, session }, { recoveryCode: account.recoveryCodes[0] })).rejects.toMatchObject({ status: 400 });
    expect(await recoveryLeft(account.user._id)).toBe(10);
    const stored = await TwoFactor.findOne({ user: account.user._id }).select('+recoveryCodeHashes').lean();
    expect(stored.recoveryCodeHashes).toEqual(account.recoveryCodes.map((c) => hashRecoveryCode(account.user.publicId, normalizeRecoveryCode(c))));
  });

  it('keeps recovery codes and passwords out of the log lines of turning off and changing the password', async () => {
    const lines = [];
    const stream = logger[pino.symbols.streamSym];
    vi.spyOn(stream, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
    const level = logger.level;
    logger.level = 'trace';
    let account;
    try {
      account = await enrolled();
      await account.post('/me/password', { currentPassword: PASSWORD, newPassword: 'Changed-horse-77', recoveryCode: account.recoveryCodes[0] }).expect(200);
      await account.post('/me/two-factor/disable', { password: 'Changed-horse-77', recoveryCode: account.recoveryCodes[1] }).expect(200);
    } finally {
      logger.level = level;
    }
    expect(lines.join('')).toContain('/me/two-factor/disable');
    const visible = JSON.stringify([lines, await AuditLog.find({ $or: [{ 'actor.user': account.user._id }, { target: account.user.publicId }] }).lean()]);
    for (const value of [...account.recoveryCodes, ...account.recoveryCodes.map(normalizeRecoveryCode), PASSWORD, 'Changed-horse-77', account.secret]) {
      expect(visible).not.toContain(value);
    }
  });
});
