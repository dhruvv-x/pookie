import { registerDeviceSchema, uuidSchema } from '@pookie/shared';
import { describe, expect, it } from 'vitest';
import { base64ToBytes } from '../lib/base64';
import type { SodiumApi } from './deviceCrypto';
import { generateDeviceIdentity, parseDeviceIdentity, toRegisterDevice, uuidV4FromBytes } from './deviceCrypto';

type RealSodium = SodiumApi & {
  crypto_sign_verify_detached(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
};

// Same loading trick as the server: libsodium-wrappers 0.7.15 (pinned) exposes its functions after `ready`.
async function loadSodium(): Promise<RealSodium> {
  const mod = (await import('libsodium-wrappers')) as unknown as { default?: RealSodium } & RealSodium;
  const sodium = mod.default ?? mod;
  await sodium.ready;
  return sodium;
}

describe('device identity (real libsodium)', () => {
  it('produces a payload the server schema accepts, with a valid signature over the RAW identity key', async () => {
    const sodium = await loadSodium();
    const identity = await generateDeviceIdentity(sodium);
    const device = toRegisterDevice(identity, { name: 'Pixel 8', platform: 'android' });

    expect(registerDeviceSchema.safeParse(device).success).toBe(true);
    expect(uuidSchema.safeParse(device.deviceId).success).toBe(true);

    const ok = sodium.crypto_sign_verify_detached(
      base64ToBytes(device.identityKeySignature),
      base64ToBytes(device.identityKey),
      base64ToBytes(device.signingKey),
    );
    expect(ok).toBe(true);
  });

  it('never puts private keys in the upload payload', async () => {
    const sodium = await loadSodium();
    const identity = await generateDeviceIdentity(sodium);
    const json = JSON.stringify(toRegisterDevice(identity, { name: 'Pixel 8', platform: 'android' }));
    expect(json.includes(identity.identitySecretKey)).toBe(false);
    expect(json.includes(identity.signingSecretKey)).toBe(false);
  });

  it('generates different keys and uuids every time', async () => {
    const sodium = await loadSodium();
    const a = await generateDeviceIdentity(sodium);
    const b = await generateDeviceIdentity(sodium);
    expect(a.deviceId === b.deviceId).toBe(false);
    expect(a.identityPublicKey === b.identityPublicKey).toBe(false);
  });

  it('round-trips through the stored JSON and rejects damaged data', async () => {
    const sodium = await loadSodium();
    const identity = await generateDeviceIdentity(sodium);
    expect(parseDeviceIdentity(JSON.stringify(identity))).toEqual(identity);
    expect(parseDeviceIdentity(JSON.stringify({ ...identity, signingSecretKey: 'AAAA' }))).toBeNull();
    expect(parseDeviceIdentity('not json')).toBeNull();
    expect(parseDeviceIdentity(null)).toBeNull();
  });
});

describe('uuidV4FromBytes', () => {
  it('sets the version and variant bits', () => {
    const id = uuidV4FromBytes(new Uint8Array(16).fill(255));
    expect(id).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(uuidSchema.safeParse(id).success).toBe(true);
  });
});
