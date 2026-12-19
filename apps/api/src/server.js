import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { connectDatabase, createIndexes, disconnectDatabase } from './config/database.js';
import { ensurePlans } from './services/plan.service.js';
import { secretKeyStatus, secretsNotUnderCurrentKey } from './services/secret-rotation.service.js';
import { startWorker } from './jobs/queue.js';
import { handlers, schedule } from './jobs/handlers.js';

/**
 * Warns when stored secrets need a key that is not configured, or still use an older key. Runs after
 * the server listens, so it never delays start-up. Normally one count per collection; secrets are
 * read and decrypted only when some are not under the current key.
 */
async function reportSecretKeys() {
  try {
    if (!(await secretsNotUnderCurrentKey())) return;
    const { failed, remaining } = await secretKeyStatus();
    if (failed) logger.error(`${failed} stored secret(s) cannot be decrypted with the configured encryption keys. Those API keys and webhooks fail until the missing key is added to ENCRYPTION_PREVIOUS_KEYS. Details: npm run keys:rotate`);
    else if (remaining) logger.warn(`${remaining} stored secret(s) still use a previous encryption key. Run "npm run keys:rotate -- --apply" before removing it`);
  } catch (err) {
    logger.warn({ err }, 'Could not check stored secrets');
  }
}

async function start() {
  await connectDatabase();
  await createIndexes();
  await ensurePlans();
  const stopWorker = env.WORKER_INLINE ? startWorker(handlers, { schedule }) : async () => {};
  const server = createApp().listen(env.PORT, () => {
    logger.info(`UNDO API is listening on http://localhost:${env.PORT}`);
    if (env.devOutbox) logger.info(`Emails are not sent. Read them at ${env.APP_URL}/dev/outbox`);
    reportSecretKeys();
  });
  server.on('error', (err) => { logger.fatal({ err }, 'Could not start the HTTP server'); process.exit(1); });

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
  const unreachable = error.name === 'MongooseServerSelectionError';
  logger.fatal(unreachable ? `Could not connect to MongoDB: ${error.message}. Start it with "npm run db:up"` : { err: error }, unreachable ? undefined : 'Startup failed');
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 200);
});
