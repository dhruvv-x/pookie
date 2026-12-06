import { getEnv } from '../config/env';
import { emitSessionRevoked } from '../realtime/sessionEvents';
import { createMongoDeviceStore, createMongoRefreshStore, createMongoUserStore } from '../stores/mongo';
import type { AuthDeps } from './auth';
import { createGoogleVerifier } from './google';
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
