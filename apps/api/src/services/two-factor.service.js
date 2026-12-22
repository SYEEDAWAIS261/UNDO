import { AuditLog, AuthToken, Session, TwoFactor, User } from '../models/index.js';
import { env } from '../config/env.js';
import { inTransaction } from '../config/database.js';
import { logger } from '../config/logger.js';
import { SecretError, decryptSecret, encryptSecret, hashToken, newToken, publicId } from '../utils/crypto.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../utils/errors.js';
import { generateSecret, matchStep, otpauthUrl } from '../utils/totp.js';
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode } from '../utils/recovery-codes.js';
import { twoFactorAttempts } from '../middleware/limits.js';
import { audit } from './audit.service.js';
import { sendEmail } from './email.service.js';
import { revokeSessions } from './session.service.js';

/*
 * Two-factor authentication with an authenticator app (TOTP).
 *
 * The secret is shown once, when setup starts, and stored only encrypted with the key ring. A code
 * is accepted once: TwoFactor.lastUsedStep moves forward atomically, so the same code (or an older
 * one) cannot be used again, also not by two requests at the same moment.
 *
 * Recovery codes are stored as user-bound hashes and removed atomically when used. Turning two-factor
 * off, and every reset, goes through removeTwoFactor().
 */

const ISSUER = 'UNDO';
export const SETUP_MINUTES = 15;
export const CHALLENGE_MINUTES = 5;
/** Codes that may be tried with one sign-in challenge. The person-wide limit is in limits.js. */
export const CHALLENGE_ATTEMPTS = 5;

const DUPLICATE_KEY = 11000;

/**
 * The secret of a record. A secret that cannot be read (a removed encryption key) is a fault on
 * UNDO's side: the code is never accepted without it, and the answer is 503, not a wrong code.
 */
function readSecret(record) {
  try {
    return decryptSecret(record.secretEncrypted, record.publicId);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    logger.error({ twoFactor: record.publicId, code: error.code }, `Stored two-factor secret cannot be read: ${error.message}. Add the missing key to ENCRYPTION_PREVIOUS_KEYS`);
    throw new AppError(503, 'SECRET_UNAVAILABLE', 'Two-factor codes cannot be checked at the moment. Try again later');
  }
}

/**
 * Runs a notification after a security change has been saved. A failure is logged without any
 * password or code and does not turn the completed change into an error: the person would otherwise
 * be told it failed (and, for new recovery codes, never see codes that are already in force).
 */
export async function notifyAfterCommit(user, notification, send) {
  try {
    await send();
  } catch (error) {
    logger.error({ user: user.publicId, notification, reason: error.code || error.name }, `Security notification "${notification}" could not be queued. The change itself was saved`);
  }
}

/**
 * Whether a signed-in person's sensitive action needs a second factor. An account marked as using
 * two-factor whose record is missing gets 503, never a fallback to the password alone (as at sign-in).
 */
export async function requireState(user) {
  const enabled = await isEnabled(user._id);
  if (!enabled && user.twoFactorEnabledAt) {
    logger.error({ user: user.publicId }, 'Two-factor authentication is marked on for this account, but its record is missing. The action is refused until an administrator resolves it');
    throw new AppError(503, 'TWO_FACTOR_UNAVAILABLE', 'This action is not possible at the moment. Contact the administrator of this UNDO installation');
  }
  return enabled;
}

export async function twoFactorStatus(userId) {
  const record = await TwoFactor.findOne({ user: userId, enabledAt: { $ne: null } }).select('+recoveryCodeHashes').lean();
  return {
    enabled: Boolean(record),
    enabledAt: record?.enabledAt || null,
    recoveryCodesLeft: record?.recoveryCodeHashes?.length ?? 0,
    recoveryCodesGeneratedAt: record?.recoveryCodesGeneratedAt || null,
  };
}

/** New codes: shown to the person once, stored as hashes bound to them. */
function newRecoveryCodes(user) {
  const codes = generateRecoveryCodes();
  return { codes, hashes: codes.map((code) => hashRecoveryCode(user.publicId, normalizeRecoveryCode(code))) };
}

/** True when signing in needs a code. Decided by the TwoFactor record, never by the copy on User. */
export const isEnabled = async (userId) => Boolean(await TwoFactor.exists({ user: userId, enabledAt: { $ne: null } }));

