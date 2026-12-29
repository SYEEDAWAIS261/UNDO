import crypto from 'node:crypto';
import { RateLimitCounter } from '../models/index.js';
import { env } from '../config/env.js';
import { BOOKKEEPING_WRITE } from '../config/database.js';

/** The store could not be reached in time. The limiter decides whether to refuse or allow. */
export class RateLimitStoreError extends Error {
  constructor(cause) {
    super('The rate-limit store is unavailable');
    this.name = 'RateLimitStoreError';
    this.cause = cause;
  }
}

// Derived from JWT_SECRET, so no new setting is needed. If JWT_SECRET changes, counters restart.
const SECRET = Buffer.from(crypto.hkdfSync('sha256', env.JWT_SECRET, Buffer.alloc(0), 'undo-rate-limit', 32));

/** What is stored for a caller: an HMAC, never the address, email or key itself. */
export const hashIdentity = (limiter, identity) => crypto.createHmac('sha256', SECRET).update(`${limiter}|${identity}`).digest('hex').slice(0, 32);

const GRACE_MS = 60_000;
const DUPLICATE_KEY = 11000;

/**
 * An express-rate-limit store whose counters live in MongoDB, so every API process counts together.
 *
 * Each window is fixed and aligned to its length. One atomic upsert with $inc counts a request, so
 * simultaneous requests from any number of processes each receive a distinct count. The window start
 * is part of the document id, so a counter never outlives its window even if TTL cleanup is late.
 */
export class MongoRateLimitStore {
  localKeys = false;

  /** @param {{ name: string, timeoutMs?: number }} options  name: one per limiter, used as the prefix */
  constructor({ name, timeoutMs = env.RATE_LIMIT_STORE_TIMEOUT_MS }) {
    this.name = name;
    this.prefix = `${name}:`;
    this.timeoutMs = timeoutMs;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  #window(key) {
    const now = Date.now();
    const start = now - (now % this.windowMs);
    return { id: `${this.name}:${hashIdentity(this.name, key)}:${start}`, start };
  }

  /** Fails with RateLimitStoreError when MongoDB errors or does not answer within the time limit. */
  async #run(work) {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer within ${this.timeoutMs} ms`)), this.timeoutMs);
    });
    try {
      return await Promise.race([work(), timeout]);
    } catch (error) {
      throw new RateLimitStoreError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async increment(key) {
    const { id, start } = this.#window(key);
    const expiresAt = new Date(start + this.windowMs + GRACE_MS);
    const add = () => RateLimitCounter.collection.findOneAndUpdate(
      { _id: id },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt } },
      { upsert: true, returnDocument: 'after', maxTimeMS: this.timeoutMs, writeConcern: BOOKKEEPING_WRITE },
    );
    const doc = await this.#run(async () => {
      try {
        return await add();
      } catch (error) {
        // Two first requests raced to create the document: the loser counts on the one that exists.
        if (error?.code === DUPLICATE_KEY) return add();
        throw error;
      }
    });
    return { totalHits: doc.count, resetTime: new Date(start + this.windowMs) };
  }

  async decrement(key) {
    const { id } = this.#window(key);
    await this.#run(() => RateLimitCounter.collection.updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } }, { maxTimeMS: this.timeoutMs, writeConcern: BOOKKEEPING_WRITE }));
  }

  async resetKey(key) {
    const { id } = this.#window(key);
    await this.#run(() => RateLimitCounter.collection.deleteOne({ _id: id }, { maxTimeMS: this.timeoutMs, writeConcern: BOOKKEEPING_WRITE }));
  }
}
