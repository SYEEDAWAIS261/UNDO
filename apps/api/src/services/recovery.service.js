import shared from '@undo/shared';
import { AuditLog, BatchReservation, Event, Incident, Integration, Job, Project, RecoveryRequest, User } from '../models/index.js';
import { inTransaction } from '../config/database.js';
import { enqueue } from '../jobs/queue.js';
import { newToken, publicId } from '../utils/crypto.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { AppError, conflict, forbidden, unprocessable } from '../utils/errors.js';
import { auditEntry } from './audit.service.js';
import { logger } from '../config/logger.js';
import { logSafe } from '../utils/safe-error.js';
import { can, projectOwnerIds } from './access.service.js';
import { commitEvent } from './event.service.js';
import { notify } from './notification.service.js';
import { describeDestination, planRecovery } from './recovery-plan.service.js';
import {
  isFieldPrivate, loadPrivacy, loadPrivacyMany, maskLabel, maskValue, privatePathsFor, isPrivacyUnavailable,
} from './history-view.js';
import { isRefused, verifyApplied } from './restore-verification.js';
import { assertPlanFeature } from './usage.service.js';
import { getState, sameValue, valueAt } from './state.service.js';
import { hasScope, insufficientScope } from './scope.service.js';
import { requireFreshStepUp, stepUpFreshUntil } from './two-factor.service.js';

const { canonicalJson, isWithin, removeBelow, removePaths, redact, setPath } = shared;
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
// Notifications and emails name a record by type and identifier only, never by its label (D10):
// a label can show a private value, and an email cannot be taken back.
const describe = (r) => `${r.resource} ${r.resourceId}`;

/** Fixed sentences for what applications report (D9). Their own text is never stored or shown. */
const REPORTED = {
  LIVE_VALUE_CHANGED: 'The live record no longer matches. Nothing was written',
  CHANGED_DURING_RESTORE: 'The record changed while the restore was running. Nothing was written',
  RECORD_MISSING: 'The record no longer exists in your application. Nothing was written',
  RECORD_EXISTS: 'A record with this identifier already exists in your application. Nothing was written',
  UNIQUE_CONFLICT: 'Another record already uses a unique value from this one. Nothing was written',
  UNSUPPORTED_BY_INTEGRATION: 'Your application cannot restore this kind of record',
  HANDLER_FAILED: 'Your application reported that the restore failed',
  VALIDATION_FAILED: 'Your application refused a value: it did not pass the schema validation. Nothing was written',
  CAST_FAILED: 'Your application could not convert a value to the type its schema expects. Nothing was written',
  NOT_IN_SCHEMA: 'A field is not part of your application\'s current schema. Nothing was written',
  PROTECTED_FIELD: 'A field is protected in your application and cannot be restored. Nothing was written',
  CALCULATED_STORED: 'Your application calculates part of this value but also stores it, and restoring would change it. Nothing was written',
  WOULD_ERASE_PRIVATE_DATA: 'Restoring would erase private data that UNDO cannot see. Nothing was written',
  SKIP_NOT_SUPPORTED: 'This restore needs fields to be skipped, which this server cannot verify. Nothing was written',
  PRIVACY_NEEDS_NEWER_SERVER: 'Your application keeps fields of this restore private and needs a newer UNDO server to verify them. Nothing was written',
  NOTHING_RESTORED: 'Every requested field is calculated by your application, so nothing could be restored',
  CHECK_UNAVAILABLE: 'Your application could not inspect the stored record to verify the restore',
  UNSAFE_PATH: 'The restore contained an unsafe field path. Nothing was written',
  NO_HANDLER: 'No restore handler is registered for this resource in your application',
  RECREATE_UNSUPPORTED: 'Your application cannot recreate deleted records of this kind',
  HANDLER_EXCEPTION: 'Your application\'s restore handler threw an error. Details are in your application only',
};
const WARNINGS = {
  AFTER_RESTORE_FAILED: 'The value was restored, but your application\'s afterRestore step failed',
  LEDGER_SAVE_FAILED: 'The value was restored, but your application could not save its restore ledger',
};
const reportedCode = (code, fallback) => (typeof code === 'string' && REPORTED[code] ? code : fallback);
const CORRELATION = /^corr_[\w-]{6,40}$/;

