'use strict';

const OPERATIONS = Object.freeze(['CREATE', 'UPDATE', 'DELETE', 'BULK_UPDATE', 'BULK_DELETE', 'RESTORE']);

/**
 * PENDING    UNDO has the change, but the customer's database write is unconfirmed.
 * COMMITTED  The customer confirmed the write. Only these events can be restored.
 * FAILED     The customer's write failed.
 * CANCELLED  The customer abandoned the write.
 */
const EVENT_STATUS = Object.freeze(['PENDING', 'COMMITTED', 'FAILED', 'CANCELLED']);

const RECOVERY_STATUS = Object.freeze([
  'PENDING_APPROVAL', 'QUEUED', 'EXECUTING', 'SUCCEEDED', 'FAILED', 'CONFLICT', 'CANCELLED', 'EXPIRED',
]);
const ACTIVE_RECOVERY_STATUSES = Object.freeze(['PENDING_APPROVAL', 'QUEUED', 'EXECUTING']);

/** What a customer backend may answer to a restore request. */
const RESTORE_RESULT = Object.freeze(['applied', 'conflict', 'failed', 'unsupported']);

/**
 * What an API key may do. A key holds a list of these; a route names the ones it needs. No scope
 * includes another. A key stored without a list (created before scopes existed) holds all of them.
 */
const SCOPES = Object.freeze(['events:write', 'restores:handle', 'history:read', 'restores:request', 'restores:approve', 'incidents:write']);

const SCOPE_INFO = Object.freeze({
  'events:write': { label: 'Record changes', description: 'Send changes, settle its pending changes, and list pending changes to reconcile them.' },
  'restores:handle': { label: 'Apply restores', description: 'Register what it can restore, take approved restores and report their results.' },
  'history:read': { label: 'Read history', description: 'Read recorded changes, record history, restore previews, restore requests and incidents.' },
  'restores:request': { label: 'Request restores', description: 'Create and cancel restore requests. Needs Read history as well.' },
  'restores:approve': { label: 'Approve restores', description: 'Approve restores that an API key requested, and only when the project allows API approval.' },
  'incidents:write': { label: 'Report incidents', description: 'Open incidents from its own monitoring.' },
});

/** Named sets offered when a key is created. */
const SCOPE_PRESETS = Object.freeze({
  connector: Object.freeze(['events:write', 'restores:handle']),
  developer: Object.freeze(['events:write', 'restores:handle', 'history:read', 'restores:request', 'incidents:write']),
});

module.exports = { OPERATIONS, EVENT_STATUS, RECOVERY_STATUS, ACTIVE_RECOVERY_STATUSES, RESTORE_RESULT, SCOPES, SCOPE_INFO, SCOPE_PRESETS };
