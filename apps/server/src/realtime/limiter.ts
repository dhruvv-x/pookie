import type { Redis } from 'ioredis';
import { logger } from '../config/logger';

/** Fixed-window counter for socket events (express-rate-limit only covers HTTP). */
export interface EventLimiter {
  /** true = allowed. Counts the call. */
  allow(key: string, limit: number, windowMs: number): Promise<boolean>;
}

const SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return n`;

export function createRedisEventLimiter(redis: Redis): EventLimiter {
  return {
    async allow(key, limit, windowMs) {
      try {
        const n = Number(await redis.eval(SCRIPT, 1, `rl:ws:${key}`, String(windowMs)));
        return n <= limit;
      } catch (err) {
        // Redis hiccup: keep chat working rather than lock everyone out.
        logger.warn({ err: (err as Error).message }, 'event limiter failed open');
        return true;
      }
    },
  };
}
