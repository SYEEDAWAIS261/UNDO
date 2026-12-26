'use strict';

/*
 * Turns a handler's raw outcome into the result that leaves the application.
 *
 *  1. Every check is worked out on the raw stored values, before anything is removed.
 *  2. excludeFields (and the fields that are always private) are removed from every value.
 *  3. For each obligation whose evidence was removed, a private check carries only true or false.
 *  4. Messages come from a fixed list. Nothing a handler wrote in free text is passed on.
 *
 * The result is also what the ledger keeps, so a replay sends exactly the same thing.
 */

const {
  redact, redactedPaths, getPath, hasPath, setPath, isEqual, isSafeSkipPath, removePaths, removeBelow,
  SKIP_REASONS, buildObligations, isRedacted,
} = require('@undo/shared');
const { messageFor, safeCode, safeField } = require('./diagnostics');

const STATUSES = new Set(['applied', 'conflict', 'failed', 'unsupported']);

function cleanSkipped(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter((s) => s && isSafeSkipPath(s.field) && SKIP_REASONS.includes(s.reason) && !seen.has(s.field) && seen.add(s.field))
    .slice(0, 500).map((s) => ({ field: s.field, reason: s.reason }));
}

/** Redacts a { field: { exists, value } } map. Returns the new map and the removed paths. */
function redactValues(values, excludeFields) {
  if (!values || typeof values !== 'object') return { values: undefined, removed: [] };
  const out = {};
  const removed = [];
  for (const [field, entry] of Object.entries(values)) {
    if (!isSafeSkipPath(field) || !entry || typeof entry !== 'object') continue;
    if (!entry.exists) { out[field] = { exists: false }; continue; }
    const red = redact(setPath({}, field, entry.value), excludeFields);
    removed.push(...redactedPaths(red.redacted));
    if (hasPath(red.value, field)) out[field] = { exists: true, value: getPath(red.value, field) };
  }
  return { values: out, removed };
}

const same = (a, b) => Boolean(a && b) && a.exists === b.exists && (!a.exists || isEqual(a.value, b.value));

function evaluate(obligation, restore, outcome, ignore) {
  const { check, field } = obligation;
  if (restore.mode === 'recreate') {
    const raw = outcome.record;
    if (!raw || typeof raw !== 'object') return false;
    if (check === 'absent') return !removePaths(raw, [field]).matched.length;
    const expected = removePaths(restore.record || {}, ignore).value;
    if (!Object.prototype.hasOwnProperty.call(raw, field)) return false;
    return isEqual(removePaths({ [field]: raw[field] }, ignore).value[field], expected[field]);
  }
  const after = outcome.after?.[obligation.location];
  if (check === 'unchanged') return same(outcome.before?.[field], outcome.after?.[field]);
  if (!after) return false;
  if (check === 'absent') return !after.exists || !removeBelow(after.value, obligation.location, [field]).matched.length;
  const change = (restore.changes || []).find((c) => c.field === field);
  if (!change) return false;
  if (change.action === 'unset') return after.exists === false;
  return after.exists === true && isEqual(removeBelow(after.value, field, ignore).value, removeBelow(change.value, field, ignore).value);
}

function finalize(restore, outcome, { excludeFields = [], correlationId } = {}) {
  const status = STATUSES.has(outcome?.status) ? outcome.status : 'failed';
  const result = {
    recoveryId: restore?.recoveryId, resource: restore?.resource, resourceId: restore?.resourceId,
    status, correlationId,
  };
  if (status !== 'applied') {
    const fallback = status === 'conflict' ? 'LIVE_VALUE_CHANGED' : status === 'unsupported' ? 'NO_HANDLER' : 'HANDLER_FAILED';
    result.code = safeCode(outcome?.code, fallback);
    result.message = messageFor(result.code);
    if (safeField(outcome?.field)) result.field = outcome.field;
    if (typeof outcome?.errorClass === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(outcome.errorClass)) result.errorClass = outcome.errorClass;
  }
  if (status === 'conflict') {
    if (Array.isArray(outcome.conflicts)) result.conflicts = outcome.conflicts.filter(isSafeSkipPath).slice(0, 500);
    if (outcome.resourceMissing) result.resourceMissing = true;
    const current = redactValues(outcome.current, excludeFields);
    if (current.values) result.current = current.values;
    return result;
  }
  if (status !== 'applied') return result;

  if (outcome.alreadyApplied) result.alreadyApplied = true;
  if (outcome.recreated) result.recreated = true;
  if (outcome.warningCode) result.warningCode = safeCode(outcome.warningCode, 'HANDLER_FAILED');
  const skippedFields = cleanSkipped(outcome.skippedFields);
  if (skippedFields.length) result.skippedFields = skippedFields;
  const skipped = skippedFields.map((s) => s.field);
  const privatePaths = Array.isArray(restore.privatePaths) ? restore.privatePaths.filter(isSafeSkipPath) : [];
  const ignore = [...skipped, ...privatePaths];

  let removed = [];
  if (restore.mode === 'recreate') {
    const red = redact(outcome.record && typeof outcome.record === 'object' ? outcome.record : {}, excludeFields);
    result.record = red.value;
    removed = redactedPaths(red.redacted);
  } else {
    const before = redactValues(outcome.before, excludeFields);
    const after = redactValues(outcome.after, excludeFields);
    if (before.values) result.before = before.values;
    if (after.values) result.after = after.values;
    removed = [...new Set([...before.removed, ...after.removed])];
  }
  if (removed.length) result.redactedFields = removed.slice(0, 500);

  const obligations = buildObligations({ mode: restore.mode === 'recreate' ? 'recreate' : 'fields', changes: restore.changes, record: restore.record, skipped, privatePaths });
  const checks = obligations.filter((o) => isRedacted(o, removed)).map((o) => ({ field: o.field, check: o.check, ok: evaluate(o, restore, outcome, ignore) }));
  if (checks.length) result.privateChecks = checks;
  return result;
}

/**
 * Whether excludeFields could remove something from this restore's report, for handlers without
 * their own mayRedact(): any value that is an object or a list could contain an excluded name.
 */
function mightRedact(restore, excludeFields) {
  if (!excludeFields?.length) return false;
  const names = excludeFields.filter((f) => !f.includes('.'));
  const touches = (field) => excludeFields.includes(field) || field.split('.').some((part) => names.includes(part));
  if (restore.mode === 'recreate') {
    return Object.entries(restore.record || {}).some(([field, value]) => touches(field) || (value !== null && typeof value === 'object'));
  }
  return (restore.changes || []).some((c) => touches(c.field) || (c.value !== null && typeof c.value === 'object'));
}

module.exports = { finalize, mightRedact };
