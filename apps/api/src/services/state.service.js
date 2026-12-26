import shared from '@undo/shared';
import { Event, ResourceState } from '../models/index.js';
import { decodePayload, encodePayload } from '../utils/payload.js';
import { AppError, notFound } from '../utils/errors.js';
import { lockIfOverLimit, markPrivate } from './history-view.js';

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

const isDelete = (event) => event.operation.endsWith('DELETE');

/** State of the record after an event. Returns { state, deleted }. */
export function advance(current, event, payload) {
  const base = current?.state || {};
  if (event.operation === 'CREATE' || payload.recreated) return { state: payload.snapshot, deleted: false };
  // Keep the last known contents of a deleted record; they are what a recreate uses.
  if (isDelete(event)) return { state: { ...base, ...(payload.snapshot || {}) }, deleted: true };
  return { state: applyChanges(applyChanges(base, payload.drift || []), payload.changes || []), deleted: false };
}

/** The opposite of advance(): state of the record before an event. A null state means no record. */
function rewind(current, event) {
  if (event.effect) {
    const { changes, deletedBefore, absentBefore } = decodePayload(event.effect);
    return { state: absentBefore ? null : revertChanges(current.state, changes), deleted: deletedBefore };
  }
  const payload = decodePayload(event.payload);
  if (event.operation === 'CREATE') return { state: null, deleted: false };
  if (payload.recreated) return { state: payload.snapshot, deleted: true };
  if (isDelete(event)) return { state: payload.snapshot || current.state, deleted: false };
  return { state: revertChanges(revertChanges(current.state, payload.changes || []), payload.drift || []), deleted: false };
}

const inTimeOrder = (a, b) => a.occurredAt - b.occurredAt || String(a._id).localeCompare(String(b._id));
const MAX_LATE_REPLAY = 1000;

/**
 * Confirmed events that have to be undone and applied again, newest version first. Empty when the
 * event is not late, null when part of them is no longer stored.
 *
 * The stretch starts before the first event that happened later than this one. It may itself hold
 * events that were confirmed late, so its start moves back until no event before it happened
 * later than any event inside it.
 */
async function eventsToReplay(current, event, session) {
  const key = { ...stateKey(event), version: { $exists: true } };
  let earliest = event;
  let start = current.version + 1;
  let since = [];
  for (;;) {
    const first = await Event.findOne({
      ...key, $or: [{ occurredAt: { $gt: earliest.occurredAt } }, { occurredAt: earliest.occurredAt, _id: { $gt: earliest._id } }],
    }).sort({ version: 1 }).select('version').session(session).lean();
    if (!first || first.version >= start) return since;
    start = first.version;
    since = await Event.find({ ...key, version: { $gte: start } }).sort({ version: -1 }).limit(MAX_LATE_REPLAY + 1).session(session).lean();
    if (since.length !== current.version - start + 1 || since.length > MAX_LATE_REPLAY) return null;
    earliest = [...since, event].sort(inTimeOrder)[0];
  }
}

/**
 * Works out the state after an event is confirmed.
 *
 * Changes can be confirmed in a different order than they happened: two requests overlap, or
 * reconcile() settles an old event hours later. A late event must not move the known state back
 * over a newer value. So the record is taken back to before the first event that happened later,
 * and everything since is applied again in the order it really happened.
 *
 * Returns { next, effect }. `effect` is what this confirmation changed. It is stored with the
 * event when the event's own data does not describe it, so that versions can still be rebuilt.
 */
async function confirm(current, event, payload, session) {
  if (!current) return { next: advance(null, event, payload) };
  let next;
  const since = current.version > 0 && current.lastEventAt >= event.occurredAt ? await eventsToReplay(current, event, session) : [];
  if (since === null) {
    next = { state: current.state, deleted: current.deleted }; // history is incomplete: keep what is known
  } else if (since.length) {
    const base = since.reduce(rewind, current);
    next = [...since, event].sort(inTimeOrder).reduce((state, e) => advance(state, e, e === event ? payload : decodePayload(e.payload)), base);
  } else {
    next = advance(current, event, payload);
  }
  // Versions are rebuilt by undoing events. When undoing this one from its own data would not give
  // back exactly the state it found, the difference is stored with it.
  const undone = rewind(next, { operation: event.operation, payload: event.payload });
  if (undone.deleted === current.deleted && isEqual(undone.state, current.state)) return { next, late: since?.length !== 0 };
  const effect = { changes: diff(current.state || {}, next.state || {}), deletedBefore: current.deleted, absentBefore: current.state === null };
  return { next, effect, late: since?.length !== 0 };
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Applies a committed event to the last known state and returns { version, effect, late }.
 * The version check in the filter makes concurrent commits retry instead of losing an update.
 */
export async function applyToState(event, payload, session) {
  const attempts = session ? 3 : 40;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await pause(Math.random() * 10 * attempt);
    const current = await getState(event, session);
    const { next, effect, late } = await confirm(current, event, payload, session);
    const fields = {
      state: encodePayload(next.state),
      deleted: next.deleted,
      lastEventAt: current?.lastEventAt > event.occurredAt ? current.lastEventAt : event.occurredAt,
      redactedFields: [...new Set([...(event.operation === 'CREATE' ? [] : current?.redactedFields || []), ...(event.redactedFields || [])])].slice(0, 500),
      // The label keeps its origin, so a label of known origin is not treated as unknown later.
      ...(event.resourceLabel ? { resourceLabel: event.resourceLabel, resourceLabelField: event.resourceLabelField || null } : {}),
    };
    // New private paths are added to a list that is never shortened, and flags are only ever set.
    const marks = markPrivate(event.redactedFields, { labelField: event.resourceLabelField });
    if (!current) {
      try {
        await ResourceState.create([{ ...stateKey(event), ...fields, ...(marks ? { privatePaths: marks.$addToSet.privatePaths.$each, ...marks.$set } : {}), version: 1 }], { session });
        if (marks) await lockIfOverLimit(stateKey(event), session);
        return { version: 1 };
      } catch (error) {
        // Inside a transaction a duplicate key aborts everything; commitEvent retries the whole.
        if (error.code !== 11000 || session) throw error;
      }
    } else {
      const updated = await ResourceState.updateOne(
        { _id: current._id, version: current.version },
        { $set: { ...fields, ...(marks?.$set || {}) }, $inc: { version: 1 }, ...(marks ? { $addToSet: marks.$addToSet } : {}) },
        { session },
      );
      if (updated.modifiedCount) {
        if (marks) await lockIfOverLimit(stateKey(event), session);
        return { version: current.version + 1, effect, late };
      }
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
      redactedFields: event.redactedFields || [], resourceLabel: event.resourceLabel, resourceLabelField: event.resourceLabelField || null, lastEventAt: event.occurredAt,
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
  if (side === 'before' && isDelete(events.at(-1))) {
    // The delete itself carried the last contents of the record, which can be more complete than
    // what earlier events showed. advance() kept them, so they are read from just after it.
    const after = events.slice(0, -1).reduce(rewind, current);
    if (after.deleted) return { state: after.state, deleted: false, current };
  }
  const { state, deleted } = events.reduce(rewind, current);
  return { state, deleted, current };
}

/** { exists, value } for one field. */
export const valueAt = (state, field) => (state && hasPath(state, field) ? { exists: true, value: getPath(state, field) } : { exists: false });

export const sameValue = (a, b) => a.exists === b.exists && (!a.exists || isEqual(a.value, b.value));

export { isPlainObject };
