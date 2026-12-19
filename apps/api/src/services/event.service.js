import shared from '@undo/shared';
import { Event } from '../models/index.js';
import { env } from '../config/env.js';
import { inTransaction } from '../config/database.js';
import { enqueue } from '../jobs/queue.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { AppError, badRequest, conflict, notFound } from '../utils/errors.js';
import { applyToState, findDrift, getState, saveBaseline, stateAtVersion } from './state.service.js';
import { assertEventQuota, recordEvents } from './usage.service.js';
import { markSeen } from './connection.service.js';

const { canonicalJson, diff, isSafePath, redact, serialize, SerializationError } = shared;
const MAX_CHANGED_FIELDS = 500;
const isDelete = (op) => op.endsWith('DELETE');

// ------------------------------------------------------------------ capture

/**
 * Validates and cleans one change, and decides what to store. Redaction runs here even though
 * the SDK already did it, because direct API callers may not use the SDK.
 */
function prepare(project, input) {
  const excluded = project.settings.excludedFields;
  const redactedFields = new Set(input.redactedFields || []);
  const clean = (record, side) => {
    if (!record) return undefined;
    try {
      const result = redact(serialize(record), excluded);
      result.redacted.forEach((f) => redactedFields.add(f));
      return result.value;
    } catch (error) {
      if (error instanceof SerializationError) throw badRequest('INVALID_RECORD', `"${side}" ${error.message}`);
      throw error;
    }
  };
  const before = clean(input.before, 'before');
  const after = clean(input.after, 'after');

  let payload;
  if (input.operation === 'CREATE') payload = { snapshot: after };
  else if (isDelete(input.operation)) payload = { snapshot: before };
  else payload = { changes: diff(before, after) };

  const changedFields = payload.changes?.map((c) => c.field) ?? [];
  const unsafe = changedFields.find((f) => !isSafePath(f));
  if (unsafe !== undefined) throw badRequest('INVALID_FIELD_NAME', `The field name "${unsafe.slice(0, 60)}" cannot be tracked. Names may not be empty or start with "$"`);
  if (changedFields.length > MAX_CHANGED_FIELDS) throw badRequest('TOO_MANY_FIELDS', `One event can hold at most ${MAX_CHANGED_FIELDS} changed fields`);

  const sizeBytes = Buffer.byteLength(JSON.stringify({ before, after }));
  if (sizeBytes > env.MAX_EVENT_BYTES) {
    throw new AppError(413, 'EVENT_TOO_LARGE', `This event is ${Math.ceil(sizeBytes / 1024)} KB. The limit is ${Math.floor(env.MAX_EVENT_BYTES / 1024)} KB`);
  }
  return { before, after, payload, changedFields, redactedFields: [...redactedFields].slice(0, 500) };
}

