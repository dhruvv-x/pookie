import type { DeviceStore } from '../stores/types';
import { AppError } from '../utils/errors';
import type { TokenService } from './tokens';

export interface AuthContext {
  userId: string;
  /** server-side device id (Mongo _id as hex) */
  deviceDbId: string;
}

export interface AuthnDeps {
  devices: DeviceStore;
  tokens: TokenService;
}

/**
 * Verifies an access token AND checks that its device has not been revoked, so logging a device out
 * takes effect on the very next request instead of after the 15-minute token lifetime.
 * Used by the HTTP middleware now and by the Socket.IO handshake in Phase 3.
 */
export async function authenticateAccessToken(deps: AuthnDeps, token: string): Promise<AuthContext> {
  const claims = deps.tokens.verifyAccessToken(token);
  const device = await deps.devices.findActiveById(claims.deviceDbId);
  if (!device || device.userId !== claims.userId) {
    throw new AppError(401, 'Session ended', 'session_revoked');
  }
  return { userId: claims.userId, deviceDbId: claims.deviceDbId };
}
