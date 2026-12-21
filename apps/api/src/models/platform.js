import { define, ref } from './helpers.js';

/**
 * Rate-limit counters shared by every API process. One document per limiter, caller and fixed
 * window; the caller is an HMAC, never an address, email or key. Expired windows are deleted by TTL.
 */
export const RateLimitCounter = define('RateLimitCounter', {
  _id: { type: String },
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: false, versionKey: false, indexes: [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]] });

/** Who did what. Never contains customer record values or secrets. */
export const AuditLog = define('AuditLog', {
  category: { type: String, enum: ['activity', 'security', 'admin'], required: true },
  action: { type: String, required: true },
  actor: { user: ref('User'), credential: ref('ApiCredential'), label: String },
  organization: ref('Organization'),
  project: ref('Project'),
  target: String,
  details: Object,
  ip: String,
  requestId: String,
}, {
  indexes: [
    [{ category: 1, createdAt: -1 }], [{ project: 1, createdAt: -1 }], [{ 'actor.user': 1, createdAt: -1 }],
    [{ createdAt: 1 }, { expireAfterSeconds: 400 * 86400 }],
  ],
});

/** Durable background work, claimed with an atomic update and a lease. See jobs/queue.js. */
export const Job = define('Job', {
  type: { type: String, required: true },
  payload: { type: Object, default: {} },
  status: { type: String, enum: ['queued', 'running', 'succeeded', 'dead'], default: 'queued' },
  runAt: { type: Date, default: Date.now },
  attempts: { type: Number, default: 0 },
  maxAttempts: { type: Number, default: 5 },
  lockedUntil: Date,
  lockToken: String,
  dedupeKey: String,
  /** True: another job with the same key may be queued as soon as this one starts. */
  releaseKeyOnStart: Boolean,
  lastError: String,
  finishedAt: Date,
}, {
  indexes: [
    [{ status: 1, runAt: 1 }],
    [{ status: 1, lockedUntil: 1 }],
    [{ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $exists: true } } }],
    [{ finishedAt: 1 }, { expireAfterSeconds: 7 * 86400, partialFilterExpression: { status: 'succeeded' } }],
  ],
});

export const PlatformSetting = define('PlatformSetting', {
  _id: { type: String, default: 'platform' },
  registrationOpen: { type: Boolean, default: true },
  announcement: { type: String, default: '', maxlength: 300 },
  supportEmail: { type: String, default: '' },
});