/** Starts (or restarts) setup. The password has already been checked by the caller. */
export async function beginSetup(auth, req) {
  const userId = auth.user._id;
  if (await isEnabled(userId)) throw conflict('TWO_FACTOR_ALREADY_ENABLED', 'Two-factor authentication is already on');
  const secret = generateSecret();
  const id = publicId('tfa');
  const pendingExpiresAt = new Date(Date.now() + SETUP_MINUTES * 60_000);
  await TwoFactor.deleteMany({ user: userId, enabledAt: null });
  try {
    await TwoFactor.create({ publicId: id, user: userId, secretEncrypted: encryptSecret(secret, id), pendingExpiresAt });
  } catch (error) {
    // Another setup or a confirmation ran at the same moment.
    if (error.code === DUPLICATE_KEY) throw conflict('TWO_FACTOR_SETUP_BUSY', 'Two-factor setup changed at the same time. Start again');
    throw error;
  }
  await audit({ category: 'security', action: 'user.2fa_setup_started', auth, req });
  return { secret, otpauthUrl: otpauthUrl({ secret, account: auth.user.email, issuer: ISSUER }), expiresAt: pendingExpiresAt };
}

/** Turns two-factor on with the first code from the app. Other sessions are signed out. */
export async function confirmSetup(auth, { code }, req) {
  const userId = auth.user._id;
  const pending = await TwoFactor.findOne({ user: userId, enabledAt: null, pendingExpiresAt: { $gt: new Date() } }).select('+secretEncrypted').lean();
  if (!pending) throw badRequest('TWO_FACTOR_SETUP_EXPIRED', 'Two-factor setup has expired or was not started. Start again');
  const step = matchStep(readSecret(pending), code);
  if (step === null) {
    await audit({ category: 'security', action: 'user.2fa_setup_failed', auth, req });
    throw badRequest('INVALID_CODE', 'The code is not correct. Check the time on your phone and try the newest code');
  }
  const enabledAt = new Date();
  const recovery = newRecoveryCodes(auth.user);
  await inTransaction(async (session) => {
    const done = await TwoFactor.updateOne(
      { _id: pending._id, enabledAt: null },
      { $set: { enabledAt, lastUsedStep: step, recoveryCodeHashes: recovery.hashes, recoveryCodesGeneratedAt: enabledAt }, $unset: { pendingExpiresAt: '' } },
      { session },
    );
    if (!done.modifiedCount) throw conflict('TWO_FACTOR_SETUP_BUSY', 'Two-factor setup changed at the same time. Start again');
    await User.updateOne({ _id: userId }, { twoFactorEnabledAt: enabledAt }, { session });
  });
  // Sessions that never gave a code end now. This one stays: it just proved both factors.
  await revokeSessions(userId, { exceptId: auth.session._id });
  await AuthToken.deleteMany({ user: userId, purpose: 'login-2fa' });
  await audit({ category: 'security', action: 'user.2fa_enabled', auth, req });
  await notifyAfterCommit(auth.user, 'two-factor on', () => sendEmail({
    to: auth.user.email, subject: 'Two-factor authentication is on for your UNDO account',
    text: `Hello ${auth.user.name},\n\nTwo-factor authentication was turned on for your UNDO account. From now on, signing in needs a code from your authenticator app. Other devices were signed out.\n\nIf you did not do this, someone else may control the codes for your account. Reset your password now:\n${env.APP_URL}/forgot-password\nTwo-factor authentication stays on after a password reset, so also ask the administrator of this UNDO installation to turn it off for you.`,
  }));
  return { enabled: true, enabledAt, recoveryCodes: recovery.codes };
}

/** Accepts a code once. True when the code is right and was not used before. */
export async function useCode(userId, code, { session = null } = {}) {
  const record = await TwoFactor.findOne({ user: userId, enabledAt: { $ne: null } }).select('+secretEncrypted').session(session).lean();
  if (!record) return false;
  const step = matchStep(readSecret(record), code, { afterStep: record.lastUsedStep });
  if (step === null) return false;
  const moved = await TwoFactor.updateOne({ _id: record._id, lastUsedStep: { $lt: step } }, { $set: { lastUsedStep: step } }, { session });
  return moved.modifiedCount === 1;
}

/**
 * Uses up one recovery code. Returns the number left, or null when the code is not one of this
 * person's unused codes. The $pull is the check: of two requests with the same code, one wins.
 */