// ------------------------------------------------------------- follow-ups

/*
 * What a change of a restore request causes besides itself. The audit entry is written in the
 * change's own transaction, so it exists exactly when the change does, once. Notifications cannot
 * be part of a transaction: a follow-up job is queued in it instead. It is run at once after the
 * commit and, should that not happen (the commit was not confirmed, the process stopped, a notice
 * failed), by the worker later. Notices carry a dedupe key, so running it twice sends nothing twice.
 */
const FOLLOW_UP_DELAY_MS = 60_000;
const followUpKey = (request, step) => `recovery.followUp:${request._id}:${step}`;
const writeAudit = (entry, session) => AuditLog.create([auditEntry(entry)], { session });
const queueFollowUp = (request, step, session) => enqueue('recovery.followUp', { recovery: String(request._id), step }, {
  dedupeKey: followUpKey(request, step), delayMs: FOLLOW_UP_DELAY_MS, maxAttempts: 8, session,
});

async function sendFollowUp(request, project, step) {
  // Sent late by the worker: a request that was approved or cancelled meanwhile needs no approver.
  if (step === 'requested') { if (request.status === 'PENDING_APPROVAL') await notifyApprovers(project, request); }
  else if (step === 'finished') await notifyOutcome(request, project);
}

/** The follow-up job. Each tenant's request is read with its own project, never another's. */
export async function runFollowUp({ recovery, step }) {
  const request = await RecoveryRequest.findById(recovery);
  if (!request) return;
  // A project deleted meanwhile gets no notice: its pages no longer open. The audit entry was made
  // with the change itself.
  const project = await Project.findOne({ _id: request.project, deletedAt: null });
  if (!project) return;
  await sendFollowUp(request, project, step);
}

/** Right after the commit. A failure is left to the queued job: the change itself is saved. */
async function followUpNow(request, project, step) {
  try {
    await sendFollowUp(request, project, step);
    await Job.updateOne({ dedupeKey: followUpKey(request, step), status: 'queued' }, { $set: { status: 'succeeded', finishedAt: new Date() } });
  } catch (error) {
    logger.warn({ err: logSafe(error), step }, 'Restore follow-up left to the worker');
  }
}

// ------------------------------------------------------------------ request

/**
 * Creates a restore request. The plan is rebuilt here and must match the version the user
 * previewed. Nothing is sent to the customer's application until the request is approved.
 */
