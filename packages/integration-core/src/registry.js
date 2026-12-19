'use strict';

const { isEqual, isSafePath } = require('@undo/shared');

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** Remembers finished restores for this process only. Use createMongoLedger in production. */
function createMemoryLedger(limit = 1000) {
  const results = new Map();
  return {
    async get(recoveryId) { return results.get(recoveryId) || null; },
    async save(recoveryId, result) {
      results.set(recoveryId, result);
      if (results.size > limit) results.delete(results.keys().next().value);
    },
  };
}

/**
 * Holds one restore handler per resource type and runs approved restores through them.
 *
 * A handler is:
 *   applyFields(restore)  required  write selected fields, only if live values match `expected`
 *   recreate(restore)     optional  insert a deleted record again
 *   label, criticalFields optional  shown in the dashboard
 */
class HandlerRegistry {
  constructor({ ledger } = {}) {
    this.handlers = new Map();
    this.ledger = ledger || createMemoryLedger();
  }

  register(resource, handler) {
    if (typeof resource !== 'string' || !resource) throw new TypeError('A resource name is required');
    if (!handler || typeof handler.applyFields !== 'function') {
      throw new TypeError(`The handler for "${resource}" must define applyFields()`);
    }
    this.handlers.set(resource, handler);
    return this;
  }

  describe() {
    return [...this.handlers].map(([resource, h]) => ({
      resource,
      label: h.label || resource,
      capabilities: { restoreFields: true, recreate: typeof h.recreate === 'function' },
    }));
  }

  /** Runs one restore. Always resolves to a result object; it does not throw. */
  async execute(restore) {
    const base = { recoveryId: restore?.recoveryId, resource: restore?.resource, resourceId: restore?.resourceId };
    try {
      const previous = await this.ledger.get(restore.recoveryId);
      if (previous) return { ...previous, replayed: true };

      const handler = this.handlers.get(restore.resource);
      if (!handler) return { ...base, status: 'unsupported', message: `No restore handler is registered for "${restore.resource}"` };
      if (restore.mode === 'recreate' && typeof handler.recreate !== 'function') {
        return { ...base, status: 'unsupported', message: `The "${restore.resource}" handler cannot recreate deleted records` };
      }
      const unsafe = (restore.changes || []).find((c) => !isSafePath(c.field));
      if (unsafe) return { ...base, status: 'failed', message: 'The restore contains an unsafe field path' };

      const outcome = restore.mode === 'recreate'
        ? await handler.recreate(restore, { ledger: this.ledger })
        : await handler.applyFields(restore, { ledger: this.ledger });
      const result = { ...base, ...outcome };
      // A conflict or failure may be resolved later, so only successes are remembered.
      if (result.status === 'applied') {
        // The write is done. Failing to remember it must not turn a success into a failure; a
        // repeated instruction is then recognized because the values already match.
        await this.ledger.save(restore.recoveryId, result).catch((error) => {
          result.warning = [result.warning, `The restore ledger could not be saved: ${error.message}`].filter(Boolean).join('. ');
        });
      }
      return result;
    } catch (error) {
      return { ...base, status: 'failed', message: error.message || 'The restore handler threw an error' };
    }
  }
}

/** Fields whose live value is not what UNDO expected. `current` is serialized record data. */
function findConflicts(current, changes, { getPath, hasPath }) {
  return changes.filter(({ field, expected }) => {
    const exists = hasPath(current, field);
    if (exists !== expected.exists) return true;
    return exists && !isEqual(getPath(current, field), expected.value);
  }).map((c) => c.field);
}

/** True when every field already holds its target value: an earlier attempt succeeded. */
function isAlreadyApplied(current, changes, { getPath, hasPath }) {
  return changes.every((c) => (c.action === 'unset'
    ? !hasPath(current, c.field)
    : hasPath(current, c.field) && isEqual(getPath(current, c.field), c.value)));
}

/** { field: { exists, value } } for the given fields. */
function pickValues(current, changes, { getPath, hasPath }) {
  const out = {};
  for (const { field } of changes) {
    out[field] = hasPath(current, field) ? { exists: true, value: getPath(current, field) } : { exists: false };
  }
  return out;
}

module.exports = { HandlerRegistry, createMemoryLedger, findConflicts, isAlreadyApplied, pickValues, own };
