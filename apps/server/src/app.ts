import { createGroupsRouter } from './routes/groups';
import {
  createMongoBlockStore,
  createMongoDeviceStore,
  createMongoGroupStore,
  createMongoMessageStore,
  createMongoReportStore,
  createMongoScheduledStore,
} from './stores/mongo';
import type { GroupStore, MessageStore, ScheduledStore } from './stores/types';
import { createScheduledRouter } from './routes/scheduled';
import { createPrivacyRouter } from './routes/privacy';
import cors from 'cors';
import express from 'express';
import type { Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { getEnv } from './config/env';
import { isDbReady } from './config/db';
import { getRedis } from './config/redis';
import { logger } from './config/logger';
import { errorHandler, notFoundHandler } from './middleware/error';
import { makeLimiter } from './middleware/rateLimit';
import { createAuthRouter } from './routes/auth';
import { createDevicesRouter } from './routes/devices';
import { createMediaRouter } from './routes/media';
import { createUsersRouter } from './routes/users';
import type { AuthDeps } from './services/auth';
import { createDiskBlobStore } from './services/blobStore';
import { buildDeps } from './services/container';

export function createApp(deps: AuthDeps = buildDeps(), extra?: { groups?: GroupStore; messages?: MessageStore; scheduled?: ScheduledStore }): Express {
  const env = getEnv();
  const app = express();

  app.disable('x-powered-by');
  // Behind Render/Railway proxy: needed so rate limiting sees the client IP.
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger,
      // No bodies, no query strings (they can carry ids/tokens).
      serializers: {
        req: (req) => ({ method: req.method, url: String(req.url).split('?')[0] }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      maxAge: 600,
    }),
  );
  app.use(makeLimiter('global', 60_000, 300));
  app.use(express.json({ limit: '100kb' }));

  // Liveness: process is up.
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Readiness: dependencies reachable.
  app.get('/ready', async (_req, res) => {
    const mongo = isDbReady();
    const redisOk = await getRedis()
      .ping()
      .then((r) => r === 'PONG')
      .catch(() => false);
    const ok = mongo && redisOk;
    res.status(ok ? 200 : 503).json({ ok, mongo, redis: redisOk });
  });

  app.use('/api/auth', createAuthRouter(deps));
  app.use('/api/devices', createDevicesRouter(deps));
  const groupStore = extra?.groups ?? createMongoGroupStore();
  app.use(
    '/api/media',
    createMediaRouter(deps, {
      blobs: createDiskBlobStore(env.MEDIA_DIR),
      groups: groupStore,
      retentionDays: env.MESSAGE_RETENTION_DAYS,
    }),
  );
  app.use(
    '/api/users',
    createUsersRouter(deps, { blocks: createMongoBlockStore(), reports: createMongoReportStore() }),
  );
  app.use('/api/users', createPrivacyRouter(deps));
  app.use('/api/groups', createGroupsRouter(deps, { groups: groupStore, users: deps.users, devices: deps.devices ?? createMongoDeviceStore(), messages: extra?.messages ?? createMongoMessageStore() }));

  app.use(
    '/api/scheduled',
    createScheduledRouter(deps, { scheduled: extra?.scheduled ?? createMongoScheduledStore(), devices: deps.devices }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
