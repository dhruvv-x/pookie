import type {
  AuthResponse,
  GoogleLoginRequest,
  LoginRequest,
  PublicUser,
  RegisterRequest,
} from '@pookie/shared';
import type { DeviceStore, RefreshStore, UserRecord, UserStore } from '../stores/types';
import { AppError, unauthorized } from '../utils/errors';
import { assertValidDeviceKeys, attachDevice } from './devices';
import { resolveGoogleUser } from './google';
import type { GoogleVerifier } from './google';
import { getDummyHash, hashPassword, verifyPassword } from './password';
import { issueSession, refreshSession, revokeAllSessions, revokeDeviceSession } from './session';
import type { RefreshResult, SessionDeps } from './session';
import type { TokenService } from './tokens';
import type { SessionRevokedEvent } from '../realtime/sessionEvents';

export interface AuthDeps {
  users: UserStore;
  devices: DeviceStore;
  refresh: RefreshStore;
  tokens: TokenService;
  /** undefined when GOOGLE_WEB_CLIENT_ID is not configured */
  google?: GoogleVerifier;
  now?: () => Date;
  onSessionRevoked?: (event: SessionRevokedEvent) => void;
  /** bcrypt cost; production always uses the default (12). Tests lower it to stay fast. */
  bcryptCost?: number;
}

/** Same body for "no such email" and "wrong password" so the response never says which. */
export const invalidCredentials = (): AppError => new AppError(401, 'Invalid email or password', 'invalid_credentials');

export function toPublicUser(u: UserRecord): PublicUser {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    about: u.about,
    hasPassword: Boolean(u.passwordHash),
    hasGoogle: Boolean(u.googleSub),
  };
}

function sessionDeps(deps: AuthDeps): SessionDeps {
  const s: SessionDeps = { refresh: deps.refresh, devices: deps.devices, tokens: deps.tokens };
  if (deps.now) s.now = deps.now;
  if (deps.onSessionRevoked) s.onSessionRevoked = deps.onSessionRevoked;
  return s;
}

async function finishLogin(
  deps: AuthDeps,
  user: UserRecord,
  device: RegisterRequest['device'],
  extra: Partial<AuthResponse> = {},
): Promise<AuthResponse> {
  const attached = await attachDevice(sessionDeps(deps), user.id, device);
  const tokens = await issueSession(sessionDeps(deps), user.id, attached.id);
  return { user: toPublicUser(user), device: { id: attached.id, deviceId: attached.deviceId }, tokens, ...extra };
}

/**
 * Register. Tradeoff (documented in docs/PROTOCOL.md): an existing email answers 409 `email_taken`.
 * A fully generic reply would need email verification (a mail we send either way); that is on the backlog.
 * The login endpoint, which is the high-volume target, never reveals whether an email exists.
 */
export async function registerWithPassword(deps: AuthDeps, input: RegisterRequest): Promise<AuthResponse> {
  await assertValidDeviceKeys(input.device);
  if (await deps.devices.findByDeviceUuid(input.device.deviceId)) {
    // a brand-new account cannot already own this device uuid
    throw new AppError(409, 'Device id already in use', 'device_id_conflict');
  }
  const passwordHash = await hashPassword(input.password, deps.bcryptCost);
  const user = await deps.users.create({
    email: input.email,
    passwordHash,
    displayName: input.displayName,
  });
  return finishLogin(deps, { ...user, passwordHash }, input.device);
}

export async function loginWithPassword(deps: AuthDeps, input: LoginRequest): Promise<AuthResponse> {
  const user = await deps.users.findByEmail(input.email);
  // Always run a bcrypt comparison, even for unknown emails and Google-only accounts.
  const hash = user?.passwordHash ?? (await getDummyHash(deps.bcryptCost));
  const ok = await verifyPassword(input.password, hash);
  if (!user || !user.passwordHash || !ok) throw invalidCredentials();
  return finishLogin(deps, user, input.device);
}

export async function loginWithGoogle(deps: AuthDeps, input: GoogleLoginRequest): Promise<AuthResponse> {
  if (!deps.google) throw new AppError(503, 'Google login is not configured on this server', 'google_not_configured');
  await assertValidDeviceKeys(input.device);

  const identity = await deps.google.verify(input.idToken);
  const { user, passwordRemoved } = await resolveGoogleUser(deps.users, identity);

  if (passwordRemoved) {
    // Whoever knew the old password (possibly a pre-registering attacker) must not keep any session.
    await revokeAllSessions(sessionDeps(deps), user.id);
  }
  return finishLogin(deps, user, input.device, passwordRemoved ? { passwordAccountMerged: true } : {});
}

export function refreshTokens(deps: AuthDeps, refreshToken: string): Promise<RefreshResult> {
  return refreshSession(sessionDeps(deps), refreshToken);
}

export function logoutDevice(deps: AuthDeps, userId: string, deviceDbId: string): Promise<void> {
  return revokeDeviceSession(sessionDeps(deps), userId, deviceDbId);
}

export function logoutAll(deps: AuthDeps, userId: string): Promise<void> {
  return revokeAllSessions(sessionDeps(deps), userId);
}

export async function getMe(deps: AuthDeps, userId: string): Promise<PublicUser> {
  const user = await deps.users.findById(userId);
  if (!user) throw unauthorized('Account not found');
  return toPublicUser(user);
}