export async function useRecoveryCode(user, text, { session = null } = {}) {
  const canonical = normalizeRecoveryCode(text);
  if (!canonical) return null;
  const hash = hashRecoveryCode(user.publicId, canonical);
  const after = await TwoFactor.findOneAndUpdate(
    { user: user._id, enabledAt: { $ne: null }, recoveryCodeHashes: hash },
    { $pull: { recoveryCodeHashes: hash } },
    { returnDocument: 'after', projection: { recoveryCodeHashes: 1 }, session },
  ).lean();
  return after ? after.recoveryCodeHashes.length : null;
}

/** True when the text is one of this person's unused recovery codes. Uses nothing up. */
export async function isRecoveryCode(user, text) {
  const canonical = normalizeRecoveryCode(text);
  if (!canonical) return false;
  return Boolean(await TwoFactor.exists({ user: user._id, enabledAt: { $ne: null }, recoveryCodeHashes: hashRecoveryCode(user.publicId, canonical) }));
}

const codeRequired = () => badRequest('TWO_FACTOR_CODE_REQUIRED', 'Enter a code from your authenticator app or a recovery code');
const wrongCode = () => badRequest('INVALID_CODE', 'The code is not correct. Check the time on your phone and try the newest code');

/**
 * Before a second factor is checked: one was given (of an allowed kind), and the attempt is counted
 * towards the person's limit. Separate from the check, so the check can run inside a transaction
 * (which may be retried) without counting twice.
 */
export async function admitSecondFactor(user, { code, recoveryCode }, { allowRecoveryCode = true } = {}) {
  if (recoveryCode !== undefined && !allowRecoveryCode) throw badRequest('AUTHENTICATOR_CODE_REQUIRED', 'Enter a code from your authenticator app. A recovery code cannot be used for this');
  if (!code && !recoveryCode) throw codeRequired();
  await twoFactorAttempts(user._id);
}

/**
 * Uses up the second factor: an authenticator code or a recovery code. Pass the transaction's
 * `session` so that it is used up only if the action it confirms is saved too.
 */
export async function consumeSecondFactor(user, { code, recoveryCode }, { session = null } = {}) {
  if (recoveryCode) {
    const left = await useRecoveryCode(user, recoveryCode, { session });
    if (left === null) throw wrongCode();
    return { method: 'recovery-code', recoveryCodesLeft: left };
  }
  if (!(await useCode(user._id, code, { session }))) throw wrongCode();
  return { method: 'totp' };
}

/** Both steps, for a check that is not part of a larger transaction. */
export async function verifySecondFactor(user, factor, options = {}) {
  await admitSecondFactor(user, factor, options);
  return consumeSecondFactor(user, factor);
}

/** Email and audit entry after a recovery code was used, so the person notices if it was not them. */
export async function noticeRecoveryCodeUsed(user, left, { purpose, req }) {
  await audit({ category: 'security', action: 'user.2fa_recovery_code_used', actor: { user: user._id, label: user.email }, details: { purpose, recoveryCodesLeft: left }, req });
  await notifyAfterCommit(user, 'recovery code used', () => sendEmail({
    to: user.email, subject: 'A recovery code was used for your UNDO account',
    text: `Hello ${user.name},\n\nA recovery code was used for your UNDO account (${purpose}). ${left === 0 ? 'No recovery codes are left.' : `${left} recovery code${left === 1 ? ' is' : 's are'} left.`} Each code works once.\n\nCreate new codes under Account security when you have your authenticator app. If this was not you, reset your password now:\n${env.APP_URL}/forgot-password\nand ask the administrator of this UNDO installation for help.`,
  }));
}

/** Replaces every recovery code at once. Needs the authenticator app, never a recovery code. */
export async function regenerateRecoveryCodes(auth, { code }, req) {
  const record = await TwoFactor.findOne({ user: auth.user._id, enabledAt: { $ne: null } }).lean();
  if (!record) throw conflict('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not on');
  await verifySecondFactor(auth.user, { code }, { allowRecoveryCode: false });
  const recovery = newRecoveryCodes(auth.user);
  const generatedAt = new Date();
  // The old codes stop working in the same write. Of two regenerations at once, one wins.
  const done = await TwoFactor.updateOne(
    { _id: record._id, enabledAt: { $ne: null }, recoveryCodesGeneratedAt: record.recoveryCodesGeneratedAt ?? null },
    { $set: { recoveryCodeHashes: recovery.hashes, recoveryCodesGeneratedAt: generatedAt } },
  );
  if (!done.modifiedCount) throw conflict('RECOVERY_CODES_CHANGED', 'Recovery codes were changed at the same time. Create them again');
  await audit({ category: 'security', action: 'user.2fa_recovery_codes_regenerated', auth, req });
  await notifyAfterCommit(auth.user, 'new recovery codes', () => sendEmail({
    to: auth.user.email, subject: 'New recovery codes for your UNDO account',
    text: `Hello ${auth.user.name},\n\nNew recovery codes were created for your UNDO account. The previous codes no longer work.\n\nIf you did not do this, reset your password now:\n${env.APP_URL}/forgot-password\nand ask the administrator of this UNDO installation for help.`,
  }));
  return { recoveryCodes: recovery.codes, generatedAt };
}

