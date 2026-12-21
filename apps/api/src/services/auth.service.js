import bcrypt from 'bcrypt';
import { AuditLog, AuthToken, EmailMessage, Invitation, Notification, Organization, OrganizationMember, PlatformSetting, Project, ProjectMember, Session, Subscription, TwoFactor, User } from '../models/index.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { inTransaction } from '../config/database.js';
import { hashToken, newToken } from '../utils/crypto.js';
import { AppError, badRequest, conflict, forbidden, notFound, unauthorized } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { sendEmail } from './email.service.js';
import { deleteProject } from './project.service.js';
import { revokeSessions, startSession } from './session.service.js';
import * as twoFactor from './two-factor.service.js';
import { twoFactorAttempts } from '../middleware/limits.js';

const COST = env.isTest ? 4 : 12;
export const hashPassword = (password) => bcrypt.hash(password, COST);
/** Compared against when the account does not exist, so both cases take the same time. */
const DUMMY_HASH = bcrypt.hashSync(newToken(), COST);

const TOKEN_HOURS = { 'verify-email': 48, 'reset-password': 1 };

export const serializeUser = (u) => ({
  id: u.publicId, name: u.name, email: u.email, platformRole: u.platformRole, emailVerified: Boolean(u.emailVerifiedAt),
  twoFactorEnabled: Boolean(u.twoFactorEnabledAt),
  preferences: { timezone: u.preferences?.timezone || 'UTC', notifications: u.preferences?.notifications || {} },
  isDemo: u.isDemo, createdAt: u.createdAt,
});

async function issueToken(user, purpose) {
  const token = newToken();
  await AuthToken.deleteMany({ user: user._id, purpose });
  await AuthToken.create({ user: user._id, purpose, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + TOKEN_HOURS[purpose] * 3600_000) });
  return token;
}

async function consumeToken(token, purpose) {
  const found = await AuthToken.findOneAndDelete({ tokenHash: hashToken(token), purpose, expiresAt: { $gt: new Date() } });
  const user = found && await User.findOne({ _id: found.user, status: 'active' });
  if (!user) throw badRequest('INVALID_TOKEN', 'This link is not valid or has expired. Request a new one');
  return user;
}

export async function sendVerification(user) {
  const token = await issueToken(user, 'verify-email');
  return sendEmail({
    to: user.email, subject: 'Confirm your email address for UNDO',
    text: `Hello ${user.name},\n\nConfirm your email address to start using UNDO:\n\n${env.APP_URL}/verify-email?token=${token}\n\nThe link works for 48 hours. If you did not create this account, you can ignore this message.`,
  });
}

export async function createUser({ name, email, password, platformRole = 'user', verified = false, isDemo = false }) {
  const passwordHash = await hashPassword(password);
  return inTransaction(async (session) => {
    const [user] = await User.create([{ name, email, passwordHash, platformRole, isDemo, termsAcceptedAt: new Date(), ...(verified ? { emailVerifiedAt: new Date() } : {}) }], { session });
    const [organization] = await Organization.create([{ name: `${name}'s organization`.slice(0, 100), owner: user._id }], { session });
    await Subscription.create([{ organization: organization._id, planKey: 'free' }], { session });
    return user;
  });
}

export async function register(input, req) {
  const settings = await PlatformSetting.findById('platform').lean();
  if (settings?.registrationOpen === false) throw forbidden('New registrations are closed at the moment', 'REGISTRATION_CLOSED');
  if (await User.exists({ email: input.email })) throw conflict('EMAIL_TAKEN', 'An account with this email address already exists');
  let user;
  try {
    user = await createUser(input);
  } catch (error) {
    if (error.code === 11000) throw conflict('EMAIL_TAKEN', 'An account with this email address already exists');
    throw error;
  }
  const { queued } = await sendVerification(user);
  await audit({ category: 'security', action: 'user.registered', actor: { user: user._id, label: user.email }, req });
  return { user: serializeUser(user), verificationEmail: queued ? 'queued' : 'not_sent', devOutbox: env.devOutbox };
}

