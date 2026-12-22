import { AppError } from '../utils/errors.js';
import { logger } from '../config/logger.js';

/**
 * Sheds load before it costs anything: past `limit` requests in progress in this process, new API
 * requests get 503 SERVER_BUSY with Retry-After, before any database work. Without it an overloaded
 * process keeps accepting work until its memory runs out and it is killed mid-request. The SDK retries
 * 503 answers and the dashboard retries loading data; anything refused here was never started.
 */
export function overloadGuard(limit) {
  let inFlight = 0;
  let lastWarned = 0;
  const guard = (req, res, next) => {
    if (inFlight >= limit) {
      const now = Date.now();
      if (now - lastWarned > 10_000) { lastWarned = now; (req.log || logger).warn({ inFlight, limit }, 'Refusing requests: too many in progress'); }
      res.setHeader('Retry-After', '1');
      throw new AppError(503, 'SERVER_BUSY', 'UNDO is busy. Try again in a moment');
    }
    inFlight += 1;
    let done = false;
    const release = () => { if (!done) { done = true; inFlight -= 1; } };
    res.once('finish', release);
    res.once('close', release);
    next();
  };
  guard.inFlight = () => inFlight;
  return guard;
}
