import crypto from 'node:crypto';
import { define, ref } from './helpers.js';

/*
 * Protocol v2 connector identity (docs/protocol/v2/01). Kept apart from the v1 Integration rows:
 * v1 code never reads or writes these collections, so v1 `PUT /integrations` cannot touch them.
 * The v1 legacy instance `cin_legacy` is implicit and never stored here.
 */

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** `cin_` and 24 lowercase letters or digits, unbiased (252 = 7 × 36). */
export function newInstanceId() {
  let out = '';
  while (out.length < 24) {
    for (const byte of crypto.randomBytes(32)) if (byte < 252 && out.length < 24) out += ID_ALPHABET[byte % 36];
  }
  return `cin_${out}`;
}
export const INSTANCE_ID = /^cin_[a-z0-9]{24}$/;
export const LEGACY_INSTANCE_ID = 'cin_legacy';

/** One running installation of a connector, assigned by the server at registration. */
export const ConnectorInstance = define('ConnectorInstance', {
  publicId: { type: String, required: true, unique: true, immutable: true, default: newInstanceId },
  project: ref('Project', { required: true, immutable: true }),
  /** Chosen by the connector and persisted. An identifier, not a secret: it grants nothing. */
  instanceKey: { type: String, required: true },
  /** Publisher-chosen reverse-DNS name. Stored; the server never branches on it. Fixed for the instance. */
  connectorId: { type: String, required: true, immutable: true },
  connectorVersion: { type: String, required: true },
  runtime: { _id: false, language: String, name: String, version: String },
  displayName: String,
  protocol: { type: String, required: true, enum: ['2.0'] },
  status: { type: String, enum: ['active', 'revoked'], default: 'active' },
  revokedAt: Date,
  /**
   * The validated manifest as canonical JSON (RFC 8785). Kept as text: manifests may carry field
   * paths with dots as object keys, which MongoDB documents should not hold.
   */
  manifestJson: { type: String, required: true },
  manifestDigest: { type: String, required: true },
  /** The project policy revision the current grants were computed under. */
  policyRevision: { type: Number, required: true },
  registrations: { type: Number, default: 1 },
  registeredAt: { type: Date, required: true },
  lastRegisteredAt: { type: Date, required: true },
  /** Set when an instance key was replaced through a rekey credential (D26). Times only. */
  rekeyedAt: Date,
  /** When an owner last created a key bound to this instance. Written so that it conflicts with a revocation. */
  keyBoundAt: Date,
  /**
   * The last heartbeat (docs/protocol/v2/08 section 1), as received: codes, counts, times and the
   * echoed manifest digest only, never free text or payloads. Written by a conditional update outside
   * any transaction (connector.service.js recordHeartbeat). Absent until the first heartbeat.
   */
  heartbeat: {
    type: {
      _id: false,
      at: Date,
      /** The key that sent it. It counts for health only while that key still holds the instance. */
      credential: ref('ApiCredential'),
      manifestDigest: String,
      status: { type: String, enum: ['ok', 'degraded'] },
      pendingEvents: Number,
      oldestPendingSeconds: Number,
      lastEventAt: Date,
      /** The heartbeat's `errors`, as a list: counts by error code. */
      errorCounts: { type: [{ _id: false, code: String, count: Number }], default: undefined },
      codes: { type: [String], default: undefined },
    },
    default: undefined,
  },
  /** How many heartbeats were recorded. */
  heartbeats: { type: Number, default: 0 },
}, {
  indexes: [
    // The registration identity: retries and re-registrations find the same instance.
    [{ project: 1, instanceKey: 1 }, { unique: true }],
    [{ project: 1, status: 1 }],
  ],
});

/** One resource of one instance: its declaration and what the server granted. */
export const ConnectorResource = define('ConnectorResource', {
  project: ref('Project', { required: true, immutable: true }),
  instance: ref('ConnectorInstance', { required: true, immutable: true }),
  resource: { type: String, required: true, immutable: true },
  label: String,
  /** active: in the current manifest. removed: dropped by a later registration; nothing is granted. */
  status: { type: String, enum: ['active', 'removed'], default: 'active' },
  /** The declared resource as canonical JSON text (see manifestJson). */
  declaredJson: { type: String, required: true },
  /** Capability names and enums only: no customer field names, so safe as a document. Null when removed. */
  granted: { type: Object, default: null },
  grantDigest: { type: String, default: null },
  downgrades: { type: [{ _id: false, capability: String, reason: String }], default: [] },
  policyRevision: { type: Number, required: true },
  manifestDigest: { type: String, required: true },
}, {
  minimize: false,
  indexes: [
    // A resource name is unique per (project, instance), not per project as in v1.
    [{ project: 1, instance: 1, resource: 1 }, { unique: true }],
    [{ instance: 1, status: 1 }],
  ],
});
