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

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const RECOVER_READS = 3;
/** A claim read back with less lease than this left is given up: it could run out before the first extension. */
const MIN_LEASE_LEFT_MS = LEASE_MS / 3 + 5000;

/**
 * Atomically takes the next due job, or one whose worker died and let its lease run out.
 *
 * The claim counts an attempt, so it must not be lost when the worker does not hear back. With
 * majority write concern, a claim can be applied on the primary and still fail (no majority within
 * wtimeoutMS, or a network error after the write). The lock token is made here, so the worker reads
 * the job back by it: found, the claim is its own and the job runs, using the attempt it counted;
 * not found, the claim was not applied (or another worker took the job after the lease) and nothing
 * was counted for this worker. The claim stays a majority write: one confirmed only on the primary
 * could be rolled back by a failover, and a second worker could then run a job that is still running.
 *
 * What remains: a claim read back here is known only on the primary, so a failover that rolls it back
 * puts the job back in the queue and it can run a second time (handlers are written to run more than
 * once: dedupe keys, idempotent writes). A claim read back with too little lease left is not run, and
 * neither is one whose reads all fail: that attempt is lost, and the job is claimed again when its
 * lease runs out.
 */
async function claim() {
  const lockToken = newToken();
  try {
    return await takeNext(lockToken);
  } catch (error) {
    for (let read = 1; read <= RECOVER_READS; read += 1) {
      try {
        const mine = await Job.collection.findOne({ lockToken, status: 'running' }, { maxTimeMS: 2000 });
        if (mine && mine.lockedUntil.getTime() - Date.now() >= MIN_LEASE_LEFT_MS) {
          logger.warn({ err: error, job: mine.type }, 'Job claim was not confirmed but was applied: running it');
          return mine;
        }
        if (mine) logger.warn({ job: mine.type }, 'Job claim was confirmed too late to run safely: left to its lease');
        throw error;
      } catch (readError) {
        if (readError === error || read === RECOVER_READS) throw error;
        await pause(500 * read);
      }
    }
    throw error;
  }
}

function takeNext(lockToken) {
  const now = new Date();
  return Job.collection.findOneAndUpdate(
    { $or: [{ status: 'queued', runAt: { $lte: now } }, { status: 'running', lockedUntil: { $lt: now } }] },
    [{
      $set: {
        status: 'running',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        lockToken,
        attempts: { $add: ['$attempts', 1] },
        dedupeKey: { $cond: [{ $eq: ['$releaseKeyOnStart', true] }, '$$REMOVE', '$dedupeKey'] },
        updatedAt: now,
      },
    }],
    { sort: { runAt: 1 }, returnDocument: 'after' },
  );
}

const backoffMs = (attempt) => Math.min(2000 * 2 ** (attempt - 1), 10 * 60_000);

/*
 * The other queue writes keep the connection's majority write concern, each for its own reason:
 * - Lease extension: an unconfirmed one is still applied on the primary, so the lease holds; its
 *   error is ignored. Confirmed only on the primary, a failover could undo it and let a second
 *   worker start the job while this one runs.
 * - Result (succeeded, or queued again / dead): an unconfirmed one is applied on the primary; the
 *   error is logged by the caller (the worker loop). It is written after the handler's own try, so
 *   an unconfirmed "succeeded" is never taken for a failure of the handler and never queues the job
 *   again. Confirmed only on the primary, a failover could undo "succeeded" and run a finished job
 *   again.
 * - Heartbeat (below): an unconfirmed one is still read by health checks on the primary; it is not
 *   awaited by the loop, so its wait costs nothing.
 */
async function run(job, handlers) {
  const mine = { _id: job._id, lockToken: job.lockToken };
  const extend = setInterval(() => {
    Job.updateOne(mine, { lockedUntil: new Date(Date.now() + LEASE_MS) }).catch(() => {});
  }, LEASE_MS / 3);
  const isLastAttempt = job.attempts >= job.maxAttempts;
  let failed = false;
  let failure;
  try {
    // Only reached when earlier attempts ended without reporting back: the process was killed.
    if (job.attempts > job.maxAttempts) throw codedError('JOB_NEVER_FINISHED');
    const handler = handlers[job.type];
    if (!handler) throw codedError('JOB_NO_HANDLER');
    await handler(job.payload, { attempt: job.attempts, isLastAttempt });
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    if (!failed) {
      // The job ran. An unconfirmed write here is still applied, so the job stays succeeded. A write
      // that was not applied at all leaves the job running until its lease runs out: it is then
      // claimed and run again (at-least-once), or, on its last attempt, ends dead (JOB_NEVER_FINISHED).
      await Job.updateOne(mine, { $set: { status: 'succeeded', finishedAt: new Date() }, $unset: { lastError: '' } });
      return;
    }
    const error = failure;
    logger.warn({ err: error, job: job.type, attempt: job.attempts }, 'Job failed');
    // One line per job that gives up, always with this text: alert on it (see DEPLOYMENT.md).
    if (isLastAttempt) logger.error({ job: job.type, jobId: String(job._id), code: storedJobError(error).split(':')[0] }, 'Job is dead');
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
        const task = run(job, handlers).catch((err) => logger.error({ err, job: job.type, jobId: String(job._id) }, 'Could not record a job result')).finally(() => { active.delete(task); wake(); });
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
