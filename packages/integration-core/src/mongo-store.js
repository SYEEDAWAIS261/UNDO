'use strict';

const crypto = require('node:crypto');

/** Transactions need a replica set or a sharded cluster. */
async function supportsTransactions(connection) {
  const hello = await connection.db.admin().command({ hello: 1 });
  return Boolean(hello.setName || hello.msg === 'isdbgrid');
}

/** Runs `work(session)` in a transaction and returns its value. */
async function runInTransaction(connection, work) {
  const session = await connection.startSession();
  try {
    let value;
    await session.withTransaction(async () => { value = await work(session); });
    return value;
  } finally {
    await session.endSession();
  }
}

/** Durable record of finished restores, so a repeated delivery is answered without writing twice. */
function createMongoLedger(connection, { collection = 'undo_restore_ledger' } = {}) {
  const col = () => connection.collection(collection);
  return {
    async get(recoveryId) {
      return (await col().findOne({ _id: recoveryId }))?.result || null;
    },
    async save(recoveryId, result) {
      await col().updateOne({ _id: recoveryId }, { $setOnInsert: { result, createdAt: new Date() } }, { upsert: true });
    },
  };
}

const MAX_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Transactional outbox.
 *
 * add() stores the change in the customer's own database, inside the same transaction as the
 * business write. Either both are saved or neither is. A relay then delivers stored changes to
 * UNDO until each one is accepted, so an UNDO outage delays history but does not lose it.
 */
function createMongoOutbox({ connection, undo, collection = 'undo_outbox', logger = console, batchSize = 100 }) {
  const col = () => connection.collection(collection);
  let timer = null;
  let running = null;

  async function add(events, { session } = {}) {
    const now = new Date();
    const docs = [].concat(events).map((event) => {
      const id = crypto.randomUUID();
      return {
        _id: id, event: { ...event, status: 'COMMITTED', occurredAt: now.toISOString(), idempotencyKey: `outbox:${id}` },
        status: 'waiting', attempts: 0, nextAttemptAt: now, createdAt: now,
      };
    });
    if (docs.length) await col().insertMany(docs, { session, ordered: true });
    return docs.map((d) => d._id);
  }

  async function flushOnce() {
    let sent = 0;
    for (;;) {
      const due = await col().find({ status: 'waiting', nextAttemptAt: { $lte: new Date() } })
        .sort({ createdAt: 1, _id: 1 }).limit(batchSize).toArray();
      if (!due.length) return sent;
      let results;
      try {
        results = (await undo.captureBatch(due.map((d) => d.event), { throwOnError: true })).results;
      } catch (error) {
        // Nothing was confirmed, so every item is retried. Idempotency keys make that safe.
        await Promise.all(due.map((d) => reschedule(d, error.message)));
        logger.warn?.(`[undo] Outbox delivery failed, will retry: ${error.message}`);
        return sent;
      }
      for (const [i, doc] of due.entries()) {
        const result = results[i];
        if (result?.ok) {
          await col().updateOne({ _id: doc._id }, { $set: { status: 'sent', sentAt: new Date(), eventId: result.event?.id }, $unset: { event: '' } });
          sent += 1;
        } else {
          // UNDO rejected this item permanently. It is kept with its data for inspection.
          await col().updateOne({ _id: doc._id }, { $set: { status: 'rejected', lastError: result?.error?.message || 'Rejected' } });
          logger.error?.(`[undo] UNDO rejected outbox item ${doc._id}: ${result?.error?.message}`);
        }
      }
    }
  }

  function reschedule(doc, message) {
    const delay = Math.min(1000 * 2 ** doc.attempts, MAX_BACKOFF_MS);
    return col().updateOne({ _id: doc._id }, {
      $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(Date.now() + delay), lastError: message },
    });
  }

  /** Delivers everything that is due. Concurrent calls share one run. */
  function flush() {
    running ||= flushOnce().finally(() => { running = null; });
    return running;
  }

  return {
    add,
    flush,
    start(intervalMs = 1000) {
      timer ||= setInterval(() => flush().catch((e) => logger.error?.(`[undo] Outbox error: ${e.message}`)), intervalMs);
      timer.unref?.();
    },
    async stop() { clearInterval(timer); timer = null; await running; },
    async stats() {
      const rows = await col().aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray();
      return { waiting: 0, sent: 0, rejected: 0, ...Object.fromEntries(rows.map((r) => [r._id, r.count])) };
    },
    createIndexes: () => col().createIndex({ status: 1, nextAttemptAt: 1, createdAt: 1 }),
  };
}

module.exports = { supportsTransactions, runInTransaction, createMongoLedger, createMongoOutbox };
