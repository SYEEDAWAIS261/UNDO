'use strict';

const {
  serialize, diff, getPath, hasPath, setPath, redact, redactedPaths, isSafeSkipPath, isWithin, plain, removePaths, removeBelow,
} = require('@undo/shared');
const { findConflicts, isAlreadyApplied, pickValues, RAW_ERROR } = require('./registry');
const { storedState, schemaFor, classifyField, calculatedPaths, mayRedact } = require('./mongoose-state');
const { failure, describeValidation, messageFor } = require('./diagnostics');

const paths = { getPath, hasPath };

/**
 * Restore handler for a Mongoose model.
 *
 * Safety properties:
 *  - Only the selected fields are written, with $set and $unset. The document is never replaced.
 *  - The update filter repeats the live values that were just checked. If another write lands
 *    in between, the filter matches nothing and the restore reports a conflict.
 *  - Values go through the model's casting and validators before they are written.
 *  - What is read and written is the stored state: virtuals, getters and transforms play no part.
 *    Fields the schema calculates are skipped and reported, never written.
 *  - Private data that UNDO cannot see is never erased by replacing a value that contains it.
 *  - save() hooks do not run. Use `afterRestore` for side effects such as cache invalidation.
 *  - Failures carry codes and field paths, never error messages, which can quote values.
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

  /** The value is already written when this runs, so an error here is a warning, not a failure. */
  async function followUp(restore, resourceId) {
    try {
      await afterRestore?.({ restore, resourceId });
      return {};
    } catch (error) {
      return { warningCode: 'AFTER_RESTORE_FAILED', [RAW_ERROR]: error };
    }
  }

  const privateOf = (restore) => (Array.isArray(restore.privatePaths) ? restore.privatePaths.filter(isSafeSkipPath) : []);
  const wrap = (field, value) => setPath({}, field, value);

  async function applyFields(restore, context = {}) {
    const { changes, resourceId } = restore;
    const accepts = restore.accepts || {};
    const privatePaths = privateOf(restore);
    const blocked = changes.find((c) => !isWritable(c.field));
    if (blocked) return failure('PROTECTED_FIELD', { field: blocked.field });

    const raw = await load(resourceId);
    if (!raw) return { status: 'conflict', code: 'RECORD_MISSING', message: messageFor('RECORD_MISSING'), resourceMissing: true };
    const schema = schemaFor(model, raw);

    // Fields the schema calculates are not stored, so they are skipped, at the top or inside a value.
    const skippedTop = [];
    const nested = [];
    for (const c of changes) {
      if (classifyField(schema, c.field) === 'calculated') skippedTop.push(c.field);
      else if (c.action === 'set') nested.push(...calculatedPaths(schema, c.value, c.field));
    }
    const skips = [...new Set([...skippedTop, ...nested])];
    if (skips.length && !accepts.skippedFields) return failure('SKIP_NOT_SUPPORTED', { field: skips[0] });
    const writable = changes.filter((c) => !skippedTop.includes(c.field));
    if (!writable.length) return failure('NOTHING_RESTORED', { field: skippedTop[0] });
    // A strict schema ignores a value it does not define, even when the record holds a stray
    // copy of it. Refuse before writing rather than report a restore that changed nothing (D1).
    if (schema.options.strict !== false) {
      const unknown = writable.find((c) => c.action === 'set' && classifyField(schema, c.field) === 'unknown');
      if (unknown) return failure('NOT_IN_SCHEMA', { field: unknown.field });
    }
    const ignore = [...skips, ...privatePaths];

    // Only the affected fields are serialized, so an unrelated binary field cannot block a restore.
    const current = projectFields(raw, changes);
    for (const c of writable) {
      if (!hasPath(current, c.field)) continue;
      const live = getPath(current, c.field);
      // A calculated part that is nevertheless stored would be removed by writing the value.
      const storedCalc = nested.find((p) => isWithin(p, c.field) && removeBelow(live, c.field, [p]).matched.length);
      if (storedCalc) return failure('CALCULATED_STORED', { field: storedCalc });
      // Private parts UNDO does not hold would be erased, unless the value to restore carries them.
      const target = c.action === 'set' ? wrap(c.field, c.value) : {};
      const privateHere = privatePaths.find((p) => isWithin(p, c.field) && plain(p) !== plain(c.field)
        && removeBelow(live, c.field, [p]).matched.length && !removePaths(target, [p]).matched.length);
      if (privateHere) return failure('WOULD_ERASE_PRIVATE_DATA', { field: privateHere });
      const excluded = redactedPaths(redact(wrap(c.field, live), context.excludeFields || []).redacted)
        .find((p) => !removePaths(target, [p]).matched.length);
      if (excluded) return failure('WOULD_ERASE_PRIVATE_DATA', { field: excluded });
    }

    // Conflicts and replays are judged on stored values, without the skipped and private parts.
    const clean = (value, field) => removeBelow(value, field, ignore).value;
    const compared = writable.map((c) => ({
      ...c,
      ...(c.action === 'set' ? { value: clean(c.value, c.field) } : {}),
      expected: c.expected?.exists ? { exists: true, value: clean(c.expected.value, c.field) } : { exists: false },
    }));
    let cleanCurrent = current;
    for (const c of writable) if (hasPath(current, c.field)) cleanCurrent = setPath(cleanCurrent, c.field, clean(getPath(current, c.field), c.field));

    if (isAlreadyApplied(cleanCurrent, compared, paths)) {
      return { status: 'applied', alreadyApplied: true, before: pickValues(current, changes, paths), after: pickValues(current, changes, paths), ...skipped(skips) };
    }
    const conflicts = findConflicts(cleanCurrent, compared, paths);
    if (conflicts.length) {
      return { status: 'conflict', code: 'LIVE_VALUE_CHANGED', message: messageFor('LIVE_VALUE_CHANGED'), conflicts, current: pickValues(current, changes, paths) };
    }

    const doc = model.hydrate(raw);
    for (const c of compared) doc.set(c.field, c.action === 'unset' ? undefined : c.value);
    const invalid = await validationError(doc, compared.map((c) => c.field));
    if (invalid) return { ...failure(describeValidation(invalid).code, { field: describeValidation(invalid).field, error: invalid }), [RAW_ERROR]: invalid };

    const cast = storedState(doc);
    const filter = { _id: raw._id };
    const $set = {};
    const $unset = {};
    for (const c of compared) {
      filter[c.field] = exactMatch(raw, c.field);
      if (c.action === 'unset') $unset[c.field] = '';
      else if (!hasPath(cast, c.field)) return failure('NOT_IN_SCHEMA', { field: c.field });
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
    const replacesList = compared.some(({ field }) => [raw, cast].some((r) => Array.isArray(r[field.split('.')[0]])));
    if (versionKey && replacesList && typeof raw[versionKey] === 'number') update.$inc = { [versionKey]: 1 };
    const { matchedCount } = await model.collection.updateOne(filter, update);
    const stored = await load(resourceId);
    if (!matchedCount) {
      return {
        status: 'conflict', code: 'CHANGED_DURING_RESTORE', message: messageFor('CHANGED_DURING_RESTORE'),
        ...(stored ? { current: pickValues(projectFields(stored, changes), changes, paths) } : { resourceMissing: true }),
      };
    }
    return {
      ...await followUp(restore, resourceId),
      status: 'applied',
      // Raw stored values, read before and after the write, for every requested field, skipped ones
      // included: they show that a skipped field was not touched.
      before: pickValues(current, changes, paths),
      after: pickValues(projectFields(stored, changes), changes, paths),
      ...skipped(skips),
    };
  }

  async function recreate(restore) {
    const { resourceId, record } = restore;
    const accepts = restore.accepts || {};
    const existing = await load(resourceId);
    if (existing) return { status: 'conflict', code: 'RECORD_EXISTS', message: messageFor('RECORD_EXISTS'), current: describeExisting(existing) };

    const schema = schemaFor(model, record);
    const calculated = calculatedPaths(schema, record);
    if (calculated.length && !accepts.skippedFields) return failure('SKIP_NOT_SUPPORTED', { field: calculated[0] });
    // Calculated keys are removed before the document is built, so their setters never run.
    const clean = removePaths(record, [...calculated, ...privateOf(restore)]).value;
    if (!Object.keys(clean).length) return failure('NOTHING_RESTORED');

    const doc = new model({ ...clean, [idField]: resourceId });
    const now = new Date();
    const createdAt = timestampField(model, 'createdAt');
    const updatedAt = timestampField(model, 'updatedAt');
    if (createdAt && !doc.get(createdAt)) doc.set(createdAt, now);
    if (updatedAt) doc.set(updatedAt, now);
    const invalid = await validationError(doc);
    if (invalid) return { ...failure(describeValidation(invalid).code, { field: describeValidation(invalid).field, error: invalid }), [RAW_ERROR]: invalid };
    const toStore = storedState(doc);
    // Mongoose adds its version counter while saving, and this does not go through save().
    const { versionKey } = model.schema.options;
    if (versionKey) toStore[versionKey] = 0;
    // Strict schemas silently drop unknown fields. Refuse before writing an incomplete record.
    const lost = diff(clean, serialize(toStore)).find((c) => 'before' in c && c.field !== updatedAt);
    if (lost) return failure('NOT_IN_SCHEMA', { field: lost.field });
    try {
      await model.collection.insertOne(toStore);
    } catch (error) {
      if (error.code === 11000) return { status: 'conflict', code: 'UNIQUE_CONFLICT', message: messageFor('UNIQUE_CONFLICT') };
      throw error;
    }
    // Only the keys of the instruction are reported, skipped ones included, so their absence shows
    // and nothing else of the record leaves the application.
    const storedRecord = serialize(await load(resourceId)) || {};
    const reported = {};
    for (const key of Object.keys(record)) if (Object.prototype.hasOwnProperty.call(storedRecord, key)) reported[key] = storedRecord[key];
    return { ...await followUp(restore, resourceId), status: 'applied', recreated: true, record: reported, ...skipped(calculated) };
  }

  /** Whether excludeFields could remove something from what this restore reports (see registry). */
  function mayRedactFor(restore, excludeFields) {
    const schema = schemaFor(model, restore.record);
    const locations = restore.mode === 'recreate' ? Object.keys(restore.record || {}) : (restore.changes || []).map((c) => c.field);
    return locations.some((field) => mayRedact(schema, field, excludeFields));
  }

  return { label, applyFields, mayRedact: mayRedactFor, ...(allowRecreate ? { recreate } : {}) };
}

const skipped = (list) => (list.length ? { skippedFields: list.map((field) => ({ field, reason: 'calculated' })) } : {});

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
