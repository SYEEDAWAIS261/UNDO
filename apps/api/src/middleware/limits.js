import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import shared from '@undo/shared';
import { env } from '../config/env.js';
import { hashToken } from '../utils/crypto.js';

/*
 * Counters live in this process's memory. When you run several API instances each one keeps its
 * own count, so also limit at the load balancer or pass a shared store here.
 */
const limiter = (windowMs, limit, keyGenerator) => rateLimit({
  windowMs,
  limit,
  keyGenerator,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a moment and try again', requestId: req.id },
  }),
});

const ip = (req) => ipKeyGenerator(req.ip);

/** Sign-in, registration and email-sending endpoints. */
export const authLimiter = limiter(15 * 60_000, env.RATE_LIMIT_AUTH_PER_15_MIN, ip);

/** Also counts sign-in attempts per account, so one account cannot be attacked from many addresses. */
export const accountLimiter = limiter(15 * 60_000, env.RATE_LIMIT_AUTH_PER_15_MIN, (req) => `account:${hashToken(String(req.body?.email || '').toLowerCase())}`);

const perKey = limiter(60_000, env.RATE_LIMIT_KEY_PER_MIN, (req) => `key:${String(req.headers[shared.HEADERS.key]).slice(0, 80)}:${ip(req)}`);
/** Stops a caller from avoiding the per-key limit by inventing a new key for every request. */
const perAddress = limiter(60_000, env.RATE_LIMIT_KEY_PER_MIN * 5, ip);
const perUser = limiter(60_000, env.RATE_LIMIT_USER_PER_MIN, ip);

export const apiLimiter = (req, res, next) => {
  if (!req.headers[shared.HEADERS.key]) { perUser(req, res, next); return; }
  perAddress(req, res, (error) => (error ? next(error) : perKey(req, res, next)));
};
