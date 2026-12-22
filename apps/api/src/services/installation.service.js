import { env } from '../config/env.js';
import { InstallationMark } from '../models/index.js';

/** Records whether this installation is a test one (see InstallationMark). Never throws. */
export async function markInstallation(logger) {
  try {
    await InstallationMark.updateOne({ _id: 'installation' }, { $set: { testInstallation: env.TEST_INSTALLATION, markedAt: new Date() } }, { upsert: true });
  } catch (error) {
    logger.warn({ err: error }, 'Could not record whether this is a test installation');
  }
}
