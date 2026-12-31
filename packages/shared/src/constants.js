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

/**
 * The v1 scopes, by name. A key stored without a list (created before scopes existed) holds exactly
 * these, never a scope added later: new scopes must not reach old keys by default.
 */
const V1_SCOPES = SCOPES;

/**
 * Protocol v2 scopes. Only a v2 key (mode single_instance or multi_instance) can hold them; a legacy
 * key never can (docs/protocol/v2/01 section 4.1).
 */
const V2_ONLY_SCOPES = Object.freeze(['connector:register', 'snapshots:write']);
/** Every scope a v2 key may hold: the v1 scopes keep their meaning there. */
const V2_SCOPES = Object.freeze([...SCOPES, ...V2_ONLY_SCOPES]);

const V2_SCOPE_INFO = Object.freeze({
  'connector:register': { label: 'Register connector', description: 'Register and re-register a connector instance and its capabilities (protocol v2).' },
  'snapshots:write': { label: 'Send snapshots', description: 'Send snapshots and stream reconciliation (protocol v2).' },
});

/** Credential modes. A key stored without a mode is legacy. */
const CREDENTIAL_MODES = Object.freeze(['legacy', 'single_instance', 'multi_instance']);

/** Named sets offered when a key is created. */
const SCOPE_PRESETS = Object.freeze({
  connector: Object.freeze(['events:write', 'restores:handle']),
  developer: Object.freeze(['events:write', 'restores:handle', 'history:read', 'restores:request', 'incidents:write']),
});

/** The set offered to a new v2 key. */
const V2_SCOPE_PRESETS = Object.freeze({
  connector: Object.freeze(['events:write', 'restores:handle', 'connector:register', 'snapshots:write']),
});

module.exports = {
  OPERATIONS, EVENT_STATUS, RECOVERY_STATUS, ACTIVE_RECOVERY_STATUSES, RESTORE_RESULT, SCOPES, SCOPE_INFO, SCOPE_PRESETS,
  V1_SCOPES, V2_ONLY_SCOPES, V2_SCOPES, V2_SCOPE_INFO, V2_SCOPE_PRESETS, CREDENTIAL_MODES,
};
