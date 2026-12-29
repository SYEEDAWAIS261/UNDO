import {
  ApiCredential, AuditLog, DetectionRule, Event, Incident, Integration, Organization, Project, ProjectMember, RecoveryRequest, ResourceState, WebhookEndpoint,
} from '../models/index.js';
import { inTransaction } from '../config/database.js';
import { enqueue } from '../jobs/queue.js';
import { encryptSecret, randomId } from '../utils/crypto.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../utils/errors.js';
import { administeredOrganizations, projectOwnerIds } from './access.service.js';
import { audit, auditEntry } from './audit.service.js';
import { connectionStatus } from './connection.service.js';
import { DEFAULT_RULES } from './detection.service.js';
import { notify } from './notification.service.js';
import { assertPlanFeature, assertPlanLimit, organizationPlan } from './usage.service.js';
import shared from '@undo/shared';
import { effectiveScopes, isLegacyCredential } from './scope.service.js';
import { requireFreshStepUp } from './two-factor.service.js';

const PURGE_AFTER_DAYS = 30;

export const serializeProject = (p, role) => ({
  id: p.publicId, name: p.name, description: p.description, environment: p.environment, integrationType: p.integrationType,
  status: p.status, connectionStatus: connectionStatus(p), connection: p.connection || {},
  settings: {
    retentionDays: p.settings.retentionDays, excludedFields: p.settings.excludedFields,
    approval: p.settings.recovery.approval, allowApiApproval: p.settings.recovery.allowApiApproval,
    requireStepUpForApproval: Boolean(p.settings.recovery.requireStepUpForApproval),
  },
  role, isDemo: p.isDemo, createdAt: p.createdAt,
});

export async function createProject(auth, input, req) {
  if (!auth.user.emailVerifiedAt) throw forbidden('Confirm your email address before creating a project', 'EMAIL_NOT_VERIFIED');
  const organizations = await administeredOrganizations(auth.user._id);
  const organization = input.organizationId
    ? organizations.find((o) => o.publicId === input.organizationId)
    : organizations.find((o) => String(o.owner) === String(auth.user._id)) || organizations[0];
  if (!organization) throw notFound('Organization');
  if (input.idempotencyKey) {
    const earlier = await Project.findOne({ createdBy: auth.user._id, idempotencyKey: input.idempotencyKey });
    if (earlier) return createdAgain(earlier, auth, input, organization, organizations, req);
  }
  const plan = await organizationPlan(organization._id);
  let made;
  try {
    // The project, its rules, its audit entry and its first API key are saved together: a creation
    // that is confirmed late is complete, and one that was not saved left nothing behind.
    made = await inTransaction(async (session) => {
      // Writing to the organization makes simultaneous requests wait for each other.
      await Organization.updateOne({ _id: organization._id }, { $inc: { revision: 1 } }, { session });
      const existing = await Project.countDocuments({ organization: organization._id, deletedAt: null }).session(session);
      await assertPlanLimit(organization._id, 'projects', existing, existing === 1 ? 'project' : 'projects');
      const issue = randomId(24);
      const [created] = await Project.create([{
        organization: organization._id, createdBy: auth.user._id,
        name: input.name, description: input.description, environment: input.environment, integrationType: input.integrationType,
        settings: { retentionDays: Math.min(plan.limits.retentionDays ?? 365, 365) },
        firstKey: { issue }, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      }], { session });
      await DetectionRule.insertMany(DEFAULT_RULES.slice(0, plan.limits.detectionRules ?? undefined).map((r) => ({ ...r, project: created._id })), { session });
      await AuditLog.create([auditEntry({ action: 'project.created', auth, project: created._id, organization: organization._id, target: created.publicId, req })], { session });
      // Everything a developer's own backend uses, except approving restores, which needs a key made for it.
      const credential = await createCredential(created, { name: 'Default key', createdBy: auth.user._id, scopes: shared.SCOPE_PRESETS.developer, session });
      await Project.updateOne({ _id: created._id }, { $set: { 'firstKey.credentialId': credential.id } }, { session });
      return { project: created, credential, issue };
    });
  } catch (error) {
    // The same key sent twice at once: the second waits for the first, then fails on the key's unique
    // index, or earlier on the plan limit, which now counts the first one's project. Either way the
    // first one's project is the answer. Nothing else is: an unconfirmed commit of this request stays
    // 503 (a project known only on the primary is not reported as made), and other refusals stand.
    if (!input.idempotencyKey || !(error.code === 11000 || error.code === 'PLAN_LIMIT_REACHED')) throw error;
    const earlier = await Project.findOne({ createdBy: auth.user._id, idempotencyKey: input.idempotencyKey });
    if (!earlier) throw error;
    return createdAgain(earlier, auth, input, organization, organizations, req);
  }
  return { project: serializeProject(made.project, 'owner'), ...await deliverFirstKey(made.project, made.issue, made.credential) };
}

