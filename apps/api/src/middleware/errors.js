import { AppError, notFound } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { WriteNotConfirmedError } from '../config/database.js';
import { isDatabaseDown, isUncertainWrite } from '../utils/safe-error.js';

const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);

export const notFoundHandler = () => { throw notFound('Endpoint'); };

export function errorHandler(error, req, res, next) {
  if (res.headersSent) { next(error); return; }
  const known = toAppError(error, req.method);
  if (known.status >= 500) (req.log || logger).error({ err: error, requestId: req.id }, 'Request failed');
  // The outcome is unknown. A retry is safe only as one the server deduplicates (same idempotency
  // key), and then it does not need to wait for the majority: a short pause, as for SERVER_BUSY.
  if (known.code === 'WRITE_NOT_CONFIRMED') res.setHeader('Retry-After', '1');
  res.status(known.status).json({
    success: false,
    error: { code: known.code, message: known.message, ...(known.details ? { details: known.details } : {}), requestId: req.id },
  });
}

/** Maps infrastructure errors to safe messages. Anything unknown becomes a generic 500. */
function toAppError(error, method) {
  if (error instanceof AppError) return error;
  // A single write (no transaction) that the majority did not confirm in time. It may be saved.
  if (isUncertainWrite(error)) return new WriteNotConfirmedError(error);
  if (error.type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
  if (error.type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
  if (error instanceof URIError) return new AppError(400, 'INVALID_URL', 'The URL is not valid');
  if (error.code === 11000) return new AppError(409, 'DUPLICATE', 'This already exists');
  if (isDatabaseDown(error)) {
    // A request that changes something may have done part of it before the database stopped
    // answering (a network error after a write, or a write the driver retried in vain). The code
    // stays DATABASE_UNAVAILABLE; the text says what that means for a change.
    return new AppError(503, 'DATABASE_UNAVAILABLE', READ_ONLY.has(method)
      ? 'The service is temporarily unavailable. Try again shortly'
      : 'The database could not be reached, so this change may or may not have been saved. Check the current state before you try again. A request that carried an idempotency key can be sent again with the same key');
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. The error was logged');
}
