import { AuthToken, TwoFactor, User } from '../models/index.js';
import { env } from '../config/env.js';
import { inTransaction } from '../config/database.js';
import { logger } from '../config/logger.js';
import { SecretError, decryptSecret, encryptSecret, hashToken, newToken, publicId } from '../utils/crypto.js';
import { AppError, badRequest, conflict } from '../utils/errors.js';
import { generateSecret, matchStep, otpauthUrl } from '../utils/totp.js';
import { audit } from './audit.service.js';
import { sendEmail } from './email.service.js';
import { revokeSessions } from './session.service.js';

/*
 * Two-factor authentication with an authenticator app (TOTP).
 *
 * The secret is shown once, when setup starts, and stored only encrypted with the key ring. A code
 * is accepted once: TwoFactor.lastUsedStep moves forward atomically, so the same code (or an older
 * one) cannot be used again, also not by two requests at the same moment.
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

export async function twoFactorStatus(userId) {
  const record = await TwoFactor.findOne({ user: userId, enabledAt: { $ne: null } }).lean();
  return { enabled: Boolean(record), enabledAt: record?.enabledAt || null };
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
  await inTransaction(async (session) => {
    const done = await TwoFactor.updateOne(
      { _id: pending._id, enabledAt: null },
      { $set: { enabledAt, lastUsedStep: step }, $unset: { pendingExpiresAt: '' } },
      { session },
    );
    if (!done.modifiedCount) throw conflict('TWO_FACTOR_SETUP_BUSY', 'Two-factor setup changed at the same time. Start again');
    await User.updateOne({ _id: userId }, { twoFactorEnabledAt: enabledAt }, { session });
  });
  // Sessions that never gave a code end now. This one stays: it just proved both factors.
  await revokeSessions(userId, { exceptId: auth.session._id });
  await AuthToken.deleteMany({ user: userId, purpose: 'login-2fa' });
  await audit({ category: 'security', action: 'user.2fa_enabled', auth, req });
  await sendEmail({
    to: auth.user.email, subject: 'Two-factor authentication is on for your UNDO account',
    text: `Hello ${auth.user.name},\n\nTwo-factor authentication was turned on for your UNDO account. From now on, signing in needs a code from your authenticator app. Other devices were signed out.\n\nIf you did not do this, someone else may control the codes for your account. Reset your password now:\n${env.APP_URL}/forgot-password\nTwo-factor authentication stays on after a password reset, so also ask the administrator of this UNDO installation to turn it off for you.`,
  });
  return { enabled: true, enabledAt };
}

/** Accepts a code once. True when the code is right and was not used before. */
export async function useCode(userId, code) {
  const record = await TwoFactor.findOne({ user: userId, enabledAt: { $ne: null } }).select('+secretEncrypted').lean();
  if (!record) return false;
  const step = matchStep(readSecret(record), code, { afterStep: record.lastUsedStep });
  if (step === null) return false;
  const moved = await TwoFactor.updateOne({ _id: record._id, lastUsedStep: { $lt: step } }, { $set: { lastUsedStep: step } });
  return moved.modifiedCount === 1;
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
export const endChallenge = async (id) => Boolean(await AuthToken.findOneAndDelete({ _id: id, purpose: 'login-2fa' }));
