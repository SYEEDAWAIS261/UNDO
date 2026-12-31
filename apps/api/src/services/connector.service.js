import shared from '@undo/shared';
import { ApiCredential, AuditLog, ConnectorInstance, ConnectorResource, Project } from '../models/index.js';
import { inTransaction } from '../config/database.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { hook } from '../utils/test-hooks.js';
import { assertPlanFeature } from './usage.service.js';
import { auditEntry } from './audit.service.js';

/** Written in the transaction of the change it records, so it exists exactly when the change does. */
const auditIn = (session, entry) => AuditLog.create([auditEntry(entry)], { session });
import { computeGrants, effectivePolicy, isGranted, policyRevisionOf } from './grant.service.js';
import { assertGrantShape, validateManifest } from './manifest.service.js';
import { SUPPORTED_PROTOCOLS } from './signature.service.js';

/*
 * Connector registration and instance identity (docs/protocol/v2/01 sections 2–4).
 *
 * Registration is idempotent per (project, instanceKey): a retry, or a re-registration after a
 * manifest change, returns the same instance. Every binding decision is made inside one
 * transaction on fresh reads of the key and the instance, and every change to a key is a
 * conditional update on the state that decision read, so two racing registrations can never both
 * bind, and a key never gains more instances than its mode allows.
 */

const INSTANCE_KEY = /^[A-Za-z0-9_-]{22,64}$/;
const PROTOCOL_VERSION = /^\d{1,3}\.\d{1,3}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Codes and pointers only: v1 VALIDATION_ERROR sends its details as a list. */
const envelopeInvalid = (pointer, problem) => badRequest('VALIDATION_ERROR', 'The registration request is not valid', [{ pointer, problem }]);

/** The request envelope: {protocol: {supported}, instanceKey, manifest}, nothing else. */
export function parseRegistration(body) {
  if (!isObject(body)) throw envelopeInvalid('', 'type');
  for (const key of Object.keys(body)) if (!['protocol', 'instanceKey', 'manifest'].includes(key)) throw envelopeInvalid(`/${key}`, 'not_allowed');
  for (const key of ['protocol', 'instanceKey', 'manifest']) if (!(key in body)) throw envelopeInvalid(`/${key}`, 'required');
  const { protocol, instanceKey, manifest } = body;
  if (!isObject(protocol) || Object.keys(protocol).some((k) => k !== 'supported')) throw envelopeInvalid('/protocol', 'type');
  const { supported } = protocol;
  if (!Array.isArray(supported) || supported.length < 1 || supported.length > 10) throw envelopeInvalid('/protocol/supported', 'type');
  supported.forEach((v, n) => { if (typeof v !== 'string' || !PROTOCOL_VERSION.test(v)) throw envelopeInvalid(`/protocol/supported/${n}`, 'format'); });
  if (typeof instanceKey !== 'string' || !INSTANCE_KEY.test(instanceKey)) throw envelopeInvalid('/instanceKey', 'format');
  if (!isObject(manifest)) throw envelopeInvalid('/manifest', 'type');
  return { supported, instanceKey, manifest };
}

const mismatch = () => forbidden('This API key cannot act for this connector instance', 'INSTANCE_MISMATCH');
const revoked = () => forbidden('This connector instance was revoked', 'INSTANCE_REVOKED');
const keyConflict = () => conflict('INSTANCE_KEY_CONFLICT', 'This instance key is registered to another connector');
const keyUnusable = () => new AppError(401, 'CREDENTIAL_REVOKED', 'This API key was revoked');

const holds = (credential, instance) => (credential.instances || []).some((id) => id.equals(instance._id));

/**
 * POST /api/v2/connectors/register. `auth` comes from authenticateCredentialV2 with the register
 * form, so the signature, nonce, mode and scope are already checked.
 */
