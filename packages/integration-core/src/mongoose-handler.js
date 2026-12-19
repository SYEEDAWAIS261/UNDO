'use strict';

const { serialize, redact, diff, getPath, hasPath } = require('@undo/shared');
const { findConflicts, isAlreadyApplied, pickValues } = require('./registry');

const paths = { getPath, hasPath };

/**
 * Restore handler for a Mongoose model.
 *
 * Safety properties:
 *  - Only the selected fields are written, with $set and $unset. The document is never replaced.
 *  - The update filter repeats the live values that were just checked. If another write lands
 *    in between, the filter matches nothing and the restore reports a conflict.
 *  - Values go through the model's casting and validators before they are written.
 *  - save() hooks do not run. Use `afterRestore` for side effects such as cache invalidation.
 */
function createMongooseHandler({ model, label, idField = '_id', allowFields, protectedFields = [], allowRecreate = true, afterRestore }) {
  if (!model?.collection) throw new TypeError('createMongooseHandler needs a Mongoose model');
  const locked = new Set(['_id', '__v', idField, ...protectedFields]);
  const isWritable = (field) => {
    const root = field.split('.')[0];
    if (locked.has(root) || locked.has(field)) return false;
    return !allowFields || allowFields.includes(root) || allowFields.includes(field);
  };

  const castId = (resourceId) => model.schema.path(idField).cast(resourceId);
  const load = (resourceId) => model.collection.findOne({ [idField]: castId(resourceId) });
  const toRecord = (raw) => serialize(raw);

  /** The value is already written when this runs, so an error here is a warning, not a failure. */
  async function followUp(restore, resourceId) {
    try {
      await afterRestore?.({ restore, resourceId });
      return {};
    } catch (error) {
      return { warning: `afterRestore failed: ${error.message}` };
    }
  }

  async function applyFields(restore) {
    const { changes, resourceId } = restore;
    const blocked = changes.find((c) => !isWritable(c.field));
    if (blocked) return { status: 'failed', message: `"${blocked.field}" is protected and cannot be restored` };

    const raw = await load(resourceId);
    if (!raw) return { status: 'conflict', message: 'The record no longer exists', resourceMissing: true };

    // Only the affected fields are serialized, so an unrelated binary field cannot block a restore.
    const current = projectFields(raw, changes);
    if (isAlreadyApplied(current, changes, paths)) {
      const values = pickValues(current, changes, paths);
      return { status: 'applied', alreadyApplied: true, before: values, after: values };
    }
    const conflicts = findConflicts(current, changes, paths);
    if (conflicts.length) {
      return {
        status: 'conflict', conflicts, current: pickValues(current, changes, paths),
        message: `The live value changed after this restore was prepared: ${conflicts.join(', ')}`,
      };
    }

    const doc = model.hydrate(raw);
    for (const c of changes) doc.set(c.field, c.action === 'unset' ? undefined : c.value);
    const invalid = await validationError(doc, changes.map((c) => c.field));
    if (invalid) return { status: 'failed', message: invalid.message };

    const cast = doc.toObject({ depopulate: true, flattenMaps: true });
    const filter = { _id: raw._id };
    const $set = {};
    const $unset = {};
    for (const c of changes) {
      filter[c.field] = exactMatch(raw, c.field);
      if (c.action === 'unset') $unset[c.field] = '';
      else if (!hasPath(cast, c.field)) return { status: 'failed', message: `"${c.field}" is not part of the ${model.modelName} schema` };
      else $set[c.field] = getPath(cast, c.field);
    }
    const updatedAt = timestampField(model, 'updatedAt');
    if (updatedAt && !(updatedAt in $set)) $set[updatedAt] = new Date();

    const update = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;
    // As save() does when it replaces a list: a save that is still running with the old list must
    // not write to a position in the new one.
    const { versionKey } = model.schema.options;
    const replacesList = changes.some(({ field }) => [raw, cast].some((r) => Array.isArray(r[field.split('.')[0]])));
    if (versionKey && replacesList && typeof raw[versionKey] === 'number') update.$inc = { [versionKey]: 1 };
    const { matchedCount } = await model.collection.updateOne(filter, update);
    const stored = await load(resourceId);
    if (!matchedCount) {
      return {
        status: 'conflict', message: 'The record changed while the restore was running',
        ...(stored ? { current: pickValues(projectFields(stored, changes), changes, paths) } : { resourceMissing: true }),
      };
    }
    return {
      ...await followUp(restore, resourceId),
      status: 'applied',
      before: pickValues(current, changes, paths),
      after: pickValues(projectFields(stored, changes), changes, paths),
    };
  }

  async function recreate(restore) {
    const { resourceId, record } = restore;
    const existing = await load(resourceId);
    if (existing) {
      return { status: 'conflict', message: 'A record with this identifier already exists', current: describeExisting(existing) };
    }
    const doc = new model({ ...record, [idField]: resourceId });
    const now = new Date();
    const createdAt = timestampField(model, 'createdAt');
    const updatedAt = timestampField(model, 'updatedAt');
    if (createdAt && !doc.get(createdAt)) doc.set(createdAt, now);
    if (updatedAt) doc.set(updatedAt, now);
    const invalid = await validationError(doc);
    if (invalid) return { status: 'failed', message: `The record could not be recreated: ${invalid.message}` };
    const toStore = doc.toObject({ depopulate: true, flattenMaps: true });
    // Mongoose adds its version counter while saving, and this does not go through save().
    const { versionKey } = model.schema.options;
    if (versionKey) toStore[versionKey] = 0;
    // Strict schemas silently drop unknown fields. Refuse before writing an incomplete record.
    const lost = diff(record, serialize(toStore)).find((c) => 'before' in c && c.field !== updatedAt);
    if (lost) return { status: 'failed', message: `"${lost.field}" cannot be stored by the current ${model.modelName} schema` };
    try {
      await model.collection.insertOne(toStore);
    } catch (error) {
      if (error.code === 11000) return { status: 'conflict', message: 'Another record already uses a unique value from this one' };
      throw error;
    }
    return { ...await followUp(restore, resourceId), status: 'applied', recreated: true, record: redact(toRecord(await load(resourceId))).value };
  }

  return { label, applyFields, ...(allowRecreate ? { recreate } : {}) };
}

/** An existing record is reported by identifier only; its contents are not sent to UNDO. */
const describeExisting = (raw) => ({ _id: { exists: true, value: String(raw._id) } });

function projectFields(raw, changes) {
  const roots = new Set(changes.map((c) => c.field.split('.')[0]));
  const out = {};
  for (const root of roots) if (Object.prototype.hasOwnProperty.call(raw, root)) out[root] = raw[root];
  return serialize(out);
}

async function validationError(doc, fields) {
  try {
    await doc.validate(fields);
    return null;
  } catch (error) {
    return error;
  }
}

/** Filter condition matching exactly the stored value, distinguishing null from missing. */
function exactMatch(raw, field) {
  if (!hasPath(raw, field)) return { $exists: false };
  const value = getPath(raw, field);
  return value === null ? { $type: 'null' } : { $eq: value };
}

function timestampField(model, name) {
  const { timestamps } = model.schema.options;
  if (!timestamps) return null;
  if (timestamps === true || timestamps[name] === undefined || timestamps[name] === true) return name;
  return timestamps[name] || null;
}

module.exports = { createMongooseHandler, timestampField };
