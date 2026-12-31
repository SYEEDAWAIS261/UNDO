import { define, publicIdField, ref } from './helpers.js';

export const NOTIFICATION_TYPES = [
  'incident.opened', 'recovery.requested', 'recovery.succeeded', 'recovery.failed',
  'credential.changed', 'usage.warning', 'project.connection', 'team.invited',
];

export const User = define('User', {
  publicId: publicIdField('user'),
  name: { type: String, required: true, trim: true, maxlength: 100 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 254 },
  passwordHash: { type: String, required: true, select: false },
  platformRole: { type: String, enum: ['user', 'admin'], default: 'user' },
  status: { type: String, enum: ['active', 'suspended', 'deleted'], default: 'active' },
  emailVerifiedAt: Date,
  termsAcceptedAt: { type: Date, required: true },
  lastLoginAt: Date,
  /** Shown in the account. Sign-in decides by the TwoFactor record, which is set in the same transaction. */
  twoFactorEnabledAt: Date,
  preferences: {
    timezone: { type: String, default: 'UTC' },
    /** Opt-outs only: { [type]: { inApp: false, email: false } }. Missing means enabled. */
    notifications: { type: Object, default: {} },
  },
  isDemo: { type: Boolean, default: false },
});

/** One signed-in device. Refresh tokens rotate on every use; only their hashes are stored. */
export const Session = define('Session', {
  publicId: publicIdField('sess'),
  user: ref('User', { required: true }),
  tokenHash: { type: String, required: true, unique: true },
  previousTokenHash: { type: String, index: true, sparse: true },
  rotatedAt: Date,
  userAgent: String,
  ip: String,
  lastUsedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true },
  revokedAt: Date,
  /** How the person proved who they are when this session started. Missing on older sessions: password. */
  signedInWith: { type: String, enum: ['password', 'password+totp', 'password+recovery-code'], default: 'password' },
  /**
   * When this session last proved the authenticator app again (step-up). Bound to this session only,
   * never inherited from how it signed in, and cleared when the password changes or two-factor is turned off.
   */
  stepUpAt: Date,
}, { indexes: [[{ user: 1, revokedAt: 1 }], [{ expiresAt: 1 }, { expireAfterSeconds: 0 }]] });

/** Single-use links sent by email, and the second step of a sign-in with two-factor authentication. */
export const AuthToken = define('AuthToken', {
  user: ref('User', { required: true }),
  purpose: { type: String, enum: ['verify-email', 'reset-password', 'login-2fa'], required: true },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  /** login-2fa only: codes tried with this challenge. */
  attempts: { type: Number, default: 0 },
}, { indexes: [[{ user: 1, purpose: 1 }], [{ expiresAt: 1 }, { expireAfterSeconds: 0 }]] });

/**
 * A person's authenticator app (TOTP). Until `enabledAt` is set this is a setup in progress, which
 * MongoDB deletes at `pendingExpiresAt`. The TTL index covers only records without `enabledAt`, so an
 * enabled record is never deleted by it, even if a deadline were left on it by mistake.
 * The secret is encrypted with the key ring and bound to `publicId`; it is listed in SECRET_STORES,
 * so key rotation covers it.
 */
export const TwoFactor = define('TwoFactor', {
  publicId: publicIdField('tfa'),
  user: ref('User', { required: true, unique: true }),
  secretEncrypted: { type: String, required: true, select: false },
  enabledAt: Date,
  pendingExpiresAt: Date,
  /** The newest time step a code was accepted for. Codes of this step or older are refused. */
  lastUsedStep: { type: Number, default: -1 },
  /**
   * One-time recovery codes, as SHA-256 hashes bound to the user (utils/recovery-codes.js). Not
   * encrypted, so they are outside key rotation and never depend on the encryption key. A used code
   * is removed with an atomic $pull.
   */
  recoveryCodeHashes: { type: [String], select: false, default: undefined },
  recoveryCodesGeneratedAt: Date,
}, { indexes: [[{ pendingExpiresAt: 1 }, { expireAfterSeconds: 0, partialFilterExpression: { enabledAt: null } }]] });

/** The billing tenant. Every project belongs to exactly one organization. */
export const Organization = define('Organization', {
  publicId: publicIdField('org'),
  name: { type: String, required: true, trim: true, maxlength: 100 },
  owner: ref('User', { required: true, index: true }),
  /** Changed inside transactions that check a plan limit, so simultaneous ones run one by one. */
  revision: { type: Number, default: 0 },
  deletedAt: Date,
});

