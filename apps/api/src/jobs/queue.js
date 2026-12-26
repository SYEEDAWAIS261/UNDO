import { EventEmitter } from 'node:events';
import os from 'node:os';
import { Job, WorkerHeartbeat } from '../models/index.js';
import { newToken } from '../utils/crypto.js';
import { codedError, storedJobError } from '../utils/safe-error.js';
import { logger } from '../config/logger.js';

const LEASE_MS = 60_000;
const POLL_MS = 500;
const CONCURRENCY = 5;
/** How often a worker reports that it is alive, and after how long without a report it counts as down. */
export const HEARTBEAT_MS = 30_000;
export const WORKER_STALE_MS = 90_000;
const signal = new EventEmitter();

/**
 * Adds a job. With a dedupeKey, a job that is already waiting absorbs the new one.
 * Pass `session` to queue it in the same transaction as the change that needs it.
 */
export async function enqueue(type, payload = {}, { delayMs = 0, maxAttempts = 5, dedupeKey, releaseKeyOnStart = false, session = null } = {}) {
  const doc = { type, payload, maxAttempts, runAt: new Date(Date.now() + delayMs), ...(dedupeKey ? { dedupeKey, releaseKeyOnStart } : {}) };
  if (dedupeKey) {
    try {
      await Job.updateOne({ dedupeKey }, { $setOnInsert: doc }, { upsert: true, session });
    } catch (error) {
      if (error.code !== 11000 || session) throw error;
    }
  } else {
    await Job.create([doc], { session });
  }
  if (!delayMs) signal.emit('job');
}

/** Atomically takes the next due job, or one whose worker died and let its lease run out. */
async function claim() {
  const now = new Date();
  return Job.collection.findOneAndUpdate(
    { $or: [{ status: 'queued', runAt: { $lte: now } }, { status: 'running', lockedUntil: { $lt: now } }] },
    [{
      $set: {
        status: 'running',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        lockToken: newToken(),
        attempts: { $add: ['$attempts', 1] },
        dedupeKey: { $cond: [{ $eq: ['$releaseKeyOnStart', true] }, '$$REMOVE', '$dedupeKey'] },
        updatedAt: now,
      },
    }],
    { sort: { runAt: 1 }, returnDocument: 'after' },
  );
}

const backoffMs = (attempt) => Math.min(2000 * 2 ** (attempt - 1), 10 * 60_000);

async function run(job, handlers) {
  const mine = { _id: job._id, lockToken: job.lockToken };
  const extend = setInterval(() => {
    Job.updateOne(mine, { lockedUntil: new Date(Date.now() + LEASE_MS) }).catch(() => {});
  }, LEASE_MS / 3);
  const isLastAttempt = job.attempts >= job.maxAttempts;
  try {
    // Only reached when earlier attempts ended without reporting back: the process was killed.
    if (job.attempts > job.maxAttempts) throw codedError('JOB_NEVER_FINISHED');
    const handler = handlers[job.type];
    if (!handler) throw codedError('JOB_NO_HANDLER');
    await handler(job.payload, { attempt: job.attempts, isLastAttempt });
    await Job.updateOne(mine, { $set: { status: 'succeeded', finishedAt: new Date() }, $unset: { lastError: '' } });
  } catch (error) {
    logger.warn({ err: error, job: job.type, attempt: job.attempts }, 'Job failed');
    await Job.updateOne(mine, {
      // A code and a fixed text only: an error's message can quote a value (D9).
      lastError: storedJobError(error),
      ...(isLastAttempt
        ? { status: 'dead', finishedAt: new Date() }
        : { status: 'queued', runAt: new Date(Date.now() + backoffMs(job.attempts)) }),
    });
  } finally {
    clearInterval(extend);
  }
}

/** Starts processing. Returns a function that stops and waits for running jobs. */
export function startWorker(handlers, { schedule = [] } = {}) {
  let stopped = false;
  let wake = () => {};
  const active = new Set();
  const onJob = () => wake();
  signal.on('job', onJob);

  const loop = (async () => {
    while (!stopped) {
      let job = null;
      if (active.size < CONCURRENCY) {
        job = await claim().catch((err) => { logger.error({ err }, 'Could not claim a job'); return null; });
      }
      if (job) {
        const task = run(job, handlers).catch((err) => logger.error({ err }, 'Could not record a job result')).finally(() => { active.delete(task); wake(); });
        active.add(task);
      } else {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, POLL_MS);
          wake = () => { clearTimeout(timer); resolve(); };
        });
      }
    }
  })();

  // Liveness: one document per worker process. A failed write is logged and retried next time;
  // it never stops the worker.
  const workerId = `${os.hostname()}:${process.pid}`;
  const startedAt = new Date();
  let lastBeat = Promise.resolve();
  const beat = () => { lastBeat = WorkerHeartbeat.updateOne(
    { _id: workerId },
    { $set: { host: os.hostname(), pid: process.pid, startedAt, seenAt: new Date(), jobsRunning: active.size } },
    { upsert: true },
  ).catch((err) => logger.warn({ err }, 'Could not record the worker heartbeat')); };
  const heart = setInterval(beat, HEARTBEAT_MS);
  heart.unref?.();
  beat();

  // Each period has its own key, so several workers still queue a recurring job once.
  const recur = async () => {
    for (const { type, everyMs } of schedule) {
      await enqueue(type, {}, { dedupeKey: `${type}:${Math.floor(Date.now() / everyMs)}` }).catch((err) => logger.error({ err, type }, 'Could not schedule a job'));
    }
  };
  const ticker = setInterval(recur, 60_000);
  if (schedule.length) recur();

  return async () => {
    stopped = true;
    clearInterval(ticker);
    clearInterval(heart);
    signal.off('job', onJob);
    wake();
    await loop;
    await Promise.allSettled(active);
    // A clean stop removes this worker at once, instead of leaving it to be reported as down.
    await lastBeat;
    await WorkerHeartbeat.deleteOne({ _id: workerId }).catch(() => {});
  };
}
