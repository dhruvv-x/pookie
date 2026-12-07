import { getEnv } from '../config/env';
import { getRedis } from '../config/redis';
import { createRedisEventLimiter } from '../realtime/limiter';
import type { RealtimeDeps } from '../realtime/sockets';
import { emitSessionRevoked } from '../realtime/sessionEvents';
import {
  createMongoDeviceStore,
  createMongoGroupStore,
  createMongoMessageStore,
  createMongoRefreshStore,
  createMongoUserStore,
} from '../stores/mongo';
import type { AuthDeps } from './auth';
import { createGoogleVerifier } from './google';
import { createExpoPushSender } from './push';
import { createTokenService } from './tokens';

/** Wires real stores, tokens and the Google verifier from the validated environment. */
export function buildDeps(): AuthDeps {
  const env = getEnv();
  const audiences = [env.GOOGLE_WEB_CLIENT_ID, env.GOOGLE_ANDROID_CLIENT_ID].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  const deps: AuthDeps = {
    users: createMongoUserStore(),
    devices: createMongoDeviceStore(),
    refresh: createMongoRefreshStore(),
    tokens: createTokenService({
      secret: env.JWT_ACCESS_SECRET,
      accessTtlSeconds: env.ACCESS_TOKEN_TTL_SECONDS,
      refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
    }),
    onSessionRevoked: emitSessionRevoked,
  };
  if (audiences.length > 0) deps.google = createGoogleVerifier(audiences);
  return deps;
}

/** Wires the socket layer from the same stores the HTTP side uses. */
export function buildRealtimeDeps(auth: AuthDeps): RealtimeDeps {
  const env = getEnv();
  return {
    authn: { devices: auth.devices, tokens: auth.tokens },
    messaging: {
      messages: createMongoMessageStore(),
      groups: createMongoGroupStore(),
      devices: auth.devices,
      users: auth.users,
      push: createExpoPushSender({
        devices: auth.devices,
        ...(env.EXPO_ACCESS_TOKEN ? { accessToken: env.EXPO_ACCESS_TOKEN } : {}),
        disabled: env.PUSH_ENABLED === false,
      }),
      retentionDays: env.MESSAGE_RETENTION_DAYS,
    },
    limiter: createRedisEventLimiter(getRedis()),
  };
}
