import http from 'node:http';
import { createApp } from './app';
import { initSockets } from './realtime/sockets';
import { buildDeps, buildRealtimeDeps } from './services/container';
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

  const deps = buildDeps();
  const app = createApp(deps);
  const server = http.createServer(app);
  const io = initSockets(server, buildRealtimeDeps(deps));

  server.listen(env.PORT, () => logger.info(`pookie server listening on :${env.PORT}`));

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    void io.close(); // closes sockets and the http server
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