export async function register(auth, body, req) {
  const { supported, instanceKey, manifest } = parseRegistration(body);
  // The header names the key the signature covered; the body must name the same one.
  if (auth.instanceKey !== instanceKey) throw badRequest('INSTANCE_KEY_MISMATCH', 'The instance key in x-undo-instance does not match the request body');
  const protocol = SUPPORTED_PROTOCOLS.find((p) => supported.includes(p));
  if (!protocol || protocol !== auth.protocol) throw badRequest('PROTOCOL_UNSUPPORTED', 'This protocol version is not supported', { supported: [...SUPPORTED_PROTOCOLS] });
  validateManifest(manifest);
  const manifestJson = shared.jcs(manifest);
  const manifestDigest = shared.digests.manifest(manifest);

  // A duplicate-key error means a racing registration created the instance first and committed:
  // run again, and this registration then sees that instance and decides on it.
  let result;
  for (let attempt = 1; ; attempt += 1) {
    try {
      result = await inTransaction((session) => registerOnce({ auth, instanceKey, manifest, manifestJson, manifestDigest, protocol, session, req }));
      break;
    } catch (error) {
      if (error?.code === 11000 && attempt < 3) continue;
      throw error;
    }
  }
  return reconcileAfterRegistration(auth.project._id, result);
}

/*
 * Policy revision safety without a shared lock document. A policy change writes only the project and
 * its audit entry, and a single-instance registration writes nothing that a policy change writes, so
 * a registration may commit grants computed under a revision that a concurrent policy change has
 * just replaced. (A new multi-instance registration does write the project, see touchConnectorPolicy.) Three parts keep that from ever being enforced or lasting:
 *   1. requireGrant() refuses any grant whose revision is not the project's current one;
 *   2. after its commit, a registration re-reads the revision and recomputes its instance if it moved
 *      (catches a policy change that committed before the registration did);
 *   3. after its commit, a policy change recomputes every instance still below the new revision
 *      (catches a registration its transaction could not see).
 * Whichever commits second runs its check after both commits, so one of 2 and 3 always sees the
 * other. The deterministic tests drive both orders through test-hooks.js barriers.
 */
async function reconcileAfterRegistration(projectId, result) {
  for (let round = 0; round < 5; round += 1) {
    const project = await Project.findById(projectId).select('policyRevision').lean();
    if (policyRevisionOf(project) === result.policyRevision) return result;
    const fresh = await recomputeInstance(projectId, result.instanceId);
    if (!fresh) return result;
    result = { ...result, ...fresh };
  }
  logger.warn({ instance: result.instanceId }, 'Connector policy kept changing during registration; its grants stay refused until recomputed');
  return result;
}

/** Serializes a multi_instance decision with any connector policy change of the project (L1). */
export const touchConnectorPolicy = (projectId, session) => Project.updateOne({ _id: projectId }, { $inc: { connectorPolicyChecks: 1 } }, { session });

/** The policy block of a registration response. */
const responsePolicy = (project, policy) => ({
  excludedFields: [...(project.settings?.excludedFields || [])],
  heartbeatSeconds: policy.heartbeatSeconds,
  autoRetry: policy.restore.autoRetry,
  allowCrossInstance: policy.groups.allowCrossInstance,
});

/**
 * Recomputes one instance's grants (any status) from its stored manifest under the project's
 * current policy, in one transaction. A concurrent re-registration or recompute writes the same
 * documents, so the later writer conflicts and retries on fresh reads.
 */
export async function recomputeInstance(projectId, instancePublicId) {
  return inTransaction(async (session) => {
    const project = await Project.findById(projectId).session(session);
    const instance = await ConnectorInstance.findOne({ publicId: instancePublicId, project: projectId }).session(session);
    if (!project || !instance) return null;
    const policy = effectivePolicy(project);
    const policyRevision = policyRevisionOf(project);
    const manifest = shared.parseStrictJson(Buffer.from(instance.manifestJson, 'utf8'));
    const { granted, grantDigests, downgrades } = computeGrants(manifest, policy);
    for (const grant of Object.values(granted)) assertGrantShape(grant);
    await saveGrants({ project, instance, manifest, manifestDigest: instance.manifestDigest, granted, grantDigests, downgrades, policyRevision, session });
    await ConnectorInstance.updateOne({ _id: instance._id }, { $set: { policyRevision } }, { session });
    return { policyRevision, granted, grantDigests, downgrades, policy: responsePolicy(project, policy) };
  });
}

