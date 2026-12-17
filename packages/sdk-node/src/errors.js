'use strict';

class UndoError extends Error {
  constructor(message, { code, cause } = {}) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.code = code || 'UNDO_ERROR';
  }
}

/** The client was created with missing or malformed options. */
class UndoConfigError extends UndoError {
  constructor(message) { super(message, { code: 'CONFIG_ERROR' }); }
}

/** An argument was rejected before any request was sent. */
class UndoValidationError extends UndoError {
  constructor(message, cause) { super(message, { code: 'VALIDATION_ERROR', cause }); }
}

/** UNDO answered with an error. Not retryable unless `status` is 429 or 5xx. */
class UndoApiError extends UndoError {
  constructor(message, { code, status, details, requestId, retryAfterMs }) {
    super(message, { code });
    Object.assign(this, { status, details, requestId, retryAfterMs });
  }

  get retryable() { return this.status >= 500 || (this.status === 429 && this.code === 'RATE_LIMITED'); }
}

/** No answer arrived: timeout, DNS failure, refused connection. */
class UndoNetworkError extends UndoError {
  constructor(message, cause) { super(message, { code: 'NETWORK_ERROR', cause }); }

  get retryable() { return true; }
}

module.exports = { UndoError, UndoConfigError, UndoValidationError, UndoApiError, UndoNetworkError };
