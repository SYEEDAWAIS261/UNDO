'use strict';

/*
 * Diagnostics that may leave the application: a code from a fixed list, an error class name, a
 * safe field path and a correlation ID. Never an error message: validation and cast errors quote
 * the values they rejected, and custom code can put anything in a message. Logs are not treated as
 * private either, because they are often forwarded to outside services.
 *
 * The full error stays in the application: pass onRestoreError to the client to receive it.
 */

const crypto = require('node:crypto');
const { isSafeSkipPath } = require('@undo/shared');

const MESSAGES = Object.freeze({
  VALIDATION_FAILED: 'A value did not pass the schema validation',
  CAST_FAILED: 'A value could not be converted to the type the schema expects',
  NOT_IN_SCHEMA: 'A field is not part of the current schema',
  PROTECTED_FIELD: 'A field is protected and cannot be restored',
  CALCULATED_STORED: 'A field that the schema calculates is stored in the database inside the value to restore, and restoring would change it',
  WOULD_ERASE_PRIVATE_DATA: 'Restoring would erase private data that UNDO cannot see',
  SKIP_NOT_SUPPORTED: 'This restore would skip calculated fields, which needs a newer UNDO server. Nothing was written',
  PRIVACY_NEEDS_NEWER_SERVER: 'This restore involves private fields that a newer UNDO server is needed to verify without sending them. Nothing was written',
  NOTHING_RESTORED: 'Every requested field is calculated by the application, so nothing could be restored',
  CHECK_UNAVAILABLE: 'The application could not inspect the stored record to verify the restore',
  UNSAFE_PATH: 'The restore contains an unsafe field path',
  NO_HANDLER: 'No restore handler is registered for this resource',
  RECREATE_UNSUPPORTED: 'This handler cannot recreate deleted records',
  HANDLER_EXCEPTION: 'The restore handler threw an error. Details are in your application only',
  HANDLER_FAILED: 'The restore handler reported a failure',
  RECORD_MISSING: 'The record no longer exists',
  RECORD_EXISTS: 'A record with this identifier already exists',
  UNIQUE_CONFLICT: 'Another record already uses a unique value from this one',
  LIVE_VALUE_CHANGED: 'The live value changed after this restore was prepared',
  CHANGED_DURING_RESTORE: 'The record changed while the restore was running',
  AFTER_RESTORE_FAILED: 'The value was restored, but afterRestore failed',
  LEDGER_SAVE_FAILED: 'The restore was applied, but the restore ledger could not be saved',
});

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const CLASS = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

const newCorrelationId = () => `corr_${crypto.randomBytes(9).toString('base64url')}`;

const safeCode = (code, fallback = 'HANDLER_FAILED') => (typeof code === 'string' && CODE.test(code) ? code : fallback);
const safeClass = (error) => {
  const name = error?.constructor?.name || error?.name;
  return typeof name === 'string' && CLASS.test(name) ? name : 'Error';
};
const safeField = (field) => (typeof field === 'string' && isSafeSkipPath(field) ? field : undefined);

/** A fixed sentence for a code. Unknown codes get a general sentence. */
const messageFor = (code) => MESSAGES[code] || MESSAGES.HANDLER_FAILED;

/** A failure that may be reported: code, class, field and a message that comes from the list. */
function failure(code, { field, error, correlationId } = {}) {
  const c = safeCode(code);
  return {
    status: 'failed', code: c, message: messageFor(c),
    ...(safeField(field) ? { field: safeField(field) } : {}),
    ...(error ? { errorClass: safeClass(error) } : {}),
    ...(correlationId ? { correlationId } : {}),
  };
}

/** Turns a Mongoose validation or cast error into a code and the path it concerned. */
function describeValidation(error) {
  const errors = error?.errors && typeof error.errors === 'object' ? Object.values(error.errors) : [];
  const first = errors[0] || error;
  const cast = first?.name === 'CastError' || first?.kind === 'ObjectId' || error?.name === 'CastError';
  return { code: cast ? 'CAST_FAILED' : 'VALIDATION_FAILED', field: safeField(first?.path) };
}

/**
 * An error as the SDK may log or keep it: its code, or its class, and an HTTP status. Never its
 * message, which can quote a value, a record or a server's own text.
 */
function describeError(error) {
  const code = typeof error?.code === 'string' && CODE.test(error.code) ? error.code : safeClass(error);
  return `${code}${Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : ''}`;
}

module.exports = { MESSAGES, messageFor, safeCode, safeClass, safeField, failure, describeValidation, describeError, newCorrelationId };
