// Runs background jobs in a separate process. Set WORKER_INLINE=false on the API when you use it.
import { logger } from './config/logger.js';
import { connectDatabase, createIndexes, disconnectDatabase } from './config/database.js';
import { startWorker } from './jobs/queue.js';
import { handlers, schedule } from './jobs/handlers.js';
import { warnAboutSecretKeys } from './services/secret-rotation.service.js';
import { markInstallation } from './services/installation.service.js';
import { warnAboutEmail } from './services/email.service.js';

await connectDatabase();
await createIndexes();
await markInstallation(logger);
const stopWorker = startWorker(handlers, { schedule });
logger.info('UNDO worker is running');
warnAboutEmail(logger, 'Worker');
// Not awaited: the check never delays the worker. Same check as the API's, with this process's keys.
warnAboutSecretKeys(logger, 'Worker');

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    logger.info(`${signal} received, finishing current jobs`);
    await stopWorker();
    await disconnectDatabase();
    process.exit(0);
  });
}