export async function login({ email, password }, { req, res }) {
  const user = await User.findOne({ email }).select('+passwordHash');
  const ok = await bcrypt.compare(password, user?.passwordHash || DUMMY_HASH);
  if (!user || !ok || user.status === 'deleted') {
    await audit({ category: 'security', action: 'user.login_failed', actor: { user: user?._id, label: email }, req });
    throw unauthorized('The email address or password is not correct', 'INVALID_LOGIN');
  }
  if (user.status === 'suspended') throw forbidden('This account is suspended. Contact support', 'ACCOUNT_SUSPENDED');
  // Only now, after the right password, does the answer show that the account uses two-factor.
  const enabled = await twoFactor.isEnabled(user._id);
  if (!enabled && user.twoFactorEnabledAt) {
    // The account says two-factor is on, but its record is missing. Never fall back to the password alone.
    logger.error({ user: user.publicId }, 'Two-factor authentication is marked on for this account, but its record is missing. Sign-in is refused until an administrator resolves it');
    await audit({ category: 'security', action: 'user.login_2fa_inconsistent', actor: { user: user._id, label: user.email }, req });
    throw new AppError(503, 'TWO_FACTOR_UNAVAILABLE', 'Signing in is not possible at the moment. Contact the administrator of this UNDO installation');
  }
  if (enabled) {
    await audit({ category: 'security', action: 'user.login_2fa_required', actor: { user: user._id, label: user.email }, req });
    return twoFactor.createChallenge(user._id);
  }
  return finishLogin(user, 'password', { req, res });
}

async function finishLogin(user, signedInWith, { req, res }) {
  await User.updateOne({ _id: user._id }, { lastLoginAt: new Date() });
  await audit({ category: 'security', action: 'user.login', actor: { user: user._id, label: user.email }, details: { signedInWith }, req });
  return { ...(await startSession({ user, req, res, signedInWith })), user: serializeUser(user) };
}

const challengeEnded = () => unauthorized('This sign-in has expired or was used. Enter your password again', 'CHALLENGE_ENDED');

/** The second step of a sign-in with two-factor authentication. */
export async function loginWithCode({ challenge, code }, { req, res }) {
  const pending = await twoFactor.takeChallengeAttempt(challenge);
  if (!pending) throw challengeEnded();
  await twoFactorAttempts(pending.user);
  const user = await User.findById(pending.user);
  if (!user || user.status === 'deleted') throw challengeEnded();
  if (user.status === 'suspended') throw forbidden('This account is suspended. Contact support', 'ACCOUNT_SUSPENDED');
  if (!(await twoFactor.useCode(user._id, code))) {
    await audit({ category: 'security', action: 'user.login_2fa_failed', actor: { user: user._id, label: user.email }, req });
    const attemptsLeft = twoFactor.CHALLENGE_ATTEMPTS - pending.attempts;
    if (attemptsLeft <= 0) {
      await twoFactor.endChallenge(pending._id);
      throw unauthorized('The code is not correct. Too many tries: enter your password again', 'CHALLENGE_ENDED');
    }
    throw new AppError(401, 'INVALID_CODE', 'The code is not correct. Check the time on your phone and try the newest code', { attemptsLeft });
  }
  if (!(await twoFactor.endChallenge(pending._id))) throw challengeEnded();
  return finishLogin(user, 'password+totp', { req, res });
}

export async function verifyEmail(token) {
  const user = await consumeToken(token, 'verify-email');
  user.emailVerifiedAt ||= new Date();
  await user.save();
  return serializeUser(user);
}

/** Gives the same answer whether or not the account exists. */
export async function forgotPassword(email) {
  const user = await User.findOne({ email, status: 'active' });
  if (!user) return;
  const token = await issueToken(user, 'reset-password');
  await sendEmail({
    to: user.email, subject: 'Reset your UNDO password',
    text: `Hello ${user.name},\n\nSet a new password here:\n\n${env.APP_URL}/reset-password?token=${token}\n\nThe link works for one hour. If you did not ask for this, you can ignore this message. Your password has not changed.`,
  });
}

