import { z } from 'zod';
import { LIMITS } from './constants';
import { objectIdSchema, registerDeviceSchema, type SignedPrekey } from './schemas';
import { utf8ByteLength } from './text';

export const PASSWORD_MIN_LENGTH = 8;
/** bcrypt ignores everything after 72 bytes, so we refuse longer passwords instead of silently truncating. */
export const PASSWORD_MAX_BYTES = 72;

/** Trimmed + lowercased so "A@x.com " and "a@x.com" are the same account. */
export const emailSchema = z.string().trim().toLowerCase().max(254).email('invalid email');

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(128)
  .refine((p) => utf8ByteLength(p) <= PASSWORD_MAX_BYTES, `Password is too long (max ${PASSWORD_MAX_BYTES} bytes)`);

export const displayNameSchema = z.string().trim().min(1).max(LIMITS.maxDisplayNameLength);

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: displayNameSchema,
  device: registerDeviceSchema,
});
export type RegisterRequest = z.infer<typeof registerSchema>;

/** Login does not re-check password rules (never reveal them to an attacker). */
export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
  device: registerDeviceSchema,
});
export type LoginRequest = z.infer<typeof loginSchema>;

export const googleLoginSchema = z.object({
  idToken: z.string().min(20).max(4096),
  device: registerDeviceSchema,
});
export type GoogleLoginRequest = z.infer<typeof googleLoginSchema>;

export const refreshSchema = z.object({ refreshToken: z.string().min(20).max(256) });
export type RefreshRequest = z.infer<typeof refreshSchema>;

export const lookupQuerySchema = z.object({ email: emailSchema });
export const deviceIdParamSchema = z.object({ id: objectIdSchema });

// ---- response shapes (shared by server and mobile) ----

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** access token lifetime in seconds */
  expiresIn: number;
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  about: string;
  /** false for Google-only accounts */
  hasPassword: boolean;
  hasGoogle: boolean;
}

export interface AuthResponse {
  user: PublicUser;
  /** `id` is the server's device id (what the access token carries); `deviceId` is the client uuid. */
  device: { id: string; deviceId: string };
  tokens: TokenPair;
  /** true when a Google login took over an existing password account (password removed, old sessions ended) */
  passwordAccountMerged?: boolean;
}

export interface DeviceInfo {
  id: string;
  deviceId: string;
  name: string;
  platform: 'android' | 'ios';
  lastSeenAt: string;
  createdAt: string;
  current: boolean;
}

export interface LookupDevice {
  id: string;
  deviceId: string;
  platform: 'android' | 'ios';
  identityKey: string;
  signingKey: string;
  identityKeySignature: string;
  /** current rotating signed prekey, when the device has one (docs/PROTOCOL.md section 26) */
  signedPrekey?: SignedPrekey;
}

export interface LookupResponse {
  id: string;
  displayName: string;
  devices: LookupDevice[];
}
