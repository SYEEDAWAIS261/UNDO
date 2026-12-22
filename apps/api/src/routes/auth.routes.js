import * as v from '../validators/common.js';
import { accountLimiter, authLimiter, twoFactorAttempts } from '../middleware/limits.js';
import * as auth from '../services/auth.service.js';
import * as twoFactor from '../services/two-factor.service.js';
import { clearSessionCookie, endSession, refreshSession, requireSameOrigin, revokeSessions } from '../services/session.service.js';
import { audit } from '../services/audit.service.js';
import { User } from '../models/index.js';
import { conflict } from '../utils/errors.js';

const { z } = v;
const token = z.object({ token: z.string().min(20).max(200) });
/** The second factor of a signed-in person: an authenticator code or a recovery code, not both. */
const secondFactor = { code: z.string().max(20).optional(), recoveryCode: z.string().max(40).optional() };
const notBoth = (b) => !(b.code && b.recoveryCode);
const notBothMessage = { path: ['recoveryCode'], message: 'Send either a code or a recovery code, not both' };
const tag = 'Account';

export const authRoutes = [
  {
    method: 'post', path: '/auth/register', auth: 'public', tag, status: 201, limiter: authLimiter, summary: 'Create an account',
    body: z.object({
      name: v.personName, email: v.email, password: v.password, confirmPassword: z.string(),
      acceptTerms: z.literal(true, 'Accept the terms to continue'),
    }).refine((b) => b.password === b.confirmPassword, { path: ['confirmPassword'], message: 'The passwords do not match' }),
    handler: ({ body, req }) => auth.register(body, req),
  },
  {
    method: 'post', path: '/auth/login', auth: 'public', tag, limiter: [authLimiter, accountLimiter], summary: 'Sign in',
    description: 'With two-factor authentication on, a right password does not start a session yet. The answer is `{ twoFactorRequired: true, challenge, expiresInSeconds }`; send the challenge with a code to `/auth/login/two-factor`.',
    body: z.object({ email: v.email, password: z.string().min(1, 'is required').max(200) }),
    handler: ({ body, req, res }) => auth.login(body, { req, res }),
  },
  {
    method: 'post', path: '/auth/login/two-factor', auth: 'public', tag, limiter: authLimiter, summary: 'Finish signing in with an authenticator code or a recovery code',
    description: `Send \`code\` or \`recoveryCode\`, not both. A challenge allows ${twoFactor.CHALLENGE_ATTEMPTS} tries and ends after ${twoFactor.CHALLENGE_MINUTES} minutes. Each code works once. With a recovery code the answer also has \`recoveryCodesLeft\`.`,
    body: z.object({ challenge: z.string().min(20).max(200), ...secondFactor })
      .refine((b) => Boolean(b.code) !== Boolean(b.recoveryCode), { path: ['code'], message: 'Send either a code or a recovery code' }),
    handler: ({ body, req, res }) => auth.loginWithCode(body, { req, res }),
  },
  {
    method: 'post', path: '/auth/refresh', auth: 'public', tag, summary: 'Get a new access token from the refresh cookie',
    description: 'Needs the `undo_refresh` cookie and the header `X-Requested-With: undo-web`.',
    handler: async ({ req, res }) => {
      requireSameOrigin(req);
      const { user, ...rest } = await refreshSession({ req, res });
      return { ...rest, user: auth.serializeUser(user) };
    },
  },
  {
    method: 'post', path: '/auth/logout', auth: 'public', tag, summary: 'Sign out of this session',
    handler: async ({ req, res }) => { requireSameOrigin(req); await endSession({ req, res }); },
  },
  {
    method: 'post', path: '/auth/logout-all', auth: 'user', tag, summary: 'Sign out everywhere',
    handler: async ({ auth: who, req, res }) => {
      await revokeSessions(who.user._id);
      clearSessionCookie(res);
      await audit({ category: 'security', action: 'user.logout_all', auth: who, req });
    },
  },
  {
    method: 'post', path: '/auth/verify-email', auth: 'public', tag, limiter: authLimiter, summary: 'Confirm an email address',
    body: token, handler: ({ body }) => auth.verifyEmail(body.token),
  },
  {
    method: 'post', path: '/auth/resend-verification', auth: 'user', tag, limiter: authLimiter, summary: 'Send the confirmation email again',
    handler: async ({ auth: { user } }) => {
      if (user.emailVerifiedAt) throw conflict('ALREADY_VERIFIED', 'This email address is already confirmed');
      const { queued } = await auth.sendVerification(user);
      return { verificationEmail: queued ? 'queued' : 'not_sent' };
    },
  },
  {
    method: 'post', path: '/auth/forgot-password', auth: 'public', tag, limiter: [authLimiter, accountLimiter], summary: 'Request a password reset link',
    description: 'Always succeeds, so it does not reveal whether an account exists.',
    body: z.object({ email: v.email }), handler: async ({ body }) => { await auth.forgotPassword(body.email); },
  },
  {
    method: 'post', path: '/auth/reset-password', auth: 'public', tag, limiter: authLimiter, summary: 'Set a new password from a reset link',
    description: 'Signs out every session.',
    body: token.extend({ password: v.password }), handler: async ({ body, req }) => { await auth.resetPassword(body, req); },
  },

  { method: 'get', path: '/me', auth: 'user', tag, summary: 'Your account', handler: ({ auth: { user } }) => auth.serializeUser(user) },
  {
    method: 'patch', path: '/me', auth: 'user', tag, summary: 'Update your profile and preferences',
    body: z.object({
      name: v.personName.optional(),
      timezone: z.string().max(60).refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'is not a known time zone').optional(),
      notifications: v.notificationPreferences.optional(),
    }),
    handler: async ({ auth: { user }, body }) => {
      const set = {};
      if (body.name) set.name = body.name;
      if (body.timezone) set['preferences.timezone'] = body.timezone;
      if (body.notifications) set['preferences.notifications'] = { ...user.preferences?.notifications, ...body.notifications };
      return auth.serializeUser(await User.findByIdAndUpdate(user._id, { $set: set }, { returnDocument: 'after' }));
    },
  },
  {
    method: 'post', path: '/me/password', auth: 'user', tag, limiter: authLimiter, summary: 'Change your password',
    description: 'Signs out every other session. With two-factor authentication on, also send `code` or `recoveryCode`.',
    body: z.object({ currentPassword: z.string().max(200), newPassword: v.password, ...secondFactor }).refine(notBoth, notBothMessage),
    handler: async ({ auth: who, body, req }) => { await auth.changePassword(who, body, req); },
  },
  {
    method: 'get', path: '/me/two-factor', auth: 'user', tag, summary: 'Whether two-factor authentication is on',
    description: 'Answers `{ enabled, enabledAt, recoveryCodesLeft, recoveryCodesGeneratedAt, stepUpFreshUntil }`. The recovery codes themselves are never returned here. `stepUpFreshUntil` is when the current session\'s last step-up stops counting, or null.',
    handler: async ({ auth: who }) => ({ ...(await twoFactor.twoFactorStatus(who.user._id)), stepUpFreshUntil: twoFactor.stepUpFreshUntil(who.session) }),
  },
  {
    method: 'post', path: '/me/two-factor/verify', auth: 'user', tag, limiter: authLimiter, summary: 'Confirm a sensitive action with an authenticator code (step-up)',
    description: `Proves again that you hold your authenticator app. Only a code from the app is accepted, never a recovery code, and each code works once. The proof belongs to the current session and counts for \`STEP_UP_MINUTES\` minutes (5 by default): projects that require it ask for it before a person approves a restore. Answers \`{ freshUntil }\`; \`409 TWO_FACTOR_NOT_ENABLED\` without two-factor authentication.`,
    body: z.object({ code: z.string().min(1, 'is required').max(20) }),
    handler: ({ auth: who, body, req }) => twoFactor.stepUp(who, body, req),
  },
  {
    method: 'post', path: '/me/two-factor/setup', auth: 'user', tag, limiter: authLimiter, summary: 'Start setting up two-factor authentication',
    description: `Returns the secret and an otpauth:// link for the authenticator app. They are shown only in this answer. The setup ends after ${twoFactor.SETUP_MINUTES} minutes unless it is confirmed.`,
    body: z.object({ password: z.string().min(1, 'is required').max(200) }),
    handler: async ({ auth: who, body, req }) => {
      await twoFactorAttempts(who.user._id);
      await auth.assertPassword(who.user._id, body.password);
      return twoFactor.beginSetup(who, req);
    },
  },
  {
    method: 'post', path: '/me/two-factor/confirm', auth: 'user', tag, limiter: authLimiter, summary: 'Turn on two-factor authentication with a first code',
    description: 'Signs out every other session. The answer has 10 one-time recovery codes; they are shown only in this answer.',
    body: z.object({ code: z.string().max(20) }),
    handler: async ({ auth: who, body, req }) => {
      await twoFactorAttempts(who.user._id);
      return twoFactor.confirmSetup(who, body, req);
    },
  },
  {
    method: 'post', path: '/me/two-factor/recovery-codes', auth: 'user', tag, limiter: authLimiter, summary: 'Replace your recovery codes',
    description: 'Needs your password and a code from the authenticator app (not a recovery code). The previous codes stop working at once. The new ones are shown only in this answer.',
    body: z.object({ password: z.string().min(1, 'is required').max(200), code: z.string().max(20) }),
    handler: async ({ auth: who, body, req }) => {
      await auth.assertPassword(who.user._id, body.password);
      return twoFactor.regenerateRecoveryCodes(who, body, req);
    },
  },
  {
    method: 'post', path: '/me/two-factor/disable', auth: 'user', tag, limiter: authLimiter, summary: 'Turn off two-factor authentication',
    description: 'Needs your password and a code from the authenticator app or a recovery code. Signs out every other session.',
    body: z.object({ password: z.string().min(1, 'is required').max(200), ...secondFactor }).refine(notBoth, notBothMessage),
    handler: async ({ auth: who, body, req }) => {
      await auth.assertPassword(who.user._id, body.password);
      return twoFactor.disableTwoFactor(who, { code: body.code, recoveryCode: body.recoveryCode }, req);
    },
  },
  { method: 'get', path: '/me/sessions', auth: 'user', tag, summary: 'Active sessions', handler: ({ auth: who }) => auth.listSessions(who) },
  {
    method: 'delete', path: '/me/sessions/:id', auth: 'user', tag, summary: 'End one session', params: v.idParam,
    handler: async ({ auth: who, params }) => { await auth.revokeSession(who, params.id); },
  },
  {
    method: 'post', path: '/me/delete', auth: 'user', tag, limiter: authLimiter, summary: 'Delete your account',
    description: 'Also deletes every project in organizations you own. With two-factor authentication on, also send `code` or `recoveryCode`.',
    body: z.object({ password: z.string().max(200), confirm: z.string().max(254), ...secondFactor }).refine(notBoth, notBothMessage),
    handler: async ({ auth: who, body, req, res }) => { await auth.deleteAccount(who, body, { req }); clearSessionCookie(res); },
  },
];
