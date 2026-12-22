import shared from '@undo/shared';
import { Event, Incident, Integration, Project, RecoveryRequest, User } from '../models/index.js';
import { inTransaction } from '../config/database.js';
import { enqueue } from '../jobs/queue.js';
import { newToken, publicId } from '../utils/crypto.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { AppError, conflict, forbidden, unprocessable } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { can, projectOwnerIds } from './access.service.js';
import { commitEvent } from './event.service.js';
import { notify } from './notification.service.js';
import { describeDestination, planRecovery } from './recovery-plan.service.js';
import { assertPlanFeature } from './usage.service.js';
import { getState, sameValue, valueAt } from './state.service.js';
import { hasScope, insufficientScope } from './scope.service.js';
import { requireFreshStepUp, stepUpFreshUntil } from './two-factor.service.js';

const { canonicalJson, diff, isEqual } = shared;
const APPROVAL_DAYS = 7;
const PICKUP_HOURS = 24;
const LEASE_MS = 60_000;
const SILENT_AFTER_MS = 3600_000;
/** Retries after 2, 4, 8 ... 128 seconds: about four minutes, enough for a deployment. */
const DELIVERY_ATTEMPTS = 8;

const activeKeyFor = (e) => shared.sha256Hex(canonicalJson([String(e.project), e.resource, e.resourceId]));
const personFrom = (auth) => (auth.type === 'user'
  ? { user: auth.user._id, name: auth.user.name }
  : { credential: auth.credential._id, name: `API key "${auth.credential.name}"` });
const link = (r) => `/app/recovery/${r.publicId}`;
const describe = (r) => `${r.resource} ${r.resourceLabel || r.resourceId}`;

// ------------------------------------------------------------------ request

/**
 * Creates a restore request. The plan is rebuilt here and must match the version the user
 * previewed. Nothing is sent to the customer's application until the request is approved.
 */
