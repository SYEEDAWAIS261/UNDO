'use strict';

const { OPERATIONS, serialize, redact, diff, isSafePath, setPath } = require('@undo/shared');
const { UndoConfigError, UndoValidationError } = require('./errors');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const CAPTURE_OPERATIONS = OPERATIONS.filter((op) => op !== 'RESTORE');

function validateConfig(options) {
  if (!isObject(options)) throw new UndoConfigError('new Undo() needs an options object');
  const { projectId, publicKey, secretKey, baseUrl, failMode } = options;
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    throw new UndoConfigError('@undo/sdk must run on a server. A secret key in browser code is visible to everyone');
  }
  for (const [name, value, prefix] of [['projectId', projectId, 'project_'], ['publicKey', publicKey, 'undo_pk_'], ['secretKey', secretKey, 'undo_sk_']]) {
    if (typeof value !== 'string' || !value.startsWith(prefix)) {
      throw new UndoConfigError(`"${name}" is missing or malformed. It starts with "${prefix}"`);
    }
  }
  try { new URL(baseUrl); } catch { throw new UndoConfigError('"baseUrl" must be a full URL, for example https://api.example.com/api/v1'); }
  if (!['open', 'closed'].includes(failMode)) throw new UndoConfigError('"failMode" must be "open" or "closed"');
}

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new UndoValidationError(`"${name}" must be a non-empty string`);
  return value;
}

/** Accepts a string, number or ObjectId. */
function toId(value, name = 'resourceId') {
  if (value === undefined || value === null || (typeof value === 'object' && typeof value.toString !== 'function')) {
    throw new UndoValidationError(`"${name}" is required`);
  }
  return requireText(String(value), name);
}

/**
 * Builds the wire format of a change. Excluded and prohibited fields are removed here,
 * inside the customer's process, so they are never sent.
 */
function buildEvent(input, { excludeFields }) {
  if (!isObject(input)) throw new UndoValidationError('capture() needs an object describing the change');
  if (!CAPTURE_OPERATIONS.includes(input.operation)) {
    throw new UndoValidationError(`"operation" must be one of ${CAPTURE_OPERATIONS.join(', ')}`);
  }
  const event = {
    resource: requireText(input.resource, 'resource'),
    resourceId: toId(input.resourceId),
    operation: input.operation,
  };
  const redactedFields = [];
  for (const side of ['before', 'after']) {
    if (input[side] === undefined || input[side] === null) continue;
    let record;
    try { record = serialize(input[side]); } catch (error) { throw new UndoValidationError(`"${side}" could not be recorded: ${error.message}`, error); }
    if (!isObject(record)) throw new UndoValidationError(`"${side}" must be an object`);
    const clean = redact(record, excludeFields);
    event[side] = clean.value;
    redactedFields.push(...clean.redacted);
  }
  if (/UPDATE$/.test(event.operation) && !(event.before && event.after)) {
    throw new UndoValidationError('An update needs both "before" and "after"');
  }
  if (event.operation === 'CREATE' && !event.after) throw new UndoValidationError('A create needs "after"');
  if (/DELETE$/.test(event.operation) && !event.before) {
    throw new UndoValidationError('A delete needs "before", otherwise the record could not be recovered');
  }
  if (redactedFields.length) event.redactedFields = [...new Set(redactedFields)];

  if (input.actor !== undefined) {
    if (!isObject(input.actor)) throw new UndoValidationError('"actor" must be an object with an id');
    event.actor = { id: toId(input.actor.id, 'actor.id'), type: input.actor.type || 'user', ...(input.actor.name ? { name: String(input.actor.name) } : {}) };
  }
  for (const key of ['resourceLabel', 'requestId', 'bulkId', 'idempotencyKey', 'status']) {
    if (input[key] !== undefined) event[key] = requireText(String(input[key]), key);
  }
  // The field a label comes from lets UNDO hide the label wherever that field is private.
  // A label from an excluded field is not sent at all: it would reveal the field's value.
  if (input.resourceLabelField !== undefined) {
    const field = requireText(String(input.resourceLabelField), 'resourceLabelField');
    if (!isSafePath(field)) throw new UndoValidationError('"resourceLabelField" must be a field path such as "name"');
    if (labelIsExcluded(field, excludeFields)) delete event.resourceLabel;
    else if (event.resourceLabel !== undefined) event.resourceLabelField = field;
  }
  if (input.occurredAt !== undefined) event.occurredAt = new Date(input.occurredAt).toISOString();
  if (input.metadata !== undefined) event.metadata = redact(serialize(input.metadata), excludeFields).value;
  return event;
}

const labelIsExcluded = (field, excludeFields) => redact(setPath({}, field, 'x'), excludeFields).redacted.length > 0;

const hasChanges = (event) => !/UPDATE$/.test(event.operation) || diff(event.before, event.after).length > 0;

module.exports = { validateConfig, buildEvent, hasChanges, requireText, toId };
