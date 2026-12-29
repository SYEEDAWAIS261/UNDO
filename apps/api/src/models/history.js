import shared from '@undo/shared';
import { define, payloadField, publicIdField, ref, Schema } from './helpers.js';

const { OPERATIONS, EVENT_STATUS, RECOVERY_STATUS } = shared;
const fixed = (type, options = {}) => ({ type, immutable: true, ...options });

/**
 * One captured change. Everything except the lifecycle fields at the bottom is immutable.
 *
 * payload = { changes } for updates, { snapshot } for creates and deletes, and optionally
 * { drift }: differences found between the last known state and this event's `before`, meaning
 * the record was changed without UNDO being told.
 */
export const Event = define('Event', {
  publicId: publicIdField('evt'),
  project: ref('Project', { required: true, immutable: true }),
  resource: fixed(String, { required: true }),
  resourceId: fixed(String, { required: true }),
  resourceLabel: fixed(String),
  /** The field the label was taken from, when the SDK says so. Lets the label be hidden with it. */
  resourceLabelField: fixed(String),
  operation: fixed(String, { enum: OPERATIONS, required: true }),
  payload: { type: new Schema(payloadField, { _id: false }), required: true, immutable: true },
  payloadHash: fixed(String, { required: true, select: false }),
  sizeBytes: fixed(Number, { required: true }),
  changedFields: fixed([String]),
  redactedFields: fixed([String]),
  actor: fixed(new Schema({ id: String, type: { type: String }, name: String }, { _id: false })),
  requestId: fixed(String),
  idempotencyKey: fixed(String),
  bulkId: fixed(String),
  metadata: fixed(String),
  source: fixed(String, { enum: ['api', 'recovery', 'observed', 'seed'], default: 'api' }),
  recoveryId: fixed(String),
  occurredAt: fixed(Date, { required: true }),

  // Lifecycle. Set once, when a PENDING event is settled.
  status: { type: String, enum: EVENT_STATUS, required: true },
  statusReason: String,
  version: Number,
  /** What confirming this event really changed, when that differs from its own data. */
  effect: { type: new Schema(payloadField, { _id: false }) },
  /** True when a change that happened later was confirmed first. */
  confirmedLate: Boolean,
  committedAt: Date,
  settledAt: Date,
}, {
  indexes: [
    [{ project: 1, occurredAt: -1, _id: -1 }],
    [{ project: 1, resource: 1, resourceId: 1, version: -1 }, { unique: true, partialFilterExpression: { version: { $exists: true } } }],
    [{ project: 1, resource: 1, resourceId: 1, occurredAt: -1, _id: -1 }],
    [{ project: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } }],
    [{ project: 1, status: 1, committedAt: -1 }],
    [{ project: 1, operation: 1, occurredAt: -1 }],
    [{ project: 1, bulkId: 1 }, { sparse: true }],
  ],
});

/**
 * Last known state of each record: the base for rebuilding older versions and for detecting
 * newer changes. One document per record, so full snapshots are not repeated per event.
 */
export const ResourceState = define('ResourceState', {
  project: ref('Project', { required: true }),
  resource: { type: String, required: true },
  resourceId: { type: String, required: true },
  resourceLabel: String,
  /** The field the label came from, or null when its origin is not known. */
  resourceLabelField: String,
  version: { type: Number, required: true, default: 0 },
  deleted: { type: Boolean, default: false },
  state: { type: new Schema(payloadField, { _id: false }), required: true },
  redactedFields: [String],
  /**
   * Set once, never cleared: the label shows a value that is private. Kept apart from `state`, so
   * nothing that replaces the state (a create, a recreate, a replay) can turn it off.
   */
  labelHidden: Boolean,
  /**
   * Paths that were ever private in this record's history, in the "[]" grammar. Only ever grows,
   * and survives creates, recreates, replays and retention, which removes old events.
   */
  privatePaths: [String],
  /** Set once, never cleared: the record has private paths, so labels of unknown origin are hidden. */
  hasPrivatePaths: Boolean,
  /** Set once, never cleared: more private paths than UNDO checks; every older value is hidden. */
  privacyLocked: Boolean,
  lastEventAt: Date,
}, {
  indexes: [
    [{ project: 1, resource: 1, resourceId: 1 }, { unique: true }],
    [{ project: 1, resource: 1, deleted: 1 }],
    [{ project: 1, lastEventAt: -1 }],
  ],
});