export async function resetPassword({ token, password }, req) {
  const user = await consumeToken(token, 'reset-password');
  user.passwordHash = await hashPassword(password);
  // Opening the link proves that the person controls the address.
  user.emailVerifiedAt ||= new Date();
  await user.save();
  await revokeSessions(user._id);
  // A sign-in waiting for its code was started with the old password.
  await AuthToken.deleteMany({ user: user._id, purpose: 'login-2fa' });
  await audit({ category: 'security', action: 'user.password_reset', actor: { user: user._id, label: user.email }, req });
}

export async function assertPassword(userId, password) {
  const { passwordHash } = await User.findById(userId).select('+passwordHash');
  if (!(await bcrypt.compare(password, passwordHash))) throw badRequest('WRONG_PASSWORD', 'The current password is not correct');
}

export async function changePassword(auth, { currentPassword, newPassword }, req) {
  await assertPassword(auth.user._id, currentPassword);
  await User.updateOne({ _id: auth.user._id }, { passwordHash: await hashPassword(newPassword) });
  await AuthToken.deleteMany({ user: auth.user._id, purpose: { $in: ['reset-password', 'login-2fa'] } });
  await revokeSessions(auth.user._id, { exceptId: auth.session._id });
  await audit({ category: 'security', action: 'user.password_changed', auth, req });
}

export async function listSessions(auth) {
  const sessions = await Session.find({ user: auth.user._id, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastUsedAt: -1 }).lean();
  return sessions.map((s) => ({
    id: s.publicId, userAgent: s.userAgent, ip: s.ip, lastUsedAt: s.lastUsedAt, createdAt: s.createdAt, current: String(s._id) === String(auth.session._id),
  }));
}

export async function revokeSession(auth, id) {
  const result = await Session.updateOne({ publicId: id, user: auth.user._id, revokedAt: null }, { revokedAt: new Date() });
  if (!result.matchedCount) throw notFound('Session');
}

/**
 * Closes an account. Projects in organizations the user owns are deleted with it. The user record
 * is stripped of personal data and kept, so audit entries still point to something.
 */
export async function deleteAccount(auth, { password, confirm }, { req }) {
  await assertPassword(auth.user._id, password);
  if (confirm !== auth.user.email) throw badRequest('CONFIRMATION_MISMATCH', 'Type your email address to confirm');
  if (auth.user.platformRole === 'admin' && await User.countDocuments({ platformRole: 'admin', status: 'active' }) <= 1) {
    throw new AppError(409, 'LAST_ADMIN', 'This is the only platform administrator. Appoint another one first');
  }
  const organizations = await Organization.find({ owner: auth.user._id, deletedAt: null });
  for (const org of organizations) {
    for (const project of await Project.find({ organization: org._id, deletedAt: null })) await deleteProject(project, { auth, req });
    await Organization.updateOne({ _id: org._id }, { deletedAt: new Date() });
  }
  await Promise.all([
    ProjectMember.deleteMany({ user: auth.user._id }), OrganizationMember.deleteMany({ user: auth.user._id }), revokeSessions(auth.user._id),
  ]);
  await audit({ category: 'security', action: 'user.deleted', actor: { user: auth.user._id }, req });
  await User.updateOne({ _id: auth.user._id }, {
    $set: { status: 'deleted', name: 'Deleted user', email: `deleted-${auth.user.publicId}@invalid`.toLowerCase(), passwordHash: await hashPassword(newToken()) },
    $unset: { twoFactorEnabledAt: '' },
  });
  // Audit entries stay, because they document what happened, but no longer name the person.
  await Promise.all([
    AuditLog.updateMany({ $or: [{ 'actor.user': auth.user._id }, { 'actor.label': auth.user.email }] }, { $set: { 'actor.label': 'Deleted user' }, $unset: { ip: '' } }),
    AuthToken.deleteMany({ user: auth.user._id }), Notification.deleteMany({ user: auth.user._id }), TwoFactor.deleteMany({ user: auth.user._id }),
    EmailMessage.deleteMany({ to: auth.user.email }), Invitation.deleteMany({ email: auth.user.email }), Session.deleteMany({ user: auth.user._id }),
  ]);
}