/**
 * What an answer may carry of the first key. Its secret goes out only once the mark saying so is
 * confirmed, and only if no other attempt replaced it meanwhile. When that mark was saved but not
 * confirmed, the request ends with 503 and the secret is not shown; asked again, it is not shown
 * either, since it may count as shown. The person then makes a new key.
 */
async function deliverFirstKey(project, issue, credential) {
  const marked = await Project.findOneAndUpdate(
    { _id: project._id, 'firstKey.issue': issue, 'firstKey.deliveredAt': null },
    { $set: { 'firstKey.deliveredAt': new Date() } },
    { projection: { _id: 1 } },
  );
  return marked ? { credential } : { credential: null, firstKey: 'SHOWN_BEFORE' };
}

/**
 * The first key again, for a creation sent again. A secret is never shown twice: when the first
 * one was never put in an answer and the key was never used, the key gets a new secret (the old
 * one, never seen, stops working), written with its audit entry. Otherwise no secret is returned.
 */
async function firstKeyAgain(project, auth, req) {
  const first = project.firstKey;
  if (!first?.credentialId) return { credential: null, firstKey: 'UNAVAILABLE' };
  if (first.deliveredAt) return { credential: null, firstKey: 'SHOWN_BEFORE' };
  const issue = randomId(24);
  const credential = await inTransaction(async (session) => {
    const taken = await Project.updateOne(
      { _id: project._id, 'firstKey.issue': first.issue, 'firstKey.deliveredAt': null },
      { $set: { 'firstKey.issue': issue } }, { session },
    );
    if (!taken.modifiedCount) return 'SHOWN_BEFORE';
    const key = await ApiCredential.findOne({ project: project._id, publicId: first.credentialId }).select('+secretEncrypted').session(session);
    if (!key || key.status !== 'active') return 'UNAVAILABLE';
    if (key.lastUsedAt) return 'SHOWN_BEFORE';
    const secretKey = newSecret();
    key.secretEncrypted = encryptSecret(secretKey, key.publicId);
    key.secretLast4 = secretKey.slice(-4);
    await key.save({ session });
    await AuditLog.create([auditEntry({ category: 'security', action: 'credential.reissued', auth, project: project._id, target: key.publicId, req })], { session });
    return { ...serializeCredential(key), secretKey, projectId: project.publicId };
  });
  if (typeof credential === 'string') return { credential: null, firstKey: credential };
  return deliverFirstKey(project, issue, credential);
}

/**
 * A creation sent again with its idempotency key. The key belongs to the person who made it, and
 * means the same project only: any other creation value, or a project since deleted, is refused.
 */