export const RecoveryRequest = define('RecoveryRequest', {
  publicId: publicIdField('rec'),
  project: ref('Project', { required: true }),
  event: ref('Event', { required: true }),
  eventPublicId: { type: String, required: true },
  batchId: String,
  incident: ref('Incident'),
  resource: { type: String, required: true },
  resourceId: { type: String, required: true },
  resourceLabel: String,
  mode: { type: String, enum: ['fields', 'record', 'recreate'], required: true },
  target: { type: String, enum: ['before', 'after'], required: true },
  fields: [String],
  /** { changes: [{ field, action, value?, expected }], record? } */
  payload: { type: new Schema(payloadField, { _id: false }), required: true },
  baseVersion: { type: Number, required: true },
  reason: { type: String, maxlength: 500 },
  status: { type: String, enum: RECOVERY_STATUS, required: true, default: 'PENDING_APPROVAL' },
  /** Present only while unfinished. Its unique index allows one restore per record at a time. */
  activeKey: String,
  idempotencyKey: String,
  requestedBy: { user: ref('User'), credential: ref('ApiCredential'), name: String },
  approvedBy: { user: ref('User'), credential: ref('ApiCredential'), name: String },
  approvedAt: Date,
  attempts: { type: Number, default: 0 },
  lease: { id: String, expiresAt: Date },
  error: { code: String, message: String },
  /** 2 for requests made by a version that stores no free text in errors and notes (D9). */
  textVersion: Number,
  conflict: { type: new Schema(payloadField, { _id: false }) },
  /** Fields the application did not restore because they are calculated, never stored. */
  skippedFields: [{ _id: false, field: String, reason: { type: String, enum: shared.SKIP_REASONS } }],
  /** How each requested part was verified: by UNDO from the reported value, or by the application. */
  verification: [{ _id: false, field: String, check: { type: String, enum: shared.CHECKS }, by: { type: String, enum: ['value', 'application'] } }],
  /** Paths the application kept private in its report. Their values never reached UNDO. */
  privateFields: [String],
  /** Fixed codes for what the application reported besides the result, such as a skipped field that is stored. */
  notices: [String],
  correlationId: String,
  /** The private paths sent with the instruction. The result is checked against exactly these. */
  sentPrivatePaths: [String],
  resultEventId: String,
  finishedAt: Date,
  expiresAt: { type: Date, required: true },
  timeline: [{ _id: false, at: { type: Date, default: Date.now }, status: String, note: String, by: String }],
  isDemo: { type: Boolean, default: false },
}, {
  indexes: [
    [{ project: 1, createdAt: -1 }],
    [{ project: 1, status: 1, createdAt: -1 }],
    [{ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $exists: true } } }],
    [{ project: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } }],
    [{ project: 1, batchId: 1 }, { sparse: true }],
    // Approving or cancelling a batch looks it up by its id alone.
    [{ batchId: 1, status: 1 }, { partialFilterExpression: { batchId: { $exists: true } } }],
    [{ status: 1, expiresAt: 1 }],
  ],
});

/**
 * The idempotency key of one request to restore an incident's records. Made before any restore
 * request, so it exists even when every record is skipped. It names the batch and holds a digest
 * of what was asked: the same key with other input is refused, also when both arrive at once.
 */
export const RESERVATION_DAYS = 90;
export const BatchReservation = define('BatchReservation', {
  project: ref('Project', { required: true }),
  incident: ref('Incident', { required: true }),
  keyDigest: { type: String, required: true },
  inputDigest: { type: String, required: true },
  batchId: { type: String, required: true },
}, {
  indexes: [
    [{ project: 1, incident: 1, keyDigest: 1 }, { unique: true }],
    // Kept for 90 days. A retry with the same key after that finds its requests by their own keys
    // (same batch, nothing twice), but other input with that key is no longer refused.
    [{ createdAt: 1 }, { expireAfterSeconds: RESERVATION_DAYS * 86400 }],
  ],
});

export const Incident = define('Incident', {
  publicId: publicIdField('inc'),
  project: ref('Project', { required: true }),
  source: { type: String, enum: ['rule', 'api', 'seed'], required: true },
  rule: ref('DetectionRule'),
  /** The rule as it was when it triggered, so later edits do not rewrite the explanation. */
  ruleSnapshot: { name: String, metric: { type: String }, operation: String, resource: String, field: String, threshold: Number, windowSeconds: Number, perActor: Boolean },
  groupKey: String,
  title: { type: String, required: true, maxlength: 200 },
  description: { type: String, maxlength: 2000 },
  severity: { type: String, enum: ['low', 'medium', 'high', 'critical'], required: true },
  status: { type: String, enum: ['open', 'acknowledged', 'investigating', 'resolved', 'dismissed'], default: 'open' },
  resource: String,
  actor: { id: String, name: String },
  affectedCount: { type: Number, default: 0 },
  observedPercent: Number,
  firstEventAt: Date,
  lastEventAt: Date,
  idempotencyKey: String,
  /** True until the "incident opened" notice was sent: a retry that finds it sends it then. */
  notifyPending: Boolean,
  timeline: [{ _id: false, at: { type: Date, default: Date.now }, action: String, by: String, note: String }],
  isDemo: { type: Boolean, default: false },
}, {
  indexes: [
    [{ project: 1, createdAt: -1 }],
    [{ project: 1, status: 1 }],
    [{ project: 1, rule: 1, groupKey: 1, lastEventAt: -1 }],
    [{ project: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } }],
  ],
});

/** Daily counters per project. Cheap to read for quotas and charts. */
export const UsageRecord = define('UsageRecord', {
  project: ref('Project', { required: true }),
  organization: ref('Organization', { required: true }),
  day: { type: String, required: true },
  events: { type: Number, default: 0 },
  apiRequests: { type: Number, default: 0 },
  bytes: { type: Number, default: 0 },
}, { indexes: [[{ project: 1, day: 1 }, { unique: true }], [{ organization: 1, day: 1 }]] });
