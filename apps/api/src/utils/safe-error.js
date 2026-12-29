/**
 * Errors as UNDO may store, log or show them (D9). An error's message can quote anything: a value
 * from a restore result, a record, an application's own text, a mail server's answer. So only
 * these are kept: a code (an uppercase word, a database or mail-server number), the error's class,
 * and the stack frames below its first line, which name files and functions but hold no message.
 */
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const CLASS = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const DATABASE_DOWN = new Set(['MongooseServerSelectionError', 'MongoNetworkError', 'MongoServerSelectionError', 'MongoNotConnectedError', 'MongoNetworkTimeoutError', 'MongoWaitQueueTimeoutError']);
/** The database could not be reached or did not answer: what was asked of it may or may not have been done. */
export const isDatabaseDown = (error) => Boolean(error && DATABASE_DOWN.has(error.name));

const WRITE_CONCERN_CODES = new Set([64]); // WriteConcernFailed: the wtimeout ran out
const WRITE_CONCERN_NAMES = new Set(['WriteConcernFailed', 'WriteConcernTimeout']);
const hasLabel = (error, label) => typeof error?.hasErrorLabel === 'function' ? error.hasErrorLabel(label) : Array.isArray(error?.errorLabels) && error.errorLabels.includes(label);
const isWriteConcernError = (wce) => Boolean(wce) && (WRITE_CONCERN_CODES.has(wce.code) || WRITE_CONCERN_NAMES.has(wce.codeName) || wce.errInfo?.wtimeout === true);

/**
 * A write whose outcome is not known: the database did not confirm it within the write concern's
 * time limit (wtimeoutMS), or did not confirm a transaction's commit. The data may have been saved
 * on the primary and may still reach a majority, or be lost in a failover. Never treat it as "not
 * written": a retry must be one the server can deduplicate (an idempotency key, a status that has
 * already moved on), and nothing may assume the earlier attempt did nothing.
 */
export function isUncertainWrite(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === 'WRITE_NOT_CONFIRMED') return true;
  if (hasLabel(error, 'UnknownTransactionCommitResult')) return true;
  if (error.name === 'MongoWriteConcernError') return true;
  if (isWriteConcernError(error) && /^Mongo/.test(error.name || '')) return true;
  if (isWriteConcernError(error.writeConcernError) || isWriteConcernError(error.errorResponse?.writeConcernError)) return true;
  const many = error.writeConcernErrors || error.result?.writeConcernErrors || error.errorResponse?.writeConcernErrors;
  return Array.isArray(many) && many.some(isWriteConcernError);
}

/** A code safe to store: the error's own code, a numbered one, or ERROR. */
export function errorCode(error) {
  if (!error || typeof error !== 'object') return 'ERROR';
  if (isUncertainWrite(error)) return 'WRITE_NOT_CONFIRMED';
  if (DATABASE_DOWN.has(error.name)) return 'DATABASE_UNAVAILABLE';
  if (typeof error.code === 'string' && CODE.test(error.code)) return error.code;
  if (Number.isInteger(error.code)) return `DB_${error.code}`;
  if (Number.isInteger(error.responseCode)) return `SMTP_${error.responseCode}`;
  return 'ERROR';
}

/** The error's class name, when it is a plain name. */
export function errorClass(error) {
  const name = error && typeof error === 'object' ? error.name : undefined;
  return typeof name === 'string' && CLASS.test(name) ? name : 'Error';
}

/** Stack frames without the message line. At most 12, each at most 200 characters. */
export function stackFrames(error) {
  const stack = error && typeof error === 'object' && typeof error.stack === 'string' ? error.stack : '';
  return stack.split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 12).map((line) => line.trim().slice(0, 200));
}

/** The pino serializer for `err`: class, code and frames. The message is never logged. */
export function logSafe(error) {
  if (!error || typeof error !== 'object') return { type: 'Error', code: 'ERROR' };
  const frames = stackFrames(error);
  const cause = error.cause && typeof error.cause === 'object' ? { causeType: errorClass(error.cause), causeCode: errorCode(error.cause) } : {};
  return { type: errorClass(error), code: errorCode(error), ...cause, ...(frames.length ? { frames } : {}) };
}

const JOB_TEXT = {
  JOB_NO_HANDLER: 'No handler is registered for this job type',
  JOB_NEVER_FINISHED: 'Earlier attempts never finished. The worker was probably stopped while running it',
  PRIVACY_CHECK_UNAVAILABLE: 'UNDO could not check which fields are private. Nothing was sent',
  WEBHOOK_RETRY: 'The webhook delivery did not succeed and will be tried again',
  WEBHOOK_SECRET_UNAVAILABLE: "UNDO could not read this webhook's signing secret. Nothing was sent",
  DATABASE_UNAVAILABLE: 'The database could not be reached',
  WRITE_NOT_CONFIRMED: 'The database did not confirm a write in time. It may have been saved. A job with attempts left is tried again',
};

/** The fixed text of a stored job error. */
export function jobErrorText(code) {
  if (JOB_TEXT[code]) return JOB_TEXT[code];
  if (/^SMTP_\d+$/.test(code)) return 'The mail server did not accept the message';
  if (/^DB_\d+$/.test(code)) return 'A database operation failed';
  return 'The job failed. The server log has the error class and code';
}

/** What a failed job stores as lastError: "CODE: fixed text". */
export function storedJobError(error) {
  const code = errorCode(error);
  return `${code}: ${jobErrorText(code)}`;
}

/**
 * A stored lastError as the admin pages show it. Rebuilt from its code alone, so text stored by an
 * older version, or anything else in the field, is never shown.
 */
export function shownJobError(stored) {
  if (typeof stored !== 'string' || !stored) return null;
  const match = /^([A-Z][A-Z0-9_]{1,63}): /.exec(stored);
  if (!match) return 'ERROR: Recorded by an older version of UNDO. Its text is not shown';
  return `${match[1]}: ${jobErrorText(match[1])}`;
}

/**
 * Known reasons the API refuses to start, each with a fixed description written by UNDO. Only these
 * descriptions are logged: never an error's own message, which can quote a host, a value or a
 * driver's text. Any other failure is logged as "Startup failed" with its class, code and frames.
 */
const STARTUP_TEXT = {
  DATABASE_NOT_REPLICA_SET: 'MongoDB is not a replica set, so transactions are unavailable. UNDO does not run in production without them',
  DATABASE_UNAVAILABLE: 'Could not connect to MongoDB. Check MONGODB_URI, or start a local database with "npm run db:up"',
  EADDRINUSE: 'The port is already in use. Stop the other process or set PORT',
  EACCES: 'The API is not allowed to listen on this port. Choose another PORT',
};

/** The code and fixed description of a startup failure, or null when the reason is not a known one. */
export function startupFailure(error) {
  const code = errorCode(error);
  return STARTUP_TEXT[code] ? { code, text: STARTUP_TEXT[code] } : null;
}

/** An error made with a code, for code paths that need to throw one. */
export function codedError(code) {
  return Object.assign(new Error(STARTUP_TEXT[code] || jobErrorText(code)), { code });
}
