import { randomUUID } from 'node:crypto';
import { spkSignedBytes, type RegisterDevice, type SignedPrekey } from '@pookie/shared';
import type { AuthDeps } from '../services/auth';
import type { GoogleIdentity, GoogleVerifier } from '../services/google';
import { createTokenService } from '../services/tokens';
import { unauthorized } from '../utils/errors';
import { MemoryDeviceStore, MemoryRefreshStore, MemoryUserStore } from './memoryStores';

interface SodiumTest {
  ready: Promise<void>;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_sign_detached(message: Uint8Array, privateKey: Uint8Array): Uint8Array;
}

async function sodium(): Promise<SodiumTest> {
  const mod = (await import('libsodium-wrappers')) as unknown as { default?: SodiumTest } & SodiumTest;
  const s = mod.default ?? mod;
  await s.ready;
  return s;
}

const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');

/** A device with REAL keys: X25519 identity, Ed25519 signing key, and a valid binding signature. */
export async function makeDevice(name = 'Pixel'): Promise<RegisterDevice> {
  const s = await sodium();
  const identity = s.crypto_box_keypair();
  const signing = s.crypto_sign_keypair();
  return {
    deviceId: randomUUID(),
    name,
    platform: 'android',
    identityKey: b64(identity.publicKey),
    signingKey: b64(signing.publicKey),
    identityKeySignature: b64(s.crypto_sign_detached(identity.publicKey, signing.privateKey)),
  };
}

/** A device plus a function that makes valid signed prekeys for it (docs/PROTOCOL.md section 26). */
export async function makeDeviceWithPrekeys(name = 'Pixel'): Promise<{
  device: RegisterDevice;
  prekey: (id: number, signWith?: 'device' | 'other') => SignedPrekey;
}> {
  const s = await sodium();
  const identity = s.crypto_box_keypair();
  const signing = s.crypto_sign_keypair();
  const other = s.crypto_sign_keypair();
  const base: RegisterDevice = {
    deviceId: randomUUID(),
    name,
    platform: 'android',
    identityKey: b64(identity.publicKey),
    signingKey: b64(signing.publicKey),
    identityKeySignature: b64(s.crypto_sign_detached(identity.publicKey, signing.privateKey)),
  };
  const prekey = (id: number, signWith: 'device' | 'other' = 'device'): SignedPrekey => {
    const pair = s.crypto_box_keypair();
    const key = signWith === 'device' ? signing.privateKey : other.privateKey;
    return { id, publicKey: b64(pair.publicKey), signature: b64(s.crypto_sign_detached(spkSignedBytes(id, pair.publicKey), key)) };
  };
  return { device: base, prekey };
}

/** Same device but signed by a DIFFERENT signing key (what an attacker would send). */
export async function makeDeviceWithBadSignature(): Promise<RegisterDevice> {
  const s = await sodium();
  const d = await makeDevice();
  const other = s.crypto_sign_keypair();
  const identity = Buffer.from(d.identityKey, 'base64');
  return { ...d, identityKeySignature: b64(s.crypto_sign_detached(new Uint8Array(identity), other.privateKey)) };
}

export interface TestClock {
  current: Date;
  now: () => Date;
  advanceMs: (ms: number) => void;
}

export function makeClock(start = new Date('2026-01-01T00:00:00Z')): TestClock {
  const clock: TestClock = {
    current: start,
    now: () => new Date(clock.current.getTime()),
    advanceMs: (ms) => {
      clock.current = new Date(clock.current.getTime() + ms);
    },
  };
  return clock;
}

/** Google verifier that maps fake token strings to identities. Unknown tokens are rejected. */
export function fakeGoogle(table: Record<string, GoogleIdentity>): GoogleVerifier {
  return {
    async verify(idToken) {
      const id = table[idToken];
      if (!id) throw unauthorized('Invalid Google token');
      return { ...id };
    },
  };
}

export const TEST_SECRET = 'test-secret-test-secret-test-secret-123456';

export function makeDeps(opts: { google?: GoogleVerifier; clock?: TestClock; refreshTtlDays?: number } = {}) {
  const clock = opts.clock ?? makeClock();
  const revoked: { userId: string; deviceDbId: string }[] = [];
  const stores = {
    users: new MemoryUserStore(),
    devices: new MemoryDeviceStore(),
    refresh: new MemoryRefreshStore(),
  };
  const deps: AuthDeps = {
    ...stores,
    tokens: createTokenService({ secret: TEST_SECRET, accessTtlSeconds: 900, refreshTtlDays: opts.refreshTtlDays ?? 30 }),
    now: clock.now,
    onSessionRevoked: (e) => revoked.push(e),
    bcryptCost: 4, // fast hashing for tests only
  };
  if (opts.google) deps.google = opts.google;
  return { deps, clock, revoked, ...stores };
}
