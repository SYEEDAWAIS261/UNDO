import shared from '@undo/shared';
import { Schema, define, publicIdField, ref } from './helpers.js';

export const Project = define('Project', {
  publicId: publicIdField('project'),
  organization: ref('Organization', { required: true, index: true }),
  createdBy: ref('User', { required: true }),
  name: { type: String, required: true, trim: true, maxlength: 80 },
  description: { type: String, trim: true, maxlength: 500, default: '' },
  environment: { type: String, enum: ['development', 'staging', 'production'], required: true },
  /** sdk: the customer's worker asks for restores. webhook: UNDO calls the customer's URL. */
  integrationType: { type: String, enum: ['sdk', 'webhook'], required: true },
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
  connection: { firstSeenAt: Date, lastSeenAt: Date, lastEventAt: Date, lastRestorePollAt: Date },
  settings: {
    retentionDays: { type: Number, required: true, min: 1 },
    excludedFields: { type: [String], default: [] },
    /**
     * Every path that was ever in excludedFields. Only ever grows: removing a path from the
     * setting must not show or restore history that was hidden while it was excluded.
     * Written only by the atomic settings update in project.service.js.
     */
    historicalExcludedFields: { type: [String], default: [] },
    recovery: {
      /** Who may approve: owners only, any member, or someone other than the requester. */
      approval: { type: String, enum: ['owner', 'member', 'two_person'], default: 'owner' },
      /** Off by default. Lets a signed API request approve its own restore. */
      allowApiApproval: { type: Boolean, default: false },
      /** Off by default. A person approving a restore must have entered an authenticator code in this session within STEP_UP_MINUTES. */
      requireStepUpForApproval: { type: Boolean, default: false },
    },
  },
  isDemo: { type: Boolean, default: false },
  deletedAt: Date,
  purgeAfter: Date,
  /** Raised inside a transaction before a plan limit is checked, so simultaneous requests wait for each other. */
  revision: { type: Number, default: 0 },
  /** The creator's key for this creation: sending it again returns this project instead of a new one. */
  idempotencyKey: String,
  /**
   * The first API key, made with the project. `issue` names the secret it holds now; `deliveredAt`
   * is set, and confirmed, before that secret is put in an answer. Without `deliveredAt` the secret
   * was never shown, so a retry may replace it with a new one; with it, no secret is shown again.
   */
  firstKey: { credentialId: String, issue: String, deliveredAt: Date },
  /**
   * Protocol v2 connector policy (docs/protocol/v2/01 section 3, 04 section 1). Missing fields take
   * the defaults of grant.service.js DEFAULT_POLICY, so existing projects need no migration. Changed
   * only through the policy update in connector.service.js, which raises policyRevision with it.
   */
  connectorPolicy: {
    restore: {
      maxLevel: { type: String, enum: ['unsupported', 'checked_write', 'atomic_cas'] },
      allowCheckedWrite: Boolean,
      allowRecreate: Boolean,
      autoRetry: Boolean,
    },
    capture: { allowedModes: { type: [{ type: String, enum: ['full', 'after_only', 'id_only'] }], default: undefined } },
    credentials: { allowMultiInstance: Boolean },
    groups: { allowCrossInstance: Boolean },
    heartbeatSeconds: { type: Number, min: 10, max: 3600 },
  },
  /** Raised by every connector policy change; each grant records the revision it was computed under. */
  policyRevision: { type: Number, default: 1 },
  /** Incremented by multi-instance key and instance decisions, so that a policy change conflicts with them. */
  connectorPolicyChecks: { type: Number, default: undefined },
}, {
  indexes: [[{ createdBy: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } }]],
});

export const ProjectMember = define('ProjectMember', {
  project: ref('Project', { required: true }),
  user: ref('User', { required: true, index: true }),
  role: { type: String, enum: ['owner', 'member', 'viewer'], required: true },
}, { indexes: [[{ project: 1, user: 1 }, { unique: true }]] });