/**
 * The one way two-factor authentication is removed: turned off by the person, reset by an
 * administrator, or reset from the command line. One transaction removes the record and the flag on
 * the account, cancels waiting sign-ins, signs out sessions (all, or all but `keepSessionId`) and
 * writes the audit entry. Emails are the caller's, after the commit.
 *
 * `repair`: also succeed when the account is marked as using two-factor but its record is missing
 * (sign-in refuses such an account), so that the reset leaves it consistent.
 *
 * `factor`: the person's own code or recovery code (turning it off). It is used up in the same
 * transaction, so a removal that fails uses nothing up. The caller admits it first (admitSecondFactor).
 */
export async function removeTwoFactor({ user, actor, action, category = 'security', keepSessionId, repair = false, factor, details, req }) {
  return inTransaction(async (session) => {
    const confirmedWith = factor ? (await consumeSecondFactor(user, factor, { session })).method : undefined;
    const removed = await TwoFactor.deleteOne({ user: user._id, enabledAt: { $ne: null } }, { session });
    const flagged = Boolean((await User.findById(user._id).session(session).lean())?.twoFactorEnabledAt);
    if (!removed.deletedCount && !(repair && flagged)) throw conflict('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not on');
    await User.updateOne({ _id: user._id }, { $unset: { twoFactorEnabledAt: '' } }, { session });
    await AuthToken.deleteMany({ user: user._id, purpose: 'login-2fa' }, { session });
    const ended = await Session.updateMany(
      { user: user._id, revokedAt: null, ...(keepSessionId ? { _id: { $ne: keepSessionId } } : {}) },
      { revokedAt: new Date() },
      { session },
    );
    // A step-up proved an authenticator that is now gone.
    if (keepSessionId) await Session.updateOne({ _id: keepSessionId }, { $unset: { stepUpAt: '' } }, { session });
    await AuditLog.create([{
      category, action, actor, target: user.publicId, ip: req?.ip, requestId: req?.id,
      details: { ...details, ...(confirmedWith ? { confirmedWith } : {}), sessionsEnded: ended.modifiedCount, ...(removed.deletedCount ? {} : { repaired: true }) },
    }], { session });
    return { sessionsEnded: ended.modifiedCount, repaired: !removed.deletedCount, confirmedWith };
  });
}

/** Turned off by the person: password (checked by the caller) and a code or a recovery code. */
export async function disableTwoFactor(auth, factor, req) {
  if (!(await isEnabled(auth.user._id))) throw conflict('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not on');
  await admitSecondFactor(auth.user, factor);
  const result = await removeTwoFactor({
    user: auth.user, actor: { user: auth.user._id, label: auth.user.email }, action: 'user.2fa_disabled',
    keepSessionId: auth.session._id, factor, req,
  });
  await notifyAfterCommit(auth.user, 'two-factor off', () => sendEmail({
    to: auth.user.email, subject: 'Two-factor authentication is off for your UNDO account',
    text: `Hello ${auth.user.name},\n\nTwo-factor authentication was turned off for your UNDO account. Signing in now needs only your password. Other devices were signed out.\n\nIf you did not do this, reset your password now:\n${env.APP_URL}/forgot-password\nand ask the administrator of this UNDO installation for help.`,
  }));
  return { enabled: false, sessionsEnded: result.sessionsEnded };
}

/**
 * Reset by a platform administrator (web) or from the command line: the same removal as turning it
 * off, but every session of the person ends, and an account whose flag says two-factor is on without
 * a record is repaired. `actor` is the administrator, or { label: 'command line' }. The person is
 * told by email after the commit.
 */
