import { randomBytes } from 'node:crypto';
import type { PublicUser, TokenPair } from '@pookie/shared';
import type { SodiumApi } from '../auth/deviceCrypto';
import type { StoredSession } from '../auth/session';

export function makeUser(over: Partial<PublicUser> = {}): PublicUser {
  return { id: 'u1', email: 'a@example.com', displayName: 'Aman', about: '', hasPassword: true, hasGoogle: false, ...over };
}

export function makeTokens(n: number, expiresIn = 900): TokenPair {
  return { accessToken: `access-${n}`, refreshToken: `refresh-${n}-`.padEnd(40, 'x'), expiresIn };
}

export function makeSession(n = 1, over: Partial<StoredSession> = {}): StoredSession {
  const t = makeTokens(n);
  return {
    accessToken: t.accessToken,
    refreshToken: t.refreshToken,
    accessExpiresAt: Date.now() + 10 * 60_000,
    serverDeviceId: 'a'.repeat(24),
    user: makeUser(),
    ...over,
  };
}

/** Deterministic-shape fake of the libsodium calls we use (key sizes are the real ones). */
export function makeFakeSodium(): SodiumApi {
  return {
    ready: Promise.resolve(),
    crypto_box_keypair: () => ({ publicKey: new Uint8Array(randomBytes(32)), privateKey: new Uint8Array(randomBytes(32)) }),
    crypto_sign_keypair: () => ({ publicKey: new Uint8Array(randomBytes(32)), privateKey: new Uint8Array(randomBytes(64)) }),
    crypto_sign_detached: () => new Uint8Array(randomBytes(64)),
    randombytes_buf: (length: number) => new Uint8Array(randomBytes(length)),
  };
}

export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
