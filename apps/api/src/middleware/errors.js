import { AppError, notFound } from '../utils/errors.js';
import { logger } from '../config/logger.js';
import { WriteNotConfirmedError } from '../config/database.js';
import { isUncertainWrite } from '../utils/safe-error.js';

export const notFoundHandler = () => { throw notFound('Endpoint'); };

export function errorHandler(error, req, res, next) {
  if (res.headersSent) { next(error); return; }
  const known = toAppError(error);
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
function toAppError(error) {
  if (error instanceof AppError) return error;
  // A single write (no transaction) that the majority did not confirm in time. It may be saved.
  if (isUncertainWrite(error)) return new WriteNotConfirmedError(error);
  if (error.type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
  if (error.type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
  if (error instanceof URIError) return new AppError(400, 'INVALID_URL', 'The URL is not valid');
  if (error.code === 11000) return new AppError(409, 'DUPLICATE', 'This already exists');
  if (['MongooseServerSelectionError', 'MongoNetworkError', 'MongoServerSelectionError', 'MongoNotConnectedError', 'MongoNetworkTimeoutError'].includes(error.name)) {
    return new AppError(503, 'DATABASE_UNAVAILABLE', 'The service is temporarily unavailable. Try again shortly');
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side. The error was logged');
}