async function createdAgain(earlier, auth, input, organization, organizations, req) {
  if (!organizations.some((o) => String(o._id) === String(earlier.organization))) throw notFound('Organization');
  // Every value a creation is made from, as stored (the validator trims and fills in defaults). Without
  // organizationId the first one chose the person's default organization, which can change between
  // the two: the organization it chose then (still theirs, checked above) is the same request.
  const sameOrganization = !input.organizationId || String(earlier.organization) === String(organization._id);
  const same = sameOrganization && earlier.name === input.name
    && (earlier.description || '') === (input.description || '')
    && earlier.environment === input.environment && earlier.integrationType === input.integrationType;
  if (!same || earlier.deletedAt) {
    throw conflict('IDEMPOTENCY_KEY_REUSED', earlier.deletedAt
      ? 'This idempotency key belongs to a project that was deleted. Use a new key'
      : 'This idempotency key was already used for a project with other details. Use a new key');
  }
  return { project: serializeProject(earlier, 'owner'), ...await firstKeyAgain(earlier, auth, req), duplicate: true };
}

const settingNeedsTwoFactor = () => conflict('TWO_FACTOR_NOT_ENABLED', 'This needs two-factor authentication. Turn it on under Account security first');

/**
 * Changes that need a fresh step-up: switching the approval step-up on or off, and, while it is on,
 * opening API approval. Without the second, a stolen session could approve through an API key
 * instead of a person. Sending a value that is already set changes nothing and needs nothing.
 */
function stepUpNeededFor(project, input) {
  const policy = project.settings.recovery;
  const required = Boolean(policy.requireStepUpForApproval);
  const toggling = input.requireStepUpForApproval !== undefined && input.requireStepUpForApproval !== required;
  const openingApi = input.allowApiApproval === true && !policy.allowApiApproval;
  return toggling || (openingApi && (required || input.requireStepUpForApproval === true));
}

/** While approvers must step up, a key that may approve restores is made only after a fresh step-up. */
async function assertKeyMayApprove(project, scopes, auth) {
  if (project.settings.recovery.requireStepUpForApproval && scopes.includes('restores:approve')) {
    await requireFreshStepUp(auth, { noTwoFactor: settingNeedsTwoFactor });
  }
}

/**
 * Sets excludedFields and, in the same atomic update, adds every entry it had until now to
 * historicalExcludedFields. The expressions of one $set stage read the document as it was before
 * the stage, so concurrent updates cannot lose an entry, and nothing else ever writes that list.
 */
export function replaceExcludedFields(projectId, excludedFields) {
  return Project.collection.updateOne({ _id: projectId }, [{
    $set: {
      'settings.historicalExcludedFields': { $setUnion: [{ $ifNull: ['$settings.historicalExcludedFields', []] }, { $ifNull: ['$settings.excludedFields', []] }] },
      'settings.excludedFields': { $literal: excludedFields },
    },
  }]);
}

export async function updateProject(project, input, { auth, req }) {
  if (input.retentionDays !== undefined) {
    const plan = await organizationPlan(project.organization);
    const max = plan.limits.retentionDays;
    if (max !== null && input.retentionDays > max) throw badRequest('RETENTION_TOO_LONG', `The ${plan.name} plan keeps history for up to ${max} days`);
  }
  if (input.approval === 'two_person') await assertPlanFeature(project.organization, 'twoPersonApproval', 'Two-person approval');
  if (stepUpNeededFor(project, input)) await requireFreshStepUp(auth, { noTwoFactor: settingNeedsTwoFactor });

  for (const key of ['name', 'description', 'environment', 'integrationType']) if (input[key] !== undefined) project[key] = input[key];
  if (input.retentionDays !== undefined) project.settings.retentionDays = input.retentionDays;
  for (const key of ['approval', 'allowApiApproval', 'requireStepUpForApproval']) if (input[key] !== undefined) project.settings.recovery[key] = input[key];
  await project.save();
  if (input.excludedFields !== undefined) {
    await replaceExcludedFields(project._id, input.excludedFields);
    const fresh = await Project.findById(project._id).select('settings.excludedFields').lean();
    project.settings.excludedFields = fresh.settings.excludedFields;
    await enqueue('privacy.scrub', { project: String(project._id) });
  }
  await audit({ action: 'project.updated', auth, project: project._id, target: project.publicId, details: { changed: Object.keys(input) }, req });
  return project;
}

