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

/**
 * One per running job worker (a separate worker process, or an API process that runs jobs inline).
 * Written every HEARTBEAT_MS; a worker silent for longer than WORKER_STALE_MS is reported as down.
 * Holds no customer data. Old entries of stopped workers expire after a day.
 */
export const WorkerHeartbeat = define('WorkerHeartbeat', {
  _id: { type: String },
  host: { type: String, required: true },
  pid: { type: Number, required: true },
  startedAt: { type: Date, required: true },
  seenAt: { type: Date, required: true },
  jobsRunning: { type: Number, default: 0 },
}, { timestamps: false, versionKey: false, indexes: [[{ host: 1, seenAt: -1 }], [{ seenAt: 1 }, { expireAfterSeconds: 86400 }]] });

/**
 * What the installation's own processes say about it, written by the API and the worker at start-up.
 * The recovery drill reads it from the database it is pointed at, so a TEST_INSTALLATION=true in the
 * operator's shell cannot make a production database look like a test one.
 */
export const InstallationMark = define('InstallationMark', {
  _id: { type: String, default: 'installation' },
  testInstallation: { type: Boolean, required: true },
  markedAt: { type: Date, required: true },
}, { timestamps: false, versionKey: false });
