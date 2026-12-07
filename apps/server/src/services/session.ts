import { randomUUID } from 'node:crypto';
import type { TokenPair } from '@pookie/shared';
import type { SessionRevokedEvent } from '../realtime/sessionEvents';
import { AppError, unauthorized } from '../utils/errors';
import type { DeviceStore, RefreshStore } from '../stores/types';
import type { TokenService } from './tokens';

export interface SessionDeps {
  refresh: RefreshStore;
  devices: DeviceStore;
  tokens: TokenService;
  /** injectable clock (tests) */
  now?: () => Date;
  /** Phase 3 wires this to `session:revoked` over the socket */
  onSessionRevoked?: (event: SessionRevokedEvent) => void;
}

const clock = (deps: SessionDeps): Date => (deps.now ? deps.now() : new Date());

/** Creates a refresh token (new family unless one is given) and a matching access token. */
export async function issueSession(
  deps: SessionDeps,
  userId: string,
  deviceDbId: string,
  family: string = randomUUID(),
): Promise<TokenPair> {
  const now = clock(deps);
  const { token, hash } = deps.tokens.generateRefreshToken();
  await deps.refresh.insert({
    userId,
    deviceId: deviceDbId,
    family,
    tokenHash: hash,
    expiresAt: new Date(now.getTime() + deps.tokens.refreshTtlMs),
  });
  return {
    accessToken: deps.tokens.signAccessToken(userId, deviceDbId),
    refreshToken: token,
    expiresIn: deps.tokens.accessTtlSeconds,
  };
}

export interface RefreshResult {
  tokens: TokenPair;
  userId: string;
  deviceDbId: string;
}

/**
 * Rotating refresh:
 *  - a valid token is consumed (atomically) and replaced by a new one in the same family;
 *  - presenting a token that was already used or revoked = theft signal: the whole family and the
 *    device session are revoked, so BOTH the thief and the real owner must log in again.
 */
export async function refreshSession(deps: SessionDeps, presentedToken: string): Promise<RefreshResult> {
  const now = clock(deps);
  const hash = deps.tokens.hashRefreshToken(presentedToken);

  const rec = await deps.refresh.consume(hash, now);
  if (!rec) {
    const existing = await deps.refresh.findByHash(hash);
    if (!existing) throw unauthorized('Invalid refresh token');
    const stillValid = !existing.usedAt && !existing.revokedAt && existing.expiresAt > now;
    if (!stillValid && (existing.usedAt || existing.revokedAt)) {
      await deps.refresh.revokeFamily(existing.family, now);
      await revokeDeviceSession(deps, existing.userId, existing.deviceId, 'token_reuse');
      throw new AppError(401, 'Session revoked', 'session_revoked');
    }
    throw unauthorized('Refresh token expired');
  }

  const device = await deps.devices.findActiveById(rec.deviceId);
  if (!device || device.userId !== rec.userId) {
    await deps.refresh.revokeFamily(rec.family, now);
    throw new AppError(401, 'Session revoked', 'session_revoked');
  }

  await deps.devices.touch(device.id, now);
  const tokens = await issueSession(deps, rec.userId, rec.deviceId, rec.family);
  return { tokens, userId: rec.userId, deviceDbId: rec.deviceId };
}

/** Ends one device's session immediately: device revoked (auth middleware rejects it) + its tokens revoked. */
export async function revokeDeviceSession(
  deps: SessionDeps,
  userId: string,
  deviceDbId: string,
  reason: NonNullable<SessionRevokedEvent['reason']> = 'logout',
): Promise<void> {
  const now = clock(deps);
  await deps.devices.revoke(deviceDbId, now);
  await deps.refresh.revokeDevice(deviceDbId, now);
  deps.onSessionRevoked?.({ userId, deviceDbId, reason });
}

/** Ends every session of a user on every device. */
export async function revokeAllSessions(deps: SessionDeps, userId: string): Promise<void> {
  const now = clock(deps);
  const revoked = await deps.devices.revokeAll(userId, now);
  await deps.refresh.revokeUser(userId, now);
  for (const deviceDbId of revoked) deps.onSessionRevoked?.({ userId, deviceDbId, reason: 'logout_all' });
}
