'use strict';

const { isEqual, isSafePath } = require('@undo/shared');
const { failure, messageFor, newCorrelationId } = require('./diagnostics');

/** Where a handler leaves the original error for onError. Symbols never reach JSON or BSON. */
const RAW_ERROR = Symbol('undo.rawError');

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

  /**
   * Runs one restore. Always resolves to a result object; it does not throw.
   *
   * @param {object} restore the instruction from UNDO
   * @param {{ excludeFields?: string[], onError?: Function }} [options]
   *   excludeFields are removed from everything that is reported. onError receives the full error
   *   of a failed restore inside the application; it never leaves it.
   */
  async execute(restore, { excludeFields = [], onError } = {}) {
    const correlationId = newCorrelationId();
    const base = { recoveryId: restore?.recoveryId, resource: restore?.resource, resourceId: restore?.resourceId };
    const report = (error) => {
      if (!error || typeof onError !== 'function') return;
      try { onError(error, { correlationId, recoveryId: base.recoveryId, resource: base.resource, resourceId: base.resourceId }); } catch { /* the hook must not change the result */ }
    };
    try {
      const previous = await this.ledger.get(restore.recoveryId);
      // Entries written by older versions hold the raw result: they are cleaned like a new one.
      if (previous) return { ...(previous.sanitized ? previous : finalize(restore, previous, { excludeFields, correlationId })), sanitized: true, replayed: true };

      const handler = this.handlers.get(restore.resource);
      if (!handler) return { ...base, status: 'unsupported', code: 'NO_HANDLER', message: messageFor('NO_HANDLER'), correlationId };
      if (restore.mode === 'recreate' && typeof handler.recreate !== 'function') {
        return { ...base, status: 'unsupported', code: 'RECREATE_UNSUPPORTED', message: messageFor('RECREATE_UNSUPPORTED'), correlationId };
      }
      const unsafe = (restore.changes || []).find((c) => !isSafePath(c.field));
      if (unsafe) return { ...base, ...failure('UNSAFE_PATH', { correlationId }) };

      // An older UNDO server cannot verify a value that is kept private. Refuse before writing,
      // rather than send the private value or leave a restore that cannot be verified.
      if (excludeFields.length && !restore.accepts?.privateChecks) {
        const may = typeof handler.mayRedact === 'function' ? handler.mayRedact(restore, excludeFields) : mightRedact(restore, excludeFields);
        if (may) return { ...base, ...failure('PRIVACY_NEEDS_NEWER_SERVER', { correlationId }) };
      }

      const context = { ledger: this.ledger, excludeFields };
      const outcome = restore.mode === 'recreate'
        ? await handler.recreate(restore, context)
        : await handler.applyFields(restore, context);
      report(outcome?.[RAW_ERROR]);
      const result = { ...finalize(restore, outcome || {}, { excludeFields, correlationId }), sanitized: true };
      // A conflict or failure may be resolved later, so only successes are remembered. The ledger
      // keeps the finished result, private values already removed, so a replay sends the same.
      if (result.status === 'applied') {
        await this.ledger.save(restore.recoveryId, result).catch((error) => {
          report(error);
          result.warningCode = 'LEDGER_SAVE_FAILED';
        });
      }
      return result;
    } catch (error) {
      report(error);
      return { ...base, ...failure('HANDLER_EXCEPTION', { error, correlationId }) };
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

module.exports = { HandlerRegistry, createMemoryLedger, findConflicts, isAlreadyApplied, pickValues, own, RAW_ERROR };

// Loaded last: private-checks uses nothing from this file, but keeps the require order simple.
const { finalize, mightRedact } = require('./private-checks');