/**
 * Creates a detection rule within the plan's limit. Raising the project's revision inside the
 * transaction makes simultaneous requests conflict, so MongoDB retries all but one and each retry
 * counts the rules the others created. On a server without transactions the race remains.
 */
export async function createRule(project, input) {
  return inTransaction(async (session) => {
    await Project.updateOne({ _id: project._id }, { $inc: { revision: 1 } }, { session });
    const existing = await DetectionRule.countDocuments({ project: project._id }).session(session);
    await assertPlanLimit(project.organization, 'detectionRules', existing, 'detection rules per project');
    const [created] = await DetectionRule.create([{ ...input, project: project._id }], { session });
    return created;
  });
}

/** Access ends immediately. The data is purged by the retention job after 30 days. */
export async function deleteProject(project, { auth, req }) {
  const now = new Date();
  await Project.updateOne({ _id: project._id }, { deletedAt: now, purgeAfter: new Date(now.getTime() + PURGE_AFTER_DAYS * 86400_000) });
  await ApiCredential.updateMany({ project: project._id, status: 'active' }, { status: 'revoked', revokedAt: now });
  await RecoveryRequest.updateMany(
    { project: project._id, status: { $in: ['PENDING_APPROVAL', 'QUEUED'] } },
    { $set: { status: 'CANCELLED', finishedAt: now }, $unset: { activeKey: '' } },
  );
  await audit({ action: 'project.deleted', auth, project: project._id, target: project.publicId, req });
}

export async function projectStats(project) {
  const scope = { project: project._id };
  const [events, records, incidents, recoveries, integrations, webhook, storage] = await Promise.all([
    Event.countDocuments({ ...scope, status: 'COMMITTED' }),
    ResourceState.countDocuments(scope),
    Incident.countDocuments({ ...scope, status: { $in: ['open', 'acknowledged', 'investigating'] } }),
    RecoveryRequest.countDocuments({ ...scope, status: 'SUCCEEDED' }),
    Integration.countDocuments({ ...scope, enabled: true }),
    WebhookEndpoint.exists(scope),
    Event.aggregate([{ $match: scope }, { $group: { _id: null, bytes: { $sum: '$sizeBytes' } } }]),
  ]);
  return { events, records, activeIncidents: incidents, recoveries, integrations, hasWebhook: Boolean(webhook), storageBytes: storage[0]?.bytes || 0 };
}

export async function projectOrganization(project) {
  const org = await Organization.findById(project.organization).lean();
  return org && { id: org.publicId, name: org.name };
}

// ------------------------------------------------------------- credentials

export const serializeCredential = (c) => ({
  id: c.publicId, name: c.name, publicKey: c.publicKey, secretLast4: c.secretLast4,
  status: c.status === 'active' && c.expiresAt && c.expiresAt <= new Date() ? 'expired' : c.status,
  expiresAt: c.expiresAt || null, lastUsedAt: c.lastUsedAt || null, useCount: c.useCount,
  createdAt: c.createdAt, revokedAt: c.revokedAt || null, rotatedFrom: c.rotatedFrom || null,
  scopes: effectiveScopes(c), legacy: isLegacyCredential(c),
  lastDenied: c.lastDenied?.at ? { scope: c.lastDenied.scope, route: c.lastDenied.route, at: c.lastDenied.at } : null,
});

/**
 * The secret is part of this return value only. It cannot be read back later.
 * `scopes` is required: every key made from now on carries an explicit list.
 */
const newSecret = () => `undo_sk_${randomId(40)}`;

