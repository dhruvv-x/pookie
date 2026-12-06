import http from 'node:http';
import { createApp } from './app';
import { connectDB, disconnectDB } from './config/db';
import { getEnv } from './config/env';
import { logger } from './config/logger';
import { disconnectRedis, getRedis } from './config/redis';
import { dropLegacyUserIndexes } from './models/migrations';

async function start(): Promise<void> {
  const env = getEnv(); // exits with a clear message if config is invalid

  await connectDB();
  await dropLegacyUserIndexes();
  await getRedis().ping();
  logger.info('redis connected');

  const app = createApp();
  const server = http.createServer(app);
  // Phase 3: initSockets(server) (Socket.IO + Redis adapter)

  server.listen(env.PORT, () => logger.info(`pookie server listening on :${env.PORT}`));

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server.close(async () => {
      await Promise.allSettled([disconnectDB(), disconnectRedis()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err: unknown) => {
  logger.error({ err: (err as Error).message }, 'fatal startup error');
  process.exit(1);
});
