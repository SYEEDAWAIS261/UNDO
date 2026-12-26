import mongoose from 'mongoose';
import { env } from './env.js';
import { codedError } from '../utils/safe-error.js';
import { logger } from './logger.js';

mongoose.set('strictQuery', true);

let transactional = false;
let closing = false;

export async function connectDatabase(uri = env.MONGODB_URI) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, autoIndex: false });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  transactional = Boolean(hello.setName || hello.msg === 'isdbgrid');
  if (!transactional) {
    const message = 'MongoDB is not a replica set, so transactions are unavailable';
    // A crash between two writes could then leave an event and its record out of step.
    if (env.isProduction) throw codedError('DATABASE_NOT_REPLICA_SET');
    logger.warn(`${message}. This is acceptable for trying things out only.`);
  }
  mongoose.connection.on('disconnected', () => { if (!closing) logger.error('MongoDB disconnected'); });
  mongoose.connection.on('reconnected', () => logger.info('MongoDB reconnected'));
}

export const disconnectDatabase = () => { closing = true; return mongoose.disconnect(); };
export const isDatabaseReady = () => mongoose.connection.readyState === 1;
export const hasTransactions = () => transactional;

export async function createIndexes() {
  for (const model of Object.values(mongoose.models)) await model.createIndexes();
}

/**
 * Runs `work(session)` in a transaction when the server supports it. On a standalone server it
 * runs with a null session; callers order their writes so a crash leaves a recoverable state.
 */
export async function inTransaction(work) {
  if (!transactional) return work(null);
  const session = await mongoose.startSession();
  try {
    let value;
    await session.withTransaction(async () => { value = await work(session); });
    return value;
  } finally {
    await session.endSession();
  }
}