async function registerOnce({ auth, instanceKey, manifest, manifestJson, manifestDigest, protocol, session, req }) {
  const now = new Date();
  const project = await Project.findById(auth.project._id).session(session);
  const credential = await ApiCredential.findById(auth.credential._id).session(session);
  if (!credential || credential.status !== 'active' || (credential.expiresAt && credential.expiresAt <= now)) throw keyUnusable();
  const connectorId = manifest.connector.id;
  const policy = effectivePolicy(project);
  const policyRevision = policyRevisionOf(project);
  // Nothing shared is written here (see reconcileAfterRegistration); only a new multi-instance
  // registration touches the project, below.
  await hook('registrationAfterPolicyRead', { projectId: project._id, policyRevision });

  let instance = await ConnectorInstance.findOne({ project: project._id, instanceKey }).session(session);
  let event = 'connector.reregistered';
  if (instance) {
    if (instance.status === 'revoked') throw revoked();
    if (instance.connectorId !== connectorId) throw keyConflict();
    if (!holds(credential, instance)) {
      // Only a key created for this instance may join it: an instance key is not a secret.
      if (credential.mode !== 'single_instance' || credential.state !== 'pending' || !credential.bindTo?.equals(instance._id)) throw mismatch();
      await bindSingle(credential, instance, { session, clearRekey: true });
      event = 'credential.bound';
    }
  } else if (credential.mode === 'single_instance') {
    if (credential.state !== 'pending' || credential.replacedAt) throw mismatch();
    if (credential.bindTo) {
      // A lost instance key (D26): only a rekey key may give an existing instance a new one.
      if (!credential.rekey) throw mismatch();
      instance = await ConnectorInstance.findOne({ _id: credential.bindTo, project: project._id }).session(session);
      if (!instance) throw mismatch();
      if (instance.status === 'revoked') throw revoked();
      if (instance.connectorId !== connectorId) throw keyConflict();
      const rekeyed = await ConnectorInstance.updateOne({ _id: instance._id, status: 'active' }, { $set: { instanceKey, rekeyedAt: now } }, { session });
      if (rekeyed.matchedCount !== 1) throw mismatch();
      instance.instanceKey = instanceKey;
      await bindSingle(credential, instance, { session, clearRekey: true, requireRekey: true });
      event = 'credential.rekeyed';
    } else {
      instance = await createInstance({ project, instanceKey, manifest, manifestJson, manifestDigest, protocol, policyRevision, now, session });
      await bindSingle(credential, instance, { session });
      event = 'connector.registered';
    }
  } else if (credential.mode === 'multi_instance') {
    if (credential.replacedAt) throw mismatch();
    if (!policy.credentials.allowMultiInstance) throw forbidden('This project no longer allows multi-instance keys', 'POLICY_VIOLATION');
    // Re-checked here, in this transaction's snapshot: a plan downgrade stops new instances too.
    await assertPlanFeature(project.organization, 'multiInstanceCredentials', 'Multi-instance connector keys', { session });
    // A write the policy change also makes: if the policy changed after this transaction read it, one
    // of the two retries, so a new instance is never added under a policy that turned it off. Only
    // new multi-instance registrations pay for this. Plan changes conflict on the key written below
    // (entitlement.service.js).
    await touchConnectorPolicy(project._id, session);
    if (!(credential.connectorIds || []).includes(connectorId)) throw forbidden('This API key may not register this connector', 'POLICY_VIOLATION');
    instance = await createInstance({ project, instanceKey, manifest, manifestJson, manifestDigest, protocol, policyRevision, now, session });
    // Atomic cap: the update matches only while fewer than instanceLimit instances are held.
    const limit = credential.instanceLimit;
    const added = await ApiCredential.updateOne(
      { _id: credential._id, status: 'active', mode: 'multi_instance', replacedAt: { $exists: false }, [`instances.${limit - 1}`]: { $exists: false } },
      { $addToSet: { instances: instance._id } }, { session },
    );
    if (added.matchedCount !== 1) throw forbidden('This API key has reached its instance limit', 'INSTANCE_LIMIT_REACHED');
    event = 'connector.registered';
  } else {
    // A legacy key never gets here: authentication refused it. Fail closed anyway.
    throw forbidden('This API key cannot be used for this request', 'CREDENTIAL_MODE_NOT_ALLOWED');
  }

  const { granted, grantDigests, downgrades } = computeGrants(manifest, policy);
  for (const grant of Object.values(granted)) assertGrantShape(grant);
  await saveGrants({ project, instance, manifest, manifestDigest, granted, grantDigests, downgrades, policyRevision, session });
  if (event !== 'connector.registered') {
    await ConnectorInstance.updateOne({ _id: instance._id }, {
      $set: {
        manifestJson, manifestDigest, policyRevision, connectorVersion: manifest.connector.version, runtime: manifest.connector.runtime,
        displayName: manifest.connector.displayName, lastRegisteredAt: now, protocol,
      },
      $inc: { registrations: 1 },
    }, { session });
  }
  const fresh = await ApiCredential.findById(credential._id).session(session);
  await auditIn(session, {
    category: 'security', action: event, actor: { credential: credential._id, label: credential.name }, project: project._id, target: instance.publicId,
    details: { connectorId, manifestDigest, policyRevision, downgrades: downgrades.length }, req,
  });

  return {
    instanceId: instance.publicId,
    protocol,
    manifestDigest,
    policyRevision,
    granted,
    grantDigests,
    downgrades,
    credential: { mode: fresh.mode, state: fresh.state },
    policy: responsePolicy(project, policy),
    // Only what this server implements today. Capture, snapshots and restores arrive in later milestones.
    server: { features: [] },
  };
}

