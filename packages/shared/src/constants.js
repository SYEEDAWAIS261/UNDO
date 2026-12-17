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

module.exports = { OPERATIONS, EVENT_STATUS, RECOVERY_STATUS, ACTIVE_RECOVERY_STATUSES, RESTORE_RESULT };
