import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { connectDatabase, createIndexes, disconnectDatabase } from './config/database.js';
import { ensurePlans } from './services/plan.service.js';
import { warnAboutSecretKeys } from './services/secret-rotation.service.js';
import { warnAboutRateLimitStore } from './middleware/limits.js';
import { startWorker } from './jobs/queue.js';
import { markInstallation } from './services/installation.service.js';
import { handlers, schedule } from './jobs/handlers.js';
import { startupFailure } from './utils/safe-error.js';

async function start() {
  await connectDatabase();
  await createIndexes();
  await ensurePlans();
  await markInstallation(logger);
  const stopWorker = env.WORKER_INLINE ? startWorker(handlers, { schedule }) : async () => {};
  const server = createApp().listen(env.PORT, () => {
    logger.info(`UNDO API is listening on http://localhost:${env.PORT}`);
    if (env.devOutbox) logger.info(`Emails are not sent. Read them at ${env.APP_URL}/dev/outbox`);
    // After listening, so it never delays start-up. A quick check: see warnAboutSecretKeys().
    warnAboutSecretKeys(logger, 'API');
    warnAboutRateLimitStore(logger);
    if (env.TEST_INSTALLATION && env.isProduction) logger.warn('TEST_INSTALLATION is on: load tests and recovery drills accept this installation as a target. Turn it off for a real installation');
    if (env.EMAIL_DISABLED && env.isProduction) logger.warn('EMAIL_DISABLED is on: no email is sent, so nobody can confirm an address, reset a password or hear about a restore. Turn it off and set SMTP_URL for a real installation');
  });
  server.on('error', (err) => {
    const known = startupFailure(err);
    logger.fatal({ err, code: known?.code }, known ? `Could not start the HTTP server: ${known.text}` : 'Could not start the HTTP server');
    process.exit(1);
  });

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, shutting down`);
    setTimeout(() => process.exit(1), 15_000).unref();
    server.closeIdleConnections();
    await new Promise((resolve) => { server.close(resolve); });
    await stopWorker();
    await disconnectDatabase();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

start().catch((error) => {
  // Fixed descriptions for known reasons only; the error itself is logged by class, code and frames.
  const known = startupFailure(error);
  logger.fatal({ err: error, code: known?.code }, known ? `Startup failed: ${known.text}` : 'Startup failed');
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 200);
});