async function createInstance({ project, instanceKey, manifest, manifestJson, manifestDigest, protocol, policyRevision, now, session }) {
  const [instance] = await ConnectorInstance.create([{
    project: project._id, instanceKey, connectorId: manifest.connector.id, connectorVersion: manifest.connector.version,
    runtime: manifest.connector.runtime, displayName: manifest.connector.displayName, protocol, manifestJson, manifestDigest,
    policyRevision, registeredAt: now, lastRegisteredAt: now,
  }], { session });
  return instance;
}

/** pending -> bound, only from the state the decision read. A racing registration gets INSTANCE_MISMATCH. */
async function bindSingle(credential, instance, { session, clearRekey = false, requireRekey = false }) {
  const filter = {
    _id: credential._id, status: 'active', mode: 'single_instance', state: 'pending', replacedAt: { $exists: false },
    ...(credential.bindTo ? { bindTo: credential.bindTo } : { bindTo: { $exists: false } }),
    ...(requireRekey ? { rekey: true } : {}),
  };
  const update = { $set: { state: 'bound', instances: [instance._id], bindTo: instance._id }, ...(clearRekey ? { $unset: { rekey: '' } } : {}) };
  const result = await ApiCredential.updateOne(filter, update, { session });
  if (result.matchedCount !== 1) throw mismatch();
}

/**
 * Stores each resource's declaration and grant. A resource dropped from the manifest is kept as
 * `removed` with nothing granted, so approvals bound to its old grant digest can no longer match.
 */
