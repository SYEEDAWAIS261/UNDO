import { MemoryStore, rateLimit, ipKeyGenerator } from 'express-rate-limit';
import shared from '@undo/shared';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../utils/errors.js';
import { MongoRateLimitStore, RateLimitStoreError } from '../services/rate-limit-store.js';

/*
 * Counters live in MongoDB (RATE_LIMIT_STORE=mongo, the default), so every API process counts
 * together. RATE_LIMIT_STORE=memory keeps them per process: development and tests only, since the
 * environment check refuses it in production.
 *
 * When the counter store fails or does not answer in time:
 *   closed  sign-in and account routes answer 503 RATE_LIMIT_UNAVAILABLE and do nothing else
 *   open    every other request continues without counting. Only this limiter is skipped:
 *           authentication, signatures, replay checks, scopes, validation and authorization
 *           still run after it, exactly as they do when the store works
 * Each process logs one warning when the store starts failing and one line when it recovers.
 */

const unavailable = () => new AppError(503, 'RATE_LIMIT_UNAVAILABLE', 'Sign-in and account actions are temporarily unavailable. Try again shortly');

/** Per failure mode: whether the store is failing, and how many requests were affected meanwhile. */
const health = { closed: { failing: false, affected: 0 }, open: { failing: false, affected: 0 } };

function storeFailed(mode, name, error, log) {
  const state = health[mode];
  state.affected += 1;
  if (state.failing) return;
  state.failing = true;
  log.warn(
    { limiter: name, mode, err: error.cause || error },
    mode === 'closed'
      ? 'Rate-limit store unavailable: sign-in and account requests are refused with 503 until it recovers'
      : 'Rate-limit store unavailable: requests continue without rate limiting until it recovers',
  );
}

function storeWorked(mode, log) {
  const state = health[mode];
  if (!state.failing) return;
  log.info({ mode, affected: state.affected }, `Rate-limit store recovered after ${state.affected} affected request(s)`);
  state.failing = false;
  state.affected = 0;
}

/**
 * One limiter. `failMode` decides what a store failure does; it never changes anything that runs
 * after the limiter.
 */
export function createLimiter({ name, windowMs, limit, key, failMode, store = env.RATE_LIMIT_STORE, timeoutMs, log = logger }) {
  const middleware = rateLimit({
    windowMs,
    limit,
    keyGenerator: key,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...(store === 'mongo' ? { store: new MongoRateLimitStore({ name, timeoutMs }) } : {}),
    handler: (req, res) => res.status(429).json({
      success: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment and try again', requestId: req.id },
    }),
  });
  if (store !== 'mongo') return middleware;
  return (req, res, next) => middleware(req, res, (error) => {
    if (!(error instanceof RateLimitStoreError)) {
      if (!error) storeWorked(failMode, log);
      next(error);
      return;
    }
    storeFailed(failMode, name, error, log);
    if (failMode === 'closed') next(unavailable());
    else next();
  });
}

const ip = (req) => ipKeyGenerator(req.ip);

/** Sign-in, registration and email-sending endpoints. */
export const authLimiter = createLimiter({ name: 'auth', windowMs: 15 * 60_000, limit: env.RATE_LIMIT_AUTH_PER_15_MIN, key: ip, failMode: 'closed' });

/** Also counts sign-in attempts per account, so one account cannot be attacked from many addresses. */
export const accountLimiter = createLimiter({
  name: 'account', windowMs: 15 * 60_000, limit: env.RATE_LIMIT_AUTH_PER_15_MIN, failMode: 'closed',
  key: (req) => `account:${String(req.body?.email || '').toLowerCase()}`,
});

const perKey = createLimiter({ name: 'key', windowMs: 60_000, limit: env.RATE_LIMIT_KEY_PER_MIN, failMode: 'open', key: (req) => `key:${String(req.headers[shared.HEADERS.key]).slice(0, 80)}:${ip(req)}` });
/** Stops a caller from avoiding the per-key limit by inventing a new key for every request. */
const perAddress = createLimiter({ name: 'address', windowMs: 60_000, limit: env.RATE_LIMIT_KEY_PER_MIN * 5, failMode: 'open', key: ip });
const perUser = createLimiter({ name: 'user', windowMs: 60_000, limit: env.RATE_LIMIT_USER_PER_MIN, failMode: 'open', key: ip });

export const apiLimiter = (req, res, next) => {
  if (!req.headers[shared.HEADERS.key]) { perUser(req, res, next); return; }
  perAddress(req, res, (error) => (error ? next(error) : perKey(req, res, next)));
};

/**
 * Counts attempts per person where the person is known only inside the route: a signed-in user, or
 * the owner of a sign-in challenge. Same store, logging and failure handling as a closed limiter:
 * when attempts cannot be counted, the attempt is refused with 503.
 */