export async function createRequest({ auth, project, event, input, batchId, incident, req }) {
  // Approves on its own only when the project allows it AND the key may approve. A key that may only
  // request leaves the restore for a person, whatever the project setting says.
  const autoApprove = auth.type === 'credential' && project.settings.recovery.allowApiApproval && hasScope(auth, 'restores:approve');
  if (input.idempotencyKey) {
    const existing = await RecoveryRequest.findOne({ project: project._id, idempotencyKey: input.idempotencyKey });
    if (existing) return retried(existing, { auth, project, autoApprove, req });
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
    request = await inTransaction(async (session) => {
      const [created] = await RecoveryRequest.create([{
        project: project._id, event: event._id, eventPublicId: event.publicId, batchId, incident: incident?._id,
        resource: event.resource, resourceId: event.resourceId, resourceLabel: plan.resourceLabel,
        mode: plan.mode, target: plan.target,
        fields: plan.mode === 'recreate' ? plan.items.map((i) => i.field) : plan.payload.changes.map((c) => c.field),
        payload: encodePayload(plan.payload), baseVersion: plan.currentVersion,
        reason: input.reason, idempotencyKey: input.idempotencyKey, activeKey: activeKeyFor(event),
        requestedBy, expiresAt: new Date(Date.now() + APPROVAL_DAYS * 86400_000),
        timeline: [{ status: 'PENDING_APPROVAL', note: 'Requested', by: requestedBy.name }],
        textVersion: TEXT_VERSION,
      }], { session });
      await writeAudit({ action: 'recovery.requested', auth, project: project._id, target: created.publicId, details: { mode: created.mode, fields: created.fields.slice(0, 50) }, req }, session);
      // Requests of a batch send no notice each, and an approval that follows at once needs none.
      if (!batchId && !autoApprove) await queueFollowUp(created, 'requested', session);
      return created;
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = input.idempotencyKey && await RecoveryRequest.findOne({ project: project._id, idempotencyKey: input.idempotencyKey });
    if (existing) return retried(existing, { auth, project, autoApprove, req });
    const active = await RecoveryRequest.findOne({ activeKey: activeKeyFor(event) });
    throw conflict('RECOVERY_IN_PROGRESS', 'Another restore for this record is not finished yet', { recoveryId: active?.publicId, batchId: active?.batchId || undefined });
  }

  // Made by this call, not found from an earlier one: a batch cancels only what it made itself.
  request.$locals.created = true;
  if (autoApprove) return approveRequest({ auth, project, request, role: null, req });
  if (!batchId) await followUpNow(request, project, 'requested');
  return request;
}

/**
 * The same request sent again with its idempotency key. Its notice and audit entry were made with
 * it. An approval that should have followed at once, but was not saved, is made now: it acts only
 * on a request that is still waiting, so nothing is approved twice. Only the key that made the
 * request repeats it: another key's retry approves nothing, whatever it may do itself.
 */
function retried(existing, { auth, project, autoApprove, req }) {
  const sameKey = auth.type === 'credential' && String(existing.requestedBy.credential) === String(auth.credential._id);
  if (autoApprove && sameKey && existing.status === 'PENDING_APPROVAL') {
    return approveRequest({ auth, project, request: existing, role: null, req });
  }
  return existing;
}

async function notifyApprovers(project, request) {
  const requester = request.requestedBy.user ? String(request.requestedBy.user) : null;
  const users = (await projectOwnerIds(project)).filter((id) => id !== requester);
  if (!users.length) return;
  await notify({ dedupeKey: `recovery.requested:${request.publicId}`,
    users, project, type: 'recovery.requested', title: `Restore requested for ${describe(request)}`,
    body: `${request.requestedBy.name} asked to restore ${request.fields.length} field${request.fields.length === 1 ? '' : 's'} in ${project.name}.`,
    link: link(request), subject: { resource: request.resource, resourceId: request.resourceId },
  });
}

const digest = (parts) => shared.sha256Hex(canonicalJson(parts));

/**
 * Reserves the batch an idempotency key names, or finds the reservation made before. The batch id
 * and each request's key come from the project, the incident and the key, so a key names one batch
 * in one project only. The reservation's unique index decides between requests that arrive at
 * once; every later one is compared with the digest of what was first asked.
 */
async function reserveBatch(project, incident, { key, eventIds, reason }, fields) {
  const seed = ['incident-restore', String(project._id), String(incident._id), key];
  const keyDigest = digest(seed);
  const inputDigest = digest(['incident-restore-input', [...new Set(eventIds)].sort(), fields || null, reason ?? null]);
  const batchId = `batch_${keyDigest.slice(0, 32)}`;
  let reservation;
  try {
    reservation = await BatchReservation.create({ project: project._id, incident: incident._id, keyDigest, inputDigest, batchId });
  } catch (error) {
    if (error.code !== 11000) throw error;
    reservation = await BatchReservation.findOne({ project: project._id, incident: incident._id, keyDigest }).lean();
    if (!reservation) throw error;
  }
  if (reservation.inputDigest !== inputDigest) {
    throw conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for other records or another reason. Use a new key');
  }
  return { batchId, requestKey: (event) => `ibatch_${digest([...seed, event.publicId]).slice(0, 48)}` };
}

/**
 * Requests a restore for many events at once, for example everything an incident deleted.
 *
 * With `idempotency` ({ key, eventIds, reason } as the client sent them), sending the same request
 * again returns the original batch: each record gets its original request back, and records whose
 * request was not made yet get one in the same batch. The same key with other records or another
 * reason is refused, also when every record was skipped the first time.
 */
export async function createBatch({ auth, project, events, input, incident, req, idempotency }) {
  await assertPlanFeature(project.organization, 'bulkRecovery', 'Bulk recovery');
  const keyed = idempotency?.key ? await reserveBatch(project, incident, idempotency, input.fields) : null;
  // All or nothing about privacy: checked for every record first. If it fails later on, the
  // requests already made in this batch are cancelled, so no partial batch is left behind.
  await loadPrivacyMany(events);
  const batchId = keyed?.batchId || publicId('batch');
  const requests = [];
  const skipped = [];
  const made = [];
  for (const event of events) {
    try {
      const request = await createRequest({
        auth, project, event, batchId, incident, req,
        input: {
          mode: event.operation.endsWith('DELETE') ? 'record' : 'fields', target: 'before', fields: input.fields?.filter((f) => event.changedFields.includes(f)), reason: input.reason,
          ...(keyed ? { idempotencyKey: keyed.requestKey(event) } : {}),
        },
      });
      if (request.$locals.created) made.push(request._id);
      // A keyed retry gets back what the first attempt made; a request cancelled since is not waiting.
      if (request.status === 'CANCELLED') {
        skipped.push({ eventId: event.publicId, resourceId: event.resourceId, code: 'RECOVERY_CANCELLED', message: 'The restore made for this record by the first attempt was cancelled', recoveryId: request.publicId, batchId });
      } else requests.push(request);
    } catch (error) {
      if (isPrivacyUnavailable(error)) {
        // Only the requests this attempt made, and only while still waiting: another attempt's, and
        // one a person cancelled meanwhile, keep their status and key. These lose their key too, so
        // the same request sent again makes them anew instead of finding them cancelled: all or
        // nothing about privacy holds for the retry as well.
        await RecoveryRequest.updateMany({ _id: { $in: made }, project: project._id, status: 'PENDING_APPROVAL' }, {
          $set: { status: 'CANCELLED', finishedAt: new Date() }, $unset: { activeKey: '', idempotencyKey: '' },
          $push: { timeline: { at: new Date(), status: 'CANCELLED', note: 'Cancelled: UNDO could not check which fields are private' } },
        });
        throw error;
      }
      // An unconfirmed write is not a skip: the request may exist. The batch keeps what was made.
      // Asked again with the same key, each record gets its request back; without a key, a record
      // with an active request is skipped and names that request and its batch.
      if (!(error instanceof AppError) || error.code === 'WRITE_NOT_CONFIRMED') throw error;
      skipped.push({
        eventId: event.publicId, resourceId: event.resourceId, code: error.code, message: error.message,
        ...(error.details?.recoveryId ? { recoveryId: error.details.recoveryId } : {}),
        ...(error.details?.batchId ? { batchId: error.details.batchId } : {}),
      });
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

  // A field may have become private since the request was made: it is never sent then.
  const privateNow = await privacyRefusal(request, project);
  if (privateNow) return finish(request, project, { status: 'FAILED', error: privateNow });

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
    if (updated) await writeAudit({ action: 'recovery.approved', auth, project: project._id, target: request.publicId, req }, session);
    return updated;
  });
  if (!approved) throw conflict('NOT_PENDING', 'This restore was already handled');
  return approved;
}

/** Cancelling is possible until the customer's application has started. */
export async function cancelRequest({ auth, project, request, req }) {
  const cancelled = await inTransaction(async (session) => {
    const updated = await RecoveryRequest.findOneAndUpdate(
      { _id: request._id, status: { $in: ['PENDING_APPROVAL', 'QUEUED'] } },
      {
        $set: { status: 'CANCELLED', finishedAt: new Date() }, $unset: { activeKey: '' },
        $push: { timeline: { at: new Date(), status: 'CANCELLED', note: 'Cancelled', by: personFrom(auth).name } },
      },
      { returnDocument: 'after', session },
    );
    if (updated) await writeAudit({ action: 'recovery.cancelled', auth, project: project._id, target: request.publicId, req }, session);
    return updated;
  });
  if (!cancelled) throw conflict('CANNOT_CANCEL', 'This restore already started or finished');
  return cancelled;
}

// ---------------------------------------------------------------- execution

/**
 * Why a request must not be sent or approved any more, or null. A field it would write may have
 * become private after it was made, or the record may be locked. Throws PrivacyUnavailableError
 * when that cannot be checked: the caller then waits, and sends or approves nothing.
 */
async function privacyRefusal(request, project, privacy = null) {
  const p = privacy || await loadPrivacy(project, request);
  if (p.locked) return { code: 'PRIVACY_LIMIT', message: 'This record has more private fields than UNDO checks, so nothing was sent' };
  const { changes, record } = decodePayload(request.payload);
  const hits = record
    ? privatePathsFor(p, record).some((path) => shared.isSafeSkipPath(path) && removePaths(record, [path]).matched.length)
    : changes.some((c) => isFieldPrivate(c.field, p) || (c.action === 'set' && (
      p.recordPaths.some((path) => isWithin(path, c.field) && removeBelow(c.value, c.field, [path]).matched.length)
      || redact(setPath({}, c.field, c.value), p.entries).redacted.length > 0)));
  return hits ? { code: 'PRIVATE_PATH_ADDED', message: 'A field of this restore was marked private after it was requested, so nothing was sent. Create a new restore' } : null;
}

/** Private paths the application must neither write nor need: sent with the instruction. */
function sentPrivatePaths(request, privacy) {
  const { record } = decodePayload(request.payload);
  return privatePathsFor(privacy, record).filter((p) => shared.isSafeSkipPath(p)).slice(0, 5000);
}

/**
 * Checks a request once more and builds what is sent to the application. Returns
 * { instruction } or { refusal }. Throws PrivacyUnavailableError when privacy cannot be checked.
 */
export async function prepareInstruction(request, project) {
  const privacy = await loadPrivacy(project, request);
  const refusal = await privacyRefusal(request, project, privacy);
  if (refusal) return { refusal };
  const privatePaths = sentPrivatePaths(request, privacy);
  await RecoveryRequest.updateOne({ _id: request._id }, { $set: { sentPrivatePaths: privatePaths } });
  request.sentPrivatePaths = privatePaths;
  return { instruction: restoreInstruction(request, project) };
}

/** The instruction a customer application receives, by webhook or by polling. */
export function restoreInstruction(request, project) {
  const { changes, record } = decodePayload(request.payload);
  return {
    recoveryId: request.publicId, projectId: project.publicId, eventId: request.eventPublicId,
    resource: request.resource, resourceId: request.resourceId,
    mode: request.mode === 'recreate' ? 'recreate' : 'fields',
    changes, ...(record ? { record } : {}),
    requestedBy: request.requestedBy.name, approvedBy: request.approvedBy?.name, reason: request.reason || null,
    // What this server can verify, so a current SDK knows it may skip calculated fields and keep
    // private values private. Older servers send neither, and current SDKs then refuse to write.
    accepts: { skippedFields: true, privateChecks: true },
    privatePaths: request.sentPrivatePaths || [],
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
  const correlationId = typeof result.correlationId === 'string' && CORRELATION.test(result.correlationId) ? result.correlationId : undefined;

  if (result.status === 'conflict') {
    await recordObservedState(request, project, result);
    const code = result.resourceMissing ? 'RECORD_MISSING' : reportedCode(result.code, 'LIVE_VALUE_CHANGED');
    const current = await maskedCurrent(request, project, result.current);
    return finish(request, project, {
      status: 'CONFLICT', conflict: encodePayload({ fields: Array.isArray(result.conflicts) ? result.conflicts.filter(shared.isSafeSkipPath).slice(0, 500) : [], current }),
      error: { code, message: REPORTED[code] }, correlationId,
    });
  }
  if (result.status !== 'applied') {
    const code = result.status === 'unsupported' ? reportedCode(result.code, 'UNSUPPORTED_BY_INTEGRATION') : reportedCode(result.code, 'HANDLER_FAILED');
    return finish(request, project, { status: 'FAILED', error: { code, message: REPORTED[code] }, correlationId });
  }

  // Without a complete answer about private paths the report cannot be checked: the application
  // is asked again later (its ledger answers without writing twice). Nothing is decided now.
  const privacy = await loadPrivacy(project, request);
  const known = await getState(request);
  let verified;
  try {
    verified = verifyApplied(request, result, {
      changes, record, sentPrivatePaths: request.sentPrivatePaths || [], knownState: known?.deleted ? {} : known?.state || {}, entries: privacy.entries,
    });
  } catch (error) {
    if (isRefused(error)) return finish(request, project, { status: 'FAILED', error: { code: 'VERIFICATION_FAILED', message: error.message }, correlationId });
    if (error.code === 'NOTHING_RESTORED') return finish(request, project, { status: 'FAILED', error: { code: 'NOTHING_RESTORED', message: REPORTED.NOTHING_RESTORED }, correlationId });
    throw error;
  }
  const warning = typeof result.warningCode === 'string' ? WARNINGS[result.warningCode] || null : null;
  return finish(request, project, { status: 'SUCCEEDED', warning, correlationId, verified }, { verified, record });
}

/** Live values a conflict reported, without anything private. Nothing when privacy cannot be checked. */
async function maskedCurrent(request, project, current) {
  if (!current || typeof current !== 'object') return {};
  try {
    const privacy = await loadPrivacy(project, request);
    const out = {};
    for (const [field, live] of Object.entries(current)) {
      if (!shared.isSafeSkipPath(field) || !live || typeof live !== 'object') continue;
      if (!live.exists) { out[field] = { exists: false }; continue; }
      const m = maskValue(field, live.value, privacy);
      if (!m.hidden) out[field] = { exists: true, value: m.value };
    }
    return out;
  } catch (error) {
    if (isPrivacyUnavailable(error)) return {};
    throw error;
  }
}

/** Moves a request to its final state. On success the new RESTORE event is written with it. */
/** The timeline sentence of a finished restore. Only fixed sentences and field paths (D9). */
function outcomeNote({ error, warning, verified }) {
  if (error) return error.message;
  const parts = ['Restored values were verified'];
  const skipped = verified?.skippedFields || [];
  if (skipped.length) parts[0] = `Restored and verified, except ${skipped.length} field${skipped.length === 1 ? '' : 's'} that ${skipped.length === 1 ? 'was' : 'were'} skipped because your application calculates ${skipped.length === 1 ? 'it' : 'them'}: ${skipped.slice(0, 10).map((f) => f.field).join(', ')}${skipped.length > 10 ? ' and more' : ''}`;
  if (verified?.verification?.some((v) => v.by === 'application')) parts.push('Some values were verified by your application and kept private');
  if (verified?.notices?.includes('CALCULATED_FIELD_STORED')) parts.push('A skipped field is stored in your database; UNDO did not change it');
  if (warning) parts.push(warning);
  return parts.join('. ');
}

async function finish(request, project, { status, error, warning, conflict: conflictPayload, correlationId, verified }, applied) {
  const finished = await inTransaction(async (session) => {
    const updated = await RecoveryRequest.findOneAndUpdate(
      { _id: request._id, status: { $in: shared.ACTIVE_RECOVERY_STATUSES } },
      {
        $set: {
          status, finishedAt: new Date(), ...(error ? { error } : {}), ...(conflictPayload ? { conflict: conflictPayload } : {}),
          ...(correlationId ? { correlationId } : {}),
          ...(verified ? { skippedFields: verified.skippedFields, verification: verified.verification, privateFields: verified.privateFields, notices: verified.notices } : {}),
        },
        $unset: { activeKey: '', lease: '' },
        $push: { timeline: { at: new Date(), status, note: outcomeNote({ error, warning, verified }) } },
      },
      { returnDocument: 'after', session },
    );
    if (updated && applied) {
      const event = await writeRestoreEvent(updated, project, applied, session);
      updated.resultEventId = event.publicId;
      await RecoveryRequest.updateOne({ _id: updated._id }, { resultEventId: event.publicId }, { session });
    }
    if (updated) {
      await writeAudit({ action: `recovery.${status.toLowerCase()}`, actor: { label: 'system' }, project: project._id, target: request.publicId }, session);
      await queueFollowUp(updated, 'finished', session);
    }
    return updated;
  });
  if (!finished) return RecoveryRequest.findById(request._id);
  await followUpNow(finished, project, 'finished');
  return finished;
}

/** History is never edited. A restore is added as a new event with its own version. */
async function writeRestoreEvent(request, project, { verified, record }, session) {
  // Built from what the application reported and UNDO verified: the database's own values,
  // without skipped and private parts. Private paths are recorded as such, never with a value.
  const payload = record ? { snapshot: verified.event.snapshot, recreated: true } : { changes: verified.event.changes };
  const stored = encodePayload(payload);
  // The write happened after the instruction was first handed out. A change of the same field that
  // was reported since then came after the restore, because the restore would have met a conflict.
  const appliedAt = request.timeline.find((t) => t.status === 'EXECUTING')?.at || new Date();
  const person = request.requestedBy.user && await User.findById(request.requestedBy.user).session(session).lean();
  const [event] = await Event.create([{
    project: project._id, resource: request.resource, resourceId: request.resourceId, resourceLabel: request.resourceLabel,
    operation: 'RESTORE', payload: stored, payloadHash: shared.sha256Hex(canonicalJson(payload)), sizeBytes: stored.data.length,
    changedFields: record ? Object.keys(verified.event.snapshot) : verified.event.changes.map((c) => c.field), redactedFields: verified.privateFields,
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
  // Live values of private fields are never added to history. Without a privacy answer, nothing is.
  let privacy;
  try { privacy = await loadPrivacy(project, request); } catch (error) { if (isPrivacyUnavailable(error)) return; throw error; }
  if (privacy.locked) return;
  const showable = (field, live) => !live?.exists || (() => { const m = maskValue(field, live.value, privacy); return !m.hidden && !m.partlyHidden; })();
  const base = {
    project: project._id, resource: request.resource, resourceId: request.resourceId,
    // The record's own label, with its origin, so it is masked by the same rules as every label.
    ...(state.resourceLabel ? { resourceLabel: state.resourceLabel, ...(state.resourceLabelField ? { resourceLabelField: state.resourceLabelField } : {}) } : {}),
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
      .filter(([field, live]) => requested.has(field) && live && typeof live === 'object' && showable(field, live) && !sameValue(valueAt(state.state, field), { exists: Boolean(live.exists), value: live.value }))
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
    dedupeKey: `recovery.finished:${request.publicId}`, users, project, type: ok ? 'recovery.succeeded' : 'recovery.failed',
    title: ok ? `Restored ${describe(request)}` : `Restore ${request.status === 'CONFLICT' ? 'stopped by a conflict' : 'failed'} for ${describe(request)}`,
    body: ok ? restoredBody(request) : request.error?.message,
    link: link(request), subject: { resource: request.resource, resourceId: request.resourceId },
  });
}

function restoredBody(request) {
  const skipped = request.skippedFields?.length || 0;
  const total = request.fields.length;
  if (!skipped) return `${total} field${total === 1 ? '' : 's'} restored and verified.`;
  return `Restored and verified, except ${skipped} field${skipped === 1 ? '' : 's'} that ${skipped === 1 ? 'was' : 'were'} skipped. This was not a complete restore: open it to see which.`;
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

/** A stored error as it may be shown: application-reported codes always get their fixed sentence (D9). */
/**
 * Requests made by this version store only codes, fixed sentences and field paths in their errors
 * and timeline (D9). Older versions could store an application's own text there, or a network or
 * parse error quoting a webhook's answer. Such text is never shown: an older request's error is
 * rebuilt from its code, and its notes after it was sent are replaced by fixed sentences.
 */
const TEXT_VERSION = 2;
const LEGACY_NOTES = {
  QUEUED: 'Waiting to be tried again', EXECUTING: 'Sent to your application', SUCCEEDED: 'Restored',
  FAILED: 'The restore did not complete', CONFLICT: 'The live record had changed, so nothing was restored', CANCELLED: 'Cancelled',
};
const FIXED_LEGACY_NOTES = new Set(['Requested', 'Approved', 'Cancelled', 'Sent to your application', 'Restored values were verified']);
const legacy = (r) => !(r.textVersion >= TEXT_VERSION);
const shownError = (e, r) => {
  if (!e?.code) return null;
  const code = shared.isSafeSkipPath(e.code) && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code) ? e.code : 'ERROR';
  if (REPORTED[code]) return { code, message: REPORTED[code] };
  return { code, message: legacy(r) ? `The restore did not complete (${code})` : e.message };
};
const shownNote = (t, r) => {
  if (typeof t.note !== 'string' || !legacy(r) || FIXED_LEGACY_NOTES.has(t.note)) return t.note;
  return LEGACY_NOTES[t.status] || 'Updated';
};

/**
 * A request as the API shows it. `privacy` is the record's privacy (history-view.js): without it,
 * the label is hidden and, in detail, nothing that holds values is returned.
 */
export async function serializeRequest(r, project, { detail = false, privacy } = {}) {
  let p = privacy;
  if (detail && p === undefined) p = await loadPrivacy(project, r); // throws when it cannot be checked
  const base = {
    id: r.publicId, projectId: project?.publicId, projectName: project?.name, eventId: r.eventPublicId, batchId: r.batchId || null,
    resource: r.resource, resourceId: r.resourceId, resourceLabel: p ? maskLabel(r.resourceLabel, p, null) : null, labelHidden: !p || Boolean(r.resourceLabel && !maskLabel(r.resourceLabel, p, null)),
    mode: r.mode, target: r.target, fields: r.fields, baseVersion: r.baseVersion, reason: r.reason || null,
    status: r.status, error: shownError(r.error, r),
    skippedFields: (r.skippedFields || []).map((x) => ({ field: x.field, reason: x.reason })),
    privateFields: [...(r.privateFields || [])],
    verification: (r.verification || []).map((x) => ({ field: x.field, check: x.check, by: x.by })),
    notices: [...(r.notices || [])],
    correlationId: r.correlationId || null,
    requestedBy: r.requestedBy?.name || null, approvedBy: r.approvedBy?.name || null,
    requestedByUserId: r.requestedBy?.user ? String(r.requestedBy.user) : null,
    approvedAt: r.approvedAt || null, finishedAt: r.finishedAt || null, expiresAt: r.expiresAt, createdAt: r.createdAt,
    attempts: r.attempts, resultEventId: r.resultEventId || null, isDemo: r.isDemo,
  };
  if (!detail) return base;
  const payload = decodePayload(r.payload);
  const incident = r.incident ? await Incident.findById(r.incident).lean() : null;
  const show = (field, v) => {
    if (!v?.exists) return v;
    if (p.locked) return { exists: true, hidden: true };
    const m = maskValue(field, v.value, p);
    return m.hidden ? { exists: true, hidden: true } : { exists: true, value: m.value, ...(m.partlyHidden ? { partlyHidden: true } : {}) };
  };
  const conflict = r.conflict ? decodePayload(r.conflict) : null;
  return {
    ...base,
    incidentId: incident?.publicId || null,
    items: payload.record
      ? Object.entries(payload.record).map(([field, value]) => ({ field, current: { exists: false }, target: show(field, { exists: true, value }) }))
      : payload.changes.map((c) => ({ field: c.field, current: show(c.field, c.expected), target: c.action === 'unset' ? { exists: false } : show(c.field, { exists: true, value: c.value }) })),
    conflict: conflict && { fields: conflict.fields || [], current: Object.fromEntries(Object.entries(conflict.current || {}).map(([f, v]) => [f, show(f, v)])) },
    timeline: (r.timeline || []).map((t) => ({ at: t.at, status: t.status, note: shownNote(t, r), ...(t.by ? { by: t.by } : {}) })),
  };
}

/** Privacy for a page of requests. Failure hides every label and is reported, never ignored. */
export async function privacyForRequests(rows) {
  try {
    const map = await loadPrivacyMany(rows.map((r) => ({ project: r.project, resource: r.resource, resourceId: r.resourceId })));
    return { get: (r) => map.get({ project: r.project, resource: r.resource, resourceId: r.resourceId }), degraded: false };
  } catch (error) {
    if (isPrivacyUnavailable(error)) return { get: () => null, degraded: true };
    throw error;
  }
}