async function saveGrants({ project, instance, manifest, manifestDigest, granted, grantDigests, downgrades, policyRevision, session }) {
  const names = manifest.resources.map((r) => r.name);
  for (const resource of manifest.resources) {
    await ConnectorResource.updateOne(
      { project: project._id, instance: instance._id, resource: resource.name },
      {
        $set: {
          status: 'active', label: resource.label, declaredJson: shared.jcs(resource), granted: granted[resource.name], grantDigest: grantDigests[resource.name],
          downgrades: downgrades.filter((d) => d.resource === resource.name).map((d) => ({ capability: d.capability, reason: d.reason })),
          policyRevision, manifestDigest,
        },
      },
      { upsert: true, session },
    );
  }
  await ConnectorResource.updateMany(
    { instance: instance._id, resource: { $nin: names }, status: 'active' },
    { $set: { status: 'removed', granted: null, grantDigest: null, downgrades: [], policyRevision, manifestDigest } },
    { session },
  );
}

/**
 * What an instance holds now: GET /api/v2/connectors/self. Grants below the project's policy
 * revision (a repair that did not run) are recomputed first, so the instance never sees stale grants
 * presented as current.
 */
export async function instanceGrants(instance) {
  const project = await Project.findById(instance.project).select('policyRevision').lean();
  if (instance.policyRevision !== policyRevisionOf(project)) {
    await recomputeInstance(instance.project, instance.publicId);
    instance = await ConnectorInstance.findById(instance._id);
  }
  const rows = await ConnectorResource.find({ instance: instance._id, status: 'active' }).sort({ resource: 1 }).lean();
  return {
    instanceId: instance.publicId, protocol: instance.protocol, manifestDigest: instance.manifestDigest, policyRevision: instance.policyRevision,
    granted: Object.fromEntries(rows.map((r) => [r.resource, r.granted])),
    grantDigests: Object.fromEntries(rows.map((r) => [r.resource, r.grantDigest])),
  };
}

/**
 * The grant of one resource of one instance, for server-side enforcement on v2 routes. Null when
 * the instance does not declare the resource or it was removed: callers refuse with
 * CAPABILITY_NOT_GRANTED. Resources of other instances, and v1 Integration rows, are never
 * consulted: each instance has its own namespace.
 */
export async function grantFor(instance, resource) {
  const row = await ConnectorResource.findOne({ instance: instance._id, resource, status: 'active' }).lean();
  return row ? { grant: row.granted, grantDigest: row.grantDigest, policyRevision: row.policyRevision } : null;
}

/**
 * The enforcement point for every v2 route that acts on a resource: refuses unless this instance's
 * stored grant includes `capability`. Returns the grant, so the caller can also ask isTrusted()
 * before treating anything as tested.
 */
export async function requireGrant(instance, resource, capability) {
  if (instance.status !== 'active') throw revoked();
  const found = await grantFor(instance, resource);
  if (!found || !isGranted(found.grant, capability)) {
    throw forbidden('This connector instance was not granted this capability for this resource', 'CAPABILITY_NOT_GRANTED');
  }
  // A grant computed under a replaced policy is never enforced, whatever it says (04 section 10).
  const project = await Project.findById(instance.project).select('policyRevision').lean();
  if (found.policyRevision !== policyRevisionOf(project)) {
    // A repair that did not run (a failed sweep): try once, then decide on the recomputed grant.
    // Use only requireGrant() on v2 routes, never grantFor(), which does not check the revision.
    try {
      await recomputeInstance(instance.project, instance.publicId);
    } catch (err) {
      logger.error({ err, instance: instance.publicId }, 'Could not recompute stale connector grants; refusing');
    }
    const again = await grantFor(instance, resource);
    const current = await Project.findById(instance.project).select('policyRevision').lean();
    if (again && again.policyRevision === policyRevisionOf(current) && isGranted(again.grant, capability)) return again;
    if (again && again.policyRevision === policyRevisionOf(current)) {
      throw forbidden('This connector instance was not granted this capability for this resource', 'CAPABILITY_NOT_GRANTED');
    }
    throw forbidden('This connector instance\'s grants predate the current connector policy. Register again', 'CAPABILITY_NOT_GRANTED');
  }
  return found;
}

