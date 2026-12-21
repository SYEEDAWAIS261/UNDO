import jwt from 'jsonwebtoken';
import { Session, User } from '../models/index.js';
import { env } from '../config/env.js';
import { hashToken, newToken } from '../utils/crypto.js';
import { forbidden, unauthorized } from '../utils/errors.js';
import { audit } from './audit.service.js';

const COOKIE = 'undo_refresh';
const ISSUER = 'undo';
/** Two tabs can refresh at the same moment. The previous token is accepted briefly for that. */
const ROTATION_GRACE_MS = 20_000;

const cookieOptions = () => ({
  httpOnly: true, secure: env.isProduction, sameSite: 'lax', path: '/api/v1/auth', maxAge: env.REFRESH_TOKEN_DAYS * 86400_000,
});

const accessToken = (user, session) => jwt.sign({ sid: session.publicId }, env.JWT_SECRET, {
  subject: user.publicId, issuer: ISSUER, audience: 'undo-web', algorithm: 'HS256', expiresIn: env.ACCESS_TOKEN_MINUTES * 60,
});

export async function startSession({ user, req, res, signedInWith = 'password' }) {
  const token = newToken();
  const session = await Session.create({
    user: user._id,
    tokenHash: hashToken(token),
    signedInWith,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
    ip: req.ip,
    expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_DAYS * 86400_000),
  });
  res.cookie(COOKIE, token, cookieOptions());
  return { accessToken: accessToken(user, session), expiresInSeconds: env.ACCESS_TOKEN_MINUTES * 60 };
}

/**
 * Exchanges the refresh cookie for a new access token and rotates the refresh token. If an old
 * token is presented after the grace period it has probably been stolen, so the session ends.
 */
export async function refreshSession({ req, res }) {
  const token = req.cookies?.[COOKIE];
  if (!token) throw unauthorized('Your session has ended. Sign in again', 'SESSION_ENDED');
  const tokenHash = hashToken(token);
  const next = newToken();

  let session = await Session.findOneAndUpdate(
    { tokenHash, revokedAt: null, expiresAt: { $gt: new Date() } },
    { tokenHash: hashToken(next), previousTokenHash: tokenHash, rotatedAt: new Date(), lastUsedAt: new Date(), ip: req.ip },
    { returnDocument: 'after' },
  );
  if (session) {
    res.cookie(COOKIE, next, cookieOptions());
  } else {
    session = await Session.findOne({ previousTokenHash: tokenHash, revokedAt: null, expiresAt: { $gt: new Date() } });
    if (session && Date.now() - session.rotatedAt.getTime() > ROTATION_GRACE_MS) {
      await Session.updateOne({ _id: session._id }, { revokedAt: new Date() });
      await audit({ category: 'security', action: 'session.refresh_token_reused', actor: { user: session.user }, req });
      session = null;
    }
  }
  const user = session && await User.findOne({ _id: session.user, status: 'active' });
  if (!user) {
    clearSessionCookie(res);
    throw unauthorized('Your session has ended. Sign in again', 'SESSION_ENDED');
  }
  return { user, accessToken: accessToken(user, session), expiresInSeconds: env.ACCESS_TOKEN_MINUTES * 60 };
}

export const clearSessionCookie = (res) => res.clearCookie(COOKIE, { ...cookieOptions(), maxAge: undefined });

export async function endSession({ req, res }) {
  const token = req.cookies?.[COOKIE];
  if (token) {
    const hash = hashToken(token);
    await Session.updateOne({ $or: [{ tokenHash: hash }, { previousTokenHash: hash }] }, { revokedAt: new Date() });
  }
  clearSessionCookie(res);
}

export const revokeSessions = (userId, { exceptId } = {}) => Session.updateMany(
  { user: userId, revokedAt: null, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }, { revokedAt: new Date() },
);

/** The session is checked on every request, so signing out takes effect immediately. */
export async function authenticateUser(authorization) {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization || '')?.[1];
  if (!token) throw unauthorized();
  let claims;
  try {
    claims = jwt.verify(token, env.JWT_SECRET, { issuer: ISSUER, audience: 'undo-web', algorithms: ['HS256'] });
  } catch {
    throw unauthorized('Your access token has expired', 'TOKEN_EXPIRED');
  }
  const session = await Session.findOne({ publicId: claims.sid, revokedAt: null, expiresAt: { $gt: new Date() } }).lean();
  const user = session && await User.findOne({ _id: session.user, publicId: claims.sub });
  if (!user || user.status === 'deleted') throw unauthorized('Your session has ended. Sign in again', 'SESSION_ENDED');
  if (user.status === 'suspended') throw forbidden('This account is suspended. Contact support', 'ACCOUNT_SUSPENDED');
  return { type: 'user', user, session };
}

/**
 * CSRF protection for the endpoints that read the cookie. Another site cannot add a custom
 * header without passing CORS, and the Origin header must be ours when it is present.
 */
export function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (req.headers['x-requested-with'] !== 'undo-web' || (origin && !env.corsOrigins.includes(origin))) {
    throw forbidden('This request did not come from the UNDO web app', 'CSRF_REJECTED');
  }
}
