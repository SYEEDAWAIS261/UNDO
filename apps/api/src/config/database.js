import mongoose from 'mongoose';
import { env } from './env.js';
import { codedError, isUncertainWrite } from '../utils/safe-error.js';
import { AppError } from '../utils/errors.js';
import { logger } from './logger.js';

mongoose.set('strictQuery', true);

let transactional = false;

/** How long a write waits for a majority of the replica set to confirm it. */
export const WRITE_TIMEOUT_MS = 10_000;
/** After a commit whose result is unknown, it is sent once more; the server knows whether it already committed. */
const COMMIT_RETRIES = 1;
/** A transaction that conflicted with another one (TransientTransactionError) is run again until then. */
const TRANSIENT_RETRY_MS = 30_000;

const label = (error, name) => typeof error?.hasErrorLabel === 'function' && error.hasErrorLabel(name);
const isMaxTime = (error) => error?.code === 50 || error?.codeName === 'MaxTimeMSExpired';
const pause = (attempt) => new Promise((resolve) => { setTimeout(resolve, Math.random() * Math.min(5 * 1.5 ** attempt, 500)); });

/** The error a caller sees when the database did not confirm a write: the outcome is not known. */
export class WriteNotConfirmedError extends AppError {
  constructor(cause) {
    super(503, 'WRITE_NOT_CONFIRMED', 'The database did not confirm this change in time. It may have been saved. Check the current state before you try again. A request that carried an idempotency key can be sent again with the same key');
    this.cause = cause;
  }
}
let closing = false;

export async function connectDatabase(uri = env.MONGODB_URI) {
  // Writes are acknowledged once a majority of the replica set has them, so a failover cannot roll
  // back an event or a restore that was already reported as saved. Set here, not left to the
  // cluster's default (w:1 on a replica set with an arbiter), and it wins over a w= in the URI.
  // A majority that does not answer within WRITE_TIMEOUT_MS gives an error instead of a wait with
  // no end. Such a write may still have been saved: see isUncertainWrite() and WRITE_NOT_CONFIRMED.
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, autoIndex: false, writeConcern: { w: 'majority', wtimeoutMS: WRITE_TIMEOUT_MS } });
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
 *
 * Bounded, unlike the driver's withTransaction, which sends a commit with an unknown result again
 * for up to two minutes (twelve waits of WRITE_TIMEOUT_MS):
 * - work() is run again only after a TransientTransactionError (a conflict, the transaction was
 *   aborted on the server, nothing was written), for at most TRANSIENT_RETRY_MS;
 * - a commit with an unknown result (UnknownTransactionCommitResult: no majority in time, a lost
 *   connection) is sent COMMIT_RETRIES more times. That is safe: it is the same transaction, and the
 *   server commits it at most once. If it is still unknown, WriteNotConfirmedError says so; work()
 *   is never run again then, because the first run may have been committed.
 */
export async function inTransaction(work) {
  if (!transactional) return work(null);
  const session = await mongoose.startSession();
  const started = Date.now();
  try {
    for (let attempt = 1; ; attempt += 1) {
      session.startTransaction();
      let value;
      try {
        value = await work(session);
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => {});
        if (label(error, 'TransientTransactionError') && Date.now() - started < TRANSIENT_RETRY_MS) { await pause(attempt); continue; }
        throw error;
      }
      const outcome = await commit(session);
      if (outcome === 'committed') return value;
      // A commit that failed as transient was aborted on the server: nothing was written.
      if (Date.now() - started >= TRANSIENT_RETRY_MS) throw outcome.error;
      await pause(attempt);
    }
  } finally {
    await session.endSession();
  }
}

async function commit(session) {
  for (let retry = 0; ; retry += 1) {
    try {
      await session.commitTransaction();
      return 'committed';
    } catch (error) {
      if (label(error, 'UnknownTransactionCommitResult') && !isMaxTime(error)) {
        if (retry < COMMIT_RETRIES) continue;
        throw new WriteNotConfirmedError(error);
      }
      if (label(error, 'TransientTransactionError')) return { error };
      if (isUncertainWrite(error)) throw new WriteNotConfirmedError(error);
      throw error;
    }
  }
}
