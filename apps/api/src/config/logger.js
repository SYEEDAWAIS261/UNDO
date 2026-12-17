import pino from 'pino';
import { env } from './env.js';

/** Request bodies are never logged. The redact list covers headers and accidental fields. */
export const logger = pino({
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
