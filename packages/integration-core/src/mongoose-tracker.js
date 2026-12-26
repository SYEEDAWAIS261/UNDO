'use strict';

const crypto = require('node:crypto');
const { serialize, diff, redact } = require('@undo/shared');
const { storedState } = require('./mongoose-state');
const { describeError } = require('./diagnostics');

const warnedTransform = new WeakSet();
const { timestampField } = require('./mongoose-handler');
const { runInTransaction, supportsTransactions } = require('./mongo-store');

const MAX_BULK = 500;

/**
 * Wraps writes to one Mongoose model so each write and its history entry succeed or fail together.
 *
 * On a replica set: the write and an outbox entry share one transaction.
 * On a standalone server: the change is recorded as PENDING, then the write runs, then it is
 * confirmed. A crash in between leaves a visible PENDING event for undo.reconcile() to settle.
 */
function createMongooseTracker({ undo, model, resource, outbox, labelField, ignoreFields = [] }) {
  const connection = model.db;
  const ignored = new Set(['_id', '__v', 'updatedAt', ...ignoreFields]);
  let transactional;

  // History records the stored state. A toObject transform is ignored, so data it used to hide
  // from toObject() is now visible to UNDO unless it is excluded. Said once per schema.
  const transform = model.schema.get('toObject')?.transform;
  if (typeof transform === 'function' && !warnedTransform.has(model.schema)) {
    warnedTransform.add(model.schema);
    undo?.logger?.warn?.(`[undo] The "${resource}" schema has a toObject transform. UNDO records stored data and ignores it. Exclude any field the transform hides (excludeFields or ignoreFields).`);
  }
  // A label is shown everywhere a record is named. It is not sent when it comes from a field that
  // is excluded or ignored, because it would reveal that field's value.
  const labelIsPrivate = Boolean(labelField) && (ignored.has(labelField) || ignored.has(labelField.split('.')[0])
    || redact(setLabel(labelField), undo?.excludeFields || []).redacted.length > 0);

  const snapshot = (doc) => {
    const record = storedState(doc);
    // Removed before serializing, so a binary field can be tracked around by ignoring it.
    for (const field of ignored) delete record[field];
    return serialize(record);
  };
  const describe = (doc, operation, states, context) => ({
    resource,
    resourceId: String(doc._id),
    ...(labelField && !labelIsPrivate && doc.get(labelField) ? { resourceLabel: String(doc.get(labelField)), resourceLabelField: labelField } : {}),
    operation,
    ...states,
    ...(context.actor ? { actor: context.actor } : {}),
    ...(context.metadata ? { metadata: context.metadata } : {}),
    ...(context.requestId ? { requestId: context.requestId } : {}),
    ...(context.bulkId ? { bulkId: context.bulkId } : {}),
  });

  /**
   * Without a transaction the change is recorded before it is written, so fields that a save() hook
   * changes are only known afterwards. They follow as a change of their own.
   */
  async function recordHookChanges({ event, doc }) {
    if (!event.after) return;
    const stored = snapshot(doc);
    if (!diff(event.after, stored).length) return;
    const { operation: _operation, after, before: _before, ...rest } = event;
    await undo.captureUpdate({ ...rest, before: after, after: stored, status: 'COMMITTED', metadata: { ...event.metadata, changedBy: 'save hook' } })
      .catch((error) => undo.logger?.warn?.(`[undo] Changes made by a save hook were not recorded: ${describeError(error)}`));
  }

  /**
   * prepare(session) loads documents and returns [{ event, write(session), doc }].
   * Nothing is written until every event has been built.
   */
  async function run(prepare) {
    transactional ??= await supportsTransactions(connection);
    if (transactional && outbox) {
      const docs = await runInTransaction(connection, async (session) => {
        const steps = await prepare(session);
        for (const step of steps) {
          await step.write(session);
          // save() hooks can change more fields. History has to show what was really stored.
          if (step.event.after) step.event.after = snapshot(step.doc);
        }
        await outbox.add(steps.map((s) => s.event), { session });
        return steps.map((s) => s.doc);
      });
      // Best effort: send now. The relay retries anything that does not get through.
      outbox.flush().catch(() => {});
      return docs;
    }
    const docs = [];
    for (const step of await prepare(null)) {
      await undo.track(step.event, () => step.write(null));
      await recordHookChanges(step);
      docs.push(step.doc);
    }
    return docs;
  }

  const updateStep = (doc, patch, operation, context) => {
    const before = snapshot(doc);
    const values = typeof patch === 'function' ? patch(doc) : patch;
    // Mongoose would ignore these without a word, and the write would be lost.
    const operator = Object.keys(values || {}).find((key) => key.startsWith('$'));
    if (operator) throw new TypeError(`"${operator}" is not supported. Return the new values instead: update(id, (doc) => ({ stock: doc.stock + 1 }))`);
    doc.set(values);
    const after = snapshot(doc);
    if (!diff(before, after).length) return null;
    return { doc, event: describe(doc, operation, { before, after }, context), write: (session) => doc.save({ session }) };
  };
  const deleteStep = (doc, operation, context) => ({
    doc, event: describe(doc, operation, { before: snapshot(doc) }, context), write: (session) => doc.deleteOne({ session }),
  });
  const findMany = async (filter, session) => {
    const docs = await model.find(filter).limit(MAX_BULK + 1).session(session);
    if (docs.length > MAX_BULK) throw new Error(`A tracked bulk operation can affect at most ${MAX_BULK} records. Split it into smaller filters.`);
    return docs;
  };

  return {
    async create(data, context = {}) {
      const [doc] = await run(async () => {
        const created = new model(data);
        // Mongoose normally adds this while saving, which is too late for the history entry.
        const createdAt = timestampField(model, 'createdAt');
        if (createdAt && !created.get(createdAt)) created.set(createdAt, new Date());
        await created.validate();
        return [{ doc: created, event: describe(created, 'CREATE', { after: snapshot(created) }, context), write: (session) => created.save({ session }) }];
      });
      return doc;
    },

    /** Returns the updated document, or null when it does not exist. */
    async update(id, patch, context = {}) {
      let found = null;
      await run(async (session) => {
        found = await model.findById(id).session(session);
        const step = found && updateStep(found, patch, 'UPDATE', context);
        return step ? [step] : [];
      });
      return found;
    },

    async delete(id, context = {}) {
      let found = null;
      await run(async (session) => {
        found = await model.findById(id).session(session);
        return found ? [deleteStep(found, 'DELETE', context)] : [];
      });
      return found;
    },

    async updateMany(filter, patch, context = {}) {
      const bulkId = crypto.randomUUID();
      const docs = await run(async (session) => (await findMany(filter, session))
        .map((doc) => updateStep(doc, patch, 'BULK_UPDATE', { ...context, bulkId })).filter(Boolean));
      return { count: docs.length, bulkId };
    },

    async deleteMany(filter, context = {}) {
      const bulkId = crypto.randomUUID();
      const docs = await run(async (session) => (await findMany(filter, session))
        .map((doc) => deleteStep(doc, 'BULK_DELETE', { ...context, bulkId })));
      return { count: docs.length, bulkId };
    },
  };
}

/** { a: { b: 'x' } } for "a.b": a probe that redact() can check against excludeFields. */
function setLabel(path) {
  const out = {};
  let node = out;
  const parts = path.split('.');
  parts.forEach((part, i) => { node[part] = i === parts.length - 1 ? 'x' : {}; node = node[part]; });
  return out;
}

module.exports = { createMongooseTracker };
