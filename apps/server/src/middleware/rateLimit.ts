import { rateLimit } from 'express-rate-limit';
import type { Options, RateLimitRequestHandler } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { getRedis } from '../config/redis';

/**
 * Redis-backed limiter so limits hold across multiple server instances.
 * Default key = client IP. Pass `keyGenerator` for other keys (per email, per user).
 */
export function makeLimiter(
  name: string,
  windowMs: number,
  limit: number,
  keyGenerator?: Options['keyGenerator'],
): RateLimitRequestHandler {
  const redis = getRedis();
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests', code: 'rate_limited' },
    ...(keyGenerator ? { keyGenerator } : {}),
    store: new RedisStore({
      prefix: `rl:${name}:`,
      sendCommand: (command: string, ...args: string[]) =>
        redis.call(command, ...args) as Promise<number>,
    }),
  });
}
