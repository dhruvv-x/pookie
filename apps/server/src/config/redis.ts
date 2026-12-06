import { Redis } from 'ioredis';
import { getEnv } from './env';
import { logger } from './logger';

let client: Redis | undefined;

/** Shared Redis client (rate limits, presence). BullMQ/pub-sub create their own connections later. */
export function getRedis(): Redis {
  if (!client) {
    client = new Redis(getEnv().REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: false });
    client.on('error', (err: Error) => logger.error({ err: err.message }, 'redis error'));
  }
  return client;
}

export async function disconnectRedis(): Promise<void> {
  if (client) {
    await client.quit();
    client = undefined;
  }
}