export function createAttemptCounter({ name, windowMs, limit, failMode = 'closed', store = env.RATE_LIMIT_STORE, timeoutMs, log = logger }) {
  const counter = store === 'mongo' ? new MongoRateLimitStore({ name, timeoutMs }) : new MemoryStore();
  counter.init({ windowMs });
  return async function countAttempt(key) {
    let result;
    try {
      result = await counter.increment(String(key));
    } catch (error) {
      if (!(error instanceof RateLimitStoreError)) throw error;
      storeFailed(failMode, name, error, log);
      // open: the attempt goes on without being counted, as the other open limiters do.
      if (failMode === 'open') return;
      throw unavailable();
    }
    if (store === 'mongo') storeWorked(failMode, log);
    if (result.totalHits > limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((result.resetTime.getTime() - Date.now()) / 1000));
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Wait a few minutes and try again', { retryAfterSeconds });
    }
  };
}

/**
 * Protocol v2 registrations, counted after the signature was checked, so only the key's holder can
 * use them up. A registration writes an audit entry and runs a transaction, so a valid key could
 * otherwise grow the audit log as fast as the general per-key limit allows. Per instance key it
 * allows a restart loop to settle; per key it leaves room for a hosted runtime re-registering all of
 * its instances (100 at most) several times. When counters cannot be read the registration goes on,
 * as with the other API limiters.
 */
export const REGISTRATION_LIMITS = Object.freeze({ windowMinutes: 10, perInstanceKey: 20, perKey: 300 });
const registrationsPerKey = createAttemptCounter({ name: 'v2-register-key', windowMs: REGISTRATION_LIMITS.windowMinutes * 60_000, limit: REGISTRATION_LIMITS.perKey, failMode: 'open' });
const registrationsPerInstanceKey = createAttemptCounter({ name: 'v2-register-instance', windowMs: REGISTRATION_LIMITS.windowMinutes * 60_000, limit: REGISTRATION_LIMITS.perInstanceKey, failMode: 'open' });
/**
 * Counted per API key and per (API key, instance key): an instance key is not a secret, so another key
 * of the project must never be able to use up an installation's registrations. Runs after the scope
 * check, so only keys that may register spend anything.
 */
export async function countRegistration(auth) {
  await registrationsPerKey(auth.credential.publicId);
  await registrationsPerInstanceKey(`${auth.credential.publicId}:${auth.instanceKey}`);
}

/** Two-factor codes, per person: sign-in challenges and setup confirmations together. */
export const twoFactorAttempts = createAttemptCounter({ name: 'two-factor', windowMs: 15 * 60_000, limit: env.RATE_LIMIT_TWO_FACTOR_PER_15_MIN });

/**
 * Warns once when the in-memory store is used where counters must be shared. The environment check
 * now refuses it in production before this runs; the warning stays for any caller that passes its
 * own settings.
 */
export function warnAboutRateLimitStore(log = logger, { store = env.RATE_LIMIT_STORE, production = env.isProduction } = {}) {
  if (store === 'memory' && production) {
    log.warn('RATE_LIMIT_STORE=memory: rate limits are counted per API process. With several processes each one allows the full limit. Remove the setting to share counters through MongoDB');
  }
}

/**
 * Warns once per process when TRUST_PROXY_HOPS looks wrong. Never blocks a request.
 *   0 in production while requests carry X-Forwarded-For: every client shares the proxy's address.
 *   More hops than X-Forwarded-For entries: a client can choose the address it is counted under.
 */
export function trustedProxyCheck({ hops = env.TRUST_PROXY_HOPS, production = env.isProduction, log = logger } = {}) {
  const warned = { zero: false, short: false };
  return (req, _res, next) => {
    if (req.path.startsWith('/health')) { next(); return; }
    const header = req.headers['x-forwarded-for'];
    const entries = header ? String(header).split(',').filter((s) => s.trim()).length : 0;
    if (hops === 0 && entries > 0 && production && !warned.zero) {
      warned.zero = true;
      log.warn('Requests arrive through a proxy (X-Forwarded-For is set) but TRUST_PROXY_HOPS is 0, so every client is rate limited as the proxy\'s address. Set TRUST_PROXY_HOPS to the number of proxies in front of the API');
    }
    if (hops > 0 && entries < hops && !warned.short) {
      warned.short = true;
      log.warn({ hops, entries }, 'TRUST_PROXY_HOPS is higher than the number of proxies this request passed through, so a client can choose the address it is rate limited as. Set TRUST_PROXY_HOPS to the number of proxies in front of the API');
    }
    next();
  };
}
