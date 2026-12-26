import pino from 'pino';
import { env } from './env.js';
import { logSafe } from '../utils/safe-error.js';

/**
 * Request bodies are never logged. The redact list covers headers and accidental fields. Errors are
 * logged by class, code and stack frames only: a message can quote values or an application's own
 * text (D9).
 */
export const logger = pino({
  serializers: { err: logSafe },
  level: env.isTest ? 'silent' : env.LOG_LEVEL,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-undo-signature"]',
      'res.headers["set-cookie"]', '*.password', '*.secret', '*.token', '*.secretKey',
    ],
    remove: true,
  },
});