export const ApiCredential = define('ApiCredential', {
  publicId: publicIdField('cred'),
  project: ref('Project', { required: true, index: true }),
  name: { type: String, required: true, maxlength: 60 },
  publicKey: { type: String, required: true, unique: true, immutable: true },
  secretEncrypted: { type: String, required: true, select: false },
  secretLast4: { type: String, required: true },
  status: { type: String, enum: ['active', 'revoked'], default: 'active' },
  expiresAt: Date,
  lastUsedAt: Date,
  useCount: { type: Number, default: 0 },
  createdBy: ref('User'),
  revokedAt: Date,
  rotatedFrom: String,
  /**
   * What the key may do. Missing (not empty) on keys created before scopes existed: those keep every
   * scope. `default: undefined` keeps it missing, as Mongoose would otherwise store an empty list.
   * Fixed at creation: a rotation can keep or drop scopes, never add them.
   */
  scopes: {
    type: [{ type: String, enum: shared.V2_SCOPES }], default: undefined, immutable: true,
    // A legacy key (no mode) can never hold a v2 scope, whichever code path creates it.
    validate: { validator(list) { return Boolean(this.mode) || !list?.some((s) => shared.V2_ONLY_SCOPES.includes(s)); }, message: 'A legacy key cannot hold a protocol v2 scope' },
  },
  /** The most recent request refused for a missing scope, shown in the dashboard. */
  lastDenied: { scope: String, route: String, at: Date },
  /** When each scope was last refused and audited. Limits the audit log to one entry per scope per hour. */
  deniedAt: { type: Map, of: Date, default: undefined },
  /*
   * Protocol v2 (docs/protocol/v2/01 section 4). A key stored without `mode` is legacy: v1 only,
   * the implicit cin_legacy instance, never a v2 scope. Fixed at creation; a rotation copies it.
   */
  mode: { type: String, enum: ['single_instance', 'multi_instance'], default: undefined, immutable: true },
  /** single_instance: pending until its first registration binds it, then bound. multi_instance: active. */
  state: { type: String, enum: ['pending', 'bound', 'active'], default: undefined },
  /** The instances this key may act for. Grows only through registration, capped by the mode. */
  instances: { type: [{ type: Schema.Types.ObjectId, ref: 'ConnectorInstance' }], default: undefined },
  /** single_instance created already bound to an instance by an owner. */
  bindTo: { type: Schema.Types.ObjectId, ref: 'ConnectorInstance', default: undefined },
  /** With bindTo: its first registration may present a new instanceKey for that instance. Cleared after one use (D26). */
  rekey: { type: Boolean, default: undefined },
  /** multi_instance only: 1 to 100 instances, each with a connector.id from connectorIds. */
  instanceLimit: { type: Number, min: 1, max: 100, default: undefined },
  connectorIds: { type: [String], default: undefined },
  /** v2: set when the key was rotated. It keeps its instances until it expires, but never gains one. */
  replacedAt: { type: Date, default: undefined },
  /** multi_instance: incremented by plan changes, so that they conflict with registrations (entitlement.service.js). */
  entitlementChecks: { type: Number, default: undefined },
});

/** Used request nonces. The unique index is what rejects a replay. */
export const Nonce = define('Nonce', {
  credential: ref('ApiCredential', { required: true }),
  nonce: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: false, indexes: [[{ credential: 1, nonce: 1 }, { unique: true }], [{ expiresAt: 1 }, { expireAfterSeconds: 0 }]] });

/** One resource type the customer's application can restore. */
export const Integration = define('Integration', {
  project: ref('Project', { required: true }),
  resource: { type: String, required: true },
  label: String,
  capabilities: { restoreFields: { type: Boolean, default: true }, recreate: { type: Boolean, default: false } },
  source: { type: String, enum: ['sdk', 'dashboard'], required: true },
  enabled: { type: Boolean, default: true },
  lastSyncedAt: Date,
}, { indexes: [[{ project: 1, resource: 1 }, { unique: true }]] });

export const WebhookEndpoint = define('WebhookEndpoint', {
  publicId: publicIdField('whe'),
  project: ref('Project', { required: true, unique: true }),
  url: { type: String, required: true, maxlength: 2000 },
  secretEncrypted: { type: String, required: true, select: false },
  secretLast4: { type: String, required: true },
  enabled: { type: Boolean, default: true },
  verifiedAt: Date,
  lastDeliveryAt: Date,
  lastDeliveryOk: Boolean,
});

/** Delivery log. Holds outcomes only, never the customer data that was sent. */
export const WebhookDelivery = define('WebhookDelivery', {
  publicId: publicIdField('dlv'),
  project: ref('Project', { required: true }),
  endpoint: ref('WebhookEndpoint', { required: true }),
  recovery: ref('RecoveryRequest', { index: true }),
  type: { type: String, enum: ['restore.requested', 'ping'], required: true },
  attempt: { type: Number, required: true },
  ok: { type: Boolean, required: true },
  httpStatus: Number,
  durationMs: Number,
  error: String,
}, { indexes: [[{ project: 1, createdAt: -1 }], [{ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 }]] });

export const DetectionRule = define('DetectionRule', {
  publicId: publicIdField('rule'),
  project: ref('Project', { required: true, index: true }),
  name: { type: String, required: true, maxlength: 120 },
  enabled: { type: Boolean, default: true },
  /** count: more than N records. percentage: more than N percent of known live records. */
  metric: { type: String, enum: ['count', 'percentage'], default: 'count' },
  operation: { type: String, enum: ['CREATE', 'UPDATE', 'DELETE', 'ANY'], required: true },
  resource: String,
  field: String,
  threshold: { type: Number, required: true, min: 1 },
  windowSeconds: { type: Number, required: true, min: 10, max: 86400 },
  perActor: { type: Boolean, default: false },
  severity: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'high' },
  /** Events up to here were checked. Lets a delayed worker look at what it missed. */
  evaluatedThrough: Date,
});