async function storeEvent(project, input, req) {
  const { before, payload, changedFields, redactedFields } = prepare(project, input);
  if (input.operation.endsWith('UPDATE') && !changedFields.length) return { skipped: true, reason: 'NO_CHANGES', redactedFields };

  const key = { project: project._id, resource: input.resource, resourceId: input.resourceId };
  const metadata = input.metadata ? JSON.stringify(redact(input.metadata, project.settings.excludedFields).value) : undefined;
  const payloadHash = shared.sha256Hex(canonicalJson({ ...key, project: project.publicId, operation: input.operation, payload }));

  const known = await getState(key);
  if (before && !isDelete(input.operation)) {
    if (!known) await saveBaseline({ ...key, redactedFields, resourceLabel: input.resourceLabel, occurredAt: input.occurredAt || new Date() }, before);
    else {
      const drift = findDrift(known.state, before);
      if (drift.length) payload.drift = drift;
    }
  }

  const stored = encodePayload(payload);
  let event;
  try {
    event = await Event.create({
      ...key,
      operation: input.operation,
      resourceLabel: input.resourceLabel || known?.resourceLabel,
      payload: stored, payloadHash, sizeBytes: stored.data.length,
      changedFields, redactedFields,
      actor: input.actor, metadata,
      requestId: input.requestId || req?.id,
      idempotencyKey: input.idempotencyKey,
      bulkId: input.bulkId,
      occurredAt: input.occurredAt || new Date(),
      status: 'PENDING',
      source: input.source || 'api',
      recoveryId: input.recoveryId,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await Event.findOne({ project: project._id, idempotencyKey: input.idempotencyKey }).select('+payloadHash');
    if (existing.payloadHash !== payloadHash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different change');
    }
    // A retry may arrive after the event was stored but before it was committed.
    if (input.status === 'COMMITTED' && existing.status === 'PENDING') return { event: await commitEvent(existing), duplicate: true };
    return { event: existing, duplicate: true };
  }
  if (input.status === 'COMMITTED') event = await commitEvent(event);
  return { event };
}

/** Records one change. Returns { event } or { skipped }. */
export async function captureEvent(project, input, req) {
  await assertEventQuota(project, 1);
  const result = await storeEvent(project, input, req);
  if (result.event && !result.duplicate) {
    await recordEvents(project, 1, result.event.sizeBytes);
    markSeen(project, { lastEventAt: true }).catch(() => {});
  }
  return result;
}

/**
 * Records many changes. Items succeed or fail on their own. Changes to the same record keep
 * their order; different records are processed in parallel.
 */
export async function captureBatch(project, inputs, req) {
  await assertEventQuota(project, inputs.length);
  const results = new Array(inputs.length);
  const groups = new Map();
  inputs.forEach((input, index) => {
    const id = `${input.resource}\n${input.resourceId}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(index);
  });
  const queue = [...groups.values()];
  const worker = async () => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      for (const index of group) {
        try {
          results[index] = { ok: true, ...(await storeEvent(project, inputs[index], req)) };
        } catch (error) {
          // A server fault must fail the whole request so that the client retries it.
          if (!(error instanceof AppError)) throw error;
          results[index] = { ok: false, error: { code: error.code, message: error.message } };
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: 8 }, worker));
  } finally {
    // Also after a failure: the client retries, and what was stored then counts as duplicate.
    const created = results.filter((r) => r?.ok && r.event && !r.duplicate);
    await recordEvents(project, created.length, created.reduce((sum, r) => sum + r.event.sizeBytes, 0));
  }
  markSeen(project, { lastEventAt: true }).catch(() => {});
  return results;
}

// ---------------------------------------------------------------- lifecycle

const SETTLED_AS = { commit: 'COMMITTED', fail: 'FAILED', cancel: 'CANCELLED' };

/** Moves an event from PENDING to COMMITTED and gives it the record's next version. */
export async function commitEvent(event, outerSession) {
  const work = async (session) => {
    const payload = decodePayload(event.payload);
    const now = new Date();
    // Claiming the event first means two concurrent commits cannot both advance the version.
    const claimed = await Event.updateOne({ _id: event._id, status: 'PENDING' }, { $set: { status: 'COMMITTED', committedAt: now, settledAt: now } }, { session });
    if (!claimed.modifiedCount) return Event.findById(event._id).session(session);
    let applied;
    try {
      applied = await applyToState(event, payload, session);
    } catch (error) {
      // Without a transaction nothing is rolled back for us. COMMITTED without a version must not stay.
      if (!session) await Event.updateOne({ _id: event._id, version: null }, { $set: { status: 'PENDING' }, $unset: { committedAt: '', settledAt: '' } });
      throw error;
    }
    const { version, effect, late } = applied;
    const updated = await Event.findOneAndUpdate({ _id: event._id }, { $set: { version, ...(effect ? { effect: encodePayload(effect) } : {}), ...(late ? { confirmedLate: true } : {}) } }, { session, returnDocument: 'after' });
    return updated;
  };
  if (outerSession) return work(outerSession);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const committed = await inTransaction(work);
      if (event.source === 'api') {
        await enqueue('detection.evaluate', { project: String(event.project) }, {
          dedupeKey: `detect:${event.project}`, releaseKeyOnStart: true, delayMs: 250,
        });
      }
      return committed;
    } catch (error) {
      // Two first-ever events for the same record raced to create its state. Run again.
      if (error.code !== 11000 || attempt >= 5) throw error;
    }
  }
}

/** Repeating the same transition is harmless; asking for a different one is an error. */
export async function settleEvent(event, action, reason) {
  const target = SETTLED_AS[action];
  let result = event;
  if (event.status === 'PENDING') {
    result = action === 'commit' ? await commitEvent(event) : await Event.findOneAndUpdate(
      { _id: event._id, status: 'PENDING' },
      { $set: { status: target, statusReason: reason, settledAt: new Date() } },
      { returnDocument: 'after' },
    ) || await Event.findById(event._id);
  }
  if (result.status !== target) {
    throw conflict('EVENT_ALREADY_SETTLED', `This event is already ${result.status} and cannot become ${target}`);
  }
  return result;
}

// ------------------------------------------------------------------ reading

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const encodeCursor = (e) => Buffer.from(`${e.occurredAt.getTime()}:${e._id}`).toString('base64url');
function decodeCursor(cursor) {
  const match = /^(\d{1,15}):([0-9a-f]{24})$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (!match) throw badRequest('INVALID_CURSOR', 'The cursor is not valid');
  return { at: new Date(Number(match[1])), id: match[2] };
}

export function buildEventFilter(projectIds, q) {
  const filter = { project: projectIds.length === 1 ? projectIds[0] : { $in: projectIds } };
  const and = [];
  if (q.resource) filter.resource = q.resource;
  if (q.resourceId) filter.resourceId = q.resourceId;
  if (q.operation) filter.operation = { $in: q.operation };
  if (q.status) filter.status = q.status;
  if (q.actor) filter['actor.id'] = q.actor;
  if (q.field) filter.changedFields = q.field;
  if (q.bulkId) filter.bulkId = q.bulkId;
  if (q.from || q.to) filter.occurredAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.q) {
    const contains = new RegExp(escapeRegex(q.q), 'i');
    const starts = new RegExp(`^${escapeRegex(q.q)}`);
    and.push({ $or: [{ publicId: q.q }, { resourceId: starts }, { resourceLabel: contains }, { 'actor.name': contains }, { 'actor.id': starts }, { changedFields: starts }, { recoveryId: q.q }] });
  }
  if (and.length) filter.$and = and;
  return filter;
}

const COUNT_CAP = 10_000;

export async function listEvents(scope, q) {
  const filter = buildEventFilter(scope.ids, q);
  const direction = q.sort === 'asc' ? 1 : -1;
  const page = { ...filter };
  if (q.cursor) {
    const { at, id } = decodeCursor(q.cursor);
    const op = direction === 1 ? '$gt' : '$lt';
    page.$and = [...(filter.$and || []), { $or: [{ occurredAt: { [op]: at } }, { occurredAt: at, _id: { [op]: id } }] }];
  }
  const [rows, total] = await Promise.all([
    Event.find(page).sort({ occurredAt: direction, _id: direction }).limit(q.limit + 1).lean(),
    Event.countDocuments(filter, { limit: COUNT_CAP }),
  ]);
  const items = rows.slice(0, q.limit);
  return {
    items: items.map((e) => serializeEvent(e, scope.byId.get(String(e.project))?.project, { detail: q.include === 'changes' })),
    meta: { limit: q.limit, total, totalIsCapped: total === COUNT_CAP, nextCursor: rows.length > q.limit ? encodeCursor(items.at(-1)) : null },
  };
}

/** Field-level changes of any event, including creates and deletes. */
export function eventChanges(event) {
  const payload = decodePayload(event.payload);
  if (payload.changes) return payload.changes;
  if (!payload.snapshot) return [];
  return isDelete(event.operation)
    ? Object.entries(payload.snapshot).map(([field, before]) => ({ field, before }))
    : Object.entries(payload.snapshot).map(([field, after]) => ({ field, after }));
}

export function serializeEvent(e, project, { detail = false } = {}) {
  const payload = detail ? decodePayload(e.payload) : null;
  return {
    id: e.publicId,
    projectId: project?.publicId,
    projectName: project?.name,
    resource: e.resource, resourceId: e.resourceId, resourceLabel: e.resourceLabel || null,
    operation: e.operation, status: e.status, statusReason: e.statusReason || null,
    version: e.version ?? null,
    confirmedLate: e.confirmedLate || false,
    changedFields: e.changedFields,
    redactedFields: e.redactedFields,
    actor: e.actor ? { id: e.actor.id, type: e.actor.type, name: e.actor.name } : null,
    requestId: e.requestId || null, idempotencyKey: e.idempotencyKey || null, bulkId: e.bulkId || null,
    source: e.source, recoveryId: e.recoveryId || null, sizeBytes: e.sizeBytes,
    occurredAt: e.occurredAt, committedAt: e.committedAt || null, createdAt: e.createdAt,
    ...(detail ? {
      changes: eventChanges(e), drift: payload.drift || [], metadata: e.metadata ? JSON.parse(e.metadata) : null,
    } : {}),
  };
}

export async function resourceHistory(project, { resource, resourceId }, q) {
  const key = { project: project._id, resource, resourceId };
  const state = await getState(key);
  const { items, meta } = await listEvents(
    { ids: [project._id], byId: new Map([[String(project._id), { project }]]) },
    { ...q, resource, resourceId, include: 'changes' },
  );
  if (!state && !items.length) throw notFound('Record history');
  return {
    items,
    meta: {
      ...meta,
      record: state && {
        resource, resourceId, label: state.resourceLabel || null, currentVersion: state.version, deleted: state.deleted,
        state: state.state, redactedFields: state.redactedFields,
      },
    },
  };
}

export async function compareVersions(project, { resource, resourceId }, { from, to }) {
  const key = { project: project._id, resource, resourceId };
  const left = await stateAtVersion(key, from);
  const toVersion = to ?? left.current.version;
  const right = await stateAtVersion(key, toVersion);
  const exists = (s) => Boolean(s.state) && !s.deleted;
  return {
    resource, resourceId, from, to: toVersion, currentVersion: left.current.version,
    fromExists: exists(left), toExists: exists(right),
    changes: diff(exists(left) ? left.state : {}, exists(right) ? right.state : {}),
  };
}

/** Before, after and current value for every field this event touched. */
export async function compareEvent(event, project) {
  const state = await getState(event);
  return {
    event: serializeEvent(event, project, { detail: true }),
    currentVersion: state?.version ?? null,
    currentlyDeleted: state?.deleted ?? false,
    fields: eventChanges(event).map((c) => ({
      ...c, ...(state && !state.deleted && shared.hasPath(state.state, c.field) ? { current: shared.getPath(state.state, c.field) } : {}),
    })),
  };
}