// ------------------------------------------------------------ dashboard

export const serializeInstance = (instance, { resources = [], credentials = [] } = {}) => ({
  id: instance.publicId,
  connectorId: instance.connectorId,
  connectorVersion: instance.connectorVersion,
  displayName: instance.displayName || null,
  runtime: instance.runtime ? { language: instance.runtime.language, name: instance.runtime.name, version: instance.runtime.version } : null,
  protocol: instance.protocol,
  status: instance.status,
  // 08: an instance whose keys were all revoked stays, with health no_credential.
  credential: credentials.length ? 'ok' : 'no_credential',
  manifestDigest: instance.manifestDigest,
  policyRevision: instance.policyRevision,
  registrations: instance.registrations,
  registeredAt: instance.registeredAt,
  lastRegisteredAt: instance.lastRegisteredAt,
  revokedAt: instance.revokedAt || null,
  rekeyedAt: instance.rekeyedAt || null,
  resources: resources.map((r) => ({
    resource: r.resource, label: r.label || null, status: r.status, granted: r.granted, grantDigest: r.grantDigest,
    downgrades: r.downgrades.map((d) => ({ capability: d.capability, reason: d.reason })), policyRevision: r.policyRevision,
  })),
});

export async function listInstances(project) {
  const instances = await ConnectorInstance.find({ project: project._id }).sort({ registeredAt: -1 }).lean();
  const ids = instances.map((i) => i._id);
  const [resources, credentials] = await Promise.all([
    ConnectorResource.find({ instance: { $in: ids } }).sort({ resource: 1 }).lean(),
    ApiCredential.find({ project: project._id, instances: { $in: ids }, status: 'active', $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).select('publicId instances').lean(),
  ]);
  return instances.map((i) => serializeInstance(i, {
    resources: resources.filter((r) => r.instance.equals(i._id)),
    credentials: credentials.filter((c) => c.instances.some((id) => id.equals(i._id))),
  }));
}

/**
 * Revoking an instance removes it from every key's set; its instance key is refused with
 * INSTANCE_REVOKED until it is restored (01 section 4.2). Restoring does not give it back to any key:
 * an owner creates a key with bindTo for it.
 */
export async function setInstanceStatus(project, instanceId, status, { auth, req }) {
  const now = new Date();
  const instance = await inTransaction(async (session) => {
    const found = await ConnectorInstance.findOneAndUpdate(
      { publicId: instanceId, project: project._id, status: status === 'revoked' ? 'active' : 'revoked' },
      status === 'revoked' ? { $set: { status, revokedAt: now } } : { $set: { status }, $unset: { revokedAt: '' } },
      { returnDocument: 'after', session },
    );
    if (!found) return null;
    let revokedKeys = 0;
    if (status === 'revoked') {
      await ApiCredential.updateMany({ project: project._id, instances: found._id }, { $pull: { instances: found._id } }, { session });
      // A key still waiting to bind this instance (bindTo, a rekey in particular) would otherwise bind
      // it after a restore. It answered nothing yet, so it is revoked with the instance.
      revokedKeys = (await ApiCredential.updateMany(
        { project: project._id, bindTo: found._id, state: 'pending', status: 'active' },
        { $set: { status: 'revoked', revokedAt: now }, $unset: { rekey: '' } },
        { session },
      )).modifiedCount;
    }
    await auditIn(session, {
      category: 'security', action: status === 'revoked' ? 'connector.instance_revoked' : 'connector.instance_restored', auth, project: project._id, target: found.publicId, req,
      ...(status === 'revoked' ? { details: { revokedPendingKeys: revokedKeys } } : {}),
    });
    if (status === 'revoked') await hook('instanceRevokeAfterAudit', { instanceId: found.publicId });
    return found;
  });
  if (!instance) throw notFound(status === 'revoked' ? 'Active connector instance' : 'Revoked connector instance');
  // A restored instance gets grants under the current policy before any key can use it again.
  if (status === 'active') {
    try {
      await recomputeInstance(project._id, instance.publicId);
    } catch (err) {
      logger.error({ err, instance: instance.publicId }, 'Could not recompute grants of a restored connector instance; they stay refused until recomputed');
    }
  }
  return (await listInstances(project)).find((i) => i.id === instance.publicId);
}

// ------------------------------------------------------------ policy

export const serializePolicy = (project) => ({ ...effectivePolicy(project), revision: policyRevisionOf(project) });

/**
 * Changes the connector policy and raises policyRevision in the same update, then recomputes every
 * instance's grants (revoked ones too) from its stored manifest under the new revision, so
 * enforcement always uses declared ∩ current policy (04 section 10).
 */
export async function updatePolicy(project, change, { auth, req }) {
  const set = {};
  const put = (path, value) => { if (value !== undefined) set[`connectorPolicy.${path}`] = value; };
  put('restore.maxLevel', change.restore?.maxLevel);
  put('restore.allowCheckedWrite', change.restore?.allowCheckedWrite);
  put('restore.allowRecreate', change.restore?.allowRecreate);
  put('restore.autoRetry', change.restore?.autoRetry);
  put('capture.allowedModes', change.capture?.allowedModes);
  put('credentials.allowMultiInstance', change.credentials?.allowMultiInstance);
  put('groups.allowCrossInstance', change.groups?.allowCrossInstance);
  put('heartbeatSeconds', change.heartbeatSeconds);
  if (!Object.keys(set).length) throw badRequest('VALIDATION_ERROR', 'Nothing to change', [{ pointer: '', problem: 'empty' }]);
  const updated = await inTransaction(async (session) => {
    // One update: the policy and its revision can never be seen apart. A missing revision counts as 1.
    const after = await Project.collection.findOneAndUpdate(
      { _id: project._id, deletedAt: null },
      [{ $set: { ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k, { $literal: v }])), policyRevision: { $add: [{ $ifNull: ['$policyRevision', 1] }, 1] } } }],
      { returnDocument: 'after', session },
    );
    if (!after) throw notFound('Project');
    const revision = policyRevisionOf(after);
    // Only the policy, its revision and the audit entry: the transaction stays small whatever the
    // number of instances and resources. From this commit on, requireGrant() refuses every grant of
    // an older revision, and the sweep below recomputes them one instance per transaction.
    await auditIn(session, { category: 'security', action: 'connector.policy_changed', auth, project: project._id, details: { revision, changed: Object.keys(set).map((k) => k.slice('connectorPolicy.'.length)) }, req });
    await hook('policyBeforeCommit', { projectId: project._id, revision });
    return after;
  });
  // Part 3 of reconcileAfterRegistration's scheme: every instance below the new revision, revoked ones
  // included and those created by a registration this transaction could not see, is recomputed in
  // its own transaction. The policy change is committed whatever happens here, so a failure is
  // logged and left fail-closed (requireGrant refuses, /self and the next registration repair).
  await sweepStaleInstances(project._id, policyRevisionOf(updated));
  return serializePolicy(updated);
}

/** Recomputes every instance of the project whose grants are below `revision`. Best effort, logged. */
async function sweepStaleInstances(projectId, revision) {
  const stale = await ConnectorInstance.find({ project: projectId, policyRevision: { $lt: revision } }).select('publicId').lean();
  for (const { publicId } of stale) {
    try {
      await recomputeInstance(projectId, publicId);
    } catch (err) {
      logger.error({ err, instance: publicId, revision }, 'Could not recompute connector grants after a policy change; requireGrant and /self retry, and refuse until it succeeds');
    }
  }
}