export async function createRequest({ auth, project, event, input, batchId, incident, req }) {
  if (input.idempotencyKey) {
    const existing = await RecoveryRequest.findOne({ project: project._id, idempotencyKey: input.idempotencyKey });
    if (existing) return existing;
  }
  const plan = await planRecovery(project, event, input);
  if (input.expectedVersion !== undefined && input.expectedVersion !== plan.currentVersion) {
    throw conflict('VERSION_CONFLICT', 'This record changed after the preview was made. Review the new preview', {
      expectedVersion: input.expectedVersion, currentVersion: plan.currentVersion,
    });
  }
  if (!plan.canRestore) throw unprocessable('NOTHING_TO_RESTORE', 'The selected fields already have these values, or they cannot be restored');
  if (plan.newerChanges.length && !input.acknowledgeNewerChanges) {
    throw conflict('NEWER_CHANGES', `Newer changes would be overwritten: ${plan.newerChanges.join(', ')}. Confirm that this is intended`, { fields: plan.newerChanges });
  }
  if (!plan.destination.ready) throw unprocessable('NO_RESTORE_DESTINATION', plan.destination.reason);

  const requestedBy = personFrom(auth);
  let request;
  try {
    request = await RecoveryRequest.create({
      project: project._id, event: event._id, eventPublicId: event.publicId, batchId, incident: incident?._id,
      resource: event.resource, resourceId: event.resourceId, resourceLabel: plan.resourceLabel,
      mode: plan.mode, target: plan.target,
      fields: plan.mode === 'recreate' ? plan.items.map((i) => i.field) : plan.payload.changes.map((c) => c.field),
      payload: encodePayload(plan.payload), baseVersion: plan.currentVersion,
      reason: input.reason, idempotencyKey: input.idempotencyKey, activeKey: activeKeyFor(event),
      requestedBy, expiresAt: new Date(Date.now() + APPROVAL_DAYS * 86400_000),
      timeline: [{ status: 'PENDING_APPROVAL', note: 'Requested', by: requestedBy.name }],
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = input.idempotencyKey && await RecoveryRequest.findOne({ project: project._id, idempotencyKey: input.idempotencyKey });
    if (existing) return existing;
    const active = await RecoveryRequest.findOne({ activeKey: activeKeyFor(event) });
    throw conflict('RECOVERY_IN_PROGRESS', 'Another restore for this record is not finished yet', { recoveryId: active?.publicId });
  }
  await audit({ action: 'recovery.requested', auth, project: project._id, target: request.publicId, details: { mode: request.mode, fields: request.fields.slice(0, 50) }, req });

  // Approves on its own only when the project allows it AND the key may approve. A key that may only
  // request leaves the restore for a person, whatever the project setting says.
  if (auth.type === 'credential' && project.settings.recovery.allowApiApproval && hasScope(auth, 'restores:approve')) {
    return approveRequest({ auth, project, request, role: null, req });
  }
  if (!batchId) await notifyApprovers(project, request, auth);
  return request;
}

async function notifyApprovers(project, request, auth) {
  const requester = auth.type === 'user' ? String(auth.user._id) : null;
  const users = (await projectOwnerIds(project)).filter((id) => id !== requester);
  if (!users.length) return;
  await notify({
    users, project, type: 'recovery.requested', title: `Restore requested for ${describe(request)}`,
    body: `${request.requestedBy.name} asked to restore ${request.fields.length} field${request.fields.length === 1 ? '' : 's'} in ${project.name}.`,
    link: link(request),
  });
}

/** Requests a restore for many events at once, for example everything an incident deleted. */
export async function createBatch({ auth, project, events, input, incident, req }) {
  await assertPlanFeature(project.organization, 'bulkRecovery', 'Bulk recovery');
  const batchId = publicId('batch');
  const requests = [];
  const skipped = [];
  for (const event of events) {
    try {
      requests.push(await createRequest({
        auth, project, event, batchId, incident, req,
        input: { mode: event.operation.endsWith('DELETE') ? 'record' : 'fields', target: 'before', fields: input.fields?.filter((f) => event.changedFields.includes(f)), reason: input.reason },
      }));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      skipped.push({ eventId: event.publicId, resourceId: event.resourceId, code: error.code, message: error.message });
    }
  }
  return { batchId, requests, skipped };
}

// ----------------------------------------------------------------- approval

function assertMayApprove({ auth, project, role, request }) {
  if (project.status === 'suspended') throw forbidden('This project is suspended. Contact support', 'PROJECT_SUSPENDED');
  const policy = project.settings.recovery;
  if (auth.type === 'credential') {
    // Also checked by the route. Kept here so that no other caller can approve with a key lacking it.
    if (!hasScope(auth, 'restores:approve')) throw insufficientScope({ allOf: ['restores:approve'] });
    if (!policy.allowApiApproval) throw forbidden('API keys cannot approve restores in this project. A project owner can change this in the settings', 'API_APPROVAL_DISABLED');
    // The setting lets automation finish its own work. A person's request still needs a person.
    if (!request.requestedBy.credential) throw forbidden('API keys can approve only restores that an API key requested', 'REQUESTED_BY_PERSON');
    return;
  }
  if (policy.approval === 'member') {
    if (!can(role, 'recovery:request')) throw forbidden('Your role in this project cannot approve restores');
    return;
  }
  if (role !== 'owner') throw forbidden('Only a project owner can approve restores in this project');
  if (policy.approval === 'two_person' && String(request.requestedBy.user) === String(auth.user._id)) {
    throw forbidden('This project needs a second person to approve. You requested this restore', 'SECOND_PERSON_REQUIRED');
  }
}

const approverNeedsTwoFactor = () => forbidden('This project asks approvers for a code from their authenticator app. Turn on two-factor authentication under Account security', 'TWO_FACTOR_REQUIRED_FOR_APPROVAL');

/** What a person needs before approving in this project, for the dashboard. API keys never step up. */
export function approvalStepUp(auth, project) {
  const person = auth.type === 'user';
  return {
    required: person && Boolean(project.settings.recovery.requireStepUpForApproval),
    twoFactorEnabled: person && Boolean(auth.user.twoFactorEnabledAt),
    freshUntil: person ? stepUpFreshUntil(auth.session) : null,
  };
}

/**
 * Approves a request, after checking once more that the record has not changed since. `asOf` is the
 * moment a fresh step-up is checked against: a batch passes one moment for all of its requests, so it
 * cannot expire halfway through.
 */
export async function approveRequest({ auth, project, request, role, req, asOf = new Date() }) {
  assertMayApprove({ auth, project, role, request });
  if (request.status !== 'PENDING_APPROVAL') throw conflict('NOT_PENDING', `This restore is already ${request.status}`);
  if (request.expiresAt <= new Date()) throw conflict('REQUEST_EXPIRED', 'This request expired. Create a new one');
  // People only: an API key's approval is governed by allowApiApproval, unchanged. Checked before
  // anything is written, the conflict result included.
  if (auth.type === 'user' && project.settings.recovery.requireStepUpForApproval) {
    await requireFreshStepUp(auth, { asOf, noTwoFactor: approverNeedsTwoFactor });
  }

  const { changes, record } = decodePayload(request.payload);
  const current = await getState(request);
  const moved = record
    ? !current?.deleted
    : !current || current.deleted || changes.some((c) => !sameValue(valueAt(current.state, c.field), c.expected));
  if (moved) {
    return finish(request, project, {
      status: 'CONFLICT', error: { code: 'RECORD_CHANGED', message: 'The record changed after this restore was requested. Nothing was written' },
    });
  }
  const integration = await Integration.findOne({ project: project._id, resource: request.resource }).lean();
  const destination = await describeDestination(project, request.resource, integration);
  if (!destination.ready) throw unprocessable('NO_RESTORE_DESTINATION', destination.reason);

  const approvedBy = personFrom(auth);
  // One transaction: an approved webhook restore always has the job that delivers it.
  const approved = await inTransaction(async (session) => {
    const updated = await RecoveryRequest.findOneAndUpdate(
      { _id: request._id, status: 'PENDING_APPROVAL' },
      {
        $set: { status: 'QUEUED', approvedBy, approvedAt: new Date(), expiresAt: new Date(Date.now() + PICKUP_HOURS * 3600_000) },
        $push: { timeline: { at: new Date(), status: 'QUEUED', note: 'Approved', by: approvedBy.name } },
      },
      { returnDocument: 'after', session },
    );
    if (updated && project.integrationType === 'webhook') {
      await enqueue('webhook.restore', { recovery: String(updated._id) }, { maxAttempts: DELIVERY_ATTEMPTS, dedupeKey: `restore:${updated._id}`, session });
    }
    return updated;
  });
  if (!approved) throw conflict('NOT_PENDING', 'This restore was already handled');
  await audit({ action: 'recovery.approved', auth, project: project._id, target: request.publicId, req });
  return approved;
}

/** Cancelling is possible until the customer's application has started. */
export async function cancelRequest({ auth, project, request, req }) {
  const cancelled = await RecoveryRequest.findOneAndUpdate(
    { _id: request._id, status: { $in: ['PENDING_APPROVAL', 'QUEUED'] } },
    {
      $set: { status: 'CANCELLED', finishedAt: new Date() }, $unset: { activeKey: '' },
      $push: { timeline: { at: new Date(), status: 'CANCELLED', note: 'Cancelled', by: personFrom(auth).name } },
    },
    { returnDocument: 'after' },
  );
  if (!cancelled) throw conflict('CANNOT_CANCEL', 'This restore already started or finished');
  await audit({ action: 'recovery.cancelled', auth, project: project._id, target: request.publicId, req });
  return cancelled;
}

// ---------------------------------------------------------------- execution

/** The instruction a customer application receives, by webhook or by polling. */
export function restoreInstruction(request, project) {
  const { changes, record } = decodePayload(request.payload);
  return {
    recoveryId: request.publicId, projectId: project.publicId, eventId: request.eventPublicId,
    resource: request.resource, resourceId: request.resourceId,
    mode: request.mode === 'recreate' ? 'recreate' : 'fields',
    changes, ...(record ? { record } : {}),
    requestedBy: request.requestedBy.name, approvedBy: request.approvedBy?.name, reason: request.reason || null,
  };
}

/**
 * Takes a queued request for execution. An expired lease lets another worker take over.
 * `takeOver` ignores a running lease. It is for webhook jobs, where the job's own lock already
 * guarantees that nobody else is delivering this request.
 */
export function leaseRequest(filter, { takeOver = false } = {}) {
  const now = new Date();
  const leaseId = newToken();
  return RecoveryRequest.findOneAndUpdate(
    { ...filter, $or: [{ status: 'QUEUED' }, { status: 'EXECUTING', ...(takeOver ? {} : { 'lease.expiresAt': { $lt: now } }) }] },
    {
      $set: { status: 'EXECUTING', lease: { id: leaseId, expiresAt: new Date(now.getTime() + LEASE_MS) } },
      $inc: { attempts: 1 },
      $push: { timeline: { at: now, status: 'EXECUTING', note: 'Sent to your application' } },
    },
    { returnDocument: 'after', sort: { approvedAt: 1 } },
  );
}

export const releaseLease = (request, note) => RecoveryRequest.updateOne(
  { _id: request._id, status: 'EXECUTING', 'lease.id': request.lease.id },
  { $set: { status: 'QUEUED' }, $unset: { lease: '' }, $push: { timeline: { at: new Date(), status: 'QUEUED', note } } },
);

/**
 * Handles the answer of the customer's application. "applied" is only believed after the values
 * it reports match the values that were requested. Safe to call twice for the same request.
 */
export async function completeRequest(request, project, result) {
  if (!shared.ACTIVE_RECOVERY_STATUSES.includes(request.status)) return request;
  const { changes, record } = decodePayload(request.payload);

  if (result.status === 'conflict') {
    await recordObservedState(request, project, result);
    return finish(request, project, {
      status: 'CONFLICT', conflict: encodePayload({ fields: Array.isArray(result.conflicts) ? result.conflicts.slice(0, 500) : [], current: result.current || {} }),
      error: { code: result.resourceMissing ? 'RECORD_MISSING' : 'LIVE_VALUE_CHANGED', message: text(result.message, 'The live record no longer matches. Nothing was written') },
    });
  }
  if (result.status !== 'applied') {
    return finish(request, project, {
      status: 'FAILED',
      error: { code: result.status === 'unsupported' ? 'UNSUPPORTED_BY_INTEGRATION' : 'HANDLER_FAILED', message: text(result.message, 'Your application reported that the restore failed') },
    });
  }
  const mismatch = record ? findRecordMismatch(record, result.record) : findFieldMismatch(changes, result.after);
  if (mismatch) {
    return finish(request, project, {
      status: 'FAILED', error: { code: 'VERIFICATION_FAILED', message: `Your application reported success, but ${mismatch}. Check this record manually` },
    });
  }
  return finish(request, project, { status: 'SUCCEEDED', warning: text(result.warning, null) }, { changes, record });
}

const text = (value, fallback) => (typeof value === 'string' && value ? value.slice(0, 500) : fallback);

function findFieldMismatch(changes, after = {}) {
  const bad = changes.find((c) => {
    const got = Object.hasOwn(after || {}, c.field) ? after[c.field] : null;
    if (!got) return true;
    return c.action === 'unset' ? got.exists : !(got.exists && isEqual(got.value, c.value));
  });
  return bad && `"${bad.field}" does not have the restored value`;
}

/** The recreated record may contain more (defaults, timestamps) but must contain everything sent. */
function findRecordMismatch(record, reported) {
  if (!reported || typeof reported !== 'object') return 'it did not return the recreated record';
  const lost = diff(record, reported).find((c) => 'before' in c && !('after' in c && (c.field === '__v' || /^updatedAt$/i.test(c.field))));
  return lost && `"${lost.field}" does not have the restored value`;
}

/** Moves a request to its final state. On success the new RESTORE event is written with it. */
async function finish(request, project, { status, error, warning, conflict: conflictPayload }, applied) {
  const finished = await inTransaction(async (session) => {
    const updated = await RecoveryRequest.findOneAndUpdate(
      { _id: request._id, status: { $in: shared.ACTIVE_RECOVERY_STATUSES } },
      {
        $set: { status, finishedAt: new Date(), ...(error ? { error } : {}), ...(conflictPayload ? { conflict: conflictPayload } : {}) },
        $unset: { activeKey: '', lease: '' },
        $push: { timeline: { at: new Date(), status, note: error?.message || `Restored values were verified${warning ? `. Your application reported: ${warning}` : ''}` } },
      },
      { returnDocument: 'after', session },
    );
    if (updated && applied) {
      const event = await writeRestoreEvent(updated, project, applied, session);
      updated.resultEventId = event.publicId;
      await RecoveryRequest.updateOne({ _id: updated._id }, { resultEventId: event.publicId }, { session });
    }
    return updated;
  });
  if (!finished) return RecoveryRequest.findById(request._id);
  await audit({ action: `recovery.${status.toLowerCase()}`, actor: { label: 'system' }, project: project._id, target: request.publicId });
  await notifyOutcome(finished, project);
  return finished;
}

/** History is never edited. A restore is added as a new event with its own version. */
async function writeRestoreEvent(request, project, { changes, record }, session) {
  const payload = record
    ? { snapshot: record, recreated: true }
    : { changes: changes.map((c) => ({ field: c.field, ...(c.expected.exists ? { before: c.expected.value } : {}), ...(c.action === 'set' ? { after: c.value } : {}) })) };
  const stored = encodePayload(payload);
  // The write happened after the instruction was first handed out. A change of the same field that
  // was reported since then came after the restore, because the restore would have met a conflict.
  const appliedAt = request.timeline.find((t) => t.status === 'EXECUTING')?.at || new Date();
  const person = request.requestedBy.user && await User.findById(request.requestedBy.user).session(session).lean();
  const [event] = await Event.create([{
    project: project._id, resource: request.resource, resourceId: request.resourceId, resourceLabel: request.resourceLabel,
    operation: 'RESTORE', payload: stored, payloadHash: shared.sha256Hex(canonicalJson(payload)), sizeBytes: stored.data.length,
    changedFields: request.fields, redactedFields: [],
    actor: person ? { id: person.publicId, type: 'undo_user', name: person.name } : { id: 'api', type: 'api_key', name: request.requestedBy.name },
    idempotencyKey: `restore:${request.publicId}`, recoveryId: request.publicId, source: 'recovery',
    metadata: JSON.stringify({ restoredFromEvent: request.eventPublicId, ...(request.reason ? { reason: request.reason } : {}) }),
    occurredAt: appliedAt, status: 'PENDING',
  }], { session });
  return commitEvent(event, session || undefined);
}

/**
 * A conflict proves that the record changed without UNDO being told. The live values reported by
 * the application are added to history, so the next preview is based on reality.
 */
async function recordObservedState(request, project, result) {
  const state = await getState(request);
  if (!state) return;
  const base = {
    project: project._id, resource: request.resource, resourceId: request.resourceId, resourceLabel: request.resourceLabel,
    redactedFields: [], occurredAt: new Date(), status: 'PENDING', source: 'observed', recoveryId: request.publicId,
    idempotencyKey: `observed:${request.publicId}`, actor: { id: 'unknown', type: 'system', name: 'Changed outside UNDO' },
  };
  let operation;
  let payload;
  if (result.resourceMissing) {
    if (state.deleted) return;
    operation = 'DELETE';
    payload = { snapshot: state.state };
  } else {
    if (state.deleted) return;
    const requested = new Set(request.fields);
    const changes = Object.entries(result.current || {})
      .filter(([field, live]) => requested.has(field) && live && typeof live === 'object' && !sameValue(valueAt(state.state, field), { exists: Boolean(live.exists), value: live.value }))
      .map(([field, live]) => {
        const known = valueAt(state.state, field);
        return { field, ...(known.exists ? { before: known.value } : {}), ...(live.exists ? { after: live.value } : {}) };
      });
    if (!changes.length) return;
    operation = 'UPDATE';
    payload = { changes };
  }
  const stored = encodePayload(payload);
  try {
    const event = await Event.create({
      ...base, operation, payload: stored, payloadHash: shared.sha256Hex(canonicalJson(payload)), sizeBytes: stored.data.length,
      changedFields: payload.changes?.map((c) => c.field) || [],
    });
    await commitEvent(event);
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

async function notifyOutcome(request, project) {
  const users = [...new Set([request.requestedBy.user, request.approvedBy?.user].filter(Boolean).map(String))];
  if (!users.length) users.push(...await projectOwnerIds(project));
  const ok = request.status === 'SUCCEEDED';
  await notify({
    users, project, type: ok ? 'recovery.succeeded' : 'recovery.failed',
    title: ok ? `Restored ${describe(request)}` : `Restore ${request.status === 'CONFLICT' ? 'stopped by a conflict' : 'failed'} for ${describe(request)}`,
    body: ok ? `${request.fields.length} field${request.fields.length === 1 ? '' : 's'} restored and verified.` : request.error?.message,
    link: link(request),
  });
}

export const failRequest = (request, project, code, message) => finish(request, project, { status: 'FAILED', error: { code, message } });

/** Closes requests nobody approved, never picked up, or started without ever reporting a result. */
export async function expireRequests() {
  const now = new Date();
  const stale = await RecoveryRequest.find({
    $or: [
      { status: { $in: ['PENDING_APPROVAL', 'QUEUED'] }, expiresAt: { $lt: now } },
      { status: 'EXECUTING', 'lease.expiresAt': { $lt: new Date(now.getTime() - SILENT_AFTER_MS) } },
    ],
  }).limit(200);
  for (const request of stale) {
    const project = await Project.findById(request.project);
    if (!project) continue;
    if (request.status === 'PENDING_APPROVAL') await finish(request, project, { status: 'EXPIRED', error: { code: 'NOT_APPROVED', message: `Nobody approved this request within ${APPROVAL_DAYS} days` } });
    else if (request.status === 'EXECUTING') await failRequest(request, project, 'NO_RESULT', 'Your application started this restore but never reported a result. Check the live record');
    else await failRequest(request, project, 'NOT_PICKED_UP', `Your application did not pick up this restore within ${PICKUP_HOURS} hours`);
  }
}

// ------------------------------------------------------------------ reading

export async function serializeRequest(r, project, { detail = false } = {}) {
  const base = {
    id: r.publicId, projectId: project?.publicId, projectName: project?.name, eventId: r.eventPublicId, batchId: r.batchId || null,
    resource: r.resource, resourceId: r.resourceId, resourceLabel: r.resourceLabel || null,
    mode: r.mode, target: r.target, fields: r.fields, baseVersion: r.baseVersion, reason: r.reason || null,
    status: r.status, error: r.error?.code ? r.error : null,
    requestedBy: r.requestedBy?.name || null, approvedBy: r.approvedBy?.name || null,
    requestedByUserId: r.requestedBy?.user ? String(r.requestedBy.user) : null,
    approvedAt: r.approvedAt || null, finishedAt: r.finishedAt || null, expiresAt: r.expiresAt, createdAt: r.createdAt,
    attempts: r.attempts, resultEventId: r.resultEventId || null, isDemo: r.isDemo,
  };
  if (!detail) return base;
  const payload = decodePayload(r.payload);
  const incident = r.incident ? await Incident.findById(r.incident).lean() : null;
  return {
    ...base,
    incidentId: incident?.publicId || null,
    items: payload.record
      ? Object.entries(payload.record).map(([field, value]) => ({ field, current: { exists: false }, target: { exists: true, value } }))
      : payload.changes.map((c) => ({ field: c.field, current: c.expected, target: c.action === 'unset' ? { exists: false } : { exists: true, value: c.value } })),
    conflict: r.conflict ? decodePayload(r.conflict) : null,
    timeline: r.timeline,
  };
}
