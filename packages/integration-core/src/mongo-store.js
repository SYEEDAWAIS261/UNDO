'use strict';

const crypto = require('node:crypto');
const { describeError, safeCode } = require('./diagnostics');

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
  let indexed;
  return {
    async get(recoveryId) {
      return (await col().findOne({ _id: recoveryId }))?.result || null;
    },
    async save(recoveryId, result) {
      indexed ||= col().createIndex({ createdAt: 1 }, { expireAfterSeconds: KEEP_LEDGER_SECONDS }).catch(() => { indexed = null; });
      await indexed;
      await col().updateOne({ _id: recoveryId }, { $setOnInsert: { result, createdAt: new Date() } }, { upsert: true });
    },
  };
}

const MAX_BACKOFF_MS = 5 * 60 * 1000;
const KEEP_SENT_SECONDS = 7 * 86400;
const KEEP_LEDGER_SECONDS = 90 * 86400;

/** Orders items created in the same millisecond by this process. */
let seq = 0;
const nextSeq = () => { seq += 1; return seq; };

/** True when sending the same data again can never succeed. Wrong keys or a full plan can be fixed. */
const isPermanent = (error) => error.code === 'VALIDATION_ERROR' || error.code === 'SERIALIZATION_ERROR' || [400, 413, 422].includes(error.status);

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
        status: 'waiting', seq: nextSeq(), attempts: 0, nextAttemptAt: now, createdAt: now,
      };
    });
    if (docs.length) await col().insertMany(docs, { session, ordered: true });
    return docs.map((d) => d._id);
  }

  const finish = (doc, fields) => col().updateOne({ _id: doc._id }, fields);

  /** Kept with its data for inspection. UNDO will never accept it as it is. */
  async function reject(doc, message) {
    await finish(doc, { $set: { status: 'rejected', lastError: message, rejectedAt: new Date() } });
    logger.error?.(`[undo] UNDO rejected outbox item ${doc._id}: ${message}`);
  }

  async function postpone(doc, message) {
    const delay = Math.min(1000 * 2 ** doc.attempts, MAX_BACKOFF_MS);
    await finish(doc, { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(Date.now() + delay), lastError: message } });
    logger.warn?.(`[undo] Outbox delivery failed, will retry: ${message}`);
  }

  /** Returns the number sent, or null when delivery has to stop and continue later. */
  async function deliver(docs) {
    let results;
    try {
      results = (await undo.captureBatch(docs.map((d) => d.event), { throwOnError: true })).results;
    } catch (error) {
      if (!isPermanent(error)) { await postpone(docs[0], describeError(error)); return null; }
      // One malformed item fails the whole request. Sent one by one, only that item is set aside.
      if (docs.length === 1) { await reject(docs[0], describeError(error)); return 0; }
      let sent = 0;
      for (const doc of docs) {
        const count = await deliver([doc]);
        if (count === null) return null;
        sent += count;
      }
      return sent;
    }
    let sent = 0;
    for (const [i, doc] of docs.entries()) {
      const result = results[i];
      if (result?.ok) {
        await finish(doc, { $set: { status: 'sent', sentAt: new Date(), eventId: result.event?.id }, $unset: { event: '' } });
        sent += 1;
      } else if (result?.error?.code === 'CONCURRENT_UPDATE') {
        await postpone(doc, 'CONCURRENT_UPDATE');
        return null;
      } else {
        // The code only: the server's message can quote the item's own field names or values.
        await reject(doc, safeCode(result?.error?.code, 'REJECTED'));
      }
    }
    return sent;
  }

  /** Strictly oldest first: when the oldest item has to wait, newer ones wait behind it. */
  async function flushOnce() {
    let sent = 0;
    for (;;) {
      const docs = await col().find({ status: 'waiting' }).sort({ createdAt: 1, seq: 1 }).limit(batchSize).toArray();
      if (!docs.length || docs[0].nextAttemptAt > new Date()) return sent;
      const count = await deliver(docs);
      if (count === null) return sent;
      sent += count;
    }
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
      timer ||= setInterval(() => flush().catch((e) => logger.error?.(`[undo] Outbox error: ${describeError(e)}`)), intervalMs);
      timer.unref?.();
    },
    async stop() { clearInterval(timer); timer = null; await running; },
    async stats() {
      const rows = await col().aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray();
      return { waiting: 0, sent: 0, rejected: 0, ...Object.fromEntries(rows.map((r) => [r._id, r.count])) };
    },
    async createIndexes() {
      await col().createIndex({ status: 1, createdAt: 1, seq: 1 });
      // Delivered items are only kept for a week, so the collection does not grow forever.
      await col().createIndex({ sentAt: 1 }, { expireAfterSeconds: KEEP_SENT_SECONDS });
    },
  };
}

module.exports = { supportsTransactions, runInTransaction, createMongoLedger, createMongoOutbox };