export async function createCredential(project, { name, expiresAt, createdBy, rotatedFrom, scopes, session = null }) {
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !shared.SCOPES.includes(s))) throw new TypeError('createCredential needs a list of known scopes');
  const secretKey = newSecret();
  const credential = new ApiCredential({
    project: project._id, name, expiresAt, createdBy, rotatedFrom, publicKey: `undo_pk_${randomId(24)}`, secretLast4: secretKey.slice(-4),
    scopes: shared.SCOPES.filter((s) => scopes.includes(s)),
  });
  credential.secretEncrypted = encryptSecret(secretKey, credential.publicId);
  await credential.save({ session });
  return { ...serializeCredential(credential), secretKey, projectId: project.publicId };
}

const MAX_ACTIVE_KEYS = 10;

export async function addCredential(project, input, { auth, req }) {
  if (await ApiCredential.countDocuments({ project: project._id, status: 'active' }) >= MAX_ACTIVE_KEYS) {
    throw conflict('TOO_MANY_KEYS', `A project can have ${MAX_ACTIVE_KEYS} active keys. Revoke one first`);
  }
  // Without a choice, a new key gets the smallest useful set: recording changes and applying restores.
  const scopes = input.scopes || shared.SCOPE_PRESETS.connector;
  await assertKeyMayApprove(project, scopes, auth);
  const created = await createCredential(project, { ...input, scopes, createdBy: auth.user._id });
  await credentialChanged(project, 'credential.created', `New API key "${created.name}"`, created.id, { auth, req, details: { scopes: created.scopes } });
  return created;
}

/**
 * Creates a replacement key. The old one keeps working for `graceMinutes`, so applications can be
 * updated without downtime. Zero stops it immediately.
 */
export async function rotateCredential(project, { credentialId, graceMinutes, scopes }, { auth, req }) {
  const old = await ApiCredential.findOne({ publicId: credentialId, project: project._id });
  if (!old) throw notFound('API key');
  if (old.status !== 'active') throw conflict('CREDENTIAL_REVOKED', 'This key is already revoked');
  // A replacement keeps the old key's scopes or fewer, never more. A key from before scopes holds all
  // of them, so its replacement can keep all of them, now as an explicit list.
  const held = effectiveScopes(old);
  const added = (scopes || held).filter((s) => !held.includes(s));
  if (added.length) {
    throw unprocessable('SCOPE_WIDENING', `A replacement key can keep or drop permissions, never add them. The old key does not have: ${added.join(', ')}. Create a new key instead`, { added });
  }
  await assertKeyMayApprove(project, scopes || held, auth);
  const created = await createCredential(project, { name: old.name, createdBy: auth.user._id, rotatedFrom: old.publicId, scopes: scopes || held });
  if (graceMinutes > 0) {
    const end = new Date(Date.now() + graceMinutes * 60_000);
    if (!old.expiresAt || old.expiresAt > end) old.expiresAt = end;
  } else {
    old.status = 'revoked';
    old.revokedAt = new Date();
  }
  await old.save();
  await credentialChanged(project, 'credential.rotated', `API key "${old.name}" was rotated`, old.publicId, { auth, req, details: { scopes: created.scopes, previousScopes: held, replacement: created.id } });
  return { credential: created, previous: serializeCredential(old) };
}

export async function revokeCredential(project, credentialId, { auth, req }) {
  const credential = await ApiCredential.findOneAndUpdate(
    { publicId: credentialId, project: project._id, status: 'active' }, { status: 'revoked', revokedAt: new Date() }, { returnDocument: 'after' },
  );
  if (!credential) throw notFound('Active API key');
  await credentialChanged(project, 'credential.revoked', `API key "${credential.name}" was revoked`, credential.publicId, { auth, req });
  return serializeCredential(credential);
}

async function credentialChanged(project, action, title, target, { auth, req, details }) {
  await audit({ category: 'security', action, auth, project: project._id, target, details, req });
  await notify({
    users: await projectOwnerIds(project), project, type: 'credential.changed', title: `${title} in ${project.name}`,
    body: `Changed by ${auth.user.name}.`, link: `/app/projects/${project.publicId}/credentials`,
  });
}

export const listMembers = (project) => ProjectMember.find({ project: project._id }).populate('user').sort({ createdAt: 1 });