export async function resetTwoFactor({ target, actor, req }) {
  const result = await removeTwoFactor({ user: target, actor, action: 'admin.2fa_reset', category: 'admin', repair: true, req });
  await notifyAfterCommit(target, 'two-factor reset', () => sendEmail({
    to: target.email, subject: 'Two-factor authentication was reset for your UNDO account',
    text: `Hello ${target.name},\n\nAn administrator of this UNDO installation turned off two-factor authentication for your account, and every device was signed out. Sign in with your password, then turn two-factor authentication on again under Account security.\n\nIf you did not ask for this, reset your password now:\n${env.APP_URL}/forgot-password\nand contact the administrator of this UNDO installation.`,
  }));
  return result;
}

/** What a reset would do, without doing it: for the command line's dry run, and to refuse early. */
export async function resetPreview(target) {
  const record = await TwoFactor.findOne({ user: target._id, enabledAt: { $ne: null } }).lean();
  const sessions = await Session.countDocuments({ user: target._id, revokedAt: null });
  const state = record ? 'on' : (target.twoFactorEnabledAt ? 'inconsistent' : 'off');
  return { state, enabledAt: record?.enabledAt || null, sessions };
}

// ------------------------------------------------------------------ step-up

const stepUpMs = () => env.STEP_UP_MINUTES * 60_000;

/** Until when this session's last step-up counts, or null. `asOf` lets one request check against one moment. */
export function stepUpFreshUntil(session, asOf = new Date()) {
  const at = session?.stepUpAt ? new Date(session.stepUpAt) : null;
  if (!at || at > asOf) return null;
  const until = new Date(at.getTime() + stepUpMs());
  return until > asOf ? until : null;
}

/**
 * Step-up: the signed-in person proves again that they hold the authenticator app. Only an
 * authenticator code, never a recovery code; the code is used up (replay protection) and counted
 * towards the person's limit. Recorded on the current session only.
 */
export async function stepUp(auth, { code }, req) {
  if (!(await requireState(auth.user))) throw conflict('TWO_FACTOR_NOT_ENABLED', 'Turn on two-factor authentication under Account security first');
  await verifySecondFactor(auth.user, { code }, { allowRecoveryCode: false });
  const at = new Date();
  const done = await Session.updateOne({ _id: auth.session._id, revokedAt: null }, { $set: { stepUpAt: at } });
  if (!done.matchedCount) throw unauthorized('Your session has ended. Sign in again', 'SESSION_ENDED');
  await audit({ category: 'security', action: 'user.2fa_step_up', auth, req });
  return { freshUntil: new Date(at.getTime() + stepUpMs()) };
}

/**
 * Refuses unless this session stepped up within STEP_UP_MINUTES of `asOf`. `noTwoFactor` is the
 * error for a person without two-factor authentication, who cannot step up at all.
 */
export async function requireFreshStepUp(auth, { asOf = new Date(), noTwoFactor } = {}) {
  if (!(await requireState(auth.user))) {
    throw noTwoFactor ? noTwoFactor() : forbidden('This needs two-factor authentication. Turn it on under Account security', 'TWO_FACTOR_REQUIRED');
  }
  if (!stepUpFreshUntil(auth.session, asOf)) throw forbidden('Enter a code from your authenticator app to confirm this', 'STEP_UP_REQUIRED');
}

/** The second step of a sign-in. Returned instead of a session when the password was right. */
export async function createChallenge(userId) {
  const challenge = newToken();
  await AuthToken.create({ user: userId, purpose: 'login-2fa', tokenHash: hashToken(challenge), expiresAt: new Date(Date.now() + CHALLENGE_MINUTES * 60_000) });
  return { twoFactorRequired: true, challenge, expiresInSeconds: CHALLENGE_MINUTES * 60 };
}

/** Counts one attempt on a challenge. Returns the challenge, or null when it is unknown, used up or expired. */
export const takeChallengeAttempt = (challenge) => AuthToken.findOneAndUpdate(
  { tokenHash: hashToken(challenge), purpose: 'login-2fa', expiresAt: { $gt: new Date() }, attempts: { $lt: CHALLENGE_ATTEMPTS } },
  { $inc: { attempts: 1 } },
  { returnDocument: 'after' },
);

/** Ends a challenge. Returns false when another request ended it first. */
export const endChallenge = async (id, { session = null } = {}) => Boolean(await AuthToken.findOneAndDelete({ _id: id, purpose: 'login-2fa' }, { session }));