/** Organization administrators other than the owner. They manage every project in it. */
export const OrganizationMember = define('OrganizationMember', {
  organization: ref('Organization', { required: true }),
  user: ref('User', { required: true, index: true }),
  role: { type: String, enum: ['admin'], default: 'admin' },
}, { indexes: [[{ organization: 1, user: 1 }, { unique: true }]] });

export const Invitation = define('Invitation', {
  publicId: publicIdField('inv'),
  organization: ref('Organization', { required: true, index: true }),
  project: ref('Project'),
  email: { type: String, required: true, lowercase: true, trim: true, index: true },
  role: { type: String, enum: ['org_admin', 'owner', 'member', 'viewer'], required: true },
  tokenHash: { type: String, required: true, unique: true },
  invitedBy: ref('User', { required: true }),
  expiresAt: { type: Date, required: true },
}, { indexes: [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]] });

/** Limits of null mean unlimited. A price of null means "contact us". Edited in the admin console. */
export const Plan = define('Plan', {
  key: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  description: String,
  price: { amount: Number, currency: { type: String, default: 'USD' }, interval: { type: String, default: 'month' } },
  limits: {
    projects: { type: Number, default: null },
    monthlyEvents: { type: Number, default: null },
    retentionDays: { type: Number, default: null },
    membersPerProject: { type: Number, default: null },
    detectionRules: { type: Number, default: null },
  },
  /** Checked on the server by assertPlanFeature(). */
  capabilities: {
    bulkRecovery: { type: Boolean, default: false },
    activityExport: { type: Boolean, default: false },
    twoPersonApproval: { type: Boolean, default: false },
    /** Protocol v2 multi_instance API keys for hosted runtimes (docs/protocol/v2/01 section 4.1, D16). */
    multiInstanceCredentials: { type: Boolean, default: false },
  },
  /** Incremented by plan switches onto this plan, so that they conflict with an open edit of it (entitlement.service.js). */
  entitlementChecks: { type: Number, default: undefined },
  features: [String],
  sortOrder: { type: Number, default: 0 },
  isPublic: { type: Boolean, default: true },
});

export const Subscription = define('Subscription', {
  organization: ref('Organization', { required: true, unique: true }),
  planKey: { type: String, required: true, default: 'free' },
  status: { type: String, enum: ['active', 'past_due', 'cancelled'], default: 'active' },
  /** "none" means no payment provider is connected and no money has been taken. */
  provider: { type: String, default: 'none' },
  providerRef: String,
  changedAt: Date,
  /** Incremented by plan changes and multi-instance key decisions, so that they conflict (entitlement.service.js). */
  entitlementChecks: { type: Number, default: undefined },
});

export const Notification = define('Notification', {
  publicId: publicIdField('ntf'),
  user: ref('User', { required: true }),
  project: ref('Project'),
  type: { type: String, enum: NOTIFICATION_TYPES, required: true },
  title: { type: String, required: true },
  body: String,
  link: String,
  /**
   * The record the notification is about. Its title and body are written without the record's
   * label and the label is added when it is read, so a label that becomes private is hidden.
   */
  subject: { _id: false, resource: String, resourceId: String },
  /** Present when the same notice may be sent again after a retry: one per person and key. */
  dedupeKey: String,
  readAt: Date,
  isDemo: { type: Boolean, default: false },
}, {
  indexes: [
    [{ user: 1, createdAt: -1 }], [{ user: 1, readAt: 1 }], [{ createdAt: 1 }, { expireAfterSeconds: 180 * 86400 }],
    [{ user: 1, dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $exists: true } } }],
  ],
});

/** Every email, with what really happened to it. NOT_SENT means no SMTP server is configured. */
export const EmailMessage = define('EmailMessage', {
  to: { type: String, required: true, index: true },
  subject: { type: String, required: true },
  text: String,
  /** HELD: queued while email worked, then reached a process with EMAIL_DISABLED or no SMTP_URL. */
  status: { type: String, enum: ['QUEUED', 'SENT', 'FAILED', 'NOT_SENT', 'HELD'], default: 'QUEUED' },
  error: String,
  sentAt: Date,
  heldAt: Date,
  /** How often it was held. Held again after a resume means workers disagree about email; see resumeHeldEmail. */
  holds: Number,
  /** Present when the same email may be asked for again after a retry: one message per key. */
  dedupeKey: String,
}, {
  indexes: [
    [{ createdAt: 1 }, { expireAfterSeconds: 14 * 86400 }],
    [{ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $exists: true } } }],
    [{ status: 1, heldAt: 1 }, { partialFilterExpression: { status: 'HELD' } }],
  ],
});

export const ContactMessage = define('ContactMessage', {
  name: { type: String, required: true },
  email: { type: String, required: true },
  topic: String,
  message: { type: String, required: true },
  handledAt: Date,
});
