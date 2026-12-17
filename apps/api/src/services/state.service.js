import shared from '@undo/shared';
import { Event, ResourceState } from '../models/index.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { AppError, notFound } from '../utils/errors.js';

const { applyChanges, revertChanges, diff, hasPath, getPath, isEqual, isPlainObject } = shared;
const MAX_REPLAY = 5000;

export const stateKey = (e) => ({ project: e.project, resource: e.resource, resourceId: e.resourceId });

export async function getState(key, session = null) {
  const doc = await ResourceState.findOne(stateKey(key)).session(session).lean();
  return doc && { ...doc, state: decodePayload(doc.state) };
}

/**
 * Differences between what UNDO last knew and what this event's `before` shows. They mean the
 * record was changed without UNDO being told.
 *
 * Fields that are absent from `before` are ignored: a caller may send a partial record, and an
 * absent field does not prove that it was removed.
 */
export function findDrift(known, before) {
  if (!known || !before) return [];
  return diff(known, before).filter((c) => 'after' in c);
}

/** State of the record after an event. Returns { state, deleted }. */
export function advance(current, event, payload) {
  const base = current?.state || {};
  if (event.operation === 'CREATE' || payload.recreated) return { state: payload.snapshot, deleted: false };
  if (event.operation === 'DELETE' || event.operation === 'BULK_DELETE') {
    // Keep the last known contents; they are what a recreate uses.
    return { state: { ...base, ...(payload.snapshot || {}) }, deleted: true };
  }
  return { state: applyChanges(applyChanges(base, payload.drift || []), payload.changes || []), deleted: false };
}

/**
 * Applies a committed event to the last known state and returns the record's new version.
 * The version check in the filter makes concurrent commits retry instead of losing an update.
 */
export async function applyToState(event, payload, session) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const current = await getState(event, session);
    const next = advance(current, event, payload);
    const fields = {
      state: encodePayload(next.state),
      deleted: next.deleted,
      lastEventAt: event.occurredAt,
      redactedFields: [...new Set([...(event.operation === 'CREATE' ? [] : current?.redactedFields || []), ...(event.redactedFields || [])])].slice(0, 500),
      ...(event.resourceLabel ? { resourceLabel: event.resourceLabel } : {}),
    };
    if (!current) {
      try {
        await ResourceState.create([{ ...stateKey(event), ...fields, version: 1 }], { session });
        return 1;
      } catch (error) {
        // Inside a transaction a duplicate key aborts everything; commitEvent retries the whole.
        if (error.code !== 11000 || session) throw error;
      }
    } else {
      const updated = await ResourceState.updateOne({ _id: current._id, version: current.version }, { $set: fields, $inc: { version: 1 } }, { session });
      if (updated.modifiedCount) return current.version + 1;
    }
  }
  throw new AppError(409, 'CONCURRENT_UPDATE', 'This record is being changed too quickly. Try again');
}

/**
 * Stores the first full picture of a record UNDO has not seen before, taken from `before`.
 * Without it, later versions of a record that existed before the integration could not be rebuilt.
 */
export async function saveBaseline(event, before) {
  await ResourceState.updateOne(stateKey(event), {
    $setOnInsert: {
      state: encodePayload(before), version: 0, deleted: false,
      redactedFields: event.redactedFields || [], resourceLabel: event.resourceLabel, lastEventAt: event.occurredAt,
    },
  }, { upsert: true });
}

/**
 * Rebuilds a record as it was at a version by undoing newer events, newest first.
 * Returns null state when the record did not exist then.
 */
export async function stateAtVersion(key, version, side = 'after') {
  const current = await getState(key);
  if (!current) throw notFound('Record history');
  const stopAt = side === 'before' ? version - 1 : version;
  if (version < 1 || version > current.version) throw notFound(`Version ${version}`);
  if (current.version - stopAt > MAX_REPLAY) {
    throw new AppError(422, 'HISTORY_TOO_LONG', `Version ${version} is more than ${MAX_REPLAY} changes old. Restore individual fields from the event instead`);
  }
  const events = await Event.find({ ...stateKey(key), version: { $gt: stopAt } }).sort({ version: -1 }).lean();
  if (events.length !== current.version - stopAt) {
    throw new AppError(410, 'HISTORY_EXPIRED', 'Part of this history is older than the retention period and was removed');
  }
  let { state, deleted } = current;
  for (const event of events) {
    const payload = decodePayload(event.payload);
    if (event.operation === 'CREATE') { state = null; deleted = false; }
    else if (payload.recreated) { state = payload.snapshot; deleted = true; }
    else if (event.operation.endsWith('DELETE')) { state = payload.snapshot || state; deleted = false; }
    else { state = revertChanges(revertChanges(state, payload.changes || []), payload.drift || []); deleted = false; }
  }
  return { state, deleted, current };
}

/** { exists, value } for one field. */
export const valueAt = (state, field) => (state && hasPath(state, field) ? { exists: true, value: getPath(state, field) } : { exists: false });

export const sameValue = (a, b) => a.exists === b.exists && (!a.exists || isEqual(a.value, b.value));

export { isPlainObject };
